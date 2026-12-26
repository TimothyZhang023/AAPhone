import { fillScreenMenu, screenMode, type ScreenMode } from '../remote/display.mjs'
import type { AppPreferences, SaveResult } from './preferences'
import { el, field, note, run, toast } from './ui'

export function showSaveResult(result: SaveResult, adbPortChanged = false) {
  const warning = result.status === 'reconnect-failed'
  let message = '设置已保存'
  if (result.status === 'next-connection') message += '，下次连接手机时生效'
  if (result.status === 'reconnect-requested') message += '，已请求重连当前手机'
  if (warning) {
    const { error } = result
    message +=
      '，重连失败，请手动重连当前手机。' + (error instanceof Error ? error.message : String(error))
  }
  if (adbPortChanged) message += '。请重启应用和本地插件以使用新 ADB 端口'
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
    field('连接时手机屏幕', menu),
    note(
      current
        ? '修改后自动保存并重连当前手机一次。仅关闭实体屏时仍可投屏操作。'
        : '修改后自动保存，下次连接手机时生效。',
    ),
  ]
}
