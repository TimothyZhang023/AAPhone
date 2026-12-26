import { setLanguage, t, type Language } from '../remote/i18n.mjs'
import { screenMode, type ScreenMode } from '../remote/display.mjs'
import { call, desktop } from './api'
import type { DeviceConnection } from './connection'

export type Preferences = {
  language: Language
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

export type SaveResult =
  | { status: 'saved' | 'next-connection' | 'reconnect-requested' }
  | { status: 'reconnect-failed'; error: unknown }

export class AppPreferences {
  private mode: ScreenMode = 'keep'
  private saving = false
  readonly ready: Promise<void>

  constructor(
    private readonly connection: Pick<DeviceConnection, 'current' | 'reconnect'>,
    reportError: (error: unknown) => void,
  ) {
    this.ready = desktop ? this.initialize().catch(reportError) : Promise.resolve()
  }

  get screen() {
    return this.mode
  }

  private async initialize() {
    const { preferences } = await call<Settings>('app_settings')
    setLanguage(preferences.language)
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
  async save(change: Preferences | ScreenMode, target: string | null): Promise<SaveResult> {
    if (this.saving) throw new Error(t('Saving settings. Please wait.'))
    this.saving = true
    try {
      await this.ready
      const preferences =
        typeof change === 'string'
          ? { ...(await this.read()).preferences, screenOnConnect: change }
          : change
      const next = screenMode(preferences.screenOnConnect)
      await call('save_app_settings', { preferences })
      setLanguage(preferences.language)
      if (next === this.mode) return { status: 'saved' }
      this.mode = next
      if (!target || target !== this.connection.current) return { status: 'next-connection' }
      try {
        await this.connection.reconnect(target)
        return { status: 'reconnect-requested' }
      } catch (error) {
        return { status: 'reconnect-failed', error }
      }
    } finally {
      this.saving = false
    }
  }
}
