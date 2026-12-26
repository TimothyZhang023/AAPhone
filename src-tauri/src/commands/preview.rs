//! A desktop preview pulls one complete frame at a time. The shared capture
//! ring stays in Rust, where lag and keyframe recovery can be handled before
//! any stale packets are queued in the WebView.
mod sound;
use super::{Reply, message};
use crate::capture::{Controller, Feed, Pool, PreviewPolicy};
use aaphone_core::{
    Host,
    android::{Action, Key},
    mirror::{DisplayOff, StreamInput, VideoConfig, VideoOptions},
};
use serde_json::{Value, json};
pub use sound::*;
use std::sync::Arc;
use tauri::{State, ipc::Response};
use tokio::sync::{Mutex, Notify};
use tokio_util::sync::CancellationToken;

struct Reader {
    feed: Mutex<Feed>,
    resync: Notify,
    ended: CancellationToken,
}

impl Reader {
    async fn next(&self) -> Reply<Response> {
        // Never let concurrent requests drain the same stream out of order.
        let mut feed = self
            .feed
            .try_lock()
            .map_err(|_| "A video frame is already being read.")?;
        loop {
            tokio::select! {
                biased;
                _ = self.ended.cancelled() => return Err("The preview session ended.".into()),
                _ = self.resync.notified() => feed.resync(),
                packet = feed.next_frame() => return packet
                    .map(|frame| Response::new(frame.into_desktop()))
                    .map_err(|_| {
                        crate::logs::record(aaphone_core::preferences::LogLevel::Warn, "preview.stream_ended");
                        "The video connection was interrupted.".into()
                    }),
            }
        }
    }
}

struct Subscription {
    control: Arc<Controller>,
    reader: Arc<Reader>,
}

impl Subscription {
    fn new(video: Feed, control: Arc<Controller>) -> Self {
        Self {
            control,
            reader: Arc::new(Reader {
                feed: Mutex::new(video),
                resync: Notify::new(),
                ended: CancellationToken::new(),
            }),
        }
    }
}

impl Drop for Subscription {
    fn drop(&mut self) {
        // A static display may not emit another packet. Wake a blocked IPC
        // read as soon as the window hides or the selected device changes.
        self.reader.ended.cancel();
    }
}

struct Running {
    serial: String,
    id: u32,
    requested: VideoConfig,
    effective: VideoConfig,
    policy: PreviewPolicy,
    subscription: Option<Subscription>,
}

#[derive(Default)]
pub struct MirrorSlot {
    running: Mutex<Option<Running>>,
    pool: Pool,
    sound: sound::OutputSlot,
    display: Mutex<Option<(String, Arc<DisplayOff>)>>,
}

impl MirrorSlot {
    pub fn new(pool: Pool) -> Self {
        Self {
            pool,
            ..Self::default()
        }
    }
    pub(super) async fn retain_display(&self, target: Option<&str>) {
        self.sound.retain(target).await;
        let mut display = self.display.lock().await;
        if display
            .as_ref()
            .is_some_and(|(s, _)| Some(s.as_str()) != target)
        {
            display.take();
        }
    }
    async fn close(&self, id: u32) {
        let mut slot = self.running.lock().await;
        if slot.as_ref().is_some_and(|v| v.id == id) {
            slot.take();
        }
    }

    // The frontend keeps its decoder when only the selection preference changes.
    // Keep the matching video and control sockets alive for that decoder too.
    pub(super) async fn retain_target(&self, target: Option<&str>) {
        self.retain_display(target).await;
        let mut slot = self.running.lock().await;
        if slot
            .as_ref()
            .is_some_and(|v| Some(v.serial.as_str()) != target)
        {
            slot.take();
        }
    }

    async fn controller(&self, serial: &str, id: Option<u32>) -> Option<Arc<Controller>> {
        let slot = self.running.lock().await;
        slot.as_ref()
            .filter(|running| running.serial == serial && id.is_none_or(|id| running.id == id))
            .and_then(|running| running.subscription.as_ref())
            .map(|s| s.control.clone())
    }

    async fn reader(&self, serial: &str, id: u32) -> Option<Arc<Reader>> {
        let slot = self.running.lock().await;
        slot.as_ref()
            .filter(|v| v.serial == serial && v.id == id)
            .and_then(|v| v.subscription.as_ref())
            .map(|s| s.reader.clone())
    }

    // WebView2 can freeze page timers before its visibilitychange delay
    // expires. Release both native resources even if JS never runs.
    pub async fn suspend(&self) {
        self.sound.retain(None).await;
        if let Some(running) = self.running.lock().await.as_mut() {
            running.subscription.take();
        }
    }

    pub(super) fn reconfigure(&self) -> Option<u32> {
        let slot = self.running.try_lock().ok()?;
        let running = slot.as_ref()?;
        if running.subscription.is_none() {
            return Some(running.id);
        }
        self.pool
            .desktop_changed(
                &running.serial,
                running.requested,
                running.policy,
                running.effective,
            )
            .then_some(running.id)
    }
}

#[tauri::command]
pub async fn blank_display(
    host: State<'_, Host>,
    mirror: State<'_, MirrorSlot>,
    serial: String,
) -> Reply<()> {
    let mut display = mirror.display.lock().await;
    host.require_selected(&serial).await.map_err(message)?;
    let session = mirror
        .pool
        .displays
        .blank(&host, &serial)
        .await
        .map_err(message)?;
    *display = Some((serial, session));
    Ok(())
}

#[tauri::command]
pub async fn device_action(
    host: State<'_, Host>,
    mirror: State<'_, MirrorSlot>,
    serial: String,
    action: Action,
) -> Reply<Value> {
    host.require_selected(&serial).await.map_err(message)?;
    if matches!(action, Action::Key { key: Key::Wake }) {
        mirror.pool.displays.restore(&serial).await;
    }
    if let Action::Text {
        ref text,
        paste: true,
    } = action
        && let Some(ctrl) = mirror.controller(&serial, None).await
    {
        ctrl.paste(text).await.map_err(message)?;
        return Ok(json!({"serial":serial,"dispatched":true,"clipboard_replaced":true}));
    }
    host.adb.act(&serial, action).await.map_err(message)
}

#[tauri::command]
pub async fn mirror_start(
    host: State<'_, Host>,
    mirror: State<'_, MirrorSlot>,
    serial: String,
    id: u32,
    options: VideoOptions,
    flexible: Option<bool>,
) -> Reply<Value> {
    let config = options.resolve(false).map_err(message)?;
    let mut slot = mirror.running.lock().await;
    host.require_selected(&serial).await.map_err(message)?;
    slot.take();
    let policy = if options.mbps != 0 {
        PreviewPolicy::Fixed
    } else if flexible.unwrap_or(false) && options.size != 0 {
        PreviewPolicy::AutoSize
    } else {
        PreviewPolicy::AutoBitrate
    };
    let (video, control) = mirror
        .pool
        .subscribe(&host.adb, &serial, config, policy)
        .await
        .map_err(message)?;
    crate::logs::record(
        aaphone_core::preferences::LogLevel::Debug,
        "preview.started",
    );
    let effective = video.config();
    *slot = Some(Running {
        serial,
        id,
        requested: config,
        effective,
        policy,
        subscription: Some(Subscription::new(video, control)),
    });
    Ok(
        json!({"bitrate":effective.bitrate(),"fps":effective.fps(),"sharedSize":effective.size() != config.size()}),
    )
}

#[tauri::command]
pub async fn mirror_frame(
    mirror: State<'_, MirrorSlot>,
    serial: String,
    id: u32,
) -> Reply<Response> {
    // Release the session lock before waiting for video. Touch, resync and
    // shutdown must also work when the phone is showing a static picture.
    let reader = mirror
        .reader(&serial, id)
        .await
        .ok_or("The preview session ended.")?;
    reader.next().await
}

#[tauri::command]
pub async fn mirror_resync(mirror: State<'_, MirrorSlot>, serial: String, id: u32) -> Reply<()> {
    if let Some(reader) = mirror.reader(&serial, id).await {
        reader.resync.notify_one();
    }
    Ok(())
}

#[tauri::command]
pub async fn mirror_stop(mirror: State<'_, MirrorSlot>, id: u32) -> Reply<()> {
    mirror.close(id).await;
    Ok(())
}

#[tauri::command]
pub async fn touch(
    mirror: State<'_, MirrorSlot>,
    serial: String,
    id: u32,
    event: StreamInput,
) -> Reply<()> {
    let Some(controller) = mirror.controller(&serial, Some(id)).await else {
        return Err("The preview session ended.".into());
    };
    controller.input(event).await.map_err(message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::save_selection;
    use aaphone_core::{adb::Adb, store::Store};
    use anyhow::Result;
    use std::time::Duration;

    #[tokio::test]
    #[ignore = "requires one explicitly selected phone with an H.264 encoder"]
    async fn selection_preserves_same_phone_stream() -> Result<()> {
        let serial = std::env::var("AAPHONE_PHONE_SERIAL")?;
        let dir = tempfile::tempdir()?;
        let host = Host {
            adb: Adb::discover(),
            db: Store::open(dir.path())?,
        };
        anyhow::ensure!(
            host.target(None).await? == serial,
            "Connect only the selected physical phone."
        );
        let mirror = MirrorSlot::default();
        let config = VideoOptions::avc(720, 30).resolve(false)?;
        let (mut video, control) = mirror
            .pool
            .subscribe(&host.adb, &serial, config, PreviewPolicy::AutoBitrate)
            .await?;
        tokio::time::timeout(Duration::from_secs(10), video.next_frame()).await??;
        let (mut remote, _remote_control) = mirror.pool.viewer(&host.adb, &serial, config).await?;
        assert!(video.shares_with(&remote));
        tokio::time::timeout(Duration::from_secs(8), async {
            let mut flags = 0;
            while flags != 0xe0 {
                for packet in remote.next_frame().await?.packets() {
                    flags |= packet[0] & 0xe0;
                }
            }
            Ok::<_, anyhow::Error>(())
        })
        .await??;
        drop(remote);
        tokio::time::timeout(Duration::from_secs(8), video.next_frame()).await??;
        *mirror.running.lock().await = Some(Running {
            serial: serial.clone(),
            id: 7,
            requested: config,
            effective: config,
            policy: PreviewPolicy::AutoBitrate,
            subscription: Some(Subscription::new(video, control)),
        });
        for selected in [Some(serial.clone()), None] {
            save_selection(&host, &mirror, selected)
                .await
                .map_err(anyhow::Error::msg)?;
            assert!(mirror.controller(&serial, Some(7)).await.is_some());
        }
        mirror.close(6).await;
        assert!(mirror.controller(&serial, Some(7)).await.is_some());
        assert!(mirror.reader("different", 7).await.is_none());
        assert!(mirror.reader(&serial, 6).await.is_none());
        let reader = mirror.reader(&serial, 7).await.unwrap();
        let guard = reader.feed.lock().await;
        assert!(reader.next().await.is_err());
        drop(guard);
        mirror.suspend().await;
        assert!(reader.ended.is_cancelled());
        assert!(reader.next().await.is_err());
        assert!(mirror.controller(&serial, Some(7)).await.is_none());
        assert_eq!(mirror.reconfigure(), Some(7));
        mirror.retain_target(Some("other-phone")).await;
        assert!(mirror.reconfigure().is_none());
        assert!(mirror.controller(&serial, None).await.is_none());
        Ok(())
    }
}
