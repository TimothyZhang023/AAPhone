//! The desktop subscription owns its decoder session and display lease.
//! A stale close, input or reset cannot act on a replacement preview.
use super::{Reply, message};
use crate::capture::{Controller, Pool};
use aaphone_core::{
    Host,
    android::{Action, Key},
    mirror::{DisplayOff, StreamInput, VideoConfig, VideoOptions},
};
use serde_json::{Value, json};
use std::sync::Arc;
use tauri::{
    State,
    ipc::{Channel, Response},
};
use tokio::{
    sync::{Mutex, Notify},
    task::JoinHandle,
};

struct Running {
    serial: String,
    id: u32,
    options: VideoOptions,
    effective: VideoConfig,
    control: Option<Arc<Controller>>,
    resync: Arc<Notify>,
    task: JoinHandle<()>,
}

impl Drop for Running {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[derive(Default)]
pub struct MirrorSlot {
    running: Mutex<Option<Running>>,
    pool: Pool,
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
            .filter(|running| {
                !running.task.is_finished()
                    && running.serial == serial
                    && id.is_none_or(|id| running.id == id)
            })
            .and_then(|running| running.control.clone())
    }

    // WebView2 can freeze page timers before its visibilitychange delay
    // expires. Release both native resources even if JS never runs.
    pub async fn suspend(&self) {
        if let Some(running) = self.running.lock().await.as_mut() {
            running.task.abort();
            running.control.take();
        }
    }

    pub(super) fn reconfigure(&self) -> Option<u32> {
        let slot = self.running.try_lock().ok()?;
        let running = slot.as_ref()?;
        if running.control.is_none() {
            return Some(running.id);
        }
        let requested = running.options.resolve(false).ok()?;
        self.pool
            .desktop_changed(
                &running.serial,
                requested,
                running.options.mbps == 0,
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
    frames: Channel<Response>,
) -> Reply<Value> {
    let config = options.resolve(false).map_err(message)?;
    let mut slot = mirror.running.lock().await;
    host.require_selected(&serial).await.map_err(message)?;
    slot.take();
    let (mut video, control) = mirror
        .pool
        .subscribe(&host.adb, &serial, config, options.mbps == 0)
        .await
        .map_err(message)?;
    crate::logs::record(
        aaphone_core::preferences::LogLevel::Debug,
        "preview.started",
    );
    let effective = video.config();
    let resync = Arc::new(Notify::new());
    let requested = resync.clone();
    let task = tokio::spawn(async move {
        loop {
            let frame = tokio::select! {
                _ = requested.notified() => {
                    video.resync();
                    continue;
                }
                result = video.next_frame() => match result {
                    Ok(frame) => frame,
                    Err(_) => {
                        crate::logs::record(aaphone_core::preferences::LogLevel::Warn, "preview.stream_ended");
                        break;
                    }
                }
            };
            for bytes in frame.packets() {
                if frames.send(Response::new(Vec::<u8>::from(bytes))).is_err() {
                    return;
                }
            }
        }
        let _ = frames.send(Response::new(Vec::<u8>::new()));
    });
    *slot = Some(Running {
        serial,
        id,
        options,
        effective,
        control: Some(control),
        resync,
        task,
    });
    Ok(json!({"bitrate":effective.bitrate(),"fps":effective.fps()}))
}

#[tauri::command]
pub async fn mirror_resync(mirror: State<'_, MirrorSlot>, serial: String, id: u32) -> Reply<()> {
    let slot = mirror.running.lock().await;
    if let Some(running) = slot.as_ref().filter(|v| v.id == id && v.serial == serial) {
        running.resync.notify_one();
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
        return Err("预览会话已结束".into());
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
        anyhow::ensure!(host.target(None).await? == serial, "请只连接指定的实体手机");
        let mirror = MirrorSlot::default();
        let config = VideoOptions::avc(720, 30).resolve(false)?;
        let (mut video, control) = mirror
            .pool
            .subscribe(&host.adb, &serial, config, true)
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
            options: VideoOptions::avc(720, 30),
            effective: config,
            resync: Arc::default(),
            control: Some(control),
            task: tokio::spawn(async move { while video.next_frame().await.is_ok() {} }),
        });
        for selected in [Some(serial.clone()), None] {
            save_selection(&host, &mirror, selected)
                .await
                .map_err(anyhow::Error::msg)?;
            assert!(mirror.controller(&serial, Some(7)).await.is_some());
        }
        mirror.close(6).await;
        assert!(mirror.controller(&serial, Some(7)).await.is_some());
        mirror.suspend().await;
        assert!(mirror.controller(&serial, Some(7)).await.is_none());
        assert_eq!(mirror.reconfigure(), Some(7));
        mirror.retain_target(Some("other-phone")).await;
        assert!(mirror.reconfigure().is_none());
        assert!(mirror.controller(&serial, None).await.is_none());
        Ok(())
    }
}
