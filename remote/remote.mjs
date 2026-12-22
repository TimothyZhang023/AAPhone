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
  gesture,
  toastTimeout
let forceStill = false,
  focus = false,
  wheelAt = 0,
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
  if (!canvas.width || !canvas.height) return
  const { clientWidth: w, clientHeight: h } = $('view')
  const scale = Math.min(w / canvas.width, h / canvas.height)
  canvas.style.width = Math.floor(scale * canvas.width) + 'px'
  canvas.style.height = Math.floor(scale * canvas.height) + 'px'
}
new ResizeObserver(fit).observe($('view'))
function draw(frame, w, h, live) {
  if (!w || !h || w > 8192 || h > 8192) throw Error('画面尺寸异常')
  if (canvas.width !== w || canvas.height !== h || canvas.hidden) {
    if (gesture) endGesture(null, true)
    canvas.width = w
    canvas.height = h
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
  generation++
  clearTimeout(streamTimer)
  clearInterval(heartbeat)
  gesture = null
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
    const socket = new WebSocket('wss://' + location.host + '/api/stream' + (jpeg ? '?jpeg' : ''))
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
function point(e) {
  const rect = canvas.getBoundingClientRect()
  const coord = (part, size) => Math.max(0, Math.min(size - 1, Math.floor(part * size)))
  return {
    x: coord((e.clientX - rect.left) / rect.width, canvas.width),
    y: coord((e.clientY - rect.top) / rect.height, canvas.height),
  }
}
function contact(p, action) {
  if (ws?.readyState === 1)
    ws.send(JSON.stringify({ action, ...p, width: canvas.width, height: canvas.height }))
}
canvas.onpointerdown = (e) => {
  if (gesture || canvas.hidden || e.button !== 0 || !e.isPrimary) return
  e.preventDefault()
  canvas.focus({ preventScroll: true })
  canvas.setPointerCapture(e.pointerId)
  const pos = point(e)
  gesture = {
    from: pos,
    last: pos,
    at: performance.now(),
    moved: 0,
    pointer: e.pointerId,
    live: ws?.readyState === 1,
  }
  if (gesture.live) contact(pos, 'down')
}
canvas.onpointermove = (e) => {
  if (!gesture || e.pointerId !== gesture.pointer || !gesture.live) return
  if (performance.now() - gesture.moved < 14) return
  gesture.last = point(e)
  gesture.moved = performance.now()
  contact(gesture.last, 'move')
}
function endGesture(e, cancel) {
  const g = gesture
  if (!g || (e && g.pointer !== e.pointerId)) return
  gesture = null
  const pos = cancel ? g.last : point(e)
  if (g.live) {
    contact(pos, cancel ? 'cancel' : 'up')
    return
  }
  if (cancel) return
  const duration = Math.max(60, Math.min(5000, Math.round(performance.now() - g.at)))
  if (duration < 450 && Math.hypot(g.from.x - pos.x, g.from.y - pos.y) < 10) {
    void action({ op: 'tap', ...g.from })
  } else {
    void action({ op: 'swipe', x1: g.from.x, y1: g.from.y, x2: pos.x, y2: pos.y, duration_ms: duration })
  }
}
canvas.onpointerup = (e) => endGesture(e, false)
canvas.onpointercancel = canvas.onlostpointercapture = (e) => endGesture(e, true)
canvas.oncontextmenu = (e) => {
  e.preventDefault()
  if (e.pointerType !== 'touch' && !gesture) void action({ op: 'key', key: 'back' })
}
canvas.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault()
    if (!e.deltaY || gesture || performance.now() - wheelAt < 350) return
    wheelAt = performance.now()
    const x = Math.floor(canvas.width / 2)
    const high = Math.floor(canvas.height * 0.3),
      low = canvas.height - high,
      down = e.deltaY > 0
    if (ws?.readyState === 1) {
      const id = generation
      const y = down ? low : high,
        end = down ? high : low
      gesture = { from: { x, y }, last: { x, y }, pointer: -1, live: true }
      contact({ x, y }, 'down')
      let step = 0
      const timer = setInterval(() => {
        if (generation !== id || gesture?.pointer !== -1) {
          clearInterval(timer)
          return
        }
        step++
        gesture.last = { x, y: Math.round(y + ((end - y) * step) / 9) }
        contact(gesture.last, step < 9 ? 'move' : 'up')
        if (step === 9) {
          gesture = null
          clearInterval(timer)
        }
      }, 20)
    } else
      void action({
        op: 'swipe',
        x1: x,
        x2: x,
        y1: down ? low : high,
        y2: down ? high : low,
        duration_ms: 185,
      })
  },
  { passive: false },
)
const keys = {
  Escape: 'back',
  Home: 'home',
  Backspace: 'delete',
  Enter: 'enter',
  ArrowDown: 'down',
  ArrowUp: 'up',
  ArrowLeft: 'left',
  ArrowRight: 'right',
}
document.addEventListener('keydown', (e) => {
  if (remote.hidden || tools.open || composer.open || e.altKey || e.metaKey || e.ctrlKey) return
  if (e.key === 'Escape' && focus) {
    exitFocus()
    return
  }
  if (e.key === 'Enter' && e.target instanceof HTMLButtonElement) return
  if (keys[e.key]) {
    e.preventDefault()
    void action({ op: 'key', key: keys[e.key] })
  }
})
for (const b of document.querySelectorAll('[data-key],[data-op]')) {
  b.onclick = () => {
    tools.close()
    void action(b.dataset.key ? { op: 'key', key: b.dataset.key } : { op: b.dataset.op })
  }
}
for (const b of document.querySelectorAll('[data-close]')) b.onclick = () => b.closest('dialog').close()
$('more').onclick = () => {
  $('compat').textContent = forceStill ? '恢复自动画质' : '使用截图模式'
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
$('type').onclick = () => {
  composer.showModal()
  $('text').focus()
}
$('text').oninput = () => {
  const t = $('text').value
  $('write').textContent = needsPaste(t) ? '粘贴并替换手机剪贴板' : '输入'
}
const needsPaste = (t) => /[^ -~]/.test(t) || t.includes('%s')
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
  focus = enabled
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
    if (!navigator.standalone) toast('已隐藏控制栏。添加到主屏幕后可获得更大的画面。')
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
    endGesture(null, true)
    reset('已暂停')
  } else if (login.hidden) void start()
})
window.addEventListener('pagehide', () => reset('已暂停'))
window.addEventListener('pageshow', (e) => {
  if (e.persisted) void start()
})
void start()
