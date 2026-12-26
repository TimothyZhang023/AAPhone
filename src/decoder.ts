import { t } from '../remote/i18n.mjs'
import { configuration, DecodeQueue, playVideo, videoChunk, videoTimestamp } from '../remote/mse.mjs'

type Output = {
  draw: (frame: VideoFrame | HTMLVideoElement, frames: number) => void
  resync: () => void
  error: (reason: unknown) => void
}

// Keep the compressed reference chain intact. Only decoded frames can be
// replaced freely when several arrive during one display refresh.
export class DesktopDecoder {
  private current?: VideoDecoder
  private player?: ReturnType<typeof playVideo>
  private needKey = true
  private config?: Uint8Array<ArrayBuffer>
  private pending?: VideoFrame
  private drawTimer?: number
  private lastDraw = 0
  private lastTimestamp?: number
  private newestTimestamp = 0
  private readonly queue: DecodeQueue
  private received = 0
  private decoded = 0
  private merged = 0
  private since = performance.now()
  stats = ''

  constructor(
    private format: 'h264' | 'h265',
    private fps: number,
    public acceleration: HardwareAcceleration,
    private output: Output,
    public media?: HTMLVideoElement,
  ) {
    this.queue = new DecodeQueue(fps, Math.max(4, Math.ceil(fps * 0.12)))
  }

  report(now: number) {
    const fps = (n: number) => Math.round((n * 1000) / Math.max(1, now - this.since))
    this.stats = t(
      '{0} received · {1} decoded · {2} coalesced per second',
      fps(this.received),
      fps(this.decoded),
      fps(this.merged),
    )
    this.since = now
    this.received = this.decoded = this.merged = 0
  }

  private present(frame: VideoFrame) {
    this.decoded++
    // Startup may release many reference frames at once. Keep decoding
    // the whole chain, but do not display pictures far behind its tip.
    if (this.newestTimestamp - frame.timestamp > 100000) {
      frame.close()
      this.merged++
      return
    }
    if (this.pending) {
      this.pending.close()
      this.merged++
      this.pending = frame
      return
    }
    // Submit regular frames directly. Smooth early arrivals using the
    // source timestamps, without adding a full display tick of latency.
    // Never postpone a pending deadline or queue more than one frame.
    if (this.lastTimestamp !== undefined) {
      const interval = (frame.timestamp - this.lastTimestamp) / 1000
      const due = this.lastDraw + Math.min(15, interval * 0.9) - performance.now()
      if (due <= 0) return this.draw(frame)
      this.drawTimer = window.setTimeout(this.flush, Math.min(10, due))
    } else {
      // The initial decoder burst can contain several frames in one task.
      this.drawTimer = window.setTimeout(this.flush, 0)
    }
    this.pending = frame
  }

  private flush = () => {
    this.drawTimer = undefined
    const latest = this.pending
    this.pending = undefined
    if (latest) this.draw(latest)
  }

  private draw(frame: VideoFrame) {
    this.lastDraw = performance.now()
    this.lastTimestamp = frame.timestamp
    try {
      this.output.draw(frame, 1)
    } finally {
      frame.close()
    }
  }

  private close() {
    this.player?.close()
    this.player = undefined
    this.needKey = true
    if (this.media) this.media.hidden = true
    window.clearTimeout(this.drawTimer)
    this.drawTimer = undefined
    this.lastTimestamp = undefined
    this.pending?.close()
    this.pending = undefined
    const old = this.current
    this.current = undefined
    if (old && old.state !== 'closed') old.close()
  }

  reset() {
    this.close()
    this.config = undefined
  }

  // Rust returns one access unit. On a format change it prepends the original
  // session and configuration records. Keep only the small config beyond
  // this read, so a large IDR does not pin the entire IPC response in memory.
  accept(raw: ArrayBuffer, width: number, height: number, resize: (w: number, h: number) => void) {
    let header = new DataView(raw)
    let offset = 0
    let received = 0
    if (header.getUint8(0) & 0x80) {
      width = header.getUint32(4)
      height = header.getUint32(8)
      const config = new DataView(raw, 12, 12)
      const size = config.getUint32(8)
      offset = 24 + size
      if (!(config.getUint8(0) & 0x40) || !size || offset + 12 >= raw.byteLength)
        throw Error(t('Invalid video configuration'))
      this.reset()
      resize(width, height)
      this.config = new Uint8Array(raw, 24, size).slice()
      received = size
      header = new DataView(raw, offset)
    }
    const bytes = new Uint8Array(raw, offset + 12)
    const length = bytes.byteLength
    if (header.getUint8(0) & 0xc0 || header.getUint32(8) !== length || !length)
      throw Error(t('Invalid video packet'))
    // EncodedVideoChunk may detach the response, so count bytes before push.
    this.push(header, bytes, width, height)
    return received + length
  }

  switchBackend(acceleration: HardwareAcceleration, media?: HTMLVideoElement) {
    this.close()
    this.acceleration = acceleration
    this.media = media
    this.output.resync()
  }

  private push(header: DataView, data: Uint8Array<ArrayBuffer>, width: number, height: number) {
    const flags = header.getUint8(0)
    this.received++
    if (!this.config) return
    const key = !!(flags & 0x20)
    const media = this.media
    if (media) {
      // WebKit can expose MP4 playback without exposing WebCodecs. Keep
      // scrcpy's compressed stream and the original aspect ratio on this path.
      if (this.needKey && !key) return
      this.needKey = false
      if (!this.player) {
        this.player = playVideo(
          media,
          configuration(this.config, this.format),
          width,
          height,
          this.fps,
          (_, __, count) => {
            this.decoded += count
            this.output.draw(media, count)
          },
          this.output.error,
        )
        media.hidden = false
      }
      if (this.player.push(data, key, videoTimestamp(header)) === false) {
        this.needKey = true
        this.output.resync()
      }
      return
    }
    if (this.current && this.queue.full(this.current.decodeQueueSize, data.byteLength)) {
      this.close()
      if (!key) return this.output.resync()
    }
    if (!this.current) {
      if (!key) return
      const decoder = new VideoDecoder({
        output: (frame) => {
          if (this.current === decoder) {
            this.queue.output(decoder.decodeQueueSize)
            this.present(frame)
          } else frame.close()
        },
        error: (reason) => {
          if (this.current === decoder) this.output.error(reason)
        },
      })
      this.current = decoder
      this.queue.reset(data.byteLength + this.config.byteLength)
      decoder.configure({
        codec: configuration(this.config, this.format).codec,
        codedWidth: width,
        codedHeight: height,
        hardwareAcceleration: this.acceleration,
        optimizeForLatency: true,
      })
    }
    this.newestTimestamp = videoTimestamp(header)
    const chunk = videoChunk(this.config, data, key, this.newestTimestamp)
    this.current.decode(new EncodedVideoChunk(chunk))
  }
}
