use super::{MirrorSlot, Reply, message};
use crate::{
    drop_files::Drops,
    lan::Lan,
    logs::{self, record},
    tray::Available,
};
use aaphone_core::{
    Host,
    preferences::{LogLevel, Preferences},
};
use serde::Deserialize;
use serde_json::{Value, json};
use tauri::State;

#[tauri::command]
pub fn app_settings(host: State<'_, Host>, tray: State<'_, Available>) -> Reply<Value> {
    let prefs = host.db.preferences().map_err(message)?;
    Ok(json!({
        "preferences": prefs, "defaults": Preferences::default(), "tray": tray.0,
        "activeAdbPort": host.adb.server_port().ok(),
        "logDir": host.db.dir.join("logs"), "logProblem": logs::problem()
    }))
}

#[tauri::command]
pub async fn save_app_settings(
    app: tauri::AppHandle,
    host: State<'_, Host>,
    lan: State<'_, Lan>,
    preferences: Preferences,
) -> Reply<()> {
    if host.adb.server_port().ok() == Some(preferences.lan_port) {
        return Err("The active ADB server still uses this port. Change the ADB port and restart AAPhone first.".into());
    }
    lan.save_preferences(&host, preferences)
        .await
        .map_err(|e| {
            record(LogLevel::Warn, "settings.rejected");
            message(e)
        })?;
    logs::configure(&host.db.dir, preferences);
    crate::tray::relabel(&app, preferences.language);
    record(LogLevel::Info, "settings.saved");
    Ok(())
}

#[tauri::command]
pub fn open_log_folder(host: State<'_, Host>) -> Reply<()> {
    // No path or command can be supplied by the webview.
    let dir = host.db.dir.join("logs");
    std::fs::create_dir_all(&dir).map_err(message)?;
    #[cfg(windows)]
    let program = "explorer.exe";
    #[cfg(target_os = "macos")]
    let program = "/usr/bin/open";
    #[cfg(target_os = "linux")]
    let program = "xdg-open";
    std::process::Command::new(program)
        .arg(dir)
        .spawn()
        .map_err(message)?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Maintenance {
    Reconnect { serial: String },
    RestartServer,
}

#[tauri::command]
pub async fn adb_maintenance(
    host: State<'_, Host>,
    mirror: State<'_, MirrorSlot>,
    drops: State<'_, Drops>,
    action: Maintenance,
) -> Reply<()> {
    let _lock = drops.exclusive()?;
    let result = match action {
        Maintenance::Reconnect { serial } => {
            record(LogLevel::Info, "adb.reconnect_requested");
            host.reconnect_selected(&serial).await
        }
        Maintenance::RestartServer => {
            record(LogLevel::Info, "adb.restart_requested");
            host.adb.restart_server().await
        }
    };
    mirror.suspend().await;
    match result {
        Ok(()) => {
            // The old panel controller belongs to the previous ADB transport.
            mirror.retain_display(None).await;
            record(LogLevel::Info, "adb.maintenance_completed");
            Ok(())
        }
        Err(e) => {
            record(LogLevel::Error, "adb.maintenance_failed");
            Err(message(e))
        }
    }
}
