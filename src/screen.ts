import { screenPreference } from '../remote/display.mjs'
import { action, call } from './api'
import { el, field, note, toast } from './ui'

const screen = screenPreference((message) => toast(message, true))

export function screenMenu() {
  const menu = el('select', 'field')
  menu.id = 'connect-screen'
  screen.bind(menu)
  return menu
}

export function screenFields() {
  const menu = screenMenu()
  return [
    field('连接时手机屏幕', menu),
    note('下次连接生效。仅关闭实体屏时仍可投屏操作，手机不会自动解锁。'),
  ]
}

export async function connectScreen(serial: string) {
  if (screen.value === 'wake') return action(serial, { op: 'key', key: 'wake' })
  if (screen.value === 'off') return call('blank_display', { serial })
}
