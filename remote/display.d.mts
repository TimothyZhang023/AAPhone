export function resolutionMenu(select: HTMLSelectElement, style?: 'toolbar' | 'detail' | 'compact'): void
export function windowPreset(edge: number, previous?: number): number
export function bindWorkspace(
  root: HTMLElement,
): (aspect: number | null, width?: number, height?: number) => void
export function fitPhoneFrame(
  frame: HTMLElement,
  viewport: HTMLElement,
  width: number,
  height: number,
): number
export function bindTheme(
  fallback: 'light' | 'dark',
  changed?: (mode: 'light' | 'dark' | 'auto') => void,
): void
export type ScreenMode = 'keep' | 'wake' | 'off'
export function screenMode(value: unknown): ScreenMode
export function fillScreenMenu(menu: HTMLSelectElement, value: ScreenMode): void
export function screenPreference(warn: (message: string) => void): {
  readonly value: ScreenMode
  bind(...menus: HTMLSelectElement[]): void
}
export const minAutoMbps: number
export function targetMbps(size: number, fps: number, mbps?: number): number
export function streamSummary(
  codec: 'h264' | 'h265',
  width: number,
  height: number,
  size: number,
  fps: number,
  mbps: number,
): string
export function bitrateMenu(select: HTMLSelectElement, size: number, fps: number, mbps: number): void
export function formatBandwidth(bytes: number, elapsedMs: number): string
export function presentedFrames(
  video: HTMLVideoElement,
): (metadata?: VideoFrameCallbackMetadata) => number
export function displayedFrames(
  previous: VideoPlaybackQuality | undefined,
  current: VideoPlaybackQuality | undefined,
  submitted: number,
): number
export function frameRate(
  label: HTMLElement,
  bandwidth: HTMLElement,
  report?: (now: number) => void,
): {
  reset(): void
  received(size: number): void
  tick(frames?: number, video?: HTMLVideoElement): void
}
export type RotationMode =
  'auto' | 'lock' | 'portrait' | 'landscape' | 'reverse_landscape' | 'reverse_portrait'
export interface Rotation {
  mode: RotationMode
  actual: RotationMode | null
  forced: boolean | null
}
export function rotationPanel(
  controls: {
    select: HTMLSelectElement
    force: HTMLInputElement
    status: HTMLElement
    apply: HTMLButtonElement
  },
  request: (change: { mode?: RotationMode; force?: boolean }) => Promise<Rotation>,
): () => Promise<void>
