import {
  bindTheme,
  resolutionMenu,
  windowPreset,
  bitrateMenu,
  frameRate,
  linkStats,
  minAutoMbps,
  rotationPanel,
  screenPreference,
  streamSummary,
  targetMbps,
} from './display.mjs'
import {
  configuration,
  DecodeQueue,
  mediaSource,
  playVideo,
  videoChunk,
  videoTimestamp,
} from './mse.mjs'
import { bindLayout } from './layout.mjs'
import { bindPhoneInput } from './input.mjs'
import { resourcePanel, watchResources } from './resources.mjs'
import { bindSound } from './audio.mjs'

bindTheme('dark')
const $ = (id) => document.getElementById(id)
const canvas = $('display')
const native = $('native-video')
const link = linkStats($('delivery'), $('protocol'), $('rtt'), $('link-details'))
const rate = frameRate($('fps'), $('bandwidth'), link.render)
const details = $('stream-details')
const network = $('network-info')
let lastOverview = -Infinity
const fields = ['transport', 'android', 'device-size']
function updateDevice(data) {
  const online = !!data?.online
  $('connection').classList.toggle('online', online)
  $('connection-label').textContent = online ? '已连接' : '等待重连'
  document.querySelector('#summary .device').classList.toggle('online', online)
  $('device').textContent = $('compact-device').textContent = data?.model || 'Android'
  $('device').title = $('device').textContent
  for (const button of document.querySelectorAll(
    '[data-shortcut],[data-key],[data-op],#compose,#type,#capture',
  ))
    button.disabled = !online
  if (!online) {
    lastOverview = -Infinity
    for (const id of fields) $(id).textContent = '—'
    $('battery').querySelector('span').textContent = '—'
    $('battery').querySelector('svg').setAttribute('hidden', '')
    return
  }
  $('transport').textContent = { usb: 'USB', wireless: '无线调试' }[data.transport] ?? '局域网'
  const info = data.overview
  if (!info) return
  lastOverview = performance.now()
  $('android').textContent = info.android ? 'Android ' + info.android : '—'
  $('device-size').textContent = info.width && info.height ? info.width + ' × ' + info.height : '—'
  const battery = $('battery')
  battery.querySelector('span').textContent = info.battery == null ? '—' : info.battery + '%'
  battery.querySelector('svg').toggleAttribute('hidden', info.battery == null)
  battery
    .querySelector('use')
    .setAttribute('href', '#i-' + (info.charging ? 'charging' : info.battery < 20 ? 'low' : 'battery'))
  battery.title = info.charging ? '充电中' : ''
}
async function statusWithDetails(manual = false) {
  const id = generation
  const overview = manual || performance.now() - lastOverview >= 15000
  const query = manual ? 'overview=true' : 'resources=true' + (overview ? '&overview=true' : '')
  const data = await (await api('status?' + query)).json()
  if (id !== generation || remote.hidden || !layout.showStats()) return null
  if (overview) {
    if (!data.overview) lastOverview = performance.now()
    updateDevice(data)
  }
  if (manual)
    toast(!data.online ? '手机已断开' : data.overview ? '设备信息已刷新' : '暂时无法读取设备信息')
  return data.online ? data.resources : null
}
const monitor = watchResources(resourcePanel($('resources')), statusWithDetails)
$('refresh').onclick = async () => {
  const b = $('refresh')
  b.disabled = true
  b.classList.add('busy')
  try {
    await statusWithDetails(true)
  } catch (e) {
    if (!remote.hidden) toast(e.message)
  } finally {
    b.disabled = false
    b.classList.remove('busy')
  }
}
let effectiveMbps = 0
const quality = $('quality')
const resolution = $('resolution')
resolutionMenu(quality)
resolutionMenu(resolution, 'detail')
let resizing = false
const ctx = canvas.getContext('2d', { alpha: false })
const login = $('login'),
  remote = $('remote'),
  tools = $('tools'),
  composer = $('composer')
let generation = 0,
  ws,
  decoder,
  streamTimer,
  heartbeat,
  toastTimeout
let focus = false,
  pending = Promise.resolve()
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
const screen = screenPreference(toast)
screen.bind($('login-screen'), $('connect-screen'))
let phoneSession
let displaySocket
function releaseDisplay() {
  displaySocket?.close()
  displaySocket = undefined
}
function disconnectPhone() {
  phoneSession = undefined
  releaseDisplay()
}
// Keep the panel independent of video retries, transport changes and encoder switches.
function connectPhone() {
  if (phoneSession) return
  const session = Symbol()
  phoneSession = session
  // A codec fallback resets the video generation, not the phone connection.
  if (screen.value === 'wake')
    return void action({ op: 'key', key: 'wake' }, () => phoneSession === session)
  if (screen.value !== 'off') return
  try {
    const socket = new WebSocket('wss://' + location.host + '/api/display-off')
    displaySocket = socket
    let ready = false
    socket.onmessage = ({ data }) => {
      if (data === 'ready') ready = true
    }
    const timer = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) socket.send('keepalive')
    }, 5000)
    socket.onclose = () => {
      clearInterval(timer)
      if (socket !== displaySocket) return
      displaySocket = undefined
      if (ready) phoneSession = undefined
      toast(ready ? '实体屏控制已断开，请检查手机屏幕' : '无法关闭实体屏，请检查手机屏幕')
    }
  } catch {
    toast('无法关闭实体屏，请检查手机屏幕')
  }
}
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
    if (id !== generation || canvas.hidden || !ws) return
    await pending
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
  if (streamTimer !== undefined) {
    clearTimeout(streamTimer)
    streamTimer = undefined
  }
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
function closeDecoder() {
  if (decoder && decoder.state !== 'closed') decoder.close()
  decoder = undefined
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
  clearTimeout(streamTimer)
  clearInterval(heartbeat)
  if (ws) {
    ws.onclose = null
    ws.close()
    ws = undefined
  }
  closeDecoder()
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

const loginForm = $('login-form')
const password = $('password')
const showPassword = $('show-password')
const remember = $('remember')
const connect = $('connect')
function revealPassword(show) {
  if (show === (password.type === 'text')) return
  const label = show ? '隐藏' : '显示'
  password.type = show ? 'text' : 'password'
  showPassword.textContent = label
  showPassword.setAttribute('aria-label', label + '密码')
}
function hideLogin(submitted = false) {
  if (!loginForm.isConnected) return
  login.hidden = true
  // Signal a completed sign-in to password managers before clearing the detached fields.
  loginForm.remove()
  if (submitted) {
    try {
      history.replaceState(history.state, '')
    } catch {
      // A web view may restrict the History API. The session is already active.
    }
  }
  password.value = ''
  remember.checked = false
}
function signedOut(message = '') {
  disconnectPhone()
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
  // An initial 401 or a failed attempt must not erase a password already filled in.
  if (!loginForm.isConnected) login.append(loginForm)
  revealPassword(false)
  updateDevice(null)
  remote.hidden = true
  login.hidden = false
  $('error').textContent = message
  $('error').hidden = !message
}
async function api(path, body) {
  const id = generation
  const options = { credentials: 'same-origin', cache: 'no-store', headers: { 'x-aaphone': '1' } }
  if (body !== undefined) {
    options.method = 'POST'
    options.headers['Content-Type'] = 'application/json'
    options.body = JSON.stringify(body)
  }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 15000)
  try {
    const result = await fetch('/api/' + path, { ...options, signal: ctrl.signal })
    if (result.status === 401) {
      if (path !== 'login' && id === generation) signedOut()
      throw Error(path === 'login' ? '访问密码不正确，请重试。' : '登录已过期，请重新连接。')
    }
    if (result.status === 429)
      throw Error(path === 'login' ? '尝试过多，请稍后再试。' : '设备繁忙，请稍后再试。')
    if (result.status === 409) throw Error('分享的手机已断开或已切换。')
    if (result.status === 422) throw Error('操作未确认，请检查屏幕或输入框。')
    if (!result.ok) throw Error('暂时无法连接，请检查电脑端。')
    return result
  } catch (e) {
    if (e.name === 'AbortError' || e instanceof TypeError)
      throw Error('连接中断，请检查电脑与局域网。', { cause: e })
    throw e
  } finally {
    clearTimeout(timer)
  }
}
showPassword.onclick = () => revealPassword(password.type === 'password')
loginForm.onsubmit = async (e) => {
  e.preventDefault()
  if (login.hidden || connect.disabled) return
  sound.unlock()
  revealPassword(false)
  connect.disabled = true
  try {
    await api('login', { password: password.value, remember: remember.checked })
    hideLogin(true)
    await start()
  } catch (e) {
    signedOut(e.message)
  } finally {
    connect.disabled = false
  }
}
$('logout').onclick = async () => {
  try {
    await api('logout', {})
    signedOut()
  } catch (e) {
    toast(e.message)
  }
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
  if (id === generation) streamTimer = setTimeout(() => snapshot(id), 420)
}
function reconnect(text) {
  sound.stop()
  const id = reset(text)
  state('等待重连')
  streamTimer = setTimeout(() => {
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
const codecName = () => (codec() === 'h265' ? 'H.265' : 'H.264')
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
    hideLogin()
    layout.fit()
    if (!data.online) {
      disconnectPhone()
      return reconnect('等待电脑重新连接已分享的手机…')
    }
    connectPhone()
    if (quality.value === 'window' && visibleEdge) {
      windowLimit = windowPreset(visibleEdge, windowLimit)
      describeMode()
    }
    if (mode.value === 'still') return snapshot(id)
    const jpeg = mode.value === 'jpeg'
    const player = typeof VideoDecoder !== 'function'
    if (!jpeg && player && !mediaSource())
      return unavailable('此浏览器不支持 ' + codecName() + ' 直传。请手动选择其他传输模式。')
    live(id, jpeg, player)
  } catch (e) {
    if (id !== generation) return
    if (remote.hidden) signedOut(e.message)
    else reconnect(e.message)
  }
}

function live(id, jpeg, player) {
  const format = codec()
  const hevc = format === 'h265'
  const name = codecName()
  let config,
    width,
    height,
    needKey = true
  let rendering = false,
    queued
  const fps = Number(fpsLimit.value)
  const queue = new DecodeQueue(fps, Math.max(3, Math.ceil(fps * 0.08)))
  // A decoder with a single frame in flight can output a steady 60 FPS
  // while always trailing the newest packet. Suppress only bursts closer
  // than half the requested frame interval. Always draw the final frame.
  const burstInterval = 500 / fps
  let newestTimestamp = 0
  let lastDraw = -Infinity
  let changingSize = false
  function report(data) {
    const { bitrate: bits, skipped, rttMs, encoderFps } = JSON.parse(data)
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
  function resync() {
    needKey = true
    if (ws?.readyState === WebSocket.OPEN) ws.send('sync')
    clearTimeout(streamTimer)
    streamTimer = setTimeout(() => fail('等待关键帧超时'), 10000)
  }
  function fail(message) {
    if (generation === id) unavailable(message + '。请重试或在设置里更改传输模式。')
  }
  async function imagePacket(bytes) {
    if (rendering) {
      queued = bytes
      return
    }
    rendering = true
    let image, url
    try {
      const blob = new Blob([bytes], { type: 'image/jpeg' })
      if (typeof createImageBitmap === 'function') image = await createImageBitmap(blob)
      else {
        url = URL.createObjectURL(blob)
        image = new Image()
        image.src = url
        await image.decode()
      }
      if (id !== generation) return
      draw(image, image.width, image.height, 'jpeg')
    } catch {
      fail('JPEG 画面无法解码')
    } finally {
      image?.close?.()
      if (url) URL.revokeObjectURL(url)
      rendering = false
      if (queued && id === generation) {
        const latest = queued
        queued = undefined
        void imagePacket(latest)
      }
    }
  }
  function decoderFailed() {
    if (id !== generation) return
    // Both decoders use the same byte stream. Retain the socket, audio,
    // rate controller and Android capture when switching to MSE.
    if (!player && config && mediaSource()) {
      const waiting = needKey
      player = true
      try {
        configure(config)
        if (!waiting) resync()
        return
      } catch {
        // A browser can support MediaSource but reject this codec/profile.
      }
    }
    fail('浏览器未能解码 ' + name)
  }
  function configure(bytes) {
    config = undefined
    const params = configuration(bytes, format)
    closeDecoder()
    config = bytes
    needKey = true
    if (player) {
      decoder = playVideo(
        native,
        params,
        width,
        height,
        Number(fpsLimit.value),
        (w, h, frames) => {
          if (id === generation) present(w, h, 'live', true, frames)
        },
        fail,
      )
      return
    }
    queue.reset(bytes.byteLength)
    const current = new VideoDecoder({
      output(frame) {
        try {
          if (id !== generation || decoder !== current) return
          queue.output(current.decodeQueueSize)
          if (newestTimestamp - frame.timestamp > 100000) return
          const now = performance.now()
          if (frame.timestamp < newestTimestamp && now - lastDraw < burstInterval) return
          draw(frame, frame.displayWidth, frame.displayHeight, 'live')
          sound.video(frame.timestamp)
          lastDraw = now
        } finally {
          frame.close()
        }
      },
      error() {
        if (decoder === current) decoderFailed()
      },
    })
    decoder = current
    current.configure({
      codec: params.codec,
      codedWidth: width,
      codedHeight: height,
      optimizeForLatency: true,
    })
  }
  function packet(data) {
    const header = new DataView(data)
    const flags = header.getUint8(0)
    if (flags & 0x80) {
      width = header.getUint32(4)
      height = header.getUint32(8)
      // A size change may precede its keyframe over a slow link. The server
      // can map taps on the still-visible picture for an adaptive resize.
      const mapped = changingSize && !canvas.hidden && width > height === canvas.width > canvas.height
      changingSize = false
      if (!mapped && (width !== canvas.width || height !== canvas.height)) {
        resizing = true
        input.cancel()
      }
      config = undefined
      needKey = true
      closeDecoder()
      clearTimeout(streamTimer)
      streamTimer = setTimeout(() => fail('未收到新画面'), 10000)
      return
    }
    const bytes = new Uint8Array(data, 12)
    if (flags & 0x40) return configure(bytes)
    const key = !!(flags & 0x20)
    if (!config || (!key && needKey)) return
    const timestamp = videoTimestamp(header)
    needKey = false
    if (player) {
      if (decoder.push(bytes, key, timestamp) === false) resync()
      return
    }
    if (decoder && queue.full(decoder.decodeQueueSize, bytes.byteLength)) {
      closeDecoder()
      if (!key) return resync()
    }
    if (!decoder) {
      configure(config)
      needKey = false
    }
    newestTimestamp = timestamp
    decoder.decode(new EncodedVideoChunk(videoChunk(config, bytes, key, timestamp)))
  }
  try {
    const params = new URLSearchParams({ size: String(sizeLimit()), fps: fpsLimit.value })
    if (jpeg) params.set('jpeg', '1')
    if (adaptiveSize.checked && !adaptiveSize.disabled) params.set('adaptive', '1')
    if (hevc) params.set('codec', format)
    if (!jpeg && bitrate.value !== '0') params.set('mbps', bitrate.value)
    const socket = new WebSocket('wss://' + location.host + '/api/stream?' + params)
    ws = socket
    socket.onopen = () => {
      if (id === generation) link.route(jpeg ? 'JPEG' : '直传')
    }
    socket.binaryType = 'arraybuffer'
    heartbeat = setInterval(() => {
      if (socket.readyState === 1) socket.send('keepalive')
    }, 18000)
    streamTimer = setTimeout(() => fail('等待投屏超时'), 10000)
    socket.onclose = () => {
      if (id !== generation) return
      if (canvas.hidden) fail(hevc ? '手机未能启动 H.265 投屏' : '投屏连接失败')
      else reconnect('正在重新连接投屏…')
    }
    socket.onmessage = ({ data }) => {
      if (id !== generation) return
      if (data === 'unavailable') return fail('手机未能启动 ' + name + ' 编码')
      if (typeof data === 'string') {
        try {
          report(data)
        } catch {
          fail('投屏状态异常')
        }
        return
      }
      if (!(data instanceof ArrayBuffer) || data.byteLength < 12) return fail('视频数据异常')
      rate.received(jpeg ? data.byteLength : data.byteLength - 12)
      if (jpeg) return void imagePacket(data)
      try {
        packet(data)
      } catch {
        decoderFailed()
      }
    }
  } catch {
    fail('无法建立投屏连接')
  }
}

// Send once, in order. A failed input can have reached Android; never replay it.
function action(data, isCurrent) {
  const id = generation
  const active = isCurrent ?? (() => id === generation)
  pending = pending.then(async () => {
    if (!active() || remote.hidden) return false
    try {
      await api('input', data)
      return true
    } catch (e) {
      if (active()) toast(e.message)
      return false
    }
  })
  return pending
}
const input = bindPhoneInput(canvas, {
  ready: () => !resizing && !canvas.hidden && !remote.hidden && !tools.open && !composer.open,
  live: () => ws?.readyState === WebSocket.OPEN,
  send: (event) => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event))
  },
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
    if (b.dataset.key === 'wake') releaseDisplay()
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
    button.disabled = !phoneSession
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
  if (document.hidden) revealPassword(false)
  if (paused) return
  if (document.hidden) {
    sound.stop()
    reset('已暂停')
  } else if (login.hidden) void start()
})
window.addEventListener('pagehide', () => {
  password.value = ''
  disconnectPhone()
  sound.stop()
  if (!paused) reset('已暂停')
})
window.addEventListener('pageshow', (e) => {
  if (e.persisted) void start()
})
void start()
