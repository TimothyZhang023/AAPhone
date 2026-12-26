import { fillScreenMenu, screenMode, type ScreenMode } from '../remote/display.mjs'
import { action, call } from './api'
import type { Devices } from './device'
import { el, field, note, run, toast } from './ui'

export function screenMenu(value: ScreenMode) {
  const menu = el('select', 'field')
  menu.id = 'connect-screen'
  fillScreenMenu(menu, value)
  return menu
}

export function screenFields({ current, preferences }: Devices) {
  const menu = screenMenu(preferences.screen)
  menu.onchange = () =>
    void run(async () => {
      const mode = screenMode(menu.value)
      if (mode === preferences.screen || menu.disabled) return
      menu.disabled = true
      try {
        const result = await preferences.save(mode, current)
        toast(result.message, result.warning)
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

export async function connectScreen(serial: string, mode: ScreenMode) {
  if (mode === 'wake') return action(serial, { op: 'key', key: 'wake' })
  if (mode === 'off') return call('blank_display', { serial })
}
