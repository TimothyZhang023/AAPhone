import { t } from '../remote/i18n.mjs'
import { transports } from './api'
import type { DeviceConnection } from './connection'
import type { Devices } from './device'
import { screenFields } from './screen'
import { settings } from './settings'
import { body, button, check, close, el, field, foot, icon, input, note, show, toast } from './ui'

export function connectionDialog(devices: Devices, connection: DeviceConnection, wireless = false) {
  const state = connection.state
  const active = show(t('Connect device'))
  const tabs = el('div', 'tabs')
  const usb = button(
    t('Devices'),
    () => devices.connectDialog(false),
    wireless ? 'tab' : 'tab active',
    'Cable',
  )
  const wifi = button(
    t('Wireless debugging'),
    () => devices.connectDialog(true),
    wireless ? 'tab active' : 'tab',
    'Wifi',
  )
  tabs.append(usb, wifi)
  body.append(tabs)
  if (wireless) return wirelessForm(devices, connection, active)
  const select = async (serial: string | null) => {
    await connection.select(serial)
    if (active()) close()
  }
  const list = el('div', 'choice-list')
  for (const d of state?.devices ?? []) {
    const row = button('', () => select(d.serial), 'choice')
    row.disabled = d.state !== 'device'
    const text = el('div', 'device-copy')
    text.append(el('strong', '', d.model), el('small', '', d.serial + ' · ' + transports[d.transport]))
    row.append(icon(d.transport === 'wireless' ? 'Wifi' : 'Smartphone'), text)
    if (d.state !== 'device')
      row.append(el('small', '', d.state === 'unauthorized' ? t('Awaiting approval') : d.state))
    else row.append(icon(d.serial === devices.current ? 'Check' : 'ChevronRight'))
    list.append(row)
  }
  if (!list.childElementCount)
    list.append(
      note(
        t(
          'No devices found. Use a USB data cable, enable USB debugging in Developer options, then approve this computer on your phone.',
        ),
        'callout',
      ),
    )
  if (state?.selected)
    list.append(button(t('Select automatically'), () => select(null), 'btn flat', 'RefreshCw'))
  body.append(
    list,
    note(
      t(
        'Auto-select works with a single online device. A manual selection waits for that phone to reconnect.',
      ),
    ),
    ...screenFields(devices),
    ...(state?.supportsDrop
      ? [
          note(
            t(
              'Drop files onto the desktop window to send them to Downloads. APKs install automatically.',
            ),
          ),
        ]
      : []),
  )
  const serial = devices.selected
  foot.append(
    button(t('Connection settings'), () => settings(devices, 'network'), 'btn flat', 'Settings2'),
    ...(serial
      ? [
          button(
            t('Reconnect phone'),
            async () => {
              await devices.reconnect(serial)
              if (active()) close()
            },
            'btn',
            'Cable',
          ),
        ]
      : []),
    button(
      t('Refresh list'),
      async () => {
        await devices.refresh()
        if (active()) devices.connectDialog(false)
      },
      'btn',
      'RefreshCw',
    ),
  )
}

function wirelessForm(devices: Devices, connection: DeviceConnection, active: () => boolean) {
  const state = connection.state
  const address = input(t('IP address and connection port'), state?.wireless ?? '')
  const remember = check(t('Remember this address and reconnect automatically'), !!state?.wireless)
  const found = el('div', 'candidates')
  body.append(
    note(t('Find the address in Developer options → Wireless debugging. Pair first on a new computer.')),
    field(t('Connection address'), address),
    found,
    remember.holder,
    ...screenFields(devices),
  )
  void connection
    .discoverWireless()
    .then((addresses) => {
      if (!active()) return
      for (const d of addresses)
        found.append(
          button(
            d,
            () => {
              address.value = d
            },
            'tag',
            'Wifi',
          ),
        )
    })
    .catch(() => {})
  const details = el('details')
  details.append(el('summary', '', t('First connection · Pair with a code')))
  const pairAddress = input(t('IP address and pairing port'))
  const code = input(t('Six-digit pairing code'), '', 'password')
  code.maxLength = 6
  code.inputMode = 'numeric'
  details.append(
    note(
      t(
        'Tap “Pair device with pairing code” on your phone. The pairing and connection ports usually differ.',
      ),
    ),
    field(t('Pairing address'), pairAddress),
    field(t('Pairing code'), code),
    button(
      t('Pair'),
      async () => {
        const value = code.value
        code.value = ''
        await connection.pair(pairAddress.value, value)
        if (active()) {
          details.open = false
          address.focus()
        }
        toast(t('Paired. Enter the connection port.'))
      },
      'btn',
      'Check',
    ),
  )
  body.append(details)
  if (state?.wireless)
    foot.append(
      button(
        t('Stop auto-reconnect'),
        async () => {
          await connection.forgetWireless()
          if (active()) devices.connectDialog(true)
        },
        'btn flat',
      ),
    )
  const connect = button(
    t('Connect'),
    async () => {
      await connection.connectWireless(address.value, remember.control.checked)
      if (active()) close()
      toast(t('Wireless device connected'))
    },
    'btn primary',
    'Wifi',
  )
  address.onkeydown = (e) => {
    if (e.key === 'Enter') connect.click()
  }
  foot.append(connect)
}
