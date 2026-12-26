# 开发和验证

## 仓库约定

- 在根目录运行 `. ./scripts/env.ps1`，脚本只修改当前 PowerShell 会话的工具链环境。开发机如有 `.tools/` 下的本地工具链会优先使用。标准 SDK、JDK、Rust 和 Node.js 安装也可直接使用。
- Android 使用 Gradle Wrapper、AGP 8.13.2、Java 17、`minSdk 26` 和 `targetSdk 36`。应用代码放在 `android/app/src/main/java/dev/aaphone/bridge`。面向用户的字符串使用资源目录。纯通知策略不依赖 Android 运行时，测试在 `android/app/src/test`。
- Tauri 在编译期嵌入 `src-tauri/resources/aaphone.apk`，请先执行 `./scripts/build-android.ps1`。新检出时由 Android 的本地 debug 签名配置创建开发密钥。如需沿用本项目已生成的本地开发密钥，可放在 `.tools/signing/aaphone-dev.jks`。请勿提交该文件。
- 设备动作、参数校验和存储语义在 `aaphone-core` 实现。Tauri 和 MCP 复用这一层。Rust 通过 `cargo fmt` 格式化，TypeScript、JSON、Markdown 由 `npm run format` 格式化，Android Java 采用 Google Java Format。保留 `Cargo.lock`、`package-lock.json`、Gradle Wrapper 和校验值。
- 发布本地版本时同步工作区、前端、Tauri、Android 和两个本地插件清单的版本，递增 Android 的 `versionCode`。账号插件单独版本化。Windows、Linux 和 macOS 共用 `scripts/plugin-files.json` 的发布清单。不要把本地 MCP、调试包和配置放入账号插件。

## 连接和投屏的代码分工

| 范围             | 代码入口                                                          | 变更时注意                                                                                                                                      |
| ---------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 桌面设备连接     | `src/connection.ts`                                               | 区分选中目标、在线目标和 ADB 传输 ID。重连期间丢弃旧状态，维护完成后重新读取。                                                                  |
| 桌面界面和偏好   | `src/device.ts`、`src/connection-dialog.ts`、`src/preferences.ts` | 主界面协调预览和设备栏，弹窗展示设备和无线配对表单，偏好模块处理迁移、保存和重连条件。                                                          |
| 网页认证和输入   | `remote/login.mjs`、`remote/client.mjs`                           | 登录表单只处理认证。请求层忽略旧会话的过期响应，按顺序发送输入，失败不重放。                                                                    |
| 网页设备和实体屏 | `remote/device.mjs`、`remote/panel.mjs`                           | 设备栏按需刷新。实体屏控制跟随认证后的手机连接，独立于媒体流。                                                                                  |
| 网页投屏         | `remote/remote.mjs`、`remote/stream.mjs`                          | 页面协调布局、生命周期和绘制。每个实时视频连接单独持有套接字、解码器和计时器，关闭时一并释放。                                                  |
| 局域网资源       | `src-tauri/src/lan/assets.rs`、`src-tauri/src/lan/http.rs`        | 新增网页模块时更新内嵌清单，保持静态资源与认证接口分离。运行 `cargo test --locked -p aaphone browser_modules_and_styles` 核对资源和 MIME 类型。 |

共享 ADB 和设备操作仍由 `crates/core` 实现。桌面扩展的适用范围与验证要点见 [Tauri 能力评估](tauri.md)。

## 桌面设置与日志

- `crates/core/src/preferences.rs` 在 SQLite 的独立配置项中保存端口、托盘和日志选项。ADB CLI、设备枚举、通知、状态采样及投屏套接字在进程启动时读取同一端口。保留自动配置时尊重原有 ADB 环境变量。桌面和插件须连接同一个本机 ADB 服务。
- 局域网分享切换端口时先检查范围及冲突，再尝试绑定新端口并准备 TLS。成功后写入设置并替换监听。旧监听随旧任务取消。使用 `cargo test --locked -p aaphone live_port_change` 可离线检查切换和占用回滚。
- 本地应用通过 `src-tauri/src/logs.rs` 记录固定事件。级别默认 Info，队列满时丢弃新日志，避免阻塞触摸和投屏。只允许静态事件名，不附加设备标识、异常正文、URL、通知或命令输出。
- `--tray` 和 `--minimized` 仅控制启动状态，托盘不可用时保留窗口入口。桌面命令与 Web 远控分离。重连、重启服务、设置及打开日志目录均不暴露给局域网页面或 MCP。

## 桌面直传

USB 默认 H.264、最长边 1600、60 FPS、自动码率。手选分辨率在本次运行中按连接方式保留。桌面与网页共用 Annex B 参数解析，桌面按 scrcpy 的时间戳提交到 WebCodecs。解码策略先请求 `prefer-hardware` 及低延迟，失败后以相同编码重试 `no-preference`。策略无法证明底层实际使用的解码器。

桌面以 `mirror_frame` 按需读取完整视频帧，每个预览只允许一个在途读取。首个关键帧和格式变化时，在同一二进制响应里按顺序携带会话头、编码配置和画面数据。常规帧复用已有字节缓冲。Rust 广播通道保留有界积压，暂停、切换设备或隐藏窗口会取消未完成的读取，静止画面也能及时释放。新订阅者先等待最多 100 毫秒取新关键帧，必要时才请求共享编码器刷新。

WebCodecs 允许冷启动阶段临时提高队列上限。首帧最多宽限 1 秒，若已有输出但仍在追赶，仅在首次输出时给出 700 毫秒的排空期限。额外宽限受每秒目标帧数和 6 MiB 累计压缩数据限制，队列回落至正常阈值一半时立刻结束。桌面 60 FPS 下正常队列达到 8 帧才丢弃积压的解码任务，从下一关键帧恢复。缺少关键帧时通过 `mirror_resync` 通知匹配设备和会话的订阅，沿用采集层的刷新限频。解码失败时在原连接上切换后端，浏览器也可在同一条 WebSocket 上从 WebCodecs 切到 MSE。

桌面根据源时间戳平滑提前到达的帧，最多延迟 10 毫秒，只保留一张待绘制画面并及时释放被替换的 VideoFrame。接收、解码、合并按秒统计。主窗口显示绘制提交 FPS，和显示器最终呈现的帧率可能有差异。比较性能时只记录计数和时间，勿保存投屏内容。

「随窗口」按画面最长边的物理像素分档，边界留 6% 余量，拖动结束 850 毫秒后再调整。USB 默认档与随窗口模式在自动码率下可共享分辨率更高的同编码、同帧率网页流。显式选择的分辨率或码率优先。

## 设备状态与权限

设备列表优先向本机 ADB 服务请求 `host:devices-l`，服务未启动或不支持时回退到命令行。指定 `AAPHONE_ADB` 时保留该可执行文件的发现流程。每次操作重新校验目标，桌面和局域网请求使用 `Host::require_selected`。MCP 允许调用者显式选择已授权的手机。常规设备概览和触摸边界检查不请求前台应用信息。

桌面状态轮询和已登录的网页 `/api/status?resources=true` 共用 `crates/core/src/adb/resources.rs`。查询仅接受布尔开关，目标由现有会话决定。按设备序列号和 ADB 传输 ID 区分采样，最小间隔 1.5 秒，单次读取限时 350 毫秒。仅在设备栏或手机网页「连接状态」可见时请求更新，不落盘。CPU 采用 `/proc/stat` 的增量，排除空闲和 I/O 等待，避免重复计算 guest。内存取 `/proc/meminfo` 的 MemTotal 与 MemAvailable。切换设备、计数器回退或样本间隔超过 8 秒时重新建立基线。

已登录网页可将 `overview=true` 和 `resources=true` 合并到同一个状态请求。设备概览通过核心层的 `overview` 读取 Android 版本、显示尺寸、电量和充电状态。型号与连接方式取自当前分享。网页不接收设备序列号、前台应用、已安装包、剪贴板或通知记录。概览在画面就绪后按需读取，自动刷新间隔至少 15 秒，允许用户手动刷新。后端复用截图的并发限制，无空位时略过，单次最长 2 秒，撤销授权时中止。

主窗口仅授权监听和取消监听事件、设置窗口主题。文件拖入仍由原生窗口处理。局域网静态页面仅使用内嵌资源清单，不能调用 Tauri IPC。

## Windows 文件拖放

主窗口从 Tauri 原生拖放事件接收文件，前端只提交一次性的批次 ID 和拖入时的设备序列号。批次在 15 秒内领取，逐项复核当前设备，使用 IPC 通道报告进度。仅桌面端提供 `transfer_drop`。普通文件先通过 `adb push` 写入「下载」中的随机临时文件，完成后按原文件名或数字后缀重命名，失败时尝试清理。文件名通过标准输入传给固定脚本。APK 使用 `adb install -r`，仅随附的手机端安装流程会启动 AAPhone。

## 连接时的实体屏控制

桌面偏好保存在应用配置的 `screenOnConnect` 字段，允许 `keep`、`wake`、`off`。旧配置未写入该字段时，桌面首次启动会导入 WebView 原来的选择，写入成功后移除旧值。显式选择的 `keep` 优先于旧值。迁移本身不会触发 ADB 重连。

通用设置与快捷入口共用同一保存流程。只有屏幕选项改变且保存成功，当前在线手机仍与打开设置时相同，才会调用一次 `adb_maintenance` 的 `reconnect`。目标由核心层再次核对。重连失败仍保留偏好，并提示手动重连。桌面通过序列号和 ADB 传输 ID 识别新连接，兼容两次轮询间已经完成的重连。旧版 ADB 没有传输 ID 时，成功的重连请求会触发一次重新应用。

网页只在登录后的设备设置中提供屏幕选项。浏览器独立保存偏好，在通过认证且分享手机在线后执行一次，确认离线或退出后重置本次连接状态。网页不能触发 ADB 重连。两端都不会因视频重试、调码率或切换编码器重复发送唤醒键。

仅关闭实体屏使用独立的 scrcpy 控制通道，禁用音视频、启动唤醒和剪贴板同步，启用 Android 清理进程。等清理进程自行删除上传文件、复核当前目标后，发送 [SET_DISPLAY_POWER](https://github.com/Genymobile/scrcpy/blob/v5.0.1/server/src/main/java/com/genymobile/scrcpy/control/Controller.java) 关闭实体屏。检测到系统休眠时，才通过同一通道发送 WAKEUP。scrcpy 没有该控制包的执行回执。每个序列号共用一个控制通道，最后一个持有者退出时由 [CleanUp](https://github.com/Genymobile/scrcpy/blob/v5.0.1/server/src/main/java/com/genymobile/scrcpy/CleanUp.java) 尝试恢复仍处于唤醒状态的显示屏。显式唤醒会释放该手机的关屏控制。

桌面通过 `blank_display` 绑定当前序列号。网页通过已认证、同源的 `/api/display-off` WebSocket 持有控制通道，每 5 秒发送 `keepalive`。15 秒没有心跳、撤销授权、停止分享或切换目标时释放。此连接不接收任意设备命令，也不创建视频编码器。

## 验证命令

```powershell
# 生成可分发文件并跑检查。普通检查不操作手机
./scripts/build.ps1 -CleanInstall -Check -Installer

# 分开跑 Rust、脚本、前端检查
. ./scripts/env.ps1
./scripts/build-android.ps1 -Check
cargo fmt --all -- --check
cargo clippy --workspace --locked --all-targets -- -D warnings
cargo test --workspace --locked
cargo build --locked -p aaphone-mcp
npm run format:check
npm run lint
npm test
npm run test:ui
```

默认的 MCP 测试使用临时数据库和不存在的 ADB 路径。Playwright 使用已构建的前端，在 IPC 边界模拟设备，默认使用本机 Edge。若使用其他受支持的浏览器，可设置 `AAPHONE_BROWSER`。

## GitHub Actions

推送到 `main`、提交或更新 PR 时，`.github/workflows/ci.yml` 先在 Windows 2025 x64 生成并校验 Android、桌面和插件包，再由四个原生运行器构建 Linux 和 macOS。也可在仓库的 Actions → CI → Run workflow 手动触发。使用 Node.js 24、Temurin JDK 21、Android SDK 36 和 Rust 1.100.1。依赖缓存覆盖 npm、Gradle 和 Cargo 下载。工作流无需连接手机、登录 Codex 或配置签名密钥。

本地复现时在干净的 Windows 检出中运行下面两条命令。第一条会重新安装依赖并覆盖 `out/` 里的同名产物。

```powershell
./scripts/build.ps1 -CleanInstall -Check -Installer
./scripts/check-artifacts.ps1
```

构建成功后，在该次运行的 Artifacts 中下载 `AAPhone-windows-x64-*`，默认保留 14 天。内含 Windows 程序和安装包、APK、便携包、两个插件包、第三方声明和 `SHA256SUMS`。CI 不会发布 GitHub Release。APK 使用运行器生成的临时开发签名，通常无法覆盖安装本机或其他运行生成的 APK。需要保留手机数据时，请使用原签名在本地构建升级包。

四个任务使用[GitHub 官方运行器](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)，分别检查宿主架构。通过同一工作流的产物 ID 取回 APK 并比对 SHA-256，避免各架构产生不同签名。各任务上传对应的安装包、包含本地插件的 `.tar.gz` 和 `SHA256SUMS`。

| 运行器             | Rust 目标                   | 输出                   |
| ------------------ | --------------------------- | ---------------------- |
| `ubuntu-24.04`     | `x86_64-unknown-linux-gnu`  | `out/linux-x64`，DEB   |
| `ubuntu-24.04-arm` | `aarch64-unknown-linux-gnu` | `out/linux-arm64`，DEB |
| `macos-15-intel`   | `x86_64-apple-darwin`       | `out/macos-x64`，DMG   |
| `macos-15`         | `aarch64-apple-darwin`      | `out/macos-arm64`，DMG |

本地复现需要 Node.js 24、Rust、Clippy、rustfmt 和[对应系统的 Tauri 构建依赖](https://v2.tauri.app/start/prerequisites/)。Ubuntu 24.04 的软件包清单在工作流中。macOS 需要 Xcode 命令行工具。构建脚本用已有 PNG 生成本机 ICNS，生成文件不纳入 Git。安装包仅做本地签名，未使用 Developer ID 或公证服务。

```bash
# 先将同一版本的、已验证签名的 APK 放在 src-tauri/resources/aaphone.apk
bash scripts/build-unix.sh --check
```

Linux 的局域网凭据使用 Secret Service，macOS 使用系统钥匙串。普通单元测试使用临时目录和模拟凭据。若系统不提供凭据存储，局域网分享会提示错误，USB、离线日志和窗口仍可使用。Linux 桌面若无 AppIndicator，建议保留默认的关闭退出行为。WebCodecs 不可用时桌面复用 `remote/mse.mjs` 的同编码 MP4 播放路径，仍不自动切换到截图模式。

## 实体手机验收

单独验证资源监控时，将 `AAPHONE_PHONE_SERIAL` 设为获准测试的手机序列号，运行 `cargo test --locked -p aaphone-core selected_phone_resources -- --ignored --nocapture`。此项只验证设备列表、CPU 与内存，不需要打开手机界面。

普通构建不会操作手机。真机检查前用 USB 或无线调试连接已授权的手机，在桌面端选定目标。安装本次 APK，允许通知访问和发送测试通知，保持手机解锁。运行期间不要在手机上做其他操作。

```powershell
# 先构建发行包，在仓库或便携包根目录运行
node scripts/check-phone.mjs
# 在手机引导中开启常驻服务后，加入输入和后台测试
node scripts/check-phone.mjs --input --background

# 在源码目录追加投屏协议检查，沿用当前选中的手机
. ./scripts/env.ps1
$phone = './plugins/aaphone/skills/android-phone/scripts/phone.mjs'
$env:AAPHONE_PHONE_SERIAL = (node $phone android_devices | ConvertFrom-Json).active
if (!$env:AAPHONE_PHONE_SERIAL) { throw '请先在桌面端选择手机' }
cargo test --locked -p aaphone-core --test device scrcpy_stream -- --ignored
# 另在支持 H.265 的设备上检查 VPS、SPS、PPS 和关键帧
cargo test --locked -p aaphone-core --test device scrcpy_hevc -- --ignored
# 仅连接指定的这一台手机，用临时配置检查固定手机和恢复自动选择时的投屏
cargo test --locked -p aaphone selection_preserves_same_phone_stream -- --ignored
# 验证投屏启动被取消时，只清理本次上传到指定手机的临时文件
cargo test --locked -p aaphone-core cancelled_encoder_start_removes_its_own_upload -- --ignored
```

`check-phone.mjs` 只操作桌面已选中的手机或唯一在线的手机。可传 `--serial` 再次限定目标。它会打开 AAPhone，检查当前方向的截图尺寸，通过手机端按钮发两条测试通知，核对等待、订阅、客户端退出后的接收、分页和去重。测试只查询 AAPhone 的测试通知，保留本机收件记录，不保存截图，不操作剪贴板。两次通知都由手机端发出，首次运行若有发送权限提示，需在手机上确认。可选 `--input` 在默认同步范围下打开包名对话框，输入一个测试包名，逐字检查，再取消编辑并核对同步范围。追加 `--background` 会打开后台设置，退到桌面约 12 秒发送一条本应用测试通知，确认电脑入库、手机回执及两个 MCP 协议版本的资源更新。Rust 单独检查 H.264 会话、配置和关键帧。

`AAPHONE_DATA_DIR` 可指定独立数据库目录。桌面端与 MCP 需使用同一目录才能共享实时接收状态。`AAPHONE_MCP_BIN` 可为 Node 测试指定调试或发布版 MCP 程序。运行 `node scripts/check-codex.mjs --dots --phone` 可通过本机 Codex 验证账号技能、实体手机信息和接收状态。

## 浏览器真机验收

在源码目录执行。先完成上面的设备选择并设置 `AAPHONE_PHONE_SERIAL`。确保手机解锁，测试端口 18843 空闲。测试和实际分享的端口相互独立。测试期间请勿同时操作手机，手机编码器数量有限时可暂停其他投屏。设置实际的局域网网卡地址。测试需要本机 Edge 和 Playwright WebKit，命令沿用当前选择的手机。

```powershell
. ./scripts/env.ps1
cargo build --locked -p aaphone-mcp
npx playwright install webkit
$env:AAPHONE_LAN_IP = '192.168.1.20'
# 可选。仅在手机端来源范围为「全部应用」时测试真实键盘输入
$env:AAPHONE_WEB_INPUT = '1'
cargo test --locked -p aaphone browser_phone_round_trip -- --ignored --nocapture
```

测试使用独立临时配置和一次性密码，通过管道把凭据交给浏览器测试进程。Rust 监听选定的局域网，测试结束即关闭。脚本核对证书、未登录拒绝、跨源拒绝、密码、临时及持久 Cookie、方向查询和视频像素，分别通过桌面鼠标和移动触摸控制真实手机。校验原画尺寸、全屏安全区和画面触摸边界，全屏进入后台设置，返回主页，切换 720 和原画，再用截图模式发一条 AAPhone 测试通知。键盘测试会在 AAPhone 的临时输入框中输入、退格、移动光标和删除，然后取消，复查范围未变。仅在内存中检查像素。可在执行前指定 `$env:AAPHONE_WEB_SHARE="1"` 并发订阅桌面原画流，验证浏览器加入和切换画质。使用 `$env:AAPHONE_WEB_PLAYER="1"` 可在 Edge 禁用 WebCodecs 以单独验证分片 MP4 路径。增加 `$env:AAPHONE_WEB_HEVC="1"` 在桌面浏览器测试 H.265，核对手机发送和浏览器解码的尺寸，在同一个设置面板里调整分辨率和码率，核对全屏工具栏与面板的同步、五档分辨率、帧率变化，以及切回 H.264 后保留固定 8 Mbps 和恢复自动码率。仅测桌面时设置 `$env:AAPHONE_WEB_ENGINE="chromium"`。WebKit 缺少 H.264 支持时，测试会先确认未自动转换，再手动选择 JPEG。WebKit 测试覆盖移动布局和触摸，真实 iOS/macOS 的证书提示和原生全屏行为仍需实机核对。

## 通道与一致性

Android 的 `PhoneListener` 只接受来自 ADB shell 或调试系统 root UID 的本地套接字连接。电脑通过[本机 ADB 服务](https://android.googlesource.com/platform/packages/modules/adb/+/refs/heads/main/docs/dev/services.md)选择已授权的设备，再打开 `localabstract:aaphone_notifications_v1` 数据流。进程退出时连接随之关闭，无需临时转发端口。两边通过 UTF-8 换行分帧。手机首先发送 `{"kind":"hello","v":1}`，电脑答 `READY 1`。空闲时以 `ping` 和 `PONG` 保活。`hello` 和 `ping` 还可以携带 `background` 对象，旧版不发此字段。常驻服务只管理监听器的恢复和用户可见状态，不创建第二个套接字。每条 `posted` 携带事件 UUID。写入 SQLite 事务提交后才答 `ACK <UUID>`。连接在确认前中断时手机保留原 UUID 重试。电脑以 UUID 唯一索引去重，避免重放引发第二次订阅更新。

桌面和 MCP 进程使用同一个目录里的 `receiver.lock` 选出唯一接收方。其他进程读同一 SQLite WAL，在接收进程退出后重新竞争文件锁。查询在一次数据库快照里取游标和列表，分页时不会跳过并发到达的消息。清除历史不会重置递增序号。桌面用 SQLite 的 `data_version`、当前连接的 `total_changes()` 和最早有效记录的接收时间判断历史是否变化。只复用上一次成功的自动查询，手动刷新和相对时间筛选都重新查询。手机端只在内存中缓存空队列状态，在写入成功后唤醒等待的连接，进程重启后以 SQLite 内容为准。

投屏与通知各有独立的 ADB 通道。Rust 启动固定版本的 scrcpy 服务，转发 H.264 或 H.265 数据和触摸事件。Tauri 只向本地窗口发送二进制数据，WebCodecs 在前端解码。`crates/core/assets/scrcpy-server` 是上游发布的未修改依赖。更换版本时同步 Rust 启动参数、会话帧头、控制协议、第三方声明和 `tests/project.test.mjs` 的哈希，再做实体手机验收。

局域网服务独立嵌入 `remote/` 的静态资源。浏览器通过同源 HTTPS 登录。直传和 JPEG 模式在同一条 WSS 连接上传输视频和控制事件。默认原画使用 scrcpy 的 `max_size=0`，帧率上限默认 60，可选 30 或 15。自动码率时，原画、1920、1600、1080、720 在 60 FPS 下的目标码率上限依次为 24、18、13.5、9、4.5 Mbps，在 30 和 15 FPS 下为 16、12、9、6、4 Mbps。直传支持手动指定目标码率。WSS 查询参数 `codec` 只接受 `h264`（默认）或 `h265`，`mbps` 只接受 0（自动）或 1 到 48 的整数。JPEG 兼容请求不能同时指定 HEVC 或手动码率。直传 WebCodecs 按画布实际绘制次数统计 FPS。原生视频播放优先使用每秒的[播放帧数减去丢帧数](https://developer.mozilla.org/en-US/docs/Web/API/VideoPlaybackQuality/totalVideoFrames)，统计缺失或重置时使用 [presentedFrames](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback) 的增量，避免主线程漏掉回调就低估帧率。FPS 旁的接收码率按一秒内交给客户端的压缩视频字节和实际经过时间计算。直传去掉 scrcpy 包头，JPEG 和截图统计图片长度。画面静止时可显示零。相同设备、分辨率上限、实际帧率上限、编码、目标码率和 JPEG 标记的连接共享一条采集通道，新订阅者从新配置和关键帧开始。每个连接独立记录消费进度，触控按来源区分。

直传模式下，网页使用 WebCodecs 解码 Annex B 格式的 H.264 和 [H.265](https://www.w3.org/TR/webcodecs-hevc-codec-registration/)。HEVC 关键帧携带 VPS、SPS 和 PPS。原生播放器路径在浏览器中把同一批 NAL 单元改为长度前缀，封装为分片 MP4 后交给 MediaSource 或 ManagedMediaSource。HEVC 的 `hvc1` 样本项使用 `hvcC` 保存完整参数集。触摸坐标按实际画面尺寸换算，[scrcpy 会读取编码器的尺寸对齐要求](https://github.com/Genymobile/scrcpy/blob/v5.0.1/server/src/main/java/com/genymobile/scrcpy/video/SurfaceEncoder.java#L70-L85)。编码器关闭 B 帧。直传失败只重试直传或显示设置入口。用户手动选择 JPEG 时，电脑用 OpenH264 解码 Baseline AVC 并转为 JPEG，最多 20 FPS。手动截图模式只使用按需截图和受限 HTTP 操作。

每个已授权的投屏连接固定同一目标。网页资源禁止引用 Tauri IPC 或直接把剪贴板、通知内容和配置带入页面。改动访问限制时需运行网络、认证、吊销和真机测试。不要将手机标识、真实截图、证书私钥、密码、会话 Cookie 或本机配置提交到仓库。

### 网络观测

- 工具栏显示当前会话的传输模式和 TCP 协议。切换模式、退出或重连时清空旧计数和延迟。
- WSS 约每秒发一次独立的 4 字节 Ping，匹配 Pong 后发送 `{"rttMs":42}`。它与视频窗口的 8 字节序号分开，静止时继续测量。未归还的探测最多保留 4 秒。截图模式测量单次请求至接收完成的耗时。
- 使用 `--minimized` 启动时，主窗口在初始化阶段最小化，已启用的远程访问和通知同步照常启动。窗口隐藏 1.5 秒后只释放桌面订阅。网页不会因桌面使用其他码率而降至 40 FPS。桌面在现有状态轮询中检查远端采集源，等当前触摸及其发送队列结束再调整。优先复用同编码、同尺寸、同帧率的流，手动码率必须匹配，自动码率可以跟随。若两路原画 60 FPS 无法复用，则本机预览暂限 30 FPS。最后一个远端订阅离开后恢复本机参数。
- 直传按 scrcpy 记录头校验长度，保留原始头部和编码负载，在订阅者之间共享帧数据。

### 音频

- 浏览器取得音频播放许可并呈现第一帧之后，通过单独的同源 WSS 访问 `/api/audio?codec=opus`。使用同一登录、来源检查、设备锁定、撤销和关闭机制。只允许 `opus`、`aac`、`raw`，同一时间只允许一个窗口接管声音。不保存声音，不触及麦克风或通知数据库。
- 桌面和网页共用 `remote/audio.mjs` 的音频队列和解码器，以及采集池的独占锁。桌面端每次切换设备后默认手机播放。只有窗口可见且目标仍是当前选中的手机时才接受 `audio_start`。后续 `audio_frame` 和 `audio_stop` 必须匹配设备与会话。桌面最多排队 8 包，读取时跳过等待超过 120 毫秒的普通音频包，保留配置包。停止、切换设备或最小化时释放占用。
- 独立的 scrcpy 进程只使用 `audio_source=output`，禁用视频、控制和手机同步外放。Android 输出 48 kHz 双声道。Rust 验证编码标识与每包长度，保留 12 字节头和时间戳，不解码、不转码。浏览器通过 AudioDecoder 和 Web Audio 播放，缺少压缩格式解码器时回退到 PCM16LE。按 [浏览器播放策略](https://developer.mozilla.org/en-US/docs/Web/API/Web_Audio_API/Best_practices#autoplay_policy) 在用户操作中启动音频。
- 客户端用音频时钟排程，限制积压，直传可参考最近呈现的视频时间戳。服务器持续读取设备，在未得到播放进度时跳过旧数据，超时释放路由。进入后台或退出立即关闭音频。实际验证只使用合成标记音，不录制用户音频。

### 弱网投屏

- 每个采集源在广播前记录视频帧到达时间。连续 3 帧跨度不超过 300 毫秒、间隔不超过 200 毫秒，且连续更新至少 160 毫秒才参与自适应。停顿会清除尚未确认的拥堵和恢复样本。静止期间继续确认在途数据和响应关键帧请求。FPS 和接收码率只供观察。
- 广播队列保留最多 16 个视频帧或 2 个 JPEG。JPEG 只取最新一帧。直传时，视频帧在队列里超过 95 毫秒且已有更新才可整帧丢弃。关键帧后的 350 毫秒内暂放宽至 210 毫秒，给跟随大关键帧的小预测帧追赶时间。直传还有一种短时例外。当一次确认清空了已满的发送窗口，校正后的确认延迟为 90 至 160 毫秒，且交付速率不低于目标的三分之二时，后续 80 毫秒允许最多 145 毫秒的帧龄，避免因一次突发连续请求关键帧。发送队列上限不变。其他订阅者的阈值为 210 毫秒。没有后续帧时保留最后一张仍可解码的静止画面。
- 跳过参考帧后，先查队列里有没有可用的关键帧。TCP 通常在等待 100 毫秒仍未同步时，用 [scrcpy 视频重置指令](https://github.com/Genymobile/scrcpy/blob/v5.0.1/server/src/main/java/com/genymobile/scrcpy/control/ControlMessage.java) 请求新画面。共用采集源的 TCP 恢复请求至少间隔 800 毫秒。网络阻塞、设备编码和此前已送入 TCP 的数据都可能延长最终恢复时间。
- H.265 自动降档至 4 Mbps 时，原画及最长边上限至少 1600 的画面同时限到 30 FPS，保留更低的用户上限。手动码率不会触发这一限制。低码率 H.265 让编码器声明的帧率跟随上限，[scrcpy 默认声明 60 FPS](https://github.com/Genymobile/scrcpy/blob/v5.0.1/server/src/main/java/com/genymobile/scrcpy/video/SurfaceEncoder.java#L282-L314)。
- 如果这路低码率 H.265 的启动关键帧达到 96 KiB，重置可能反复产生很大的首帧。关键帧后的追赶期延长至 650 毫秒，帧龄上限仍为 210 毫秒。TCP 每 100 毫秒检查一次，采集仍活跃时优先等自然关键帧。距上个关键帧达到 1.8 秒或画面停止更新时，按正常限频主动刷新。
- WSS 每发完一个视频帧就发送带序号的 Ping。浏览器原生 Pong 累计确认已接收的字节，无法证明已经显示。服务端按在途帧数和字节数限制发送。通常允许 6 个在途帧，低码率允许 8 至 12 个，JPEG 允许 2 个。稳定的高往返延迟可按带宽适当扩大窗口，直传最多 16 个。已进入 TCP 的字节无法撤回。
- 自动码率由每个网页连接独立调节。持续排队或严重拥堵触发降档。直传的自动目标下限为 4 Mbps，允许缩小画面也保持这个下限。达到下限后，继续跳过队列里积压的整帧，停止降档。静止、跳帧或画面简单时，实际接收码率仍可低于 4 Mbps。直传连续两次确认的排队延迟低于 125 毫秒就结束上一段拥堵判断，避免把两个孤立的大帧当作持续积压。如果确认的吞吐量仍达到目标，拥堵观察时间从 300 毫秒延长至 500 毫秒。严重拥堵立即降档。旧数据排队发送期间即启动新编码器。等新发送窗口有余量，再取仍可用的首个关键帧切换，沿用原来的 WebSocket。降码率可在拖动中进行。按下时的控制连接和坐标系保留至抬起或取消，新手势按最新画面映射。编码器资源不足时保留原流。
- 直传按一段时间内的累计交付字节评估升档。切换成功后等待 1.5 秒再采样升档。每轮需要至少 6 次独立的健康反馈，覆盖至少 500 毫秒。若至少四分之三的样本延迟不超过 60 毫秒，距上次拥堵或切换满 2 秒后可尝试把目标提高到当前的 4 倍。其他健康链路需要至少 800 毫秒的反馈，稳定 2.4 秒后尝试翻倍。两者都受所选档位上限约束。直传计算时每批确认最多计入相当于当前目标 100 毫秒的数据量。流量过小会延长观察并缩小步幅。升档后 6 秒内又降档，或新编码器未能启动，后续升档分别等待 4、8、12 秒再小步尝试。手机静止时清空本轮样本，触摸按住期间推迟升档。
- 只有自动码率的 H.264、H.265 直传允许查询参数 `adaptive=1`，表示同时允许临时降低最长边上限。降至 4 Mbps 时，原画与 1920 档的上限为 1600，1600 档可降到 1080，1080 档可降到 720。达到码率下限后不再继续降低尺寸。缺省时只调码率。手动码率和 JPEG 都不参与自动调节。服务器按需发出文本状态，例如 `{"bitrate":4000000,"skipped":37}`。单位为 bit/s，跳帧数仅统计此连接在服务端转发时跳过的帧。
- 网页的 WebCodecs 解码积压时释放旧解码器，分片 MP4 路径会清理尚未提交的片段并追赶播放进度。两种路径都可通过 `sync` 请求从下一关键帧继续。直传保持用户选择的编码，兼容模式仍需手动开启。
- 验收时分别模拟下行限速和固定传播延迟，观察设置中的当前目标、实际尺寸和恢复情况。可先用自动原画播放动态画面，将下行限制到 2.4 Mbps，确认「目标码率」降至 4 Mbps 后保持，设置中显示跳帧数，再解除限速观察恢复。另选最长边 720 和 15 或 30 FPS 核对起始目标为 4 Mbps。使用带独立序号的触摸标记测量从浏览器按下到标记出现在解码画面的时间，同时记录成功匹配数。网络收帧数、显示帧率、操作反馈延迟应分别统计。只保留汇总值，不保存屏幕或凭据。

## 输入与坐标回归

桌面端和电脑网页共用 `remote/workspace.css` 与 `remote/display.mjs`。设备侧栏与右栏按容纳完整画面所需的空间依次收起，优先保留左侧设备栏。顶栏提供收起栏目的入口。专注模式保留工具条与安卓导航，隐藏两侧面板。浏览器只保留一份投屏设置表单，在右栏和弹窗之间移动，避免切换布局时重置投屏参数。

`remote/layout.mjs` 根据可用空间、触屏类型和全屏状态选择电脑或移动布局。普通移动布局在底部与右侧工具条中选取能容纳较大画面的方案。全屏先计算安全区内最大的等比矩形。空白够用时将工具条停在右侧或底部，必要时平移画面。空白不足时使用可拖动的 44 像素悬浮按钮，按钮和工具栏不向手机发送手势。移动与全屏模式的三个系统键放在「⋯」菜单。原生全屏被拒绝时保留页内全屏，退出时还原原有布局。移动端文字输入框跟随可视视口的高度和垂直偏移，软键盘拉起时只调整编辑面板。

桌面和网页共用 `remote/input.mjs`。用画布可见矩形和解码帧的实际宽高换算触点，边框、状态栏、安全区和工具栏不计入坐标。输入和视频会话绑定，旋转、手动切换画质、失焦和取消指针时结束原手势。同方向的自动降分辨率会沿用按下时的坐标系。截图模式按手机截图坐标提交单次操作。

- 触屏实时操作时，浏览器支持 [pointerrawupdate](https://www.w3.org/TR/pointerevents3/#the-pointerrawupdate-event) 就在按下到松手之间提前取点，同一手指的普通移动事件按时间去重。始终保留 `pointermove`。浏览器提供 [getCoalescedEvents](https://developer.mozilla.org/en-US/docs/Web/API/PointerEvent/getCoalescedEvents) 时最多取最近 12 个历史点。触屏、鼠标和触控笔统一按采样时间控制约 8 毫秒的发送间隔，首点立即发送。合并期间方向反转时，会先发出转折点。松手前送出末点，取消时清空待发点。抬起后最多额外预读三次亮屏状态，只做被动查询。
- 鼠标快速横拖时过滤松手前的微小反向抖动，减速时将末段在实际范围内分点送达。明显反向、长按、触屏及触控笔保留原始坐标。触屏实时控制会发送真实的抬起坐标。最后一个移动点和抬起位置只相差不到短边的 1% 时，不再额外合成移动事件。
- 远程实时触控走有序的 WSS。Rust 每次发点前重新检查队列，只压缩方向不变的旧移动点。保留最后 100 毫秒的速度变化和转向。明确在终点停住时，可跳过更早的同向移动。不同操作、尺寸、相同时间戳的松手插值不会合并。
- scrcpy 在 Android 收到控制包时打时间戳。Rust 以浏览器相邻触点的时间差安排移动，避免网络卡顿后把所有积压点同时注入。密集快划不会按位移大小逐段加时。短时断流后若手指一直在移动，可从上一实际触点恢复一个完整采样间隔。对稀疏轨迹在已知点之间补点，Windows 使用阻塞线程池等待短定时，避免阻塞异步工作线程。按照 [Android VelocityTracker 的停顿判断](https://android.googlesource.com/platform/frameworks/native/+/master/libs/input/VelocityTracker.cpp)，若最后移动后静止超过 40 毫秒才抬起，移动与抬起一起到达时也要留出停顿。
- 验收时用同一台手机的 `VelocityTracker` 对比原始触点与远程收到的触点，核对松手速度和方向。可用 `OverScroller` 在相同参数下估算惯性距离。覆盖 60/120 Hz 快划、低采样率、减速、急停、反向、末段成批到达和整段排队。分开记录速度误差、静止后的误滑和浏览器发送耗时，不把惯性估值当作实际应用的滚动距离。

运行 `npm run test:ui` 检查桌面、窄屏、横竖屏、全屏、画质切换、边界、键盘焦点隔离和截图回退。该套件使用合成画面。用 880 × 600、1260 × 830 和竖屏显示器检查两端栏位、导航键、工具条及面板恢复。移动端检查上下和左右安全区、旋转、悬浮按钮拖动、暂停和恢复、加入主屏幕和原生全屏。布局切换不得增加视频连接，「随窗口」在实际像素换档且输入空闲后可重连。另在已授权的真机桌面选择无图标区域，左右各检查一次短甩、慢拖和横滚，在翻页后读取页码验证结果并回到起始页。不要保存真实画面或界面文本。
