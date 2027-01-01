export type PlatformProfile = {
  appleMobile: boolean
  webkit: boolean
  mobile: boolean
}

export type LiveClockProfile = boolean | 'appleMobile' | 'webkit' | 'default'

export type DecoderConfigResolution =
  | { supported: false }
  | {
      supported: true
      hardwareAcceleration: HardwareAcceleration
      config: VideoDecoderConfig
    }

export function platformProfile(nav?: Navigator): PlatformProfile
export function supportsOffscreenCanvas(): boolean
export function clearDecoderConfigCache(): void
export function cachedDecoderConfig(
  baseConfig: VideoDecoderConfig,
  preferred?: HardwareAcceleration,
): DecoderConfigResolution | undefined
export function resolveDecoderConfig(
  baseConfig: VideoDecoderConfig,
  preferred?: HardwareAcceleration,
): Promise<DecoderConfigResolution>

export class FramePacer {
  constructor(
    draw: (frame: VideoFrame) => void,
    maxWait?: number,
    mergeStartup?: boolean,
    fps?: number,
    scheduling?: {
      request: (cb: (now: number) => void) => number
      cancel: (id: number) => void
      now?: () => number
    },
  )
  reset(): void
  push(frame: VideoFrame, newest?: number): boolean
}

export class AdaptiveFramePacer {
  vsyncMs: number
  constructor(
    paint: (frame: VideoFrame) => void,
    release: (frame: VideoFrame) => void,
    options?: {
      fps?: number
      request?: (cb: (now: number) => void) => number
      cancel?: (id: number) => void
      now?: () => number
    },
  )
  setFps(fps?: number): void
  resetTiming(): void
  reset(): void
  push(frame: VideoFrame, newest?: number): boolean
}

export class DecodeQueue {
  constructor(fps: number, steady: number, burst?: number)
  reset(bytes?: number): void
  output(depth: number): void
  full(depth: number, size: number): boolean
}

export function videoTimestamp(header: DataView): number
export function videoChunk(
  config: Uint8Array<ArrayBuffer>,
  bytes: Uint8Array<ArrayBuffer>,
  key: boolean,
  timestamp: number,
): EncodedVideoChunkInit
export function configuration(bytes: Uint8Array, format?: 'h264' | 'h265'): { codec: string }
export function mediaSource(): typeof MediaSource | undefined
export function playVideo(
  video: HTMLVideoElement,
  config: ReturnType<typeof configuration>,
  width: number,
  height: number,
  fps: number,
  present: (width: number, height: number, frames: number) => void,
  fail: (message: string) => void,
  profile?: LiveClockProfile,
): { close(): void; push(bytes: Uint8Array, key: boolean, timestamp: number): boolean | undefined }
