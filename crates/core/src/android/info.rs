//! Keep the regular dashboard and coordinate probes independent of focus
//! queries. Never expose titles or window identities in the device info.
use super::{DisplayState, POWER_PROBE, primary_display};
use crate::adb::Adb;
use anyhow::{Context, Result, ensure};
use regex::Regex;
use serde::Serialize;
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

#[derive(Debug, Serialize)]
pub struct Overview {
    android: String,
    #[serde(flatten)]
    display: Display,
}

#[derive(Debug, Serialize)]
pub(super) struct Display {
    width: u32,
    height: u32,
    battery: Option<u8>,
    charging: bool,
    #[serde(skip)]
    foreground: Option<String>,
}

impl Display {
    pub(super) fn map_frame(&self, x: u16, y: u16, width: u16, height: u16) -> Result<(u32, u32)> {
        // Screenshot pixels are usually 1:1. Only rescale a matching aspect
        // ratio, never a stale portrait selection after a rotation.
        let ratio = (self.width as f64 * height as f64) / (self.height as f64 * width as f64);
        ensure!(
            x < width && y < height && (ratio - 1.).abs() <= 0.015,
            "The display changed. Check the screenshot again."
        );
        let scale = |p: u16, from: u16, to: u32| {
            ((2 * p as u64 + 1) * to as u64 / (2 * from as u64)) as u32
        };
        let point = (scale(x, width, self.width), scale(y, height, self.height));
        self.check(point.0, point.1)?;
        Ok(point)
    }
    pub(super) fn check(&self, x: u32, y: u32) -> Result<()> {
        ensure!(
            x < self.width && y < self.height,
            "Coordinates are outside the screen. Read the screen again · {}×{}",
            self.width,
            self.height
        );
        Ok(())
    }
}

// scrcpy may add a display before or after the phone's own display. Older
// Android versions have no display headers. Keep global rows such as battery
// status even after a secondary display.
fn display_rows(reply: &str) -> impl Iterator<Item = (bool, &str)> {
    const HEADER: &str = "Display: mDisplayId=";
    let mut primary = !reply.contains(HEADER);
    reply.lines().map(str::trim).map(move |row| {
        if let Some(display) = row.strip_prefix(HEADER) {
            primary = display.split_whitespace().next() == Some("0");
        }
        (primary, row)
    })
}

// A package name alone cannot distinguish two windows of the same app.
// A window identity still cannot distinguish two fields in that window.
fn primary_focus(reply: &str) -> Option<&str> {
    let mut focused = display_rows(reply)
        .filter(|(primary, _)| *primary)
        .filter_map(|(_, row)| row.strip_prefix("mCurrentFocus="));
    let window = focused.next()?.strip_prefix("Window{")?.strip_suffix('}')?;
    let (id, _) = window.split_once(char::is_whitespace)?;
    (!id.is_empty() && focused.next().is_none()).then_some(id)
}

fn parse_display(reply: &str) -> Result<Display> {
    static CUR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\bcur=(\d+)x(\d+)").unwrap());
    static SIZE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"size:\s*(\d+)x(\d+)").unwrap());
    static PACKAGE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"([a-zA-Z0-9_.]+)/[.a-zA-Z0-9_$]+").unwrap());
    let mut current_size = None;
    let mut battery = None;
    let mut charging = false;
    let mut foreground = None;
    for (main_display, row) in display_rows(reply) {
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
        .context("Could not read the phone screen size.")?;
    let width = dims[1].parse()?;
    let height = dims[2].parse()?;
    ensure!(width > 0 && height > 0, "Invalid phone screen size.");
    Ok(Display {
        width,
        height,
        battery,
        charging,
        foreground,
    })
}

fn parse_info(serial: &str, reply: &str) -> Result<Info> {
    let mut lines = reply.lines();
    let model = lines.next().unwrap_or_default().trim().to_owned();
    let android = lines.next().unwrap_or_default().trim().to_owned();
    let sdk = lines.next().unwrap_or_default().trim().to_owned();
    let Display {
        width,
        height,
        battery,
        charging,
        foreground,
    } = parse_display(reply)?;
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

const SIZE: &str = "wm size; dumpsys window displays | grep -E 'Display: mDisplayId=|cur='";
// Read only the current primary extent and power policy in one ADB round trip.
// Avoid starting wm unless an older phone omits the current dimensions.
static TOUCH_PROBE: LazyLock<String> = LazyLock::new(|| {
    format!("dumpsys window displays | grep -E 'Display: mDisplayId=|cur='; {POWER_PROBE}")
});

impl Adb {
    pub(super) async fn focused_window(&self, serial: &str) -> Result<String> {
        const PROBE: &str =
            "dumpsys window displays | grep -E 'Display: mDisplayId=|mCurrentFocus='";
        const ERROR: &str = "Cannot verify the focused window. Check the field before continuing.";
        let reply = crate::transport::probe(self.port, serial, PROBE)
            .await
            .context(ERROR)?;
        primary_focus(&reply).map(str::to_owned).context(ERROR)
    }

    async fn read_display(&self, serial: &str, probe: &'static str) -> Result<String> {
        match crate::transport::probe(self.port, serial, probe).await {
            Ok(data) => Ok(data),
            Err(_) => self.shell(serial, &[probe]).await,
        }
    }

    pub(super) async fn bounds(&self, serial: &str) -> Result<Display> {
        parse_display(&self.read_display(serial, SIZE).await?)
    }

    pub(super) async fn touch_display(&self, serial: &str) -> Result<(Display, DisplayState)> {
        let reply = self.read_display(serial, &TOUCH_PROBE).await?;
        let display = match parse_display(&reply) {
            Ok(display) => display,
            Err(_) => parse_display(&self.read_display(serial, "wm size").await?)?,
        };
        Ok((display, primary_display(&reply)))
    }

    pub async fn overview(&self, serial: &str) -> Result<Overview> {
        const PROBE: &str = concat!(
            "getprop ro.build.version.release; wm size; ",
            "dumpsys window displays | grep -E 'Display: mDisplayId=|cur='; ",
            "dumpsys battery | grep -E 'level:|status:'"
        );
        let reply = self.read_display(serial, PROBE).await?;
        let android = reply.lines().next().unwrap_or_default().trim().to_owned();
        Ok(Overview {
            android,
            display: parse_display(&reply)?,
        })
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
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn require_one_complete_primary_window_without_retaining_titles() {
        let other = "Display: mDisplayId=2\n  mCurrentFocus=Window{abcd u0 app/Second}\n";
        let main = "  mCurrentFocus=Window{1234 u0 app/Main}\n";
        assert_eq!(primary_focus(main), Some("1234"));
        for reply in [
            format!("{other}Display: mDisplayId=0 (organized)\n{main}"),
            format!("Display: mDisplayId=0\n{main}{other}"),
        ] {
            assert_eq!(primary_focus(&reply), Some("1234"));
        }
        assert_eq!(primary_focus(other), None);
        assert_eq!(primary_focus("mCurrentFocus=null"), None);
        assert_eq!(primary_focus("mCurrentFocus=Window{1234 u0"), None);
        assert_eq!(primary_focus(&format!("{main}{main}")), None);
        assert_eq!(
            primary_focus("mFocusedApp=ActivityRecord{1234 u0 app/Main}"),
            None
        );
    }

    #[test]
    fn overview_only_includes_display_and_battery_fields() {
        let display =
            parse_display("cur=720x1600\nmCurrentFocus=u0 com.test/.App\nlevel: 80\nstatus: 5")
                .unwrap();
        assert!(display.check(719, 1599).is_ok());
        assert!(display.check(720, 0).is_err());
        assert!(display.check(0, 1600).is_err());
        let data = serde_json::to_value(Overview {
            android: "15".into(),
            display,
        })
        .unwrap();
        assert_eq!(
            data,
            serde_json::json!({"android":"15","width":720,"height":1600,"battery":80,"charging":true})
        );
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
}
