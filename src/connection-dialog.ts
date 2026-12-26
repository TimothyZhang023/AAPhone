import { transports } from './api'
import type { DeviceConnection } from './connection'
import type { Devices } from './device'
import { screenFields } from './screen'
import { settings } from './settings'
import { body, button, check, close, el, field, foot, icon, input, note, show, toast } from './ui'

export function connectionDialog(devices: Devices, connection: DeviceConnection, wireless = false) {
  const state = connection.state
  const active = show('连接设备')
  const tabs = el('div', 'tabs')
  const usb = button(
    '设备列表',
    () => devices.connectDialog(false),
    wireless ? 'tab' : 'tab active',
    'Cable',
  )
  const wifi = button(
    '无线调试',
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
      row.append(el('small', '', d.state === 'unauthorized' ? '等待授权' : d.state))
    else row.append(icon(d.serial === devices.current ? 'Check' : 'ChevronRight'))
    list.append(row)
  }
  if (!list.childElementCount)
    list.append(
      note(
        '未检测到设备。使用支持数据传输的 USB 线连接手机，打开开发者选项中的 USB 调试，然后在手机上允许连接。',
        'callout',
      ),
    )
  if (state?.selected) list.append(button('恢复自动选择', () => select(null), 'btn flat', 'RefreshCw'))
  body.append(
    list,
    note('自动选择只在一台设备在线时生效。手动选定后会等待该设备重连。'),
    ...screenFields(devices),
    ...(state?.supportsDrop
      ? [note('连接后可将文件拖入桌面窗口，普通文件保存到手机「下载」，APK 自动安装。')]
      : []),
  )
  const serial = devices.selected
  foot.append(
    button('连接设置', () => settings(devices, 'network'), 'btn flat', 'Settings2'),
    ...(serial
      ? [
          button(
            '重连当前手机',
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
      '刷新列表',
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
  const address = input('IP 地址和连接端口', state?.wireless ?? '')
  const remember = check('记住此连接地址，断线后自动重试', !!state?.wireless)
  const found = el('div', 'candidates')
  body.append(
    note('在手机的「开发者选项 → 无线调试」中查看地址。首次使用请先配对。'),
    field('连接地址', address),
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
  details.append(el('summary', '', '首次连接 · 使用配对码'))
  const pairAddress = input('IP 地址和配对端口')
  const code = input('六位配对码', '', 'password')
  code.maxLength = 6
  code.inputMode = 'numeric'
  details.append(
    note('点手机上的「使用配对码配对设备」。配对端口通常与连接端口不同。'),
    field('配对地址', pairAddress),
    field('配对码', code),
    button(
      '配对',
      async () => {
        const value = code.value
        code.value = ''
        await connection.pair(pairAddress.value, value)
        if (active()) {
          details.open = false
          address.focus()
        }
        toast('配对成功，请填写连接端口')
      },
      'btn',
      'Check',
    ),
  )
  body.append(details)
  if (state?.wireless)
    foot.append(
      button(
        '停止自动重连',
        async () => {
          await connection.forgetWireless()
          if (active()) devices.connectDialog(true)
        },
        'btn flat',
      ),
    )
  const connect = button(
    '连接',
    async () => {
      await connection.connectWireless(address.value, remember.control.checked)
      if (active()) close()
      toast('无线设备已连接')
    },
    'btn primary',
    'Wifi',
  )
  address.onkeydown = (e) => {
    if (e.key === 'Enter') connect.click()
  }
  foot.append(connect)
}
