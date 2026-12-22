import { invoke, isTauri } from '@tauri-apps/api/core'
export type Device = {
  serial: string
  state: string
  model: string
  transport: 'usb' | 'wireless' | 'emulator'
}
export type Status = {
  devices: Device[]
  selected: string | null
  active: string | null
  wireless: string | null
  adb: string
  version: string
  error: string | null
  receiver: { serial: string | null; state: string; detail: string | null; updated_at: number }
}
export type Info = {
  model: string
  serial: string
  width: number
  height: number
  android: string
  sdk: string
  battery: number | null
  charging: boolean
  foreground: string | null
}
export type Item = {
  id: number
  serial: string
  posted_at: number
  received_at: number
  package: string
  app: string
  title: string
  body: string
  redacted: boolean
}
export type Query = {
  serial?: string
  package?: string
  keyword?: string
  since_ms?: number
  after_id?: number
  before_id?: number
  limit?: number
  exclude_redacted?: boolean
}
export type Page = { items: Item[]; next_cursor: number; next_before: number | null; has_more: boolean }
export type UiNode = {
  text: string
  description: string
  resource: string
  class: string
  clickable: boolean
  enabled: boolean
  sensitive: boolean
  center: [number, number]
}
export type Action = { op: string; [key: string]: string | number | boolean }
export const desktop = isTauri()
export async function call<T = void>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!desktop) throw new Error('请在 AAPhone 桌面应用中连接手机')
  return invoke<T>(cmd, args)
}
export const action = (serial: string, action: Action) => call('device_action', { serial, action })
export const transports = { usb: 'USB', wireless: '无线调试', emulator: '模拟器' }
export const receiverLabels: Record<string, string> = {
  live: '实时同步中',
  offline: '等待连接',
  missing: '安装手机端以同步',
  permission: '等待通知授权',
  paused: '同步已暂停',
  select: '请先选择设备',
  error: '接收服务异常',
  connecting: '连接中',
}
export function label(device: Device) {
  return device.transport === 'emulator' ? 'Android 模拟器' : device.model
}
