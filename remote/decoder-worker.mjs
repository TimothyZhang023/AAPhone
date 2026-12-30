import { DecodeQueue, videoChunk } from './mse.mjs'

let decoder,
  config,
  params,
  queue,
  pending,
  inFlight = 0,
  waiting = true,
  newest = 0
let failed = false
function fail() {
  if (!failed) {
    failed = true
    self.postMessage({ type: 'error' })
  }
}
function sendFrame() {
  if (inFlight >= 2 || !pending || failed) return
  const frame = pending
  pending = undefined
  inFlight++
  try {
    self.postMessage({ type: 'frame', frame }, [frame])
  } catch {
    frame.close()
    fail()
  }
}
function configure() {
  pending?.close()
  pending = undefined
  if (decoder && decoder.state !== 'closed') decoder.close()
  queue.reset(config.byteLength)
  const current = new VideoDecoder({
    output(frame) {
      if (failed || decoder !== current) return frame.close()
      queue.output(current.decodeQueueSize)
      if (newest - frame.timestamp > 100000) return frame.close()
      pending?.close()
      pending = frame
      sendFrame()
    },
    error() {
      if (decoder === current) fail()
    },
  })
  decoder = current
  current.configure(params)
  waiting = true
}

self.onmessage = ({ data }) => {
  if (failed) return
  try {
    if (data.type === 'configure') {
      config = data.config
      params = {
        codec: data.codec,
        codedWidth: data.width,
        codedHeight: data.height,
        optimizeForLatency: true,
        hardwareAcceleration: 'prefer-hardware',
      }
      queue = new DecodeQueue(
        data.fps,
        Math.max(3, Math.ceil(data.fps * 0.08)),
        Math.ceil(data.fps * 0.13),
      )
      configure()
    } else if (data.type === 'painted') {
      inFlight = Math.max(0, inFlight - 1)
      sendFrame()
    } else if (data.type === 'chunk') {
      const { bytes, key, timestamp } = data
      self.postMessage({ type: 'consumed', size: bytes.byteLength })
      if (waiting && !key) return
      if (queue.full(decoder.decodeQueueSize, bytes.byteLength)) {
        configure()
        if (!key) {
          self.postMessage({ type: 'resync' })
          return
        }
      }
      waiting = false
      newest = timestamp
      decoder.decode(new EncodedVideoChunk(videoChunk(config, bytes, key, timestamp)))
    }
  } catch {
    fail()
  }
}
