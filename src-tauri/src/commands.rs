use crate::capture::{Controller, Pool};
use aaphone_core::{
    Host,
    adb::resolve,
    android::{Action, Info, Node},
    mirror::{StreamInput, VideoConfig, VideoOptions},
    rotation::{Change, Rotation},
    store::{Page, Query, now},
};
use anyhow::Result;
use serde_json::{Value, json};
use std::{io::Write, sync::Arc};
use tauri::{
    AppHandle, Manager, State,
    ipc::{Channel, Response},
};
use tokio::{sync::Mutex, task::JoinHandle};

type Reply<T> = Result<T, String>;

#[tauri::command]
pub async fn phone_rotation(
    host: State<'_, Host>,
    serial: String,
    change: Change,
) -> Reply<Rotation> {
    let target = host.target(Some(&serial)).await.map_err(message)?;
    host.adb.rotation(&target, change).await.map_err(message)
}
fn message(e: impl std::fmt::Display) -> String {
    e.to_string()
}

struct Running {
    serial: String,
    id: u32,
    options: VideoOptions,
    effective: VideoConfig,
    control: Option<Arc<Controller>>,
    task: JoinHandle<()>,
}

impl Drop for Running {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[derive(Default)]
pub struct MirrorSlot(Mutex<Option<Running>>, Pool);

impl MirrorSlot {
    pub fn new(pool: Pool) -> Self {
        Self(Mutex::new(None), pool)
    }
    async fn close(&self, id: u32) {
        let mut slot = self.0.lock().await;
        if slot.as_ref().is_some_and(|v| v.id == id) {
            slot.take();
        }
    }

    // The frontend keeps its decoder when only the selection preference changes.
    // Keep the matching video and control sockets alive for that decoder too.
    async fn retain_target(&self, target: Option<&str>) {
        let mut slot = self.0.lock().await;
        if slot
            .as_ref()
            .is_some_and(|v| Some(v.serial.as_str()) != target)
        {
            slot.take();
        }
    }

    async fn controller(&self, serial: &str, id: Option<u32>) -> Option<Arc<Controller>> {
        let slot = self.0.lock().await;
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
        if let Some(running) = self.0.lock().await.as_mut() {
            running.task.abort();
            running.control.take();
        }
    }

    fn reconfigure(&self) -> Option<u32> {
        let slot = self.0.try_lock().ok()?;
        let running = slot.as_ref()?;
        if running.control.is_none() {
            return Some(running.id);
        }
        let requested = running.options.resolve(false).ok()?;
        self.1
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
pub async fn status(
    host: State<'_, Host>,
    mirror: State<'_, MirrorSlot>,
    window: tauri::Window,
) -> Reply<Value> {
    let minimized = window.is_minimized().unwrap_or(false);
    let settings = host.db.settings().map_err(message)?;
    let result = host.adb.devices().await;
    let error = result.as_ref().err().map(message);
    let devices = result.unwrap_or_default();
    let serial = host.select(&devices, None).ok();
    let receiver = host.db.link().map_err(message)?;
    Ok(
        json!({"devices":devices,"selected":settings.selected,"active":serial,"wireless":settings.wireless,
        "minimized":minimized,"reconfigurePreview":mirror.reconfigure(),
        "receiver":receiver,"adb":host.adb.path(),"error":error,"version":env!("CARGO_PKG_VERSION")}),
    )
}

#[tauri::command]
pub async fn select_device(
    host: State<'_, Host>,
    mirror: State<'_, MirrorSlot>,
    serial: Option<String>,
) -> Reply<()> {
    save_selection(&host, &mirror, serial).await
}

async fn save_selection(host: &Host, mirror: &MirrorSlot, serial: Option<String>) -> Reply<()> {
    let serial = serial.filter(|s| !s.is_empty());
    let mut settings = host.db.settings().map_err(message)?;
    if settings.selected != serial {
        let devices = host.adb.devices().await;
        let target = match serial.as_deref() {
            Some(s) => Some(resolve(&devices.map_err(message)?, Some(s)).map_err(message)?),
            None => devices.ok().and_then(|d| resolve(&d, None).ok()),
        };
        settings.selected = serial;
        host.db.save_settings(&settings).map_err(message)?;
        mirror.retain_target(target.as_deref()).await;
    }
    Ok(())
}

#[tauri::command]
pub async fn wireless_devices(host: State<'_, Host>) -> Reply<Vec<String>> {
    host.adb.mdns().await.map_err(message)
}

#[tauri::command]
pub async fn pair(host: State<'_, Host>, address: String, code: String) -> Reply<()> {
    host.adb.pair(&address, &code).await.map_err(message)
}

#[tauri::command]
pub async fn connect(
    host: State<'_, Host>,
    mirror: State<'_, MirrorSlot>,
    address: String,
    remember: bool,
) -> Reply<String> {
    let serial = host.adb.connect(&address).await.map_err(message)?;
    let mut settings = host.db.settings().map_err(message)?;
    settings.wireless = remember.then(|| serial.clone());
    settings.selected = Some(serial.clone());
    host.db.save_settings(&settings).map_err(message)?;
    mirror.retain_target(Some(&serial)).await;
    Ok(serial)
}

#[tauri::command]
pub async fn forget_wireless(host: State<'_, Host>) -> Reply<()> {
    let mut settings = host.db.settings().map_err(message)?;
    settings.wireless = None;
    host.db.save_settings(&settings).map_err(message)
}

#[tauri::command]
pub async fn device_info(host: State<'_, Host>, serial: String) -> Reply<Info> {
    let serial = host.target(Some(&serial)).await.map_err(message)?;
    host.adb.info(&serial).await.map_err(message)
}

#[tauri::command]
pub async fn device_action(
    host: State<'_, Host>,
    mirror: State<'_, MirrorSlot>,
    serial: String,
    action: Action,
) -> Reply<Value> {
    let serial = host.target(Some(&serial)).await.map_err(message)?;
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
pub async fn apps(host: State<'_, Host>, serial: String, system: bool) -> Reply<Vec<String>> {
    let serial = host.target(Some(&serial)).await.map_err(message)?;
    host.adb.apps(&serial, system, None).await.map_err(message)
}

#[tauri::command]
pub async fn nodes(host: State<'_, Host>, serial: String) -> Reply<Vec<Node>> {
    let serial = host.target(Some(&serial)).await.map_err(message)?;
    host.adb.nodes(&serial).await.map_err(message)
}

#[tauri::command]
pub async fn install_companion(host: State<'_, Host>, serial: String) -> Reply<()> {
    let serial = host.target(Some(&serial)).await.map_err(message)?;
    let mut apk = tempfile::Builder::new()
        .prefix("aaphone-")
        .suffix(".apk")
        .tempfile()
        .map_err(message)?;
    apk.write_all(include_bytes!("../resources/aaphone.apk"))
        .map_err(message)?;
    apk.flush().map_err(message)?;
    host.adb
        .install_companion(&serial, apk.path())
        .await
        .map_err(message)
}

#[tauri::command]
pub fn recent(host: State<'_, Host>, query: Query) -> Reply<Page> {
    host.db.query(&query).map_err(message)
}

#[tauri::command]
pub fn clear_notifications(host: State<'_, Host>, serial: Option<String>) -> Reply<usize> {
    host.db.clear(serial.as_deref()).map_err(message)
}

#[tauri::command]
pub async fn screen(host: State<'_, Host>, serial: String) -> Reply<Response> {
    let serial = host.target(Some(&serial)).await.map_err(message)?;
    Ok(Response::new(
        host.adb.screenshot(&serial).await.map_err(message)?,
    ))
}

#[tauri::command]
pub async fn save_screen(host: State<'_, Host>, app: AppHandle, serial: String) -> Reply<String> {
    let serial = host.target(Some(&serial)).await.map_err(message)?;
    let png = host.adb.screenshot(&serial).await.map_err(message)?;
    let folder = app.path().picture_dir().map_err(message)?.join("AAPhone");
    tokio::fs::create_dir_all(&folder).await.map_err(message)?;
    let file = folder.join(format!("AAPhone-{}.png", now()));
    tokio::fs::write(&file, png).await.map_err(message)?;
    Ok(file.display().to_string())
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
    let mut slot = mirror.0.lock().await;
    slot.take();
    let serial = host.target(Some(&serial)).await.map_err(message)?;
    let (mut video, control) = mirror
        .1
        .subscribe(&host.adb, &serial, config, options.mbps == 0)
        .await
        .map_err(message)?;
    let effective = video.config();
    let task = tokio::spawn(async move {
        while let Ok(frame) = video.next_frame().await {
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
        task,
    });
    Ok(json!({"bitrate":effective.bitrate(),"fps":effective.fps()}))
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

#[tauri::command]
pub fn diagnostics(host: State<'_, Host>) -> Reply<Value> {
    let path = host
        .db
        .dir
        .join("marketplace/plugins/aaphone/bin/aaphone-mcp.exe");
    let stored = host.db.dir.join("notifications.sqlite3");
    let license = include_str!("../../crates/core/assets/scrcpy-LICENSE.txt");
    Ok(json!({"database":stored,"plugin_files":path.is_file(),"license":license}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use aaphone_core::{adb::Adb, store::Store};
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
        let (mut video, control) = mirror.1.subscribe(&host.adb, &serial, config, true).await?;
        tokio::time::timeout(Duration::from_secs(10), video.next_frame()).await??;
        let (mut remote, _remote_control) =
            mirror.1.viewer(&host.adb, &serial, config, false).await?;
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
        *mirror.0.lock().await = Some(Running {
            serial: serial.clone(),
            id: 7,
            options: VideoOptions::avc(720, 30),
            effective: config,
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
