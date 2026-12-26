import {
  $,
  bind,
  body,
  button,
  check,
  close,
  el,
  error,
  field,
  foot,
  icon,
  input,
  line,
  note,
  run,
  show,
  toast,
} from './ui'
import {
  action,
  call,
  desktop,
  receiverLabels,
  transports,
  type Action,
  type Info,
  type Status,
  type UiNode,
} from './api'
import { resourcePanel } from '../remote/resources.mjs'
import { Preview } from './preview'
import { AppPreferences } from './preferences'
import { connectScreen, screenFields } from './screen'
import { pluginSetup, settings } from './settings'

export class Devices {
  private resources = resourcePanel($('resources'))
  private state?: Status
  private info?: Info
  readonly preferences = new AppPreferences(this)
  private preview = new Preview(
    (value) => this.inputDialog(value),
    () => screenFields(this),
  )
  private reading?: Promise<void>
  private infoId = 0
  private detailsAt = 0
  private rendered = ''
  private maintaining = false
  private reapplyScreen = false
  onRefresh?: (revision?: Status['inboxRevision']) => Promise<void>
  get version() {
    return this.state?.version ?? '—'
  }
  get adb() {
    return this.state?.adb ?? '未找到'
  }
  get current() {
    return this.state?.active ?? null
  }
  get selected() {
    return this.state?.selected ?? this.current
  }
  get receiver() {
    return this.state?.receiver
  }
  get live() {
    return this.receiver?.state === 'live' && this.current === this.receiver.serial
  }

  constructor() {
    bind('devices', () => this.connectDialog())
    bind('switch-device', () => this.connectDialog())
    bind('offline-connect', () => this.connectDialog(!this.state?.devices.length))
    bind('refresh', () => this.refresh(true))
    bind('dots', pluginSetup)
    bind('about', () => settings(this))
    bind('apps', () => this.apps())
    bind('inspect', () => this.nodes())
    bind('capture', () => this.capture())
    bind('type-text', () => this.inputDialog())
    bind('companion', () => this.companion())
    bind('sync', () => this.companion())
    for (const b of document.querySelectorAll<HTMLButtonElement>('[data-key],[data-op]')) {
      b.onclick = () =>
        void run(
          () => this.operate(b.dataset.key ? { op: 'key', key: b.dataset.key } : { op: b.dataset.op! }),
          b,
        )
    }
    this.enable(false)
  }

  private target() {
    if (!this.current) throw new Error('请先连接并选择一台手机')
    return this.current
  }

  async operate(op: Action, expected?: string) {
    const device = this.target()
    if (expected && device !== expected) throw new Error('目标手机已切换，请重新打开此对话框')
    await action(device, op)
    this.detailsAt = 0
  }

  private enable(connected: boolean) {
    for (const b of document.querySelectorAll<HTMLButtonElement>('[data-phone]')) b.disabled = !connected
  }

  async refresh(manual = false) {
    // A selection made during a poll must be followed by a fresh read.
    if (this.reading) await this.reading
    if (this.maintaining) return
    if (!this.reading)
      this.reading = this.readStatus(manual).finally(() => {
        this.reading = undefined
      })
    return this.reading
  }

  private async readStatus(manual: boolean) {
    if (manual) $('refresh').classList.add('busy')
    try {
      if (!desktop) {
        $('connection-label').textContent = '网页预览'
        $('empty-title').textContent = '请打开 AAPhone 桌面端'
        $('empty-message').textContent = '设备连接和通知记录由本机 Rust 服务提供。'
        $('offline-connect').hidden = true
        return
      }
      const visible = !document.hidden && !document.body.classList.contains('focus')
      const showDevice = visible && document.body.classList.contains('with-panel')
      if (!this.state) await this.preferences.ready
      const next = await call<Status>('status', { resources: showDevice })
      if (this.maintaining) return
      this.resources(next.active && !next.minimized ? next.resources : null)
      // A fast USB reconnect can replace the transport without an offline poll.
      const connected =
        next.active &&
        (this.reapplyScreen ||
          next.active !== this.current ||
          next.activeTransportId !== this.state?.activeTransportId)
          ? next.active
          : null
      this.reapplyScreen = false
      const changed =
        next.active !== this.current || next.selected !== this.state?.selected || !this.state
      this.state = next
      if (connected) {
        void connectScreen(connected, this.preferences.screen).catch((e) => {
          if (this.current === connected) error('未能设置手机屏幕 · ' + String(e))
        })
      }
      this.preview.setDevice(
        next.active,
        !!next.minimized,
        next.devices.find((d) => d.serial === next.active)?.transport,
      )
      if (changed) {
        this.info = undefined
        this.detailsAt = 0
        this.enable(!!next.active)
      } else if (next.reconfigurePreview != null) {
        this.preview.restartWhenIdle(next.reconfigurePreview)
      }
      this.render(next)
      if (
        next.active &&
        (manual || (showDevice && !next.minimized && Date.now() - this.detailsAt > 15000))
      ) {
        this.detailsAt = Date.now()
        const serial = next.active
        const id = ++this.infoId
        void call<Info>('device_info', { serial })
          .then((info) => {
            if (serial !== this.current || id !== this.infoId) return
            this.info = info
            this.render(this.state!)
          })
          .catch((e) => {
            if (manual) error(e)
          })
      }
      if (visible && !next.minimized) await this.onRefresh?.(manual ? undefined : next.inboxRevision)
      if (manual) toast(next.error ?? '已刷新 · ' + next.devices.length + ' 台设备', !!next.error)
    } catch (e) {
      this.resources(null)
      if (manual || !this.state) error(e)
    } finally {
      $('refresh').classList.remove('busy')
    }
  }

  private render(state: Status) {
    const key = JSON.stringify([
      state.active,
      state.selected,
      state.devices,
      state.error,
      this.info,
      state.receiver.serial,
      state.receiver.state,
      state.receiver.detail,
    ])
    if (key === this.rendered) return
    this.rendered = key
    const device = state.devices.find((d) => d.serial === state.active)
    const pending = state.devices.some((d) => d.state === 'unauthorized')
    const many = state.devices.filter((d) => d.state === 'device').length > 1
    $('connection').classList.toggle('online', !!device)
    $('connection-label').textContent = device
      ? '已连接'
      : state.error
        ? 'ADB 不可用'
        : state.selected
          ? '等待重连'
          : many
            ? '选择设备'
            : pending
              ? '等待授权'
              : '未连接'
    $('model').textContent = device ? device.model : state.selected ? '设备已断开' : '未选择设备'
    $('model').title = device?.model ?? ''
    $('serial').textContent = device?.serial ?? state.selected ?? '选择或连接一台手机'
    $('serial').title = $('serial').textContent ?? ''
    $('switch-device').classList.toggle('online', !!device)
    $('transport').textContent = device ? transports[device.transport] : '—'
    $('android').textContent = this.info ? 'Android ' + this.info.android : '—'
    $('resolution').textContent = this.info ? this.info.width + ' × ' + this.info.height : '—'
    const battery = $('battery')
    if (this.info?.battery != null) {
      battery.replaceChildren(
        icon(
          this.info.charging ? 'BatteryCharging' : this.info.battery < 20 ? 'BatteryLow' : 'BatteryFull',
        ),
        document.createTextNode(this.info.battery + '%'),
      )
    } else battery.textContent = '—'
    const link = state.receiver
    const sync = this.current && link.serial === this.current ? link.state : 'offline'
    $('sync-state').textContent = receiverLabels[sync] ?? '正在检查手机端'
    $('sync').classList.toggle('online', this.live)
    $('sync').title = link.detail ?? '查看手机端设置'
    $('companion-status').textContent = this.live
      ? '通知已连接'
      : sync === 'missing'
        ? '点击安装 APK'
        : '安装与权限管理'
    if (!device) {
      $('empty-title').textContent = state.error
        ? '无法启动 ADB'
        : state.selected
          ? '等待所选设备'
          : many
            ? '选择要控制的手机'
            : pending
              ? '请在手机上确认调试'
              : '等待手机连接'
      $('empty-message').textContent =
        state.error ??
        (state.selected
          ? '正在等待 ' + state.selected + ' 重连，也可以手动选择其他设备。'
          : many
            ? '多台设备同时在线，请先选择目标。'
            : pending
              ? '解锁手机并允许此电脑进行 USB 调试，连接将自动继续。'
              : '用数据线连接手机并开启 USB 调试。已授权的手机会自动连接。')
      const choose = !!state.devices.length || !!state.selected
      $('offline-connect').replaceChildren(
        icon(choose ? 'Smartphone' : 'Wifi'),
        document.createTextNode(choose ? '选择设备' : '无线连接'),
      )
    }
  }

  async reconnect(serial = this.selected, announce = true) {
    if (!serial) throw new Error('请先选择一台手机')
    if (serial !== this.selected) throw new Error('目标手机已切换，请重新选择')
    await this.maintenance({ kind: 'reconnect', serial }, announce)
  }

  async restartAdb() {
    await this.maintenance({ kind: 'restart_server' })
  }

  private async maintenance(
    action: { kind: 'reconnect'; serial: string } | { kind: 'restart_server' },
    announce = true,
  ) {
    if (this.maintaining) throw new Error('正在重连，请稍候')
    this.maintaining = true
    try {
      await this.reading
      await call('adb_maintenance', { action })
      // A restarted server can reuse IDs. Older ADB versions may not supply IDs.
      this.reapplyScreen = action.kind === 'restart_server' || this.state?.activeTransportId == null
      if (announce) toast(action.kind === 'reconnect' ? '已请求重新连接当前手机' : '本机 ADB 服务已重启')
    } finally {
      this.maintaining = false
      this.detailsAt = 0
      await this.refresh()
    }
  }

  connectDialog(wireless = false) {
    const active = show('连接设备')
    const tabs = el('div', 'tabs')
    const usb = button(
      '设备列表',
      () => this.connectDialog(false),
      wireless ? 'tab' : 'tab active',
      'Cable',
    )
    const wifi = button(
      '无线调试',
      () => this.connectDialog(true),
      wireless ? 'tab active' : 'tab',
      'Wifi',
    )
    tabs.append(usb, wifi)
    body.append(tabs)
    if (!wireless) {
      const list = el('div', 'choice-list')
      for (const d of this.state?.devices ?? []) {
        const row = button(
          '',
          async () => {
            await call('select_device', { serial: d.serial })
            await this.refresh()
            if (active()) close()
          },
          'choice',
        )
        row.disabled = d.state !== 'device'
        const text = el('div', 'device-copy')
        text.append(
          el('strong', '', d.model),
          el('small', '', d.serial + ' · ' + transports[d.transport]),
        )
        row.append(icon(d.transport === 'wireless' ? 'Wifi' : 'Smartphone'), text)
        if (d.state !== 'device')
          row.append(el('small', '', d.state === 'unauthorized' ? '等待授权' : d.state))
        else row.append(icon(d.serial === this.current ? 'Check' : 'ChevronRight'))
        list.append(row)
      }
      if (!list.childElementCount)
        list.append(
          note(
            '未检测到设备。使用支持数据传输的 USB 线连接手机，打开开发者选项中的 USB 调试，然后在手机上允许连接。',
            'callout',
          ),
        )
      if (this.state?.selected)
        list.append(
          button(
            '恢复自动选择',
            async () => {
              await call('select_device', { serial: null })
              await this.refresh()
              if (active()) close()
            },
            'btn flat',
            'RefreshCw',
          ),
        )
      body.append(
        list,
        note('自动选择只在一台设备在线时生效。手动选定后会等待该设备重连。'),
        ...screenFields(this),
        ...(this.state?.supportsDrop
          ? [note('连接后可将文件拖入桌面窗口，普通文件保存到手机「下载」，APK 自动安装。')]
          : []),
      )
      const serial = this.selected
      foot.append(
        button('连接设置', () => settings(this, 'network'), 'btn flat', 'Settings2'),
        ...(serial
          ? [
              button(
                '重连当前手机',
                async () => {
                  await this.reconnect(serial)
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
            await this.refresh()
            if (active()) this.connectDialog(false)
          },
          'btn',
          'RefreshCw',
        ),
      )
      return
    }
    const address = input('IP 地址和连接端口', this.state?.wireless ?? '')
    const remember = check('记住此连接地址，断线后自动重试', !!this.state?.wireless)
    const found = el('div', 'candidates')
    body.append(
      note('在手机的「开发者选项 → 无线调试」中查看地址。首次使用请先配对。'),
      field('连接地址', address),
      found,
      remember.holder,
      ...screenFields(this),
    )
    void call<string[]>('wireless_devices')
      .then((devices) => {
        if (!active() || !devices.length) return
        for (const d of devices)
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
          await call('pair', { address: pairAddress.value, code: value })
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
    if (this.state?.wireless)
      foot.append(
        button(
          '停止自动重连',
          async () => {
            await call('forget_wireless')
            await this.refresh()
            if (active()) this.connectDialog(true)
          },
          'btn flat',
        ),
      )
    const connect = button(
      '连接',
      async () => {
        await call('connect', { address: address.value, remember: remember.control.checked })
        await this.refresh()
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

  async capture() {
    const file = await call<string>('save_screen', { serial: this.target() })
    toast('截图已保存至 ' + file)
  }

  private inputDialog(initial = '') {
    const serial = this.target()
    const active = show('输入文字')
    const text = el('textarea', 'field')
    text.rows = 4
    text.value = initial
    text.maxLength = 2048
    text.placeholder = '输入要写入手机的文字'
    text.setAttribute('aria-label', '输入文字')
    const paste = check('使用手机剪贴板粘贴')
    const warning = note('请先点选手机上的输入框。此操作只输入文字，不会按下发送键。')
    function sync() {
      const needs = /[^ -~]|%s/.test(text.value) || text.value.length > 1024
      if (needs) paste.control.checked = true
      paste.control.disabled = needs
      warning.textContent = paste.control.checked
        ? '粘贴会覆盖手机剪贴板，适用于中文和多行文字。请先选中手机输入框。'
        : '请先选中手机输入框。仅输入文字，不会自动提交。'
    }
    sync()
    text.oninput = sync
    paste.control.onchange = sync
    body.append(text, paste.holder, warning)
    const submit = button(
      '写入手机',
      async () => {
        if (!text.value) throw new Error('请填写文字')
        if (text.value.length > text.maxLength) throw new Error('请缩短到 2048 个字符以内')
        await this.operate({ op: 'text', text: text.value, paste: paste.control.checked }, serial)
        if (active()) close()
        toast('输入请求已发送，请核对手机画面')
      },
      'btn primary',
      'Keyboard',
    )
    text.onkeydown = (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) {
        e.preventDefault()
        submit.click()
      }
    }
    foot.append(button('取消', close), submit)
    text.focus()
  }

  async apps() {
    const serial = this.target()
    const active = show('启动应用')
    const box = input('搜索包名', '', 'search')
    const system = check('包含系统应用')
    const list = el('div', 'choice-list')
    body.append(box, system.holder, list)
    let apps: string[] = []
    const draw = () => {
      list.replaceChildren()
      const matches = apps.filter((name) => name.toLowerCase().includes(box.value.toLowerCase()))
      for (const name of matches) {
        const row = button(
          '',
          async () => {
            await this.operate({ op: 'launch', package: name }, serial)
            if (active()) close()
          },
          'choice',
        )
        row.append(icon('AppWindow'), el('span', 'flex-text', name), icon('ArrowUpRight'))
        list.append(row)
      }
      if (!matches.length) list.append(note('未找到匹配的应用包名。'))
    }
    const load = async () => {
      system.control.disabled = true
      list.replaceChildren(note('正在读取应用列表…'))
      try {
        apps = await call<string[]>('apps', { serial, system: system.control.checked })
        draw()
      } finally {
        system.control.disabled = false
      }
    }
    box.oninput = draw
    system.control.onchange = () => void run(load)
    box.focus()
    await load()
  }

  async nodes() {
    const serial = this.target()
    const active = show('界面元素', true)
    const list = el('div', 'choice-list')
    list.append(note('正在读取当前界面…'))
    body.append(note('选择元素会点击该条目在手机上的中心坐标。界面变化后请先刷新。'), list)
    foot.append(button('刷新', () => this.nodes(), 'btn', 'RefreshCw'))
    const nodes = await call<UiNode[]>('nodes', { serial })
    if (!active()) return
    list.replaceChildren()
    for (const item of nodes) {
      const [x, y] = item.center
      const row = button(
        '',
        async () => {
          await this.operate({ op: 'tap', x, y }, serial)
          if (active()) close()
        },
        'choice',
      )
      row.disabled = !item.enabled || item.sensitive
      const text = el('div', 'device-copy')
      text.append(
        el('strong', '', item.text || item.description || item.class),
        el('small', '', item.resource || item.class),
      )
      row.append(
        icon(item.clickable ? 'MousePointerClick' : 'ScanSearch'),
        text,
        el('small', 'coord', x + ', ' + y),
      )
      list.append(row)
    }
    if (!nodes.length) list.append(note('当前界面没有可用的元素。'))
  }

  companion() {
    const active = show('手机端应用', true)
    const serial = this.current
    const link = this.receiver
    const state = link?.serial === serial ? link?.state : 'offline'
    body.append(line('通知通道', receiverLabels[state ?? 'offline'] ?? '连接中'))
    const background = this.live ? link?.background : undefined
    if (background) {
      body.append(
        line('手机常驻服务', background.running ? '运行中' : '未开启'),
        line(
          '系统电池优化',
          background.restricted ? '后台受限' : background.battery_exempt ? '已解除' : '仍在优化',
        ),
      )
    }
    if (serial && link?.detail && link.serial === serial) body.append(note(link.detail, 'callout'))
    body.append(
      note(
        '在手机端开启通知访问。若切回桌面后连接中断，请打开「后台运行设置」，开启常驻服务，将 AAPhone 的省电策略设为无限制并检查自启动。',
      ),
      note(
        '通知经授权的 ADB 连接传到电脑。手机端没有联网权限。电脑上的本地插件可读取已同步的记录，查询结果可进入你使用的模型会话。',
      ),
    )
    if (!serial) {
      foot.append(button('连接手机', () => this.connectDialog(), 'btn primary', 'Cable'))
      return
    }
    const install = button(
      state === 'missing' ? '安装手机端' : '安装或更新',
      async () => {
        if (serial !== this.current) throw new Error('目标手机已切换，请重新打开此对话框')
        install.textContent = '请在手机上确认安装…'
        try {
          await call('install_companion', { serial })
          if (active()) close()
          toast('已安装，请在手机端管理通知访问')
          await this.refresh()
        } finally {
          install.textContent = '安装或更新'
        }
      },
      state === 'missing' ? 'btn primary' : 'btn',
      'Download',
    )
    foot.append(install)
    if (state !== 'missing')
      foot.append(
        button(
          '后台运行设置',
          async () => {
            await this.operate({ op: 'background_settings' }, serial)
            if (active()) close()
          },
          'btn',
        ),
        button(
          '打开手机端',
          async () => {
            await this.operate({ op: 'companion' }, serial)
            if (active()) close()
          },
          'btn primary',
          'Smartphone',
        ),
      )
  }
}
