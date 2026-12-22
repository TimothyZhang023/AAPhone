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

需要真实 Android 运行时的测试必须显式指定一台可丢弃的模拟器。断开其他设备，关闭正在用该模拟器接收通知的 AAPhone 窗口和 MCP 进程。在模拟器中安装本次开发包，打开手机端并在系统设置里授予通知访问。保持设备解锁、竖屏、默认同步范围，确保能用 `cmd notification post` 和 H.264 编码。测试会使用模拟器剪贴板、打开设置框并发布合成测试通知。

```powershell
. ./scripts/env.ps1
adb devices -l
./scripts/build.ps1 -Check -TestSerial emulator-5554
```

`AAPHONE_DATA_DIR` 可指定独立数据库目录。`AAPHONE_MCP_BIN` 允许 Node 测试指定调试或发布版 MCP 程序。运行 `node scripts/check-codex.mjs --dots` 可检查已安装插件，独立于模拟器测试。

## 通道与一致性

Android 的 `PhoneListener` 只接受来自 ADB shell 或调试系统 root UID 的本地套接字连接。电脑通过[本机 ADB 服务](https://android.googlesource.com/platform/packages/modules/adb/+/refs/heads/main/docs/dev/services.md)选择已授权的设备，再打开 `localabstract:aaphone_notifications_v1` 数据流。进程退出时连接随之关闭，无需临时转发端口。两边通过 UTF-8 换行分帧。手机首先发送 `{"kind":"hello","v":1}`，电脑答 `READY 1`。空闲时以 `ping` 和 `PONG` 保活。每条 `posted` 携带事件 UUID。写入 SQLite 事务提交后才答 `ACK <UUID>`。连接在确认前中断时手机保留原 UUID 重试。电脑以 UUID 唯一索引去重，避免重放引发第二次订阅更新。

桌面和 MCP 进程使用同一个目录里的 `receiver.lock` 选出唯一接收方。其他进程读同一 SQLite WAL，在接收进程退出后重新竞争文件锁。查询在一次数据库快照里取游标和列表，分页时不会跳过并发到达的消息。清除历史不会重置递增序号。

投屏与通知各有独立的 ADB 通道。Rust 启动固定版本的 scrcpy 服务，转发 H.264 数据和触摸事件。Tauri 只向本地窗口发送二进制数据，WebCodecs 在前端解码。`crates/core/assets/scrcpy-server` 是上游发布的未修改依赖。更换版本时同步 Rust 启动参数、会话帧头、控制协议、第三方声明和 `tests/project.test.mjs` 的哈希，再跑模拟器测试。
