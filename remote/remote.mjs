import { bindPhoneInput } from './input.mjs'

const $ = (id) => document.getElementById(id)
const canvas = $('display')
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
let forceStill = false,
  focus = false,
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
function fit() {
  if (!canvas.width || !canvas.height || remote.hidden) return
  const view = $('view')
  const aspect = canvas.width / canvas.height
  const bar = $('navigation').offsetHeight
  // Compare a 44px row with a 54px side rail, using the usable area before
  // placing controls. Neither layout overlaps the phone's status bar.
  const padding = getComputedStyle(remote)
  const w = remote.clientWidth - parseFloat(padding.paddingLeft) - parseFloat(padding.paddingRight)
  const h = remote.clientHeight - parseFloat(padding.paddingTop) - parseFloat(padding.paddingBottom)
  const gap = w - (h - bar) * aspect
  const compact = focus && gap < 190 && aspect > 1 && gap > 54 - 44 * aspect
  remote.classList.toggle('aside', focus && (gap >= 190 || compact))
  remote.classList.toggle('compact', compact)
  const width = Math.max(1, Math.min(view.clientWidth, (view.clientHeight - bar) * aspect))
  $('screen').style.width = width + 'px'
  canvas.style.height = width / aspect + 'px'
}
new ResizeObserver(fit).observe($('view'))
function draw(frame, w, h, live) {
  if (!w || !h || w > 8192 || h > 8192) throw Error('画面尺寸异常')
  if (canvas.width !== w || canvas.height !== h || canvas.hidden) {
    input.cancel()
    canvas.width = w
    canvas.height = h
    $('dimensions').textContent = w + ' × ' + h
    $('quality').title = '投屏画质 · ' + w + ' × ' + h
    fit()
  }
  ctx.drawImage(frame, 0, 0, w, h)
  if (canvas.hidden) {
    $('waiting').hidden = true
    canvas.hidden = false
    state(live ? '实时投屏' : '截图模式', live ? 'live' : 'still')
  }
}

function reset(message) {
  input.reset()
  $('dimensions').textContent = ''
  $('quality').title = '投屏画质'
  generation++
  clearTimeout(streamTimer)
  clearInterval(heartbeat)
  if (ws) {
    ws.onclose = null
    ws.close()
    ws = undefined
  }
  if (decoder && decoder.state !== 'closed') decoder.close()
  decoder = undefined
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  canvas.hidden = true
  $('hint').textContent = message
  $('waiting').hidden = false
  state('连接中')
  return generation
}
function signedOut(message = '') {
  reset('')
  if (focus) exitFocus()
  tools.close()
  composer.close()
  $('text').value = ''
  $('password').value = ''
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
  $('connect').disabled = true
  try {
    await api('login', { password: $('password').value })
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
    const blob = await (await api('frame')).blob()
    const url = URL.createObjectURL(blob)
    try {
      const image = new Image()
      image.src = url
      await image.decode()
      if (id !== generation) return
      draw(image, image.naturalWidth, image.naturalHeight, false)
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
  const id = reset(text)
  state('等待重连')
  streamTimer = setTimeout(() => {
    if (id === generation) start()
  }, 3000)
}
async function start() {
  const id = reset('正在连接手机…')
  if (document.hidden) return
  try {
    const data = await (await api('status')).json()
    if (id !== generation) return
    $('device').textContent = data.model
    remote.hidden = false
    login.hidden = true
    if (!data.online) return reconnect('等待电脑重新连接已分享的手机…')
    if (forceStill) return snapshot(id)
    live(id, !('VideoDecoder' in window))
  } catch (e) {
    if (id !== generation) return
    if (remote.hidden) signedOut(e.message)
    else reconnect(e.message)
  }
}

function live(id, jpeg) {
  let config,
    needKey = true
  let rendering = false,
    queued
  async function imagePacket(bytes) {
    if (rendering) {
      queued = bytes
      return
    }
    rendering = true
    const url = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }))
    try {
      const image = new Image()
      image.src = url
      await image.decode()
      if (id !== generation) return
      clearTimeout(streamTimer)
      draw(image, image.naturalWidth, image.naturalHeight, true)
      if ($('state').dataset.mode !== 'jpeg') state('兼容投屏', 'jpeg')
    } catch {
      fallback()
    } finally {
      URL.revokeObjectURL(url)
      rendering = false
      if (queued && id === generation) {
        const latest = queued
        queued = undefined
        void imagePacket(latest)
      }
    }
  }
  function fallback() {
    if (generation !== id) return
    if (!jpeg) return live(reset('正在切换到兼容投屏…'), true)
    const next = reset('正在切换到截图模式…')
    void snapshot(next)
  }
  try {
    const params = new URLSearchParams({ size: $('quality').value })
    if (jpeg) params.set('jpeg', '1')
    const socket = new WebSocket('wss://' + location.host + '/api/stream?' + params)
    ws = socket
    socket.binaryType = 'arraybuffer'
    heartbeat = setInterval(() => {
      if (socket.readyState === 1) socket.send('keepalive')
    }, 18000)
    streamTimer = setTimeout(fallback, 10000)
    socket.onclose = () => {
      if (id === generation) {
        if (canvas.hidden) fallback()
        else reconnect('重新连接投屏…')
      }
    }
    socket.onmessage = ({ data }) => {
      if (id !== generation) return
      if (!(data instanceof ArrayBuffer) || data.byteLength < 12) return fallback()
      if (jpeg) {
        void imagePacket(data)
        return
      }
      try {
        const header = new DataView(data),
          flags = header.getUint8(0)
        if (flags & 0x80) {
          config = null
          needKey = true
          if (decoder && decoder.state !== 'closed') decoder.close()
          decoder = undefined
          return
        }
        const buf = new Uint8Array(data, 12)
        if (flags & 0x40) {
          // Annex B parameter sets accompany every decoding configuration.
          const pos = buf.findIndex(
            (v, i) =>
              i >= 2 && buf[i - 1] === 0 && buf[i - 2] === 0 && v === 1 && (buf[i + 1] & 31) === 7,
          )
          if (pos < 0 || buf.length < pos + 5) return fallback()
          const codec =
            'avc1.' +
            Array.from(buf.slice(pos + 2, pos + 5), (b) => b.toString(16).padStart(2, '0')).join('')
          config = buf
          needKey = true
          if (decoder && decoder.state !== 'closed') decoder.close()
          const current = new VideoDecoder({
            output: (frame) => {
              try {
                if (id !== generation || decoder !== current) return
                clearTimeout(streamTimer)
                draw(frame, frame.displayWidth, frame.displayHeight, true)
              } finally {
                frame.close()
              }
            },
            error: () => {
              if (decoder === current) fallback()
            },
          })
          decoder = current
          current.configure({ codec, optimizeForLatency: true })
          return
        }
        const key = !!(flags & 0x20)
        if (!config || !decoder || (!key && needKey)) return
        let payload = buf
        if (key) {
          needKey = false
          payload = new Uint8Array(config.length + buf.length)
          payload.set(config)
          payload.set(buf, config.length)
        }
        if (decoder.decodeQueueSize > 50) return fallback()
        const timestamp = Number(header.getBigUint64(0) & ((1n << 61n) - 1n))
        decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp, data: payload }))
      } catch {
        fallback()
      }
    }
  } catch {
    fallback()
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
  ready: () => !canvas.hidden && !remote.hidden && !tools.open && !composer.open,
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
$('quality').onchange = () => {
  forceStill = false
  void start()
}
for (const b of document.querySelectorAll('[data-key],[data-op]')) {
  b.onclick = () => {
    tools.close()
    void action(b.dataset.key ? { op: 'key', key: b.dataset.key } : { op: b.dataset.op })
  }
}
for (const b of document.querySelectorAll('[data-close]')) b.onclick = () => b.closest('dialog').close()
$('more').onclick = () => {
  $('compat').textContent = forceStill ? '恢复实时投屏' : '使用截图模式'
  tools.showModal()
}
$('retry').onclick = () => {
  tools.close()
  forceStill = false
  void start()
}
$('compat').onclick = () => {
  tools.close()
  forceStill = !forceStill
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
  requestAnimationFrame(fit)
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
    reset('已暂停')
  } else if (login.hidden) void start()
})
window.addEventListener('pagehide', () => reset('已暂停'))
window.addEventListener('pageshow', (e) => {
  if (e.persisted) void start()
})
void start()
