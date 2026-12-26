import { screenMode, type ScreenMode } from '../remote/display.mjs'
import { call, desktop } from './api'
import type { Devices } from './device'
import { error } from './ui'

export type Preferences = {
  lanPort: number
  adbPort: number | null
  logLevel: string
  logSizeMb: number
  closeToTray: boolean
  startInTray: boolean
  screenOnConnect: ScreenMode | null
}
type Settings = {
  preferences: Preferences
  defaults: Preferences
  activeAdbPort: number | null
  tray: boolean
  logDir: string
  logProblem: boolean
}

export class AppPreferences {
  private mode: ScreenMode = 'keep'
  private saving = false
  readonly ready = desktop ? this.initialize().catch(error) : Promise.resolve()

  constructor(private readonly devices: Pick<Devices, 'current' | 'reconnect'>) {}

  get screen() {
    return this.mode
  }

  private async initialize() {
    const { preferences } = await call<Settings>('app_settings')
    this.mode = screenMode(preferences.screenOnConnect)
    const key = 'aaphone.screenOnConnect'
    let legacy
    try {
      legacy = localStorage.getItem(key)
    } catch {
      return
    }
    if (legacy === null) return
    if (preferences.screenOnConnect == null) {
      // Import before the first status check. Migration is not an interactive change.
      this.mode = screenMode(legacy)
      await call('save_app_settings', { preferences: { ...preferences, screenOnConnect: this.mode } })
    }
    try {
      localStorage.removeItem(key)
    } catch {
      // An explicit choice in the application always takes precedence.
    }
  }

  async read() {
    await this.ready
    return call<Settings>('app_settings')
  }

  // Both the staged settings and quick selectors commit before reconnecting.
  async save(change: Preferences | ScreenMode, target: string | null) {
    if (this.saving) throw new Error('正在保存设置，请稍候')
    this.saving = true
    try {
      await this.ready
      const preferences =
        typeof change === 'string'
          ? { ...(await this.read()).preferences, screenOnConnect: change }
          : change
      const next = screenMode(preferences.screenOnConnect)
      await call('save_app_settings', { preferences })
      if (next === this.mode) return { message: '设置已保存' }
      this.mode = next
      if (!target || target !== this.devices.current)
        return { message: '设置已保存，下次连接手机时生效' }
      try {
        await this.devices.reconnect(target, false)
        return { message: '设置已保存，已请求重连当前手机' }
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e)
        return { message: '设置已保存，重连失败，请手动重连当前手机。' + reason, warning: true }
      }
    } finally {
      this.saving = false
    }
  }
}
