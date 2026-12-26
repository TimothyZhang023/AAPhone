import type { PhoneResources } from '../remote/resources.mjs'
import { invoke, isTauri } from '@tauri-apps/api/core'
export type Device = {
  serial: string
  state: string
  model: string
  transport: 'usb' | 'wireless'
}
export type Status = {
  inboxRevision?: [number, number, number | null] | null
  supportsDrop?: boolean
  resources?: PhoneResources | null
  minimized?: boolean
  reconfigurePreview?: number | null
  devices: Device[]
  selected: string | null
  active: string | null
  activeTransportId?: number | null
  wireless: string | null
  adb: string
  version: string
  error: string | null
  receiver: {
    serial: string | null
    state: string
    detail: string | null
    updated_at: number
    background?: { running: boolean; battery_exempt: boolean; restricted: boolean }
  }
}
export type Info = {
  width: number
  height: number
  android: string
  battery: number | null
  charging: boolean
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
export const transports = { usb: 'USB', wireless: '无线调试' }
export const receiverLabels: Record<string, string> = {
  live: '实时同步中',
  offline: '等待连接',
  missing: '安装手机端以同步',
  permission: '等待通知授权',
  paused: '同步未就绪',
  unresponsive: '手机端响应超时',
  select: '请先选择设备',
  error: '接收服务异常',
  connecting: '连接中',
}
