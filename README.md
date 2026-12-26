# AAPhone for ChatGPT Dots

**English** · [简体中文](README.zh-CN.md)

Ask your Dot to check your Android phone's battery, open an app or wait for the next calendar reminder. **AAPhone runs the task on a computer you authorize.** You can also mirror and control your phone directly from the desktop app or a browser on your network.

> Wait up to five minutes for a Calendar notification about the design review. Tell me only the time and title.

[Connect a Dot](docs/mcp.md#connect-a-dot) · [User guide](docs/guide.md) · [Architecture](docs/architecture.md) · [Tools and MCP](docs/mcp.md) · [Build and test](docs/development.md) · [Desktop roadmap](docs/tauri.md)

## Choose how to use AAPhone

| Goal                                     | What you need                                                                                                                                                                   |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mirror, type, swipe or take a screenshot | The desktop app, ADB and an authorized Android phone. USB and wireless debugging both work.                                                                                     |
| Use your phone from a browser            | Turn on [LAN access](docs/guide.md#browser-access) in the desktop app.                                                                                                          |
| Search or wait for notifications         | Install the optional [Android companion](docs/guide.md#notification-sync) and choose which apps to sync.                                                                        |
| Use ChatGPT Dots                         | Install the [local plugin](docs/mcp.md#install-the-plugin) on your Windows PC. Enable AAPhone for ChatGPT Dots, allow that PC in **Computers** and keep ChatGPT desktop online. |
| Use Codex locally                        | Enable `aaphone@aaphone-local` and start a new session with `$android-phone`.                                                                                                   |

## Download

Sign in to GitHub, open a successful [Actions run](https://github.com/TimothyZhang023/AAPhone/actions/workflows/ci.yml) on `main` and download your platform’s `release` archive from **Artifacts**. Use `development` builds only for testing. Extract it. Use the installer for the desktop app alone, or unpack the portable archive for the local plugin and offline guides.

| Platform                    | Artifact prefix                             | Launch                                   |
| --------------------------- | ------------------------------------------- | ---------------------------------------- |
| Windows x64                 | `AAPhone-windows-x64`                       | Run the installer or open `AAPhone.exe`. |
| Linux x64 / ARM64           | `AAPhone-linux-x64` / `AAPhone-linux-arm64` | Install the DEB or run `./aaphone`.      |
| macOS Intel / Apple Silicon | `AAPhone-macos-x64` / `AAPhone-macos-arm64` | Open the DMG or `AAPhone.app`.           |

Linux requires WebKitGTK 4.1 and system video decoders. macOS requires version 12 or later. The Mac build is ad hoc signed and has no Apple notarization. Before updating the Android companion, check [signing and upgrades](docs/development.md#signing-and-upgrades).

## Mirror your first phone

1. Extract [Android SDK Platform Tools](https://developer.android.com/tools/releases/platform-tools), add `platform-tools` to `PATH` and run `adb version` in a new terminal.
2. Enable **Developer options → USB debugging** on the phone, connect a data cable and approve the computer on the phone.
3. Open AAPhone. A single authorized physical phone connects automatically. For multiple phones, choose **Connect device**. Click or drag on the preview, right-click to go back and click a text field to type.

**English is the default.** Choose **App settings → General → Language → 简体中文 → Save settings** to switch the desktop app and tray. The browser and Android companion have [independent language settings](docs/guide.md#language).

## Common tasks

| Task                                                   | Where to start                                                      |
| ------------------------------------------------------ | ------------------------------------------------------------------- |
| Unplug the USB cable                                   | [Pair over Wi-Fi](docs/guide.md#wireless-debugging)                 |
| Turn off the physical display while mirroring          | [Phone screen on connect](docs/guide.md#phone-display-and-rotation) |
| Prioritize smooth motion or move audio to the computer | [Display and rotation](docs/guide.md#video-and-audio)               |
| Understand CPU, memory, FPS and bitrate                | [Performance readings](docs/guide.md#performance-readings)          |
| Control the phone from a mobile browser                | [Mobile full screen](docs/guide.md#mobile-browser)                  |
| Copy files or install an APK                           | [Drop files on Windows](docs/guide.md#files-and-apps)               |
| Reconnect a phone, change a port or find logs          | [Troubleshooting](docs/guide.md#connections-and-troubleshooting)    |

## How it works

The desktop app and local MCP server share a Rust core that talks to the phone over ADB. The optional HTTPS service shares one phone with a browser. A separate notification channel writes to SQLite on the computer.

Authorize only trusted computers. Anyone signed in to the web interface can view and control the shared phone. Review [storage and privacy](docs/guide.md#data-and-privacy) before enabling sharing or notification sync.

See the [architecture diagram](docs/architecture.md) and [build instructions](docs/development.md) to get started with the code. Mirroring uses [scrcpy 5.0.1](https://github.com/Genymobile/scrcpy/releases/tag/v5.0.1) under the [Apache 2.0 license](crates/core/assets/scrcpy-LICENSE.txt).
