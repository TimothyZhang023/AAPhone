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
type Report = { saved: string[]; installed: string[]; errors: string[] }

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
    status('LoaderCircle', '准备传输至 ' + serial)
    details.replaceChildren()
    const progress = new Channel<Progress>(({ index, name, apk }) => {
      if (!busy) return
      status('LoaderCircle', (apk ? '正在安装 APK' : '正在传输文件') + ' · ' + index + ' / ' + count)
      details.replaceChildren(
        el('p', '', name),
        el('p', '', serial + (apk ? ' · 如有提示，请在手机上确认安装' : ' · 下载')),
      )
    })
    try {
      const { saved, installed, errors } = await call<Report>('transfer_drop', { serial, id, progress })
      const summary = []
      if (saved.length) summary.push(saved.length + ' 个文件已保存到「下载」')
      if (installed.length) summary.push('已安装 ' + installed.length + ' 个 APK')
      if (errors.length) summary.push(summary.length ? '部分操作未完成' : '传输未完成')
      status(errors.length ? 'CircleAlert' : 'CircleCheck', summary.join(' · '))
      transfer.classList.toggle('failed', !!errors.length)
      details.replaceChildren(...errors.map((message) => el('p', 'transfer-error', message)))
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
        ? '正在传输，请稍后再试'
        : target
          ? '松开以发送到手机'
          : '请先连接并选择手机'
      const actions = []
      if (count > apks) actions.push(count - apks + ' 个文件保存到「下载」')
      if (apks) actions.push('自动安装 ' + apks + ' 个 APK')
      $('drop-action').textContent = target ? actions.join(' · ') : ''
      $('drop-device').textContent = target ? $('model').textContent + ' · ' + target : ''
      zone.hidden = false
      return
    }
    const serial = target
    target = null
    zone.hidden = true
    if (payload.type === 'leave') return
    if (payload.type === 'rejected') return error(payload.message)
    if (dialog.open) return error('请关闭对话框后再拖入文件')
    if (busy) return error('正在传输，请稍后再试')
    if (!serial || !devices.current) return error('请先连接并选择手机，再拖入文件')
    if (serial !== devices.current) return error('目标手机已切换，请重新拖入文件')
    void send(serial, payload.id, payload.count)
  }).catch(error)
}
