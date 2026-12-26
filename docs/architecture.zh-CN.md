# 系统架构

[English](architecture.md) · **简体中文**

[返回首页](../README.zh-CN.md) · [操作指南](guide.zh-CN.md) · [开发与测试](development.zh-CN.md) · [MCP 接口](mcp.zh-CN.md)

AAPhone 把设备操作放在 Rust 核心层。桌面应用和 MCP 进程各自调用同一份核心库，通过本机 ADB 服务访问手机。网页只连接桌面端开启的局域网服务。

```mermaid
flowchart TB
  Desktop["桌面窗口"] <-->|Tauri IPC| Host["桌面进程"]
  Browser["电脑或手机浏览器"] <-->|HTTPS / WSS| LAN["局域网服务"]
  LAN <--> Host
  Codex["本机 Codex"] <-->|stdio| MCP["MCP 进程"]
  Host --> Core["aaphone-core"]
  MCP --> Core
  Core <-->|ADB| Phone["已授权的 Android 手机"]
  Core <-->|配置和通知| DB[("本机 SQLite")]
```

图中的 `aaphone-core` 表示共享代码。桌面和 MCP 可独立运行。Dot 通过已连接的电脑委派任务，手机端应用只负责通知相关功能。

## 从哪里改

| 模块       | 入口                                                                                    | 负责什么                                                |
| ---------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| 桌面交互   | `src/device.ts`、`src/connection.ts`、`src/connection-dialog.ts`                        | 主界面、设备状态与重连、设备选择和无线配对              |
| 桌面设置   | `src/preferences.ts`、`src/settings.ts`、`src/screen.ts`                                | 偏好迁移与保存、设置页、实体屏快捷入口                  |
| 原生桌面   | `src-tauri/src/main.rs`、`commands/`、`tray.rs`、`drop_files.rs`                        | 单实例、Tauri 命令、托盘和 Windows 拖放                 |
| 设备与存储 | `crates/core/src/`                                                                      | ADB、设备校验、scrcpy 协议、资源采样、通知接收和 SQLite |
| 投屏会话   | `src-tauri/src/capture.rs`、`src/preview.ts`、`src/decoder.ts`                          | 复用采集、桌面订阅和视频解码                            |
| 局域网服务 | `src-tauri/src/lan/`                                                                    | 资源清单、认证、会话撤销、媒体传输和拥塞控制            |
| 浏览器     | `remote/remote.mjs`、`login.mjs`、`client.mjs`、`device.mjs`、`panel.mjs`、`stream.mjs` | 页面调度、登录、请求队列、设备概览、实体屏和视频连接    |
| 共享前端   | `remote/display.mjs`、`input.mjs`、`mse.mjs`、`audio.mjs`、`workspace.css`              | 显示选项、坐标映射、媒体播放和布局                      |
| 通知       | `android/app/src/main/java/dev/aaphone/bridge/`                                         | 授权引导、监听、过滤、待发队列和后台恢复                |
| MCP 和插件 | `crates/mcp/src/`、`plugins/aaphone/`、`plugins/aaphone-dots/`                          | 工具协议、本机执行、账号侧委派                          |

## 界面语言

- 桌面和网页共用 `remote/i18n.mjs`。英文原文是默认值和缺失翻译时的回退值。`remote/messages.mjs` 存放共享和网页简体中文，`src/messages.ts` 只打包进桌面。HTML 的 `data-i18n` 标记静态文本，动态文案查表后再插入参数。切换时保留原表单、视频元素和连接。
- 桌面把 `language` 写入 SQLite 偏好，原生托盘就地更新。网页使用当前站点的 `aaphone.language`，本地存储不可用时仅在当前页面生效。Android 用 `AppLanguage` 和 `values`、`values-zh` 资源独立保存选择。
- 核心和 MCP 返回英文诊断。桌面 `src/diagnostics.ts` 只翻译已登记的提示，保留外部程序返回的详情。文件名与传输错误分开传递。设备名、应用名、通知原文和剪贴板都不参与文案查找。

## 设备与实体屏

1. 核心层区分**已选设备**和**在线设备**。单台在线时可自动选择。桌面和网页在执行操作前通过 `Host::require_selected` 复核目标，MCP 可以显式指定已授权的序列号。
2. 桌面启动时先读 `screenOnConnect`。仅当该字段缺失时才导入旧 WebView 偏好。保存成功、屏幕选项确实改变且原手机仍在线，才请求重连一次。重连期间丢弃旧轮询结果。
3. 桌面按序列号与 ADB 传输 ID 识别新连接。旧版 ADB 缺少 ID 时，在成功重连后补应用一次。网页按浏览器独立保存，认证通过且手机在线后才应用。重试视频不会重复唤醒手机。
4. 仅关实体屏使用独立的 scrcpy 控制通道。桌面用 `blank_display`，网页用 `/api/display-off`，每 5 秒保活，15 秒无心跳则释放。最后一个持有者离开后尝试恢复显示。控制包没有执行回执。

资源监控从 `/proc/stat` 的增量计算 CPU 忙碌比例，内存用 `MemTotal − MemAvailable`。两端按序列号和传输 ID 共享采样，面板隐藏后不发起新采样。网页的 `/api/status` 可合并 `resources=true` 和 `overview=true`，只返回所需设备信息，不返回序列号和前台包名。

## 视频、输入和音频

**采集**。Rust 启动仓库固定的 scrcpy 服务，校验包头与长度。相容的设备、编码、尺寸、帧率和码率可以复用同一采集源。每个订阅者有独立的消费进度。桌面窗口隐藏后释放本地预览，网页和通知继续工作。

**播放**。桌面通过 `mirror_frame` 按需取帧，每路只保留一个在途读取。网页通过 `/api/stream` 收到压缩帧。H.264 和 H.265 优先走 WebCodecs，解码失败时可在原连接上改用浏览器内的分片 MP4 播放。桌面先请求硬件解码，失败后交给系统选取。只有手动选择网页 JPEG 模式才由电脑转码。

**输入**。按画面可见矩形和实际解码尺寸换算触点，工具栏和安全区不参与。发送队列保留转向、松手位置和末段速度。旋转、失焦、取消或手动切换画质时结束原手势。同方向自动降分辨率时，已按下的手势沿用原坐标系。旧会话的输入不会重放。

**声音**。独立采集 Android 系统播放输出，不使用麦克风。桌面和网页共用一个独占锁。客户端播放就绪后才接管，优先 Opus，其次 AAC，可回退 PCM。声音走独立通道，切换视频质量无需重开音频。暂停、断开或进入后台时释放。

### 弱网与延迟

`src-tauri/src/lan/flow.rs` 按每个浏览器的在途帧数、字节和确认时间控制发送窗口。`stream.rs` 处理发送、关键帧恢复和参数切换。正常直传的自动目标上限如下。

| 帧率上限     | 原画    | 1920 px | 1600 px   | 1080 px | 720 px   |
| ------------ | ------- | ------- | --------- | ------- | -------- |
| 60 FPS       | 24 Mbps | 18 Mbps | 13.5 Mbps | 9 Mbps  | 4.5 Mbps |
| 30 或 15 FPS | 16 Mbps | 12 Mbps | 9 Mbps    | 6 Mbps  | 4 Mbps   |

- 画面持续更新且排队严重时降低目标码率。到 4 Mbps 后继续跳过积压整帧，需要时请求关键帧。已经交给 TCP 的字节仍按序送达。
- 只有网页自动直传且用户开启 `adaptive` 时，才允许临时缩小尺寸。低码率 H.265 在原画或最长边至少 1600 时暂限 30 FPS，保留更低的用户上限。
- 链路恢复后依据累计交付量和连续反馈逐步升档。静止期间不盲目升降档，手势进行中推迟升档。新编码器启动失败时保留原流。
- WSS 用独立 Ping/Pong 测往返时间。帧确认只表示浏览器收到了数据。端到端响应需要另测从输入到对应画面出现的时间。

## 通知如何可靠入库

1. Android 的 `PhoneListener` 接收系统通知。先检查同步开关、来源和脱敏策略，再把允许的事件与 UUID 写进 `Outbox`。改变同步范围时处理旧队列。
2. 桌面和 MCP 通过 `receiver.lock` 选出一个接收进程。它在 ADB 上打开 `localabstract:aaphone_notifications_v1`。手机只接受 ADB shell 或调试系统 root UID 的本地连接。
3. 双方用 UTF-8 换行分帧。手机发送 `hello`，电脑回复 `READY 1`，空闲时用 `ping` 和 `PONG` 保活。电脑在 SQLite 事务提交后发送 `ACK <UUID>`。
4. 断线前未收到确认，手机用原 UUID 重发。数据库唯一索引防止重复入库和重复订阅通知。列表与游标来自同一数据库快照，清除历史不重置递增序号。

## 权限与数据边界

| 入口     | 边界                                                                                                                                                          |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 桌面     | 主窗口的 Tauri 核心权限限定为事件监听、取消监听和设置主题。设备操作由原生命令校验。Windows 文件批次由原生拖入事件生成，前端只提交一次性批次 ID 和目标序列号。 |
| 局域网   | `assets.rs` 显式列出编译时嵌入的文件。仅接受选定 IPv4 私有网段和本机回环访问，检查来源与登录状态。网页无法调用 Tauri IPC、MCP、通知库或 ADB 管理命令。        |
| 登录     | 自定义密码只存 Argon2id 哈希。Windows 用 DPAPI，macOS 用钥匙串，Linux 用 Secret Service 保护本机凭据。会话撤销时关闭对应连接。                                |
| 运行记录 | `logs.rs` 只写预定义事件。采样、图像和声音不随运行日志落盘。通知数据库和用户主动保存的截图有独立的存储路径。                                                  |

维护这些边界时，按[回归检查](development.zh-CN.md#回归检查)选取相应测试。
