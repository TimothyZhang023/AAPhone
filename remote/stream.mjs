import { receiveRtc, offersHevc } from './rtc.mjs'
import { WorkerDecoder } from './worker-decoder.mjs'
import { localizedError, messageText, t } from './i18n.mjs'
import {
  AnimationFramePacer,
  cachedDecoderConfig,
  configuration,
  DecodeQueue,
  FramePacer,
  mediaSource,
  platformProfile,
  playVideo,
  resolveDecoderConfig,
  videoChunk,
  videoTimestamp,
} from './mse.mjs'

function sameBytes(a, b) {
  return !!a && !!b && a.length === b.length && a.every((v, i) => v === b[i])
}

// One WebSocket and one active decoder per live preview. All resources and
// late callbacks belong to this stream, independent of the login and panel.
export function openStream(
  { format, jpeg, size, fps, adaptive, mbps, backend = 'auto', appleMobile, webkit, maxEdge = 0 },
  {
    native,
    surfaceHost,
    surfaceBefore,
    link,
    rate,
    draw,
    present,
    videoTime,
    resize,
    report,
    unavailable,
    reconnect,
    onSample,
    engine = () => {},
    diagnostic = () => {},
  },
) {
  const detected = platformProfile()
  const isAppleMobile = appleMobile ?? detected.appleMobile
  const isWebKit = webkit ?? (isAppleMobile || detected.webkit)
  const clockProfile = isAppleMobile ? 'appleMobile' : isWebKit ? 'webkit' : 'default'
  const hevc = format === 'h265'
  const name = hevc ? 'H.265' : 'H.264'
  const rtcMode = !jpeg && ['rtc', 'rtc-udp', 'rtc-tcp', 'rtc-stun'].includes(backend)
  if (rtcMode && (typeof RTCPeerConnection !== 'function' || (hevc && !offersHevc())))
    throw localizedError(() => t('WebRTC codec unavailable'))
  const hasWebCodecs = typeof VideoDecoder === 'function'
  const hasNativeWebCodecs = hasWebCodecs && typeof VideoDecoder.isConfigSupported === 'function'
  const hasNative = !jpeg && !!mediaSource()
  let workerMode =
    !jpeg &&
    hasWebCodecs &&
    typeof Worker === 'function' &&
    (backend === 'worker' || (backend === 'auto' && (hasNativeWebCodecs || isAppleMobile)))
  let player =
    backend === 'native' ||
    (backend === 'auto' && !workerMode && (isAppleMobile ? hasNative || !hasWebCodecs : !hasWebCodecs))
  let fallbackUsed = false
  if (!jpeg && !rtcMode && (player ? !hasNative : !hasWebCodecs))
    throw localizedError(() =>
      t("This browser doesn't support {0} direct streaming. Choose a different mode.", name),
    )

  const params = new URLSearchParams({ size: String(size), fps: String(fps) })
  if (jpeg) {
    params.set('jpeg', '1')
    params.set('ack', 'paint')
  }
  if (adaptive) params.set('adaptive', '1')
  if (hevc) params.set('codec', format)
  if (rtcMode) {
    params.set('rtc', '1')
    if (backend !== 'rtc') params.set('transport', backend.slice(4))
  }
  if (!jpeg && mbps) params.set('mbps', String(mbps))
  let socket
  try {
    socket = new WebSocket('wss://' + location.host + '/api/stream?' + params)
  } catch {
    throw localizedError(() => t("Can't start streaming. Retry or change the video mode in settings."))
  }
  let closed = false,
    shown = false,
    decoder,
    deadline
  let config,
    width,
    height,
    needKey = true
  let viewportEdge = maxEdge
  let rendering = false,
    queued,
    jpegPaint,
    jpegSequence = 0
  let mainAcceleration = 'prefer-hardware'
  let mainConfiguring = false,
    mainConfigGen = 0,
    mainStaged = []
  const queue = new DecodeQueue(
    fps,
    Math.max(4, Math.ceil(fps * 0.12)),
    Math.max(6, Math.ceil(fps * 0.16)),
  )
  let newestTimestamp = 0
  const paint = (frame) => {
    rendered()
    draw(frame, frame.displayWidth, frame.displayHeight, 'live')
    videoTime(frame.timestamp)
  }
  const pacer =
    isAppleMobile && typeof requestAnimationFrame === 'function'
      ? new AnimationFramePacer(paint)
      : new FramePacer(paint, 16, false, fps)

  function closeDecoder() {
    mainConfigGen++
    mainConfiguring = false
    mainStaged.length = 0
    newestTimestamp = 0
    pacer.reset()
    if (decoder && decoder.state !== 'closed') decoder.close()
    decoder = undefined
  }

  function fail(message) {
    if (!closed)
      unavailable(() => t('{0}. Retry or change the video mode in settings.', messageText(message)))
  }
  function waitForFrame(message) {
    clearTimeout(deadline)
    deadline = setTimeout(() => fail(message), backend === 'rtc-stun' ? 16000 : 10000)
  }
  function rendered() {
    shown = true
    if (deadline !== undefined) {
      clearTimeout(deadline)
      deadline = undefined
    }
  }
  function resync() {
    needKey = true
    if (socket.readyState === WebSocket.OPEN) socket.send('sync')
    waitForFrame(() => t('Timed out waiting for a keyframe'))
  }

  function drainJpeg(sequence) {
    jpegPaint = undefined
    if (closed) return
    if (socket.readyState === WebSocket.OPEN) socket.send('paint:' + sequence)
    if (queued) {
      const latest = queued
      queued = undefined
      void imagePacket(latest)
    }
  }
  async function imagePacket(bytes) {
    if (rendering || jpegPaint !== undefined) {
      queued = bytes
      return
    }
    rendering = true
    const sequence = jpegSequence
    let image, url
    try {
      const blob = new Blob([bytes], { type: 'image/jpeg' })
      if (typeof createImageBitmap === 'function') image = await createImageBitmap(blob)
      else {
        url = URL.createObjectURL(blob)
        image = new Image()
        image.src = url
        await image.decode()
      }
      if (closed) return
      rendered()
      draw(image, image.width, image.height, 'jpeg')
      // JPEGs are independent. When a busy WebKit compositor falls behind,
      // keep only the latest compressed picture until the next paint.
      jpegPaint = requestAnimationFrame(() => drainJpeg(sequence))
    } catch {
      fail(() => t("Can't decode the JPEG frame"))
    } finally {
      image?.close?.()
      if (url) URL.revokeObjectURL(url)
      rendering = false
    }
  }
  function decoderFailed() {
    if (closed) return
    // A Worker API can exist but reject the codec or surface transfer.
    // Fall back to main-thread WebCodecs without reconnecting the socket.
    if (workerMode && config) {
      const waiting = needKey
      workerMode = false
      mainAcceleration = 'prefer-hardware'
      try {
        configure(config)
        if (!waiting) resync()
        return
      } catch {
        // Auto can still fall back to native playback below.
      }
    }
    // Retry main-thread WebCodecs without hardware preference before switching to MSE.
    if (!player && !workerMode && mainAcceleration === 'prefer-hardware' && config) {
      const waiting = needKey
      mainAcceleration = 'no-preference'
      try {
        configure(config)
        if (!waiting) resync()
        return
      } catch {
        // Fall through to MSE fallback below.
      }
    }
    // Both decoders use the same byte stream. Retain the socket, audio,
    // rate controller and Android capture when switching to MSE.
    if (backend === 'auto' && !fallbackUsed && config && (player ? hasWebCodecs : hasNative)) {
      const waiting = needKey
      fallbackUsed = true
      player = !player
      mainAcceleration = 'prefer-hardware'
      try {
        configure(config)
        if (!waiting) resync()
        return
      } catch {
        // A browser can support an API but reject this codec/profile.
      }
    }
    fail(() => t("The browser couldn't decode {0}", name))
  }

  function decodeMainChunk(bytes, key, timestamp) {
    if (!decoder || closed) return
    if (queue.full(decoder.decodeQueueSize, bytes.byteLength)) {
      closeDecoder()
      if (!key) return resync()
      configure(config)
      needKey = false
      if (mainConfiguring) {
        mainStaged.push({ bytes, key, timestamp })
        return
      }
      if (!decoder) return
    }
    newestTimestamp = timestamp
    decoder.decode(new EncodedVideoChunk(videoChunk(config, bytes, key, timestamp)))
  }

  function finishMainConfigure(resolved, gen) {
    if (closed || gen !== mainConfigGen) return
    mainConfiguring = false
    if (!resolved.supported) {
      mainStaged.length = 0
      return decoderFailed()
    }
    mainAcceleration = resolved.hardwareAcceleration
    queue.reset(config.byteLength)
    const current = new VideoDecoder({
      output(frame) {
        if (closed || decoder !== current) return frame.close()
        queue.output(current.decodeQueueSize)
        pacer.push(frame, newestTimestamp)
      },
      error() {
        if (decoder === current) decoderFailed()
      },
    })
    decoder = current
    try {
      current.configure(resolved.config)
    } catch {
      return decoderFailed()
    }
    if (mainStaged.length) {
      const queuedChunks = mainStaged
      mainStaged = []
      for (const chunk of queuedChunks) {
        if (closed || decoder !== current || mainConfiguring) break
        decodeMainChunk(chunk.bytes, chunk.key, chunk.timestamp)
      }
    }
  }

  function configure(bytes) {
    const params = configuration(bytes, format)
    // Reuse an existing WorkerDecoder across format/resolution changes so we
    // avoid respawning the worker or recreating its OffscreenCanvas.
    if (workerMode && decoder instanceof WorkerDecoder) {
      config = bytes
      needKey = true
      decoder.reconfigure({
        codec: params.codec,
        width,
        height,
        fps,
        config: bytes,
      })
      return
    }
    config = undefined
    closeDecoder()
    config = bytes
    needKey = true
    if (player) {
      engine('Native player')
      decoder = playVideo(
        native,
        params,
        width,
        height,
        fps,
        (w, h, frames) => {
          if (closed) return
          rendered()
          present(w, h, 'live', true, frames)
        },
        decoderFailed,
        clockProfile,
      )
      return
    }
    if (workerMode) {
      engine('WebCodecs (Worker)')
      const current = new WorkerDecoder({
        codec: params.codec,
        width,
        height,
        fps,
        config: bytes,
        hardwareAcceleration: 'prefer-hardware',
        surfaceHost,
        surfaceBefore,
        maxEdge: viewportEdge,
        paint(frame) {
          if (closed || decoder !== current) return
          paint(frame)
        },
        onMode(mode) {
          if (closed || decoder !== current) return
          engine(mode === 'offscreen' ? 'WebCodecs (Worker) · Offscreen' : 'WebCodecs (Worker)')
        },
        onPresented({ width: w, height: h, timestamp, frames, mode }) {
          if (closed || decoder !== current) return
          if (frames > 0) {
            rendered()
            present(w, h, 'live', false, frames, { offscreen: mode === 'offscreen' })
          }
          if (Number.isFinite(timestamp)) videoTime(timestamp)
        },
        onSample(sample) {
          if (!closed && decoder === current) onSample?.(sample)
        },
        resync() {
          if (!closed && decoder === current) resync()
        },
        fail() {
          if (!closed && decoder === current) decoderFailed()
        },
      })
      decoder = current
      return
    }
    engine('WebCodecs')
    const baseConfig = {
      codec: params.codec,
      codedWidth: width,
      codedHeight: height,
      optimizeForLatency: true,
    }
    const gen = ++mainConfigGen
    const cached = cachedDecoderConfig(baseConfig, mainAcceleration)
    if (cached) {
      finishMainConfigure(cached, gen)
      return
    }
    mainConfiguring = true
    void resolveDecoderConfig(baseConfig, mainAcceleration).then(
      (resolved) => finishMainConfigure(resolved, gen),
      () => {
        if (gen === mainConfigGen) decoderFailed()
      },
    )
  }
  function packet(data) {
    const header = new DataView(data)
    const flags = header.getUint8(0)
    if (flags & 0x80) {
      const nextWidth = header.getUint32(4)
      const nextHeight = header.getUint32(8)
      // An encoder refresh can announce the same format again. Keep the
      // active decoder/MediaSource alive until the new codec parameters arrive.
      const unchanged = !!decoder && width === nextWidth && height === nextHeight
      width = nextWidth
      height = nextHeight
      resize(width, height)
      needKey = true
      if (!unchanged && !(workerMode && decoder instanceof WorkerDecoder)) {
        config = undefined
        closeDecoder()
      }
      waitForFrame(() => t('No new frames received'))
      return
    }
    const bytes = new Uint8Array(data, 12)
    if (flags & 0x40) {
      if (decoder && sameBytes(config, bytes)) {
        needKey = true
        return
      }
      return configure(bytes)
    }
    const key = !!(flags & 0x20)
    if (!config || (!key && needKey)) return
    const timestamp = videoTimestamp(header)
    needKey = false
    if (player) {
      if (decoder.push(bytes, key, timestamp) === false) resync()
      return
    }
    if (workerMode) {
      if (!decoder) {
        configure(config)
        needKey = false
      }
      if (decoder.push(bytes, key, timestamp) === false) {
        closeDecoder()
        resync()
      }
      return
    }
    if (mainConfiguring) {
      if (mainStaged.length >= 16) {
        mainStaged.length = 0
        if (!key) return resync()
      }
      mainStaged.push({ bytes, key, timestamp })
      return
    }
    if (!decoder) {
      configure(config)
      needKey = false
      if (mainConfiguring) {
        mainStaged.push({ bytes, key, timestamp })
        return
      }
    }
    decodeMainChunk(bytes, key, timestamp)
  }

  socket.onopen = () => {
    if (!closed) link.route(jpeg ? 'JPEG' : 'Direct')
  }
  const rtc = rtcMode
    ? receiveRtc(native, socket, {
        hevc,
        publicUdp: backend === 'rtc-stun',
        diagnostic,
        automatic: !mbps,
        present: (w, h, frames) => {
          rendered()
          engine('WebRTC')
          present(w, h, 'live', true, frames)
        },
        fail,
        unreachable: (reason) => fail(() => reason || t('WebRTC connection unavailable')),
        received: (bytes) => rate.received(bytes || 0),
        stats: (sample, rtt) => {
          if (Number.isFinite(rtt)) link.timing(rtt * 1000)
        },
      })
    : undefined
  socket.binaryType = 'arraybuffer'
  // Only one timed tap may be awaiting a controller write. A late reply
  // cannot confirm a later request, and an uncertain tap is never replayed.
  let pendingTap
  function finishTap(ok) {
    if (!pendingTap) return
    clearTimeout(pendingTap.timeout)
    pendingTap.resolve(ok)
    pendingTap = undefined
  }
  const heartbeat = setInterval(() => {
    if (socket.readyState === WebSocket.OPEN) socket.send('keepalive')
  }, 18000)
  waitForFrame(() => t('Timed out waiting for the stream'))
  socket.onclose = () => {
    finishTap(false)
    if (closed) return
    if (!shown)
      fail(() => (hevc ? t("The phone couldn't start H.265 streaming") : t('Stream connection failed')))
    else reconnect(() => t('Reconnecting stream…'))
  }
  socket.onmessage = ({ data }) => {
    if (closed) return
    if (backend === 'rtc-stun' && typeof data === 'string' && data.startsWith('rtc-stage:')) {
      diagnostic(data.slice(10, 160))
      return
    }
    if (data === 'rtc-timeout') return fail(() => t('WebRTC negotiation timed out'))
    if (rtc && typeof data === 'string' && data.startsWith('v=0')) return rtc.answer(data)
    if (data === 'unavailable') return fail(() => t("The phone couldn't start {0} encoding", name))
    if (typeof data === 'string') {
      try {
        const status = JSON.parse(data)
        if (Number.isInteger(status.tap)) {
          if (status.tap === pendingTap?.seq) finishTap(status.ok === true)
          return
        }
        if (rtc && status.transport) {
          rtc.transport(status.transport)
          link.route('WebRTC', status.transport.toUpperCase())
          return
        }
        report(status, player || rtcMode)
      } catch {
        fail(() => t('Unexpected stream state'))
      }
      return
    }
    if (!(data instanceof ArrayBuffer) || data.byteLength < 12)
      return fail(() => t('Invalid video data'))
    rate.received(jpeg ? data.byteLength : data.byteLength - 12)
    if (jpeg) {
      jpegSequence++
      return void imagePacket(data)
    }
    try {
      packet(data)
    } catch {
      decoderFailed()
    }
  }
  return {
    get open() {
      return !closed && socket.readyState === WebSocket.OPEN
    },
    setViewport(edge) {
      viewportEdge = Number.isFinite(edge) && edge > 0 ? edge : 0
      if (!closed && decoder instanceof WorkerDecoder) decoder.setViewport(viewportEdge)
    },
    requestSample() {
      return !closed && decoder instanceof WorkerDecoder ? decoder.requestSample() : false
    },
    send(event) {
      if (!closed && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(event))
    },
    tap(event) {
      if (pendingTap || closed || socket.readyState !== WebSocket.OPEN) return false
      return new Promise((resolve) => {
        pendingTap = { seq: event.seq, resolve, timeout: setTimeout(() => finishTap(false), 5000) }
        try {
          socket.send(JSON.stringify(event))
        } catch {
          finishTap(false)
        }
      })
    },
    close() {
      if (closed) return
      closed = true
      finishTap(false)
      clearInterval(heartbeat)
      clearTimeout(deadline)
      queued = undefined
      if (jpegPaint !== undefined) cancelAnimationFrame(jpegPaint)
      socket.onclose = socket.onmessage = socket.onopen = null
      rtc?.close()
      socket.close()
      closeDecoder()
    },
  }
}
