import { bindSound } from '../remote/audio.mjs'
import { call } from './api'
import { $, el, field, icon, note, toast } from './ui'

// Use the same output-only decoder and playout clock as the LAN client.
// The local player never opens a LAN listener or claims audio on startup.
export function desktopSound(target: () => string | null) {
  const select = el('select', 'field')
  select.id = 'audio-output'
  select.append(new Option('Android 手机播放', 'phone'), new Option('此设备播放', 'remote'))
  const info = note('')
  info.id = 'audio-info'
  info.setAttribute('role', 'status')
  const retry = el('button', 'btn')
  retry.id = 'audio-retry'
  const shortcut = $<HTMLButtonElement>('sound')
  let sequence = 0
  const player = bindSound({
    select,
    info,
    retry,
    shortcut,
    toast: (message) => toast(message, true),
    preference: null,
    renderIcon: (playing) => shortcut.replaceChildren(icon(playing ? 'Volume2' : 'VolumeX')),
    openOutput(codec, receive, disconnected) {
      const serial = target()
      if (!serial) throw Error('手机已断开')
      const request = { serial, id: ++sequence }
      let closed = false,
        started = false,
        playing = false
      const stop = () => void call('audio_stop', request).catch(() => {})
      async function read() {
        try {
          started = await call<boolean>('audio_start', { ...request, codec })
          if (closed) {
            if (started) stop()
            return
          }
          if (!started) return receive('busy')
          while (!closed) {
            const packet = await call<ArrayBuffer>('audio_frame', request)
            if (closed) return
            if (!(new Uint8Array(packet)[0] & 0x40)) playing = true
            receive(packet)
          }
        } catch {
          if (closed) return
          if (started && !playing) receive('unavailable')
          else disconnected()
        }
      }
      void read()
      return {
        close() {
          if (closed) return
          closed = true
          if (started) stop()
        },
      }
    },
  })
  return {
    ...player,
    fields() {
      const row = el('div', 'audio-status')
      row.append(info, retry)
      return [field('声音输出', select), row]
    },
  }
}
