import { onLanguageChange, t } from './i18n.mjs'
// One list for the desktop toolbar, browser shortcuts and both settings forms.
export function resolutionMenu(select, style = 'toolbar') {
  const current = select.value
  select.replaceChildren(
    new Option(t('Native'), '0'),
    new Option(t('Fit'), 'window'),
    ...[720, 1080, 1600, 1920].map(
      (size) =>
        new Option(
          (style === 'detail' ? t('Longest edge ') : '') + size + (style === 'compact' ? '' : ' px'),
          String(size),
        ),
    ),
  )
  select.value = current || '0'
}

// Select by the visible phone area in physical pixels, including monitor
// scaling. A small dead band avoids toggling encoders at a size boundary.
export function windowPreset(edge, previous) {
  const current = previous === 0 ? Infinity : previous
  return (
    [720, 1080, 1600, 1920].find(
      (size) => edge <= size * (current === undefined ? 1 : size < current ? 0.94 : 1.06),
    ) ?? 0
  )
}

// Keep the full-height picture when a rotated phone or portrait monitor needs
// extra width. Both PC clients collapse the right column before the left.
export function bindWorkspace(root) {
  function panel(id, flag) {
    const button = document.getElementById(id)
    const target = document.getElementById(button.getAttribute('aria-controls'))
    let pinned = false
    function show(visible) {
      root.classList.toggle(flag, visible)
      button.setAttribute('aria-expanded', String(visible))
    }
    button.onclick = () => {
      pinned = !pinned
      show(pinned)
    }
    return (fits, available) => {
      // Don't hide a focused search or control as the phone rotates.
      if (fits) pinned = false
      else if (
        available &&
        button.hidden &&
        target.querySelector('input:focus, textarea:focus, select:focus')
      )
        pinned = true
      button.hidden = !available || fits
      show(available && (fits || pinned))
    }
  }
  const device = panel('toggle-rail', 'with-panel')
  const details = panel('toggle-inspector', 'with-inspector')
  let previous, width, height
  return (aspect, w = window.innerWidth, h = window.innerHeight) => {
    if (aspect === previous && w === width && h === height) return
    previous = aspect
    width = w
    height = h
    if (aspect === null) {
      device(false, false)
      details(false, false)
      return
    }
    const compact = w <= 1090 || h >= 1300
    const rail = compact ? 212 : Math.max(232, Math.min(302, w * 0.21))
    const inspector = compact ? 287 : Math.max(306, Math.min(412, w * 0.277))
    root.style.setProperty('--rail-width', rail + 'px')
    root.style.setProperty('--inspector-width', inspector + 'px')
    // Header + tools occupy 102 or 106 px. Use the same frame allowances as fitPhoneFrame.
    const free = w - 26 - Math.max(0, h - (h <= 805 ? 102 : 106) - 54) * aspect
    device(free >= rail, true)
    details(free >= rail + inspector, w >= 880)
  }
}

// Include the frame, bottom navigation and a little breathing room for the shadow.
export function fitPhoneFrame(frame, viewport, width, height) {
  const scale = Math.max(
    0,
    Math.min((viewport.clientWidth - 26) / width, (viewport.clientHeight - 54) / height),
  )
  frame.style.width = Math.floor(width * scale) + 'px'
  frame.style.height = Math.floor(height * scale) + 'px'
  frame.style.setProperty(
    '--corner',
    Math.max(12, Math.min(30, Math.min(width, height) * scale * 0.072)) + 'px',
  )
  return Math.round(Math.max(width, height) * scale * window.devicePixelRatio)
}

export function bindTheme(fallback, changed = () => {}) {
  const key = 'aaphone.theme'
  const menus = document.querySelectorAll('select[data-theme-menu]')
  const system = matchMedia('(prefers-color-scheme: dark)')
  const meta = document.querySelector('meta[name="theme-color"]')
  const labels = { light: 'Light', dark: 'Dark', auto: 'Auto' }
  let mode = fallback
  function paint() {
    const theme = mode === 'auto' ? (system.matches ? 'dark' : 'light') : mode
    document.documentElement.dataset.theme = theme
    if (meta)
      meta.content = getComputedStyle(document.documentElement).getPropertyValue('--surface').trim()
  }
  function apply(value) {
    mode = Object.hasOwn(labels, value) ? value : fallback
    for (const menu of menus) menu.value = mode
    paint()
    changed(mode)
  }
  function refreshLabels() {
    for (const menu of menus) {
      menu.replaceChildren(...Object.entries(labels).map(([id, text]) => new Option(t(text), id)))
      menu.value = mode
    }
  }
  refreshLabels()
  onLanguageChange(refreshLabels)
  for (const menu of menus) {
    menu.onchange = () => {
      apply(menu.value)
      try {
        localStorage.setItem(key, mode)
      } catch {
        // Private browsing still supports changing themes for this session.
      }
    }
  }
  try {
    mode = localStorage.getItem(key) || fallback
  } catch {
    // Use the client default if storage is disabled.
  }
  apply(mode)
  system.addEventListener('change', () => {
    if (mode === 'auto') paint()
  })
  window.addEventListener('storage', (event) => {
    if (event.key === key || event.key === null) apply(event.newValue)
  })
}

export function screenMode(value) {
  return value === 'wake' || value === 'off' ? value : 'keep'
}

export function fillScreenMenu(menu, value) {
  menu.replaceChildren(
    new Option(t('Keep as is'), 'keep'),
    new Option(t('Wake screen on connect'), 'wake'),
    new Option(t('Turn off display only'), 'off'),
  )
  menu.value = screenMode(value)
}

// Keep the displayed automatic target in sync with VideoOptions::resolve.
// Explicit targets are independent of resolution, codec and frame rate.
export const minAutoMbps = 4
export function targetMbps(size, fps, mbps = 0) {
  const base = { 0: 16, 1920: 12, 1600: 9, 1080: 6, 720: 3 }[size]
  return mbps || Math.max(minAutoMbps, base * (fps === 60 ? 1.5 : 1))
}
export function streamSummary(codec, width, height, size, fps, mbps) {
  const name = codec === 'h265' ? 'H.265' : 'H.264'
  return name + ' · ' + width + ' × ' + height + t(' · target {0} Mbps', targetMbps(size, fps, mbps))
}

export function bitrateMenu(select, size, fps, mbps) {
  const auto = targetMbps(size, fps)
  select.replaceChildren(
    new Option(t('Auto · {0} Mbps', auto), '0'),
    ...[1, 2, 4, 6, 8, 12, 16, 20, 24, 32, 48].map((n) => new Option(n + ' Mbps', String(n))),
  )
  select.value = String(mbps)
}

// Decimal bit/s of compressed video received, independent of the configured
// encoder target. A still screen can deliver zero bytes on a healthy link.
export function formatBandwidth(bytes, elapsedMs) {
  const kbps = (bytes * 8) / elapsedMs
  if (kbps >= 1000) return (kbps / 1000).toFixed(kbps >= 100000 ? 0 : 1) + ' Mbps'
  return (kbps > 0 && kbps < 1 ? '<1' : Math.round(kbps)) + ' kbps'
}

// A busy main thread can miss callbacks even when the compositor got
// every frame. Count only submissions, never the configured or decoded FPS.
export function presentedFrames(video) {
  let last, fallback
  return (metadata) => {
    const count = metadata?.presentedFrames
    if (Number.isSafeInteger(count) && count >= 0) {
      const delta = last == null || count < last ? Math.min(count, 1) : count - last
      last = count
      // loadeddata can expose a still first frame before the first callback.
      if (fallback !== undefined) {
        fallback = undefined
        return 0
      }
      return delta
    }
    const stats = video.getVideoPlaybackQuality?.()
    const shown = stats?.totalVideoFrames - stats?.droppedVideoFrames
    if (!Number.isSafeInteger(shown) || shown < 0) {
      fallback = 0
      return 1
    }
    const delta = shown - (fallback ?? 0)
    fallback = shown
    return delta < 0 ? Math.min(shown, 1) : delta
  }
}

// A compositor submission may still be dropped. Some native players
// do not publish quality counters for live streams, or reset on resize.
export function displayedFrames(previous, current, submitted) {
  const total = current?.totalVideoFrames - previous?.totalVideoFrames
  const dropped = current?.droppedVideoFrames - previous?.droppedVideoFrames
  return total > 0 && dropped >= 0 && dropped <= total ? total - dropped : submitted
}

export function frameRate(label, bandwidth, report = () => {}) {
  let timer, count, start, bytes, native, previous
  function reset() {
    clearInterval(timer)
    timer = native = previous = undefined
    count = bytes = 0
    label.textContent = '— FPS'
    bandwidth.textContent = '— Mbps'
  }
  function begin() {
    if (timer !== undefined) return
    start = performance.now()
    timer = setInterval(() => {
      const now = performance.now()
      const elapsed = now - start
      const quality = native?.getVideoPlaybackQuality?.()
      const shown = displayedFrames(previous, quality, count)
      previous = quality
      label.textContent = Math.round((shown * 1000) / elapsed) + ' FPS'
      bandwidth.textContent = formatBandwidth(bytes, elapsed)
      report(now)
      count = bytes = 0
      start = now
    }, 1000)
  }
  reset()
  return {
    reset,
    received(size) {
      if (!Number.isSafeInteger(size) || size < 0) return
      begin()
      bytes += size
    },
    tick(frames = 1, video) {
      if (video !== native) {
        native = video
        previous = undefined
      }
      begin()
      count += frames
    },
  }
}

// Expire stale timing samples even if the last video frame stays on screen.
export function linkStats(path, protocol, delay, info) {
  let last, route
  onLanguageChange(() => {
    if (route) path.textContent = route === 'JPEG' ? route : t(route)
    render(performance.now())
  })
  function render(now) {
    const ms = last && now - last.at < 4000 ? last.ms : undefined
    delay.textContent = ms === undefined ? '— ms' : ms < 1 ? '<1 ms' : Math.round(ms) + ' ms'
    const still = route === 'Screenshot'
    delay.title = still
      ? t('Time from requesting a screenshot to receiving it')
      : t('WebSocket round-trip time (RTT), excluding phone processing and video decoding')
    if (!info.hidden) {
      info.textContent = still
        ? t('Screenshot request took {0}, including capture and download.', delay.textContent)
        : t(
            'WebSocket round trip took {0}, excluding phone processing and video decoding.',
            delay.textContent,
          )
    }
  }
  function reset() {
    last = undefined
    route = undefined
    path.textContent = '—'
    protocol.textContent = ''
    info.hidden = true
    info.textContent = ''
    render(performance.now())
  }
  reset()
  return {
    reset,
    route(name, transport = 'TCP') {
      if (name === route && protocol.textContent === transport) return
      last = undefined
      route = name
      path.textContent = name === 'JPEG' ? name : t(name)
      protocol.textContent = transport
      info.hidden = false
      render(performance.now())
    },
    timing(ms) {
      if (Number.isFinite(ms) && ms >= 0) last = { ms, at: performance.now() }
    },
    render,
  }
}

const rotationLabels = () => ({
  auto: t('Auto-rotate'),
  lock: t('Lock current rotation'),
  portrait: t('Portrait'),
  landscape: t('Landscape'),
  reverse_landscape: t('Reverse landscape'),
  reverse_portrait: t('Reverse portrait'),
})

// The lock belongs to display 0 on Android. Never infer it from the browser viewport.
export function rotationPanel({ select, force, status, apply }, request) {
  let labels, lastResult
  function describe(result) {
    const current = labels[result.actual]
    const fixed = result.mode !== 'auto'
    status.textContent = [
      fixed ? t('Locked to {0}', labels[result.mode]) : labels.auto,
      current && t('Current orientation · {0}', current),
      fixed && current && result.mode !== result.actual && t('The app selected a different orientation'),
    ]
      .filter(Boolean)
      .join(' · ')
  }
  function relabel() {
    labels = rotationLabels()
    const previous = select.value
    select.replaceChildren(...Object.entries(labels).map(([value, name]) => new Option(name, value)))
    if (previous) select.value = previous
    if (lastResult) {
      describe(lastResult)
      apply.textContent = t('Apply')
    }
    if (lastResult === null) {
      status.textContent = t("Can't read rotation. Check the connection and phone support.")
      apply.textContent = t('Check again')
    }
  }
  relabel()
  let supported = false,
    revision = 0
  function update() {
    force.disabled = select.disabled || select.value === 'auto' || !supported
    if (select.value === 'auto') force.checked = false
  }
  select.onchange = update
  async function sync(change) {
    const id = ++revision
    apply.disabled = select.disabled = force.disabled = true
    status.textContent = change ? t('Applying…') : t('Reading phone rotation…')
    try {
      const result = await request(change || {})
      if (id !== revision) return
      select.value = result.mode
      supported = typeof result.forced === 'boolean'
      force.checked = !!result.forced
      lastResult = result
      describe(result)
      select.disabled = false
      update()
    } catch {
      if (id !== revision) return
      lastResult = null
      status.textContent = t("Can't read rotation. Check the connection and phone support.")
    } finally {
      if (id === revision) {
        apply.textContent = select.disabled ? t('Check again') : t('Apply')
        apply.disabled = false
      }
    }
  }
  apply.onclick = () =>
    void sync(
      select.disabled
        ? undefined
        : {
            mode: select.value,
            ...(supported ? { force: force.checked } : {}),
          },
    )
  return Object.assign(() => sync(), { relabel })
}
