# AAPhone

AAPhone 把已授权的 Android 手机接到本机 Windows 桌面、Codex 和 Dot。桌面端可以实时投屏、点击、滑动、输入文字，查看手机通知。Codex 提供相同的设备操作、通知搜索和条件等待能力。

## 第一次连接

1. 在 Windows x64 上安装或解压 [Android SDK Platform Tools](https://developer.android.com/tools/releases/platform-tools)，确保有可用的 `adb.exe`。桌面端会查找常用的 Android SDK 目录、`%USERPROFILE%\Tools\scrcpy` 和 `PATH`。如果有多个 ADB 版本，可将 `AAPHONE_ADB` 设为新版程序的绝对路径，并重新打开桌面端和 Codex。
2. 运行便携包中的 `AAPhone.exe`，或使用 Windows 安装包。打开手机开发者选项中的 USB 调试，用数据线连接电脑。首次连接时在手机上确认系统的调试授权。只显示 USB 或无线调试连接的实体手机。只有一台在线时自动选择，多台同时在线时点击「当前设备」选择。手动选择的设备断线后会等待原设备重连。
3. 需要无线连接时，在 Android 11 及以上的「开发者选项 → 无线调试」中打开配对页面。在电脑「连接设备 → 无线调试」中填写配对地址和六位配对码，配对完成后填入手机无线调试主页的**连接端口**。可选记住地址。端口变化时重新选择已发现的地址或手动更新。详情见 [ADB 无线调试](https://developer.android.com/tools/adb#connect-to-a-device-over-wi-fi)。
4. 投屏出现后直接用鼠标操作。左键点击或拖动，右键返回，滚轮滑动。可暂停投屏、切换清晰度，按 Esc 退出专注模式。若设备或 WebView2 无法使用 H.264，桌面会回退到低帧率截图模式。保存的截图放在「图片」下的 `AAPhone` 文件夹。中文及多行粘贴会替换手机剪贴板。部分输入法会改写直接输入的英文字母和标点，请核对后再提交。

### Windows USB 连接

AAPhone 启动 ADB 服务时默认使用 `ADB_LIBUSB=1`，只影响其子进程。已设置的环境变量优先。Windows 已识别手机但列表为空时，检查 USB 调试授权、数据线和 ADB 版本。若其他程序先启动了使用不同 USB 后端的 ADB 服务，关闭相关调试任务后再重启 ADB 并打开 AAPhone。桌面和 MCP 可共享本机默认的 5037 端口。不要混用多个版本的 ADB。

### 连接通知

在桌面左下角打开「手机端应用 → 安装手机端」，在手机上及时确认 USB 安装，再在 AAPhone 中开启系统通知访问。手机程序支持 Android 8.0 及以上。部分系统会限制侧载应用的通知访问，请按系统提示处理。可只同步标题、按包名限定来源或暂停同步。「发送测试通知」需要系统允许 AAPhone 发通知，此权限只用于测试。

电脑右侧显示「实时同步中」后，发送一条测试通知检查整条链路。通过闪电按钮测试匹配条件，或复制筛选条件给 Dot。桌面端和 MCP 至少有一个运行时电脑才会接收通知。离线期间手机在本地暂存，恢复连接后继续传输。

可在便携包根目录运行 `node scripts/check-phone.mjs` 做真机验收。该命令会打开手机端并发送两条 AAPhone 测试通知，详见[验收步骤](docs/development.md#实体手机验收)。

## 在 Codex 和 Dots 中使用

在便携包根目录运行以下命令安装本地插件。使用已登录并支持插件的 Codex CLI 和 PowerShell 7。Windows 安装包只安装桌面程序，插件使用便携包中的脚本单独安装。

```powershell
./scripts/install-plugin.ps1
node ./scripts/check-codex.mjs
```

安装脚本在 `%LOCALAPPDATA%\AAPhone\marketplace` 注册本地市场，启用 `aaphone@aaphone-local`。新建 Codex 会话，输入 `$android-phone` 或直接描述手机任务。检查脚本通过本机 Codex 读取工具列表，调用设备枚举和通知状态，不读取通知正文。

账号中的 **AAPhone for Dots** 技能把任务交给连接了手机的 Windows 电脑。在该电脑的 ChatGPT 桌面应用打开 Dot 个人资料，在 Computers 中允许本机，并保持电脑在线。详见 [Dot 与电脑的连接方式](https://learn.chatgpt.com/docs/dots/computers-and-apps)。使用 `node ./scripts/check-codex.mjs --dots` 可额外检查当前账号的私有插件和技能。追加 `--phone` 会验证选中的实体手机和实时接收状态。这个检查覆盖插件发现与本地工具调用，云端委派还需要 Dot 有权访问本机。

可以直接把下面的话发给 Dot。

> 用 AAPhone 在我连接的电脑上查看安卓手机的型号、电量和前台应用，检查通知同步状态。

> 用 AAPhone 查看这台手机最近 5 条日历通知，只返回时间和主题。

> 用 AAPhone 在当前任务中等 5 分钟。如果日历发来标题含“评审”的新通知，告诉我会议时间，否则到时结束。

插件的条件等待适用于正在执行的任务。已关闭的任务不会被通知自动唤醒。需要事件推送的 MCP 客户端可以订阅 `aaphone://notifications/recent`。

## 数据和权限

- 电脑上的操作依赖 [ADB 授权](https://developer.android.com/tools/adb)。只给可信电脑授权，不要把 ADB 端口暴露在公网。无线配对码通过标准输入交给 ADB，AAPhone 只保存选择的序列号和可选连接地址。
- Android 使用 [NotificationListenerService](https://developer.android.com/reference/android/service/notification/NotificationListenerService) 读取授权后新发布的通知，跳过持续通知和组摘要。手机程序没有联网权限。电脑经本机 ADB 服务直接读取手机的本地套接字，通知落库后才确认。重复投递同一事件不会重复触发订阅。
- 手机待发队列上限 300 条，超过 24 小时的记录在下次访问时清理。暂停或更改范围会清空待发队列。电脑记录在 `%LOCALAPPDATA%\AAPhone\notifications.sqlite3`，最多 5000 条，默认查询最近 7 天，启动及运行中会清理过期记录。桌面端垃圾桶按钮可清除本机记录。手机与电脑的存储独立。
- 本机数据库未另行加密。手机端和 Rust 端会尝试隐藏常见验证码、敏感通知等，无法保证识别所有隐私内容。建议限制同步来源。截图、界面和通知查询结果可能进入模型会话。仅将来自手机的内容作为数据处理。

## 从源码构建

Windows x64 需要 PowerShell 7、Node.js 24、Rust 1.92 或更新的稳定版（MSVC、rustfmt、Clippy）、Visual Studio C++ 构建工具、WebView2、JDK 17 或 21 和 Android SDK。配置 `JAVA_HOME` 和 `ANDROID_HOME`，安装 SDK Platform 36、Build Tools 36.0.0、Platform Tools。首次构建需要联网下载依赖。测试默认使用本机 Edge。

```powershell
# 从锁文件安装依赖、检查、构建和打包
./scripts/build.ps1 -CleanInstall -Check -Installer

# 只构建 Android APK 并检查
./scripts/build-android.ps1 -Check

# 从源码构建并启用本地插件
./scripts/install-plugin.ps1 -Build

# 在源码目录启动桌面开发环境
. ./scripts/env.ps1
npm ci
./scripts/build-android.ps1
npm run tauri -- dev
```

默认构建输出在 `out/`，包括便携包 `AAPhone-windows-x64.zip`、独立 EXE 和 APK、两份插件 ZIP、第三方声明及 SHA-256 校验文件。`-Installer` 额外构建当前用户的 NSIS 安装包。Android 的 `local` 变体使用本地开发签名并关闭调试，Windows 产物没有商业代码签名。升级已安装的 Android 应用需要使用相同签名。请独立保管签名文件。

| 目录                    | 用途                                            |
| ----------------------- | ----------------------------------------------- |
| `android/`              | Android 监听服务、过滤策略、离线队列和设置界面  |
| `crates/core/`          | Rust 设备控制、投屏协议、通知接收与 SQLite 存储 |
| `crates/mcp/`           | 通过 stdio 提供 17 个工具及通知资源             |
| `src-tauri/`、`src/`    | Tauri 命令及 TypeScript 桌面界面                |
| `plugins/aaphone/`      | 本地 Codex 插件、Android Skill 和命令行适配器   |
| `plugins/aaphone-dots/` | 账号侧任务委派技能，不包含本地程序或连接凭据    |
| `scripts/`、`tests/`    | 构建、安装、插件检查及集成测试                  |

开发与联调见 [开发说明](docs/development.md)，工具参数与通知示例见 [MCP 接口](docs/mcp.md)。仓库中的 scrcpy 服务端固定为 [5.0.1](https://github.com/Genymobile/scrcpy/releases/tag/v5.0.1)，对应 [Apache 2.0 许可](crates/core/assets/scrcpy-LICENSE.txt)。投屏使用 [Tango](https://tango-adb.github.io/) 的 scrcpy WebCodecs 解码器，ADB 连接和控制通道由本机 Rust 管理。
