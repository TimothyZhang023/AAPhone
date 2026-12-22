// Shared by the Tauri preview and LAN page. A gesture belongs to one frame
// size and transport. Never retry part of it on a replacement stream.
const keys = new Map(
  Object.entries({
    Escape: 'back',
    Home: 'home',
    Enter: 'enter',
    Tab: 'tab',
    Backspace: 'delete',
    Delete: 'forward_delete',
    ArrowUp: 'up',
    ArrowDown: 'down',
    ArrowLeft: 'left',
    ArrowRight: 'right',
  }),
)
const clamp = (n, min, max) => Math.max(min, Math.min(max, n))

function bindKeyboard(canvas, { ready, live, send, fallback, compose }) {
  // Only mouse users need a text target for desktop IMEs. Touch focuses the
  // non-editable canvas, so the OS keyboard stays on the Android device.
  const keyboard = document.createElement('input')
  keyboard.type = 'text'
  keyboard.tabIndex = -1
  keyboard.inputMode = 'none'
  keyboard.autocomplete = 'off'
  keyboard.autocapitalize = 'off'
  keyboard.spellcheck = false
  keyboard.setAttribute('aria-label', '手机键盘输入')
  keyboard.className = 'phone-keyboard'
  canvas.after(keyboard)
  let composing = false
  function clear() {
    composing = false
    keyboard.value = ''
  }
  function command(event) {
    if (live()) send(event)
    else fallback(event)
  }
  function insert(text) {
    if (!text || !ready()) return
    if (/[^ -~]/.test(text) || text.length > 1024 || (!live() && text.includes('%s'))) {
      compose(text)
      return
    }
    if (live()) {
      for (let i = 0; i < text.length; i += 300) send({ op: 'text', text: text.slice(i, i + 300) })
    } else fallback({ op: 'text', text, paste: false })
  }
  function read() {
    if (document.activeElement !== keyboard || composing) return
    const value = keyboard.value
    keyboard.value = ''
    insert(value)
  }
  keyboard.onblur = clear
  keyboard.oncompositionstart = () => {
    composing = true
  }
  keyboard.oncompositionend = () => {
    composing = false
    // Engines differ in whether the final input event precedes compositionend.
    queueMicrotask(read)
  }
  keyboard.oninput = (e) => {
    if (!e.isComposing) read()
  }
  for (const target of [keyboard, canvas]) {
    target.onpaste = (e) => {
      if (!ready() || composing) return
      e.preventDefault()
      insert(e.clipboardData?.getData('text/plain'))
    }
    target.onkeydown = (e) => {
      if (
        !ready() ||
        composing ||
        e.isComposing ||
        e.keyCode === 229 ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey
      )
        return
      if (e.key === 'Escape' && document.body.classList.contains('focus')) return
      const key = keys.get(e.key)
      if (key) {
        e.preventDefault()
        command({ op: 'key', key })
      } else if (target === canvas && e.key.length === 1) {
        e.preventDefault()
        insert(e.key)
      }
    }
  }
  return {
    focus(pointerType) {
      const useIME = pointerType === 'mouse' && !matchMedia('(pointer: coarse)').matches
      const target = useIME ? keyboard : canvas
      target.focus({ preventScroll: true })
    },
    reset() {
      clear()
      keyboard.blur()
      canvas.blur()
    },
  }
}

export function bindPhoneInput(canvas, options) {
  const { ready, live, send, fallback } = options
  const keyboard = bindKeyboard(canvas, options)
  let gesture, wheelTimer, moveFrame, pending
  let lastWheel = -Infinity,
    lastPrepare = -Infinity
  function prepare(e) {
    if (
      gesture ||
      e.pointerType !== 'mouse' ||
      !ready() ||
      !live() ||
      performance.now() - lastPrepare < 3500
    )
      return
    lastPrepare = performance.now()
    send({ op: 'prepare' })
  }
  function point(e, rect) {
    const coord = (fraction, n) => clamp(Math.floor(fraction * n), 0, n - 1)
    return {
      x: coord((e.clientX - rect.left) / rect.width, canvas.width),
      y: coord((e.clientY - rect.top) / rect.height, canvas.height),
    }
  }
  function start(from, pointer, time, rect) {
    gesture = {
      pointer,
      from,
      last: from,
      time,
      rect,
      live: live(),
      width: canvas.width,
      height: canvas.height,
      travel: 0,
    }
    if (gesture.live) contact('down', from, time)
  }
  function contact(action, p, time) {
    const { width, height } = gesture
    gesture.last = p
    send({ action, ...p, width, height, elapsed_ms: Math.max(0, Math.round(time - gesture.time)) })
  }
  function flush() {
    cancelAnimationFrame(moveFrame)
    moveFrame = undefined
    if (!pending) return
    const { p, time } = pending
    pending = undefined
    if (p.x !== gesture.last.x || p.y !== gesture.last.y) contact('move', p, time)
  }
  function finish(cancel, p, time) {
    const g = gesture
    if (!g) return
    clearInterval(wheelTimer)
    if (cancel) pending = undefined
    flush()
    if (g.live) contact(cancel ? 'cancel' : 'up', cancel ? g.last : p, time)
    else if (!cancel) {
      const duration = clamp(Math.round(time - g.time), 60, 5000)
      const { x, y } = g.from
      if (duration < 450 && g.travel < 4) fallback({ op: 'tap', x, y })
      else if (g.travel < 4 || Math.hypot(x - p.x, y - p.y) >= 2)
        fallback({ op: 'swipe', x1: x, y1: y, x2: p.x, y2: p.y, duration_ms: duration })
    }
    gesture = undefined
  }
  function cancel() {
    finish(true, null, performance.now())
  }
  function track(e, up) {
    const g = gesture
    if (!g || e.pointerId !== g.pointer) return
    const r = canvas.getBoundingClientRect()
    if (!ready() || ['left', 'top', 'width', 'height'].some((k) => Math.abs(g.rect[k] - r[k]) > 1))
      return cancel()
    const p = point(e, r)
    g.travel = Math.max(
      g.travel,
      Math.hypot(((g.from.x - p.x) * r.width) / g.width, ((g.from.y - p.y) * r.height) / g.height),
    )
    if (up) finish(false, p, e.timeStamp)
    else if (g.live) {
      // Keep the latest sample per paint, including the last move before Up.
      pending = { p, time: e.timeStamp }
      moveFrame ??= requestAnimationFrame(flush)
    }
  }
  canvas.onpointerenter = prepare
  canvas.onpointerdown = (e) => {
    if (!ready() || gesture || e.button !== 0 || !e.isPrimary) return
    e.preventDefault()
    const rect = canvas.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    canvas.setPointerCapture(e.pointerId)
    keyboard.focus(e.pointerType)
    start(point(e, rect), e.pointerId, e.timeStamp, rect)
  }
  canvas.onpointermove = (e) => (gesture ? track(e, false) : prepare(e))
  canvas.onpointerup = (e) => track(e, true)
  canvas.onpointercancel = canvas.onlostpointercapture = (e) => {
    if (e.pointerId === gesture?.pointer) cancel()
  }
  canvas.oncontextmenu = (e) => {
    e.preventDefault()
    if (!gesture && e.button === 2 && e.pointerType !== 'touch' && ready()) {
      const event = { op: 'key', key: 'back' }
      if (live()) send(event)
      else fallback(event)
    }
  }
  canvas.addEventListener(
    'wheel',
    (e) => {
      if (e.ctrlKey || e.metaKey) return
      e.preventDefault()
      const now = performance.now()
      if (gesture || !ready() || now - lastWheel < 280) return
      const horizontal = e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)
      const delta = horizontal ? e.deltaX || e.deltaY : e.deltaY
      if (!delta) return
      lastWheel = now
      const coord = (t) => ({
        x: Math.floor(canvas.width * (horizontal ? t : 0.5)),
        y: Math.floor(canvas.height * (horizontal ? 0.5 : t)),
      })
      const startAt = delta > 0 ? 0.73 : 0.27
      const from = coord(startAt),
        to = coord(1 - startAt)
      if (!live())
        return fallback({ op: 'swipe', x1: from.x, y1: from.y, x2: to.x, y2: to.y, duration_ms: 180 })
      start(from, -1, now, canvas.getBoundingClientRect())
      let step = 0
      wheelTimer = setInterval(() => {
        const p = coord(startAt + ((1 - 2 * startAt) * ++step) / 10)
        if (step === 10) finish(false, to, performance.now())
        else contact('move', p, performance.now())
      }, 18)
    },
    { passive: false },
  )
  window.addEventListener('blur', cancel)
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) cancel()
  })
  return {
    get active() {
      return !!gesture
    },
    cancel,
    reset() {
      cancel()
      lastWheel = lastPrepare = -Infinity
      keyboard.reset()
    },
  }
}
