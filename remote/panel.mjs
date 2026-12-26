import { onLanguageChange, t } from './i18n.mjs'
import { fillScreenMenu, screenMode } from './display.mjs'

// A browser owns a separate display handle for each authenticated phone connection.
// Restarting a decoder, changing quality or pausing video leaves that handle alone.
export function bindPhoneDisplay(menu, { action, notify }) {
  const key = 'aaphone.screenOnConnect'
  let mode = 'keep'
  try {
    mode = screenMode(localStorage.getItem(key))
  } catch {
    // Storage may be blocked. Use the setting for this page only.
  }
  fillScreenMenu(menu, mode)
  onLanguageChange(() => fillScreenMenu(menu, mode))
  menu.onchange = () => {
    mode = screenMode(menu.value)
    try {
      localStorage.setItem(key, mode)
    } catch {
      notify(t("Can't save locally. The screen setting applies to this session only."))
    }
  }

  let session, socket, heartbeat
  function release() {
    clearInterval(heartbeat)
    if (!socket) return
    socket.onclose = null
    socket.close()
    socket = undefined
  }
  function disconnect() {
    session = undefined
    release()
  }
  function connect() {
    if (session) return
    const token = Symbol()
    session = token
    if (mode === 'wake') return void action({ op: 'key', key: 'wake' }, () => session === token)
    if (mode !== 'off') return
    try {
      const panel = new WebSocket('wss://' + location.host + '/api/display-off')
      socket = panel
      let ready = false
      panel.onmessage = ({ data }) => {
        if (data === 'ready') ready = true
      }
      heartbeat = setInterval(() => {
        if (panel.readyState === WebSocket.OPEN) panel.send('keepalive')
      }, 5000)
      panel.onclose = () => {
        if (socket !== panel) return
        clearInterval(heartbeat)
        socket = undefined
        if (ready) session = undefined
        notify(
          ready
            ? t('Display control disconnected. Check the phone screen.')
            : t("Couldn't turn off the physical display. Check your phone."),
        )
      }
    } catch {
      notify(t("Couldn't turn off the physical display. Check your phone."))
    }
  }
  return {
    connect,
    release,
    disconnect,
    get connected() {
      return !!session
    },
  }
}
