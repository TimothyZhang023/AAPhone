use super::Adb;
use crate::mirror;
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::time::sleep;
use unicode_segmentation::UnicodeSegmentation;

// One text entry policy across apps. The input method and the caller do not
// need to know the cut-off or compute their own boundaries.
struct Pacing {
    single_limit: usize,
    part_size: usize,
    max_parts: usize,
    pause: Duration,
}

const PACING: Pacing = Pacing {
    single_limit: 12,
    part_size: 6,
    max_parts: 32,
    pause: Duration::from_millis(400),
};

impl Pacing {
    fn split<'a>(&self, text: &'a str) -> Vec<&'a str> {
        let count = text.graphemes(true).count();
        if count <= self.single_limit {
            return vec![text];
        }
        // Grow the width for longer drafts to bound the total number of pauses.
        let width = self.part_size.max(count.div_ceil(self.max_parts));
        let mut parts = Vec::with_capacity(count.div_ceil(width));
        let mut start = 0;
        for (end, _) in text.grapheme_indices(true).step_by(width).skip(1) {
            parts.push(&text[start..end]);
            start = end;
        }
        parts.push(&text[start..]);
        parts
    }
}

/// A validated draft. Never split before checking the full byte limit and
/// direct-input restrictions (in particular a literal %s at a boundary).
pub struct TextEntry<'a> {
    parts: Vec<&'a str>,
    paste: bool,
}

impl<'a> TextEntry<'a> {
    pub fn new(text: &'a str, paste: bool, paced: bool) -> Result<Self> {
        if paste {
            mirror::validate_paste(text)?;
        } else {
            validate_direct(text)?;
        }
        let parts = if paced {
            PACING.split(text)
        } else {
            vec![text]
        };
        Ok(Self { parts, paste })
    }

    pub async fn send(&self, adb: &Adb, serial: &str) -> Result<Value> {
        let multiple = self.parts.len() > 1;
        // Establish the target before opening scrcpy, which can take seconds.
        let window = if multiple {
            Some(adb.focused_window(serial).await?)
        } else {
            None
        };
        let mut clipboard = if self.paste {
            Some(mirror::ClipboardSession::open(adb, serial).await?)
        } else {
            None
        };
        for (index, &part) in self.parts.iter().enumerate() {
            if index > 0 {
                sleep(PACING.pause).await;
            }
            if let Some(expected) = window.as_deref()
                && (index > 0 || self.paste)
            {
                ensure!(
                    adb.focused_window(serial).await? == expected,
                    "The focused window changed. Check the field before continuing."
                );
            }
            match &mut clipboard {
                Some(session) => session.paste(part).await?,
                None => adb.type_lines(serial, &direct_lines(part)).await?,
            }
        }
        let mut result = json!({
            "serial": serial, "dispatched": true, "clipboard_replaced": self.paste, "verify_input": true
        });
        if multiple {
            result["parts_dispatched"] = json!(self.parts.len());
        }
        Ok(result)
    }
}

const DIRECT_BYTE_LIMIT: usize = 1024;

pub(crate) fn printable_ascii(text: &str) -> bool {
    text.bytes().all(|b| b == b' ' || b.is_ascii_graphic())
}

fn validate_direct(text: &str) -> Result<()> {
    ensure!(
        !text.is_empty() && text.len() <= DIRECT_BYTE_LIMIT,
        "Direct input must be between 1 and 1,024 bytes."
    );
    ensure!(
        printable_ascii(text) && !text.contains("%s"),
        "Use paste mode for non-ASCII characters, line breaks or %s. Pasting replaces the phone clipboard."
    );
    Ok(())
}

// Each line is one Android input call. Allow the IME to commit words before
// separators, while bounding the number of calls for punctuation-heavy text.
fn direct_lines(part: &str) -> String {
    const MAX_CALLS: usize = 4;
    let mut lines = String::with_capacity(part.len() + MAX_CALLS);
    let mut start = 0;
    let boundaries = part
        .as_bytes()
        .windows(2)
        .enumerate()
        .filter(|(_, pair)| pair[0].is_ascii_alphanumeric() && !pair[1].is_ascii_alphanumeric())
        .map(|(i, _)| i + 1)
        .take(MAX_CALLS - 1);
    for end in boundaries.chain(std::iter::once(part.len())) {
        lines.push_str(&part[start..end]);
        lines.push('\n');
        start = end;
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pacing_is_optional_and_only_affects_long_drafts() -> Result<()> {
        let ascii = "0123456789  abc";
        assert_eq!(TextEntry::new(ascii, false, false)?.parts, [ascii]);
        assert_eq!(
            TextEntry::new(ascii, false, true)?.parts,
            ["012345", "6789  ", "abc"]
        );
        let short = "好".repeat(PACING.single_limit);
        assert_eq!(TextEntry::new(&short, true, true)?.parts, [short.as_str()]);
        assert!(TextEntry::new(&(short + "！"), true, true)?.parts.len() > 1);
        Ok(())
    }

    #[test]
    fn split_respects_the_policy_even_when_width_must_grow() {
        let policy = Pacing {
            single_limit: 4,
            part_size: 2,
            max_parts: 3,
            ..PACING
        };
        assert_eq!(policy.split("1234"), ["1234"]);
        assert_eq!(policy.split("12345"), ["12", "34", "5"]);
        assert_eq!(policy.split("1234567"), ["123", "456", "7"]);
    }

    #[test]
    fn preserve_full_graphemes_and_bound_the_pause_budget() -> Result<()> {
        let draft = "你好abc👩🏽‍💻e\u{301}1234\r\n🇨🇳  ";
        let entry = TextEntry::new(draft, true, true)?;
        assert_eq!(entry.parts, ["你好abc👩🏽‍💻", "e\u{301}1234\r\n", "🇨🇳  "]);
        assert_eq!(entry.parts.concat(), draft);
        for (limit, paste) in [(DIRECT_BYTE_LIMIT, false), (mirror::PASTE_BYTE_LIMIT, true)] {
            let long = "x".repeat(limit);
            let entry = TextEntry::new(&long, paste, true)?;
            assert_eq!(entry.parts.len(), PACING.max_parts);
            assert_eq!(entry.parts.concat(), long);
            assert!(TextEntry::new(&"x".repeat(limit + 1), paste, true).is_err());
        }
        Ok(())
    }

    #[test]
    fn validate_before_splitting() {
        for bad in [
            "",
            "12345%s6789012",
            "123456789012中",
            "123456789012\n",
            "\t",
            "\u{7f}",
        ] {
            assert!(TextEntry::new(bad, false, true).is_err());
        }
        for bad in ["", "123456789012\0"] {
            assert!(TextEntry::new(bad, true, true).is_err());
        }
    }

    #[test]
    fn direct_input_keeps_text_as_data_and_bounds_word_boundaries() {
        assert_eq!(direct_lines("it's $HOME; &x"), "it\n's\n $HOME\n; &x\n");
        assert_eq!(direct_lines("printer 42"), "printer\n 42\n");
        assert_eq!(direct_lines("1234"), "1234\n");
        assert_eq!(direct_lines("a b c d e f"), "a\n b\n c\n d e f\n");
        assert_eq!(direct_lines("  \\  "), "  \\  \n");
        for bad in ["hello\nworld", "a%sb", "abc def %s", "你好", ""] {
            assert!(TextEntry::new(bad, false, false).is_err());
        }
    }
}
