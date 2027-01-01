import { bindLanguage, messageText, onLanguageChange, t } from './i18n.mjs'
import { createClient } from './client.mjs'
import { bindLogin } from './login.mjs'
import { bindPhoneDisplay } from './panel.mjs'
import {
  bindTheme,
  resolutionMenu,
  windowPreset,
  bitrateMenu,
  frameRate,
  linkStats,
  minAutoMbps,
  rotationPanel,
  streamSummary,
  targetMbps,
} from './display.mjs'
import { openStream } from './stream.mjs'
import { platformProfile } from './mse.mjs'
import { bindLayout } from './layout.mjs'
import { bindPhoneInput, textCommands } from './input.mjs'
import { bindTimedTap } from './timed-tap.mjs'
import { bindDeviceStatus } from './device.mjs'
import { bindSound } from './audio.mjs'

bindLanguage(undefined, toast)
bindTheme('dark')
const $ = (id) => document.getElementById(id)
const canvas = $('display')
const screen = $('screen')
const native = $('native-video')
const profile = platformProfile()
const appleMobile = profile.appleMobile
const videoSize = { width: 9, height: 20 }
const readVideoSize = () => videoSize
const link = linkStats($('delivery'), $('protocol'), $('rtt'), $('link-details'))
const rate = frameRate($('fps'), $('bandwidth'), link.render)
const details = $('stream-details')
const network = $('network-info')
const rtcDiagnostics = $('rtc-diagnostics')
const rtcDiagnosticPanel = $('rtc-diagnostic-panel')
let rtcDiagnosticLines = []
function recordRtcDiagnostic(line) {
  if (!line || rtcDiagnosticLines.includes(line)) return
  for (const prefix of ['Server UDP counters:', 'Browser ICE counters:']) {
    if (line.startsWith(prefix))
      rtcDiagnosticLines = rtcDiagnosticLines.filter((v) => !v.startsWith(prefix))
  }
  rtcDiagnosticLines.push(line)
  rtcDiagnosticLines = rtcDiagnosticLines.slice(-20)
  rtcDiagnosticPanel.hidden = false
  rtcDiagnostics.hidden = false
  rtcDiagnostics.textContent = rtcDiagnosticLines.join('\n')
}
function clearRtcDiagnostics() {
  rtcDiagnosticLines = []
  rtcDiagnosticPanel.open = false
  rtcDiagnosticPanel.hidden = true
  rtcDiagnostics.hidden = true
  rtcDiagnostics.textContent = ''
}
let effectiveMbps = 0
let activeEngine = 'WebCodecs'
const quality = $('quality')
const resolution = $('resolution')
resolutionMenu(quality)
resolutionMenu(resolution, 'detail')
let resizing = false
const ctx = canvas.getContext('2d', { alpha: false })
const remote = $('remote'),
  tools = $('tools'),
  composer = $('composer')
let generation = 0,
  stream,
  retryTimer,
  toastTimeout
let focus = false
function toast(message) {
  const t = $('toast')
  ;(document.querySelector('dialog[open]') || document.body).append(t)
  t.textContent = message
  t.hidden = false
  clearTimeout(toastTimeout)
  toastTimeout = setTimeout(() => (t.hidden = true), 3700)
}
let stateLabel = 'Connecting'
function state(label, mode = 'waiting') {
  stateLabel = label
  $('state').textContent = t(label)
  $('state').dataset.mode = mode
  $('stream-state').classList.toggle('online', ['live', 'jpeg', 'still'].includes(mode))
}
const session = { revision: () => generation, visible: () => !remote.hidden, notify: toast }
const client = createClient({ ...session, expired: signedOut })
const { api, action } = client
const { monitor, updateDevice } = bindDeviceStatus({
  ...session,
  api,
  showStats: () => layout.showStats(),
})
const login = bindLogin({ api, unlock: () => sound.unlock(), start, signedOut, notify: toast })
const panel = bindPhoneDisplay($('connect-screen'), { action, notify: toast })
const sound = bindSound({
  select: $('audio-output'),
  info: $('audio-info'),
  retry: $('audio-retry'),
  shortcut: $('sound'),
  toast,
})
let visibleEdge = 0,
  windowLimit,
  resizeTimer,
  paused = false
const sizeLimit = () => (quality.value === 'window' ? (windowLimit ?? 1600) : Number(quality.value))
function followWindow(edge) {
  visibleEdge = edge
  stream?.setViewport?.(edge)
  clearTimeout(resizeTimer)
  if (
    !edge ||
    windowLimit == null ||
    quality.value !== 'window' ||
    mode.value === 'still' ||
    windowPreset(edge, windowLimit) === windowLimit ||
    paused ||
    document.hidden ||
    remote.hidden
  )
    return
  const id = generation
  resizeTimer = setTimeout(async () => {
    if (id !== generation || canvas.hidden || !stream) return
    await client.idle()
    if (id !== generation || canvas.hidden) return
    if (input.active) return followWindow(visibleEdge)
    // Recheck after the gesture queue drains. A manual selection always wins.
    if (quality.value === 'window' && windowPreset(visibleEdge, windowLimit) !== windowLimit)
      applyStreamSettings()
  }, 850)
}
const layout = bindLayout({
  monitor,
  cancel: () => input.cancel(),
  changed: (enabled) => {
    focus = enabled
    if (enabled) tint()
    else clearTint()
  },
  resized: followWindow,
  readRotation: () => void refreshRotation(),
  extent: readVideoSize,
})
const backdrop = $('backdrop')
const ambient = $('ambient').getContext('2d')
const alternate = $('ambient-next').getContext('2d')
// Sample only once per fade. All blending is handled by the compositor.
const tintInterval = 680
let nextTint = 0,
  tintTimer
function paintTintSample(sample) {
  if (!ambient || !focus || canvas.hidden || resizing || nextTint === Infinity) return
  const useOverlay = !!alternate && nextTint !== 0 && !backdrop.classList.contains('alternate')
  const buffer = useOverlay ? alternate : ambient
  nextTint = performance.now() + tintInterval
  try {
    buffer.putImageData(sample, 0, 0)
    backdrop.classList.add('ready')
    backdrop.classList.toggle('alternate', useOverlay)
  } catch {
    clearTint()
    nextTint = Infinity
  }
}
function tint(directFrame) {
  if (!ambient || !focus || canvas.hidden || resizing || nextTint === Infinity) return
  // Sampling a native video into another canvas can force expensive
  // compositor work on WebKit (both iOS and macOS). Keep the static backdrop.
  if (profile.webkit && !['still', 'jpeg'].includes($('stream-mode').value)) return
  const wait = nextTint - performance.now()
  if (wait > 0) {
    // Sample the final frame too when the phone stops sending changes.
    tintTimer ??= setTimeout(() => {
      tintTimer = undefined
      tint()
    }, Math.ceil(wait))
    return
  }
  if (!directFrame && stream?.requestSample?.()) {
    nextTint = performance.now() + tintInterval
    return
  }
  const source = directFrame || (native.hidden ? canvas : native)
  if (source === native && (!native.videoWidth || native.readyState < 2)) return
  if (source === canvas && (canvas.width <= 1 || canvas.height <= 1)) return
  // The backdrop must never interrupt playback, even if the browser denies
  // drawing video into a canvas. No pixel readback or extra stream.
  const useOverlay = !!alternate && nextTint !== 0 && !backdrop.classList.contains('alternate')
  const buffer = useOverlay ? alternate : ambient
  nextTint = performance.now() + tintInterval
  try {
    buffer.drawImage(source, 0, 0, buffer.canvas.width, buffer.canvas.height)
    backdrop.classList.add('ready')
    backdrop.classList.toggle('alternate', useOverlay)
  } catch {
    clearTint()
    nextTint = Infinity
  }
}
function clearTint() {
  clearTimeout(tintTimer)
  tintTimer = undefined
  backdrop.classList.remove('ready', 'alternate')
  for (const buffer of [ambient, alternate])
    buffer?.clearRect(0, 0, buffer.canvas.width, buffer.canvas.height)
  nextTint = 0
}

function describeLive(w, h, player) {
  details.textContent = streamSummary(
    codec(),
    w,
    h,
    sizeLimit(),
    Number(fpsLimit.value),
    Number(bitrate.value) || effectiveMbps,
  )
  const label = player && activeEngine === 'Native player' ? t('Native player') : activeEngine
  $('state').title = details.textContent + ' · ' + label
}
function present(w, h, mode, player = false, frames = 1, { offscreen = false } = {}) {
  rate.tick(frames, player ? native : undefined)
  resizing = false
  if (native.hidden === player) {
    native.hidden = !player
    if (player && profile.webkit) clearTint()
    if (mode === 'live') describeLive(w, h, player)
  }
  if (!w || !h || w > 8192 || h > 8192) throw Error(t('Invalid frame size'))
  const externalSurface = player || offscreen
  const targetCanvasW = externalSurface ? 1 : w
  const targetCanvasH = externalSurface ? 1 : h
  const sizeChanged = videoSize.width !== w || videoSize.height !== h
  if (sizeChanged || canvas.hidden) {
    const adapt =
      mode === 'live' &&
      !canvas.hidden &&
      adaptiveSize.checked &&
      !adaptiveSize.disabled &&
      w > h === videoSize.width > videoSize.height
    if (!adapt) input.cancel()
    if (sizeChanged) timedTap.reset()
    videoSize.width = w
    videoSize.height = h
    if (canvas.width !== targetCanvasW || canvas.height !== targetCanvasH) {
      canvas.width = targetCanvasW
      canvas.height = targetCanvasH
    }
    $('dimensions').textContent = w + ' × ' + h
    details.classList.remove('pending')
    if (mode === 'live') {
      describeLive(w, h, player)
    } else {
      details.textContent =
        (mode === 'jpeg' ? 'JPEG' : t('Screenshot')) + ' · ' + $('dimensions').textContent
    }
    quality.title = t('Stream resolution · {0} × {1}', w, h)
    layout.fit()
    if (adapt) input.adapt()
  } else if (canvas.width !== targetCanvasW || canvas.height !== targetCanvasH) {
    canvas.width = targetCanvasW
    canvas.height = targetCanvasH
  }
  if (canvas.hidden) {
    $('waiting').hidden = true
    canvas.hidden = false
    monitor(layout.showStats())
    sound.present()
    state({ live: 'Live', jpeg: 'JPEG', still: 'Snapshots' }[mode], mode)
  }
  if (externalSurface) tint()
}
function draw(frame, w, h, mode) {
  present(w, h, mode)
  ctx.drawImage(frame, 0, 0, w, h)
  tint(frame)
}
let pendingMessage = ''
function pendingLabels() {
  quality.title = t('Stream resolution')
  details.textContent = $('hint').textContent = messageText(pendingMessage)
}
function reset(message) {
  timedTap.reset()
  monitor(false)
  clearTimeout(resizeTimer)
  input.reset()
  $('dimensions').textContent = ''
  pendingMessage = message
  pendingLabels()
  details.classList.add('pending')
  if (effectiveMbps) showTarget(0)
  network.hidden = true
  generation++
  clearTimeout(retryTimer)
  stream?.close()
  stream = undefined
  rate.reset()
  link.reset()
  clearTint()
  native.hidden = true
  $('state').title = ''
  $('loader').hidden = false
  $('recovery').hidden = true
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  canvas.hidden = true
  $('waiting').hidden = false
  state('Connecting')
  return generation
}

function signedOut(message = '') {
  clearRtcDiagnostics()
  panel.disconnect()
  sound.stop()
  reset('')
  setPaused(false)
  layout.exit()
  tools.close()
  composer.close()
  $('text').value = ''
  // Display preferences remain local to this browser; sign-out clears session state only.
  describeMode()

  updateDevice(null)
  remote.hidden = true
  login.show(message)
}

// The still-image path also works when a browser refuses WSS for a local certificate.
async function snapshot(id) {
  if (id !== generation) return
  try {
    const start = performance.now()
    const blob = await (await api('frame')).blob()
    if (id !== generation) return
    link.route('Screenshot')
    link.timing(performance.now() - start)
    rate.received(blob.size)
    const url = URL.createObjectURL(blob)
    try {
      const image = new Image()
      image.src = url
      await image.decode()
      if (id !== generation) return
      draw(image, image.naturalWidth, image.naturalHeight, 'still')
    } finally {
      URL.revokeObjectURL(url)
    }
  } catch (e) {
    if (id === generation) reconnect(e)
    return
  }
  if (id === generation) retryTimer = setTimeout(() => snapshot(id), 420)
}
function reconnect(text) {
  sound.stop()
  const id = reset(text)
  state('Reconnecting')
  retryTimer = setTimeout(() => {
    if (id === generation) start()
  }, 3000)
}
function unavailable(reason) {
  sound.stop()
  reset(reason)
  state('Stream paused', 'error')
  $('loader').hidden = true
  $('use-avc').hidden = mode.value !== 'h265'
  $('recovery').hidden = false
}

const mode = $('stream-mode')
const playbackBackend = $('playback-backend')
const fpsLimit = $('fps-limit')
const bitrate = $('bitrate')
const adaptiveSize = $('adaptive-size')
const codec = () => (mode.value === 'h265' ? 'h265' : 'h264')
// Persist explicit display choices only, never credentials, text or live input.
const videoPreferenceKey = 'aaphone.videoSettings.v1'
let videoPreferences = {}
try {
  const value = JSON.parse(localStorage.getItem(videoPreferenceKey) || '{}')
  if (value && typeof value === 'object' && !Array.isArray(value)) videoPreferences = value
} catch {
  /* Private browsing may disable storage. */
}
function restoreSelect(select, value, fallback) {
  select.value = [...select.options].some((option) => option.value === value) ? value : fallback
}
restoreSelect(mode, videoPreferences.mode, 'direct')
restoreSelect(playbackBackend, videoPreferences.engine, 'auto')
restoreSelect(quality, videoPreferences.resolution, '0')
restoreSelect(fpsLimit, videoPreferences.fps, '60')
adaptiveSize.checked = videoPreferences.adaptive === true
bitrateMenu(bitrate, sizeLimit(), Number(fpsLimit.value), 0)
restoreSelect(bitrate, videoPreferences.bitrate, '0')
function saveVideoPreferences() {
  try {
    localStorage.setItem(
      videoPreferenceKey,
      JSON.stringify({
        mode: mode.value,
        engine: playbackBackend.value,
        resolution: quality.value,
        fps: fpsLimit.value,
        bitrate: bitrate.value,
        adaptive: adaptiveSize.checked,
      }),
    )
  } catch {
    /* The active settings still work. */
  }
}
function showTarget(mbps) {
  effectiveMbps = mbps
  const auto = mbps || targetMbps(sizeLimit(), Number(fpsLimit.value))
  bitrate.options[0].text = t('Auto · {0} Mbps', auto)
}
function describeMode() {
  resolution.value = quality.value
  resolution.disabled = quality.disabled = fpsLimit.disabled = mode.value === 'still'
  bitrate.disabled = mode.value === 'jpeg' || mode.value === 'still'
  bitrate.hidden = bitrate.disabled
  playbackBackend.disabled = bitrate.disabled
  playbackBackend.hidden = bitrate.disabled
  document.querySelector('label[for="playback-backend"]').hidden = bitrate.disabled
  adaptiveSize.disabled = bitrate.disabled || Number(bitrate.value) > 0 || sizeLimit() === 720
  $('adaptive-option').hidden = adaptiveSize.disabled
  document.querySelector('label[for="bitrate"]').hidden = bitrate.disabled
  bitrateMenu(bitrate, sizeLimit(), Number(fpsLimit.value), Number(bitrate.value))
  const direct = t('Direct streaming uses encrypted TCP on port {0}.', location.port || '443')
  const hint = {
    direct,
    h265: direct + ' ' + t('The encoder may slightly reduce the image size.'),
    jpeg: t(
      'JPEG supports up to 20 FPS. Choose a lower resolution to use less data. Bitrate settings do not apply.',
    ),
    still: t(
      'Periodically captures full-size screenshots. Choose a direct mode to adjust resolution, bitrate and frame rate.',
    ),
  }[mode.value]
  $('mode-info').textContent = [
    quality.value === 'window' &&
      mode.value !== 'still' &&
      t('Fit matches the resolution to the displayed pixels.'),
    hint,
    bitrate.disabled
      ? ''
      : bitrate.value === '0'
        ? t(
            'Automatic bitrate targets at least {0} Mbps and skips queued frames on slow networks.',
            minAutoMbps,
          )
        : t('Manual bitrate stays fixed.'),
  ]
    .filter(Boolean)
    .join(' ')
}
describeMode()
async function start() {
  if (paused) return
  sound.switching()
  const id = reset(() => t('Connecting to phone…'))
  if (document.hidden) return
  try {
    const data = await (await api('status')).json()
    if (id !== generation) return
    if (playbackBackend.value === 'rtc-stun' && data.publicUdp !== true) {
      playbackBackend.value = 'auto'
      saveVideoPreferences()
      toast(t('Enable Public UDP (STUN) under LAN access on the computer first.'))
    }
    updateDevice(data)
    remote.hidden = false
    login.hide()
    layout.fit()
    if (!data.online) {
      panel.disconnect()
      return reconnect(() => t('Waiting for the computer to reconnect to the shared phone…'))
    }
    panel.connect()
    if (quality.value === 'window' && visibleEdge) {
      windowLimit = windowPreset(visibleEdge, windowLimit)
      describeMode()
    }
    if (mode.value === 'still') return snapshot(id)
    live(mode.value === 'jpeg')
  } catch (e) {
    if (id !== generation) return
    if (remote.hidden) signedOut(e)
    else reconnect(e)
  }
}

function live(jpeg, fallback = false) {
  const format = codec()
  const backend = jpeg || fallback ? 'auto' : playbackBackend.value
  const publicUdp = backend === 'rtc-stun'
  const sessionGeneration = generation
  if (!fallback) clearRtcDiagnostics()
  if (publicUdp) recordRtcDiagnostic('WSS: connecting')
  const failed = (reason) => {
    if (sessionGeneration !== generation) return
    if (publicUdp) {
      recordRtcDiagnostic(t('Public UDP unavailable, switching to WebSocket'))
      reset(() => t('Public UDP unavailable, switching to WebSocket'))
      toast(t('Public UDP unavailable, switching to WebSocket'))
      live(jpeg, true)
    } else unavailable(reason)
  }
  const hevc = format === 'h265'
  let changingSize = false
  function report(data, player) {
    const { bitrate: bits, skipped, rttMs, encoderFps } = data
    if (rttMs !== undefined) {
      link.timing(rttMs)
      return
    }
    if (!Number.isSafeInteger(bits) || bits < 1 || !Number.isSafeInteger(skipped) || skipped < 0) return
    const messages = []
    if (!jpeg && bitrate.value === '0') {
      const ceiling = targetMbps(sizeLimit(), Number(fpsLimit.value))
      const next = Math.min(bits / 1000000, ceiling)
      changingSize =
        adaptiveSize.checked && !adaptiveSize.disabled && next !== (effectiveMbps || ceiling)
      showTarget(next)
      if (effectiveMbps === minAutoMbps && (effectiveMbps < ceiling || skipped)) {
        messages.push(t('At the automatic minimum of {0} Mbps', minAutoMbps))
      } else if (effectiveMbps < ceiling) {
        messages.push(t('Adapting to network speed, up to {0} Mbps', ceiling))
      }
      if (!canvas.hidden) describeLive(videoSize.width, videoSize.height, player)
    }
    if (hevc && encoderFps === 30 && Number(fpsLimit.value) > encoderFps)
      messages.push(t('H.265 temporarily limited to 30 FPS on slow networks'))
    if (skipped) messages.push(t('Skipped frames · {0}', skipped))
    if (skipped >= 16 && !jpeg && Number(bitrate.value) > minAutoMbps) {
      messages.push(t('For smoother video, try automatic bitrate'))
    }
    network.textContent = messages.join(' · ')
    network.hidden = !messages.length
  }

  function resize(width, height) {
    // A size change may precede its keyframe over a slow link. The server
    // can map taps on the still-visible picture for an adaptive resize.
    const mapped =
      changingSize && !canvas.hidden && width > height === videoSize.width > videoSize.height
    changingSize = false
    if (!mapped && (width !== videoSize.width || height !== videoSize.height)) {
      resizing = true
      input.cancel()
    }
  }

  try {
    stream = openStream(
      {
        format,
        jpeg,
        size: sizeLimit(),
        fps: Number(fpsLimit.value),
        adaptive: adaptiveSize.checked && !adaptiveSize.disabled,
        mbps: Number(bitrate.value),
        backend,
        appleMobile,
        webkit: profile.webkit,
        maxEdge: visibleEdge,
      },
      {
        native,
        surfaceHost: screen,
        surfaceBefore: canvas,
        engine: (name) => {
          activeEngine = name
          if (!canvas.hidden && $('state').dataset.mode === 'live') {
            describeLive(videoSize.width, videoSize.height, !native.hidden)
          }
        },
        link,
        rate,
        draw,
        present,
        videoTime: sound.video,
        resize,
        report,
        onSample: paintTintSample,
        diagnostic: publicUdp ? recordRtcDiagnostic : undefined,
        unavailable: failed,
        reconnect: publicUdp ? failed : reconnect,
      },
    )
  } catch (e) {
    failed(e)
  }
}

const input = bindPhoneInput(canvas, {
  ready: () => !resizing && !canvas.hidden && !remote.hidden && !tools.open && !composer.open,
  live: () => !!stream?.open,
  extent: readVideoSize,
  send: (event) => stream?.send(event),
  fallback: action,
  compose: openComposer,
})
const timedTap = bindTimedTap(canvas, $('timed-tap'), {
  ready: () => !paused && !resizing && !canvas.hidden && !remote.hidden && !tools.open && !composer.open,
  revision: () => generation,
  notify: toast,
  live: () => mode.value !== 'still',
  inputActive: () => input.active,
  extent: readVideoSize,
  sendTap: (event, current) =>
    event.op === 'frame_tap' ? action(event, current) : (stream?.tap(event) ?? false),
})
$('timed-tap-tools').onclick = () => {
  tools.close()
  $('timed-tap').click()
}
function applyStreamSettings() {
  if (quality.value === 'window' && visibleEdge) windowLimit = windowPreset(visibleEdge, windowLimit)
  else windowLimit = undefined
  describeMode()
  saveVideoPreferences()
  if (!paused) void start()
}
resolution.onchange = () => {
  quality.value = resolution.value
  applyStreamSettings()
}
for (const select of [mode, playbackBackend, quality, bitrate, fpsLimit, adaptiveSize])
  select.onchange = applyStreamSettings
$('use-avc').onclick = () => {
  mode.value = 'direct'
  applyStreamSettings()
}
for (const b of document.querySelectorAll('[data-key],[data-op]')) {
  b.onclick = () => {
    tools.close()
    if (b.dataset.key === 'wake') panel.release()
    void action(b.dataset.key ? { op: 'key', key: b.dataset.key } : { op: b.dataset.op })
  }
}
for (const b of document.querySelectorAll('[data-close]')) b.onclick = () => b.closest('dialog').close()
const refreshRotation = rotationPanel(
  {
    select: $('rotation'),
    force: $('force-rotation'),
    status: $('rotation-status'),
    apply: $('apply-rotation'),
  },
  async (change) => (await api('rotation', change)).json(),
)
$('more').onclick = $('open-settings').onclick = $('all-settings').onclick = () => layout.showTools()
$('screen-options').onclick = () => layout.showTools(true)
for (const sheet of [tools, composer]) {
  sheet.addEventListener('click', (event) => {
    if (event.target !== sheet) return
    const r = sheet.getBoundingClientRect()
    if (
      event.clientX < r.left ||
      event.clientX > r.right ||
      event.clientY < r.top ||
      event.clientY > r.bottom
    )
      sheet.close()
  })
}

function labelPause() {
  const title = paused ? t('Resume stream') : t('Pause stream')
  $('pause').title = title
  $('pause').setAttribute('aria-label', title)
  $('hold').querySelector('span').textContent = title
  for (const id of ['pause', 'hold'])
    $(id)
      .querySelector('use')
      .setAttribute('href', paused ? '#i-play' : '#i-pause')
  $('resume').hidden = !paused
}
function setPaused(enabled) {
  paused = enabled
  labelPause()
  if (paused) {
    sound.stop()
    reset(() => t('Streaming paused'))
    $('loader').hidden = true
    state('Paused', 'paused')
  }
}
$('pause').onclick =
  $('hold').onclick =
  $('resume').onclick =
    () => {
      tools.close()
      setPaused(!paused)
      if (!paused) void start()
    }
$('retry').onclick =
  $('try-again').onclick =
  $('retry-stream').onclick =
    () => {
      tools.close()
      setPaused(false)
      void start()
    }
$('sign-out').onclick = () => $('logout').click()
// An explicit click uses the authenticated, original-size PNG endpoint.
// No capture is stored on the host or sent to a third party.
$('capture').onclick = async () => {
  const id = generation
  const button = $('capture')
  button.disabled = true
  try {
    const blob = await (await api('frame')).blob()
    if (id !== generation || remote.hidden) return
    if (blob.type !== 'image/png' || !blob.size) throw Error(t("Can't take a screenshot right now"))
    const url = URL.createObjectURL(blob)
    try {
      const a = document.createElement('a')
      a.download = 'AAPhone-' + new Date().toISOString().slice(0, 19).replaceAll(':', '-') + '.png'
      a.href = url
      a.click()
      tools.close()
      toast(t('Screenshot sent to your browser for download'))
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 30000)
    }
  } catch (e) {
    if (id === generation) toast(e.message)
  } finally {
    button.disabled = !panel.connected
  }
}
function openComposer(value = '') {
  $('text').value = value
  $('text').oninput()
  composer.showModal()
  layout.placeComposer()
  $('text').focus()
}
$('type').onclick = $('compose').onclick = () => {
  tools.close()
  input.cancel()
  openComposer()
}
for (const button of document.querySelectorAll('[data-shortcut]')) {
  const name = button.dataset.shortcut
  const target =
    name === 'type' || name === 'capture'
      ? $(name)
      : tools.querySelector(`[data-key="${name}"],[data-op="${name}"]`)
  button.onclick = () => target.click()
}
$('text').onkeydown = (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault()
    if (!e.repeat) $('write').click()
  }
}
$('text').oninput = () => {
  const value = $('text').value
  $('write').disabled = !value || value.length > $('text').maxLength
  $('write').textContent =
    value.length > $('text').maxLength
      ? t('Use 2,000 characters or fewer')
      : needsPaste(value)
        ? t('Paste and replace the phone clipboard')
        : t('Type')
}
const needsPaste = (t) => /[^ -~]/.test(t) || t.includes('%s') || t.length > 1024
$('write').onclick = async () => {
  const text = $('text').value
  if (!text) return
  $('write').disabled = true
  const paste = needsPaste(text)
  const direct = !paste && stream?.open
  if (direct) {
    for (const event of textCommands(text)) stream.send(event)
  }
  if (direct || (await action({ op: 'text', text, paste }))) {
    $('text').value = ''
    composer.close()
  }
  $('write').disabled = false
}
composer.onclose = () => {
  $('text').value = ''
  $('write').textContent = t('Type')
}

document.addEventListener('visibilitychange', () => {
  if (paused) return
  if (document.hidden) {
    sound.stop()
    reset(() => t('Paused'))
  } else if (!login.visible) void start()
})
window.addEventListener('pagehide', () => {
  panel.disconnect()
  sound.stop()
  if (!paused) reset(() => t('Paused'))
})
// Only refresh text and menus. Language changes leave the current input and media sessions alone.
onLanguageChange(() => {
  resolutionMenu(resolution, 'detail')
  describeMode()
  if (effectiveMbps) showTarget(effectiveMbps)
  refreshRotation.relabel()
  labelPause()
  $('state').textContent = t(stateLabel)
  if (composer.open) $('text').oninput()
  if (canvas.hidden) {
    pendingLabels()
  } else {
    quality.title = t('Stream resolution · {0} × {1}', videoSize.width, videoSize.height)
    if ($('state').dataset.mode === 'live')
      describeLive(videoSize.width, videoSize.height, !native.hidden)
    else
      details.textContent =
        (mode.value === 'jpeg' ? 'JPEG' : t('Screenshot')) + ' · ' + $('dimensions').textContent
  }
})

window.addEventListener('pageshow', (e) => {
  if (e.persisted) void start()
})
void start()
