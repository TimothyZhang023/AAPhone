mod preferences;
pub use preferences::*;
mod preview;
use aaphone_core::{
    Host,
    adb::{resolve, selected},
    android::{Node, Overview},
    rotation::{Change, Rotation},
    store::{Page, Query, now},
};
pub use preview::*;
use serde_json::{Value, json};
use std::io::Write;
use tauri::{AppHandle, Manager, State, ipc::Response};

type Reply<T> = Result<T, String>;

#[tauri::command]
pub async fn phone_rotation(
    host: State<'_, Host>,
    serial: String,
    change: Change,
) -> Reply<Rotation> {
    host.require_selected(&serial).await.map_err(message)?;
    host.adb.rotation(&serial, change).await.map_err(message)
}
fn message(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[tauri::command]
pub async fn status(
    host: State<'_, Host>,
    mirror: State<'_, MirrorSlot>,
    window: tauri::Window,
    resources: Option<bool>,
) -> Reply<Value> {
    let minimized = !window.is_visible().unwrap_or(true) || window.is_minimized().unwrap_or(false);
    let result = host.adb.devices().await;
    let settings = host.db.settings().map_err(message)?;
    let error = result.as_ref().err().map(message);
    let devices = result.unwrap_or_default();
    let active = selected(&devices, settings.selected.as_deref()).ok();
    let serial = active.map(|d| d.serial.as_str());
    mirror.retain_display(serial).await;
    let visible = !minimized && resources == Some(true);
    // The history cache is optional. Failure must not interrupt a preview.
    let inbox_revision = visible.then(|| host.db.inbox_revision().ok()).flatten();
    let resources = match active {
        Some(device) if visible => host.adb.resources(device).await,
        _ => None,
    };
    let receiver = host.db.link().map_err(message)?;
    crate::logs::connection(
        error.is_none(),
        active.is_some(),
        receiver.state == "live" && receiver.serial.as_deref() == serial,
    );
    Ok(
        json!({"devices":devices,"selected":settings.selected,"active":serial,"wireless":settings.wireless,
        "activeTransportId":active.and_then(|device| device.transport_id()),
        "inboxRevision":inbox_revision,"supportsDrop":cfg!(windows),"minimized":minimized,"resources":resources,"reconfigurePreview":mirror.reconfigure(),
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
pub async fn device_info(host: State<'_, Host>, serial: String) -> Reply<Overview> {
    host.require_selected(&serial).await.map_err(message)?;
    host.adb.overview(&serial).await.map_err(message)
}

#[tauri::command]
pub async fn apps(host: State<'_, Host>, serial: String, system: bool) -> Reply<Vec<String>> {
    host.require_selected(&serial).await.map_err(message)?;
    host.adb.apps(&serial, system, None).await.map_err(message)
}

#[tauri::command]
pub async fn nodes(host: State<'_, Host>, serial: String) -> Reply<Vec<Node>> {
    host.require_selected(&serial).await.map_err(message)?;
    host.adb.nodes(&serial).await.map_err(message)
}

#[tauri::command]
pub async fn install_companion(
    host: State<'_, Host>,
    drops: State<'_, crate::drop_files::Drops>,
    serial: String,
) -> Reply<()> {
    let _guard = drops.exclusive()?;
    host.require_selected(&serial).await.map_err(message)?;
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
    host.require_selected(&serial).await.map_err(message)?;
    Ok(Response::new(
        host.adb.screenshot(&serial).await.map_err(message)?,
    ))
}

#[tauri::command]
pub async fn save_screen(host: State<'_, Host>, app: AppHandle, serial: String) -> Reply<String> {
    host.require_selected(&serial).await.map_err(message)?;
    let png = host.adb.screenshot(&serial).await.map_err(message)?;
    let folder = app.path().picture_dir().map_err(message)?.join("AAPhone");
    tokio::fs::create_dir_all(&folder).await.map_err(message)?;
    let file = folder.join(format!("AAPhone-{}.png", now()));
    tokio::fs::write(&file, png).await.map_err(message)?;
    Ok(file.display().to_string())
}

#[tauri::command]
pub fn diagnostics(host: State<'_, Host>, app: AppHandle) -> Reply<Value> {
    // The marketplace installer uses the OS data directory even when a
    // developer overrides AAPHONE_DATA_DIR for an isolated database.
    let plugin = app
        .path()
        .local_data_dir()
        .map_err(message)?
        .join("AAPhone/marketplace/plugins/aaphone");
    let path = plugin
        .join("bin")
        .join(format!("aaphone-mcp{}", std::env::consts::EXE_SUFFIX));
    let stored = host.db.dir.join("notifications.sqlite3");
    let license = include_str!("../../crates/core/assets/scrcpy-LICENSE.txt");
    Ok(json!({"database":stored, "windows":cfg!(windows),
        "plugin_files":path.is_file() && plugin.join(".mcp.json").is_file() && plugin.join("plugin.json").is_file(),
        "plugin_dir":plugin, "license":license}))
}
