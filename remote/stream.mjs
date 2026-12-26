import { localizedError, t } from './i18n.mjs'
import {
  configuration,
  DecodeQueue,
  mediaSource,
  playVideo,
  videoChunk,
  videoTimestamp,
} from './mse.mjs'

// One WebSocket and one active decoder per live preview. All resources and
// late callbacks belong to this stream, independent of the login and panel.
export function openStream(
  { format, jpeg, size, fps, adaptive, mbps },
  { native, link, rate, draw, present, videoTime, resize, report, unavailable, reconnect },
) {
  const hevc = format === 'h265'
  const name = hevc ? 'H.265' : 'H.264'
  let player = typeof VideoDecoder !== 'function'
  if (!jpeg && player && !mediaSource())
    throw localizedError(() =>
      t("This browser doesn't support {0} direct streaming. Choose a different mode.", name),
    )

  const params = new URLSearchParams({ size: String(size), fps: String(fps) })
  if (jpeg) params.set('jpeg', '1')
  if (adaptive) params.set('adaptive', '1')
  if (hevc) params.set('codec', format)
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
  let rendering = false,
    queued
  const queue = new DecodeQueue(fps, Math.max(3, Math.ceil(fps * 0.08)))
  // A decoder with a single frame in flight can output a steady 60 FPS
  // while always trailing the newest packet. Suppress only bursts closer
  // than half the requested frame interval. Always draw the final frame.
  const burstInterval = 500 / fps
  let newestTimestamp = 0
  let lastDraw = -Infinity

  function closeDecoder() {
    if (decoder && decoder.state !== 'closed') decoder.close()
    decoder = undefined
  }

  function fail(message) {
    if (!closed) unavailable(() => t('{0}. Retry or change the video mode in settings.', message()))
  }
  function waitForFrame(message) {
    clearTimeout(deadline)
    deadline = setTimeout(() => fail(message), 10000)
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

  async function imagePacket(bytes) {
    if (rendering) {
      queued = bytes
      return
    }
    rendering = true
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
    } catch {
      fail(() => t("Can't decode the JPEG frame"))
    } finally {
      image?.close?.()
      if (url) URL.revokeObjectURL(url)
      rendering = false
      if (queued && !closed) {
        const latest = queued
        queued = undefined
        void imagePacket(latest)
      }
    }
  }
  function decoderFailed() {
    if (closed) return
    // Both decoders use the same byte stream. Retain the socket, audio,
    // rate controller and Android capture when switching to MSE.
    if (!player && config && mediaSource()) {
      const waiting = needKey
      player = true
      try {
        configure(config)
        if (!waiting) resync()
        return
      } catch {
        // A browser can support MediaSource but reject this codec/profile.
      }
    }
    fail(() => t("The browser couldn't decode {0}", name))
  }
  function configure(bytes) {
    config = undefined
    const params = configuration(bytes, format)
    closeDecoder()
    config = bytes
    needKey = true
    if (player) {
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
        fail,
      )
      return
    }
    queue.reset(bytes.byteLength)
    const current = new VideoDecoder({
      output(frame) {
        try {
          if (closed || decoder !== current) return
          queue.output(current.decodeQueueSize)
          if (newestTimestamp - frame.timestamp > 100000) return
          const now = performance.now()
          if (frame.timestamp < newestTimestamp && now - lastDraw < burstInterval) return
          rendered()
          draw(frame, frame.displayWidth, frame.displayHeight, 'live')
          videoTime(frame.timestamp)
          lastDraw = now
        } finally {
          frame.close()
        }
      },
      error() {
        if (decoder === current) decoderFailed()
      },
    })
    decoder = current
    current.configure({
      codec: params.codec,
      codedWidth: width,
      codedHeight: height,
      optimizeForLatency: true,
    })
  }
  function packet(data) {
    const header = new DataView(data)
    const flags = header.getUint8(0)
    if (flags & 0x80) {
      width = header.getUint32(4)
      height = header.getUint32(8)
      resize(width, height)
      config = undefined
      needKey = true
      closeDecoder()
      waitForFrame(() => t('No new frames received'))
      return
    }
    const bytes = new Uint8Array(data, 12)
    if (flags & 0x40) return configure(bytes)
    const key = !!(flags & 0x20)
    if (!config || (!key && needKey)) return
    const timestamp = videoTimestamp(header)
    needKey = false
    if (player) {
      if (decoder.push(bytes, key, timestamp) === false) resync()
      return
    }
    if (decoder && queue.full(decoder.decodeQueueSize, bytes.byteLength)) {
      closeDecoder()
      if (!key) return resync()
    }
    if (!decoder) {
      configure(config)
      needKey = false
    }
    newestTimestamp = timestamp
    decoder.decode(new EncodedVideoChunk(videoChunk(config, bytes, key, timestamp)))
  }

  socket.onopen = () => {
    if (!closed) link.route(jpeg ? 'JPEG' : 'Direct')
  }
  socket.binaryType = 'arraybuffer'
  const heartbeat = setInterval(() => {
    if (socket.readyState === WebSocket.OPEN) socket.send('keepalive')
  }, 18000)
  waitForFrame(() => t('Timed out waiting for the stream'))
  socket.onclose = () => {
    if (closed) return
    if (!shown)
      fail(() => (hevc ? t("The phone couldn't start H.265 streaming") : t('Stream connection failed')))
    else reconnect(() => t('Reconnecting stream…'))
  }
  socket.onmessage = ({ data }) => {
    if (closed) return
    if (data === 'unavailable') return fail(() => t("The phone couldn't start {0} encoding", name))
    if (typeof data === 'string') {
      try {
        report(JSON.parse(data), player)
      } catch {
        fail(() => t('Unexpected stream state'))
      }
      return
    }
    if (!(data instanceof ArrayBuffer) || data.byteLength < 12)
      return fail(() => t('Invalid video data'))
    rate.received(jpeg ? data.byteLength : data.byteLength - 12)
    if (jpeg) return void imagePacket(data)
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
    send(event) {
      if (!closed && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(event))
    },
    close() {
      if (closed) return
      closed = true
      clearInterval(heartbeat)
      clearTimeout(deadline)
      queued = undefined
      socket.onclose = socket.onmessage = socket.onopen = null
      socket.close()
      closeDecoder()
    },
  }
}
