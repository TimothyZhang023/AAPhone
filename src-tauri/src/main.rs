#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use aaphone_core::Host;
use tauri::Manager;
mod commands;
mod lan;
use commands::*;
use lan::*;

fn main() {
    tauri::Builder::default()
        .manage(MirrorSlot::default())
        .invoke_handler(tauri::generate_handler![
            status,
            select_device,
            wireless_devices,
            pair,
            connect,
            forget_wireless,
            device_info,
            device_action,
            apps,
            nodes,
            install_companion,
            recent,
            clear_notifications,
            screen,
            save_screen,
            mirror_start,
            mirror_stop,
            touch,
            diagnostics,
            lan_status,
            lan_enable,
            lan_disable,
            lan_password,
            lan_change_password,
            lan_revoke
        ])
        .setup(|app| {
            let host = Host::local()?;
            let remote = Lan::default();
            app.manage(remote.clone());
            tauri::async_runtime::spawn(remote.restore(host.clone()));
            let local = host.clone();
            tauri::async_runtime::spawn(async move {
                let _ = local.start_monitor().await;
            });
            app.manage(host);
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("无法启动 AAPhone");
}
