import { onLanguageChange, t } from './i18n.mjs'

const clamp = (n, min, max) => Math.max(min, Math.min(max, n))

const fullRegion = { left: 0, top: 0, right: 1, bottom: 1 }
const points = [
  [0.5, 0.5],
  [0.2, 0.2],
  [0.8, 0.2],
  [0.2, 0.8],
  [0.8, 0.8],
  [0.5, 0.2],
  [0.2, 0.5],
  [0.8, 0.5],
  [0.5, 0.8],
]
export function regionPoint(region, index, mode, random = Math.random) {
  const [x, y] =
    mode === 'random' ? [random(), random()] : points[mode === 'coverage' ? index % points.length : 0]
  return {
    x: region.left + x * (region.right - region.left),
    y: region.top + y * (region.bottom - region.top),
  }
}

export function tapDelay(interval, jitter, random = Math.random) {
  return Math.max(10, Math.round(interval * (1 + ((random() * 2 - 1) * jitter) / 100)))
}

// Keep only aggregate counts and the latest point, never a copy of the phone display.
function heatmap(panel, outline) {
  const summary = document.createElement('div')
  summary.className = 'timed-tap-summary'
  const preview = document.createElement('canvas')
  preview.id = 'timed-tap-heatmap'
  preview.width = preview.height = 200
  const caption = document.createElement('div')
  const label = document.createElement('strong')
  const legend = document.createElement('small')
  caption.append(label, legend)
  summary.append(preview, caption)
  panel.append(summary)
  const overlay = document.createElement('canvas')
  overlay.width = overlay.height = 200
  outline.append(overlay)
  const ctx = preview.getContext('2d')
  const layer = overlay.getContext('2d')
  const cells = new Uint16Array(100)
  let covered = 0,
    peak = 0,
    redraw,
    latestX,
    latestY
  function describe() {
    label.textContent = t('Coverage: {0} / 100 cells', covered)
    legend.textContent = t('Darker cells have more taps. Red marks the latest tap.')
  }
  function draw() {
    redraw = undefined
    ctx.clearRect(0, 0, 200, 200)
    layer.clearRect(0, 0, 200, 200)
    for (let i = 0; i < cells.length; i++) {
      if (!cells[i]) continue
      ctx.fillStyle = 'rgba(8,119,97,' + (0.22 + (0.78 * cells[i]) / peak) + ')'
      ctx.fillRect((i % 10) * 20, Math.floor(i / 10) * 20, 19, 19)
    }
    if (peak) {
      layer.globalAlpha = 0.55
      layer.drawImage(preview, 0, 0)
      for (const context of [ctx, layer]) {
        context.globalAlpha = 1
        context.fillStyle = '#ef3333'
        context.strokeStyle = '#fff'
        context.lineWidth = 2
        context.beginPath()
        context.arc(latestX * 200, latestY * 200, 5, 0, 2 * Math.PI)
        context.fill()
        context.stroke()
      }
    }
    describe()
  }
  return {
    describe,
    clear() {
      if (redraw !== undefined) cancelAnimationFrame(redraw)
      cells.fill(0)
      covered = peak = 0
      draw()
    },
    record(region, point) {
      const x = (point.x - region.left) / (region.right - region.left)
      const y = (point.y - region.top) / (region.bottom - region.top)
      const cell = (v) => clamp(Math.floor(v * 10 + 1e-10), 0, 9)
      const index = cell(y) * 10 + cell(x)
      if (!cells[index]) covered++
      peak = Math.max(peak, ++cells[index])
      latestX = x
      latestY = y
      if (redraw === undefined) redraw = requestAnimationFrame(draw)
    },
  }
}

export function mapRegionPoint(point, display, frame) {
  const { width, height } = display
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return
  if (Math.abs(width / height / (frame.width / frame.height) - 1) > 0.015) return
  return {
    x: clamp(Math.floor(point.x * width), 0, width - 1),
    y: clamp(Math.floor(point.y * height), 0, height - 1),
  }
}

// A finite, visible-session tool. Never continue silently after a stream
// replacement, disconnected phone, navigation or an unconfirmed action.
export function bindTimedTap(
  canvas,
  trigger,
  { ready, revision, live, inputActive, sendTap, notify, extent = () => canvas },
) {
  const panel = document.createElement('section')
  panel.id = 'timed-tap-panel'
  panel.className = 'timed-tap-panel'
  panel.hidden = true
  const title = document.createElement('strong')
  const help = document.createElement('small')
  const controls = document.createElement('div')
  controls.className = 'timed-tap-controls'
  function number(name, min, max, value) {
    const input = document.createElement('input')
    Object.assign(input, {
      type: 'number',
      id: 'timed-tap-' + name,
      min,
      max,
      step: 1,
      value,
      required: true,
    })
    return input
  }
  const interval = number('interval', 10, 3600000, 100)
  const count = number('count', 1, 9999, 9999)
  const jitter = number('jitter', 0, 100, 30)
  const coverage = document.createElement('select')
  coverage.id = 'timed-tap-mode'
  coverage.add(new Option('', 'center'))
  coverage.add(new Option('', 'coverage'))
  coverage.add(new Option('', 'random'))
  coverage.value = 'random'
  const storageKey = 'aaphone.timedTap.v1'
  let saved = {}
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) || '{}')
    if (value && typeof value === 'object' && !Array.isArray(value)) saved = value
  } catch {
    /* Storage is optional. */
  }
  function validRegion(value) {
    return (
      value &&
      ['left', 'right', 'top', 'bottom'].every(
        (key) => Number.isFinite(value[key]) && value[key] >= 0 && value[key] <= 1,
      ) &&
      value.right - value.left >= 0.005 &&
      value.bottom - value.top >= 0.005
    )
  }
  function restoreNumber(input, value) {
    if (Number.isInteger(value) && value >= Number(input.min) && value <= Number(input.max))
      input.value = String(value)
  }
  restoreNumber(interval, saved.interval)
  restoreNumber(count, saved.count)
  restoreNumber(jitter, saved.jitter)
  if (['center', 'coverage', 'random'].includes(saved.mode)) coverage.value = saved.mode
  function label(input) {
    const holder = document.createElement('label')
    const text = document.createElement('span')
    holder.append(text, input)
    controls.append(holder)
    return text
  }
  const intervalLabel = label(interval),
    countLabel = label(count),
    jitterLabel = label(jitter),
    coverageLabel = label(coverage)
  const buttons = document.createElement('div')
  buttons.className = 'timed-tap-buttons'
  const button = (id) => {
    const el = document.createElement('button')
    el.type = 'button'
    el.className = 'btn'
    el.id = id
    buttons.append(el)
    return el
  }
  const full = button('timed-tap-full')
  const pick = button('timed-tap-pick')
  const toggle = button('timed-tap-toggle')
  const stop = button('timed-tap-stop')
  const close = button('timed-tap-close')
  toggle.classList.add('primary')
  const status = document.createElement('p')
  status.setAttribute('role', 'status')
  panel.append(title, help, controls)
  document.body.append(panel)
  const outline = document.createElement('div')
  outline.className = 'timed-tap-outline'
  outline.hidden = true
  document.body.append(outline)
  const map = heatmap(panel, outline)
  const speed = document.createElement('p')
  speed.id = 'timed-tap-speed'
  panel.append(buttons, status, speed)
  let region,
    anchor,
    pointer,
    geometry,
    generation,
    timing,
    remaining = 0,
    completed = 0
  let running = false,
    waiting = false,
    picking = false,
    busy = false,
    epoch = 0,
    timer,
    nextDue = 0
  const held = new Set()
  const idleDelay = () => 5 * (timing?.interval ?? 0)
  let statusKey = 'Select a screen region'
  let sequence = 0,
    lastStart,
    average = 0,
    lastUpdate = 0
  function showSpeed() {
    const stats = average
      ? t('Average dispatch: {0} ms · {1} taps/s', average.toFixed(1), (1000 / average).toFixed(1))
      : ''
    const hint =
      ready() && !live() ? t('Snapshots use slower ADB taps. Switch to live video for faster taps.') : ''
    speed.textContent = [stats, hint].filter(Boolean).join(' · ')
    speed.hidden = !speed.textContent
  }
  function savePreferences(includeRegion = false) {
    if (interval.value && interval.checkValidity()) saved.interval = Number(interval.value)
    if (count.value && count.checkValidity()) saved.count = Number(count.value)
    if (jitter.value && jitter.checkValidity()) saved.jitter = Number(jitter.value)
    saved.mode = coverage.value
    if (includeRegion && validRegion(region) && geometry) {
      saved.region = { ...region }
      saved.aspect = geometry.width / geometry.height
    }
    try {
      localStorage.setItem(storageKey, JSON.stringify(saved))
    } catch {
      /* The current session still works without storage. */
    }
  }
  function selectRegion(selection, key) {
    const size = extent()
    region = { ...selection }
    geometry = { width: size.width, height: size.height }
    generation = revision()
    statusKey = key
    map.clear()
  }
  function restoreRegion() {
    const size = extent()
    if (!ready() || !size.width || !size.height) return
    if (
      !validRegion(saved.region) ||
      Object.keys(fullRegion).every((k) => saved.region[k] === fullRegion[k])
    ) {
      selectRegion(fullRegion, 'Full screen selected')
    } else if (
      Number.isFinite(saved.aspect) &&
      Math.abs(size.width / size.height / saved.aspect - 1) <= 0.015
    ) {
      selectRegion(saved.region, 'Saved region restored. Check the screen, then start.')
    } else statusKey = 'Screen changed; select region again'
  }
  function sameFrame() {
    const size = extent()
    return (
      !!region &&
      !document.hidden &&
      !panel.hidden &&
      generation === revision() &&
      geometry.width === size.width &&
      geometry.height === size.height
    )
  }
  function valid() {
    return sameFrame() && ready()
  }
  function showOutline() {
    outline.hidden = !region || (panel.hidden && !picking) || !ready()
    if (outline.hidden) return
    const b = canvas.getBoundingClientRect()
    Object.assign(outline.style, {
      left: b.left + region.left * b.width + 'px',
      top: b.top + region.top * b.height + 'px',
      width: (region.right - region.left) * b.width + 'px',
      height: (region.bottom - region.top) * b.height + 'px',
    })
  }
  function render() {
    const active = running || waiting
    panel.classList.toggle('running', active)
    title.textContent = t('Timed region taps')
    help.textContent = t('Cmd+D / Ctrl+D starts or pauses; Esc stops. Stay on the intended screen.')
    intervalLabel.textContent = t('Interval (ms)')
    countLabel.textContent = t('Tap count')
    jitterLabel.textContent = t('Timing variation (±%)')
    coverageLabel.textContent = t('Region test pattern')
    coverage.options[0].text = t('Center')
    coverage.options[1].text = t('Nine-point coverage')
    coverage.options[2].text = t('Random sampling')
    full.textContent = t('Full area')
    map.describe()
    pick.textContent = t('Select region')
    toggle.textContent = t(
      waiting ? 'Keep paused' : running ? 'Pause' : remaining && timing ? 'Resume' : 'Start',
    )
    stop.textContent = t('Stop')
    close.textContent = t('Close')
    toggle.disabled = !active && (!valid() || busy || picking)
    full.disabled = pick.disabled = active || busy
    interval.disabled = count.disabled = jitter.disabled = coverage.disabled = active || busy
    stop.disabled = !running && !remaining && !picking
    status.textContent = t(statusKey, completed, timing?.count ?? 0, idleDelay())
    showSpeed()
    trigger.setAttribute('aria-pressed', String(!panel.hidden || picking))
    showOutline()
  }
  function pause(key = 'Paused: {0} / {1}') {
    epoch++
    clearTimeout(timer)
    running = false
    waiting = false
    held.clear()
    statusKey = key
    render()
  }
  function cancelPick() {
    if (!picking) return
    if (pointer !== undefined && canvas.hasPointerCapture(pointer)) canvas.releasePointerCapture(pointer)
    picking = false
    anchor = pointer = undefined
    panel.hidden = false
    canvas.classList.remove('timed-tap-selecting')
  }
  function reset(key = 'Select a screen region', discard = true) {
    cancelPick()
    if (discard || key !== 'Stopped') average = 0
    pause(key)
    remaining = completed = 0
    timing = undefined
    if (discard) {
      region = geometry = generation = undefined
      map.clear()
    }
    render()
  }
  function schedule(due) {
    const id = epoch
    // Schedule start to start. Never accumulate missed deadlines or send
    // another tap until the previous write has completed.
    nextDue = due
    async function tick() {
      if (!running || id !== epoch) return
      const now = performance.now()
      if (now < due) {
        timer = setTimeout(tick, Math.ceil(due - now))
        return
      }
      if (!valid()) return reset('Screen changed; select region again')
      busy = true
      const run = timing
      const current = () => running && id === epoch && valid()
      try {
        const point = regionPoint(region, completed, timing.mode)
        // Both paths use the frame already on screen. Only the phone-side
        // coordinate check needs to know the current physical display size.
        const mapped = mapRegionPoint(point, geometry, geometry)
        if (!mapped) return reset('Screen changed; select region again')
        sequence = (sequence + 1) >>> 0
        const gap = tapDelay(run.interval, run.jitter)
        const pointData = { ...mapped, ...geometry, interval_ms: gap }
        const event = live()
          ? { op: 'tap', seq: sequence, ...pointData }
          : { op: 'frame_tap', ...pointData }
        const dispatched = await sendTap(event, current)
        if (dispatched && timing === run) {
          if (lastStart !== undefined) {
            const delta = now - lastStart
            average = average ? average * 0.9 + delta * 0.1 : delta
          }
          lastStart = now
          completed++
          remaining--
          map.record(region, point)
        }
        if (id !== epoch && !(waiting && timing === run)) return
        if (!dispatched) return reset('Tap not confirmed; stopped')
        if (remaining <= 0) return pause('Completed: {0} / {1}')
        nextDue = now + gap
        if (running) statusKey = 'Running: {0} / {1}'
      } catch {
        if (id === epoch || (waiting && timing === run)) reset('Tap not confirmed; stopped')
      } finally {
        busy = false
        if (current() && remaining > 0) {
          if (now - lastUpdate >= 150 || completed === 1) {
            status.textContent = t(statusKey, completed, timing.count)
            showSpeed()
            lastUpdate = now
          }
          schedule(nextDue)
        } else render()
      }
    }
    const wait = due - performance.now()
    if (wait > 0) timer = setTimeout(tick, Math.ceil(wait))
    else void tick()
  }
  function startOrPause() {
    if (running || waiting) return pause()
    if (!valid() || busy || picking) return
    if (![interval, count, jitter].every((input) => input.checkValidity())) {
      notify(t('Use 10–3600000 ms, 1–9999 taps and 0–100% variation'))
      return
    }
    savePreferences(true)
    if (
      !remaining ||
      !timing ||
      timing.interval !== Number(interval.value) ||
      timing.count !== Number(count.value) ||
      timing.jitter !== Number(jitter.value) ||
      timing.mode !== coverage.value
    ) {
      timing = {
        interval: Number(interval.value),
        count: Number(count.value),
        jitter: Number(jitter.value),
        mode: coverage.value,
      }
      remaining = timing.count
      completed = 0
      average = 0
      map.clear()
    }
    resume(performance.now() + tapDelay(timing.interval, timing.jitter))
  }
  function resume(due) {
    waiting = false
    lastStart = undefined
    running = true
    epoch++
    statusKey = 'Running: {0} / {1}'
    render()
    schedule(due)
  }
  // Manual input suspends only this run. Never create a fresh run from an
  // idle timer or replay a backlog after a long press.
  function manualInput(hold) {
    if (!running && !waiting) return
    clearTimeout(timer)
    if (running) {
      epoch++
      running = false
      waiting = true
      statusKey = 'Manual input · {0} / {1} · Resumes after {2} ms idle'
      render()
    }
    if (hold) held.add(hold)
    if (!held.size) timer = setTimeout(whenIdle, idleDelay())
  }
  function release(hold) {
    if (held.delete(hold)) manualInput()
  }
  function whenIdle() {
    if (!waiting || held.size) return
    if (!sameFrame()) return reset('Screen changed; select region again')
    const pending = busy || inputActive()
    if (pending || !ready()) {
      timer = setTimeout(whenIdle, pending ? Math.min(timing.interval, 150) : 150)
      return
    }
    if (remaining && timing) resume(nextDue)
  }
  function selectPoint(event) {
    const b = canvas.getBoundingClientRect()
    return {
      x: clamp((event.clientX - b.left) / b.width, 0, 1),
      y: clamp((event.clientY - b.top) / b.height, 0, 1),
    }
  }
  function draw(point) {
    region = {
      left: Math.min(anchor.x, point.x),
      top: Math.min(anchor.y, point.y),
      right: Math.max(anchor.x, point.x),
      bottom: Math.max(anchor.y, point.y),
    }
    showOutline()
  }
  function consume(event) {
    event.preventDefault()
    event.stopImmediatePropagation()
  }
  canvas.addEventListener(
    'pointerdown',
    (event) => {
      if (!picking) return
      consume(event)
      if (!ready() || pointer !== undefined || !event.isPrimary) return
      pointer = event.pointerId
      canvas.setPointerCapture(pointer)
      anchor = selectPoint(event)
      draw(anchor)
    },
    true,
  )
  canvas.addEventListener(
    'pointermove',
    (event) => {
      if (!picking) return
      consume(event)
      if (event.pointerId === pointer) draw(selectPoint(event))
    },
    true,
  )
  canvas.addEventListener(
    'pointerup',
    (event) => {
      if (!picking) return
      consume(event)
      if (event.pointerId !== pointer) return
      draw(selectPoint(event))
      cancelPick()
      if (!ready() || !validRegion(region)) {
        reset('Select a screen region')
        return
      }
      selectRegion(region, 'Region selected')
      savePreferences(true)
      render()
    },
    true,
  )
  canvas.addEventListener(
    'pointercancel',
    (event) => {
      if (picking) {
        consume(event)
        reset()
      }
    },
    true,
  )
  full.onclick = () => {
    if (!ready()) return notify(t('Connect to the phone first'))
    reset()
    selectRegion(fullRegion, 'Full screen selected')
    savePreferences(true)
    render()
  }
  pick.onclick = () => {
    if (!ready()) return notify(t('Connect to the phone first'))
    reset()
    picking = true
    panel.hidden = true
    canvas.classList.add('timed-tap-selecting')
    notify(t('Drag a rectangle on the phone screen'))
    render()
  }
  toggle.onclick = startOrPause
  stop.onclick = () => reset('Stopped', false)
  close.onclick = () => {
    reset()
    panel.hidden = true
    render()
  }
  trigger.onclick = () => {
    if (picking) return reset()
    if (!panel.hidden) return close.click()
    panel.hidden = false
    if (!region) restoreRegion()
    render()
  }
  for (const input of [interval, count, jitter, coverage])
    input.oninput = () => {
      if (!running) {
        savePreferences()
        reset(region ? 'Region selected' : 'Select a screen region', false)
      }
    }
  // Prefer native click. A touch immediately after a drag may have no
  // synthetic click; allow one delayed pointerup fallback for that button.
  for (const control of [full, pick, toggle, stop, close, trigger]) {
    const activate = control.onclick
    let touch,
      fallback,
      handledAt = -Infinity
    control.onclick = (event) => {
      clearTimeout(fallback)
      if (event.detail && performance.now() - handledAt < 500) return
      activate?.(event)
    }
    control.addEventListener('pointerdown', (event) => {
      if (event.isPrimary && event.pointerType === 'touch')
        touch = { id: event.pointerId, x: event.clientX, y: event.clientY }
    })
    control.addEventListener('pointercancel', () => {
      touch = undefined
      clearTimeout(fallback)
    })
    control.addEventListener('pointerup', (event) => {
      if (touch?.id !== event.pointerId) return
      const start = touch
      touch = undefined
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 12 || control.disabled) return
      clearTimeout(fallback)
      fallback = setTimeout(() => {
        if (control.disabled || !control.getClientRects().length) return
        handledAt = performance.now()
        activate?.(event)
      }, 160)
    })
  }
  // Keep the pause and stop controls available while the user is interacting.
  const outside = (event) => !panel.contains(event.target) && !trigger.contains(event.target)
  document.addEventListener(
    'pointerdown',
    (event) => {
      if (outside(event)) manualInput('pointer:' + event.pointerId)
    },
    true,
  )
  for (const type of ['pointerup', 'pointercancel']) {
    window.addEventListener(type, (event) => release('pointer:' + event.pointerId), true)
  }
  for (const type of ['wheel', 'input', 'paste', 'compositionstart', 'compositionend']) {
    document.addEventListener(
      type,
      (event) => {
        if (outside(event)) manualInput()
      },
      true,
    )
  }
  window.addEventListener('keyup', (event) => release('key:' + (event.code || event.key)), true)
  window.addEventListener('blur', () => {
    if (waiting) {
      held.clear()
      manualInput()
    }
  })
  window.addEventListener(
    'keydown',
    (event) => {
      if (panel.hidden && !picking) return
      if (event.key === 'Escape') {
        consume(event)
        reset('Stopped', picking)
        return
      }
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === 'd'
      ) {
        consume(event)
        if (!event.repeat) startOrPause()
      } else if (
        !['Meta', 'Control', 'Alt', 'Shift'].includes(event.key) &&
        !panel.contains(event.target)
      )
        manualInput('key:' + (event.code || event.key))
    },
    true,
  )
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) reset('Stopped')
  })
  window.addEventListener('pagehide', () => reset('Stopped'))
  window.addEventListener('resize', showOutline)
  window.addEventListener('scroll', showOutline, true)
  new ResizeObserver(showOutline).observe(canvas)
  onLanguageChange(render)
  render()
  return { reset: () => reset('Screen changed; select region again') }
}
