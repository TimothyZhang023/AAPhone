export function frameRate(label: HTMLElement): { reset(): void; tick(): void }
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
