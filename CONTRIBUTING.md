# Contributing to AAPhone

**English** · [简体中文](CONTRIBUTING.zh-CN.md)

[Home](README.md) · [Architecture](docs/architecture.md) · [Build guide](docs/development.md) · [Security policy](SECURITY.md)

Documentation corrections, translations, device compatibility reports and code changes are welcome. Please use the [private reporting process](SECURITY.md) for security concerns.

## Reproduce a problem

Search [existing issues](https://github.com/TimothyZhang023/AAPhone/issues) first. Tell us the AAPhone version, host OS, Android version, connection type and steps that reproduce the behavior. Include the expected and actual results. Use a test notification and a fictional device. Remove phone content and account details before sharing any output.

## Make a change

1. Start a branch from `main`. Use a [GitHub privacy address](https://docs.github.com/en/account-and-profile/how-tos/email-preferences/setting-your-commit-email-address) if you prefer to keep your email private.
2. Follow the [build guide](docs/development.md). Use development signing for local tests. Pull requests need no release keys, connected phone or Apple account.
3. Keep shared ADB behavior in `crates/core` and protocol handling in the relevant adapter. For a tool change, update the [MCP reference](docs/mcp.md), both plugin skills and protocol tests. Pair English changes with Simplified Chinese.
4. Add a regression test. Run the relevant checks below and describe any checks you could not run. Keep signing files, databases, build tools and generated packages outside Git.

| Change                             | Local checks                                                                                                           |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Full Windows build in PowerShell 7 | `./scripts/build.ps1 -Check -Signing Development`                                                                      |
| Android companion                  | `./scripts/build-android.ps1 -Check -Signing Development`                                                              |
| UI, scripts or documentation       | `npm run format:check`, `npm run lint`, `npm test`, `npm run test:ui`                                                  |
| Rust                               | `cargo fmt --all`, `cargo clippy --workspace --all-targets --locked -- -D warnings`, `cargo test --workspace --locked` |

## Submit a pull request

Explain the user-visible result and how you verified it. Use simulated data in screenshots. Link any relevant issue and document changes to permissions, network traffic, stored data or upgrade behavior. Only contribute material you have the right to share. See [LICENSE](LICENSE) and [third-party notices](docs/compliance.md).
