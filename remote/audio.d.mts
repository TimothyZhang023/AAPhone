export type AudioOutput = {
  close(): void
  played?(): void
}

export function bindSound(options: {
  select: HTMLSelectElement
  info: HTMLElement
  retry: HTMLButtonElement
  shortcut: HTMLButtonElement
  toast(message: string): void
  renderIcon?(playing: boolean): void
  preference?: string | null
  openOutput?(
    codec: 'opus' | 'aac' | 'raw',
    receive: (packet: ArrayBuffer | 'busy' | 'unavailable') => void,
    disconnected: () => void,
  ): AudioOutput
}): {
  unlock(gesture?: boolean): void
  present(): void
  video(timestamp: number): void
  switching(): void
  stop(resetOutput?: boolean): void
}
