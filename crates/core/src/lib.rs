//! Shared Android device, notification and screen transport for AAPhone.
pub mod adb;
pub mod android;
pub mod mirror;
mod monitor;
pub mod preferences;
pub mod rotation;
pub mod store;
mod transport;

use adb::{Adb, Device, resolve};
use anyhow::{Result, ensure};
use store::Store;

#[derive(Clone)]
pub struct Host {
    pub adb: Adb,
    pub db: Store,
}

impl Host {
    pub fn local() -> Result<Self> {
        let db = Store::local()?;
        let prefs = db.preferences()?;
        let adb = Adb::discover().with_port(prefs.adb_port);
        Ok(Self { adb, db })
    }

    pub fn select(&self, devices: &[Device], requested: Option<&str>) -> Result<String> {
        let settings = self.db.settings()?;
        resolve(
            devices,
            requested
                .filter(|s| !s.is_empty())
                .or(settings.selected.as_deref()),
        )
    }

    pub async fn target(&self, requested: Option<&str>) -> Result<String> {
        self.select(&self.adb.devices().await?, requested)
    }

    /// Desktop and LAN actions are bound to the current selection. A stale
    /// view cannot override it by supplying the previous phone's serial.
    pub async fn require_selected(&self, expected: &str) -> Result<Device> {
        let devices = self.adb.devices().await?;
        let settings = self.db.settings()?;
        let active = adb::selected(&devices, settings.selected.as_deref())?;
        ensure!(active.serial == expected, "The selected phone changed.");
        Ok(active.clone())
    }
}
