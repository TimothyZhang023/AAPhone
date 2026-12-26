use crate::{
    Host,
    adb::{Device, resolve},
    store::{Background, Incoming, Store},
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::Value;
use std::{
    fs::File,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpStream,
    task::JoinHandle,
    time::{sleep, timeout},
};

const SOCKET: &str = "aaphone_notifications_v1";
const MAX_LINE: u64 = 32 * 1024;

impl Host {
    /// Each desktop or MCP instance can take over on exit of the current receiver.
    /// The OS file lock and SQLite commit-before-ACK avoid competing consumers.
    pub fn start_monitor(&self) -> JoinHandle<()> {
        let host = self.clone();
        tokio::spawn(async move {
            loop {
                if let Err(error) = host.monitor().await {
                    let _ = host.db.mark(None, "error", Some(error.to_string()), None);
                }
                sleep(Duration::from_millis(1500)).await;
            }
        })
    }

    async fn monitor(&self) -> Result<()> {
        let lock = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.db.dir.join("receiver.lock"))?;
        match lock.try_lock() {
            Ok(()) => {}
            Err(std::fs::TryLockError::WouldBlock) => return Ok(()),
            Err(e) => return Err(e.into()),
        }
        let mut last_attempt: Option<(String, Instant)> = None;
        let mut pruned = Instant::now();
        loop {
            if pruned.elapsed() > Duration::from_secs(1800) {
                self.db.prune()?;
                pruned = Instant::now();
            }
            let settings = self.db.settings()?;
            let devices = self.adb.devices().await?;
            if let Some(address) = settings.wireless.as_deref()
                && !devices
                    .iter()
                    .any(|d| d.serial == address && d.state == "device")
                && last_attempt
                    .as_ref()
                    .is_none_or(|(addr, time)| addr != address || time.elapsed().as_secs() >= 25)
            {
                last_attempt = Some((address.into(), Instant::now()));
                let adb = self.adb.clone();
                let address = address.to_string();
                tokio::spawn(async move {
                    let _ = adb.connect(&address).await;
                });
            }
            match resolve(&devices, settings.selected.as_deref()) {
                Ok(serial) => {
                    let fallback = match self.receive(&serial).await {
                        Ok(()) => continue,
                        Err(e) => e,
                    };
                    let (state, detail) = self.diagnose(&serial, fallback).await;
                    self.db.mark(Some(&serial), state, detail, None)?;
                    sleep(Duration::from_millis(3200)).await;
                }
                Err(e) => {
                    let state = disconnected_state(&devices);
                    self.db.mark(
                        settings.selected.as_deref(),
                        state,
                        Some(e.to_string()),
                        None,
                    )?;
                    sleep(Duration::from_millis(1800)).await;
                }
            }
        }
    }

    async fn diagnose(&self, serial: &str, error: anyhow::Error) -> (&'static str, Option<String>) {
        const PROBE: &str = concat!(
            "if pm path dev.aaphone.bridge | grep -q '^package:'; then ",
            "if settings get secure enabled_notification_listeners | grep -Fq 'dev.aaphone.bridge/'; ",
            "then echo granted; else echo permission; fi; else echo missing; fi"
        );
        let status = self.adb.shell(serial, &[PROBE]).await;
        match status.as_deref() {
            Ok("missing") => ("missing", Some("Install AAPhone on your phone.".into())),
            Ok("permission") => ("permission", Some("Allow notification access on your phone.".into())),
            Ok("granted") if error.is::<tokio::time::error::Elapsed>() => (
                "unresponsive",
                Some(
                    "The phone app timed out. Open Background settings and check the service, battery optimization and autostart."
                        .into(),
                ),
            ),
            Ok("granted") => (
                "paused",
                Some("Check sync and Background settings on the phone. Android may be restoring the notification service.".into()),
            ),
            _ => ("offline", Some("ADB disconnected. Waiting to reconnect.".into())),
        }
    }

    async fn receive(&self, serial: &str) -> Result<()> {
        let socket = crate::transport::open(self.adb.port, serial, SOCKET).await?;
        let (mut stream, mut status) = handshake(socket).await?;
        self.db.mark(Some(serial), "live", None, status)?;
        let mut heartbeat = Instant::now();
        let mut last_prune = Instant::now();
        loop {
            let json = read_json(&mut stream, 12).await?;
            let settings = self.db.settings()?;
            if settings.selected.as_deref().is_some_and(|s| s != serial) {
                return Ok(());
            }
            let previous = status;
            if json["kind"] == "ping" {
                status = background(&json);
            }
            if heartbeat.elapsed() >= Duration::from_secs(5) || previous != status {
                if settings.selected.is_none() {
                    let devices = self.adb.devices().await?;
                    if resolve(&devices, None).as_deref().ok() != Some(serial) {
                        return Ok(());
                    }
                }
                self.db.mark(Some(serial), "live", None, status)?;
                heartbeat = Instant::now();
            }
            if last_prune.elapsed().as_secs() > 1800 {
                self.db.prune()?;
                last_prune = Instant::now();
            }
            let response = handle_message(&self.db, serial, json)?;
            timeout(
                Duration::from_secs(3),
                stream.get_mut().write_all(response.as_bytes()),
            )
            .await??;
        }
    }
}

fn background(frame: &Value) -> Option<Background> {
    serde_json::from_value(frame.get("background")?.clone()).ok()
}

async fn handshake(stream: TcpStream) -> Result<(BufReader<TcpStream>, Option<Background>)> {
    let mut stream = BufReader::new(stream);
    let hello = read_json(&mut stream, 4).await?;
    ensure!(
        hello["kind"] == "hello" && hello["v"] == 1,
        "Incompatible companion protocol version."
    );
    stream.get_mut().write_all(b"READY 1\n").await?;
    Ok((stream, background(&hello)))
}

fn handle_message(store: &Store, serial: &str, msg: Value) -> Result<String> {
    match msg["kind"].as_str() {
        Some("ping") => Ok("PONG\n".into()),
        Some("posted") => {
            let event: Incoming = serde_json::from_value(msg)?;
            let reply = format!("ACK {}\n", event.id);
            store.record(serial, event)?;
            Ok(reply)
        }
        _ => bail!("Unrecognized phone event."),
    }
}

fn disconnected_state(devices: &[Device]) -> &'static str {
    if devices.iter().filter(|d| d.state == "device").count() > 1 {
        "select"
    } else {
        "offline"
    }
}

async fn read_json(reader: &mut BufReader<TcpStream>, seconds: u64) -> Result<Value> {
    let mut bytes = Vec::with_capacity(2048);
    let n = timeout(
        Duration::from_secs(seconds),
        reader.take(MAX_LINE).read_until(b'\n', &mut bytes),
    )
    .await
    .context("The phone app timed out.")??;
    ensure!(
        n > 0 && bytes.last() == Some(&b'\n'),
        "The notification channel is unavailable or disconnected."
    );
    Ok(serde_json::from_slice(&bytes)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Query;
    use serde_json::json;

    #[test]
    fn report_background_only_while_connected() -> Result<()> {
        assert_eq!(background(&json!({"kind":"ping"})), None);
        assert_eq!(background(&json!({"background":{"running":"yes"}})), None);
        let info = background(
            &json!({"background":{"running":true,"battery_exempt":true,"restricted":false}}),
        )
        .unwrap();
        assert!(info.running && info.battery_exempt && !info.restricted);
        let dir = tempfile::tempdir()?;
        let db = Store::open(dir.path())?;
        db.mark(Some("A"), "live", None, Some(info))?;
        assert_eq!(db.link()?.background, Some(info));
        db.mark(Some("A"), "unresponsive", None, None)?;
        assert!(db.link()?.background.is_none());
        Ok(())
    }

    #[test]
    fn ack_after_commit_and_no_ack_on_invalid_row() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = Store::open(dir.path())?;
        let id = uuid::Uuid::new_v4().to_string();
        let event = json!({"kind":"posted","id":id,"posted_at":1,"package":"dev.test",
            "app":"Test","title":"测试","body":"hello","redacted":false});
        assert_eq!(
            handle_message(&db, "A", event.clone())?,
            format!("ACK {id}\n")
        );
        assert_eq!(
            Store::open(dir.path())?
                .query(&Query::default())?
                .items
                .len(),
            1
        );
        assert_eq!(
            handle_message(&db, "A", event.clone())?,
            format!("ACK {id}\n")
        );
        let mut bad = event;
        bad["id"] = json!("foo\nACK bad");
        assert!(handle_message(&db, "A", bad).is_err());
        assert_eq!(db.query(&Query::default())?.items.len(), 1);
        Ok(())
    }
}
