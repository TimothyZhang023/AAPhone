# Architecture

**English** · [简体中文](architecture.zh-CN.md)

[Home](../README.md) · [User guide](guide.md) · [Build and test](development.md) · [MCP reference](mcp.md)

The desktop app and the MCP server each use the same Rust library to reach the phone through local ADB. Browsers connect to the optional LAN service inside the desktop process.

```mermaid
flowchart TB
  Desktop["Desktop window"] <-->|Tauri IPC| Host["Desktop process"]
  Browser["Desktop or mobile browser"] <-->|HTTPS / WSS| LAN["LAN service"]
  LAN <--> Host
  Codex["Local Codex"] <-->|stdio| MCP["MCP process"]
  Host --> Core["aaphone-core"]
  MCP --> Core
  Core <-->|ADB| Phone["Authorized Android phone"]
  Core <-->|Settings and notifications| DB[("Local SQLite")]
```

`aaphone-core` represents shared code. The desktop and MCP processes can run independently. AAPhone for ChatGPT Dots delegates to the computer connected to the phone. The optional Android companion handles notification sync.

## Source map

| Area                | Entry points                                                                            | Responsibility                                                                            |
| ------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Desktop UI          | `src/device.ts`, `src/connection.ts`, `src/connection-dialog.ts`                        | Device state, reconnects, phone selection and wireless pairing                            |
| Preferences         | `src/preferences.ts`, `src/settings.ts`, `src/screen.ts`                                | Migration, persistence, settings and physical display shortcuts                           |
| Desktop host        | `src-tauri/src/main.rs`, `commands/`, `tray.rs`, `drop_files.rs`                        | Single instance, Tauri commands, tray and Windows file drop                               |
| Devices and storage | `crates/core/src/`                                                                      | ADB, target validation, scrcpy, resource sampling, notification ingestion and SQLite      |
| Mirroring           | `src-tauri/src/capture.rs`, `src/preview.ts`, `src/decoder.ts`                          | Shared capture, desktop subscription and video decoding                                   |
| LAN service         | `src-tauri/src/lan/`                                                                    | Asset allowlist, sign-in, session revocation, media and congestion control                |
| Browser             | `remote/remote.mjs`, `login.mjs`, `client.mjs`, `device.mjs`, `panel.mjs`, `stream.mjs` | Page orchestration, login, request queue, device overview, physical display and streaming |
| Shared UI           | `remote/display.mjs`, `input.mjs`, `mse.mjs`, `audio.mjs`, `workspace.css`              | Display options, coordinate mapping, playback and layout                                  |
| Notifications       | `android/app/src/main/java/dev/aaphone/bridge/`                                         | Permissions, listener, filtering, offline queue and background recovery                   |
| MCP and plugins     | `crates/mcp/src/`, `plugins/aaphone/`, `plugins/aaphone-dots/`                          | Tool protocol, local execution and account-level delegation                               |

## Interface language

- Desktop and web share `remote/i18n.mjs`. English source text is the default and fallback. `remote/messages.mjs` holds shared and browser Chinese translations. `src/messages.ts` ships with desktop only. Static HTML uses `data-i18n`. Dynamic messages interpolate values after lookup. Switching updates the existing controls without replacing forms, players or connections.
- The desktop stores `language` in SQLite preferences and relabels the native tray in place. Browsers store `aaphone.language` per origin and fall back to the current page if storage is unavailable. Android has an independent preference through `AppLanguage` and the `values` and `values-zh` resources.
- The core and MCP return English diagnostics. Desktop `src/diagnostics.ts` translates known messages and preserves external details. Transfers keep file names separate from errors. Device names, app names, notification text and clipboard contents never enter translation lookup.

## Device selection and physical display

1. The core distinguishes a selected phone from an online phone. It can automatically choose a single online phone. Desktop and web recheck the target through `Host::require_selected` before acting. MCP can explicitly address an authorized serial.
2. Desktop reads `screenOnConnect` on startup. It imports the legacy WebView preference only if the field is missing. A successful change to the screen option requests one reconnect if the original phone is still online. Old poll results are discarded while reconnecting.
3. Desktop identifies a connection by serial and ADB transport ID. With older ADB versions lacking the ID, it reapplies the option once after a successful reconnect. Each browser applies its own preference only after authentication and device availability. Video retries do not wake the phone again.
4. A separate scrcpy control channel blanks the physical panel. Desktop uses `blank_display`. Web uses `/api/display-off` with a five-second heartbeat and a 15-second idle limit. When the last holder leaves, AAPhone attempts to restore the display. Control packets carry no execution acknowledgement.

Resource sampling derives CPU busy time from `/proc/stat` deltas and memory usage from `MemTotal − MemAvailable`. Desktop and browser share samples by serial and transport ID. Hidden panels stop requesting samples. Web `/api/status` can combine `resources=true` and `overview=true`. Its response omits the serial and foreground package.

## Video, input and audio

**Capture** starts the pinned scrcpy server from Rust and validates packet headers and lengths. Compatible requests for the same device, codec, dimensions, frame rate and bitrate can share one capture source. Each subscriber advances independently. Hiding the desktop window releases local preview while web and notifications keep working.

**Playback** on desktop pulls from `mirror_frame` with one outstanding read per stream. Web receives compressed frames from `/api/stream`. H.264 and H.265 prefer WebCodecs and can fall back to fragmented MP4 playback on the same connection. Desktop requests hardware acceleration first, then lets the system choose. Computer-side transcoding is limited to explicitly selected web JPEG mode.

**Frame timing** uses the source timestamp to space early WebCodecs output. A single pending picture can be replaced without extending its deadline. Normal frames and the first remote frame after idle draw immediately. The browser allows a brief burst after an empty decoder queue. Fragmented MP4 playback can append up to four small queued fragments together.

**JPEG compatibility mode** decodes every H.264 dependency but skips redundant JPEG compression when frames queue up. With `jpeg=1&ack=paint`, the browser keeps the latest waiting image and acknowledges the drawn sequence on the next animation frame. Each viewer can have at most two unacknowledged images. Older JPEG clients and direct video still use native WebSocket Pongs.

**Input** maps the visible image rectangle to decoded dimensions, excluding controls and safe areas. Queues preserve direction changes, release position and final velocity. Rotation, loss of focus, cancellation or a manual quality change ends an active gesture. An automatic resolution decrease in the same orientation retains the original coordinate space until release. Old sessions never replay input.

**Keyboard** handling is scoped to the focused preview. Adjacent unsent ASCII keystrokes share a request, up to 300 bytes for desktop live input or 1,024 bytes for snapshots. Touches and editing commands preserve their place in the queue. Auto-repeat waits for outstanding writes. The core validates editing combinations and sends modifiers, the key and their releases in a single write to the live controller. Snapshots use the same key allowlist with Android's input command. The single-key MCP interface is unchanged.

Some Android input methods commit letters asynchronously. The live controller sends letters immediately, allowing a short wait before the next separator or editing key after a burst. The wait takes elapsed typing time into account and is bounded. F3 opens an empty local draft, so the user can edit before sending anything. Switching devices invalidates outstanding input.

**Audio** captures Android playback without using the microphone. A single lock covers desktop and web. Capture starts after the client is ready to play. Codec priority is Opus, AAC, then PCM. A separate audio channel survives video changes and releases on pause, disconnect or backgrounding.

### Slow links and latency

`src-tauri/src/lan/flow.rs` adjusts the send window for each browser from outstanding frames, bytes and acknowledgement times. `stream.rs` handles sending, keyframe recovery and parameter changes. Normal automatic direct streaming uses these target ceilings.

| Frame cap    | Native  | 1920 px | 1600 px   | 1080 px | 720 px   |
| ------------ | ------- | ------- | --------- | ------- | -------- |
| 60 FPS       | 24 Mbps | 18 Mbps | 13.5 Mbps | 9 Mbps  | 4.5 Mbps |
| 30 or 15 FPS | 16 Mbps | 12 Mbps | 9 Mbps    | 6 Mbps  | 4 Mbps   |

- Two similarly delayed acknowledgements separated in time can establish the baseline for a mobile link. One late packet or several acknowledgements arriving together cannot expand the window.
- During motion, delayed delivery or a sustained queue of unsent frames behind a full window can lower the target. A single keyframe gets time to drain. For moderate cuts the old stream keeps sending within the smaller window while the replacement starts.
- At 4 Mbps, AAPhone skips queued whole frames and requests a keyframe as needed. Bytes already handed to TCP still arrive in order.
- At the automatic floor, the encoder requests a constant bitrate and keyframes every 0.2 seconds for H.264 or 0.4 seconds for H.265. If the phone rejects these options, it retries the standard configuration at the same rate. Manual streams retain their original settings.
- Temporary downscaling requires automatic direct web streaming and explicit `adaptive` consent. At low bitrates, native or at least 1600 px H.265 streams temporarily cap at 30 FPS while honoring lower user limits.
- Recovery uses cumulative delivery and consecutive feedback. After a queue grows, increases start small unless two fast keyframes confirm spare capacity. At the floor, three fast keyframes on a stable link can shorten the first step if no earlier increase failed. Still screens hold the current setting. Active gestures defer increases. If a new encoder fails to start, the existing stream stays active.
- WSS Ping/Pong measures round-trip time independently. For direct video, a frame acknowledgement means the browser received the bytes. Measure input to visible response separately.

## Notification delivery

1. Android `PhoneListener` checks the sync switch, source filters and redaction policy before enqueueing an allowed event with its UUID in `Outbox`. A scope change handles queued data first.
2. Desktop and MCP use `receiver.lock` to elect one receiver. It opens `localabstract:aaphone_notifications_v1` over ADB. The phone accepts only the local ADB shell UID or the root UID on a debugging system.
3. Both sides use newline-delimited UTF-8. Android sends `hello` and the computer replies `READY 1`. Idle peers exchange `ping` and `PONG`. The computer sends `ACK <UUID>` only after committing the SQLite transaction.
4. On a lost acknowledgement, Android resends the original UUID. A unique index prevents duplicate rows and subscription updates. Rows and cursors come from one database snapshot. Clearing history preserves the increasing local sequence.

## Permissions and data boundaries

| Entry   | Boundary                                                                                                                                                                                                                                                                                                                           |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop | Tauri core permissions allow the main window to listen, unlisten and set the theme. Native commands validate device operations. A native Windows drop creates a batch. The frontend passes only a single-use ID and target serial.                                                                                                 |
| LAN     | `assets.rs` explicitly lists bundled files. By default the HTTPS listener accepts connections on all IPv4 addresses (`0.0.0.0`), with an option to restrict access to one subnet, always enforcing host/origin and session checks. The web client cannot use Tauri IPC, MCP, the notification database or ADB management commands. |
| Sign-in | Custom passwords are stored as Argon2id hashes. Windows DPAPI, macOS Keychain or Linux Secret Service protects local credentials. Revocation closes the corresponding connections.                                                                                                                                                 |
| Logs    | `logs.rs` records predefined events. It does not persist samples, images or audio. Notification history and explicitly saved screenshots use separate paths.                                                                                                                                                                       |

Use the [regression checks](development.md#regression-checks) when changing these boundaries.
