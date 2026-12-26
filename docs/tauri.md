# Tauri desktop roadmap

**English** · [简体中文](tauri.zh-CN.md)

[Home](../README.md) · [Architecture](architecture.md) · [Build and test](development.md)

AAPhone already supports a single instance, a localized tray, startup at full workspace height, suspended local preview when hidden, theme integration and Windows file drop. The following ideas are candidates for future work.

## Priorities

| Feature                                                                                           | Use case                                     | Implementation and checks                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Always on top](https://v2.tauri.app/reference/javascript/api/namespacewindow/#setalwaysontop)    | Keep the phone visible while working.        | Default the pin to off. Reflect only successful changes. Preserve video and pin state across hide and restore.                                                            |
| [Taskbar progress](https://v2.tauri.app/reference/javascript/api/namespacewindow/#setprogressbar) | Track file or APK transfers while minimized. | Reuse the file index in `src/drop.ts`. Show indeterminate progress for one file or completed count for a batch. Clear it on completion or device change. Omit file names. |
| [Global shortcut](https://v2.tauri.app/plugin/global-shortcut/)                                   | Toggle the preview from another app.         | Reuse tray logic, report conflicts and unregister when disabled. Keep a restore path without the tray and respect manual pause.                                           |
| [Start at login](https://v2.tauri.app/plugin/autostart/)                                          | Sign in and start AAPhone in the tray.       | Default to off and query actual system registration. Test disabling, moving the portable build and an unavailable tray.                                                   |

The first two can use existing window APIs. For TypeScript callers, add only the required permissions to the local `main` window and update `tests/project.test.mjs`. Rust can manage shortcuts and autostart without new web permissions.

## Open questions

- [Window state](https://v2.tauri.app/plugin/window-state/) should preserve full work-area height on startup and restore only a valid display, horizontal position and width. Test disconnected monitors, scaling changes and minimized launch.
- [System notifications](https://v2.tauri.app/plugin/notification/) could announce transfer completion and device disconnects. Keep phone notification contents, codes and file names off the lock screen. Verify on an installed Windows build.
- [Signed updates](https://v2.tauri.app/plugin/updater/) need a version manifest, platform installers and a dedicated update signature. CI currently uploads build artifacts only. Verify that a bad signature, loss of connectivity or cancellation leaves the previous app usable.

The repository declares Rust 1.92 as its minimum. CI uses 1.100.1. Check the minimum Rust version before adding plugins so local and CI requirements stay aligned.
