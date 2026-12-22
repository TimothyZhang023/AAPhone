// Keep the displayed automatic target in sync with VideoOptions::resolve.
// Explicit targets are independent of resolution, codec and frame rate.
export function targetMbps(size, fps, mbps = 0) {
  return mbps || { 0: 16, 1920: 12, 1600: 9, 1080: 6, 720: 3 }[size] * (fps === 60 ? 1.5 : 1)
}
export function streamSummary(codec, width, height, size, fps, mbps) {
  const name = codec === 'h265' ? 'H.265' : 'H.264'
  return name + ' · ' + width + ' × ' + height + ' · 目标 ' + targetMbps(size, fps, mbps) + ' Mbps'
}

export function bitrateMenu(select, size, fps, mbps) {
  const auto = targetMbps(size, fps)
  select.replaceChildren(
    new Option('自动 · ' + auto + ' Mbps', '0'),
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

export function frameRate(label, bandwidth) {
  let timer, count, start, bytes, measured
  function reset() {
    clearInterval(timer)
    timer = undefined
    count = bytes = 0
    measured = false
    label.textContent = '— FPS'
    bandwidth.textContent = '— Mbps'
  }
  function begin() {
    if (timer !== undefined) return
    start = performance.now()
    timer = setInterval(() => {
      const now = performance.now()
      const elapsed = now - start
      label.textContent = Math.round((count * 1000) / elapsed) + ' FPS'
      if (measured) bandwidth.textContent = formatBandwidth(bytes, elapsed)
      count = bytes = 0
      start = now
    }, 1000)
  }
  reset()
  return {
    reset,
    received(size) {
      if (size === undefined) {
        measured = false
        bytes = 0
        bandwidth.textContent = '— Mbps'
        return
      }
      if (!Number.isSafeInteger(size) || size < 0) return
      begin()
      measured = true
      bytes += size
    },
    tick() {
      begin()
      count++
    },
  }
}

const labels = {
  auto: '自动旋转',
  lock: '锁定当前方向',
  portrait: '竖屏',
  landscape: '横屏',
  reverse_landscape: '反向横屏',
  reverse_portrait: '倒置竖屏',
}

// The lock belongs to display 0 on Android. Never infer it from the browser viewport.
export function rotationPanel({ select, force, status, apply }, request) {
  select.replaceChildren(...Object.entries(labels).map(([value, name]) => new Option(name, value)))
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
    status.textContent = change ? '正在应用…' : '正在读取手机方向…'
    try {
      const result = await request(change || {})
      if (id !== revision) return
      select.value = result.mode
      supported = typeof result.forced === 'boolean'
      force.checked = !!result.forced
      const current = labels[result.actual]
      const fixed = result.mode !== 'auto'
      status.textContent = [
        fixed ? '已锁定' + labels[result.mode] : labels.auto,
        current && '当前' + current,
        fixed && current && result.mode !== result.actual && '应用指定了其他方向',
      ]
        .filter(Boolean)
        .join(' · ')
      select.disabled = false
      update()
    } catch {
      if (id !== revision) return
      status.textContent = '无法确认方向，请检查手机连接和系统支持。'
    } finally {
      if (id === revision) {
        apply.textContent = select.disabled ? '重新读取' : '应用方向'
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
  return () => sync()
}
