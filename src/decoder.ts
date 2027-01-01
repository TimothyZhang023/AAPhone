import { t } from '../remote/i18n.mjs'
import {
  cachedDecoderConfig,
  configuration,
  DecodeQueue,
  FramePacer,
  platformProfile,
  playVideo,
  resolveDecoderConfig,
  videoChunk,
  videoTimestamp,
} from '../remote/mse.mjs'
import { WorkerDecoder, type WorkerRenderMode } from '../remote/worker-decoder.mjs'

type Output = {
  draw: (frame: VideoFrame | HTMLVideoElement, frames: number) => void
  present: (
    width: number,
    height: number,
    frames: number,
    timestamp: number,
    surface: { video?: HTMLVideoElement; offscreen?: boolean },
  ) => void
  policyChanged?: () => void
  resync: () => void
  error: (reason: unknown) => void
}

type SurfaceOptions = {
  surfaceHost?: HTMLElement
  surfaceBefore?: Node | null
  maxEdge?: number
}

function sameBytes(a: Uint8Array | undefined, b: Uint8Array) {
  return !!a && a.length === b.length && a.every((v, i) => v === b[i])
}

// Keep the compressed reference chain intact. Only decoded frames can be
// replaced freely when several arrive during one display refresh.
export class DesktopDecoder {
  private readonly profile = platformProfile()
  private readonly clockProfile = this.profile.appleMobile
    ? ('appleMobile' as const)
    : this.profile.webkit
      ? ('webkit' as const)
      : ('default' as const)
  private current?: VideoDecoder
  private worker?: WorkerDecoder
  private workerDisabled = false
  private player?: ReturnType<typeof playVideo>
  private needKey = true
  private config?: Uint8Array<ArrayBuffer>
  private width = 0
  private height = 0
  private maxEdge = 0
  private readonly pacer: FramePacer
  private newestTimestamp = 0
  private readonly queue: DecodeQueue
  private configuring = false
  private configGeneration = 0
  private staged: Array<{ data: Uint8Array<ArrayBuffer>; key: boolean; timestamp: number }> = []
  private renderMode: WorkerRenderMode | 'main' | 'mse' = 'main'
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
    private surfaces: SurfaceOptions = {},
  ) {
    this.maxEdge = surfaces.maxEdge ?? 0
    this.pacer = new FramePacer((frame) => this.output.draw(frame, 1), 16, true, fps)
    this.queue = new DecodeQueue(
      fps,
      Math.max(4, Math.ceil(fps * 0.12)),
      Math.max(6, Math.ceil(fps * 0.16)),
    )
    if (media) this.renderMode = 'mse'
  }

  get externalSurface() {
    return Boolean(this.media || this.renderMode === 'offscreen')
  }

  private useWorker() {
    return (
      !this.media &&
      !this.workerDisabled &&
      typeof Worker === 'function' &&
      typeof VideoDecoder === 'function' &&
      typeof VideoDecoder.isConfigSupported === 'function'
    )
  }

  policyLabel() {
    if (this.media) return t('System player · MSE')
    const base =
      this.acceleration === 'prefer-hardware' ? t('Hardware preferred') : t('System-selected decoder')
    if (!this.worker) return base
    const suffix = this.renderMode === 'offscreen' ? 'Worker · Offscreen' : 'Worker'
    return `${base} · ${suffix}`
  }

  setViewport(maxEdge: number) {
    this.maxEdge = Number.isFinite(maxEdge) && maxEdge > 0 ? maxEdge : 0
    this.worker?.setViewport(this.maxEdge)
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

  private close() {
    this.configGeneration++
    this.configuring = false
    this.staged.length = 0
    this.newestTimestamp = 0
    this.player?.close()
    this.player = undefined
    this.worker?.close()
    this.worker = undefined
    this.needKey = true
    if (this.media) this.media.hidden = true
    this.pacer.reset()
    const old = this.current
    this.current = undefined
    if (old && old.state !== 'closed') old.close()
  }

  reset() {
    this.close()
    this.config = undefined
    this.width = 0
    this.height = 0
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
      const nextConfig = new Uint8Array(raw, 24, size)
      const unchanged =
        !!(this.current || this.worker || this.player) &&
        this.width === width &&
        this.height === height &&
        sameBytes(this.config, nextConfig)
      received = size
      if (!unchanged) {
        if (this.worker && this.useWorker()) {
          this.width = width
          this.height = height
          this.config = nextConfig.slice()
          this.needKey = true
          resize(width, height)
          this.worker.reconfigure({
            codec: configuration(this.config, this.format).codec,
            width,
            height,
            fps: this.fps,
            config: this.config,
            hardwareAcceleration: this.acceleration,
          })
        } else {
          this.reset()
          this.width = width
          this.height = height
          resize(width, height)
          this.config = nextConfig.slice()
        }
      } else {
        this.needKey = true
      }
      header = new DataView(raw, offset)
    }
    const bytes = new Uint8Array(raw, offset + 12)
    const length = bytes.byteLength
    if (header.getUint8(0) & 0xc0 || header.getUint32(8) !== length || !length)
      throw Error(t('Invalid video packet'))
    // EncodedVideoChunk or Worker postMessage may detach the response, so count bytes before push.
    this.push(header, bytes, width, height)
    return received + length
  }

  switchBackend(acceleration: HardwareAcceleration, media?: HTMLVideoElement) {
    this.close()
    this.acceleration = acceleration
    this.media = media
    this.renderMode = media ? 'mse' : 'main'
    this.output.resync()
  }

  private startWorker(width: number, height: number) {
    if (!this.config) return
    const params = configuration(this.config, this.format)
    const current = new WorkerDecoder({
      codec: params.codec,
      width,
      height,
      fps: this.fps,
      config: this.config,
      hardwareAcceleration: this.acceleration,
      surfaceHost: this.surfaces.surfaceHost,
      surfaceBefore: this.surfaces.surfaceBefore,
      maxEdge: this.maxEdge,
      paint: (frame) => {
        if (this.worker === current) this.output.draw(frame, 1)
      },
      onMode: (mode, accel) => {
        if (this.worker !== current) return
        this.renderMode = mode
        this.acceleration = accel
        this.output.policyChanged?.()
      },
      onPresented: ({ width: w, height: h, timestamp, frames, mode, decoded, coalesced }) => {
        if (this.worker !== current) return
        this.decoded += decoded
        this.merged += coalesced
        if (frames > 0) {
          this.output.present(w, h, frames, timestamp, {
            offscreen: mode === 'offscreen',
          })
        }
      },
      resync: () => {
        if (this.worker === current) this.output.resync()
      },
      fail: () => {
        if (this.worker !== current) return
        // Fall back transparently to main-thread WebCodecs on the same stream.
        this.workerDisabled = true
        this.close()
        this.renderMode = 'main'
        this.output.policyChanged?.()
        this.output.resync()
      },
    })
    this.worker = current
  }

  private decodeMain(data: Uint8Array<ArrayBuffer>, key: boolean, timestamp: number) {
    if (!this.current || !this.config) return
    this.newestTimestamp = timestamp
    const chunk = videoChunk(this.config, data, key, timestamp)
    this.current.decode(new EncodedVideoChunk(chunk))
  }

  private configureMain(
    width: number,
    height: number,
    firstChunk: { data: Uint8Array<ArrayBuffer>; key: boolean; timestamp: number },
  ) {
    if (!this.config) return
    const params = configuration(this.config, this.format)
    const baseConfig: VideoDecoderConfig = {
      codec: params.codec,
      codedWidth: width,
      codedHeight: height,
      optimizeForLatency: true,
    }
    const generation = ++this.configGeneration
    const apply = (
      resolved:
        | { supported: false }
        | {
            supported: true
            hardwareAcceleration: HardwareAcceleration
            config: VideoDecoderConfig
          },
    ) => {
      if (generation !== this.configGeneration || !this.config) return
      this.configuring = false
      if (!resolved.supported) {
        this.staged.length = 0
        this.output.error(new Error(t('No decoded frames received')))
        return
      }
      if (this.acceleration !== resolved.hardwareAcceleration) {
        this.acceleration = resolved.hardwareAcceleration
        this.output.policyChanged?.()
      }
      const decoder = new VideoDecoder({
        output: (frame) => {
          if (this.current === decoder) {
            this.queue.output(decoder.decodeQueueSize)
            this.decoded++
            if (this.pacer.push(frame, this.newestTimestamp)) this.merged++
          } else frame.close()
        },
        error: (reason) => {
          if (this.current === decoder) this.output.error(reason)
        },
      })
      this.current = decoder
      this.renderMode = 'main'
      this.queue.reset(firstChunk.data.byteLength + this.config.byteLength)
      decoder.configure(resolved.config)
      const pending = this.staged
      this.staged = []
      for (const item of pending) {
        if (this.current !== decoder || this.configuring) break
        this.decodeMain(item.data, item.key, item.timestamp)
      }
    }
    this.staged = [firstChunk]
    const cached = cachedDecoderConfig(baseConfig, this.acceleration)
    if (cached) {
      apply(cached)
      return
    }
    this.configuring = true
    void resolveDecoderConfig(baseConfig, this.acceleration).then(apply, (reason) => {
      if (generation === this.configGeneration) this.output.error(reason)
    })
  }

  private push(header: DataView, data: Uint8Array<ArrayBuffer>, width: number, height: number) {
    const flags = header.getUint8(0)
    this.received++
    if (!this.config) return
    const key = !!(flags & 0x20)
    const timestamp = videoTimestamp(header)
    const media = this.media
    if (media) {
      // WebKit can expose MP4 playback without exposing WebCodecs. Keep
      // scrcpy's compressed stream and the original aspect ratio on this path.
      if (this.needKey && !key) return
      this.needKey = false
      if (!this.player) {
        this.renderMode = 'mse'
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
          this.clockProfile,
        )
        media.hidden = false
      }
      if (this.player.push(data, key, timestamp) === false) {
        this.needKey = true
        this.output.resync()
      }
      return
    }
    if (this.useWorker()) {
      if (this.needKey && !key) return
      this.needKey = false
      if (!this.worker) this.startWorker(width, height)
      if (this.worker && this.worker.push(data, key, timestamp) === false) {
        this.close()
        this.output.resync()
      }
      return
    }
    if (this.configuring) {
      if (this.staged.length >= 16) {
        this.staged.length = 0
        if (!key) return this.output.resync()
      }
      this.staged.push({ data, key, timestamp })
      return
    }
    if (this.current && this.queue.full(this.current.decodeQueueSize, data.byteLength)) {
      this.close()
      if (!key) return this.output.resync()
    }
    if (!this.current) {
      if (!key) return
      this.needKey = false
      this.configureMain(width, height, { data, key, timestamp })
      return
    }
    this.needKey = false
    this.decodeMain(data, key, timestamp)
  }
}
