//! Shared Android device, notification and screen transport for AAPhone.
pub mod adb;
pub mod android;
pub mod mirror;
mod monitor;
pub mod rotation;
pub mod store;
mod transport;

use adb::{Adb, Device, resolve};
use anyhow::Result;
use store::Store;

#[derive(Clone)]
pub struct Host {
    pub adb: Adb,
    pub db: Store,
}

impl Host {
    pub fn local() -> Result<Self> {
        Ok(Self {
            adb: Adb::discover(),
            db: Store::local()?,
        })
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
}
