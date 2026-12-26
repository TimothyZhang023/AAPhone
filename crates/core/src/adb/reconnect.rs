//! A transport reset is scoped to one verified phone. A daemon restart
//! affects other clients too, so it is exposed as a separate desktop action.
use super::{Adb, endpoint, selected};
use crate::Host;
use anyhow::{Result, ensure};

impl Host {
    pub async fn reconnect_selected(&self, serial: &str) -> Result<()> {
        let devices = self.adb.devices().await?;
        let settings = self.db.settings()?;
        let pinned = settings.selected.as_deref();
        if pinned == Some(serial) && !devices.iter().any(|d| d.serial == serial) {
            ensure!(
                endpoint(serial).is_ok(),
                "Check the USB connection to the selected phone."
            );
            self.adb.connect(serial).await?;
            return Ok(());
        }
        let device = selected(&devices, pinned)?;
        ensure!(device.serial == serial, "The selected phone changed.");
        self.adb
            .run(Some(&device.serial), &["reconnect"], 10, None)
            .await?;
        self.adb.identities.lock().await.remove(serial);
        if endpoint(serial).is_ok() {
            tokio::time::sleep(std::time::Duration::from_millis(450)).await;
            self.adb.connect(serial).await?;
        }
        Ok(())
    }
}

impl Adb {
    pub async fn restart_server(&self) -> Result<()> {
        // Do not let environment-provided non-local sockets become restart targets.
        self.server_port()?;
        let mut cache = self.identities.lock().await;
        self.run(None, &["kill-server"], 8, None).await?;
        cache.clear();
        self.run(None, &["start-server"], 12, None).await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn explicit_port_for_cli_and_direct_connections() -> Result<()> {
        let adb = Adb::at("mock-adb".into()).with_port(Some(15037));
        let command = adb.command(Some("TEST_PHONE"));
        let args: Vec<_> = command.as_std().get_args().collect();
        assert_eq!(args, ["-P", "15037", "-s", "TEST_PHONE"]);
        assert_eq!(adb.server_port()?, 15037);
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn scoped_reconnect_and_daemon_restart_use_distinct_commands() -> Result<()> {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("mock-adb");
        let log = dir.path().join("requests");
        std::fs::write(
            &path,
            r#"#!/bin/sh
echo "$*" >> "$0.log"
case "$*" in
    "devices -l") echo "TEST_PHONE device transport_id:1" ;;
    "-s TEST_PHONE shell "*) printf 'mock-chip\n0\n0\nTest\n' ;;
    "-s TEST_PHONE reconnect"|"kill-server"|"start-server") ;;
    *) exit 2 ;;
esac
"#,
        )?;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700))?;
        let host = Host {
            adb: Adb::at(path.clone()).with_port(None),
            db: crate::store::Store::open(dir.path())?,
        };
        assert!(host.reconnect_selected("STALE").await.is_err());
        host.reconnect_selected("TEST_PHONE").await?;
        host.adb.restart_server().await?;
        std::fs::rename(path.with_extension("log"), &log)?;
        let calls = std::fs::read_to_string(log)?;
        assert!(!calls.contains("STALE"));
        assert!(calls.ends_with("-s TEST_PHONE reconnect\nkill-server\nstart-server\n"));
        Ok(())
    }
}
