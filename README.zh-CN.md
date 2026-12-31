# AAPhone · 给 ChatGPT Dots 搭一台自己的云手机

[English](README.md) · **简体中文**

[![持续集成](https://github.com/TimothyZhang023/AAPhone/actions/workflows/ci.yml/badge.svg?branch=main&event=push)](https://github.com/TimothyZhang023/AAPhone/actions/workflows/ci.yml)
[![Apache 2.0](docs/assets/license.svg)](LICENSE)
[![Windows · macOS · Linux](docs/assets/platforms.svg)](#下载)
[![Android 8.0+](docs/assets/android.svg)](docs/guide.zh-CN.md#通知同步)
[![MCP · stdio](docs/assets/mcp.svg)](docs/mcp.zh-CN.md)

**让 Personal Agent 托管你的安卓真机。** 把手机连到你授权的 Windows 电脑，就能在 ChatGPT 里把任务交给 Dots。Dot 通过 AAPhone 打开应用、查看界面、分步操作，核对结果后再告诉你。应用仍在你自己的手机上运行。

**想自己操作时，打开浏览器就能远控。** 登录[分享页面](docs/guide.zh-CN.md#浏览器访问)，选择 **WebRTC**。浏览器直接从电脑接收手机的实时画面，你可以边看边操作。直连失败时，画面自动回退到 WebSocket。

**[接入 ChatGPT Dots](#给-dots-接上手机)** · **[下载](https://github.com/TimothyZhang023/AAPhone/releases)** · [快速上手](#第一次投屏) · [使用指南](docs/guide.zh-CN.md) · [MCP 工具](docs/mcp.zh-CN.md) · [构建](docs/development.zh-CN.md) · [参与贡献](CONTRIBUTING.zh-CN.md)

![AAPhone 桌面端的安卓投屏、设备控制和通知检索界面](docs/assets/desktop.zh-CN.png)

_截图模式演示，使用模拟手机和示例通知。单独使用桌面端无需 AI 账号。_

## 给 Dots 接上手机

1. **连接安卓手机**。在 Windows 电脑上按[第一次投屏](#第一次投屏)完成 USB 调试授权，确认 AAPhone 能显示手机画面。也可以用[无线调试](docs/guide.zh-CN.md#无线连接)。
2. **安装两个插件**。下载 [Windows 便携包](https://github.com/TimothyZhang023/AAPhone/releases/latest/download/AAPhone-windows-x64.zip)，在电脑上[安装本地插件](docs/mcp.zh-CN.md#安装插件)。在账号中启用 **AAPhone for ChatGPT Dots**。
3. **授权这台电脑**。在 [Dot 的 Computers 设置](docs/mcp.zh-CN.md#让-dot-使用这台电脑)中允许这台电脑，保持 ChatGPT 桌面应用在线、手机已连接。可以先试一句「帮我查手机电量，不读取画面和通知」。

连好后，可以把一件具体的事交给 Dot。

> 打开手机上的时钟，看看明早第一个启用的闹钟是几点。告诉我时间和标签，不要改动任何闹钟。

Dot 会把任务交给这台电脑。AAPhone 通过 ADB 读取可见控件、操作手机。请保持手机可用，遇到需要你确认的步骤时亲自处理。

[了解数据如何使用](docs/compliance.zh-CN.md) · [查看 18 个本地 MCP 工具](docs/mcp.zh-CN.md)

## WebRTC 高性能远程控制

在 **Windows、macOS 或 Linux** 上也能单独使用 AAPhone。通过 USB 或无线 ADB 连接，按需选择分辨率和帧率，或让画面随窗口大小调整。开启局域网访问后，同一网络的浏览器也能操作手机。实际帧率取决于手机、解码器和网络。

| 想做什么               | 需要准备什么                                                                  |
| ---------------------- | ----------------------------------------------------------------------------- |
| 投屏、打字、滑动或截图 | 电脑端、ADB 和已授权的安卓手机。USB 或无线调试都可以。                        |
| 从浏览器操作手机       | 在电脑端开启[局域网访问](docs/guide.zh-CN.md#浏览器访问)。                    |
| 查通知、等新消息       | 安装可选的 [Android 手机端](docs/guide.zh-CN.md#通知同步)，选择要同步的应用。 |
| 在本机用 Codex         | 启用 `aaphone@aaphone-local`，新建会话输入 `$android-phone`。                 |

## 下载

从 [Releases](https://github.com/TimothyZhang023/AAPhone/releases) 选择对应平台的安装包或便携包，按该平台的校验清单核对 SHA-256。便携包还包含本地插件和离线文档。

需要近期构建时，登录 GitHub，在 [Actions](https://github.com/TimothyZhang023/AAPhone/actions/workflows/ci.yml) 打开一次 `main` 上成功的构建，从 **Artifacts** 下载对应平台带 `release` 的包。`development` 仅供测试，`internal-unsigned` 是签名前的临时文件，请勿安装。

| 电脑                        | 构建产物前缀                                | 启动方式                                 |
| --------------------------- | ------------------------------------------- | ---------------------------------------- |
| Windows x64                 | `AAPhone-windows-x64`                       | 运行安装程序，或解压后打开 `AAPhone.exe` |
| Linux x64 / ARM64           | `AAPhone-linux-x64` / `AAPhone-linux-arm64` | 安装 DEB，或解压后运行 `./aaphone`       |
| macOS Intel / Apple Silicon | `AAPhone-macos-x64` / `AAPhone-macos-arm64` | 打开 DMG，或解压后打开 `AAPhone.app`     |

Linux 需要 WebKitGTK 4.1 和系统视频解码器。macOS 要求 12.0 或更高版本，使用本地签名，未经 Apple 公证。需要升级已有手机端时，请先看[签名说明](docs/development.zh-CN.md#签名与升级)。

## 第一次投屏

1. **电脑装好 ADB**。解压 [Android SDK Platform Tools](https://developer.android.com/tools/releases/platform-tools)，将 `platform-tools` 目录加入 `PATH`，新开终端运行 `adb version` 确认。
2. **手机授权**。打开「开发者选项 → USB 调试」，用数据线连接电脑，在手机上确认调试授权。
3. **打开 AAPhone**。只有一台实体手机在线时自动连接。多台在线时点「连接设备」选定目标。画面出现后，用左键点击或按住拖动，用右键返回。点选手机输入框即可打字。

**默认语言是英语。** 在 **App settings → General → Language** 选择「简体中文」，点 **Save settings**。桌面界面和托盘菜单一起切换。网页与 Android 手机端[单独记住各自的语言](docs/guide.zh-CN.md#界面语言)。

想拔掉数据线，按[无线调试步骤](docs/guide.zh-CN.md#无线连接)配对。想让另一台设备用浏览器访问，按[局域网分享步骤](docs/guide.zh-CN.md#浏览器访问)操作。

## 常用功能

| 想做什么                             | 从哪里开始                                                           |
| ------------------------------------ | -------------------------------------------------------------------- |
| 只关手机实体屏，继续投屏操作         | [应用设置 → 通用 → 连接时手机屏幕](docs/guide.zh-CN.md#实体屏与方向) |
| 优先流畅度、调整画质或把声音切到电脑 | [投屏与方向设置](docs/guide.zh-CN.md#画面与声音)                     |
| 看手机 CPU、内存和帧率               | [设备栏与连接状态](docs/guide.zh-CN.md#性能读数)                     |
| 用另一台手机全屏操作                 | [局域网访问 → 扫码登录 → 全屏](docs/guide.zh-CN.md#手机网页)         |
| 发送文件、安装 APK                   | [拖入 Windows 桌面窗口](docs/guide.zh-CN.md#文件与应用)              |
| 接收和检索手机通知                   | [手机端应用 → 安装手机端](docs/guide.zh-CN.md#通知同步)              |
| 让 Codex 或 Dot 查询设备、等待新通知 | [安装本地插件](docs/mcp.zh-CN.md#安装插件)                           |
| 重连手机、改端口或查看日志           | [应用设置与故障排查](docs/guide.zh-CN.md#连接与排查)                 |

## 工作原理

电脑上的 Rust 核心通过 ADB 连接手机，桌面窗口和本地 MCP 工具共用这层设备操作。开启分享后，浏览器通过电脑上的 HTTPS 服务访问指定手机。通知经独立通道写入电脑上的 SQLite 数据库。

**只向可信电脑授权，谨慎分享访问密码。** 登录网页的人可以看到并操作当前手机。通知同步和局域网访问按需开启。详见[数据保存与权限](docs/guide.zh-CN.md#数据与隐私)。

开发者可从[架构图与源码入口](docs/architecture.zh-CN.md)开始，再按[构建说明](docs/development.zh-CN.md)运行检查。投屏使用 [scrcpy 5.0.1](https://github.com/Genymobile/scrcpy/releases/tag/v5.0.1)，遵循 [Apache 2.0 许可](crates/core/assets/scrcpy-LICENSE.txt)。

## 许可与隐私

AAPhone 是独立项目。提及 ChatGPT、Dots 和 Codex 是为了说明兼容性。本项目未经 OpenAI 赞助或背书。

AAPhone 原创部分采用 [Apache-2.0](LICENSE)，再分发时请保留 [NOTICE](NOTICE)。第三方组件沿用各自许可。处理手机数据或分发二进制包前，请阅读[隐私与分发说明](docs/compliance.zh-CN.md)。安全问题请按[安全政策](SECURITY.zh-CN.md)私下报告。

## 参与贡献

请先阅读[贡献指南](CONTRIBUTING.zh-CN.md)与[桌面功能规划](docs/tauri.zh-CN.md)。反馈问题时，请注明平台、AAPhone 版本和使用模拟数据的复现步骤。避免在公开 Issue 中粘贴手机内容。
