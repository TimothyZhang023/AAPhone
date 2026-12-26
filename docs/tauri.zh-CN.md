# Tauri 桌面功能规划

[English](tauri.md) · **简体中文**

[返回首页](../README.zh-CN.md) · [系统架构](architecture.zh-CN.md) · [构建与验证](development.zh-CN.md)

AAPhone 已支持单实例、中英文界面与托盘、启动时适配工作区高度、隐藏后暂停本机预览、主题联动和 Windows 文件拖入。以下是候选功能，尚未启用。

## 优先考虑

| 功能                                                                                        | 使用场景                    | 实现与验收                                                                                                |
| ------------------------------------------------------------------------------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------- |
| [窗口置顶](https://v2.tauri.app/reference/javascript/api/namespacewindow/#setalwaysontop)   | 边工作边看手机              | 图钉按钮默认关闭，调用成功后更新状态。开关不重启视频，隐藏和恢复后状态一致。                              |
| [任务栏进度](https://v2.tauri.app/reference/javascript/api/namespacewindow/#setprogressbar) | 最小化时查看文件或 APK 进度 | 复用 `src/drop.ts` 的文件序号。单文件显示忙碌状态，多文件按已完成项计数。结束或换机后清除，不显示文件名。 |
| [全局快捷键](https://v2.tauri.app/plugin/global-shortcut/)                                  | 从其他应用显示或隐藏投屏    | 复用托盘逻辑，提示按键冲突，关闭后注销。无托盘时保留恢复入口，尊重手动暂停状态。                          |
| [登录时启动](https://v2.tauri.app/plugin/autostart/)                                        | 登录电脑后启动到托盘        | 默认关闭，读取系统实际注册状态。验证关闭选项、便携版改路径和托盘不可用的情况。                            |

前两项可使用现有窗口 API。若从 TypeScript 调用，只给本机 `main` 窗口增加对应权限，同步更新 `tests/project.test.mjs`。快捷键和自启动可由 Rust 管理，网页无需新增权限。

## 接入前要解决的问题

- [窗口位置记忆](https://v2.tauri.app/plugin/window-state/)应保留启动时填满工作区高度的规则，只恢复有效的显示器、横向位置和宽度。测试拔掉副屏、缩放变化和最小化启动。
- [系统通知](https://v2.tauri.app/plugin/notification/)优先考虑文件传输完成和设备断开。避免让手机通知正文、验证码或文件名出现在锁屏。Windows 需用安装版验证。
- [签名更新](https://v2.tauri.app/plugin/updater/)需要版本清单、各平台安装包和独立的更新签名。当前 CI 只上传构建产物。启用前应验证签名错误、断网和取消安装时旧版仍可使用。

仓库声明最低 Rust 1.92，CI 使用 1.100.1。新增插件时核对最低 Rust 版本，避免本地和 CI 的编译要求不一致。
