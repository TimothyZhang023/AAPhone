//! Always address the physical default display. scrcpy creates other displays,
//! and a tablet's natural orientation can be landscape.
use crate::adb::Adb;
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use std::time::Duration;

#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    Auto,
    Lock,
    Portrait,
    Landscape,
    ReversePortrait,
    ReverseLandscape,
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Change {
    pub mode: Option<Mode>,
    pub force: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct Rotation {
    pub mode: Mode,
    pub actual: Option<Mode>,
    pub forced: Option<bool>,
    #[serde(skip)]
    natural_landscape: bool,
}

fn orientations(landscape: bool) -> [Mode; 4] {
    use Mode::*;
    if landscape {
        [Landscape, ReversePortrait, ReverseLandscape, Portrait]
    } else {
        [Portrait, Landscape, ReversePortrait, ReverseLandscape]
    }
}

fn parse(reply: &str) -> Result<Rotation> {
    let mut lines = reply.lines().map(str::trim);
    let mode = lines.next().context("设备未报告旋转状态")?;
    let forced = match lines.next() {
        Some("enabled") => Some(true),
        Some("default" | "disabled") => Some(false),
        _ => None,
    };
    let mut primary = false;
    let mut actual = None;
    let mut natural_landscape = None;
    for line in lines {
        if let Some(size) = line.strip_prefix("Physical size: ")
            && let Some((w, h)) = size.split_once('x')
        {
            natural_landscape = Some(w.parse::<u32>()? > h.parse::<u32>()?);
        }
        if let Some(d) = line.strip_prefix("Display: mDisplayId=") {
            primary = d.split_whitespace().next() == Some("0");
        } else if primary && let Some(value) = line.strip_prefix("mRotation=") {
            actual = match value.split_whitespace().next() {
                Some("0" | "ROTATION_0") => Some(0),
                Some("1" | "ROTATION_90") => Some(1),
                Some("2" | "ROTATION_180") => Some(2),
                Some("3" | "ROTATION_270") => Some(3),
                _ => None,
            };
        }
    }
    let natural_landscape = natural_landscape.context("无法判断设备的自然方向")?;
    let options = orientations(natural_landscape);
    let mode = match mode {
        "free" => Mode::Auto,
        "lock 0" => options[0],
        "lock 1" => options[1],
        "lock 2" => options[2],
        "lock 3" => options[3],
        _ => bail!("此设备不支持系统方向控制"),
    };
    Ok(Rotation {
        mode,
        actual: actual.map(|i| options[i]),
        forced,
        natural_landscape,
    })
}

impl Adb {
    async fn read_rotation(&self, serial: &str) -> Result<Rotation> {
        const PROBE: &str = concat!(
            "wm user-rotation -d 0; ",
            "wm fixed-to-user-rotation -d 0 2>/dev/null || echo unknown; ",
            "wm size; dumpsys window displays | grep -E 'Display: mDisplayId=|^ +mRotation='"
        );
        parse(&self.shell(serial, &[PROBE]).await?)
    }

    pub async fn rotation(&self, serial: &str, change: Change) -> Result<Rotation> {
        let initial = self.read_rotation(serial).await?;
        let Some(mode) = change.mode else {
            ensure!(change.force.is_none(), "先指定需要锁定的方向");
            return Ok(initial);
        };
        ensure!(
            mode != Mode::Auto || change.force != Some(true),
            "自动旋转不能强制锁定"
        );
        let force = if mode == Mode::Auto {
            Some(false)
        } else {
            change.force
        };
        ensure!(
            force != Some(true) || initial.forced.is_some(),
            "设备不支持覆盖应用方向"
        );
        let expected = match mode {
            Mode::Auto => Mode::Auto,
            Mode::Lock => initial.actual.context("无法判断主屏幕当前方向")?,
            other => other,
        };
        let args = if expected == Mode::Auto {
            "free"
        } else {
            let i = orientations(initial.natural_landscape)
                .iter()
                .position(|m| *m == expected)
                .context("无法设置此方向")?;
            ["lock 0", "lock 1", "lock 2", "lock 3"][i]
        };
        self.shell(serial, &["wm", "user-rotation", "-d", "0", args])
            .await?;
        if let (Some(old), Some(enable)) = (initial.forced, force)
            && old != enable
        {
            let fixed = if enable { "enabled" } else { "default" };
            self.shell(serial, &["wm", "fixed-to-user-rotation", "-d", "0", fixed])
                .await?;
        }
        tokio::time::sleep(Duration::from_millis(220)).await;
        let current = self.read_rotation(serial).await?;
        ensure!(current.mode == expected, "系统未应用方向设置");
        if let (Some(actual), Some(wanted)) = (current.forced, force) {
            ensure!(actual == wanted, "系统未应用强制锁定");
        }
        Ok(current)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ignores_virtual_displays_and_separates_requested_from_actual() {
        let r = parse(concat!(
            "lock 1\ndefault\nPhysical size: 1080x2400\n",
            "Display: mDisplayId=9\n mRotation=1\n",
            "Display: mDisplayId=0 (organized)\n mRotation=0 mDeferredRotationPauseCount=0\n",
            "Display: mDisplayId=3\n mRotation=3"
        ))
        .unwrap();
        assert_eq!(r.mode, Mode::Landscape);
        assert_eq!(r.actual, Some(Mode::Portrait));
        assert_eq!(r.forced, Some(false));
        assert_eq!(
            parse("free\nenabled\nPhysical size: 2200x1600")
                .unwrap()
                .mode,
            Mode::Auto
        );
        assert_eq!(
            parse("lock 0\nenabled\nPhysical size: 2200x1600")
                .unwrap()
                .mode,
            Mode::Landscape
        );
        assert!(parse("lock 7\ndefault\nPhysical size: 100x200").is_err());
        assert!(serde_json::from_str::<Change>(r#"{"mode":"other; command"}"#).is_err());
        assert!(serde_json::from_str::<Change>(r#"{"mode":"lock","display":2}"#).is_err());
    }
}
