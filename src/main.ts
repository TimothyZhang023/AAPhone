import './style.css'
import { bindLanguage } from '../remote/i18n.mjs'
import { desktopChinese } from './messages'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { bindTheme } from '../remote/display.mjs'
import { desktop } from './api'
import { initIcons, run } from './ui'
import { listen } from '@tauri-apps/api/event'
import { settings } from './settings'
import { Devices } from './device'
import { Inbox } from './inbox'
import { initLan } from './lan'
import { initFileDrop } from './drop'

bindLanguage(desktopChinese)
bindTheme('light', (mode) => {
  if (desktop)
    void getCurrentWindow()
      .setTheme(mode === 'auto' ? null : mode)
      .catch(() => {})
})
initIcons()
const devices = new Devices()
const inbox = new Inbox(devices)
initLan(devices)
initFileDrop(devices)
devices.onRefresh = (revision) => inbox.update(revision)
if (desktop) {
  void listen<'settings' | 'show' | 'reconnect'>('desktop-action', ({ payload }) => {
    void run(async () => {
      if (payload === 'settings') return settings(devices)
      if (payload === 'reconnect') return devices.reconnect()
      await devices.refresh()
    })
  })
}

async function tick() {
  await devices.refresh()
  window.setTimeout(tick, document.hidden ? 5500 : 1750)
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void devices.refresh()
})
void tick()
