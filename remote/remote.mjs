import { receiveRtc, offersHevc } from './rtc.mjs'
import {
  bitrateMenu,
  frameRate,
  linkStats,
  minAutoMbps,
  rotationPanel,
  streamSummary,
  targetMbps,
} from './display.mjs'
import { configuration, mediaSource, playVideo } from './mse.mjs'
import { bindPhoneInput } from './input.mjs'
import { bindSound } from './audio.mjs'

const $ = (id) => document.getElementById(id)
const canvas = $('display')
const native = $('native-video')
const link = linkStats($('delivery'), $('protocol'), $('rtt'), $('loss'), $('link-details'))
const rate = frameRate($('fps'), $('bandwidth'), link.render)
const details = $('stream-details')
const network = $('network-info')
const routeInfo = $('route-info')
let effectiveMbps = 0
const quality = $('quality')
const resolution = $('resolution')
// The toolbar and settings dialog share the same long-edge limits.
for (const { value, text } of quality.options) {
  resolution.add(new Option(value === '0' ? text : '最长边 ' + value + ' px', value))
}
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
}
const sound = bindSound({
  select: $('audio-output'),
  info: $('audio-info'),
  retry: $('audio-retry'),
  shortcut: $('sound'),
  toast,
})
// Some iOS Home Screen launches report 100dvh shorter than the area the
// document can actually paint. Use the large viewport only in standalone
// mode, keeping the lower edge reachable for Android gestures.
const installed = navigator.standalone || matchMedia('(display-mode: standalone)').matches
const view = $('view')
const screenBox = $('screen')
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

function fit() {
  if (!canvas.width || !canvas.height || remote.hidden) return
  const aspect = canvas.width / canvas.height
  const padding = getComputedStyle(remote)
  const w = remote.clientWidth - parseFloat(padding.paddingLeft) - parseFloat(padding.paddingRight)
  const h = remote.clientHeight - parseFloat(padding.paddingTop) - parseFloat(padding.paddingBottom)
  // Pick the layout that fits the largest complete picture inside the
  // safe area. The horizontal toolbar and compact rail are both 44px.
  const rail = parseFloat(padding.getPropertyValue('--rail'))
  const gap = w - h * aspect
  const aside = focus && h >= 265 && w - rail >= (h - rail) * aspect
  const compact = aside && gap < 190
  // Use the existing letterbox first. Only shift the picture by the part
  // of the rail that would otherwise cover the right edge.
  const reserve = compact ? Math.max(0, Math.min(rail, 2 * rail - gap)) : 0
  remote.classList.toggle('aside', aside)
  remote.classList.toggle('compact', compact)
  remote.style.setProperty('--reserve', reserve + 'px')
  const area = view.getBoundingClientRect()
  const width = Math.max(1, Math.min(area.width, area.height * aspect))
  screenBox.style.width = width + 'px'
  screenBox.style.height = width / aspect + 'px'
}
let layoutFrame
function viewportChanged() {
  cancelAnimationFrame(layoutFrame)
  layoutFrame = requestAnimationFrame(() => {
    if (installed) {
      const available = window.innerHeight
      const large = document.documentElement.getBoundingClientRect().height
      const reachable = large > available && document.elementFromPoint(window.innerWidth / 2, large - 1)
      remote.style.setProperty('--app-height', (reachable ? large : available) + 'px')
    }
    fit()
  })
}
document.documentElement.classList.toggle('installed', !!installed)
new ResizeObserver(fit).observe(view)
window.addEventListener('resize', viewportChanged)
window.addEventListener('pageshow', viewportChanged)
window.visualViewport?.addEventListener('resize', viewportChanged)
viewportChanged()
function describeLive(w, h, player) {
  details.textContent = streamSummary(
    codec(),
    w,
    h,
    Number(quality.value),
    Number(fpsLimit.value),
    Number(bitrate.value) || effectiveMbps,
  )
  if (isRtc()) {
    details.textContent = 'WebRTC · ' + details.textContent
    $('state').title = details.textContent + (routeInfo.hidden ? '' : ' · ' + routeInfo.textContent)
  } else $('state').title = details.textContent + ' · ' + (player ? '原生播放器' : 'WebCodecs')
}
function present(w, h, mode, player = false, frames = 1) {
  if (streamTimer !== undefined) {
    clearTimeout(streamTimer)
    streamTimer = undefined
  }
  rate.tick(frames, player ? native : undefined)
  resizing = false
  if (native.hidden === player) native.hidden = !player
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
    fit()
    if (adapt) input.adapt()
  }
  if (canvas.hidden) {
    $('waiting').hidden = true
    canvas.hidden = false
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
  input.reset()
  $('dimensions').textContent = ''
  details.textContent = message
  details.classList.add('pending')
  if (effectiveMbps) showTarget(0)
  network.hidden = true
  routeInfo.hidden = true
  routeInfo.textContent = ''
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
function signedOut(message = '') {
  sound.stop()
  reset('')
  if (focus) exitFocus()
  tools.close()
  composer.close()
  $('text').value = ''
  $('password').value = ''
  if (!message) $('remember').checked = false
  mode.value = 'direct'
  transport.value = 'auto'
  fallback = ''
  adaptiveSize.checked = false
  describeMode()
  $('password').type = 'password'
  $('show-password').textContent = '显示'
  $('device').textContent = 'Android'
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
$('show-password').onclick = () => {
  const show = $('password').type === 'password'
  $('password').type = show ? 'text' : 'password'
  $('show-password').textContent = show ? '隐藏' : '显示'
}
$('login-form').onsubmit = async (e) => {
  e.preventDefault()
  if ($('connect').disabled) return
  sound.unlock()
  $('connect').disabled = true
  try {
    await api('login', { password: $('password').value, remember: $('remember').checked })
    $('password').value = ''
    login.hidden = true
    await start()
  } catch (e) {
    signedOut(e.message)
  } finally {
    $('connect').disabled = false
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
    link.route('截图', 'tcp')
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
  $('use-avc').hidden = mode.value !== 'h265' && !isRtc()
  $('use-avc').textContent = isRtc() ? '切回 H.264 直传' : '切回 H.264'
  $('recovery').hidden = false
}

const mode = $('stream-mode')
const transport = $('rtc-transport')
let fallback = ''
const fpsLimit = $('fps-limit')
const bitrate = $('bitrate')
const adaptiveSize = $('adaptive-size')
const isRtc = () => mode.value === 'rtc' || mode.value === 'rtc-hevc'
const hevcRtcOption = mode.querySelector('option[value="rtc-hevc"]')
if (offersHevc()) hevcRtcOption.disabled = false
else hevcRtcOption.textContent = 'WebRTC · H.265（不可用）'
const codec = () => (mode.value === 'h265' || mode.value === 'rtc-hevc' ? 'h265' : 'h264')
const codecName = () => (codec() === 'h265' ? 'H.265' : 'H.264')
// Start every visit in direct mode, even if the browser restored form fields.
mode.value = 'direct'
transport.value = 'auto'
adaptiveSize.checked = false
function showTarget(mbps) {
  effectiveMbps = mbps
  const auto = mbps || targetMbps(Number(quality.value), Number(fpsLimit.value))
  bitrate.options[0].text = '自动 · ' + auto + ' Mbps'
}
function describeMode() {
  transport.hidden = $('tools').querySelector('label[for="rtc-transport"]').hidden = !isRtc()
  resolution.value = quality.value
  resolution.disabled = quality.disabled = fpsLimit.disabled = mode.value === 'still'
  bitrate.disabled = mode.value === 'jpeg' || mode.value === 'still'
  bitrate.hidden = bitrate.disabled
  adaptiveSize.disabled = bitrate.disabled || Number(bitrate.value) > 0 || quality.value === '720'
  $('adaptive-option').hidden = adaptiveSize.disabled
  $('tools').querySelector('label[for="bitrate"]').hidden = bitrate.disabled
  bitrateMenu(bitrate, Number(quality.value), Number(fpsLimit.value), Number(bitrate.value))
  const hint = {
    direct: '直传使用加密连接 TCP 8843。',
    h265: '直传使用加密连接 TCP 8843。编码器可能会略微缩小画面尺寸。',
    rtc: {
      auto: '优先使用 UDP 8844–8847，也可走 TCP 8843。网络不通时改用同编码直传。',
      tcp: '通过 TCP 8843 连接，不使用 UDP。若浏览器无法建立连接，将改用同编码直传。',
      udp: '仅尝试 UDP 8844–8847。通过 VPN 访问时，建议选择自动或 TCP。',
    }[transport.value],
    jpeg: '可调整分辨率。电脑逐帧转为 JPEG，不使用视频码率，最多 20 FPS。',
    still: '定时获取原始尺寸的手机截图。切换到直传模式可调整分辨率、码率和帧率。',
  }[isRtc() ? 'rtc' : mode.value]
  $('mode-info').textContent =
    hint +
    (bitrate.disabled
      ? ''
      : bitrate.value === '0'
        ? '自动码率最低 ' + minAutoMbps + ' Mbps，带宽不足时跳过积压帧。'
        : '手动码率保持固定。')
}
describeMode()
async function start(usePlayer = false) {
  sound.switching()
  const id = reset('正在连接手机…')
  if (document.hidden) return
  try {
    const data = await (await api('status')).json()
    if (id !== generation) return
    $('device').textContent = data.model
    remote.hidden = false
    login.hidden = true
    if (!data.online) return reconnect('等待电脑重新连接已分享的手机…')
    if (mode.value === 'still') return snapshot(id)
    const jpeg = mode.value === 'jpeg'
    const rtc = isRtc()
    if (rtc && typeof RTCPeerConnection !== 'function')
      return unavailable('此浏览器不支持 WebRTC。请切回 H.264 直传。')
    const player = rtc || usePlayer || typeof VideoDecoder !== 'function'
    if (!rtc && !jpeg && player && !mediaSource())
      return unavailable('此浏览器不支持 ' + codecName() + ' 直传。请手动选择其他传输模式。')
    live(id, jpeg, player)
  } catch (e) {
    if (id !== generation) return
    if (remote.hidden) signedOut(e.message)
    else reconnect(e.message)
  }
}

function live(id, jpeg, player) {
  const rtc = isRtc()
  const format = codec()
  const hevc = format === 'h265'
  const name = codecName()
  if (fallback && !rtc && !jpeg) {
    routeInfo.textContent = fallback
    routeInfo.hidden = false
  }
  let config,
    width,
    height,
    needKey = true
  let rendering = false,
    queued
  const fps = Number(fpsLimit.value)
  const maxPending = Math.max(3, Math.ceil(fps * 0.08))
  // A decoder with a single frame in flight can output a steady 60 FPS
  // while always trailing the newest packet. Suppress only bursts closer
  // than half the requested frame interval. Always draw the final frame.
  const burstInterval = 500 / fps
  let newestTimestamp = 0
  let lastDraw = -Infinity
  let changingSize = false
  function report(data) {
    const { bitrate: bits, skipped, transport: path, rttMs, encoderFps } = JSON.parse(data)
    if (rttMs !== undefined) {
      link.timing(rttMs)
      return
    }
    if (rtc && (path === 'tcp' || path === 'udp')) {
      decoder.transport(path)
      link.route('WebRTC', path)
      routeInfo.textContent = path === 'tcp' ? '视频通道 · TCP 8843' : '视频通道 · UDP'
      routeInfo.hidden = false
      if (!canvas.hidden) describeLive(canvas.width, canvas.height, player)
      return
    }
    if (!Number.isSafeInteger(bits) || bits < 1 || !Number.isSafeInteger(skipped) || skipped < 0) return
    const messages = []
    if (!jpeg && bitrate.value === '0') {
      const ceiling = targetMbps(Number(quality.value), Number(fpsLimit.value))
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
  function rtcError(message) {
    if (id !== generation) return
    if (canvas.hidden) fail(message)
    else reconnect('WebRTC 连接中断，正在重新连接…')
  }
  function unreachable() {
    if (id !== generation) return
    if (!canvas.hidden) return reconnect('WebRTC 连接中断，正在重新连接…')
    if (transport.value === 'udp') return fail('UDP 未接通，请在网络路径中选择「TCP · 适合 VPN」')
    if (typeof VideoDecoder !== 'function' && !mediaSource()) return fail('WebRTC 网络未接通')
    // Keep HEVC/AVC, resolution, rate and the existing login. Never enable
    // JPEG, change codecs, or replay an input on the replacement socket.
    mode.value = hevc ? 'h265' : 'direct'
    fallback = 'WebRTC 未接通，已切换到 ' + name + ' 直传 · TCP 8843'
    describeMode()
    toast(fallback)
    void start()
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
    // Both paths consume the same codec. Never request JPEG or
    // screenshots automatically, even on a codec error or network timeout.
    if (!player && mediaSource()) void start(true)
    else fail('浏览器未能解码 ' + name)
  }
  function configure(bytes) {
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
    const current = new VideoDecoder({
      output(frame) {
        try {
          if (id !== generation || decoder !== current) return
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
    const timestamp = Number(header.getBigUint64(0) & ((1n << 61n) - 1n))
    needKey = false
    if (player) {
      if (decoder.push(bytes, key, timestamp) === false) resync()
      return
    }
    if (decoder && decoder.decodeQueueSize >= maxPending) {
      closeDecoder()
      if (!key) return resync()
    }
    if (!decoder) {
      configure(config)
      needKey = false
    }
    newestTimestamp = timestamp
    let payload = bytes
    if (key) {
      payload = new Uint8Array(config.length + bytes.length)
      payload.set(config)
      payload.set(bytes, config.length)
    }
    decoder.decode(
      new EncodedVideoChunk({
        type: key ? 'key' : 'delta',
        timestamp,
        data: payload,
        transfer: [payload.buffer],
      }),
    )
  }
  try {
    const params = new URLSearchParams({ size: quality.value, fps: fpsLimit.value })
    if (jpeg) params.set('jpeg', '1')
    if (rtc) params.set('rtc', '1')
    if (rtc && transport.value !== 'auto') params.set('transport', transport.value)
    if (adaptiveSize.checked && !adaptiveSize.disabled) params.set('adaptive', '1')
    if (hevc) params.set('codec', format)
    if (!jpeg && bitrate.value !== '0') params.set('mbps', bitrate.value)
    const socket = new WebSocket('wss://' + location.host + '/api/stream?' + params)
    ws = socket
    if (rtc) {
      link.route('WebRTC')
      decoder = receiveRtc(native, socket, {
        hevc,
        automatic: bitrate.value === '0',
        received: rate.received,
        stats: link.receiver,
        present: (w, h, frames) => {
          if (id === generation) present(w, h, 'live', true, frames)
        },
        fail: rtcError,
        unreachable,
      })
    } else {
      socket.onopen = () => {
        if (id === generation) link.route(jpeg ? 'JPEG' : '直传', 'tcp')
      }
    }
    socket.binaryType = 'arraybuffer'
    heartbeat = setInterval(() => {
      if (socket.readyState === 1) socket.send('keepalive')
    }, 18000)
    streamTimer = setTimeout(() => (rtc ? unreachable() : fail('等待投屏超时')), rtc ? 13000 : 10000)
    socket.onclose = () => {
      if (id !== generation) return
      if (rtc) return rtcError('WebRTC 已断开，请检查网络连接')
      if (canvas.hidden) fail(hevc ? '手机未能启动 H.265 投屏' : '投屏连接失败')
      else reconnect('正在重新连接投屏…')
    }
    socket.onmessage = ({ data }) => {
      if (id !== generation) return
      if (rtc && data === 'rtc-timeout') return unreachable()
      if (data === 'unavailable')
        return fail(
          rtc
            ? 'WebRTC 连接失败，请检查浏览器 ' + name + ' 支持和网络路径'
            : '手机未能启动 ' + name + ' 编码',
        )
      if (rtc && typeof data === 'string' && data.startsWith('v=0')) return decoder.answer(data)
      if (rtc && typeof data !== 'string') return fail('WebRTC 信令异常')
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
function action(data) {
  const id = generation
  pending = pending.then(async () => {
    if (id !== generation || remote.hidden) return false
    try {
      await api('input', data)
      return true
    } catch (e) {
      if (id === generation) toast(e.message)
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
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && focus && !tools.open && !composer.open) exitFocus()
})
function applyStreamSettings() {
  describeMode()
  void start()
}
resolution.onchange = () => {
  quality.value = resolution.value
  applyStreamSettings()
}
for (const select of [quality, transport, bitrate, fpsLimit, adaptiveSize])
  select.onchange = applyStreamSettings
mode.onchange = () => {
  fallback = ''
  applyStreamSettings()
}
$('use-avc').onclick = () => {
  fallback = ''
  mode.value = 'direct'
  applyStreamSettings()
}
for (const b of document.querySelectorAll('[data-key],[data-op]')) {
  b.onclick = () => {
    tools.close()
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
$('more').onclick = $('open-settings').onclick = () => {
  input.cancel()
  tools.showModal()
  tools.scrollTop = 0
  void refreshRotation()
}
$('retry').onclick = $('try-again').onclick = () => {
  tools.close()
  void start()
}
function openComposer(value = '') {
  $('text').value = value
  $('text').oninput()
  composer.showModal()
  $('text').focus()
}
$('type').onclick = () => openComposer()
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

function setFocus(enabled) {
  input.cancel()
  focus = enabled
  remote.classList.remove('aside', 'compact')
  document.body.classList.toggle('focus', enabled)
  if (enabled) tint()
  else clearTint()
  viewportChanged()
}
function exitFocus() {
  setFocus(false)
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => {})
  else if (document.webkitFullscreenElement) document.webkitExitFullscreen?.()
}
$('fullscreen').onclick = async () => {
  setFocus(true)
  const root = document.documentElement
  try {
    if (root.requestFullscreen) await root.requestFullscreen()
    else if (root.webkitRequestFullscreen) root.webkitRequestFullscreen()
    else throw Error()
  } catch {
    // Keep the in-page layout when native fullscreen is unavailable.
  }
}
$('leave').onclick = exitFocus
for (const name of ['fullscreenchange', 'webkitfullscreenchange']) {
  document.addEventListener(name, () => {
    if (!document.fullscreenElement && !document.webkitFullscreenElement) setFocus(false)
  })
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    sound.stop()
    reset('已暂停')
  } else if (login.hidden) void start()
})
window.addEventListener('pagehide', () => {
  sound.stop()
  reset('已暂停')
})
window.addEventListener('pageshow', (e) => {
  if (e.persisted) void start()
})
void start()
