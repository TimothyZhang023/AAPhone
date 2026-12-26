import { t } from '../remote/i18n.mjs'
import { action, call, type Status } from './api'
import type { ScreenMode } from '../remote/display.mjs'

type Maintenance = { kind: 'reconnect'; serial: string } | { kind: 'restart_server' }

// The selected phone may be offline. Only the active phone can receive screen actions.
export class DeviceConnection {
  private snapshot?: Status
  private reading?: Promise<Status>
  private maintaining = false
  private reapplyScreen = false
  constructor(private readonly reload: () => Promise<void>) {}

  get state() {
    return this.snapshot
  }
  get current() {
    return this.snapshot?.active ?? null
  }
  get selected() {
    return this.snapshot?.selected ?? this.current
  }

  async poll(resources: boolean) {
    if (this.maintaining || this.reading) return
    this.reading = call<Status>('status', { resources })
    try {
      const next = await this.reading
      if (this.maintaining) return
      const previous = this.snapshot
      // A USB reconnect can finish between polls, without an offline snapshot.
      const newTransport =
        this.reapplyScreen ||
        next.active !== this.current ||
        next.activeTransportId !== previous?.activeTransportId
      const changed = !previous || next.active !== this.current || next.selected !== previous.selected
      this.reapplyScreen = false
      this.snapshot = next
      return { next, changed, connected: newTransport ? next.active : null }
    } finally {
      this.reading = undefined
    }
  }

  async select(serial: string | null) {
    await call('select_device', { serial })
    await this.reload()
  }

  discoverWireless() {
    return call<string[]>('wireless_devices')
  }

  pair(address: string, code: string) {
    return call('pair', { address, code })
  }

  async connectWireless(address: string, remember: boolean) {
    await call('connect', { address, remember })
    await this.reload()
  }

  async forgetWireless() {
    await call('forget_wireless')
    await this.reload()
  }

  async reconnect(serial = this.selected) {
    if (!serial) throw new Error(t('Select a phone first'))
    if (serial !== this.selected) throw new Error(t('The selected phone changed. Select it again.'))
    await this.maintenance({ kind: 'reconnect', serial })
  }

  restartAdb() {
    return this.maintenance({ kind: 'restart_server' })
  }

  private async maintenance(request: Maintenance) {
    if (this.maintaining) throw new Error(t('Reconnecting. Please wait.'))
    this.maintaining = true
    try {
      // Discard an in-flight poll before touching its ADB transport. A failed
      // status read must still allow manual recovery of the selected phone.
      await this.reading?.catch(() => undefined)
      await call('adb_maintenance', { action: request })
      this.reapplyScreen = request.kind === 'restart_server' || this.snapshot?.activeTransportId == null
    } finally {
      this.maintaining = false
      await this.reload()
    }
  }
}

export async function connectScreen(serial: string, mode: ScreenMode) {
  if (mode === 'wake') return action(serial, { op: 'key', key: 'wake' })
  if (mode === 'off') return call('blank_display', { serial })
}
