import type { Action } from '../src/api'

type StreamEvent =
  | { action: string; x: number; y: number; width: number; height: number; elapsed_ms: number }
  | { op: 'prepare' }
  | { op: 'key'; key: string }
  | { op: 'text'; text: string }

export function bindPhoneInput(
  canvas: HTMLCanvasElement,
  options: {
    ready(): boolean
    live(): boolean
    send(event: StreamEvent): void
    fallback(action: Action): void
    compose(text: string): void
  },
): { readonly active: boolean; cancel(): void; adapt(): void; reset(): void }
