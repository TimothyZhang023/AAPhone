# Using AAPhone

**English** · [简体中文](guide.zh-CN.md)

[Home](../README.md) · [Language](#language) · [Browser access](#browser-access) · [Video and audio](#video-and-audio) · [Notifications](#notification-sync) · [Troubleshooting](#connections-and-troubleshooting)

Connect the computer to the phone over [USB](../README.md#mirror-your-first-phone) or wireless debugging. Leave **LAN access** off if you only need the desktop app. Once you select a phone, AAPhone waits for that device after a disconnect. Choose **Connect device → Select automatically** to return to automatic selection.

## Language

Each client starts in English. You can choose **简体中文** independently on the desktop, in a browser and on Android. Switching language leaves the shared phone, screen behavior and notification scope unchanged.

| Client            | Where to change the language                                                                                                                                                                                               |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop and tray  | Open **App settings → General → Language** and click **Save settings**. **Restore defaults** selects English when you save.                                                                                                |
| Browser           | Use the selector on the sign-in page or **Display settings → Language** after connecting. On a phone, open **⋯ → Video & audio → Language**. The browser remembers the choice for that site if local storage is available. |
| Android companion | Tap **Language · 中文** at the top of the home screen. In Chinese the button reads **语言 · English**. The choice also applies to AAPhone service and test notifications.                                                  |

The selected language applies to AAPhone controls and messages. App names, the mirrored screen, notifications, paths, user input and external error details keep their original text.

## Wireless debugging

[Wireless debugging](https://developer.android.com/tools/adb#connect-to-a-device-over-wi-fi) requires Android 11 or later. The phone and computer must be able to reach each other on the same network.

1. On the phone, open **Developer options → Wireless debugging → Pair device with pairing code**.
2. On the computer, choose **Connect device → Wireless debugging → First connection · Pair with a code**. Enter the **IP and pairing port** from the dialog and its six-digit code. Click **Pair**.
3. Return to the main Wireless debugging page. Enter the **IP and connection port** under **Connection address** on the computer, then click **Connect**.

For an already paired phone, start at step 3. Select **Remember this address and reconnect automatically** for retries. If the network or port changes, choose a newly discovered address or update it manually.

## Desktop controls

| Task                     | How                                                                                                                                                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tap, long-press or swipe | Click, hold or drag with the left mouse button. Right-click goes back. Scroll with the wheel or hold Shift for horizontal scrolling.                                                                          |
| Type                     | Click a phone text field. Type letters and numbers directly. Use **Type text** for Chinese or multiline text. Review and confirm. Pasting replaces the phone clipboard. Send the message yourself when ready. |
| Enlarge the preview      | **Focus mode** hides the side panels. Press Esc to restore them. On narrow windows, use the top bar to reopen a panel.                                                                                        |
| Take a screenshot        | Desktop saves it in `Pictures/AAPhone`. The browser downloads it. Protected screens can appear blank.                                                                                                         |
| Change the theme         | Choose **Light**, **Dark** or **Auto**. Desktop defaults to light and web to dark. Each remembers its own theme.                                                                                              |
| Run in the background    | Configure the tray in **App settings → General**. Hiding pauses the local preview while notifications and existing shares continue. Use `--tray` to start in the tray or `--minimized` for the taskbar.       |

Point at the area you want to scroll. Wheel and trackpad distances scale with the preview, and consecutive movements are combined. The phone app can adjust the final distance or snap to a page.

### Keyboard shortcuts

Click the mirrored picture to give it keyboard focus. These shortcuts work in the desktop app and the web preview. On Mac, you can also use ⌘ in place of Ctrl. The phone app and its text field decide which commands they support.

| Keys                                                             | In the preview                                                                                                                           |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Alt + ↑ / ↓, Alt + Page Up / Down                                | Scroll near the center by about 8% or 75% of the screen height. Hold to repeat.                                                          |
| Arrows, Backspace, Delete                                        | Move or delete one character. Hold to repeat.                                                                                            |
| Shift + arrows, Ctrl + Left / Right, Ctrl + Shift + Left / Right | Select text, move by word, or select by word.                                                                                            |
| Home / End, Ctrl + Home / End, Page Up / Down                    | Move to a line boundary, a document boundary, or another page. Hold Shift to extend the selection.                                       |
| Ctrl + Backspace / Delete                                        | Delete the preceding or following word.                                                                                                  |
| Ctrl + A, Ctrl + Z, Ctrl + Y or Ctrl + Shift + Z                 | Select all, undo, or redo.                                                                                                               |
| F2                                                               | Send a single Shift press to the phone. If letters stay in the candidate bar, use this to switch languages on supported phone keyboards. |
| F3                                                               | Open **Type text** for a new local draft. Use Ctrl / ⌘ + Enter to type it on the phone or Esc to discard it.                             |
| Ctrl + C / X, Ctrl + Shift + V                                   | Copy or cut on the phone, or paste from the phone clipboard.                                                                             |
| Ctrl + V                                                         | Type text from this computer. Review non-ASCII, multiline or long text before replacing the phone clipboard.                             |
| Tab / Shift + Tab, Enter / Shift + Enter                         | Move focus or pass the key combination to the phone app.                                                                                 |
| Esc, Alt + Home                                                  | Go back or open the phone home screen. Esc leaves focus mode or fullscreen first.                                                        |

Some phone keyboards use Shift to switch languages even during selection, or turn Ctrl + Backspace into a single deletion. Use **F3** to edit a new draft locally in that case. The draft starts empty and never reads the phone field. Typing a draft does not press Enter on the phone.

Some input methods can reorder spaces or punctuation during a rapid burst. On desktop, **F3** lets you review the phrase and select **Paste using the phone clipboard** to insert it as one block. This replaces the contents of the phone clipboard. If you edit a draft back to plain ASCII, the checkbox returns to your own choice for that draft.

The two clipboards stay separate. While selecting IME candidates or editing in **Type text**, the keys operate locally. In snapshot mode some Android versions lack support for key combinations. Use direct streaming for the most responsive typing.

## Phone display and rotation

| Phone screen on connect | Result                                                                                                                             |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Keep as is              | The default leaves the current physical display state unchanged.                                                                   |
| Wake screen on connect  | Wakes the phone. Unlock it yourself if needed.                                                                                     |
| Turn off display only   | The physical panel goes dark while mirroring and control continue. A sleeping phone may briefly light up. Support varies by model. |

**Desktop.** Choose a mode in **App settings → General** and save, or use the automatic-save selector under **Connect device** or **Display and rotation**. A change reconnects the current phone once over ADB if it is still online.

**Web.** After sign-in, choose **Screen and rotation** or **⋯ → Controls**. The browser saves its own preference for the next connection without restarting desktop ADB.

**Restore the display.** Use the sun icon on desktop or **Wake screen** on the web. AAPhone tries to restore the physical display when the last display-off session ends. **Sleep** can lock the phone. Android lock timeouts still apply.

**Rotate the phone.** Choose portrait, landscape or the current orientation and click **Apply**. If an app still rotates, use the override option. These Android settings persist after disconnection. Select **Auto-rotate** and apply it to clear both the lock and the override.

## Browser access

1. Put the computer and browser on a trusted LAN. Keep the desktop app running and check the selected phone. A USB-connected phone can stay off that Wi-Fi network.
2. Open **LAN access**, select a network adapter and start sharing. Scan the QR code or open the displayed HTTPS URL. The code contains only the URL.
3. On first use the browser may warn about the certificate. Expand the fingerprint on the computer and compare its SHA-256 value with the browser's certificate. Stop if the source is unclear or the fingerprints differ.
4. For a generated password, select **View password** or **Copy password** on the computer. Enter it in the browser and click **Connect**. A custom password needs at least 12 characters and cannot be displayed after saving.

**Password autofill** belongs to the browser or system password manager. Accept its offer to save at first sign-in. Use the same browser and HTTPS address next time.

**Stay signed in** controls the AAPhone session. A normal session lasts up to eight hours and ends if the desktop service restarts. On a personal device, select **Stay signed in for 30 days on this browser**. A source IP change requires a new sign-in.

A share stays with the phone selected when sharing began. Anyone signed in can see the screen, including visible notifications, and control that phone. **Sign out** ends the current session. Disconnect all browsers, change the password or turn off sharing on the computer to revoke every session. An enabled share resumes on desktop restart.

### Mobile browser

For direct H.264/H.265, **Playback engine** lets you compare the native video player and WebCodecs. Automatic prefers Worker WebCodecs on iPhone/iPad when supported, with main-thread WebCodecs and native fallback. Desktop behavior remains unchanged. The worker keeps encoded dependencies intact and transfers at most two decoded frames ahead. Adaptive display pacing absorbs brief arrival jitter with a bounded 0–33 ms hold; after an idle gap it paints immediately. Native and main-thread WebCodecs remain available for comparison. WebRTC (Auto), WebRTC (UDP), and WebRTC (TCP) are also explicit choices; automatic default playback is unchanged. WebRTC negotiates over the authenticated WebSocket, uses the native video renderer, and accepts only the signaling peer. UDP uses the share port +1 through +4; passive ICE-TCP shares the HTTPS port. A plain HTTP reverse proxy cannot forward raw ICE-TCP. These LAN modes use no public STUN or TURN service.

**WebRTC (Public UDP · STUN)** is off by default. On the computer, open **LAN access → Public UDP (optional) → Allow for this share**. In the signed-in browser, select this playback engine and confirm. [External STUN services](compliance.md) see each endpoint's public IP address and UDP port. Video goes directly between peers, with WebSocket fallback and no TURN relay. **WebRTC diagnostics** shows stages and counters.

Reloading the page or signing out clears the browser choice. Use **Turn off public UDP** on the computer to end public UDP streams. Permission also ends when you stop or restart sharing, change ports, reset the password or sign out all browsers.

- Tap **⋯** for Back, Home, Recents, typing, screenshots and pause. The tabs below are **Video & audio**, **Controls** and **Status**.
- Use **Full screen** for the largest picture. When space is tight, the controls collapse into a movable **⋯** handle. Tap it to reveal the exit control. Browsers without native fullscreen use an expanded page view.
- Release a moving swipe for momentum. Pause briefly before lifting your finger to stop in place. The Android keyboard on the mirrored screen also works.

## Video and audio

On desktop, open **Display and rotation**. On desktop web use **Display settings** on the right. On mobile web open **⋯ → Video & audio**.

| Goal                                 | Suggested settings                                                                                                                           |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Smooth USB video                     | Start with the defaults of H.264, a 1600 px long edge and 60 FPS. For a small window, **Fit** reduces phone encoding work.                   |
| Read fine text                       | Choose **Native**, the default for wireless and web. Video compression still applies.                                                        |
| Handle a slow connection             | Start with automatic bitrate. On the web, **Lower resolution on slow networks** resets on refresh. Try 720 px or 30 FPS for lower bandwidth. |
| Recover from H.265 playback problems | Switch to H.264. If direct video still fails, try **JPEG (compat.)** on web or **Snapshots** on either client.                               |
| Use the browser only                 | Minimize the desktop window to suspend the local preview. Sharing and notifications stay active.                                             |

**Fit** chooses a preset based on physical pixels after the window settles. Fixed sizes are 720, 1080, 1600 and 1920 px. FPS caps are 60, 30 and 15. Automatic direct web streaming targets at least 4 Mbps and skips queued frames on slower links. Manual presets range from 1 to 48 Mbps. JPEG uses computer-side conversion at up to 20 FPS and costs more CPU and bandwidth.

Use the speaker button or **Audio output** to switch sound. Desktop defaults to the phone speaker and web to the browser. System audio capture requires [Android 11 or later](https://github.com/Genymobile/scrcpy/blob/v5.0.1/doc/audio.md). On Android 11, unlock the screen when starting capture. If the browser blocks autoplay, enable sound manually.

Only one window at a time can take over audio. Changing quality usually keeps it active. Pausing, moving into the background or disconnecting releases it. The phone speaker may resume, so pause the source first if you need silence.

### Performance readings

- **CPU and memory** appear on the left on desktop and wide web screens. On mobile use **⋯ → Status**. Samples arrive about every two seconds. CPU needs two samples. Hidden panels stop sampling and unsupported metrics stay hidden.
- **Phone CPU** covers the whole device. During playback the phone decodes video, composes the screen and encodes the mirror stream. The computer requests hardware decoding when available. Its system chooses the actual decoder. To ease the load on the phone, keep 60 FPS and try **Fit** or 1080 px.
- **FPS and bitrate** show frames submitted for display and video bytes received over time. Both may fall to zero on a still screen. The 4 Mbps floor applies only to the automatic target.
- **Web latency** measures the browser-to-computer round trip for direct and JPEG streams or one request in snapshot mode. Touch response also includes phone processing, encoding and decoding.

## Files and apps

On Windows desktop, select a phone and drag 1–100 files from Explorer into the window. Check the target and APK count before dropping. Folders are unsupported. A phone switch or disconnection stops the remaining transfers.

| File               | Result                                                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| Regular file       | Saved under `/sdcard/Download/` on the phone. A numbered name preserves existing files.                                         |
| `.apk`             | Starts installation or update automatically. The app stays closed. Drop only trusted APKs and confirm on the phone if prompted. |
| `.apks` or `.xapk` | Saved as a regular file.                                                                                                        |

## Notification sync

1. Choose **Android app → Install Android app** on the desktop, or **Install or update** if present. The companion requires Android 8.0 or later.
2. In AAPhone on Android, tap **Allow notification access** and approve it in system settings. Limit sources by package name or choose **Sync titles only**.
3. When the desktop shows **Syncing**, tap **Send test notification** on Android. Check that it arrives on the computer. Posting a test requires permission to show notifications.
4. Use the desktop inbox to search history, test filters and clear records. See [notification queries and waits](mcp.md#notification-queries-and-waits) to let a Dot wait for a match.

If sync stops in the background, open **Android app → Background settings**, start the background service and tap **Test in background**. The phone sends a test after about 12 seconds. Return to the guide to check for delivery confirmation. If missing, check the computer, ADB and notification access, then autostart and battery restrictions. Relaxing battery restrictions can increase power usage.

**Stop service** in the ongoing notification only stops the foreground service. Use the main sync switch to pause all sync. At least one of the desktop app or local MCP server must be running to receive notifications.

## Connections and troubleshooting

Open **App settings** in the top right. **Restore defaults** stages the values. Changes take effect on **Save settings**.

| Problem                           | Try this                                                                                                                                                                                                                  |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Missing phone                     | Use a data cable, run `adb devices` and unlock the phone for the authorization prompt. If several ADB versions are installed, set `AAPHONE_ADB` to the desired executable's absolute path and restart the app and plugin. |
| One phone disconnected            | Choose **Reconnect phone** in the device list or tray. For wireless, check the port first.                                                                                                                                |
| All devices unresponsive          | **Connections → Restart ADB server** interrupts every phone and developer tool sharing that server. Check other tasks before continuing.                                                                                  |
| Browser cannot connect            | Check computer sleep, the shared adapter, guest network isolation and private network firewall rules. After network changes select the adapter again and use the new URL.                                                 |
| Browser asks for a password again | Check the browser, URL, source IP and session expiry or revocation. Reset a forgotten custom password on the computer.                                                                                                    |
| Audio still plays on the phone    | Release audio in other windows and choose **Retry audio**.                                                                                                                                                                |
| Need diagnostic information       | Use **Local logs → Open log folder**. Defaults are Info level, UTC timestamps, 5 MB per file and up to three files. **About** shows ADB, database and plugin paths.                                                       |

Both ports under **Connections** belong to the computer. Set distinct values from 1024 to 65535. Keep the phone's wireless debugging ports separate.

- **LAN HTTPS port** defaults to `8843`. After a successful change use the new URL or QR code. If the new port is busy, the existing share stays up.
- **Local ADB server port** follows the system when blank, usually `5037`. Quit from the tray and restart the desktop app and plugin after changing it. On Windows, AAPhone sets `ADB_LIBUSB=1` for ADB subprocesses unless the environment already defines it.

## Data and privacy

| Data                             | Retention and controls                                                                                                                                                       |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pending notifications on Android | Up to 300. Items older than 24 hours expire at next access. Pausing sync or changing its scope clears the queue.                                                             |
| Desktop notification history     | `notifications.sqlite3` retains up to 5,000 items for seven days without separate database encryption. Clearing desktop history and the phone queue are independent actions. |
| Browser sign-in                  | AAPhone keeps passwords out of browser local storage. A session cookie keeps you signed in. The computer protects session digests using its system credential service.       |
| Application logs                 | Only predefined events. No notification bodies, screenshots, clipboard contents, file names, passwords, pairing codes or command output.                                     |

Sync only the apps you need. Redaction can miss sensitive content. Screenshots, UI data and notifications shared with a model may enter the conversation. Keep ADB and web ports off the public internet.

| System  | Default application data directory                         |
| ------- | ---------------------------------------------------------- |
| Windows | `%LOCALAPPDATA%\AAPhone`                                   |
| Linux   | `$XDG_DATA_HOME/AAPhone`, usually `~/.local/share/AAPhone` |
| macOS   | `~/Library/Application Support/AAPhone`                    |

### Timed region taps

Open **Timed region taps** on the phone toolbar or under **Settings and controls** on a narrow screen. With no saved selection, **Random sampling** covers the entire phone display. Drag to select a rectangle, or choose **Full area** to reset it. **Center** and **Nine-point coverage** are also available.

The defaults are **100 ms**, **9999 taps** and **±30%** variation. Each wait is drawn independently (normally 70–130 ms), with a 10 ms minimum after variation. Set variation to 0 for a fixed wait. The desktop and web clients accept intervals of 10–3600000 ms, 1–9999 taps and 0–100% variation. The interval is measured from one dispatch start to the next. Live video sends each tap over the existing control connection. The next tap waits for the previous write to finish, without queuing missed taps. Snapshots send the point and frame dimensions together. The computer checks the current screen size and power state in one request on supported phones. Neither mode requests battery information per tap. Snapshot taps still take longer because they use Android input commands. The panel reports the recent average dispatch interval and rate. A successful write does not guarantee that Android or the app processed every tap.

Automatic taps normally hold for a random 65–105 ms. For timed taps, the lower and upper limits shrink to at most 50% and 80% of the next sampled interval. With interval variation off, 100 ms gives a 50–80 ms hold and 10 ms gives 5–8 ms. The hold is part of the interval. Device and transport delays can still slow delivery. Manual live gestures keep their own timing. The Android self-test represents a press by enlarging the marker on its private canvas.

The 10×10 heatmap shows confirmed tap commands within the selection. Darker cells have more taps. The red marker shows the latest tap. The map stays visible when paused or stopped and clears on a new run or selection. It cannot verify how an app responded.

Each client remembers valid settings and the normalized selection locally. A saved rectangle requires a matching display aspect ratio. Check the target before starting. Opening the panel or reloading never starts a run. With the panel open, Cmd+D on macOS or Ctrl+D on Windows starts or pauses, and Esc stops. Manual input in the desktop or web client temporarily suspends tapping. After you release the last key or pointer, tapping resumes after five idle intervals, preserving the remaining count and heatmap. The delay uses the configured interval without random variation. For example, a 10 ms interval gives a 50 ms delay. Further input restarts the delay. Choose **Keep paused** or press Cmd+D / Ctrl+D while waiting to cancel automatic resumption. An explicit pause or stop never resumes by itself. Closing the panel, hiding the page, losing the connection or changing the stream or screen dimensions stops the run. Use only for authorized touch testing.

Android **Coverage self-test** uses the same defaults and heatmap on its own canvas only. It saves its own selection and parameters and sends no input to other apps.
