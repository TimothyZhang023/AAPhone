import { onLanguageChange, t } from './i18n.mjs'
// Shared by the Tauri preview and LAN page. A gesture belongs to one frame
// size and transport. Never retry part of it on a replacement stream.
const keys = new Map(
  Object.entries({
    Escape: 'back',
    Enter: 'enter',
    Tab: 'tab',
    Backspace: 'delete',
    Delete: 'forward_delete',
  }),
)
const navigation = new Map(
  Object.entries({
    ArrowUp: 'up',
    ArrowDown: 'down',
    ArrowLeft: 'left',
    ArrowRight: 'right',
    Home: 'home',
    End: 'end',
    PageUp: 'page_up',
    PageDown: 'page_down',
  }),
)

function keyCommand(e) {
  const ctrl = e.ctrlKey || e.metaKey
  const shift = e.shiftKey
  if (e.altKey) {
    if (!ctrl && !shift && e.key === 'Home') return { op: 'key', key: 'home' }
    return
  }
  if (e.ctrlKey && e.metaKey) return
  // Some Android IMEs consume letters as pinyin until a standalone Shift.
  // Use an explicit shortcut so the host's own IME can keep its Shift key.
  if (!ctrl && !shift && e.key === 'F2') return { op: 'edit', key: 'shift' }
  const key = keys.get(e.key)
  if (key && !ctrl && !shift) return { op: 'key', key }
  const move = navigation.get(e.key)
  if (move && !ctrl && !shift && e.key.startsWith('Arrow')) return { op: 'key', key: move }
  if (move) return { op: 'edit', key: move, ctrl, shift }
  if (ctrl) {
    const letter = e.key.toLowerCase()
    // Leave Ctrl+V to the browser's trusted paste event. Ctrl+Shift+V
    // uses Android's own clipboard without reading it into this page.
    if (shift && letter === 'v') return { op: 'edit', key: 'v', ctrl: true }
    if (shift && letter === 'z') return { op: 'edit', key: 'y', ctrl: true }
    if (!shift && /^[acxyz]$/.test(letter)) return { op: 'edit', key: letter, ctrl: true }
    if (!shift && (e.key === 'Backspace' || e.key === 'Delete'))
      return { op: 'edit', key: letter, ctrl: true }
  } else if (shift && (e.key === 'Enter' || e.key === 'Tab')) {
    return { op: 'edit', key, shift: true }
  }
}

const clamp = (n, min, max) => Math.max(min, Math.min(max, n))

// The controller accepts at most 300 printable ASCII bytes per command.
export function* textCommands(text) {
  for (let i = 0; i < text.length; i += 300) yield { op: 'text', text: text.slice(i, i + 300) }
}

// Let the first keystroke go immediately. Combine only *unsent* neighbors
// within one session. Every touch, key or clipboard operation is a barrier.
export class PendingText {
  append(event, revision) {
    const previous = this.pending
    this.pending = undefined
    if (event.op !== 'text' || event.paste) return false
    const direct = event.paste === undefined
    if (previous && this.revision === revision && previous.paste === event.paste) {
      const value = previous.text + event.text
      // Android's screenshot fallback treats %s as a space, including
      // when '%' and 's' arrived as two independent keystrokes.
      if (direct ? value.length <= 300 : value.length <= 1024 && !value.includes('%s')) {
        previous.text = value
        this.pending = previous
        return true
      }
    }
    this.revision = revision
    this.pending = event
    return false
  }

  clear(event) {
    if (!event || this.pending === event) this.pending = undefined
  }
}

function bindKeyboard(canvas, { ready, live, send, fallback, compose }, scroll) {
  // Only mouse users need a text target for desktop IMEs. Touch focuses the
  // non-editable canvas, so the OS keyboard stays on the Android device.
  const keyboard = document.createElement('input')
  keyboard.type = 'text'
  keyboard.tabIndex = -1
  keyboard.inputMode = 'none'
  keyboard.autocomplete = 'off'
  keyboard.autocapitalize = 'off'
  keyboard.spellcheck = false
  const label = () => keyboard.setAttribute('aria-label', t('Phone keyboard input'))
  label()
  onLanguageChange(label)
  keyboard.className = 'phone-keyboard'
  canvas.after(keyboard)
  let composing = false
  const held = new Map()
  function clear() {
    held.clear()
    composing = false
    keyboard.value = ''
  }
  function command(e, event) {
    e.preventDefault()
    const id = e.code || e.key
    if (e.repeat) {
      // Each command is a complete press and release. Do not build up a
      // tail of auto-deletes behind a slow IPC call or an ADB screenshot.
      if (!held.has(id) || held.get(id)) return
    }
    const result = live() ? send(event) : fallback(event)
    if (navigation.has(e.key) || e.key === 'Backspace' || e.key === 'Delete') {
      held.set(id, result)
      if (result) {
        const done = () => {
          if (held.get(id) === result) held.set(id, undefined)
        }
        result.then(done, done)
      }
    }
  }
  function insert(text) {
    if (!text || !ready()) return
    if (/[^ -~]/.test(text) || text.length > 1024 || (!live() && text.includes('%s'))) {
      compose(text)
      return
    }
    if (live()) {
      for (const event of textCommands(text)) send(event)
    } else fallback({ op: 'text', text, paste: false })
  }
  function read() {
    if (document.activeElement !== keyboard || composing) return
    const value = keyboard.value
    keyboard.value = ''
    insert(value)
  }
  window.addEventListener('blur', clear)
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clear()
  })
  keyboard.addEventListener('compositionstart', () => {
    held.clear()
    composing = true
  })
  keyboard.addEventListener('compositionend', () => {
    if (!composing) return
    composing = false
    // Engines differ in whether the final input event precedes compositionend.
    queueMicrotask(read)
  })
  keyboard.oninput = (e) => {
    if (!e.isComposing) read()
  }
  for (const target of [keyboard, canvas]) {
    target.onblur = clear
    target.onkeyup = (e) => held.delete(e.code || e.key)
    target.onpaste = (e) => {
      if (!ready() || composing) return
      e.preventDefault()
      insert(e.clipboardData?.getData('text/plain'))
    }
    target.onkeydown = (e) => {
      if (!ready() || e.defaultPrevented) return
      if (composing || e.isComposing || e.keyCode === 229) {
        if (e.key === 'Escape') e.stopPropagation()
        return
      }
      if (e.key === 'Escape' && document.body.classList.contains('focus')) return
      // Leave unmodified arrows and page keys available to Android text fields.
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && /^(Arrow|Page)(Up|Down)$/.test(e.key)) {
        e.preventDefault()
        const id = e.code || e.key
        if (e.repeat && !held.has(id)) return
        held.set(id, undefined)
        const fraction = e.key.startsWith('Page') ? 0.75 : 0.08
        scroll(false, e.key.endsWith('Down') ? fraction : -fraction)
        return
      }
      if (e.key === 'F3' && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        e.preventDefault()
        if (!e.repeat) compose('')
        return
      }
      const event = keyCommand(e)
      if (event) command(e, event)
      else if (target === canvas && !e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1) {
        e.preventDefault()
        insert(e.key)
      }
    }
  }
  return {
    get active() {
      return composing || held.size > 0
    },
    focus(pointerType) {
      const useIME = pointerType === 'mouse'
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
  const { ready, live, send, fallback, extent: readExtent = () => canvas } = options
  const keyboard = bindKeyboard(canvas, options, scroll)
  let gesture, scrolling, moveTimer, pending, settleTimer, prepareTimer
  let lastMove = -Infinity,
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
  function point(e, rect, extent = readExtent()) {
    const coord = (fraction, n) => clamp(Math.floor(fraction * n), 0, n - 1)
    return {
      x: coord((e.clientX - rect.left) / rect.width, extent.width),
      y: coord((e.clientY - rect.top) / rect.height, extent.height),
    }
  }
  function start(from, pointer, time, rect, mouse = false) {
    clearTimeout(prepareTimer)
    const size = readExtent()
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
      width: size.width,
      height: size.height,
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
      if (duration < 450 && g.travel < 4)
        fallback({ op: 'frame_tap', x, y, width: g.width, height: g.height })
      else if (g.travel < 4 || Math.hypot(x - p.x, y - p.y) >= 2)
        fallback({ op: 'swipe', x1: x, y1: y, x2: p.x, y2: p.y, duration_ms: duration })
    }
    gesture = undefined
  }
  function cancel() {
    clearTimeout(scrolling?.timer)
    scrolling = undefined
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
    if (scrolling && e.isPrimary) cancel()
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
  // Keep the unconsumed distance as a fraction of the displayed axis. This
  // survives an encoder resize and retains fractional trackpad movements.
  function scroll(horizontal, delta, pointer, mode) {
    if (!delta || !Number.isFinite(delta) || (gesture && !scrolling)) return
    const rect = canvas.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    const size = horizontal ? rect.width : rect.height
    // Keys use screen fractions. Wheel events report CSS pixels, lines or pages.
    let fraction = delta
    if (pointer) fraction *= mode === 2 ? 0.75 : (mode === 1 ? 16 : 1) / size
    if (scrolling && (scrolling.horizontal !== horizontal || scrolling.live !== live())) cancel()
    const s = (scrolling ??= {
      horizontal,
      live: live(),
      axis: horizontal ? 'x' : 'y',
      remaining: 0,
      minimum: (0.035 * Math.min(rect.width, rect.height)) / size,
    })
    s.pointer = pointer
    // Limit the backlog on a slow connection. A stalled client should
    // never play back several screens of scrolling after the user stops.
    s.remaining = clamp(s.remaining + fraction, -0.8, 0.8)
    s.steps = 5
    if (!s.running) beginScroll(s, rect)
  }
  function beginScroll(s, rect) {
    clearTimeout(s.timer)
    if (!ready() || live() !== s.live || !rect.width || !rect.height) return cancel()
    // An isolated sub-slop swipe can register as a tap on a link or button.
    if (Math.abs(s.remaining) < s.minimum) {
      s.timer = setTimeout(cancel, 160)
      return
    }
    const { axis, remaining } = s
    const size = readExtent()
    const n = s.horizontal ? size.width : size.height
    const distance = Math.round(remaining * n)
    if (!distance) return cancel()
    const from = s.pointer
      ? point(s.pointer, rect, size)
      : { x: Math.floor(size.width / 2), y: Math.floor(size.height / 2) }
    const margin = Math.round(n * 0.08)
    const low = margin,
      high = n - 1 - margin
    if (Math.abs(distance) > high - low) return cancel()
    from[axis] = clamp(from[axis], low + Math.max(0, distance), high + Math.min(0, distance))
    s.running = true
    if (!s.live) {
      const to = { ...from, [axis]: from[axis] - distance }
      s.remaining = 0
      // ADB only supports complete swipes. Accumulate new input while
      // this one is outstanding, including auto-repeat on a held key.
      const result = fallback({
        op: 'swipe',
        x1: from.x,
        y1: from.y,
        x2: to.x,
        y2: to.y,
        duration_ms: clamp(Math.round(Math.abs(remaining) * 650), 140, 480),
      })
      Promise.resolve(result).then((ok) => {
        if (scrolling !== s) return
        if (ok === false) cancel()
        else endScroll(s)
      })
      return
    }
    start(from, -1, performance.now(), rect)
    let travel = 0
    function step() {
      if (!ready() || !live()) return cancel()
      const last = gesture.last
      const target = clamp(last[axis] - Math.round(s.remaining * n), low, high)
      const diff = target - last[axis]
      if (!diff) {
        // The control writer recognizes a stationary lift after 40 ms
        // and preserves the pause even when packets arrive in a burst.
        if (performance.now() - lastMove < 60) {
          s.timer = setTimeout(step, 16)
          return
        }
        // Opposite deltas can cancel before the finger clears touch slop.
        finish(travel < Math.round(s.minimum * n), last, performance.now())
        endScroll(s)
        return
      }
      const move = Math.sign(diff) * Math.ceil(Math.abs(diff) / s.steps)
      if (s.steps > 1) s.steps--
      s.remaining += move / n
      travel = Math.max(travel, Math.abs(last[axis] + move - from[axis]))
      contact('move', { ...last, [axis]: last[axis] + move }, performance.now())
      s.timer = setTimeout(step, 16)
    }
    step()
  }
  function endScroll(s) {
    s.running = false
    s.steps = 5
    if (Math.abs(s.remaining) >= s.minimum) beginScroll(s, canvas.getBoundingClientRect())
    else scrolling = undefined
  }
  canvas.addEventListener(
    'wheel',
    (e) => {
      if (e.ctrlKey || e.metaKey) return
      e.preventDefault()
      if (!ready()) return
      const mode = e.deltaMode
      const horizontal = e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)
      const delta = horizontal ? e.deltaX || e.deltaY : e.deltaY
      scroll(horizontal, delta, e, mode)
    },
    { passive: false },
  )
  window.addEventListener('blur', cancel)
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) cancel()
  })
  return {
    get active() {
      return !!gesture || !!scrolling || keyboard.active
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
      lastPrepare = -Infinity
      keyboard.reset()
    },
  }
}
