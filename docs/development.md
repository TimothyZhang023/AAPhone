# 开发和验证

## 仓库约定

- 在根目录运行 `. ./scripts/env.ps1`，脚本只修改当前 PowerShell 会话的工具链环境。开发机如有 `.tools/` 下的本地工具链会优先使用。标准 SDK、JDK、Rust 和 Node.js 安装也可直接使用。
- Android 使用 Gradle Wrapper、AGP 8.13.2、Java 17、`minSdk 26` 和 `targetSdk 36`。应用代码放在 `android/app/src/main/java/dev/aaphone/bridge`。面向用户的字符串使用资源目录。纯通知策略不依赖 Android 运行时，测试在 `android/app/src/test`。
- Tauri 在编译期嵌入 `src-tauri/resources/aaphone.apk`，请先执行 `./scripts/build-android.ps1`。新检出时由 Android 的本地 debug 签名配置创建开发密钥。如需沿用本项目已生成的本地开发密钥，可放在 `.tools/signing/aaphone-dev.jks`。请勿提交该文件。
- 设备动作、参数校验和存储语义在 `aaphone-core` 实现。Tauri 和 MCP 复用这一层。Rust 通过 `cargo fmt` 格式化，TypeScript、JSON、Markdown 由 `npm run format` 格式化，Android Java 采用 Google Java Format。保留 `Cargo.lock`、`package-lock.json`、Gradle Wrapper 和校验值。
- 发布本地版本时同步工作区、前端、Tauri、Android 和两个本地插件清单的版本，递增 Android 的 `versionCode`。账号插件单独版本化。更新安装文件清单时同步 `scripts/plugin-files.ps1`。不要把本地 MCP、调试包和配置放入账号插件。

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

推送到 `main`、提交或更新 PR 时，`.github/workflows/ci.yml` 在 Windows 2025 x64 上运行。也可在仓库的 Actions → CI → Run workflow 手动触发。使用 Node.js 24、Temurin JDK 21、Android SDK 36 和 Rust 1.100.1。依赖缓存覆盖 npm、Gradle 和 Cargo 下载。工作流无需连接手机、登录 Codex 或配置签名密钥。

本地复现时在干净的 Windows 检出中运行下面两条命令。第一条会重新安装依赖并覆盖 `out/` 里的同名产物。

```powershell
./scripts/build.ps1 -CleanInstall -Check -Installer
./scripts/check-artifacts.ps1
```

构建成功后，在该次运行的 Artifacts 中下载 `AAPhone-windows-x64-*`，默认保留 14 天。内含 Windows 程序和安装包、APK、便携包、两个插件包、第三方声明和 `SHA256SUMS`。CI 不会发布 GitHub Release。APK 使用运行器生成的临时开发签名，通常无法覆盖安装本机或其他运行生成的 APK。需要保留手机数据时，请使用原签名在本地构建升级包。

## 实体手机验收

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

使用 `$env:AAPHONE_WEB_RTC="1"` 在桌面浏览器增加 WebRTC 验收。检查只收视频的媒体轨、WSS 无二进制投屏会话头、分辨率和固定码率切换、全屏触控及切回直传时的视频轨释放。设置 `$env:AAPHONE_WEB_RTC_HEVC="1"` 可单独验证 WebRTC H.265，需选择提供该编码的浏览器，例如 `$env:AAPHONE_BROWSER="chrome"`。两种 WebRTC 验收可加 `$env:AAPHONE_WEB_TCP="1"` 强制测试 TCP，并断言路径和实际接收码率可见。两种测试都可与 `AAPHONE_WEB_SHARE` 和 `AAPHONE_WEB_HEVC` 组合。跨设备验收请在同网段的独立浏览器复查 UDP 和 TCP 连通性。Playwright 的 WebKit 构建可能缺少 WebRTC 接口，不能据此推断 iOS Safari 的支持情况。

## 通道与一致性

Android 的 `PhoneListener` 只接受来自 ADB shell 或调试系统 root UID 的本地套接字连接。电脑通过[本机 ADB 服务](https://android.googlesource.com/platform/packages/modules/adb/+/refs/heads/main/docs/dev/services.md)选择已授权的设备，再打开 `localabstract:aaphone_notifications_v1` 数据流。进程退出时连接随之关闭，无需临时转发端口。两边通过 UTF-8 换行分帧。手机首先发送 `{"kind":"hello","v":1}`，电脑答 `READY 1`。空闲时以 `ping` 和 `PONG` 保活。`hello` 和 `ping` 还可以携带 `background` 对象，旧版不发此字段。常驻服务只管理监听器的恢复和用户可见状态，不创建第二个套接字。每条 `posted` 携带事件 UUID。写入 SQLite 事务提交后才答 `ACK <UUID>`。连接在确认前中断时手机保留原 UUID 重试。电脑以 UUID 唯一索引去重，避免重放引发第二次订阅更新。

桌面和 MCP 进程使用同一个目录里的 `receiver.lock` 选出唯一接收方。其他进程读同一 SQLite WAL，在接收进程退出后重新竞争文件锁。查询在一次数据库快照里取游标和列表，分页时不会跳过并发到达的消息。清除历史不会重置递增序号。

投屏与通知各有独立的 ADB 通道。Rust 启动固定版本的 scrcpy 服务，转发 H.264 或 H.265 数据和触摸事件。Tauri 只向本地窗口发送二进制数据，WebCodecs 在前端解码。`crates/core/assets/scrcpy-server` 是上游发布的未修改依赖。更换版本时同步 Rust 启动参数、会话帧头、控制协议、第三方声明和 `tests/project.test.mjs` 的哈希，再做实体手机验收。

局域网服务独立嵌入 `remote/` 的静态资源。浏览器通过同源 HTTPS 登录。直传和 JPEG 模式在同一条 WSS 连接上传输视频和控制事件。WebRTC 使用独立的 UDP 或 TCP 视频通道，触摸、按键和直接输入的 ASCII 仍走 WSS。默认原画使用 scrcpy 的 `max_size=0`，帧率上限默认 60，可选 30 或 15。自动码率时，原画、1920、1600、1080、720 在 60 FPS 下的目标码率上限依次为 24、18、13.5、9、4.5 Mbps，在 30 和 15 FPS 下为 16、12、9、6、4 Mbps。直传和 WebRTC 支持手动指定目标码率。WSS 查询参数 `codec` 只接受 `h264`（默认）或 `h265`，`mbps` 只接受 0（自动）或 1 到 48 的整数。JPEG 兼容请求不能同时指定 HEVC 或手动码率。直传 WebCodecs 按画布实际绘制次数统计 FPS。原生视频播放优先使用每秒的[播放帧数减去丢帧数](https://developer.mozilla.org/en-US/docs/Web/API/VideoPlaybackQuality/totalVideoFrames)，统计缺失或重置时使用 [presentedFrames](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback) 的增量，避免主线程漏掉回调就低估帧率。FPS 旁的接收码率按一秒内交给客户端的压缩视频字节和实际经过时间计算。直传去掉 scrcpy 包头，JPEG 和截图统计图片长度，WebRTC 使用入站视频 RTP 的 `bytesReceived` 增量。计数器不可用时显示占位，采集静止时可显示零。相同设备、分辨率上限、实际帧率上限、编码及 profile、目标码率和 JPEG 标记的连接共享一条采集通道，新订阅者从新配置和关键帧开始。每个连接独立记录消费进度，触控按来源区分。

直传模式下，网页使用 WebCodecs 解码 Annex B 格式的 H.264 和 [H.265](https://www.w3.org/TR/webcodecs-hevc-codec-registration/)。HEVC 关键帧携带 VPS、SPS 和 PPS。原生播放器路径在浏览器中把同一批 NAL 单元改为长度前缀，封装为分片 MP4 后交给 MediaSource 或 ManagedMediaSource。HEVC 的 `hvc1` 样本项使用 `hvcC` 保存完整参数集。触摸坐标按实际画面尺寸换算，[scrcpy 会读取编码器的尺寸对齐要求](https://github.com/Genymobile/scrcpy/blob/v5.0.1/server/src/main/java/com/genymobile/scrcpy/video/SurfaceEncoder.java#L70-L85)。编码器关闭 B 帧。直传失败只重试直传或显示设置入口。用户手动选择 JPEG 时，电脑用 OpenH264 解码 Baseline AVC 并转为 JPEG，最多 20 FPS。手动截图模式只使用按需截图和受限 HTTP 操作。

每个已授权的投屏连接固定同一目标。网页资源禁止引用 Tauri IPC 或直接把剪贴板、通知内容和配置带入页面。改动访问限制时需运行网络、认证、吊销和真机测试。不要将手机标识、真实截图、证书私钥、密码、会话 Cookie 或本机配置提交到仓库。

### WebRTC 视频通道

- 在鉴权成功的 `/api/stream` 上设置 `rtc=1`，默认 H.264。指定 `codec=h265` 仅协商 HEVC Main。两者都拒绝 `jpeg=1`。浏览器在 WSS 中提交单条只收视频的 SDP Offer，服务端回复 Answer。协商消息上限为 32 KiB，输入事件仍限制为 2 KiB。浏览器不采集摄像头或麦克风。请勿记录原始 SDP、ICE 凭据或媒体内容。
- 服务端使用 [str0m](https://docs.rs/str0m/0.26.0/str0m/) 的 ICE Lite 模式，移除客户端提供的候选地址。默认同时提供 UDP 和被动 [ICE-TCP](https://www.rfc-editor.org/rfc/rfc6544.html) 候选。可用 `transport=udp` 或 `transport=tcp` 限制路径，仅适用于 `rtc=1`。UDP 仅在 HTTPS 所用网卡绑定 8844 至 8847 中的可用端口，自动模式下端口占满仍可使用 TCP。仅接受同一客户端 IP。关闭 WSS、吊销授权、停止分享或切换目标时释放媒体通道。触摸与键盘输入沿用有序的 WSS，不创建数据通道。
- TCP 使用 HTTPS 监听端口 8843。通过网段检查后，仅在同一来源 IP 与本地地址存在已鉴权的协商时检查连接前缀。TLS 流量原样交给 rustls。以 [RFC 4571](https://www.rfc-editor.org/rfc/rfc4571.html) 分帧的 STUN 请求按临时 ICE 用户名分派，str0m 校验凭据后再接收媒体连接。协商结束删除注册。两种路径都通过 DTLS-SRTP 加密视频。真机测试使用 TCP 18843 和 UDP 18844 至 18847。
- 服务端通过 WSS 报告选定路径，例如 `{"transport":"tcp"}`。浏览器收到 Answer 后若 ICE 检查失败或 4.8 秒仍未选通，自动和 TCP 模式尝试同编码直传。「仅 UDP」保留错误供排查。建连后静止画面不触发握手超时。
- 浏览器接受 H.264 High 时，可以复用相同配置的桌面采集源。只有 Baseline 可用时，请求独立的 Baseline 编码。每次 H.264 编码配置变动时，从 SPS 读取 profile 选择已协商的 RTP 负载类型。H.265 只在浏览器报告接收能力且 Offer 包含 HEVC 时使用。发送关键帧时补齐当次编码参数。RTP 时间使用 Android 的微秒时间戳，在切换编码器和旋转时重新对齐。
- 浏览器使用原生视频轨，触控层跟随实际视频尺寸。尽量减少播放缓冲，具体时长由浏览器决定。局域网路径不需要外部信令服务、TURN 中继、桌面视频解码或 MP4 封装。

### 网络观测

- 状态栏按当前会话显示路径。WebRTC 的传输协议取自服务端实际选中的 ICE 候选对，尚未选定时显示省略号。切换直传、回退、退出或重连时清空旧计数和延迟。控制事件始终走同源连接。
- WSS 约每秒发一次独立的 4 字节 Ping，匹配 Pong 后发送 `{"rttMs":42}`。它与视频窗口的 8 字节序号分开，静止时继续测量。未归还的探测最多保留 4 秒。WebRTC 优先取浏览器[所选候选对的 RTT](https://www.w3.org/TR/webrtc-stats/#dom-rtcicecandidatepairstats-currentroundtriptime)，秒数换成毫秒。缺少有效样本时注明控制通道。截图模式则单独统计 HTTP 请求到图片接收完成的时间。
- 每秒比较同一入站视频流的 [RTP 统计](https://www.w3.org/TR/webrtc-stats/#dom-rtcreceivedrtpstreamstats-packetslost)。以丢包增量除以接收增量与丢包增量之和。迟到包使丢包增量为负时按 0 计。遇到计数器重置、缺失、无新包、SSRC 或统计对象变化时显示「—」。TCP 重传、服务器跳帧和浏览器跳过解码输出均不计入此值。
- 使用 `--minimized` 启动时，主窗口在初始化阶段最小化，已启用的远程访问和通知同步照常启动。窗口隐藏 1.5 秒后只释放桌面订阅。网页不会因桌面使用其他码率而降至 40 FPS。桌面在现有状态轮询中检查远端采集源，等当前触摸及其发送队列结束再调整。优先复用同编码、同尺寸、同帧率的流，手动码率必须匹配，自动码率可以跟随。若两路原画 60 FPS 无法复用，则本机预览暂限 30 FPS。最后一个远端订阅离开后恢复本机参数。
- scrcpy 记录头与负载分开读。直传读入保留原始头部的 Vec，WebRTC 直接读取到 str0m 使用的 `Arc<[u8]>`，关键帧预留当前编码参数。混合订阅只在其他订阅者实际消费时恢复原始帧格式。ICE-TCP 用向量写入同时提交长度和数据，每批最多 8 包，等待下一个事件前立即清空。媒体走浏览器规定的 [DTLS-SRTP](https://www.rfc-editor.org/rfc/rfc8827.html#section-6.5)，TCP 共用端口时在 TLS 握手前分流，无额外的 HTTPS 媒体封装。

### 音频

- 浏览器取得音频播放许可并呈现第一帧之后，通过单独的同源 WSS 访问 `/api/audio?codec=opus`。使用同一登录、来源检查、设备锁定、撤销和关闭机制。只允许 `opus`、`aac`、`raw`，同一时间只允许一个窗口接管声音。不保存声音，不触及麦克风或通知数据库。
- 独立的 scrcpy 进程只使用 `audio_source=output`，禁用视频、控制和手机同步外放。Android 输出 48 kHz 双声道。Rust 验证编码标识与每包长度，保留 12 字节头和时间戳，不解码、不转码。浏览器通过 AudioDecoder 和 Web Audio 播放，缺少压缩格式解码器时回退到 PCM16LE。按 [浏览器播放策略](https://developer.mozilla.org/en-US/docs/Web/API/Web_Audio_API/Best_practices#autoplay_policy) 在用户操作中启动音频。
- 客户端用音频时钟排程，限制积压，直传可参考最近呈现的视频时间戳。服务器持续读取设备，在未得到播放进度时跳过旧数据，超时释放路由。进入后台或退出立即关闭音频。实际验证只使用合成标记音，不录制用户音频。

### 弱网投屏

- 每个采集源在广播前记录视频帧到达时间。连续 3 帧跨度不超过 300 毫秒、间隔不超过 200 毫秒，且连续更新至少 160 毫秒才参与自适应。停顿会清除尚未确认的拥堵和恢复样本。静止期间继续确认在途数据和响应关键帧请求。FPS 和接收码率只供观察。
- WebRTC 使用有界队列。UDP 分批发送。优先参考传输层反馈，缺失时使用 RTCP 接收报告。自动码率时，浏览器发现突发丢包会通过同一 WSS 提前报告收包速度，格式为 `rtc-loss:<kbps>`，每秒最多一次。报告可提示降档或在下限处调整发包间隔，仍受服务端码率范围和切换冷却时间约束。更换编码器时清空重传缓存。丢包触发自动降码率，连续健康反馈才尝试恢复。固定码率保持原值。浏览器可以请求重传或发出关键帧请求。WebRTC 视频不走下述 WSS 的 Ping / Pong 窗口。
- WebRTC UDP 在自动目标已经为 4 Mbps、仍有大量丢包时，按接收端的实际吞吐控制包间隔，让积压的旧帧在拆成 RTP 包前被跳过。优先使用浏览器的收包速度，缺少近期样本时使用 RTCP 丢包反馈。单帧的发包节奏最多延长 500 毫秒。持续健康的低延迟反馈可以提前解除限制，单次样本最多保留 10 秒。此过程不改变编码目标。
- WebRTC 走 TCP 时，即使媒体积压也可能没有 RTP 丢包。自动和固定码率客户端都通过 WSS 发送累计接收量 `rtc-rx:<bytes>`，服务端对比已提交的视频字节，估计排队量并限制继续发送。只有自动码率且持续积压、交付速度明显偏低才降档。计数器重置或超过 500 毫秒未收到进度时丢弃旧估计，避免浏览器缺少统计接口时停播。
- 广播队列保留最多 16 个视频帧或 2 个 JPEG。JPEG 只取最新一帧。直传和 WebRTC 选中 TCP 时，视频帧在队列里超过 95 毫秒且已有更新才可整帧丢弃。关键帧后的 350 毫秒内暂放宽至 210 毫秒，给跟随大关键帧的小预测帧追赶时间。直传还有一种短时例外。当一次确认清空了已满的发送窗口，校正后的确认延迟为 90 至 160 毫秒，且交付速率不低于目标的三分之二时，后续 80 毫秒允许最多 145 毫秒的帧龄，避免因一次突发连续请求关键帧。发送队列上限不变。其他订阅者的阈值为 210 毫秒。没有后续帧时保留最后一张仍可解码的静止画面。
- 跳过参考帧后，先查队列里有没有可用的关键帧。TCP 通常在等待 100 毫秒仍未同步时，用 [scrcpy 视频重置指令](https://github.com/Genymobile/scrcpy/blob/v5.0.1/server/src/main/java/com/genymobile/scrcpy/control/ControlMessage.java) 请求新画面。共用采集源的 TCP 恢复请求至少间隔 800 毫秒。网络阻塞、设备编码和此前已送入 TCP 的数据都可能延长最终恢复时间。
- H.265 自动降档至 4 Mbps 时，原画及最长边上限至少 1600 的画面同时限到 30 FPS，保留更低的用户上限。手动码率不会触发这一限制。低码率 H.265 让编码器声明的帧率跟随上限，[scrcpy 默认声明 60 FPS](https://github.com/Genymobile/scrcpy/blob/v5.0.1/server/src/main/java/com/genymobile/scrcpy/video/SurfaceEncoder.java#L282-L314)。
- 如果这路低码率 H.265 的启动关键帧达到 96 KiB，重置可能反复产生很大的首帧。关键帧后的追赶期延长至 650 毫秒，帧龄上限仍为 210 毫秒。TCP 每 100 毫秒检查一次，采集仍活跃时优先等自然关键帧。距上个关键帧达到 1.8 秒或画面停止更新时，按正常限频主动刷新。
- WSS 每发完一个视频帧就发送带序号的 Ping。浏览器原生 Pong 累计确认已接收的字节，无法证明已经显示。服务端按在途帧数和字节数限制发送。通常允许 6 个在途帧，低码率允许 8 至 12 个，JPEG 允许 2 个。稳定的高往返延迟可按带宽适当扩大窗口，直传最多 16 个。已进入 TCP 的字节无法撤回。
- 自动码率由每个网页连接独立调节。持续排队或严重拥堵触发降档。直传和 WebRTC 的自动目标下限均为 4 Mbps，允许缩小画面也保持这个下限。达到下限后，继续跳过队列里积压的整帧，停止降档。静止、跳帧或画面简单时，实际接收码率仍可低于 4 Mbps。直传连续两次确认的排队延迟低于 125 毫秒就结束上一段拥堵判断，避免把两个孤立的大帧当作持续积压。如果确认的吞吐量仍达到目标，拥堵观察时间从 300 毫秒延长至 500 毫秒。严重拥堵立即降档。旧数据排队发送期间即启动新编码器。等新发送窗口有余量，再取仍可用的首个关键帧切换，沿用原来的 WebSocket。降码率可在拖动中进行。按下时的控制连接和坐标系保留至抬起或取消，新手势按最新画面映射。编码器资源不足时保留原流。
- 直传按一段时间内的累计交付字节评估升档，WebRTC 参考连续的传输报告或 RTCP 反馈。切换成功后等待 1.5 秒再采样升档。每轮需要至少 6 次独立的健康反馈，覆盖至少 500 毫秒。若至少四分之三的样本延迟不超过 60 毫秒，距上次拥堵或切换满 2 秒后可尝试把目标提高到当前的 4 倍。其他健康链路需要至少 800 毫秒的反馈，稳定 2.4 秒后尝试翻倍。两者都受所选档位上限约束。直传计算时每批确认最多计入相当于当前目标 100 毫秒的数据量。流量过小会延长观察并缩小步幅。升档后 6 秒内又降档，或新编码器未能启动，后续升档分别等待 4、8、12 秒再小步尝试。手机静止时清空本轮样本，触摸按住期间推迟升档。
- 只有自动码率的 H.264、H.265 直传和 WebRTC 允许查询参数 `adaptive=1`，表示同时允许临时降低最长边上限。降至 4 Mbps 时，原画与 1920 档的上限为 1600，1600 档可降到 1080，1080 档可降到 720。达到码率下限后不再继续降低尺寸。缺省时只调码率。手动码率和 JPEG 都不参与自动调节。服务器按需发出文本状态，例如 `{"bitrate":4000000,"skipped":37}`。单位为 bit/s，跳帧数仅统计此连接在服务端转发时跳过的帧。
- 网页的 WebCodecs 解码积压时释放旧解码器，分片 MP4 路径会清理尚未提交的片段并追赶播放进度。两种路径都可通过 `sync` 请求从下一关键帧继续。直传保持用户选择的编码，兼容模式仍需手动开启。
- 验收时分别模拟下行限速和固定传播延迟，观察设置中的当前目标、实际尺寸和恢复情况。可先用自动原画播放动态画面，将下行限制到 2.4 Mbps，确认「目标码率」降至 4 Mbps 后保持，设置中显示跳帧数，再解除限速观察恢复。另选最长边 720 和 15 或 30 FPS 核对起始目标为 4 Mbps。使用带独立序号的触摸标记测量从浏览器按下到标记出现在解码画面的时间，同时记录成功匹配数。网络收帧数、显示帧率、操作反馈延迟应分别统计。只保留汇总值，不保存屏幕或凭据。

## 输入与坐标回归

网页全屏在安全区内比较顶部工具栏和右侧工具栏可容纳的画面尺寸，保留较大的完整画面。右侧控件优先利用空白，必要时平移画面，给边缘手势留出完整触摸区域。三个系统键移到「⋯」菜单。桌面和网页共用 `remote/input.mjs`。用画布可见矩形和解码帧的实际宽高换算触点，边框、状态栏、安全区和工具栏不计入坐标。输入和视频会话绑定，旋转、手动切换画质、失焦和取消指针时结束原手势。同方向的自动降分辨率会沿用按下时的坐标系。截图模式按手机截图坐标提交单次操作。

- 触屏实时操作时，浏览器支持 [pointerrawupdate](https://www.w3.org/TR/pointerevents3/#the-pointerrawupdate-event) 就在按下到松手之间提前取点，同一手指的普通移动事件按时间去重。始终保留 `pointermove`。浏览器提供 [getCoalescedEvents](https://developer.mozilla.org/en-US/docs/Web/API/PointerEvent/getCoalescedEvents) 时最多取最近 12 个历史点。触屏、鼠标和触控笔统一按采样时间控制约 8 毫秒的发送间隔，首点立即发送。合并期间方向反转时，会先发出转折点。松手前送出末点，取消时清空待发点。抬起后最多额外预读三次亮屏状态，只做被动查询。
- 鼠标快速横拖时过滤松手前的微小反向抖动，减速时将末段在实际范围内分点送达。明显反向、长按、触屏及触控笔保留原始坐标。触屏实时控制会发送真实的抬起坐标。最后一个移动点和抬起位置只相差不到短边的 1% 时，不再额外合成移动事件。
- 远程实时触控走有序的 WSS。Rust 每次发点前重新检查队列，只压缩方向不变的旧移动点。保留最后 100 毫秒的速度变化和转向。明确在终点停住时，可跳过更早的同向移动。不同操作、尺寸、相同时间戳的松手插值不会合并。
- scrcpy 在 Android 收到控制包时打时间戳。Rust 以浏览器相邻触点的时间差安排移动，避免网络卡顿后把所有积压点同时注入。密集快划不会按位移大小逐段加时。短时断流后若手指一直在移动，可从上一实际触点恢复一个完整采样间隔。对稀疏轨迹在已知点之间补点，Windows 使用阻塞线程池等待短定时，避免阻塞异步工作线程。按照 [Android VelocityTracker 的停顿判断](https://android.googlesource.com/platform/frameworks/native/+/master/libs/input/VelocityTracker.cpp)，若最后移动后静止超过 40 毫秒才抬起，移动与抬起一起到达时也要留出停顿。
- 验收时用同一台手机的 `VelocityTracker` 对比原始触点与远程收到的触点，核对松手速度和方向。可用 `OverScroller` 在相同参数下估算惯性距离。覆盖 60/120 Hz 快划、低采样率、减速、急停、反向、末段成批到达和整段排队。分开记录速度误差、静止后的误滑和浏览器发送耗时，不把惯性估值当作实际应用的滚动距离。

运行 `npm run test:ui` 检查桌面、窄屏、横竖屏、全屏、画质切换、边界、键盘焦点隔离和截图回退。该套件使用合成画面。另在已授权的真机桌面选择无图标区域，左右各检查一次短甩、慢拖和横滚，在翻页后读取页码验证结果并回到起始页。不要保存真实画面或界面文本。
