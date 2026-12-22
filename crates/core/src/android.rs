use crate::{
    adb::{Adb, valid_package},
    mirror,
    store::{clean, sensitive},
};
use anyhow::{Context, Result, bail, ensure};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::LazyLock;

#[derive(Debug, Serialize)]
pub struct Info {
    pub serial: String,
    pub model: String,
    pub android: String,
    pub sdk: String,
    pub width: u32,
    pub height: u32,
    pub battery: Option<u8>,
    pub charging: bool,
    pub foreground: Option<String>,
}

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
        serde_json::from_value(json!(value)).context("不支持的 Android 按键")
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

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    Tap {
        x: u32,
        y: u32,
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

fn parse_info(serial: &str, reply: &str) -> Result<Info> {
    let mut lines = reply.lines();
    let model = lines.next().unwrap_or_default().trim().to_owned();
    let android = lines.next().unwrap_or_default().trim().to_owned();
    let sdk = lines.next().unwrap_or_default().trim().to_owned();
    static CUR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\bcur=(\d+)x(\d+)").unwrap());
    static SIZE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"size:\s*(\d+)x(\d+)").unwrap());
    static PACKAGE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"([a-zA-Z0-9_.]+)/[.a-zA-Z0-9_$]+").unwrap());
    // scrcpy and external monitors may be listed before the phone's own display.
    // Older Android versions omit the display headers entirely.
    let mut main_display = !reply.contains("Display: mDisplayId=");
    let mut current_size = None;
    let mut battery = None;
    let mut charging = false;
    let mut foreground = None;
    for row in lines.map(str::trim) {
        if let Some(display) = row.strip_prefix("Display: mDisplayId=") {
            main_display = display.split_whitespace().next() == Some("0");
        }
        if main_display && current_size.is_none() {
            current_size = CUR.captures(row);
        }
        if let Some(value) = row.strip_prefix("level:") {
            battery = value.trim().parse::<u8>().ok();
        }
        if let Some(value) = row.strip_prefix("status:") {
            charging = matches!(value.trim(), "2" | "5");
        }
        if main_display
            && foreground.is_none()
            && (row.contains("mCurrentFocus=") || row.contains("mFocusedApp="))
            && let Some(group) = PACKAGE.captures(row)
        {
            foreground = Some(group[1].to_owned());
        }
    }
    let dims = current_size
        .or_else(|| SIZE.captures_iter(reply).last())
        .context("无法读取手机屏幕尺寸")?;
    let width = dims[1].parse()?;
    let height = dims[2].parse()?;
    ensure!(width > 0 && height > 0, "手机屏幕尺寸无效");
    Ok(Info {
        serial: serial.into(),
        model,
        android,
        sdk,
        width,
        height,
        battery,
        charging,
        foreground,
    })
}

fn parse_nodes(output: &str) -> Result<Vec<Node>> {
    let start = output
        .find("<hierarchy")
        .context("当前界面无法读取 UI 树，可改用截图")?;
    let end = output.rfind("</hierarchy>").context("不完整的 UI 树")? + "</hierarchy>".len();
    ensure!(
        start < end && end - start <= 8 * 1024 * 1024,
        "界面层级数据异常"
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
            "[已隐藏]".to_owned()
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
        "手机未返回有效的 PNG 截图"
    );
    let width = u32::from_be_bytes(png[16..20].try_into().unwrap());
    let height = u32::from_be_bytes(png[20..24].try_into().unwrap());
    ensure!(
        (1..=16384).contains(&width) && (1..=16384).contains(&height),
        "无效的截图尺寸"
    );
    Ok((width, height))
}

fn direct_input(text: &str) -> Result<String> {
    ensure!(
        !text.is_empty() && text.len() <= 1024,
        "直接输入长度应在 1–1024 字节之间"
    );
    ensure!(
        text.bytes().all(|b| (32..=126).contains(&b)) && !text.contains("%s"),
        "包含中文、换行或 %s 的文本请使用粘贴模式。粘贴会覆盖手机剪贴板"
    );
    // adb joins shell arguments. Quote the full argument for Android sh, including single quotes.
    Ok(format!(
        "'{}'",
        text.replace('\'', "'\\''").replace(' ', "%s")
    ))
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

impl Adb {
    async fn display_state(&self, serial: &str) -> Result<DisplayState> {
        const PROBE: &str = "dumpsys display | grep -E '^[[:space:]]*(mDisplayId=|mPowerRequest=policy=|mScreenState=)' || true";
        if let Ok(output) = crate::transport::probe(serial, PROBE).await {
            let state = primary_display(&output);
            if !matches!(state, DisplayState::Unknown) {
                return Ok(state);
            }
        }
        Ok(primary_display(&self.shell(serial, &[PROBE]).await?))
    }

    // Passive only. A mouse entering the preview must never wake a sleeping device.
    pub(crate) async fn screen_bright(&self, serial: &str) -> bool {
        matches!(self.display_state(serial).await, Ok(DisplayState::Bright))
    }

    /// Some phones consume the first touch after the idle timeout. Only brighten
    /// an already-on main display, and never replay the user's gesture.
    pub(crate) async fn prepare_touch(&self, serial: &str) -> Result<()> {
        match self.display_state(serial).await? {
            DisplayState::Off => bail!("屏幕已关闭，请先唤醒手机并核对界面"),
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
                bail!("屏幕尚未恢复亮度，未发送触摸操作")
            }
            DisplayState::Unknown | DisplayState::Bright => Ok(()),
        }
    }

    pub async fn info(&self, serial: &str) -> Result<Info> {
        const PROBE: &str = concat!(
            "name=$(getprop ro.product.marketname); ",
            "if [ -z \"$name\" ] || [ \"$name\" = unknown ]; then getprop ro.product.model; ",
            "else echo \"$name\"; fi; getprop ro.build.version.release; ",
            "getprop ro.build.version.sdk; wm size; ",
            "dumpsys window displays | grep -E 'Display: mDisplayId=|cur=|mCurrentFocus=|mFocusedApp='; ",
            "dumpsys battery | grep -E 'level:|status:'"
        );
        let reply = self.shell(serial, &[PROBE]).await?;
        parse_info(serial, &reply)
    }
    pub async fn screenshot(&self, serial: &str) -> Result<Vec<u8>> {
        let png = self.exec_out(serial, &["screencap", "-p"]).await?;
        png_size(&png)?;
        ensure!(png.len() <= 32 * 1024 * 1024, "截图超出 32 MiB 限制");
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
            "请填写完整的文字、描述或资源 ID"
        );
        let nodes = self.nodes(serial).await?;
        let mut found = nodes.iter().filter(|n| {
            n.enabled
                && !n.sensitive
                && (n.text == selector || n.description == selector || n.resource == selector)
        });
        let selected = found.next().context("没有唯一可用的匹配项，请先读取界面")?;
        ensure!(
            found.next().is_none(),
            "存在多个匹配项，请用界面树中的具体坐标点击"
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
        let check = |info: &Info, x: u32, y: u32| -> Result<()> {
            ensure!(
                x < info.width && y < info.height,
                "坐标不在 {}×{} 屏幕内，请重新读取界面",
                info.width,
                info.height
            );
            Ok(())
        };
        let result = match action {
            Tap { x, y } => {
                check(&self.info(serial).await?, x, y)?;
                self.prepare_touch(serial).await?;
                self.shell(serial, &["input", "tap", &x.to_string(), &y.to_string()])
                    .await?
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
                    "滑动或长按时长应在 50–5000 ms 之间"
                );
                let info = self.info(serial).await?;
                check(&info, x1, y1)?;
                check(&info, x2, y2)?;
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
            Text { text, paste: true } => {
                mirror::paste(self, serial, &text).await?;
                return Ok(
                    json!({"serial":serial,"dispatched":true,"clipboard_replaced":true,"verify_input":true}),
                );
            }
            Text { text, paste: false } => {
                let input = direct_input(&text)?;
                let result = self
                    .shell(serial, &["input", "text", &input])
                    .await
                    .map_err(|_| anyhow::anyhow!("直接输入失败，请检查输入框"))?;
                ensure!(
                    !result.contains("Exception") && !result.contains("Error"),
                    "Android 拒绝输入，请检查输入框"
                );
                return Ok(
                    json!({"serial":serial,"dispatched":true,"clipboard_replaced":false,"verify_input":true}),
                );
            }
            Launch { package } => {
                ensure!(valid_package(&package), "应用包名无效");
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
                    .context("没有找到此应用的启动入口，请检查包名及安装状态")?;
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
                ensure!(valid_package(&package), "应用包名无效");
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
            bail!("Android 拒绝执行操作。{}", clean(&result, 300));
        }
        Ok(json!({"serial":serial,"dispatched":true}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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
    fn use_rotated_and_overridden_dimensions() {
        let data = "Phone\n15\n35\nPhysical size: 720x1600\nOverride size: 540x1200\ncur=1200x540 app=...\n  mCurrentFocus=Window{x u0 com.test/.Main}\nlevel: 74\nstatus: 2";
        let info = parse_info("D", data).unwrap();
        assert_eq!((info.width, info.height), (1200, 540));
        assert_eq!(info.foreground.as_deref(), Some("com.test"));
        assert_eq!(info.battery, Some(74));
        assert!(info.charging);
        assert_eq!(
            parse_info("D", data.split("cur=").next().unwrap())
                .unwrap()
                .width,
            540
        );
    }
    #[test]
    fn ignore_virtual_displays_during_mirroring() {
        let data = concat!(
            "Phone\n15\n35\nPhysical size: 720x1600\n",
            "  Display: mDisplayId=6\n init=486x1080 cur=486x1080\n",
            " mCurrentFocus=Window{x u0 com.virtual/.Player}\n",
            "  Display: mDisplayId=0 (organized)\n init=720x1600 cur=1600x720\n",
            " mCurrentFocus=null\n mFocusedApp=ActivityRecord{x u0 com.real/.Main}\n",
            "  Display: mDisplayId=10\n cur=320x500\nlevel: 75\n"
        );
        let info = parse_info("D", data).unwrap();
        assert_eq!((info.width, info.height), (1600, 720));
        assert_eq!(info.foreground.as_deref(), Some("com.real"));
        assert_eq!(info.battery, Some(75));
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
    #[test]
    fn direct_input_quoting() {
        assert_eq!(
            direct_input("it's $HOME; &x").unwrap(),
            r#"'it'\''s%s$HOME;%s&x'"#
        );
        for bad in ["hello\nworld", "a%sb", "你好", ""] {
            assert!(direct_input(bad).is_err());
        }
    }
}
