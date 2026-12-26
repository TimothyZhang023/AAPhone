export class DecodeQueue {
  constructor(fps: number, steady: number)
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
): { close(): void; push(bytes: Uint8Array, key: boolean, timestamp: number): boolean | undefined }
