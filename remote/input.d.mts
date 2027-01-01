import type { Action } from '../src/api'

export type StreamEvent =
  | { action: string; x: number; y: number; width: number; height: number; elapsed_ms: number }
  | { op: 'prepare' }
  | { op: 'key'; key: string }
  | { op: 'edit'; key: string; ctrl?: boolean; shift?: boolean }
  | { op: 'text'; text: string }

export function textCommands(text: string): Iterable<Extract<StreamEvent, { op: 'text' }>>

export class PendingText {
  append(event: StreamEvent | Action, revision: number): boolean
  clear(event?: StreamEvent | Action): void
}

export function bindPhoneInput(
  canvas: HTMLCanvasElement,
  options: {
    ready(): boolean
    live(): boolean
    extent?: () => { width: number; height: number }
    send(event: StreamEvent): void | Promise<void>
    fallback(action: Action): void | Promise<void>
    compose(text: string): void
  },
): { readonly active: boolean; cancel(): void; adapt(): void; reset(): void }
