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
import { bindLayout } from './layout.mjs'
import { bindPhoneInput } from './input.mjs'
import { bindDeviceStatus } from './device.mjs'
import { bindSound } from './audio.mjs'

bindTheme('dark')
const $ = (id) => document.getElementById(id)
const canvas = $('display')
const native = $('native-video')
const link = linkStats($('delivery'), $('protocol'), $('rtt'), $('link-details'))
const rate = frameRate($('fps'), $('bandwidth'), link.render)
const details = $('stream-details')
const network = $('network-info')
let effectiveMbps = 0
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
function state(label, mode = 'waiting') {
  $('state').textContent = label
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
})
const backdrop = $('backdrop')
const ambient = $('ambient').getContext('2d')
const alternate = $('ambient-next').getContext('2d')
// Sample only once per fade. All blending is handled by the compositor.
const tintInterval = 680
let nextTint = 0,
  tintTimer
function tint() {
  if (!ambient || !focus || canvas.hidden || resizing || nextTint === Infinity) return
  const wait = nextTint - performance.now()
  if (wait > 0) {
    // Sample the final frame too when the phone stops sending changes.
    tintTimer ??= setTimeout(() => {
      tintTimer = undefined
      tint()
    }, Math.ceil(wait))
    return
  }
  const source = native.hidden ? canvas : native
  if (source === native && (!native.videoWidth || native.readyState < 2)) return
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
  $('state').title = details.textContent + ' · ' + (player ? '原生播放器' : 'WebCodecs')
}
function present(w, h, mode, player = false, frames = 1) {
  rate.tick(frames, player ? native : undefined)
  resizing = false
  if (native.hidden === player) {
    native.hidden = !player
    if (mode === 'live') describeLive(w, h, player)
  }
  if (!w || !h || w > 8192 || h > 8192) throw Error('画面尺寸异常')
  if (canvas.width !== w || canvas.height !== h || canvas.hidden) {
    const adapt =
      mode === 'live' &&
      !canvas.hidden &&
      adaptiveSize.checked &&
      !adaptiveSize.disabled &&
      w > h === canvas.width > canvas.height
    if (!adapt) input.cancel()
    canvas.width = w
    canvas.height = h
    $('dimensions').textContent = w + ' × ' + h
    details.classList.remove('pending')
    if (mode === 'live') {
      describeLive(w, h, player)
    } else {
      details.textContent = (mode === 'jpeg' ? 'JPEG' : '截图') + ' · ' + $('dimensions').textContent
    }
    quality.title = '投屏分辨率 · ' + w + ' × ' + h
    layout.fit()
    if (adapt) input.adapt()
  }
  if (canvas.hidden) {
    $('waiting').hidden = true
    canvas.hidden = false
    monitor(layout.showStats())
    sound.present()
    state({ live: '实时投屏', jpeg: '兼容投屏', still: '截图模式' }[mode], mode)
  }
  if (player) tint()
}
function draw(frame, w, h, mode) {
  present(w, h, mode)
  ctx.drawImage(frame, 0, 0, w, h)
  tint()
}
function reset(message) {
  monitor(false)
  clearTimeout(resizeTimer)
  input.reset()
  $('dimensions').textContent = ''
  details.textContent = message
  details.classList.add('pending')
  if (effectiveMbps) showTarget(0)
  network.hidden = true
  quality.title = '投屏分辨率'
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
  $('hint').textContent = message
  $('waiting').hidden = false
  state('连接中')
  return generation
}

function signedOut(message = '') {
  panel.disconnect()
  sound.stop()
  reset('')
  setPaused(false)
  layout.exit()
  tools.close()
  composer.close()
  $('text').value = ''
  mode.value = 'direct'
  adaptiveSize.checked = false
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
    link.route('截图')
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
    if (id === generation) reconnect(e.message)
    return
  }
  if (id === generation) retryTimer = setTimeout(() => snapshot(id), 420)
}
function reconnect(text) {
  sound.stop()
  const id = reset(text)
  state('等待重连')
  retryTimer = setTimeout(() => {
    if (id === generation) start()
  }, 3000)
}
function unavailable(reason) {
  sound.stop()
  reset(reason)
  state('投屏暂停', 'error')
  $('loader').hidden = true
  $('use-avc').hidden = mode.value !== 'h265'
  $('recovery').hidden = false
}

const mode = $('stream-mode')
const fpsLimit = $('fps-limit')
const bitrate = $('bitrate')
const adaptiveSize = $('adaptive-size')
const codec = () => (mode.value === 'h265' ? 'h265' : 'h264')
// Start every visit in direct mode, even if the browser restored form fields.
mode.value = 'direct'
adaptiveSize.checked = false
function showTarget(mbps) {
  effectiveMbps = mbps
  const auto = mbps || targetMbps(sizeLimit(), Number(fpsLimit.value))
  bitrate.options[0].text = '自动 · ' + auto + ' Mbps'
}
function describeMode() {
  resolution.value = quality.value
  resolution.disabled = quality.disabled = fpsLimit.disabled = mode.value === 'still'
  bitrate.disabled = mode.value === 'jpeg' || mode.value === 'still'
  bitrate.hidden = bitrate.disabled
  adaptiveSize.disabled = bitrate.disabled || Number(bitrate.value) > 0 || sizeLimit() === 720
  $('adaptive-option').hidden = adaptiveSize.disabled
  document.querySelector('label[for="bitrate"]').hidden = bitrate.disabled
  bitrateMenu(bitrate, sizeLimit(), Number(fpsLimit.value), Number(bitrate.value))
  const direct = '直传使用加密连接 TCP ' + (location.port || '443') + '。'
  const hint = {
    direct,
    h265: direct + '编码器可能会略微缩小画面尺寸。',
    jpeg: '可调整分辨率。电脑逐帧转为 JPEG，不使用视频码率，最多 20 FPS。',
    still: '定时获取原始尺寸的手机截图。切换到直传模式可调整分辨率、码率和帧率。',
  }[mode.value]
  $('mode-info').textContent =
    (quality.value === 'window' && mode.value !== 'still' ? '随窗口按画面实际像素选择分辨率。' : '') +
    hint +
    (bitrate.disabled
      ? ''
      : bitrate.value === '0'
        ? '自动码率最低 ' + minAutoMbps + ' Mbps，带宽不足时跳过积压帧。'
        : '手动码率保持固定。')
}
describeMode()
async function start() {
  if (paused) return
  sound.switching()
  const id = reset('正在连接手机…')
  if (document.hidden) return
  try {
    const data = await (await api('status')).json()
    if (id !== generation) return
    updateDevice(data)
    remote.hidden = false
    login.hide()
    layout.fit()
    if (!data.online) {
      panel.disconnect()
      return reconnect('等待电脑重新连接已分享的手机…')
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
    if (remote.hidden) signedOut(e.message)
    else reconnect(e.message)
  }
}

function live(jpeg) {
  const format = codec()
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
        messages.push('已到自动下限 ' + minAutoMbps + ' Mbps')
      } else if (effectiveMbps < ceiling) {
        messages.push('弱网调节中，上限 ' + ceiling + ' Mbps')
      }
      if (!canvas.hidden) describeLive(canvas.width, canvas.height, player)
    }
    if (hevc && encoderFps === 30 && Number(fpsLimit.value) > encoderFps)
      messages.push('弱网下 H.265 暂限 30 FPS')
    if (skipped) messages.push('转发时已跳过 ' + skipped + ' 帧')
    if (skipped >= 16 && !jpeg && Number(bitrate.value) > minAutoMbps) {
      messages.push('如仍卡顿，建议改用自动码率')
    }
    network.textContent = messages.join(' · ')
    network.hidden = !messages.length
  }

  function resize(width, height) {
    // A size change may precede its keyframe over a slow link. The server
    // can map taps on the still-visible picture for an adaptive resize.
    const mapped = changingSize && !canvas.hidden && width > height === canvas.width > canvas.height
    changingSize = false
    if (!mapped && (width !== canvas.width || height !== canvas.height)) {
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
      },
      {
        native,
        link,
        rate,
        draw,
        present,
        videoTime: sound.video,
        resize,
        report,
        unavailable,
        reconnect,
      },
    )
  } catch (e) {
    unavailable(e.message)
  }
}

const input = bindPhoneInput(canvas, {
  ready: () => !resizing && !canvas.hidden && !remote.hidden && !tools.open && !composer.open,
  live: () => !!stream?.open,
  send: (event) => stream?.send(event),
  fallback: action,
  compose: openComposer,
})
function applyStreamSettings() {
  if (quality.value === 'window' && visibleEdge) windowLimit = windowPreset(visibleEdge, windowLimit)
  else windowLimit = undefined
  describeMode()
  if (!paused) void start()
}
resolution.onchange = () => {
  quality.value = resolution.value
  applyStreamSettings()
}
for (const select of [mode, quality, bitrate, fpsLimit, adaptiveSize])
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

function setPaused(enabled) {
  paused = enabled
  const title = paused ? '恢复投屏' : '暂停投屏'
  $('pause').title = title
  $('pause').setAttribute('aria-label', title)
  $('hold').querySelector('span').textContent = title
  for (const id of ['pause', 'hold'])
    $(id)
      .querySelector('use')
      .setAttribute('href', paused ? '#i-play' : '#i-pause')
  $('resume').hidden = !paused
  if (paused) {
    sound.stop()
    reset('投屏已暂停')
    $('loader').hidden = true
    state('已暂停', 'paused')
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
    if (blob.type !== 'image/png' || !blob.size) throw Error('暂时无法截图')
    const url = URL.createObjectURL(blob)
    try {
      const a = document.createElement('a')
      a.download = 'AAPhone-' + new Date().toISOString().slice(0, 19).replaceAll(':', '-') + '.png'
      a.href = url
      a.click()
      tools.close()
      toast('截图已交给浏览器下载')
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
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) {
    e.preventDefault()
    $('write').click()
  }
}
$('text').oninput = () => {
  const t = $('text').value
  $('write').disabled = !t || t.length > $('text').maxLength
  $('write').textContent =
    t.length > $('text').maxLength
      ? '请缩短到 2000 个字符以内'
      : needsPaste(t)
        ? '粘贴并替换手机剪贴板'
        : '输入'
}
const needsPaste = (t) => /[^ -~]/.test(t) || t.includes('%s') || t.length > 1024
$('write').onclick = async () => {
  const text = $('text').value
  if (!text) return
  $('write').disabled = true
  if (await action({ op: 'text', text, paste: needsPaste(text) })) {
    $('text').value = ''
    composer.close()
  }
  $('write').disabled = false
}
composer.onclose = () => {
  $('text').value = ''
  $('write').textContent = '输入'
}

document.addEventListener('visibilitychange', () => {
  if (paused) return
  if (document.hidden) {
    sound.stop()
    reset('已暂停')
  } else if (!login.visible) void start()
})
window.addEventListener('pagehide', () => {
  panel.disconnect()
  sound.stop()
  if (!paused) reset('已暂停')
})
window.addEventListener('pageshow', (e) => {
  if (e.persisted) void start()
})
void start()
