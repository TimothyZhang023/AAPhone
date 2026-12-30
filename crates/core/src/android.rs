use crate::{
    adb::{Adb, valid_package},
    store::{clean, sensitive},
};
use anyhow::{Context, Result, bail, ensure};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::LazyLock;

pub(crate) mod edit;
pub use edit::Edit;
mod info;
pub use info::{Info, Overview};
mod text;
pub use text::TextEntry;
pub(crate) use text::printable_ascii;

#[derive(Clone, Debug, Serialize)]
pub struct Node {
    pub text: String,
    pub description: String,
    pub resource: String,
    pub class: String,
    pub package: String,
    pub bounds: [u32; 4],
    pub center: [u32; 2],
    pub clickable: bool,
    pub enabled: bool,
    pub scrollable: bool,
    pub focused: bool,
    pub checked: Option<bool>,
    pub sensitive: bool,
}

#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Key {
    Home,
    Back,
    Recents,
    Power,
    Wake,
    Sleep,
    Enter,
    Delete,
    ForwardDelete,
    Tab,
    Escape,
    Up,
    Down,
    Left,
    Right,
    VolumeUp,
    VolumeDown,
    Mute,
    PlayPause,
    Menu,
}

impl Key {
    pub fn from_name(value: &str) -> Result<Self> {
        serde_json::from_value(json!(value)).context("Unsupported Android key.")
    }
    pub(crate) fn keycode(self) -> u32 {
        match self {
            Self::Home => 3,
            Self::Back => 4,
            Self::Recents => 187,
            Self::Power => 26,
            Self::Wake => 224,
            Self::Sleep => 223,
            Self::Enter => 66,
            Self::Delete => 67,
            Self::ForwardDelete => 112,
            Self::Tab => 61,
            Self::Escape => 111,
            Self::Up => 19,
            Self::Down => 20,
            Self::Left => 21,
            Self::Right => 22,
            Self::VolumeUp => 24,
            Self::VolumeDown => 25,
            Self::Mute => 164,
            Self::PlayPause => 85,
            Self::Menu => 82,
        }
    }
}

// The gap is start-to-start, including the jitter already drawn by the scheduler.
// Even the fastest run reserves at least one fifth of its gap for the lift.
pub(crate) fn tap_hold_ms(interval_ms: Option<u32>) -> Result<u32> {
    let gap = interval_ms.unwrap_or(200);
    ensure!((10..=7_200_000).contains(&gap), "Invalid tap interval.");
    Ok(fastrand::u32((gap / 2).min(65)..=(gap * 4 / 5).min(105)))
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    Tap {
        x: u32,
        y: u32,
    },
    FrameTap {
        x: u16,
        y: u16,
        width: u16,
        height: u16,
        interval_ms: Option<u32>,
    },
    Swipe {
        x1: u32,
        y1: u32,
        x2: u32,
        y2: u32,
        duration_ms: u32,
    },
    Key {
        key: Key,
    },
    Edit(Edit),
    Text {
        text: String,
        #[serde(default)]
        paste: bool,
    },
    Launch {
        package: String,
    },
    Stop {
        package: String,
    },
    Settings,
    Notifications,
    Collapse,
    Companion,
    BackgroundSettings,
    AccessSettings,
}

fn parse_nodes(output: &str) -> Result<Vec<Node>> {
    let start = output
        .find("<hierarchy")
        .context("Cannot read the UI tree on this screen. Try a screenshot.")?;
    let end = output
        .rfind("</hierarchy>")
        .context("Incomplete UI tree.")?
        + "</hierarchy>".len();
    ensure!(
        start < end && end - start <= 8 * 1024 * 1024,
        "Invalid UI hierarchy."
    );
    let doc = roxmltree::Document::parse(&output[start..end])?;
    static BOUNDS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$").unwrap());
    let mut nodes = Vec::new();
    for n in doc
        .descendants()
        .filter(|n| n.has_tag_name("node"))
        .take(4000)
    {
        let attr = |key| n.attribute(key).unwrap_or("");
        let flag = |key| attr(key) == "true";
        let Some(caps) = BOUNDS.captures(attr("bounds")) else {
            continue;
        };
        let b: [u32; 4] = [
            caps[1].parse()?,
            caps[2].parse()?,
            caps[3].parse()?,
            caps[4].parse()?,
        ];
        if b[2] <= b[0] || b[3] <= b[1] || b[2] > 65535 || b[3] > 65535 {
            continue;
        }
        let redacted =
            flag("password") || sensitive(attr("text")) || sensitive(attr("content-desc"));
        let text = if redacted {
            "[Hidden]".to_owned()
        } else {
            clean(attr("text"), 320)
        };
        let description = if redacted {
            String::new()
        } else {
            clean(attr("content-desc"), 240)
        };
        if text.is_empty()
            && description.is_empty()
            && attr("resource-id").is_empty()
            && !flag("clickable")
            && !flag("scrollable")
            && !flag("focused")
        {
            continue;
        }
        nodes.push(Node {
            text,
            description,
            resource: clean(attr("resource-id"), 180),
            class: clean(attr("class"), 128),
            package: clean(attr("package"), 256),
            bounds: b,
            center: [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2],
            clickable: flag("clickable"),
            enabled: flag("enabled"),
            scrollable: flag("scrollable"),
            focused: flag("focused"),
            checked: flag("checkable").then(|| flag("checked")),
            sensitive: redacted,
        });
    }
    Ok(nodes)
}

pub fn png_size(png: &[u8]) -> Result<(u32, u32)> {
    ensure!(
        png.len() >= 24 && png.starts_with(b"\x89PNG\r\n\x1a\n") && &png[12..16] == b"IHDR",
        "The phone did not return a valid PNG screenshot."
    );
    let width = u32::from_be_bytes(png[16..20].try_into().unwrap());
    let height = u32::from_be_bytes(png[20..24].try_into().unwrap());
    ensure!(
        (1..=16384).contains(&width) && (1..=16384).contains(&height),
        "Invalid screenshot dimensions."
    );
    Ok((width, height))
}

#[derive(Debug, PartialEq)]
enum DisplayState {
    Bright,
    Dim,
    Off,
    Unknown,
}

// The secondary display created by scrcpy may stay bright while display 0 is dim.
fn primary_display(output: &str) -> DisplayState {
    let mut primary = !output.contains("mDisplayId=");
    let mut policy = None;
    for line in output.lines().map(str::trim) {
        if let Some(id) = line.strip_prefix("mDisplayId=") {
            primary = id == "0";
            policy = None;
        } else if primary {
            if let Some(request) = line.strip_prefix("mPowerRequest=policy=") {
                policy = request.split(',').next();
            } else if let Some(state) = line.strip_prefix("mScreenState=") {
                match (state, policy) {
                    ("ON", Some("DIM")) => return DisplayState::Dim,
                    ("ON", Some("BRIGHT")) => return DisplayState::Bright,
                    ("OFF" | "DOZE" | "DOZE_SUSPEND", _) => return DisplayState::Off,
                    _ => {}
                }
            }
        }
    }
    DisplayState::Unknown
}

const POWER_PROBE: &str = "dumpsys display | grep -E '^[[:space:]]*(mDisplayId=|mPowerRequest=policy=|mScreenState=)' || true";

impl Adb {
    async fn display_state(&self, serial: &str) -> Result<DisplayState> {
        if let Ok(output) = crate::transport::probe(self.port, serial, POWER_PROBE).await {
            let state = primary_display(&output);
            if !matches!(state, DisplayState::Unknown) {
                return Ok(state);
            }
        }
        Ok(primary_display(&self.shell(serial, &[POWER_PROBE]).await?))
    }

    // Passive only. A mouse entering the preview must never wake a sleeping device.
    pub(crate) async fn screen_bright(&self, serial: &str) -> bool {
        matches!(self.display_state(serial).await, Ok(DisplayState::Bright))
    }

    pub(crate) async fn screen_asleep(&self, serial: &str) -> Result<bool> {
        Ok(self.display_state(serial).await? == DisplayState::Off)
    }

    /// Some phones consume the first touch after the idle timeout. Only brighten
    /// an already-on main display, and never replay the user's gesture.
    pub(crate) async fn prepare_touch(&self, serial: &str) -> Result<()> {
        self.prepare_display(serial, self.display_state(serial).await?)
            .await
    }

    async fn prepare_display(&self, serial: &str, state: DisplayState) -> Result<()> {
        match state {
            DisplayState::Off => bail!("Wake the phone and check the screen before continuing."),
            DisplayState::Dim => {
                self.shell(
                    serial,
                    &["input", "keyevent", &Key::Wake.keycode().to_string()],
                )
                .await?;
                for _ in 0..4 {
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                    if self.display_state(serial).await? == DisplayState::Bright {
                        return Ok(());
                    }
                }
                bail!("The screen is still dim. No touch event was sent.")
            }
            DisplayState::Unknown | DisplayState::Bright => Ok(()),
        }
    }

    pub async fn screenshot(&self, serial: &str) -> Result<Vec<u8>> {
        let png = self.exec_out(serial, &["screencap", "-p"]).await?;
        png_size(&png)?;
        ensure!(
            png.len() <= 32 * 1024 * 1024,
            "The screenshot exceeds the 32 MiB limit."
        );
        Ok(png)
    }

    pub async fn nodes(&self, serial: &str) -> Result<Vec<Node>> {
        const DUMP: &[&str] = &["uiautomator", "dump", "--compressed", "/dev/tty"];
        let mut xml = self.exec_out(serial, DUMP).await?;
        // Android has a single UI automation session. A concurrent inspection or a
        // changing activity can briefly yield no hierarchy. Never retry the tap itself.
        if !String::from_utf8_lossy(&xml).contains("</hierarchy>") {
            tokio::time::sleep(std::time::Duration::from_millis(550)).await;
            xml = self.exec_out(serial, DUMP).await?;
        }
        parse_nodes(&String::from_utf8_lossy(&xml))
    }

    pub async fn tap_node(&self, serial: &str, selector: &str) -> Result<Value> {
        ensure!(
            !selector.trim().is_empty() && selector.len() <= 1024,
            "Enter the exact text, description or resource ID."
        );
        let nodes = self.nodes(serial).await?;
        let mut found = nodes.iter().filter(|n| {
            n.enabled
                && !n.sensitive
                && (n.text == selector || n.description == selector || n.resource == selector)
        });
        let selected = found
            .next()
            .context("No unique match. Read the current screen first.")?;
        ensure!(
            found.next().is_none(),
            "Multiple matches. Tap the specific coordinates from the UI tree."
        );
        let [x, y] = selected.center;
        self.act(serial, Action::Tap { x, y }).await?;
        Ok(json!({"serial":serial,"x":x,"y":y,"dispatched":true}))
    }

    pub async fn apps(
        &self,
        serial: &str,
        system: bool,
        filter: Option<&str>,
    ) -> Result<Vec<String>> {
        let args: &[&str] = if system {
            &["pm", "list", "packages"]
        } else {
            &["pm", "list", "packages", "-3"]
        };
        let list = self.shell(serial, args).await?;
        let filter = filter.unwrap_or("").to_lowercase();
        let mut apps: Vec<_> = list
            .lines()
            .filter_map(|s| s.trim().strip_prefix("package:"))
            .filter(|s| valid_package(s) && s.to_lowercase().contains(&filter))
            .map(String::from)
            .collect();
        apps.sort();
        apps.dedup();
        Ok(apps)
    }

    pub async fn act(&self, serial: &str, action: Action) -> Result<Value> {
        use Action::*;
        let result = match action {
            FrameTap {
                x,
                y,
                width,
                height,
                interval_ms,
            } => {
                let hold = tap_hold_ms(interval_ms)?;
                ensure!(
                    x < width && y < height && width <= 16384 && height <= 16384,
                    "Invalid screenshot coordinates."
                );
                let (display, state) = self.touch_display(serial).await?;
                let (x, y) = display.map_frame(x, y, width, height)?;
                self.prepare_display(serial, state).await?;
                self.send_tap(serial, x, y, hold).await?
            }
            Tap { x, y } => {
                self.bounds(serial).await?.check(x, y)?;
                self.prepare_touch(serial).await?;
                self.send_tap(serial, x, y, tap_hold_ms(None)?).await?
            }
            Swipe {
                x1,
                y1,
                x2,
                y2,
                duration_ms,
            } => {
                ensure!(
                    (50..=5000).contains(&duration_ms),
                    "Swipes and long presses must last 50–5,000 ms."
                );
                let bounds = self.bounds(serial).await?;
                bounds.check(x1, y1)?;
                bounds.check(x2, y2)?;
                self.prepare_touch(serial).await?;
                self.shell(
                    serial,
                    &[
                        "input",
                        "swipe",
                        &x1.to_string(),
                        &y1.to_string(),
                        &x2.to_string(),
                        &y2.to_string(),
                        &duration_ms.to_string(),
                    ],
                )
                .await?
            }
            Key { key } => {
                self.shell(serial, &["input", "keyevent", &key.keycode().to_string()])
                    .await?
            }
            Edit(edit) => {
                // Snapshots have no persistent scrcpy controller. Only send
                // numeric keycodes from the same allowlist as the live path.
                let keys: Vec<_> = edit.keys()?.map(|k| k.to_string()).collect();
                let command = if keys.len() == 1 {
                    "keyevent"
                } else {
                    "keycombination"
                };
                let mut args = vec!["input", command];
                args.extend(keys.iter().map(String::as_str));
                self.shell(serial, &args).await?
            }
            Text { text, paste } => {
                return TextEntry::new(&text, paste, false)?
                    .send(self, serial)
                    .await;
            }
            Launch { package } => {
                ensure!(valid_package(&package), "Invalid app package name.");
                let resolved = self
                    .shell(
                        serial,
                        &[
                            "cmd",
                            "package",
                            "resolve-activity",
                            "--brief",
                            "-a",
                            "android.intent.action.MAIN",
                            "-c",
                            "android.intent.category.LAUNCHER",
                            "-p",
                            &package,
                        ],
                    )
                    .await?;
                let component = resolved
                    .lines()
                    .rev()
                    .map(str::trim)
                    .find(|line| {
                        line.split_once('/').is_some_and(|(pkg, class)| {
                            pkg == package
                                && !class.is_empty()
                                && class.bytes().all(|b| {
                                    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'$')
                                })
                        })
                    })
                    .context("No launcher found. Check the package name and whether the app is installed.")?;
                self.shell(
                    serial,
                    &[
                        "am",
                        "start",
                        "-W",
                        "-a",
                        "android.intent.action.MAIN",
                        "-c",
                        "android.intent.category.LAUNCHER",
                        "-n",
                        &format!("'{component}'"),
                    ],
                )
                .await?
            }
            Stop { package } => {
                ensure!(valid_package(&package), "Invalid app package name.");
                self.shell(serial, &["am", "force-stop", &package]).await?
            }
            Settings => {
                self.shell(serial, &["am", "start", "-a", "android.settings.SETTINGS"])
                    .await?
            }
            Notifications => {
                self.shell(serial, &["cmd", "statusbar", "expand-notifications"])
                    .await?
            }
            Collapse => {
                self.shell(serial, &["cmd", "statusbar", "collapse"])
                    .await?
            }
            Companion => {
                self.shell(
                    serial,
                    &[
                        "am",
                        "start",
                        "--activity-clear-top",
                        "-n",
                        "dev.aaphone.bridge/.MainActivity",
                    ],
                )
                .await?
            }
            BackgroundSettings => {
                self.shell(
                    serial,
                    &[
                        "am",
                        "start",
                        "--activity-clear-top",
                        "-a",
                        "dev.aaphone.bridge.BACKGROUND_SETTINGS",
                        "-n",
                        "dev.aaphone.bridge/.MainActivity",
                    ],
                )
                .await?
            }
            AccessSettings => {
                self.shell(
                    serial,
                    &[
                        "am",
                        "start",
                        "-a",
                        "android.settings.ACTION_NOTIFICATION_LISTENER_SETTINGS",
                    ],
                )
                .await?
            }
        };
        if result.lines().any(|r| {
            r.starts_with("Error") || r.starts_with("Exception") || r.contains("SecurityException")
        }) {
            bail!("Android rejected the action · {}", clean(&result, 300));
        }
        Ok(json!({"serial":serial,"dispatched":true}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tap_holds_fit_the_sampled_interval() {
        for (gap, range) in [
            (None, 65..=105),
            (Some(10), 5..=8),
            (Some(70), 35..=56),
            (Some(100), 50..=80),
            (Some(7_200_000), 65..=105),
        ] {
            for _ in 0..100 {
                assert!(range.contains(&tap_hold_ms(gap).unwrap()));
            }
        }
        assert!(tap_hold_ms(Some(9)).is_err());
        assert!(tap_hold_ms(Some(7_200_001)).is_err());
    }

    #[test]
    fn distinguish_dimmed_phone_from_mirror_and_sleep() {
        let dim =
            "mDisplayId=0\n mPowerRequest=policy=DIM, useProximitySensor=false\n mScreenState=ON\n";
        let bright = "mDisplayId=9\n mPowerRequest=policy=BRIGHT, auto=false\n mScreenState=ON\n";
        assert_eq!(
            primary_display(&format!("{bright}{dim}")),
            DisplayState::Dim
        );
        assert_eq!(
            primary_display(&format!("{dim}{bright}")),
            DisplayState::Dim
        );
        assert_eq!(primary_display(bright), DisplayState::Unknown);
        assert_eq!(
            primary_display(&dim.replace("DIM", "BRIGHT")),
            DisplayState::Bright
        );
        assert_eq!(
            primary_display(&dim.replace("=ON", "=OFF")),
            DisplayState::Off
        );
        assert_eq!(
            primary_display(&dim.replace("=ON", "=DOZE")),
            DisplayState::Off
        );
        assert_eq!(primary_display(""), DisplayState::Unknown);
    }

    #[test]
    fn masks_password_and_parses_bounds() {
        let nodes=parse_nodes(r#"<hierarchy><node text="秘密" password="true" enabled="true" bounds="[0,3][45,65]"/><node text="开启 &amp; 发送" bounds="[0,0][44,50]" clickable="true" /></hierarchy>UI dump"#).unwrap();
        assert_eq!(nodes.len(), 2);
        assert!(nodes[0].sensitive);
        assert!(!nodes[0].text.contains("秘密"));
        assert_eq!(nodes[1].center, [22, 25]);
        assert_eq!(nodes[1].text, "开启 & 发送");
    }
}
