import { t } from '../remote/i18n.mjs'
import { diagnostic } from './diagnostics'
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
  if (!desktop) throw new Error(t('Connect a phone in the AAPhone desktop app.'))
  try {
    return await invoke<T>(cmd, args)
  } catch (reason) {
    // Only Tauri command failures are serialized as strings.
    throw typeof reason === 'string' ? diagnostic(reason) : reason
  }
}
export const action = (serial: string, action: Action) => call('device_action', { serial, action })
export const transports = {
  usb: 'USB',
  get wireless() {
    return t('Wireless debugging')
  },
}
export const receiverLabels: Record<string, string> = {
  get live() {
    return t('Syncing')
  },
  get offline() {
    return t('Waiting')
  },
  get missing() {
    return t('Install app to sync')
  },
  get permission() {
    return t('Grant notification access')
  },
  get paused() {
    return t('Sync unavailable')
  },
  get unresponsive() {
    return t('Android app timed out')
  },
  get select() {
    return t('Select a device first')
  },
  get error() {
    return t('Receiver error')
  },
  get connecting() {
    return t('Connecting')
  },
}
