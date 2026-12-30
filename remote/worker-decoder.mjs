// A small display-clock jitter buffer, not a media playback clock. Use PTS
// spacing when animation packets arrive in bursts; never delay a lone idle
// update, and shed old decoded pictures instead of accumulating latency.
export class AdaptiveFramePacer {
  constructor(
    paint,
    release,
    {
      request = (cb) => requestAnimationFrame(cb),
      cancel = (id) => cancelAnimationFrame(id),
      now = () => performance.now(),
    } = {},
  ) {
    Object.assign(this, { paint, release, request, cancel, now })
    this.frames = []
    this.jitter = 0
    this.maxHold = 33
  }

  resetTiming() {
    this.previousArrival = this.previousPTS = this.lastPaint = this.lastPTS = undefined
    this.jitter = 0
  }

  reset() {
    if (this.callback !== undefined) this.cancel(this.callback)
    this.callback = undefined
    for (const { frame } of this.frames) this.release(frame)
    this.frames.length = 0
    this.resetTiming()
  }

  push(frame) {
    const arrival = this.now()
    const pts = frame.timestamp / 1000
    const sourceGap = pts - this.previousPTS
    const arrivalGap = arrival - this.previousArrival
    // Sparse screen updates or encoder timestamp restarts should not inherit
    // a stale playout clock. Retain the last visible canvas until this paints.
    if (this.previousPTS !== undefined && (sourceGap <= 0 || sourceGap > 100 || arrivalGap > 100)) {
      this.reset()
    } else if (this.previousPTS !== undefined) {
      const variation = Math.min(50, Math.abs(arrivalGap - sourceGap))
      this.jitter = this.jitter * 0.8 + variation * 0.2
    }
    this.previousPTS = pts
    this.previousArrival = arrival
    if (this.frames.length >= 2) this.release(this.frames.shift().frame)
    this.frames.push({ frame, pts, arrival })
    this.schedule()
  }

  schedule() {
    if (this.callback !== undefined || !this.frames.length) return
    this.callback = this.request((now) => {
      this.callback = undefined
      this.tick(now)
    })
  }

  tick(now) {
    if (!this.frames.length) return
    // A burst more than two display ticks behind is no longer useful.
    while (
      this.frames.length > 1 &&
      (now - this.frames[0].arrival > 50 || this.frames.at(-1).pts - this.frames[0].pts > 50)
    ) {
      this.release(this.frames.shift().frame)
    }
    const head = this.frames[0]
    if (this.lastPaint !== undefined) {
      const spacing = Math.max(0, Math.min(33, head.pts - this.lastPTS))
      const cushion =
        this.jitter > 5 && this.frames.length === 1
          ? Math.min(this.maxHold, Math.max(16, this.jitter * 1.5))
          : 0
      const due = Math.min(
        head.arrival + this.maxHold,
        Math.max(this.lastPaint + spacing, head.arrival + cushion),
      )
      // rAF timestamps are nominal vsync times and may differ from now.
      if (now + 2 < due) {
        this.schedule()
        return
      }
    }
    this.frames.shift()
    this.lastPaint = now
    this.lastPTS = head.pts
    try {
      this.paint(head.frame)
    } finally {
      this.release(head.frame)
      this.schedule()
    }
  }
}

// The worker owns compressed dependencies. Two transferable frame credits
// allow a tiny presentation queue while keeping memory and lag bounded.
export class WorkerDecoder {
  constructor({ codec, width, height, fps, config, paint, resync, fail }) {
    this.pendingCount = 0
    this.pendingBytes = 0
    this.maxPending = Math.max(16, fps)
    this.worker = new Worker(new URL('./decoder-worker.mjs', import.meta.url), { type: 'module' })
    this.worker.onerror = fail
    this.worker.onmessageerror = fail
    this.pacer = new AdaptiveFramePacer(
      (frame) => {
        try {
          paint(frame)
        } catch {
          fail()
        }
      },
      (frame) => {
        frame.close()
        if (this.state !== 'closed') this.worker.postMessage({ type: 'painted' })
      },
    )
    this.worker.onmessage = ({ data }) => {
      if (data.type === 'consumed') {
        this.pendingCount--
        this.pendingBytes -= data.size
      } else if (data.type === 'resync') resync()
      else if (data.type === 'error') fail()
      else if (data.type === 'frame') {
        if (this.state === 'closed') return data.frame.close()
        this.pacer.push(data.frame)
      }
    }
    this.worker.postMessage({ type: 'configure', codec, width, height, fps, config })
  }

  push(bytes, key, timestamp) {
    if (
      this.state === 'closed' ||
      this.pendingCount >= this.maxPending ||
      this.pendingBytes + bytes.byteLength > 6 * 1024 * 1024
    )
      return false
    this.pendingCount++
    this.pendingBytes += bytes.byteLength
    this.worker.postMessage({ type: 'chunk', bytes, key, timestamp }, [bytes.buffer])
    return true
  }

  close() {
    this.state = 'closed'
    this.pacer.reset()
    this.worker.onmessage = this.worker.onerror = this.worker.onmessageerror = null
    this.worker.terminate()
  }
}
