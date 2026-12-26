import { t } from './i18n.mjs'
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
  keyboard.setAttribute('aria-label', t('Phone keyboard input'))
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
  let gesture, wheelTimer, moveTimer, pending, settleTimer, prepareTimer
  let lastMove = -Infinity,
    lastWheel = -Infinity,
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
  // A touchscreen has no mouse hover to warm the passive display check.
  // Cover short reading pauses only. Do not keep probing an idle phone.
  function prepareNextTouch(remaining = 3) {
    clearTimeout(prepareTimer)
    prepareTimer = setTimeout(() => {
      if (document.hidden || gesture || !ready() || !live()) return
      send({ op: 'prepare' })
      if (remaining > 1) prepareNextTouch(remaining - 1)
    }, 3500)
  }
  function point(e, rect, extent = canvas) {
    const coord = (fraction, n) => clamp(Math.floor(fraction * n), 0, n - 1)
    return {
      x: coord((e.clientX - rect.left) / rect.width, extent.width),
      y: coord((e.clientY - rect.top) / rect.height, extent.height),
    }
  }
  function start(from, pointer, time, rect, mouse = false) {
    clearTimeout(prepareTimer)
    gesture = {
      pointer,
      mouse,
      from,
      last: from,
      time,
      sampleTime: time,
      rawTime: -Infinity,
      rect,
      live: live(),
      width: canvas.width,
      height: canvas.height,
      travel: 0,
    }
    lastMove = -Infinity
    if (gesture.live) contact('down', from, time)
  }
  function contact(action, p, time) {
    const { width, height } = gesture
    if (action === 'move') lastMove = time
    gesture.last = p
    gesture.elapsed = Math.max(gesture.elapsed ?? 0, Math.round(time - gesture.time))
    send({ action, ...p, width, height, elapsed_ms: gesture.elapsed })
  }
  function flush() {
    clearTimeout(moveTimer)
    moveTimer = undefined
    if (!pending) return
    const { p, time } = pending
    pending = undefined
    if (p.x !== gesture.last.x || p.y !== gesture.last.y) contact('move', p, time)
  }
  function finish(cancel, p, time) {
    const g = gesture
    if (!g) return
    clearInterval(wheelTimer)
    clearTimeout(settleTimer)
    if (g.touch) canvas.removeEventListener('pointerrawupdate', rawMove)
    if (cancel) pending = undefined
    flush()
    if (g.live) {
      if (!cancel && g.swipe?.paced) release(g.last, p, time)
      contact(cancel ? 'cancel' : 'up', cancel ? g.last : p, time)
      if (!cancel && g.touch) prepareNextTouch()
    } else if (!cancel) {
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
  // Suppress small mouse recoil before move coalescing. Once the pointer
  // reverses deliberately, leave the rest of this drag completely unfiltered.
  function mousePoint(g, p, time, up) {
    const dx = p.x - g.from.x,
      dy = p.y - g.from.y
    const elapsed = time - g.time
    if (!g.swipe && elapsed < 280 && Math.abs(dx) >= g.width * 0.1 && Math.abs(dx) >= Math.abs(dy) * 3) {
      g.swipe = {
        direction: Math.sign(dx),
        peak: p,
        at: time,
        recoil: Math.min(g.width * 0.02, (7 * g.width) / g.rect.width),
        tail: Math.round(Math.min(g.width * 0.03, (10 * g.width) / g.rect.width)),
      }
      return p
    }
    const s = g.swipe
    if (!s) return p
    const step = s.direction * (p.x - s.peak.x)
    if (
      elapsed > 600 ||
      time - s.at > 110 ||
      step < -s.recoil ||
      Math.abs(dx) < 3 * Math.abs(dy) ||
      (step <= 0 && Math.abs(p.y - s.peak.y) > s.recoil)
    ) {
      g.mouse = false
      g.swipe = undefined
      return p
    }
    if (step > 0) {
      s.peak = p
      s.at = time
    }
    if (up || !g.live) return s.peak
    if (step <= 0) return pending?.p || g.last

    // Coalesce the last few pixels of a decelerating horizontal swipe.
    // A held drag reaches its exact destination without acquiring a fling.
    if (!s.paced && step > s.tail) return p
    s.paced = true
    clearTimeout(settleTimer)
    settleTimer = setTimeout(() => {
      if (gesture !== g || g.swipe !== s) return
      flush()
      g.swipe = undefined
      g.mouse = false
      if (g.last.x !== s.peak.x || g.last.y !== s.peak.y) contact('move', s.peak, performance.now())
    }, 100)
    const previous = pending?.p || g.last
    if (s.direction * (p.x - previous.x) <= s.tail) return previous
    return { x: p.x - s.direction * s.tail, y: p.y }
  }
  function release(from, to, time) {
    const distance = Math.abs(to.x - from.x)
    if (distance < gesture.width * 0.008 || distance > gesture.width * 0.08) return
    // Only interpolate inside the measured path. The Rust control writer
    // spaces move events on the device, even if they arrive in one burst.
    for (let i = 1; i <= 3; i++)
      contact(
        'move',
        {
          x: Math.round(from.x + ((to.x - from.x) * i) / 3),
          y: Math.round(from.y + ((to.y - from.y) * i) / 3),
        },
        time,
      )
  }
  function track(e, up) {
    const g = gesture
    if (!g || e.pointerId !== g.pointer) return
    if (!up && g.touch && e.type === 'pointermove' && e.timeStamp <= g.rawTime) return
    const r = canvas.getBoundingClientRect()
    if (!ready() || ['left', 'top', 'width', 'height'].some((k) => Math.abs(g.rect[k] - r[k]) > 1))
      return cancel()
    // A single paint may contain several genuine touch samples. Use their
    // source times rather than treating a whole batch as a single move.
    if (g.touch && !up && g.live) {
      if (e.timeStamp < g.sampleTime) return
      const samples = e.getCoalescedEvents?.()
      const count = samples?.length ?? 0
      // Only retain a short history after a stalled paint.
      for (let i = Math.max(0, count - 12); i < count; i++) {
        const sample = samples[i]
        if (
          sample.pointerId === g.pointer &&
          sample.timeStamp > g.sampleTime &&
          sample.timeStamp < e.timeStamp
        )
          samplePoint(g, sample, r, false)
      }
    }
    samplePoint(g, e, r, up)
  }
  function samplePoint(g, e, r, up) {
    const raw = point(e, r, g)
    const p = g.mouse ? mousePoint(g, raw, e.timeStamp, up) : raw
    g.sampleTime = e.timeStamp
    g.travel = Math.max(
      g.travel,
      Math.hypot(((g.from.x - p.x) * r.width) / g.width, ((g.from.y - p.y) * r.height) / g.height),
    )
    if (up) finish(false, p, e.timeStamp)
    else if (g.live && p !== pending?.p && p !== g.last) {
      // A reversal can begin and end within one paint. Keep the turning
      // point before replacing a pending sample. Mouse recoil is already
      // filtered above, so only an intentional correction gets through.
      if (pending) {
        const turn = pending.p
        if ((turn.x - g.last.x) * (p.x - turn.x) + (turn.y - g.last.y) * (p.y - turn.y) < 0) flush()
      }
      pending = { p, time: e.timeStamp }
      const wait = 8 - Math.max(0, e.timeStamp - lastMove)
      if (wait <= 0) flush()
      else moveTimer ??= setTimeout(flush, wait)
    }
  }
  // Some browsers deliver touches before the next paint. Listen only
  // for the active finger and ignore its matching pointermove replay.
  function rawMove(e) {
    const g = gesture
    if (!g?.touch || g.pointer !== e.pointerId) return
    track(e, false)
    g.rawTime = g.sampleTime
  }
  canvas.onpointerenter = prepare
  canvas.onpointerdown = (e) => {
    if (!ready() || gesture || e.button !== 0 || !e.isPrimary) return
    e.preventDefault()
    const rect = canvas.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    canvas.setPointerCapture(e.pointerId)
    keyboard.focus(e.pointerType)
    start(point(e, rect), e.pointerId, e.timeStamp, rect, e.pointerType === 'mouse')
    gesture.touch = e.pointerType === 'touch'
    if (gesture.touch && gesture.live && 'onpointerrawupdate' in canvas)
      canvas.addEventListener('pointerrawupdate', rawMove, { passive: true })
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
    adapt() {
      // Only an encoder resize in the same orientation may keep a gesture.
      // Map new screen positions to the original phone contact's extent.
      if (gesture) gesture.rect = canvas.getBoundingClientRect()
    },
    reset() {
      clearTimeout(prepareTimer)
      cancel()
      lastWheel = lastPrepare = -Infinity
      keyboard.reset()
    },
  }
}
