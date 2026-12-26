# AAPhone

在电脑上查看和操作已授权的 Android 手机。用 USB 或无线调试连接后，可以直接投屏、打字、滑动和截图。也可以把画面分享给局域网内的浏览器，或让 Codex 和 Dot 在指定手机上完成任务。

**只想投屏？** 安装电脑端和 ADB 即可。同步通知时才需要安装 AAPhone 手机端。

[使用指南](docs/guide.md) · [系统架构](docs/architecture.md) · [Codex、Dot 和 MCP](docs/mcp.md) · [构建与验证](docs/development.md) · [桌面功能规划](docs/tauri.md)

## 下载

登录 GitHub，在 [Actions](https://github.com/TimothyZhang023/AAPhone/actions/workflows/ci.yml) 打开一次成功的构建，从 **Artifacts** 下载对应平台的压缩包并解压。只用桌面端可运行安装包。需要本地插件和离线文档时，再解开其中的便携包。

| 电脑                        | 构建产物前缀                                | 启动方式                                 |
| --------------------------- | ------------------------------------------- | ---------------------------------------- |
| Windows x64                 | `AAPhone-windows-x64`                       | 运行安装程序，或解压后打开 `AAPhone.exe` |
| Linux x64 / ARM64           | `AAPhone-linux-x64` / `AAPhone-linux-arm64` | 安装 DEB，或解压后运行 `./aaphone`       |
| macOS Intel / Apple Silicon | `AAPhone-macos-x64` / `AAPhone-macos-arm64` | 打开 DMG，或解压后打开 `AAPhone.app`     |

Linux 需要 WebKitGTK 4.1 和系统视频解码器。macOS 要求 12.0 或更高版本，使用本地签名，未经 Apple 公证。需要升级已有手机端时，请先看[签名说明](docs/development.md#签名与升级)。

## 第一次投屏

1. **电脑装好 ADB**。解压 [Android SDK Platform Tools](https://developer.android.com/tools/releases/platform-tools)，将 `platform-tools` 目录加入 `PATH`，新开终端运行 `adb version` 确认。
2. **手机授权**。打开「开发者选项 → USB 调试」，用数据线连接电脑，在手机上确认调试授权。
3. **打开 AAPhone**。只有一台实体手机在线时自动连接。多台在线时点「连接设备」选定目标。画面出现后，用左键点击或按住拖动，用右键返回。点选手机输入框即可打字。

想拔掉数据线，按[无线调试步骤](docs/guide.md#无线连接)配对。想让另一台设备用浏览器访问，按[局域网分享步骤](docs/guide.md#浏览器访问)操作。

## 常用功能

| 想做什么                             | 从哪里开始                                                     |
| ------------------------------------ | -------------------------------------------------------------- |
| 只关手机实体屏，继续投屏操作         | [应用设置 → 通用 → 连接时手机屏幕](docs/guide.md#实体屏与方向) |
| 优先流畅度、调整画质或把声音切到电脑 | [投屏与方向设置](docs/guide.md#画面与声音)                     |
| 看手机 CPU、内存和帧率               | [设备栏与连接状态](docs/guide.md#性能读数)                     |
| 用另一台手机全屏操作                 | [局域网访问 → 扫码登录 → 全屏](docs/guide.md#手机网页)         |
| 发送文件、安装 APK                   | [拖入 Windows 桌面窗口](docs/guide.md#文件与应用)              |
| 接收和检索手机通知                   | [手机端应用 → 安装手机端](docs/guide.md#通知同步)              |
| 让 Codex 或 Dot 查询设备、等待新通知 | [安装本地插件](docs/mcp.md#安装插件)                           |
| 重连手机、改端口或查看日志           | [应用设置与故障排查](docs/guide.md#连接与排查)                 |

## 工作原理

电脑上的 Rust 核心通过 ADB 连接手机，桌面窗口和本地 MCP 工具共用这层设备操作。开启分享后，浏览器通过电脑上的 HTTPS 服务访问指定手机。通知经独立通道写入电脑上的 SQLite 数据库。

**只向可信电脑授权，谨慎分享访问密码。** 登录网页的人可以看到并操作当前手机。通知同步和局域网访问按需开启。详见[数据保存与权限](docs/guide.md#数据与隐私)。

开发者可从[架构图与源码入口](docs/architecture.md)开始，再按[构建说明](docs/development.md)运行检查。投屏使用 [scrcpy 5.0.1](https://github.com/Genymobile/scrcpy/releases/tag/v5.0.1)，遵循 [Apache 2.0 许可](crates/core/assets/scrcpy-LICENSE.txt)。
