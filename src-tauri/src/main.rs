#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use aaphone_core::Host;
use tauri::Manager;
mod capture;
mod commands;
mod lan;
use commands::*;
use lan::*;

fn main() {
    let pool = capture::Pool::default();
    tauri::Builder::default()
        .manage(MirrorSlot::new(pool.clone()))
        .on_window_event(|window, event| {
            let tauri::WindowEvent::Resized(size) = event else {
                return;
            };
            if window.label() != "main" || (size.width != 0 && size.height != 0) {
                return;
            }
            let window = window.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
                if window.is_minimized().unwrap_or(false) {
                    window.state::<MirrorSlot>().suspend().await;
                }
            });
        })
        .invoke_handler(tauri::generate_handler![
            status,
            select_device,
            wireless_devices,
            pair,
            connect,
            forget_wireless,
            device_info,
            phone_rotation,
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
        .setup(move |app| {
            let host = Host::local()?;
            let remote = Lan::new(pool);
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
