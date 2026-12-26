import { configuration, playVideo, videoChunk, videoTimestamp } from '../remote/mse.mjs'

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
  private animation?: number
  private readonly limit: number
  private received = 0
  private decoded = 0
  private merged = 0
  private since = performance.now()
  stats = ''

  constructor(
    private format: 'h264' | 'h265',
    private fps: number,
    readonly acceleration: HardwareAcceleration,
    private output: Output,
    readonly media?: HTMLVideoElement,
  ) {
    this.limit = Math.max(4, Math.ceil(fps * 0.12))
  }

  report(now: number) {
    const fps = (n: number) => Math.round((n * 1000) / Math.max(1, now - this.since))
    this.stats = `接收 ${fps(this.received)} · 解码 ${fps(this.decoded)} · 合并 ${fps(this.merged)} 帧/秒`
    this.since = now
    this.received = this.decoded = this.merged = 0
  }

  private present(frame: VideoFrame) {
    this.decoded++
    if (this.pending) {
      this.pending.close()
      this.merged++
    }
    this.pending = frame
    this.animation ??= requestAnimationFrame(() => {
      this.animation = undefined
      const latest = this.pending!
      this.pending = undefined
      try {
        this.output.draw(latest, 1)
      } finally {
        latest.close()
      }
    })
  }

  private close() {
    this.player?.close()
    this.player = undefined
    this.needKey = true
    if (this.media) this.media.hidden = true
    if (this.animation !== undefined) cancelAnimationFrame(this.animation)
    this.animation = undefined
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

  push(header: DataView, data: Uint8Array<ArrayBuffer>, width: number, height: number) {
    const flags = header.getUint8(0)
    if (flags & 0x40) {
      this.close()
      this.config = data
      return
    }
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
    if (this.current && this.current.decodeQueueSize >= this.limit) {
      this.close()
      if (!key) return this.output.resync()
    }
    if (!this.current) {
      if (!key) return
      const decoder = new VideoDecoder({
        output: (frame) => {
          if (this.current === decoder) this.present(frame)
          else frame.close()
        },
        error: (reason) => {
          if (this.current === decoder) this.output.error(reason)
        },
      })
      this.current = decoder
      decoder.configure({
        codec: configuration(this.config, this.format).codec,
        codedWidth: width,
        codedHeight: height,
        hardwareAcceleration: this.acceleration,
        optimizeForLatency: true,
      })
    }
    const chunk = videoChunk(this.config, data, key, videoTimestamp(header))
    this.current.decode(new EncodedVideoChunk(chunk))
  }
}
