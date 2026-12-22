// Keep the displayed automatic target in sync with VideoOptions::resolve.
// Explicit targets are independent of resolution, codec and frame rate.
export const minAutoMbps = 4
export function targetMbps(size, fps, mbps = 0) {
  const base = { 0: 16, 1920: 12, 1600: 9, 1080: 6, 720: 3 }[size]
  return mbps || Math.max(minAutoMbps, base * (fps === 60 ? 1.5 : 1))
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
  let timer, count, start, bytes, measured, native, previous
  function reset() {
    clearInterval(timer)
    timer = native = previous = undefined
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
      const quality = native?.getVideoPlaybackQuality?.()
      const shown = displayedFrames(previous, quality, count)
      previous = quality
      label.textContent = Math.round((shown * 1000) / elapsed) + ' FPS'
      if (measured) bandwidth.textContent = formatBandwidth(bytes, elapsed)
      report(now)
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

// packetsLost is an RTP sequence estimate. Late arrivals can reduce it.
// A fresh receiver, missing counters and an idle second have no denominator.
export function packetLoss(previous, sample) {
  if (
    !previous ||
    !sample ||
    previous.ssrc !== sample.ssrc ||
    previous.id !== sample.id ||
    !(sample.timestamp > previous.timestamp)
  )
    return
  if (
    ![previous.packetsReceived, previous.packetsLost, sample.packetsReceived, sample.packetsLost].every(
      Number.isSafeInteger,
    )
  )
    return
  const received = sample.packetsReceived - previous.packetsReceived
  const lost = sample.packetsLost - previous.packetsLost
  if (
    !Number.isSafeInteger(received) ||
    !Number.isSafeInteger(lost) ||
    received < 0 ||
    received + lost <= 0
  )
    return
  return (Math.max(0, lost) * 100) / (received + lost)
}

// Show only measured values for this session. An ICE RTT belongs to the
// media path. A WebSocket Pong times the authenticated control connection.
export function linkStats(path, protocol, delay, loss, info) {
  let media, control, last, current, rtc
  const fresh = (sample, now) => sample && now - sample.at < 4000
  function render(now) {
    const video = rtc && fresh(media, now)
    const sample = video ? media : fresh(control, now) ? control : undefined
    const ms = sample?.ms
    delay.textContent = ms === undefined ? '— ms' : ms < 1 ? '<1 ms' : Math.round(ms) + ' ms'
    const still = path.textContent === '截图'
    const source = video ? '视频 ICE' : rtc ? '控制通道' : 'WebSocket'
    delay.title = still
      ? '单张截图从请求到接收完成的耗时'
      : source + '往返时间（RTT），不含手机处理与视频解码'
    const percentage = packetLoss(last, current)
    loss.textContent =
      '丢包 ' +
      (percentage === undefined
        ? '—'
        : percentage > 0 && percentage < 0.1
          ? '<0.1%'
          : Number(percentage.toFixed(1)) + '%')
    last = current
    if (!info.hidden) {
      info.textContent = still
        ? '截图请求耗时 ' + delay.textContent + '，包含手机采集和下载。'
        : source +
          ' 往返延迟 ' +
          delay.textContent +
          ' · ' +
          (rtc
            ? '视频 RTP ' + loss.textContent + '，无新包时显示 —。'
            : 'TCP 重传由系统处理，无法读取丢包率。')
    }
  }
  function reset() {
    media = control = last = current = undefined
    rtc = false
    path.textContent = '—'
    protocol.textContent = ''
    info.hidden = true
    info.textContent = ''
    render(performance.now())
  }
  reset()
  return {
    reset,
    route(name, transport) {
      const next = transport?.toUpperCase() || '…'
      if (name === path.textContent && next === protocol.textContent) return
      rtc = name === 'WebRTC'
      media = last = current = undefined
      path.textContent = name
      protocol.textContent = next
      info.hidden = false
      loss.title = rtc ? '最近一秒视频 RTP 丢包率，无有效样本时显示 —' : 'TCP 不提供网络丢包率'
      render(performance.now())
    },
    timing(ms) {
      if (Number.isFinite(ms) && ms >= 0) control = { ms, at: performance.now() }
    },
    receiver(sample, seconds) {
      current = sample
      if (Number.isFinite(seconds) && seconds >= 0) media = { ms: seconds * 1000, at: performance.now() }
    },
    render,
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
