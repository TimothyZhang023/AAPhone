import { t } from '../remote/i18n.mjs'
import { diagnostic } from './diagnostics'
import { Channel } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { call, desktop } from './api'
import type { Devices } from './device'
import { $, el, error, icon } from './ui'

type Drag =
  | { type: 'enter'; count: number; apks: number }
  | { type: 'leave' }
  | { type: 'rejected'; message: string }
  | { type: 'drop'; id: string; count: number }
type Progress = { index: number; name: string; apk: boolean }
type Report = {
  saved: string[]
  installed: string[]
  errors: { name: string | null; message: string }[]
}

export function initFileDrop(devices: Devices) {
  if (!desktop) return
  const zone = $('drop-zone')
  const transfer = $('transfer')
  const details = $('transfer-details')
  const dismiss = $('dismiss-transfer')
  const dialog = $<HTMLDialogElement>('dialog')
  let target: string | null = null
  let busy = false
  let hideTimer: number | undefined
  function hide() {
    transfer.hidden = true
    details.replaceChildren()
  }
  dismiss.onclick = hide

  function status(symbol: string, title: string) {
    $('transfer-state').replaceChildren(
      icon(symbol, symbol === 'LoaderCircle' ? 'spin' : ''),
      el('strong', '', title),
    )
  }

  async function send(serial: string, id: string, count: number) {
    busy = true
    clearTimeout(hideTimer)
    transfer.hidden = false
    dismiss.hidden = true
    transfer.classList.remove('failed')
    status('LoaderCircle', t('Preparing to send to {0}', serial))
    details.replaceChildren()
    const progress = new Channel<Progress>(({ index, name, apk }) => {
      if (!busy) return
      status(
        'LoaderCircle',
        (apk ? t('Installing APK') : t('Sending files')) + ' · ' + index + ' / ' + count,
      )
      details.replaceChildren(
        el('p', '', name),
        el(
          'p',
          '',
          serial + (apk ? t(' · Confirm installation on your phone if prompted') : t(' · Downloads')),
        ),
      )
    })
    try {
      const { saved, installed, errors } = await call<Report>('transfer_drop', { serial, id, progress })
      const summary = []
      if (saved.length) summary.push(t('Files saved to Downloads · {0}', saved.length))
      if (installed.length) summary.push(t('APKs installed · {0}', installed.length))
      if (errors.length) summary.push(summary.length ? t('Some items failed') : t('Transfer incomplete'))
      status(errors.length ? 'CircleAlert' : 'CircleCheck', summary.join(' · '))
      transfer.classList.toggle('failed', !!errors.length)
      details.replaceChildren(
        ...errors.map(({ name, message }) =>
          el('p', 'transfer-error', (name ? name + ' · ' : '') + diagnostic(message)),
        ),
      )
      for (const name of [...saved, ...installed]) details.append(el('p', '', name))
      if (!errors.length) hideTimer = window.setTimeout(hide, 8000)
    } catch (e) {
      hide()
      error(e)
    } finally {
      busy = false
      dismiss.hidden = false
    }
  }

  void listen<Drag>('phone-drop', ({ payload }) => {
    if (payload.type === 'enter') {
      target = dialog.open || busy ? null : devices.current
      if (dialog.open) return
      const { count, apks } = payload
      $('drop-title').textContent = busy
        ? t('A transfer is in progress. Try again later.')
        : target
          ? t('Drop to send to phone')
          : t('Connect and select your phone first')
      const actions = []
      if (count > apks) actions.push(t('Files to Downloads · {0}', count - apks))
      if (apks) actions.push(t('APKs to install · {0}', apks))
      $('drop-action').textContent = target ? actions.join(' · ') : ''
      $('drop-device').textContent = target ? $('model').textContent + ' · ' + target : ''
      zone.hidden = false
      return
    }
    const serial = target
    target = null
    zone.hidden = true
    if (payload.type === 'leave') return
    if (payload.type === 'rejected') return error(diagnostic(payload.message))
    if (dialog.open) return error(t('Close the dialog before dropping files'))
    if (busy) return error(t('A transfer is in progress. Try again later.'))
    if (!serial || !devices.current) return error(t('Connect and select a phone before dropping files'))
    if (serial !== devices.current) return error(t('The selected phone changed. Drop the files again.'))
    void send(serial, payload.id, payload.count)
  }).catch(error)
}
