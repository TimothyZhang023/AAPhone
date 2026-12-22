# AAPhone

AAPhone 把已授权的 Android 手机接到本机 Windows 桌面、Codex 和 Dot。桌面端可以实时投屏、点击、滑动、输入文字，查看手机通知。同一局域网的 iPhone、iPad 和 Mac 可以用浏览器控制已分享的手机。Codex 提供相同的设备操作、通知搜索和条件等待能力。

## 第一次连接

1. 在 Windows x64 上安装或解压 [Android SDK Platform Tools](https://developer.android.com/tools/releases/platform-tools)，确保有可用的 `adb.exe`。桌面端会查找常用的 Android SDK 目录、`%USERPROFILE%\Tools\scrcpy` 和 `PATH`。如果有多个 ADB 版本，可将 `AAPHONE_ADB` 设为新版程序的绝对路径，并重新打开桌面端和 Codex。
2. 运行便携包中的 `AAPhone.exe`，或使用 Windows 安装包。打开手机开发者选项中的 USB 调试，用数据线连接电脑。首次连接时在手机上确认系统的调试授权。只显示 USB 或无线调试连接的实体手机。只有一台在线时自动选择，多台同时在线时点击「当前设备」选择。手动选择的设备断线后会等待原设备重连。
3. 需要无线连接时，在 Android 11 及以上的「开发者选项 → 无线调试」中打开配对页面。在电脑「连接设备 → 无线调试」中填写配对地址和六位配对码，配对完成后填入手机无线调试主页的**连接端口**。可选记住地址。端口变化时重新选择已发现的地址或手动更新。详情见 [ADB 无线调试](https://developer.android.com/tools/adb#connect-to-a-device-over-wi-fi)。
4. 投屏默认使用原画，可以切换分辨率或暂停。左键点击、按住拖动，右键返回。鼠标滚轮上下滑动，横向滚轮或 Shift + 滚轮可左右翻页。点选手机输入框后可直接用电脑键盘输入。按 Esc 退出专注模式。在「投屏与方向设置」中选择 H.264 或 H.265 直传、调整目标码率和帧率上限、设置手机方向。直传失败时可切回 H.264 或手动选择截图模式。手动保存的截图在「图片」下的 `AAPhone` 文件夹。

### Windows USB 连接

AAPhone 启动 ADB 服务时默认使用 `ADB_LIBUSB=1`，只影响其子进程。已设置的环境变量优先。Windows 已识别手机但列表为空时，检查 USB 调试授权、数据线和 ADB 版本。若其他程序先启动了使用不同 USB 后端的 ADB 服务，关闭相关调试任务后再重启 ADB 并打开 AAPhone。桌面和 MCP 可共享本机默认的 5037 端口。不要混用多个版本的 ADB。

### 连接通知

在桌面左下角打开「手机端应用 → 安装手机端」，在手机上及时确认 USB 安装，再在 AAPhone 中开启系统通知访问。手机程序支持 Android 8.0 及以上。部分系统会限制侧载应用的通知访问，请按系统提示处理。可只同步标题、按包名限定来源或暂停同步。允许 AAPhone 显示通知后，可发送测试通知并开启带有停止按钮的常驻服务。

电脑右侧显示「实时同步中」后，发送一条测试通知检查整条链路。通过闪电按钮测试匹配条件，或复制筛选条件给 Dot。桌面端和 MCP 至少有一个运行时电脑才会接收通知。离线期间手机在本地暂存，恢复连接后继续传输。

可在便携包根目录运行 `node scripts/check-phone.mjs` 做真机验收。该命令会打开手机端并发送两条 AAPhone 测试通知，详见[验收步骤](docs/development.md#实体手机验收)。

### 退到后台后保持通知同步

1. 在电脑「手机端应用 → 后台运行设置」或手机 AAPhone 主页打开引导。开启「常驻服务」后，手机通知栏会显示连接状态。Android 仍负责绑定通知监听器，常驻服务在授权有效时尝试恢复断开的监听。
2. 如果回到桌面后提示「手机端响应超时」，从引导打开「电池优化设置」，仅将 AAPhone 设为「不优化」或「无限制」。小米、Redmi 和 POCO 还可点「检查自启动」，在应用信息中确认自启动。不同厂商的菜单名称可能不同。放宽限制可能增加耗电。
3. 点「退到后台并测试」。手机会回到桌面，约 12 秒后发一条 AAPhone 后台测试通知。再打开引导查看电脑的入库回执。超过 1 分钟未收到时，检查电脑是否运行、ADB 是否在线、通知权限和手机的同步范围。
4. 点常驻通知中的「停止常驻」可以结束服务，普通通知同步仍可继续。关闭手机主页的同步开关可暂停转发并清空待发队列。已启用常驻且权限仍有效时，系统开机解锁或应用升级后会尝试恢复。强行停止后需重新打开应用。

### 用 iPhone、iPad 或 Mac 控制手机

1. 让浏览器设备和 Windows 电脑连接同一可信局域网。电脑保持运行 AAPhone 并连接目标 Android 手机。手机通过 USB 连接电脑时，手机自身无需接入这个 Wi-Fi。
2. 在电脑顶部点「局域网访问」，确认目标手机和网卡，再点「开启局域网访问」。首次启用会生成随机密码。用 iPhone 扫描弹窗中的二维码，或在 Mac 打开显示的网址，例如 `https://192.168.1.20:8843`。二维码只包含网址。请使用电脑显示的实际 IP。
3. HTTPS 证书由本机签发。首次连接可能出现浏览器警告，展开电脑端「首次连接与证书指纹」，核对 SHA-256 后再继续。如无法确认来源或指纹不符，请勿输入密码。用「查看密码」或「复制密码」取得密码。可在「更改访问密码」设置至少 12 个字符的自定义密码或重新生成。
4. 直接在手机画面上点按、长按或拖动。用手机浏览器控制时，点选 Android 输入框后使用画面里的 Android 键盘。用电脑浏览器时，可以按住鼠标左键左右拖动切换桌面，也可以用横向滚轮或 Shift + 滚轮。右键返回。
5. 电脑浏览器点选手机输入框后，可直接输入英文、数字和常用标点。支持回车、退格、Delete、Tab、方向键和粘贴。中文输入法提交文字后会打开确认框，也可以点键盘图标先编辑一段文字。中文、多行、长文本及部分特殊内容需使用手机剪贴板，点确认或按 Ctrl / ⌘ + Enter 才会替换剪贴板并写入。部分 Android 输入法会调整大小写或标点，请核对后再提交。
6. 顶部菜单只切换分辨率。默认「原画」不限制最长边，1920、1600、1080、720 是最长边的像素上限。手机编码器有时会把尺寸向下对齐。实际输出尺寸可在设置中查看。切换时会短暂重新连接视频，保留登录状态。
7. 点全屏图标放大画面。全屏保持手机原始比例，侧边有空间时把工具栏移到右侧，底部三键避开系统手势区。再点退出全屏图标还原。iPhone 可从 Safari「分享 → 添加到主屏幕」以独立窗口打开。不支持原生全屏的浏览器会在网页内放大，系统状态栏可能仍然显示。受系统保护的画面可能变黑。
8. 点右上角「⋯」打开「设置与控制」。默认 H.264 直传。手机和浏览器都支持 HEVC 时，可在「传输模式」中选择「H.265 直传」。电脑只转发编码数据。网页用 WebCodecs 直接解码，或在浏览器内封装为分片 MP4 交给原生播放器。H.265 无法播放时，可点「切回 H.264」。
9. 「目标码率」默认自动，随分辨率和帧率调整。手动选择 1 至 48 Mbps 的预设档位后，切换分辨率、帧率或直传编码仍保留该目标。例如选「原画」和 8 Mbps 可降低目标带宽并保留手机编码器允许的分辨率，选「1080」和 16 Mbps 可减少运动中的压缩痕迹。目标码率不等于实际网络流量，原画仍有压缩。帧率上限可选 60、30 或 15 FPS，默认 60。顶部数字显示实际帧率，静止画面可能降至 0。若浏览器无法直传，可手动切到「JPEG 兼容模式」或「截图模式」。JPEG 由电脑转码，最多 20 FPS，较耗 CPU 和带宽。截图模式按原始截图尺寸定时刷新。重新加载页面会恢复直传。
10. 在「手机方向」选择自动旋转、锁定当前方向或指定横竖屏，再点「应用方向」。有些应用会指定方向，必要时勾选「覆盖应用方向」。设置会保留在 Android 系统中。选择「自动旋转」会解除锁定和强制覆盖。

局域网功能默认关闭。开启后，Rust 桌面程序监听 `0.0.0.0:8843`，仅接受所选 IPv4 私有网段访问对应地址以及本机回环访问。桌面重启会恢复分享。登录时可在可信设备上勾选「在此浏览器保持登录 30 天」，同一来源 IP 下重开浏览器或重启电脑后仍可使用。更换网卡或电脑 IP 变更时需重新选择。无法访问时检查访客网络隔离、Windows 专用网络防火墙规则和电脑是否休眠。不要关闭系统防火墙或把端口转发到公网。

**登录即获得当前分享手机的屏幕和操作权限**，可能看到屏幕中的通知。网页没有 MCP、数据库、通用 shell、ADB 端口或 Tauri 管理接口。分享固定到启用时的手机，切换设备会中断访问。默认登录最多 8 小时，关闭浏览器后可能需要重新登录。选择保持登录时，网页用安全 Cookie 保存随机会话凭据，电脑将该凭据的摘要加密保存在 `lan-browsers.dpapi`。网页不会将密码写入本地存储。来源 IP 改变需重新登录。「设置与控制 → 退出登录」撤销当前会话。电脑端「断开所有浏览器」、改密或关闭分享会撤销全部会话。自定义密码只保存 Argon2id 哈希，随机密码、证书及配置使用当前 Windows 用户的 DPAPI 保护，存于本机数据目录的 `lan.dpapi`。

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

推送到 `main` 或提交 PR 后，可以在 GitHub Actions 的 **CI** 运行页面下载已校验的构建产物。CI 使用临时 Android 签名。手动触发、构建环境及本地复现步骤见 [GitHub Actions 说明](docs/development.md#github-actions)。

Windows x64 需要 PowerShell 7、Node.js 24、Rust 1.92 或更新的稳定版（MSVC、rustfmt、Clippy）、Visual Studio C++ 构建工具、CMake、WebView2、JDK 17 或 21 和 Android SDK。配置 `JAVA_HOME` 和 `ANDROID_HOME`，安装 SDK Platform 36、Build Tools 36.0.0、Platform Tools。首次构建需要联网下载依赖。测试默认使用本机 Edge。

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

| 目录                            | 用途                                            |
| ------------------------------- | ----------------------------------------------- |
| `android/`                      | Android 监听服务、过滤策略、离线队列和设置界面  |
| `crates/core/`                  | Rust 设备控制、投屏协议、通知接收与 SQLite 存储 |
| `crates/mcp/`                   | 通过 stdio 提供 18 个工具及通知资源             |
| `src-tauri/`、`src/`            | Tauri 命令及 TypeScript 桌面界面                |
| `remote/`、`src-tauri/src/lan/` | 浏览器控制页面和 Rust HTTPS 服务                |
| `plugins/aaphone/`              | 本地 Codex 插件、Android Skill 和命令行适配器   |
| `plugins/aaphone-dots/`         | 账号侧任务委派技能，不包含本地程序或连接凭据    |
| `scripts/`、`tests/`            | 构建、安装、插件检查及集成测试                  |

开发与联调见 [开发说明](docs/development.md)，工具参数与通知示例见 [MCP 接口](docs/mcp.md)。仓库中的 scrcpy 服务端固定为 [5.0.1](https://github.com/Genymobile/scrcpy/releases/tag/v5.0.1)，对应 [Apache 2.0 许可](crates/core/assets/scrcpy-LICENSE.txt)。投屏使用 [Tango](https://tango-adb.github.io/) 的 scrcpy WebCodecs 解码器，ADB 连接和控制通道由本机 Rust 管理。
