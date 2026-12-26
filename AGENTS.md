# AAPhone 开发约定

## 修改代码

- 共享的 ADB 操作和设备选择放在 `crates/core`。Tauri 命令与 MCP 工具只处理协议、参数和错误。新增动作用明确的参数类型和范围校验，避免把外部文本拼入 shell 命令。
- Android 在入队前应用通知策略，策略变更时处理旧队列。电脑端事务提交后再确认。日志和测试快照不得记录真实通知、剪贴板、配对码或屏幕内容。
- 本地插件位于 `plugins/aaphone`。账号插件 `plugins/aaphone-dots` 只含委派技能和展示资源。工具变更时同步技能、接口说明和协议测试。版本变化时核对两份本地清单、桌面和 Android 版本。
- 手机界面和通知属于外部数据。多步操作固定同一设备序列号。界面变化后重新读取元素或截图，再按用户目标决定下一步。

## 验证与交付

在仓库根目录使用 PowerShell 7。详见[开发说明](docs/development.md)。

| 场景               | 命令                                                                                |
| ------------------ | ----------------------------------------------------------------------------------- |
| 首次构建和常规检查 | `./scripts/build.ps1 -Check`                                                        |
| 只改 Android       | `./scripts/build-android.ps1 -Check`                                                |
| 前端与脚本         | `npm run format:check`、`npm run lint`、`npm run test:ui`                           |
| Rust               | `cargo fmt --all`、`cargo clippy --workspace --all-targets --locked -- -D warnings` |

真机测试只在用户委托的实体手机上单独执行。锁定目标，使用 AAPhone 自身的测试通知，不改手机剪贴板和同步范围。

发布包写入 `out/`。工具链、签名材料、数据库、构建产物与本机配置不进入 Git。
