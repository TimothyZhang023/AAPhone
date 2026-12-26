import { onLanguageChange, t } from '../remote/i18n.mjs'
import { bindSound } from '../remote/audio.mjs'
import { call } from './api'
import { $, el, field, icon, note, toast } from './ui'

// Use the same output-only decoder and playout clock as the LAN client.
// The local player never opens a LAN listener or claims audio on startup.
export function desktopSound(target: () => string | null) {
  const select = el('select', 'field')
  select.id = 'audio-output'
  function options() {
    const current = select.value || 'phone'
    select.replaceChildren(
      new Option(t('Android phone'), 'phone'),
      new Option(t('This device'), 'remote'),
    )
    select.value = current
  }
  options()
  onLanguageChange(options)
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
      if (!serial) throw Error(t('Phone disconnected'))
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
      return [field(t('Audio output'), select), row]
    },
  }
}
