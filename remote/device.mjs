import { onLanguageChange, t } from './i18n.mjs'
import { resourcePanel, watchResources } from './resources.mjs'

// Collect details only for the active session while the device section is visible.
export function bindDeviceStatus({ api, revision, visible, showStats, notify }) {
  const $ = (id) => document.getElementById(id)
  let lastOverview = -Infinity
  const fields = ['transport', 'android', 'device-size']
  let lastDevice
  onLanguageChange(() => {
    if (lastDevice) updateDevice(lastDevice)
  })
  function updateDevice(data) {
    lastDevice = data
    const online = !!data?.online
    const battery = $('battery')
    $('connection').classList.toggle('online', online)
    $('connection-label').textContent = online ? t('Connected') : t('Reconnecting')
    document.querySelector('#summary .device').classList.toggle('online', online)
    $('device').textContent = $('compact-device').textContent = data?.model || 'Android'
    $('device').title = $('device').textContent
    for (const button of document.querySelectorAll(
      '[data-shortcut],[data-key],[data-op],#compose,#type,#capture',
    ))
      button.disabled = !online
    if (!online) {
      lastOverview = -Infinity
      for (const id of fields) $(id).textContent = '—'
      battery.title = ''
      battery.querySelector('span').textContent = '—'
      battery.querySelector('svg').setAttribute('hidden', '')
      return
    }
    $('transport').textContent =
      { usb: 'USB', wireless: t('Wireless debugging') }[data.transport] ?? t('LAN')
    const info = data.overview
    if (!info) return
    lastOverview = performance.now()
    $('android').textContent = info.android ? 'Android ' + info.android : '—'
    $('device-size').textContent = info.width && info.height ? info.width + ' × ' + info.height : '—'
    battery.querySelector('span').textContent = info.battery == null ? '—' : info.battery + '%'
    battery.querySelector('svg').toggleAttribute('hidden', info.battery == null)
    battery
      .querySelector('use')
      .setAttribute('href', '#i-' + (info.charging ? 'charging' : info.battery < 20 ? 'low' : 'battery'))
    battery.title = info.charging ? t('Charging') : ''
  }
  async function statusWithDetails(manual = false) {
    const id = revision()
    const overview = manual || performance.now() - lastOverview >= 15000
    const query = manual ? 'overview=true' : 'resources=true' + (overview ? '&overview=true' : '')
    const data = await (await api('status?' + query)).json()
    if (id !== revision() || !visible() || !showStats()) return null
    if (overview || !data.online) {
      if (!data.overview) lastOverview = performance.now()
      updateDevice(data)
    }
    if (manual)
      notify(
        !data.online
          ? t('Phone disconnected')
          : data.overview
            ? t('Device info updated')
            : t("Can't read device info right now"),
      )
    return data.online ? data.resources : null
  }
  const monitor = watchResources(resourcePanel($('resources')), statusWithDetails)
  const refresh = $('refresh')
  refresh.onclick = async () => {
    const id = revision()
    refresh.disabled = true
    refresh.classList.add('busy')
    try {
      await statusWithDetails(true)
    } catch (e) {
      if (id === revision() && visible() && showStats()) notify(e.message)
    } finally {
      refresh.disabled = false
      refresh.classList.remove('busy')
    }
  }

  return { monitor, updateDevice }
}
