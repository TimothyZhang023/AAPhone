# Build and test

**English** · [简体中文](development.zh-CN.md)

[Home](../README.md) · [Architecture](architecture.md) · [GitHub Actions](#github-actions) · [Physical phone checks](#physical-phone-checks) · [MCP reference](mcp.md)

Run commands from the repository root. Routine builds and automated tests work without a phone. Physical checks are separate and require an authorized target and scope.

CI uses Node.js 24. The plugin helper uses [`import.meta.main`](https://nodejs.org/api/esm.html#importmetamain) to detect command-line execution. Use Node.js 24.2 or later in the 24.x series.

## First Windows build

Use PowerShell 7 with these tools.

| Area            | Requirements                                                                                         |
| --------------- | ---------------------------------------------------------------------------------------------------- |
| Frontend        | Node.js 24.2 or later, npm and Edge                                                                  |
| Desktop and MCP | Rust MSVC toolchain, rustfmt, Clippy, Visual Studio C++ Build Tools, Windows SDK, CMake and WebView2 |
| Android         | JDK 17 or 21, Android SDK Platform 36, Build Tools 36.0.0 and Platform Tools                         |

Set `JAVA_HOME` and `ANDROID_HOME`. Scripts prefer local toolchains in `.tools/`. The first build downloads dependencies. If `rc.exe` is missing, check the Windows SDK installation and start `pwsh` from a Visual Studio developer terminal.

```powershell
./scripts/build.ps1 -CleanInstall -Check -Installer -Signing Development
./scripts/check-artifacts.ps1 -Development
```

`-CleanInstall` reinstalls dependencies from the lock file. `-Check` runs verification. `-Installer` also builds the NSIS installer. Files in `out/` with matching names are replaced. Launch `out/AAPhone.exe` to run the desktop app directly.

### Development mode

```powershell
. ./scripts/env.ps1
npm ci
./scripts/build-android.ps1 -Signing Development
npm run tauri -- dev
```

Build the companion first because Tauri embeds `src-tauri/resources/aaphone.apk` at compile time. The environment from `env.ps1` lasts only in the current shell. For layout work, `npm run dev` serves the UI in a browser without native Tauri commands.

## Linux and macOS

Install Node.js 24.2 or later, Rust, rustfmt, Clippy and the [Tauri prerequisites for your OS](https://v2.tauri.app/start/prerequisites/). See the [CI workflow](https://github.com/TimothyZhang023/AAPhone/blob/main/.github/workflows/ci.yml) for the Ubuntu packages. On macOS install Xcode Command Line Tools.

Place a verified, matching APK at `src-tauri/resources/aaphone.apk`. Run the build on the target system.

```bash
bash scripts/build-unix.sh --check
```

Linux uses WebKitGTK 4.1, AppIndicator for the tray and Secret Service for credentials. macOS uses Keychain. If the credential service is unavailable, check the login session. USB mirroring works independently.

## GitHub Actions

Pushes to `main`, opening or updating a pull request and manual runs from [Actions → CI](https://github.com/TimothyZhang023/AAPhone/actions/workflows/ci.yml) start the workflow. On the upstream main branch, Gradle builds and tests an unsigned APK without signing permissions. A fresh runner downloads that artifact by ID, checks its SHA-256 and signs it in `android-release`. It runs no Gradle tasks and restores no project cache. Windows checks the signing certificate before packaging. Four Linux and macOS builds verify the same APK digest. For upgrades, download the `release` artifact of a successful `main` run. The one-day `internal-unsigned` transfer is for the signer only.

| Target              | Runner             | Output             | Installer |
| ------------------- | ------------------ | ------------------ | --------- |
| Windows x64         | `windows-2025`     | `out/`             | NSIS EXE  |
| Linux x64           | `ubuntu-24.04`     | `out/linux-x64/`   | DEB       |
| Linux ARM64         | `ubuntu-24.04-arm` | `out/linux-arm64/` | DEB       |
| macOS Intel         | `macos-15-intel`   | `out/macos-x64/`   | DMG       |
| macOS Apple Silicon | `macos-15`         | `out/macos-arm64/` | DMG       |

Download the archives from **Artifacts** on the run page. Retention is 14 days. The workflow does not publish a Release. Each target includes an installer, portable archive and `SHA256SUMS`. Windows also produces the standalone APK, two plugin ZIPs and third-party notices.

### Apple API access

Run [Apple API access](https://github.com/TimothyZhang023/AAPhone/actions/workflows/apple-access.yml) manually on `main`. Restrict the `apple-release` environment to this branch. Set `APPLE_DEVELOPMENT_TEAM`, `APPLE_API_ISSUER`, `APPLE_API_KEY` (key ID) and `APPLE_API_PRIVATE_KEY` (the complete multiline team key from the `.p8` file) as environment secrets. Keep the file outside the checkout.

The job checks the team ID format and authenticates a read-only request to App Store Connect. It leaves signing certificates, provisioning profiles and TestFlight builds unchanged. Keep the existing desktop build independent of these credentials.

### Signing and upgrades

**Choose a `release` download for upgrades.** From 0.4.1 onward, the Android package in official `main` builds uses the original Windows release machine's certificate. APKs signed with that certificate can update in place. Builds marked `development` and CI builds through 0.4.0 may have a different certificate. If Android rejects an update, keep the installed app until you decide how to preserve its data. Uninstalling clears its local settings and pending queue. See [Android app signing](https://developer.android.com/studio/publish/app-signing).

**Build a release** on a provisioned Windows PC from a trusted checkout.

```powershell
./scripts/build.ps1 -Check -Installer -Signing Release
./scripts/check-artifacts.ps1
```

- `-Installer` requires release signing by default. For routine builds without an installer, `Auto` uses the local release profile when present. A clean machine uses a development certificate. Use `-Signing Development` for tests and `-Signing PreSigned` to reuse a verified release APK in `src-tauri/resources/aaphone.apk`.
- Gradle builds an unsigned release. A separate step signs it with Android SDK `apksigner`. Verification checks the package, version, debug flag, APK v2 signature and single signer against `android/release-cert.sha256`. A missing release key or a mismatch stops packaging.
- Windows installers have no commercial code signature. macOS uses ad hoc signing without Apple notarization.

**Back up and restore** the Windows signing profile. Use the source checkout for these commands. Replace the sample paths with your own. The protected profile under `%LOCALAPPDATA%\AAPhoneSigning\Android` uses separate random store and key passwords protected with [Windows DPAPI](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.security/convertfrom-securestring). Keep it out of Git and use only trusted builds under the signing account.

1. The portable backup contains `AAPhone-recovery.p12` and `SHA256SUMS`. Keep a verified copy offline. **Export the recovery password before losing the original Windows account.** The export is plaintext. Store it in a separate secure location, never alongside the backup.
2. On a new Windows machine, verify the backup checksum and run the import command. Enter the recovery password at the prompt. The tool checks the pinned certificate, creates new local passwords and refuses to overwrite a profile. Build a signed APK to confirm recovery.

```powershell
# Original PC. Use a new file in a separate protected location.
./scripts/android-keystore.ps1 -ExportRecoveryPassword 'F:\Vault\AAPhone-recovery.txt'

# New PC. Compare the hash with the entry in SHA256SUMS.
Get-FileHash -Algorithm SHA256 'E:\Backup\AAPhone-recovery.p12'
./scripts/android-keystore.ps1 -Import 'E:\Backup\AAPhone-recovery.p12'
./scripts/build-android.ps1 -Signing Release -Check
```

**CI setup** uses the `android-release` GitHub environment with a single deployment rule for the `main` branch. From the provisioned PC, sign in to [GitHub CLI](https://cli.github.com/) and run `./scripts/android-keystore.ps1 -PublishGitHub TimothyZhang023/AAPhone`. This creates a separately encrypted CI copy and sets `AAPHONE_ANDROID_KEYSTORE_BASE64`, `AAPHONE_ANDROID_STORE_PASSWORD` and `AAPHONE_ANDROID_KEY_PASSWORD` via standard input. Use `-Replace` only to rotate all three together. Keep the recovery password offline. The workflow passes secrets only to the signing step. Pull requests and manual runs outside `main` use development signing.

## Routine checks

Run `./scripts/build.ps1 -Check` for the normal checks. To isolate failures, run the following individually. Install npm dependencies first in a new checkout.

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

MCP tests use a temporary database and invalid ADB path. Playwright replaces the device boundary with a simulated phone and synthetic frames. On Windows it defaults to Edge. Use `AAPHONE_BROWSER` to select an installed browser channel. If Windows reserves port 1421, set `AAPHONE_TEST_PORT` to a free port such as `34121` before running the checks.

Set `AAPHONE_DATA_DIR` to isolate a test database. Desktop and MCP need the same directory to share device selection and notification history. Plugin installation still uses the default system directory. Set `AAPHONE_MCP_BIN` for Node tests to select a specific MCP executable.

The release scripts set `AAPHONE_BUNDLED_MCP` to the native server they just built. The desktop embeds that server and the files listed under `local` in `scripts/plugin-files.json`. To test installation with Codex CLI after a Windows build, run the following in a new PowerShell session. The test uses a temporary Codex home and marketplace.

```powershell
. ./scripts/env.ps1
$env:AAPHONE_BUNDLED_MCP = (Resolve-Path target/release/aaphone-mcp.exe).Path
cargo test --locked -p aaphone plugin::tests::install_with_isolated_codex -- --ignored
```

Use `node scripts/check-codex.mjs --discovery-only` to check the installed tools without operating a phone. Add `--dots` to check the account plugin as well. This checks availability only. To verify a task, follow [Connect a Dot](mcp.md#connect-a-dot).

### Regression checks

| Change              | Verify                                                                                                                                                                                               |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign-in and sharing | Anonymous and cross-origin requests fail. Sign-out, revocation and switching devices invalidate old sessions. A busy new port leaves the old share usable.                                           |
| Browser assets      | Update `src-tauri/src/lan/assets.rs` and run `cargo test --locked -p aaphone browser_modules_and_styles` for embedded paths and MIME types.                                                          |
| Mirroring and input | Portrait, landscape, fullscreen, keyboard and edge gestures use actual frame dimensions. Device changes discard old input and closed streams release late frames.                                    |
| Performance         | Track received, decoded, displayed and skipped frames separately. Throttle moving video, verify the 4 Mbps automatic floor and recovery, and distinguish network RTT from touch response.            |
| Notifications       | Filter before enqueueing and commit before acknowledging. Retries deduplicate. Pagination and subscriptions return every matching event.                                                             |
| Language            | Check English defaults, Chinese persistence, missing keys, interpolation and narrow layouts. A language-only change preserves video, password autofill, notification content and the ADB connection. |
| Docs and packages   | Pair each English page with `.zh-CN.md`. Update `portableDocs` in `scripts/plugin-files.json`. Run `npm test` and, after a release build, `./scripts/check-artifacts.ps1`.                           |

### Versions and dependencies

Run `node scripts/notices.mjs --check` with a populated Cargo cache and npm dependencies. Set `CARGO_BUILD_TARGET` to check another target. Review each new license and any upstream notice missing from the package. Record version-specific supplements in `third-party/manifest.json`. The generator reads nested license directories and includes the source URLs of MPL-covered crates. See [distribution checks](compliance.md#before-distribution).

Build scripts remap source paths for release binaries and check for local paths before packaging. For CI, keep repository permissions read-only, pin actions to commit hashes, restrict both release environments to `main` and review workflow and signing changes before merging.

Keep the desktop, frontend, Rust workspace, Android and both local plugin manifests at the same version. Increment Android `versionCode`. The account plugin has an independent version. Keep dependency locks, Gradle Wrapper and checksums.

`crates/core/assets/scrcpy-server` pins an upstream build. For upgrades, review launch arguments, frame headers, controls, third-party notices and the hash in `tests/project.test.mjs`. Then verify on the designated phone. Keep toolchains, signing data, databases, logs and machine-specific settings out of Git.

## Physical phone checks

Use only the physical phone the user authorized. Select it on desktop and match the online serial first. Use AAPhone test notifications. Preserve the clipboard and sync scope. Never save screen content as a test fixture.

```powershell
. ./scripts/env.ps1
$env:AAPHONE_PHONE_SERIAL = Read-Host 'Enter the authorized test phone serial'
if (!$env:AAPHONE_PHONE_SERIAL) { throw 'Missing device serial' }
```

Run only the checks needed. The resource check reads CPU and memory. Notification checks open the companion. Install a matching APK, unlock the phone, grant notification access and allow test notifications. Test scripts recognize English and Simplified Chinese without changing the phone's language.

```powershell
# Read CPU and memory counters only.
cargo test --locked -p aaphone-core selected_phone_resources -- --ignored

# After packaging, send two test notifications and check receipt, deduplication, waits and subscriptions.
node scripts/check-phone.mjs --serial $env:AAPHONE_PHONE_SERIAL

# Optional. Use only when all sources are already allowed and the background service is running.
node scripts/check-phone.mjs --serial $env:AAPHONE_PHONE_SERIAL --input --background
```

Stream tests start capture. The selection test requires that only the specified phone be connected. Run the H.265 test only on compatible devices.

```powershell
cargo test --locked -p aaphone-core --test device scrcpy_stream -- --ignored
cargo test --locked -p aaphone-core --test device scrcpy_hevc -- --ignored
cargo test --locked -p aaphone selection_preserves_same_phone_stream -- --ignored
cargo test --locked -p aaphone-core cancelled_encoder_start_removes_its_own_upload -- --ignored
```

### Live browser checks

Keep the same phone selected. Prepare Edge, WebKit and a free port `18843`. This check temporarily starts an isolated share, taps and swipes on the real phone and sends an AAPhone test notification. Avoid concurrent phone use.

```powershell
cargo build --locked -p aaphone-mcp
npx playwright install webkit
$env:AAPHONE_LAN_IP = Read-Host 'Enter the IPv4 address of the computer on the test LAN'
cargo test --locked -p aaphone browser_phone_round_trip -- --ignored
```

| Optional environment variable | Coverage                                                                               |
| ----------------------------- | -------------------------------------------------------------------------------------- |
| `AAPHONE_WEB_ENGINE=chromium` | Desktop browser only                                                                   |
| `AAPHONE_WEB_SHARE=1`         | Simultaneous desktop and browser subscriptions                                         |
| `AAPHONE_WEB_PLAYER=1`        | Desktop browser fragmented MP4 playback with WebCodecs disabled                        |
| `AAPHONE_WEB_HEVC=1`          | H.265, bitrate and resolution changes                                                  |
| `AAPHONE_WEB_INPUT=1`         | Only with all sources already enabled. Type a test string, cancel and verify settings. |

Test credentials pass through a pipe. Pixels are checked in memory. WebKit covers layout and touch. Certificate prompts and native full screen on iPhone still require a real device.
