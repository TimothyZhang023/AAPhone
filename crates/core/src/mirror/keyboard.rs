//! Validate a whole command before writing to the phone's scrcpy controller.
use super::{Control, wait_for_sample};
use crate::android::{
    Edit, Key,
    edit::{CTRL_LEFT, SHIFT_LEFT},
    printable_ascii,
};
use anyhow::{Result, ensure};
use std::time::{Duration, Instant};

fn direct_text(text: &str) -> Result<&[u8]> {
    ensure!(
        !text.is_empty() && text.len() <= 300 && printable_ascii(text),
        "Direct input requires 1–300 printable ASCII characters."
    );
    Ok(text.as_bytes())
}

fn text_packet(text: &[u8]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(text.len() + 5);
    bytes.push(1);
    bytes.extend_from_slice(&(text.len() as u32).to_be_bytes());
    bytes.extend_from_slice(text);
    bytes
}

// Some phone IMEs commit letters and digits asynchronously but let spaces,
// punctuation and editing keys go straight to the app. At burst speed a
// space can land in the middle of the preceding word. Never delay a letter
// or a repeat. Only wait at a boundary, crediting time already spent typing.
#[derive(Default)]
pub(super) struct Typing {
    ready: Option<Instant>,
}

impl Typing {
    const MAX_WAIT: Duration = Duration::from_millis(550);
    const TEXT_BUDGET: Duration = Duration::from_millis(1400);

    fn sent(&mut self, count: usize, now: Instant) {
        // A fresh word can sit behind the IME's processing of the previous
        // separator. A fixed per-letter cost alone underestimates short
        // runs such as two digits surrounded by spaces. Charge startup once
        // and subtract the time the user already spent between keystrokes.
        let start = self
            .ready
            .unwrap_or(now + Duration::from_millis(90))
            .max(now);
        let until = start + Duration::from_millis(count as u64 * 45);
        self.ready = Some(until.min(now + Self::MAX_WAIT));
    }

    pub(super) async fn boundary(&mut self, limit: Option<Instant>) {
        if let Some(at) = self.ready.take() {
            wait_for_sample(limit.map_or(at, |max| at.min(max))).await;
        }
    }
}

fn key_event(code: u32, up: bool, meta: u32) -> [u8; 14] {
    let mut out = [0; 14];
    out[1] = u8::from(up);
    out[2..6].copy_from_slice(&code.to_be_bytes());
    out[10..14].copy_from_slice(&meta.to_be_bytes());
    out
}

pub(super) fn key_packet(key: Key) -> [u8; 28] {
    let mut bytes = [0; 28];
    bytes[..14].copy_from_slice(&key_event(key.keycode(), false, 0));
    bytes[14..].copy_from_slice(&key_event(key.keycode(), true, 0));
    bytes
}

fn edit_packet(edit: Edit) -> Result<Vec<u8>> {
    // TextView tracks Shift itself for selection. Send real modifier
    // transitions as well as the meta bits, in one ordered socket write.
    let mask = |code| match code {
        CTRL_LEFT => 0x3000,  // META_CTRL_ON | META_CTRL_LEFT_ON
        SHIFT_LEFT => 0x0041, // META_SHIFT_ON | META_SHIFT_LEFT_ON
        _ => 0,
    };
    let mut out = Vec::with_capacity(84);
    let mut meta = 0;
    let keys = edit.keys()?;
    for code in keys.clone() {
        meta |= mask(code);
        out.extend_from_slice(&key_event(code, false, meta));
    }
    for code in keys.rev() {
        meta &= !mask(code);
        out.extend_from_slice(&key_event(code, true, meta));
    }
    Ok(out)
}

impl Control {
    async fn write_key(&mut self, bytes: &[u8]) -> Result<()> {
        self.typing.boundary(None).await;
        self.write(bytes).await
    }

    pub(super) async fn send_key(&mut self, key: Key) -> Result<()> {
        self.write_key(&key_packet(key)).await
    }

    pub(super) async fn send_edit(&mut self, edit: Edit) -> Result<()> {
        self.write_key(&edit_packet(edit)?).await
    }

    pub(super) async fn send_text(&mut self, text: &str) -> Result<()> {
        let bytes = direct_text(text)?;
        // Keep even a long paste bounded on this shared control channel.
        let limit = Instant::now() + Typing::TEXT_BUDGET;
        let mut remaining = bytes;
        for run in bytes.chunk_by(|a, b| a.is_ascii_alphanumeric() == b.is_ascii_alphanumeric()) {
            let word = run[0].is_ascii_alphanumeric();
            if !word {
                self.typing.boundary(Some(limit)).await;
                if Instant::now() >= limit {
                    self.write(&text_packet(remaining)).await?;
                    if let Some(last) = remaining.iter().rposition(u8::is_ascii_alphanumeric) {
                        self.typing.sent(last + 1, Instant::now());
                    }
                    return Ok(());
                }
            }
            self.write(&text_packet(run)).await?;
            remaining = &remaining[run.len()..];
            if word {
                self.typing.sent(run.len(), Instant::now());
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adb::Adb;
    use crate::mirror::{StreamCommand, StreamInput};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::{TcpListener, TcpStream},
    };

    async fn local_control() -> Result<(Control, TcpStream)> {
        // Exercise the actual framed stream with a local receiver. No ADB
        // process, phone, input method or clipboard is involved.
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let socket = TcpStream::connect(listener.local_addr()?).await?;
        let (receiver, _) = listener.accept().await?;
        let controller = Control::new(socket, Adb::at("unused-test-adb".into()), "test".into());
        Ok((controller, receiver))
    }

    #[tokio::test]
    async fn a_stale_clipboard_ack_cannot_confirm_the_next_paste() -> Result<()> {
        let (mut controller, mut peer) = local_control().await?;
        assert!(controller.paste("").await.is_err());
        for sequence in 1..=2 {
            let exchange = async {
                assert_eq!(peer.read_u8().await?, 9);
                assert_eq!(peer.read_u64().await?, sequence);
                assert_eq!(peer.read_u8().await?, 1);
                assert_eq!(peer.read_u32().await?, 3);
                let mut text = [0; 3];
                peer.read_exact(&mut text).await?;
                assert_eq!(&text, "好".as_bytes());
                peer.write_u8(1).await?;
                peer.write_u64(1).await
            };
            let (result, ack) = tokio::join!(
                controller.paste("好"),
                tokio::time::timeout(Duration::from_secs(5), exchange)
            );
            ack??;
            assert_eq!(result.is_ok(), sequence == 1);
        }
        Ok(())
    }

    #[tokio::test]
    async fn mixed_input_preserves_spaces_and_precedes_the_next_edit() -> Result<()> {
        let (mut controller, mut receiver) = local_control().await?;
        assert!(controller.send_text("bad\ntext").await.is_err());
        controller.send_text("  45  67  ").await?;
        controller.send_text("a").await?;
        controller.send_key(Key::Delete).await?;
        drop(controller);
        let mut data = Vec::new();
        receiver.read_to_end(&mut data).await?;
        let mut expected = Vec::new();
        for run in ["  ", "45", "  ", "67", "  ", "a"] {
            expected.extend(text_packet(run.as_bytes()));
        }
        expected.extend(key_packet(Key::Delete));
        assert_eq!(data, expected);
        Ok(())
    }

    #[test]
    fn edit_shortcuts_hold_modifiers_for_exactly_one_keypress() {
        let wire = |json: &str| -> Result<Vec<u8>> {
            let event = serde_json::from_str::<StreamInput>(json)?;
            assert!(event.requires_selection());
            let StreamInput::Command(StreamCommand::Edit(edit)) = event else {
                panic!()
            };
            edit_packet(edit)
        };
        let chord = r#"{"op":"edit","key":"left","ctrl":true,"shift":true}"#;
        let packet = wire(chord).unwrap();
        assert_eq!(packet.len(), 84);
        let events = packet
            .as_chunks::<14>()
            .0
            .iter()
            .map(|e| {
                assert_eq!(e[0], 0);
                assert_eq!(&e[6..10], &[0; 4]);
                (
                    e[1],
                    u32::from_be_bytes(e[2..6].try_into().unwrap()),
                    u32::from_be_bytes(e[10..14].try_into().unwrap()),
                )
            })
            .collect::<Vec<_>>();
        assert_eq!(
            events,
            [
                (0, 113, 0x3000),
                (0, 59, 0x3041),
                (0, 21, 0x3041),
                (1, 21, 0x3041),
                (1, 59, 0x3000),
                (1, 113, 0),
            ]
        );
        let crate::android::Action::Edit(edit) = serde_json::from_str(chord).unwrap() else {
            panic!()
        };
        assert_eq!(edit.keys().unwrap().collect::<Vec<_>>(), [113, 59, 21]);
        for (key, code) in [
            ("a", 29),
            ("c", 31),
            ("v", 50),
            ("x", 52),
            ("y", 53),
            ("z", 54),
            ("backspace", 67),
            ("delete", 112),
        ] {
            let json = format!(r#"{{"op":"edit","key":"{key}","ctrl":true}}"#);
            let bytes = wire(&json).unwrap();
            assert_eq!(bytes.len(), 56);
            assert_eq!(bytes[19], code);
            assert_eq!(&bytes[52..], &[0; 4]);
        }
        assert_eq!(wire(r#"{"op":"edit","key":"home"}"#).unwrap()[5], 122);
        let shift = wire(r#"{"op":"edit","key":"shift"}"#).unwrap();
        assert_eq!(shift.len(), 28);
        assert_eq!(&shift[..14], &key_event(SHIFT_LEFT, false, 0x41));
        assert_eq!(&shift[14..], &key_event(SHIFT_LEFT, true, 0));
        for invalid in [
            r#"{"op":"edit","key":"shift","shift":true}"#,
            r#"{"op":"edit","key":"shift","ctrl":true}"#,
            r#"{"op":"edit","key":"power","ctrl":true}"#,
            r#"{"op":"edit","key":21,"ctrl":true}"#,
            r#"{"op":"edit","key":"c"}"#,
            r#"{"op":"edit","key":"a","ctrl":1}"#,
            r#"{"op":"edit","key":"left","ctrl":true,"shift":true,"repeat":999}"#,
            r#"{"op":"edit","key":"enter","ctrl":true}"#,
            r#"{"op":"edit","key":"delete","shift":true}"#,
        ] {
            assert!(wire(invalid).is_err());
        }
    }

    #[test]
    fn key_and_text_wire_format_and_scope() {
        for (key, value) in [
            (Key::Enter, 66),
            (Key::Delete, 67),
            (Key::ForwardDelete, 112),
        ] {
            let p = key_packet(key);
            assert_eq!(&p[..6], &[0, 0, 0, 0, 0, value]);
            assert_eq!(&p[14..20], &[0, 1, 0, 0, 0, value]);
            assert_eq!(&p[6..14], &[0; 8]);
            assert_eq!(&p[20..], &[0; 8]);
        }
        assert_eq!(
            text_packet(direct_text("a !").unwrap()),
            [1, 0, 0, 0, 3, 97, 32, 33]
        );
        assert!(direct_text(&"x".repeat(300)).is_ok());
        for t in ["", "中文", "x\ny", "\0", &"x".repeat(301)] {
            assert!(direct_text(t).is_err());
        }
        let parse = serde_json::from_str::<StreamInput>;
        assert!(
            parse(r#"{"op":"key","key":"delete"}"#)
                .unwrap()
                .requires_selection()
        );
        assert!(
            parse(r#"{"op":"text","text":"A"}"#)
                .unwrap()
                .requires_selection()
        );
        assert!(!parse(r#"{"op":"prepare"}"#).unwrap().requires_selection());
        for data in [
            r#"{"op":"launch","package":"app.test"}"#,
            r#"{"op":"key","key":"invalid"}"#,
            r#"{"op":"text","text":"test","paste":true}"#,
            r#"{"op":"key","key":"enter","action":"down","x":1,"y":1,"width":2,"height":2}"#,
        ] {
            assert!(parse(data).is_err());
        }
    }

    #[tokio::test]
    async fn typing_delays_only_the_next_boundary_and_credits_time_between_letters() {
        let mut typing = Typing::default();
        let start = Instant::now() - Duration::from_secs(5);
        let ms = Duration::from_millis;
        assert!(typing.ready.is_none());
        typing.sent(1, start);
        assert_eq!(typing.ready, Some(start + ms(135)));
        typing.sent(1, start + ms(100));
        assert_eq!(typing.ready, Some(start + ms(180)));
        typing.sent(3, start + ms(120));
        assert_eq!(typing.ready, Some(start + ms(315)));
        typing.sent(300, start + ms(130));
        assert_eq!(typing.ready, Some(start + ms(130) + Typing::MAX_WAIT));
        typing.boundary(None).await;
        assert!(typing.ready.is_none());
        typing.sent(2, start + ms(140));
        assert_eq!(typing.ready, Some(start + ms(320)));
        typing.sent(1, start + ms(500));
        assert_eq!(typing.ready, Some(start + ms(545)));
    }
}
