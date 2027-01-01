export { AdaptiveFramePacer } from './mse.mjs'

export type WorkerRenderMode = 'offscreen' | 'transfer'

export type WorkerPresentedEvent = {
  width: number
  height: number
  timestamp: number
  frames: number
  mode: WorkerRenderMode
  decoded: number
  coalesced: number
}

export class WorkerDecoder {
  mode: WorkerRenderMode
  hardwareAcceleration: HardwareAcceleration
  state?: 'closed'
  surface?: HTMLCanvasElement

  constructor(options: {
    codec: string
    width: number
    height: number
    fps: number
    config: Uint8Array<ArrayBuffer>
    hardwareAcceleration?: HardwareAcceleration
    surfaceHost?: HTMLElement
    surfaceBefore?: Node | null
    maxEdge?: number
    paint?: (frame: VideoFrame) => void
    onPresented?: (event: WorkerPresentedEvent) => void
    onMode?: (mode: WorkerRenderMode, acceleration: HardwareAcceleration) => void
    onSample?: (sample: ImageData) => void
    resync?: () => void
    fail?: () => void
  })

  reconfigure(options: {
    codec: string
    width: number
    height: number
    fps: number
    config: Uint8Array<ArrayBuffer>
    hardwareAcceleration?: HardwareAcceleration
  }): void
  setViewport(maxEdge: number): void
  requestSample(): boolean
  push(bytes: Uint8Array<ArrayBuffer>, key: boolean, timestamp: number): boolean
  close(): void
}
