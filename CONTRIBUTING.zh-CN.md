# 参与 AAPhone 开发

[English](CONTRIBUTING.md) · **简体中文**

[首页](README.zh-CN.md) · [系统架构](docs/architecture.zh-CN.md) · [构建指南](docs/development.zh-CN.md) · [安全政策](SECURITY.zh-CN.md)

欢迎修正文档、改进翻译、反馈设备兼容性和提交代码。安全问题请按[私密报告流程](SECURITY.zh-CN.md)处理。

## 反馈问题

先搜索[现有 Issue](https://github.com/TimothyZhang023/AAPhone/issues)。请提供 AAPhone 版本、电脑系统、Android 版本、连接方式、复现步骤、预期结果和实际表现。用测试通知和虚构设备举例，分享输出前移除手机内容和账号信息。

## 开始修改

1. 从 `main` 新建分支。若想隐藏个人邮箱，请使用 [GitHub 隐私邮箱](https://docs.github.com/en/account-and-profile/how-tos/email-preferences/setting-your-commit-email-address)。
2. 按[构建指南](docs/development.zh-CN.md)配置环境。本地测试使用开发签名。提交 PR 无需正式签名密钥、实体手机或 Apple 账号。
3. 共享 ADB 行为放在 `crates/core`，协议处理留在各自适配层。修改工具时，同步更新 [MCP 参考](docs/mcp.zh-CN.md)、两份插件技能和协议测试。中英文同步维护。
4. 补充回归测试。按改动范围完成下表中的检查，注明未能运行的项目。签名文件、数据库、构建工具和产物不要提交到 Git。

| 修改范围                            | 本地检查                                                                                                               |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Windows 完整构建，使用 PowerShell 7 | `./scripts/build.ps1 -Check -Signing Development`                                                                      |
| Android 手机端                      | `./scripts/build-android.ps1 -Check -Signing Development`                                                              |
| 界面、脚本或文档                    | `npm run format:check`、`npm run lint`、`npm test`、`npm run test:ui`                                                  |
| Rust                                | `cargo fmt --all`、`cargo clippy --workspace --all-targets --locked -- -D warnings`、`cargo test --workspace --locked` |

## 提交 PR

说明用户能看到的变化和验证方式，截图使用模拟数据。关联相关 Issue，并说明权限、联网、存储或升级行为的变化。只提交自己有权分享的内容。详见[许可证](LICENSE)和[第三方声明](docs/compliance.zh-CN.md)。
