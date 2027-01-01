#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use aaphone_core::{Host, preferences::LogLevel};
use tauri::Manager;
mod capture;
mod commands;
mod drop_files;
mod lan;
mod logs;
mod plugin;
mod tray;
use commands::*;
use lan::*;

// Tauri sizes the client area, but positions the outer window. Keep both
// measurements in physical pixels so caption height and DPI are accounted for.
fn fit_startup_height(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    let Some(monitor) = window.current_monitor()? else {
        return Ok(());
    };
    let work = monitor.work_area();
    let outer = window.outer_size()?;
    let inner = window.inner_size()?;
    let height = work
        .size
        .height
        .saturating_sub(outer.height.saturating_sub(inner.height));
    if height == 0 || inner.width == 0 {
        return Ok(());
    }
    let mut position = window.outer_position()?;
    position.y = work.position.y;
    if let Some(min) = window
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == window.label())
        && let (Some(w), Some(h)) = (min.min_width, min.min_height)
        && f64::from(height) < h * monitor.scale_factor()
    {
        window.set_min_size(Some(tauri::LogicalSize::new(
            w,
            f64::from(height) / monitor.scale_factor(),
        )))?;
    }
    window.set_size(tauri::PhysicalSize::new(inner.width, height))?;
    window.set_position(position)
}

fn main() {
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "--install-plugin")
    {
        // Also works while the desktop app is running.
        std::process::exit(plugin::install_from_terminal());
    }
    let pool = capture::Pool::default();
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            if !args
                .iter()
                .any(|s| matches!(s.as_str(), "--tray" | "--minimized"))
            {
                tray::restore(app, "show");
            }
        }))
        .manage(MirrorSlot::new(pool.clone()))
        .manage(drop_files::Drops::default())
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event
                && tray::close_to_tray(window)
            {
                api.prevent_close();
                return;
            }
            if cfg!(windows)
                && let tauri::WindowEvent::DragDrop(event) = event
            {
                drop_files::handle(window, event);
                return;
            }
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
            blank_display,
            phone_rotation,
            device_action,
            drop_files::transfer_drop,
            apps,
            nodes,
            install_companion,
            recent,
            clear_notifications,
            screen,
            save_screen,
            mirror_start,
            mirror_frame,
            mirror_resync,
            mirror_stop,
            audio_start,
            audio_frame,
            audio_stop,
            touch,
            diagnostics,
            plugin::plugin_status,
            plugin::install_plugin,
            app_settings,
            save_app_settings,
            open_log_folder,
            adb_maintenance,
            lan_status,
            lan_public_udp,
            lan_enable,
            lan_disable,
            lan_password,
            lan_change_password,
            lan_revoke
        ])
        .setup(move |app| {
            let host = Host::local()?;
            let prefs = host.db.preferences()?;
            logs::configure(&host.db.dir, prefs);
            logs::record(LogLevel::Info, "app.started");
            let available = tray::install(app.handle(), prefs.language).unwrap_or(false);
            app.manage(tray::Available(available));
            if !available {
                logs::record(LogLevel::Warn, "tray.unavailable");
            }
            let remote = Lan::new(pool);
            app.manage(remote.clone());
            tauri::async_runtime::spawn(remote.restore(host.clone()));
            let local = host.clone();
            tauri::async_runtime::spawn(async move {
                let _ = local.start_monitor().await;
            });
            app.manage(host);
            // WebView creation can consume Windows' initial show state before
            // the main window exists. Honor remote-only starts on the window
            // itself, before the front end requests a local video stream.
            if let Some(window) = app.get_webview_window("main") {
                let _ = fit_startup_height(&window);
                let minimized = std::env::args_os().skip(1).any(|arg| arg == "--minimized");
                let tray = std::env::args_os().skip(1).any(|arg| arg == "--tray");
                if !tray::hidden_at_start(available, tray, prefs.start_in_tray, minimized) {
                    window.show()?;
                    if minimized {
                        let _ = window.minimize();
                    }
                }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Could not start AAPhone")
        .run(|_app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                logs::shutdown();
            }
            #[cfg(target_os = "macos")]
            if matches!(event, tauri::RunEvent::Reopen { .. }) {
                tray::restore(_app, "show");
            }
        });
}
