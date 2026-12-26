//! App settings have their own row, separate from the frequently updated phone selection.
use crate::store::Store;
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};

pub const LAN_PORT: u16 = 8843;
pub const ADB_PORT: u16 = 5037;

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum LogLevel {
    Off,
    Error,
    Warn,
    #[default]
    Info,
    Debug,
    Trace,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ScreenOnConnect {
    Keep,
    Wake,
    Off,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct Preferences {
    pub lan_port: u16,
    // None preserves existing Android platform-tools environment overrides.
    pub adb_port: Option<u16>,
    pub log_level: LogLevel,
    pub log_size_mb: u8,
    pub close_to_tray: bool,
    pub start_in_tray: bool,
    // Missing on older installs. Only the desktop WebView can import its old choice.
    pub screen_on_connect: Option<ScreenOnConnect>,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            lan_port: LAN_PORT,
            adb_port: None,
            log_level: LogLevel::Info,
            log_size_mb: 5,
            close_to_tray: !cfg!(target_os = "linux"),
            start_in_tray: false,
            screen_on_connect: None,
        }
    }
}

impl Preferences {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            self.lan_port >= 1024 && self.adb_port.is_none_or(|p| p >= 1024),
            "端口须为 1024 至 65535 之间的整数"
        );
        ensure!(
            self.lan_port
                != crate::transport::address(self.adb_port).map_or(ADB_PORT, |a| a.port()),
            "局域网端口与 ADB 服务端口不能相同"
        );
        ensure!(
            (1..=50).contains(&self.log_size_mb),
            "每份日志大小应在 1 至 50 MB 之间"
        );
        Ok(())
    }
}

impl Store {
    pub fn preferences(&self) -> Result<Preferences> {
        self.setting("preferences")
    }

    pub fn save_preferences(&self, prefs: &Preferences) -> Result<()> {
        prefs.validate()?;
        self.set("preferences", prefs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn screen_choice_distinguishes_legacy_settings_from_explicit_keep() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open(dir.path())?;
        store.set("preferences", &serde_json::json!({"lanPort": 9443}))?;
        let mut prefs = store.preferences()?;
        assert_eq!(prefs.screen_on_connect, None);
        for mode in [
            ScreenOnConnect::Off,
            ScreenOnConnect::Wake,
            ScreenOnConnect::Keep,
        ] {
            prefs.screen_on_connect = Some(mode);
            store.save_preferences(&prefs)?;
            let saved = Store::open(dir.path())?.preferences()?;
            assert_eq!(saved.screen_on_connect, Some(mode));
            assert_eq!(saved.lan_port, 9443);
        }
        assert!(serde_json::from_str::<Preferences>(r#"{"screenOnConnect":"sleep"}"#).is_err());
        Ok(())
    }

    #[test]
    fn preserves_selection_and_rejects_invalid_ports() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open(dir.path())?;
        let mut p = store.preferences()?;
        assert_eq!(p.log_level, LogLevel::Info);
        assert_eq!(p.lan_port, 8843);
        assert_eq!(p.adb_port, None);
        p.adb_port = Some(15037);
        p.log_level = LogLevel::Debug;
        store.save_preferences(&p)?;
        store.save_settings(&Default::default())?;
        assert_eq!(Store::open(dir.path())?.preferences()?, p);
        for port in [0, 1023, 15037] {
            assert!(
                store
                    .save_preferences(&Preferences {
                        lan_port: port,
                        ..p
                    })
                    .is_err()
            );
        }
        assert!(
            store
                .save_preferences(&Preferences {
                    log_size_mb: 0,
                    ..p
                })
                .is_err()
        );
        assert_eq!(store.preferences()?, p);
        Ok(())
    }
}
