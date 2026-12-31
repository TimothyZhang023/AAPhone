# AAPhone · Android Screen Mirroring, Control & MCP

**English** · [简体中文](README.zh-CN.md)

[![CI](https://github.com/TimothyZhang023/AAPhone/actions/workflows/ci.yml/badge.svg?branch=main&event=push)](https://github.com/TimothyZhang023/AAPhone/actions/workflows/ci.yml)
[![Apache 2.0](docs/assets/license.svg)](LICENSE)
[![Windows · macOS · Linux](docs/assets/platforms.svg)](#download)
[![Android 8.0+](docs/assets/android.svg)](docs/guide.md#notification-sync)
[![MCP · stdio](docs/assets/mcp.svg)](docs/mcp.md)

Mirror your Android screen on **Windows, macOS or Linux**. Type with your keyboard, drag to swipe and search notifications without picking up your phone. AAPhone connects over USB or wireless ADB. You can also open the remote in a browser or give Codex and ChatGPT Dots access through the local MCP server.

**[Download](https://github.com/TimothyZhang023/AAPhone/releases)** · [Quick start](#mirror-your-first-phone) · [User guide](docs/guide.md) · [MCP tools](docs/mcp.md) · [Build](docs/development.md) · [Contribute](CONTRIBUTING.md)

![AAPhone desktop showing Android screen mirroring, device controls and a searchable notification inbox](docs/assets/desktop.png)

_Snapshot mode with a simulated phone and sample notifications. The desktop app works without an AI account._

## What you can do

| Goal                                     | What you need                                                                                                                                                                   |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mirror, type, swipe or take a screenshot | The desktop app, ADB and an authorized Android phone. USB and wireless debugging both work.                                                                                     |
| Use your phone from a browser            | Turn on [LAN access](docs/guide.md#browser-access) in the desktop app.                                                                                                          |
| Search or wait for notifications         | Install the optional [Android companion](docs/guide.md#notification-sync) and choose which apps to sync.                                                                        |
| Use ChatGPT Dots                         | Install the [local plugin](docs/mcp.md#install-the-plugin) on your Windows PC. Enable AAPhone for ChatGPT Dots, allow that PC in **Computers** and keep ChatGPT desktop online. |
| Use Codex locally                        | Enable `aaphone@aaphone-local` and start a new session with `$android-phone`.                                                                                                   |

After [connecting a Dot](docs/mcp.md#connect-a-dot), try this with notification sync enabled.

> Wait up to five minutes for a Calendar notification about the design review. Tell me only the time and title.

## Download

Choose a matching installer or portable archive from [Releases](https://github.com/TimothyZhang023/AAPhone/releases). Check its SHA-256 against the checksum list for that platform. The portable archive includes the local plugin and offline guides.

For a recent build, sign in to GitHub and open a successful [Actions run](https://github.com/TimothyZhang023/AAPhone/actions/workflows/ci.yml) on `main`. Download the platform artifact marked `release`. Use `development` only for testing. Skip the temporary `internal-unsigned` transfer.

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

## License and privacy

AAPhone is an independent project. References to ChatGPT, Dots and Codex describe compatibility. OpenAI does not sponsor or endorse AAPhone.

Original AAPhone work is licensed under [Apache-2.0](LICENSE). Keep the [NOTICE](NOTICE) with distributions. Third-party components retain their own terms. Read the [privacy and distribution guide](docs/compliance.md) before handling phone data or redistributing binaries. Use the [security policy](SECURITY.md) for private reports.

## Contributing

See the [contribution guide](CONTRIBUTING.md) and [desktop roadmap](docs/tauri.md). For a bug report, include the platform, AAPhone version and steps using sample data. Keep phone content out of public issues.
