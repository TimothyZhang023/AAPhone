import {
  AdaptiveFramePacer,
  cachedDecoderConfig,
  DecodeQueue,
  resolveDecoderConfig,
  videoChunk,
} from './mse.mjs'

let decoder,
  config,
  baseParams,
  preferredAcceleration = 'prefer-hardware',
  activeAcceleration = 'prefer-hardware',
  queue,
  pending,
  pacer,
  offscreen,
  offscreenCtx,
  sampleCanvas,
  sampleCtx,
  hasPaintedOffscreen = false,
  renderMode = 'transfer',
  maxEdge = 0,
  inFlight = 0,
  waiting = true,
  newest = 0,
  configuring = false,
  configGeneration = 0,
  staged = [],
  unackedCount = 0,
  unackedBytes = 0,
  decodedSinceReport = 0,
  coalescedSinceReport = 0,
  failed = false

function sameBytes(a, b) {
  return !!a && !!b && a.length === b.length && a.every((v, i) => v === b[i])
}

function flushConsumed(force = false) {
  if (!unackedCount) return
  if (!force && unackedCount < 4 && unackedBytes < 512 * 1024) return
  const count = unackedCount
  const size = unackedBytes
  unackedCount = 0
  unackedBytes = 0
  self.postMessage({ type: 'consumed', count, size })
}

function takeAccounting() {
  const result = {
    decoded: decodedSinceReport,
    coalesced: coalescedSinceReport,
    consumedCount: unackedCount,
    consumedBytes: unackedBytes,
  }
  decodedSinceReport = 0
  coalescedSinceReport = 0
  unackedCount = 0
  unackedBytes = 0
  return result
}

function fail() {
  if (!failed) {
    failed = true
    configuring = false
    staged.length = 0
    pacer?.reset()
    pending?.close()
    pending = undefined
    if (decoder && decoder.state !== 'closed') decoder.close()
    decoder = undefined
    self.postMessage({ type: 'error' })
  }
}

function reportMode() {
  if (!failed) {
    self.postMessage({
      type: 'mode',
      mode: renderMode,
      hardwareAcceleration: activeAcceleration,
    })
  }
}

function reportPainted(width, height, timestamp) {
  if (failed) return
  self.postMessage({
    type: 'painted',
    width,
    height,
    timestamp,
    ...takeAccounting(),
  })
}

function ensureWorkerPacer(fps) {
  if (pacer) {
    pacer.setFps(fps)
    return
  }
  const hasRaf =
    typeof self.requestAnimationFrame === 'function' && typeof self.cancelAnimationFrame === 'function'
  pacer = new AdaptiveFramePacer(
    (frame) => {
      if (failed) return
      if (renderMode === 'offscreen' && offscreenCtx) {
        const w = frame.displayWidth
        const h = frame.displayHeight
        const longest = Math.max(w, h)
        const scale = maxEdge > 0 && longest > maxEdge ? maxEdge / longest : 1
        const bw = Math.max(1, Math.round(w * scale))
        const bh = Math.max(1, Math.round(h * scale))
        if (offscreen.width !== bw || offscreen.height !== bh) {
          offscreen.width = bw
          offscreen.height = bh
        }
        offscreenCtx.drawImage(frame, 0, 0, bw, bh)
        hasPaintedOffscreen = true
        reportPainted(w, h, frame.timestamp)
      }
    },
    (frame) => frame.close(),
    hasRaf
      ? {
          fps,
          request: (cb) => self.requestAnimationFrame(cb),
          cancel: (id) => self.cancelAnimationFrame(id),
        }
      : {
          fps,
          request: (cb) => setTimeout(() => cb(performance.now()), 0),
          cancel: (id) => clearTimeout(id),
        },
  )
}

function sendTransferFrame() {
  if (inFlight >= 2 || !pending || failed || renderMode !== 'transfer') return
  const frame = pending
  pending = undefined
  inFlight++
  try {
    self.postMessage({ type: 'frame', frame, ...takeAccounting() }, [frame])
  } catch {
    frame.close()
    fail()
  }
}

function handleDecoded(frame) {
  decodedSinceReport++
  if (newest - frame.timestamp > 100000) {
    coalescedSinceReport++
    frame.close()
    return
  }
  if (renderMode === 'offscreen') {
    if (pacer.push(frame, newest)) coalescedSinceReport++
    return
  }
  if (pending) {
    pending.close()
    coalescedSinceReport++
  }
  pending = frame
  sendTransferFrame()
}

function applyResolved(resolved, generation) {
  if (failed || generation !== configGeneration) return
  configuring = false
  if (!resolved.supported) {
    staged.length = 0
    return fail()
  }
  activeAcceleration = resolved.hardwareAcceleration
  const current = new VideoDecoder({
    output(frame) {
      if (failed || decoder !== current) return frame.close()
      queue.output(current.decodeQueueSize)
      handleDecoded(frame)
    },
    error() {
      if (decoder !== current) return
      if (preferredAcceleration === 'prefer-hardware' && activeAcceleration === 'prefer-hardware') {
        preferredAcceleration = 'no-preference'
        configure()
        self.postMessage({ type: 'resync' })
        return
      }
      fail()
    },
  })
  decoder = current
  try {
    current.configure(resolved.config)
  } catch {
    if (preferredAcceleration === 'prefer-hardware') {
      preferredAcceleration = 'no-preference'
      configure()
      return
    }
    return fail()
  }
  waiting = true
  reportMode()
  if (staged.length) {
    const queued = staged
    staged = []
    for (const chunk of queued) {
      if (failed || decoder !== current || configuring) break
      decodeChunk(chunk)
    }
  }
}

function configure() {
  configGeneration++
  const generation = configGeneration
  pacer?.reset()
  pending?.close()
  pending = undefined
  staged.length = 0
  flushConsumed(true)
  if (decoder && decoder.state !== 'closed') decoder.close()
  decoder = undefined
  newest = 0
  waiting = true
  queue.reset(config.byteLength)
  const cached = cachedDecoderConfig(baseParams, preferredAcceleration)
  if (cached) {
    configuring = false
    applyResolved(cached, generation)
    return
  }
  configuring = true
  void resolveDecoderConfig(baseParams, preferredAcceleration).then(
    (resolved) => applyResolved(resolved, generation),
    () => {
      if (generation === configGeneration) fail()
    },
  )
}

function decodeChunk({ bytes, key, timestamp }) {
  if (waiting && !key) {
    flushConsumed(true)
    return
  }
  if (queue.full(decoder.decodeQueueSize, bytes.byteLength)) {
    configure()
    if (!key) {
      flushConsumed(true)
      self.postMessage({ type: 'resync' })
      return
    }
    if (configuring) {
      staged.push({ bytes, key, timestamp })
      return
    }
  }
  waiting = false
  newest = timestamp
  decoder.decode(new EncodedVideoChunk(videoChunk(config, bytes, key, timestamp)))
  flushConsumed(false)
}

function setupPresentation(data) {
  if (data.canvas) {
    offscreen = data.canvas
    try {
      offscreenCtx = offscreen.getContext('2d', { alpha: false })
    } catch {
      offscreenCtx = undefined
    }
  }
  maxEdge = Number.isFinite(data.maxEdge) && data.maxEdge > 0 ? data.maxEdge : 0
  if (offscreenCtx && typeof self.requestAnimationFrame === 'function') {
    renderMode = 'offscreen'
    ensureWorkerPacer(data.fps)
    return
  }
  renderMode = 'transfer'
}

self.onmessage = ({ data }) => {
  if (failed) return
  try {
    if (data.type === 'configure') {
      config = data.config
      preferredAcceleration = data.hardwareAcceleration || 'prefer-hardware'
      baseParams = {
        codec: data.codec,
        codedWidth: data.width,
        codedHeight: data.height,
        optimizeForLatency: true,
      }
      queue = new DecodeQueue(
        data.fps,
        Math.max(4, Math.ceil(data.fps * 0.12)),
        Math.max(6, Math.ceil(data.fps * 0.16)),
      )
      setupPresentation(data)
      configure()
    } else if (data.type === 'reconfigure') {
      const same =
        baseParams &&
        baseParams.codec === data.codec &&
        baseParams.codedWidth === data.width &&
        baseParams.codedHeight === data.height &&
        queue?.steady === Math.max(4, Math.ceil(data.fps * 0.12)) &&
        sameBytes(config, data.config) &&
        decoder &&
        decoder.state !== 'closed'
      if (same) {
        waiting = true
        return
      }
      config = data.config
      if (data.hardwareAcceleration) preferredAcceleration = data.hardwareAcceleration
      baseParams = {
        codec: data.codec,
        codedWidth: data.width,
        codedHeight: data.height,
        optimizeForLatency: true,
      }
      queue = new DecodeQueue(
        data.fps,
        Math.max(4, Math.ceil(data.fps * 0.12)),
        Math.max(6, Math.ceil(data.fps * 0.16)),
      )
      pacer?.setFps(data.fps)
      configure()
    } else if (data.type === 'viewport') {
      maxEdge = Number.isFinite(data.maxEdge) && data.maxEdge > 0 ? data.maxEdge : 0
    } else if (data.type === 'sample') {
      if (
        renderMode === 'offscreen' &&
        hasPaintedOffscreen &&
        offscreen &&
        typeof OffscreenCanvas === 'function'
      ) {
        if (!sampleCanvas) {
          sampleCanvas = new OffscreenCanvas(4, 12)
          sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true })
        }
        if (sampleCtx) {
          sampleCtx.drawImage(offscreen, 0, 0, 4, 12)
          const image = sampleCtx.getImageData(0, 0, 4, 12)
          self.postMessage({ type: 'sample', data: image.data.buffer, width: 4, height: 12 }, [
            image.data.buffer,
          ])
        }
      }
    } else if (data.type === 'painted') {
      inFlight = Math.max(0, inFlight - 1)
      sendTransferFrame()
    } else if (data.type === 'chunk') {
      const { bytes, key, timestamp } = data
      unackedCount++
      unackedBytes += bytes.byteLength
      if (configuring) {
        if (staged.length >= 16) {
          staged.length = 0
          flushConsumed(true)
          if (!key) {
            self.postMessage({ type: 'resync' })
            return
          }
        }
        staged.push({ bytes, key, timestamp })
        return
      }
      if (!decoder) {
        flushConsumed(true)
        return
      }
      decodeChunk({ bytes, key, timestamp })
    }
  } catch {
    fail()
  }
}
