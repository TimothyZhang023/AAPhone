import { t } from '../remote/i18n.mjs'
import { fillScreenMenu, screenMode, type ScreenMode } from '../remote/display.mjs'
import type { AppPreferences, SaveResult } from './preferences'
import { el, field, note, run, toast } from './ui'

export function showSaveResult(result: SaveResult, adbPortChanged = false) {
  const warning = result.status === 'reconnect-failed'
  let message = t('Settings saved')
  if (result.status === 'next-connection') message += t('. Applies next time you connect')
  if (result.status === 'reconnect-requested') message += t('. Requested a reconnect to this phone')
  if (warning) {
    const { error } = result
    message +=
      t(". Couldn't reconnect. Reconnect the phone manually. ") +
      (error instanceof Error ? error.message : String(error))
  }
  if (adbPortChanged) message += t('. Restart the app and local plugin to use the new ADB port')
  toast(message, warning)
}

export function screenMenu(value: ScreenMode) {
  const menu = el('select', 'field')
  menu.id = 'connect-screen'
  fillScreenMenu(menu, value)
  return menu
}

export function screenFields({
  current,
  preferences,
}: {
  current: string | null
  preferences: AppPreferences
}) {
  const menu = screenMenu(preferences.screen)
  menu.onchange = () =>
    void run(async () => {
      const mode = screenMode(menu.value)
      if (mode === preferences.screen || menu.disabled) return
      menu.disabled = true
      try {
        showSaveResult(await preferences.save(mode, current))
      } finally {
        menu.value = preferences.screen
        menu.disabled = false
      }
    })
  return [
    field(t('Phone screen on connect'), menu),
    note(
      current
        ? t(
            'Changes save automatically and reconnect this phone once. You can still mirror and control it with the display off.',
          )
        : t('Changes save automatically and apply next time you connect.'),
    ),
  ]
}
