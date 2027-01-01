# 构建与验证

[English](development.md) · **简体中文**

[返回首页](../README.zh-CN.md) · [系统架构](architecture.zh-CN.md) · [GitHub Actions](#github-actions) · [实体手机验收](#实体手机验收) · [MCP 接口](mcp.zh-CN.md)

所有命令从仓库根目录执行。常规构建和自动测试无需连接手机。真机测试有独立入口，先确认目标设备与授权范围。

CI 使用 Node.js 24。插件脚本通过 [`import.meta.main`](https://nodejs.org/api/esm.html#importmetamain) 判断是否由命令行直接启动。使用 24.x 时，版本应为 24.2 或更高。

## Windows 首次构建

使用 PowerShell 7，准备以下工具。

| 用途       | 依赖                                                                                        |
| ---------- | ------------------------------------------------------------------------------------------- |
| 前端       | Node.js 24.2 或更高版本、npm、Edge                                                          |
| 桌面与 MCP | Rust MSVC 工具链、rustfmt、Clippy、Visual Studio C++ 构建工具、Windows SDK、CMake、WebView2 |
| Android    | JDK 17 或 21，Android SDK Platform 36、Build Tools 36.0.0、Platform Tools                   |

配置 `JAVA_HOME` 和 `ANDROID_HOME`。脚本优先使用 `.tools/` 中已安装的本地工具链。首次构建需要联网下载依赖。若找不到 `rc.exe`，确认已安装 Windows SDK，在 Visual Studio 的开发者终端中启动 `pwsh` 再试。

```powershell
./scripts/build.ps1 -CleanInstall -Check -Installer -Signing Development
./scripts/check-artifacts.ps1 -Development
```

`-CleanInstall` 从锁文件重装依赖，`-Check` 运行检查，`-Installer` 额外打包 NSIS 安装程序。输出在 `out/`，同名产物会更新。运行 `out/AAPhone.exe` 可直接启动桌面端。

### 开发模式

```powershell
. ./scripts/env.ps1
npm ci
./scripts/build-android.ps1 -Signing Development
npm run tauri -- dev
```

Tauri 编译时嵌入 `src-tauri/resources/aaphone.apk`，所以要先生成手机端。`env.ps1` 的环境变量只作用于当前终端。只调试前端布局可用 `npm run dev`，普通浏览器没有本地 Tauri 命令。

## Linux 与 macOS

准备 Node.js 24.2 或更高版本、Rust、rustfmt、Clippy 以及[对应系统的 Tauri 依赖](https://v2.tauri.app/start/prerequisites/)。Ubuntu 软件包清单见 [CI 配置](https://github.com/TimothyZhang023/AAPhone/blob/main/.github/workflows/ci.yml)。macOS 需安装 Xcode 命令行工具。

把同版本、已核验的手机端 APK 放在 `src-tauri/resources/aaphone.apk`，在目标系统运行下列命令。

```bash
bash scripts/build-unix.sh --check
```

Linux 使用 WebKitGTK 4.1，托盘依赖 AppIndicator，凭据存储依赖 Secret Service。macOS 使用系统钥匙串。凭据服务不可用时先检查系统登录会话，USB 投屏仍可独立使用。

## GitHub Actions

向 `main` 推送、创建或更新 PR，或在 [Actions → CI](https://github.com/TimothyZhang023/AAPhone/actions/workflows/ci.yml) 手动运行。上游主分支先在不具备签名权限的环境中用 Gradle 构建并测试未签名 APK。新运行器按产物 ID 下载、核对 SHA-256，再在 `android-release` 中签名。签名任务不运行 Gradle，也不恢复项目缓存。Windows 验证证书后打包，四个 Linux 和 macOS 构建核对同一份 APK 的摘要。升级时选择 `main` 上成功运行的 `release` 产物。`internal-unsigned` 仅供签名流程传递文件，保留一天。

| 平台                | 运行器             | 输出目录           | 安装包   |
| ------------------- | ------------------ | ------------------ | -------- |
| Windows x64         | `windows-2025`     | `out/`             | NSIS EXE |
| Linux x64           | `ubuntu-24.04`     | `out/linux-x64/`   | DEB      |
| Linux ARM64         | `ubuntu-24.04-arm` | `out/linux-arm64/` | DEB      |
| macOS Intel         | `macos-15-intel`   | `out/macos-x64/`   | DMG      |
| macOS Apple Silicon | `macos-15`         | `out/macos-arm64/` | DMG      |

在运行页的 **Artifacts** 下载产物，工作流设置保留 14 天，不自动发布 Release。每个平台含安装包、便携包和 `SHA256SUMS`。Windows 还输出独立 APK、两份插件 ZIP 和第三方声明。

### Apple API 访问检查

在 `main` 上手动运行 [Apple API access](https://github.com/TimothyZhang023/AAPhone/actions/workflows/apple-access.yml)。将 `apple-release` 环境限制为仅允许该分支使用。在环境 Secrets 中设置 `APPLE_DEVELOPMENT_TEAM`、`APPLE_API_ISSUER`、`APPLE_API_KEY`（密钥 ID）和 `APPLE_API_PRIVATE_KEY`（团队密钥 `.p8` 文件的完整多行内容）。将私钥文件保存在仓库外。

任务检查团队 ID 格式，并向 App Store Connect 发起一次只读请求验证身份。签名证书、描述文件和 TestFlight 构建保持不变，现有桌面构建也不依赖这些凭据。

### 签名与升级

**升级时下载带 `release` 的包。** 从 0.4.1 起，官方 `main` 构建的 Android 包沿用原发布电脑的签名证书。用该证书安装的版本可直接覆盖升级。标有 `development` 的包和 0.4.0 及更早的 CI 包可能使用不同证书。遇到签名不匹配时先保留原应用，卸载会清除手机端设置和待发送队列。详见 [Android 应用签名](https://developer.android.com/studio/publish/app-signing)。

**构建发布包**时，请在已配置签名的 Windows 电脑上使用可信源码。

```powershell
./scripts/build.ps1 -Check -Installer -Signing Release
./scripts/check-artifacts.ps1
```

- `-Installer` 默认要求发布签名。日常构建不带安装包时，`Auto` 优先使用本机发布库，没有配置的新电脑用开发签名。测试可显式传入 `-Signing Development`。复用已验签的 `src-tauri/resources/aaphone.apk` 时用 `-Signing PreSigned`。
- Gradle 生成未签名发布包，再由单独的步骤使用 Android SDK 的 `apksigner` 签名。校验包名、版本、调试标记、APK v2 签名和唯一签名人的证书指纹。指纹固定在 `android/release-cert.sha256`。缺少发布密钥或校验不通过时停止打包。
- Windows 安装程序未附商业代码签名。macOS 使用本地签名，未经 Apple 公证。

**备份与恢复**在 Windows 源码目录执行。请按实际位置替换示例路径。发布库位于 `%LOCALAPPDATA%\AAPhoneSigning\Android`，库密码和私钥密码独立随机生成，由 [Windows DPAPI](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.security/convertfrom-securestring) 保护。签名资料不进 Git，签名账号只构建可信源码。

1. 将 `AAPhone-recovery.p12` 和校验文件 `SHA256SUMS` 核验后存入离线介质。**换电脑或重装系统前，务必在原 Windows 账号下导出恢复密码。** 导出的文件为明文，请另存到安全位置，与备份分开保管。
2. 在新电脑上核对备份哈希，执行导入命令，按提示输入恢复密码。工具会核对固定证书，生成新的本机密码，不覆盖已有配置。构建一个签名包即可验证恢复结果。

```powershell
# 原电脑。使用另一处受保护位置，文件名不能已经存在。
./scripts/android-keystore.ps1 -ExportRecoveryPassword 'F:\Vault\AAPhone-recovery.txt'

# 新电脑。将哈希与 SHA256SUMS 中的记录比较。
Get-FileHash -Algorithm SHA256 'E:\Backup\AAPhone-recovery.p12'
./scripts/android-keystore.ps1 -Import 'E:\Backup\AAPhone-recovery.p12'
./scripts/build-android.ps1 -Signing Release -Check
```

**配置 CI** 时，在 GitHub 创建 `android-release` 环境，部署规则只允许 `main` 分支。在已配置签名的电脑上登录 [GitHub CLI](https://cli.github.com/)，运行 `./scripts/android-keystore.ps1 -PublishGitHub TimothyZhang023/AAPhone`。脚本会用独立密码创建 CI 密钥库，通过标准输入设置 `AAPHONE_ANDROID_KEYSTORE_BASE64`、`AAPHONE_ANDROID_STORE_PASSWORD` 和 `AAPHONE_ANDROID_KEY_PASSWORD`。仅在需要一起更换三项时使用 `-Replace`。恢复密码不上传。工作流只向签名步骤传入密钥，PR 和非 `main` 分支的手动构建使用开发签名。

## 日常检查

常规检查用 `./scripts/build.ps1 -Check`。定位失败时可分开运行下列命令。新检出先装好 npm 依赖。

```powershell
. ./scripts/env.ps1
./scripts/build-android.ps1 -Check
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo build --locked -p aaphone-mcp
npm run format:check
npm run lint
npm test
npm run test:ui
```

MCP 测试使用临时数据库和无效 ADB 路径。Playwright 在设备接口处模拟手机，使用合成画面，Windows 默认使用 Edge。可通过 `AAPHONE_BROWSER` 选择已安装的浏览器通道。若 Windows 保留了 1421 端口，可在检查前将 `AAPHONE_TEST_PORT` 设为空闲端口，例如 `34121`。

调试时可用 `AAPHONE_DATA_DIR` 指向独立的数据库目录。桌面与 MCP 需指向同一目录才能共享设备选择和通知记录。插件安装位置仍用系统默认目录。运行 Node 测试时可用 `AAPHONE_MCP_BIN` 指向指定的 MCP 可执行文件。

发布脚本将 `AAPHONE_BUNDLED_MCP` 指向刚构建的本机服务。桌面应用内嵌该程序和 `scripts/plugin-files.json` 中的 `local` 文件。Windows 构建完成后，可在新的 PowerShell 会话中用 Codex CLI 测试安装。测试使用临时 Codex 配置和插件市场。

```powershell
. ./scripts/env.ps1
$env:AAPHONE_BUNDLED_MCP = (Resolve-Path target/release/aaphone-mcp.exe).Path
cargo test --locked -p aaphone plugin::tests::install_with_isolated_codex -- --ignored
```

运行 `node scripts/check-codex.mjs --discovery-only` 检查已安装的工具，不操作手机。追加 `--dots` 可同时检查账号插件。要验证 Dot 能否执行任务，请按[授权说明](mcp.zh-CN.md#让-dot-使用这台电脑)试用。

### 回归检查

| 改动       | 核对内容                                                                                                                                                            |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 登录和分享 | 未登录与跨源请求被拒绝，退出、撤销、切换手机后旧会话失效。端口被占用时旧分享仍可用。                                                                                |
| 网页资源   | 更新 `src-tauri/src/lan/assets.rs`，执行 `cargo test --locked -p aaphone browser_modules_and_styles`，核对嵌入清单与 MIME 类型。                                    |
| 投屏和输入 | 竖屏、横屏、全屏、软键盘和边缘手势均按实际帧尺寸定位。换设备不重放旧输入，关闭流后释放迟到帧。                                                                      |
| 性能       | 分别记录收到、解码、绘制和跳过的帧数。对动态画面限速后检查 4 Mbps 自动下限和恢复过程。网络往返时间与触摸响应分开记录。                                              |
| 通知       | 过滤先于入队、提交先于确认。断线重发不重复入库，分页和订阅无遗漏。                                                                                                  |
| 界面语言   | 检查英文默认值、中文持久化、缺失翻译、参数占位和窄屏排版。只切换语言时，视频、密码填充、通知内容和 ADB 连接应保持不变。                                             |
| 文档与打包 | 每篇英文说明配套 `.zh-CN.md` 中文版。在 `scripts/plugin-files.json` 的 `portableDocs` 更新清单。执行 `npm test`，发行构建后再执行 `./scripts/check-artifacts.ps1`。 |

### 版本与依赖

准备好 Cargo 缓存和 npm 依赖后，运行 `node scripts/notices.mjs --check`。可设置 `CARGO_BUILD_TARGET` 检查其他目标平台。逐项核对新增许可和包中缺少的上游声明，将对应版本的补充文本登记到 `third-party/manifest.json`。生成脚本读取嵌套的许可目录，并附上 MPL 组件的源码链接。参阅[分发前检查](compliance.zh-CN.md#分发前检查)。

发布构建会重映射源码路径，并在打包前检查可执行文件中是否含本机路径。CI 仓库权限保持只读，第三方 Action 固定到提交哈希。两个发布环境仅允许 `main`，工作流和签名改动在合入前单独复核。

桌面、前端、Rust 工作区、Android 与两份本地插件清单同步版本，递增 Android `versionCode`。账号插件独立版本化。保留依赖锁文件、Gradle Wrapper 和校验值。

`crates/core/assets/scrcpy-server` 是固定版本的上游文件。升级时同步启动参数、帧头、控制协议、第三方声明及 `tests/project.test.mjs` 的哈希，再对指定实体手机验收。不要把工具链、签名、数据库、日志和本机配置加入 Git。

## 实体手机验收

只测试用户指定的已授权实体手机。先在桌面选定目标，确认在线设备与序列号一致。不要使用真实通知做样本、替换剪贴板、改变同步范围或保存屏幕内容。

```powershell
. ./scripts/env.ps1
$env:AAPHONE_PHONE_SERIAL = Read-Host '输入获准测试的设备序列号'
if (!$env:AAPHONE_PHONE_SERIAL) { throw '未指定设备' }
```

下列命令按需单独执行。资源测试只读 CPU 和内存。通知测试会打开 AAPhone 手机端，请先安装同版本 APK、解锁并开启通知访问和发送通知权限。验收脚本可识别英文和简体中文，无需切换手机语言。

```powershell
# 只读资源计数器
cargo test --locked -p aaphone-core selected_phone_resources -- --ignored

# 构建便携包后运行，发送两条本应用测试通知，检查接收、去重、等待和订阅
node scripts/check-phone.mjs --serial $env:AAPHONE_PHONE_SERIAL

# 可选。只在原本允许全部来源且已启用常驻服务时，用临时输入框和后台测试通知验收
node scripts/check-phone.mjs --serial $env:AAPHONE_PHONE_SERIAL --input --background
```

投屏协议测试会启动采集。选择切换测试要求仅连接指定的这一台手机。H.265 项只用于支持该编码的机型。

```powershell
cargo test --locked -p aaphone-core --test device scrcpy_stream -- --ignored
cargo test --locked -p aaphone-core --test device scrcpy_hevc -- --ignored
cargo test --locked -p aaphone selection_preserves_same_phone_stream -- --ignored
cargo test --locked -p aaphone-core cancelled_encoder_start_removes_its_own_upload -- --ignored
```

### 浏览器真机验收

保持上面的设备选择，准备好 Edge、WebKit 和空闲端口 `18843`。此测试会临时开启独立分享，实际点击和滑动手机，并发送 AAPhone 测试通知。测试期间避免同时操作手机。

```powershell
cargo build --locked -p aaphone-mcp
npx playwright install webkit
$env:AAPHONE_LAN_IP = Read-Host '输入电脑在测试局域网中的 IPv4 地址'
cargo test --locked -p aaphone browser_phone_round_trip -- --ignored
```

| 可选环境变量                  | 验证范围                                             |
| ----------------------------- | ---------------------------------------------------- |
| `AAPHONE_WEB_ENGINE=chromium` | 只跑桌面浏览器                                       |
| `AAPHONE_WEB_SHARE=1`         | 桌面和网页同时订阅                                   |
| `AAPHONE_WEB_PLAYER=1`        | 禁用桌面浏览器 WebCodecs，验证分片 MP4 播放          |
| `AAPHONE_WEB_HEVC=1`          | H.265、码率和分辨率切换                              |
| `AAPHONE_WEB_INPUT=1`         | 仅在原本允许全部来源时，输入测试文字后取消并复核设置 |

测试凭据经管道传递，像素仅在内存中检查。WebKit 测试覆盖布局和触摸，iPhone 的证书提示和原生全屏仍需在实际设备上验证。
