use crate::{commands::MirrorSlot, logs::record};
use aaphone_core::{
    Host,
    preferences::{Language, LogLevel},
};
use tauri::{
    AppHandle, Emitter, Manager, Window,
    menu::{Menu, MenuBuilder, MenuItemKind},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};

pub struct Available(pub bool);

struct TrayMenu(Menu<tauri::Wry>);

fn labels(language: Language) -> [(&'static str, &'static str); 5] {
    use Language::*;
    let [show, hide, reconnect, settings, quit] = match language {
        English => [
            "Show AAPhone",
            "Hide to tray",
            "Reconnect phone",
            "App settings",
            "Quit AAPhone",
        ],
        Chinese => [
            "显示 AAPhone",
            "隐藏到托盘",
            "重连当前手机",
            "应用设置",
            "退出 AAPhone",
        ],
    };
    [
        ("show", show),
        ("hide", hide),
        ("reconnect", reconnect),
        ("settings", settings),
        ("quit", quit),
    ]
}

// Update the existing items in place. Replacing the tray menu is unsupported on Linux.
pub fn relabel(app: &AppHandle, language: Language) {
    if let Some(menu) = app.try_state::<TrayMenu>() {
        for (id, label) in labels(language) {
            if let Some(MenuItemKind::MenuItem(item)) = menu.0.get(id)
                && item.set_text(label).is_err()
            {
                record(LogLevel::Warn, "tray.language_failed");
            }
        }
    }
}

pub fn restore(app: &AppHandle, action: &'static str) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        let _ = window.emit("desktop-action", action);
        record(LogLevel::Debug, "window.restored");
    }
}

fn hide(app: &AppHandle) -> bool {
    let Some(local) = app.get_webview_window("main") else {
        return false;
    };
    if local.hide().is_err() {
        return false;
    }
    tauri::async_runtime::spawn(async move {
        if !local.is_visible().unwrap_or(true) {
            local.state::<MirrorSlot>().suspend().await;
        }
    });
    record(LogLevel::Debug, "window.hidden");
    true
}

pub fn close_to_tray(window: &Window) -> bool {
    window.label() == "main"
        && window.try_state::<Available>().is_some_and(|v| v.0)
        && window
            .state::<Host>()
            .db
            .preferences()
            .is_ok_and(|p| p.close_to_tray)
        && hide(window.app_handle())
}

pub fn install(app: &AppHandle, language: Language) -> tauri::Result<bool> {
    let Some(icon) = app.default_window_icon() else {
        return Ok(false);
    };
    let mut builder = MenuBuilder::new(app);
    for (id, label) in labels(language) {
        if matches!(id, "reconnect" | "quit") {
            builder = builder.separator();
        }
        builder = builder.text(id, label);
    }
    let menu = builder.build()?;
    TrayIconBuilder::with_id("aaphone")
        .icon(icon.clone())
        .tooltip("AAPhone")
        .menu(&menu)
        .show_menu_on_left_click(!cfg!(windows))
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => restore(app, "show"),
            "hide" => {
                hide(app);
            }
            "reconnect" => restore(app, "reconnect"),
            "settings" => restore(app, "settings"),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if cfg!(windows)
                && matches!(
                    event,
                    TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    }
                )
            {
                restore(tray.app_handle(), "show");
            }
        })
        .build(app)?;
    app.manage(TrayMenu(menu));
    Ok(true)
}

pub fn hidden_at_start(
    available: bool,
    requested: bool,
    by_default: bool,
    minimized: bool,
) -> bool {
    available && (requested || (by_default && !minimized))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn missing_tray_never_strands_the_window() {
        assert!(!hidden_at_start(false, true, true, false));
        assert!(!hidden_at_start(true, false, true, true));
        assert!(hidden_at_start(true, true, false, false));
        assert!(hidden_at_start(true, false, true, false));
    }
}
