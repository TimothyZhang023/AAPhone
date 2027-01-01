export type RegionPoint = { x: number; y: number }
export type Dimensions = { width: number; height: number }
export function regionPoint(
  region: { left: number; top: number; right: number; bottom: number },
  index: number,
  mode: 'center' | 'coverage' | 'random',
  random?: () => number,
): RegionPoint
export function tapDelay(interval: number, jitter: number, random?: () => number): number
export function mapRegionPoint(
  point: RegionPoint,
  display: Dimensions,
  frame: Dimensions,
): RegionPoint | undefined
export function bindTimedTap(
  canvas: HTMLCanvasElement,
  trigger: HTMLElement,
  options: {
    ready(): boolean
    revision(): number
    live(): boolean
    inputActive(): boolean
    extent?: () => Dimensions
    sendTap(
      event: RegionPoint &
        Dimensions & { interval_ms: number } & ({ op: 'tap'; seq: number } | { op: 'frame_tap' }),
      current: () => boolean,
    ): Promise<boolean>
    notify(message: string): void
  },
): { reset(): void }
