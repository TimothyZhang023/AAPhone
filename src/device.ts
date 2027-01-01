import { onLanguageChange, t } from '../remote/i18n.mjs'
import { diagnostic } from './diagnostics'
import {
  $,
  bind,
  body,
  button,
  check,
  close,
  el,
  error,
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
import { screenFields } from './screen'
import { connectScreen, DeviceConnection } from './connection'
import { connectionDialog } from './connection-dialog'
import { pluginSetup, settings } from './settings'

export class Devices {
  private resources = resourcePanel($('resources'))
  private readonly connection = new DeviceConnection(() => {
    this.detailsAt = 0
    return this.refresh()
  })
  private get state() {
    return this.connection.state
  }
  private info?: Info
  readonly preferences = new AppPreferences(this.connection, error)
  private preview = new Preview(
    (value) => this.inputDialog(value),
    () => screenFields(this),
  )
  private reading?: Promise<void>
  private infoId = 0
  private detailsAt = 0
  private rendered = ''
  onRefresh?: (revision?: Status['inboxRevision']) => Promise<void>
  get version() {
    return this.state?.version ?? '—'
  }
  get adb() {
    return this.state?.adb ?? t('Not found')
  }
  get current() {
    return this.connection.current
  }
  get selected() {
    return this.connection.selected
  }
  get receiver() {
    return this.state?.receiver
  }
  get live() {
    return this.receiver?.state === 'live' && this.current === this.receiver.serial
  }

  constructor() {
    onLanguageChange(() => {
      this.rendered = ''
      if (this.state) this.render(this.state)
    })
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
    if (!this.current) throw new Error(t('Connect and select a phone first'))
    return this.current
  }

  async operate(op: Action, expected?: string) {
    const device = this.target()
    if (expected && device !== expected)
      throw new Error(t('The selected phone changed. Reopen this dialog.'))
    await action(device, op)
    this.detailsAt = 0
  }

  private enable(connected: boolean) {
    for (const b of document.querySelectorAll<HTMLButtonElement>('[data-phone]')) b.disabled = !connected
  }

  async refresh(manual = false) {
    // A selection made during a poll must be followed by a fresh read.
    if (this.reading) await this.reading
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
        $('connection-label').textContent = t('Web preview')
        $('empty-title').textContent = t('Open AAPhone on your computer')
        $('empty-message').textContent = t(
          'Use the desktop app to connect a phone and view synced notifications.',
        )
        $('offline-connect').hidden = true
        return
      }
      const visible = !document.hidden && !document.body.classList.contains('focus')
      const showDevice = visible && document.body.classList.contains('with-panel')
      if (!this.state) await this.preferences.ready
      const update = await this.connection.poll(showDevice)
      if (!update) return
      const { next, changed, connected } = update
      this.resources(next.active && !next.minimized ? next.resources : null)
      if (connected) {
        void connectScreen(connected, this.preferences.screen).catch((e) => {
          if (this.current === connected) error(t("Couldn't set the phone display · {0}", String(e)))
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
      if (manual)
        toast(
          next.error ? diagnostic(next.error) : t('Devices found · {0}', next.devices.length),
          !!next.error,
        )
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
      ? t('Connected')
      : state.error
        ? t('ADB unavailable')
        : state.selected
          ? t('Reconnecting')
          : many
            ? t('Select device')
            : pending
              ? t('Awaiting approval')
              : t('Disconnected')
    $('model').textContent = device
      ? device.model
      : state.selected
        ? t('Device offline')
        : t('No device selected')
    $('model').title = device?.model ?? ''
    $('serial').textContent = device?.serial ?? state.selected ?? t('Connect or select a phone')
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
    $('sync-state').textContent = receiverLabels[sync] ?? t('Checking Android app')
    $('sync').classList.toggle('online', this.live)
    $('sync').title = link.detail ? diagnostic(link.detail) : t('View Android app settings')
    $('companion-status').textContent = this.live
      ? t('Sync active')
      : sync === 'missing'
        ? t('Install APK')
        : t('Setup & access')
    if (!device) {
      $('empty-title').textContent = state.error
        ? t("Can't start ADB")
        : state.selected
          ? t('Waiting for your device')
          : many
            ? t('Choose a phone to control')
            : pending
              ? t('Allow debugging on your phone')
              : t('Waiting for a phone')
      $('empty-message').textContent = state.error
        ? diagnostic(state.error)
        : state.selected
          ? t('Waiting for {0} to reconnect. You can also select another phone.', state.selected)
          : many
            ? t('Multiple devices are online. Choose one to continue.')
            : pending
              ? t(
                  'Unlock your phone and allow USB debugging for this computer. AAPhone will continue automatically.',
                )
              : t(
                  'Connect a USB data cable and enable USB debugging. An authorized phone connects automatically.',
                )
      const choose = !!state.devices.length || !!state.selected
      $('offline-connect').replaceChildren(
        icon(choose ? 'Smartphone' : 'Wifi'),
        document.createTextNode(choose ? t('Select device') : t('Connect wirelessly')),
      )
    }
  }

  async reconnect(serial = this.selected) {
    await this.connection.reconnect(serial)
    toast(t('Reconnecting to your phone…'))
  }

  async restartAdb() {
    await this.connection.restartAdb()
    toast(t('Local ADB service restarted'))
  }

  connectDialog(wireless = false) {
    connectionDialog(this, this.connection, wireless)
  }

  async capture() {
    const file = await call<string>('save_screen', { serial: this.target() })
    toast(t('Screenshot saved to {0}', file))
  }

  private inputDialog(initial = '') {
    const serial = this.target()
    const active = show(t('Type text'))
    const text = el('textarea', 'field')
    text.rows = 4
    text.value = initial
    text.maxLength = 2048
    text.placeholder = t('Text to type on your phone')
    text.setAttribute('aria-label', t('Type text'))
    const paste = check(t('Paste using the phone clipboard'))
    let pasteRequested = false
    const warning = note(
      t('Select an input field on your phone first. This types your text without sending it.'),
    )
    function sync() {
      const needs = /[^ -~]|%s/.test(text.value) || text.value.length > 1024
      // A temporary IME composition may require the clipboard. When the
      // user edits it back to plain text, keep only their explicit choice.
      paste.control.checked = needs || pasteRequested
      paste.control.disabled = needs
      warning.textContent = paste.control.checked
        ? t(
            'Select a text field on your phone first. Pasting replaces the phone clipboard and supports multiple lines and other languages.',
          )
        : t('Select an input field first. You can review the text before sending it.')
    }
    sync()
    text.oninput = sync
    paste.control.onchange = () => {
      pasteRequested = paste.control.checked
      sync()
    }
    const shortcuts = el('details')
    shortcuts.append(
      el('summary', '', t('Keyboard shortcuts in the preview')),
      note(t('Use Alt + ↑ / ↓ to scroll or Alt + Page Up / Down for larger steps.')),
      note(
        t(
          'Press F3 to edit new text here if the phone keyboard takes over a shortcut. Press Ctrl / ⌘ + Enter to type.',
        ),
      ),
      note(
        t(
          'If letters stay in the phone’s candidate bar, press F2 in the preview. It sends Shift to switch languages on supported phone keyboards.',
        ),
      ),
      note(
        t(
          'If spaces or punctuation appear out of order, you can paste the whole draft using the phone clipboard. This replaces its contents.',
        ),
      ),
      note(
        t(
          'Click the preview first. Shift + arrows selects text. Ctrl + Left or Right moves by word. Home and End move within a line. Alt + Home opens the phone home screen.',
        ),
      ),
      note(
        t('Ctrl + A selects all. Ctrl + Z undoes and Ctrl + Y redoes. On Mac, use ⌘ in place of Ctrl.'),
      ),
      note(
        t(
          'In the preview, Ctrl + C and Ctrl + X use the phone clipboard. Ctrl + V pastes from this computer. Ctrl + Shift + V pastes from the phone.',
        ),
      ),
    )
    body.append(text, paste.holder, warning, shortcuts)
    const submit = button(
      t('Type on phone'),
      async () => {
        if (!text.value) throw new Error(t('Enter some text'))
        if (text.value.length > text.maxLength) throw new Error(t('Use 2,048 characters or fewer'))
        if (this.target() !== serial)
          throw new Error(t('The selected phone changed. Reopen this dialog.'))
        await this.preview.writeText(serial, text.value, paste.control.checked)
        if (active()) close()
        toast(t('Check the text on your phone before sending.'))
      },
      'btn primary',
      'Keyboard',
    )
    text.onkeydown = (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault()
        if (!e.repeat) submit.click()
      }
    }
    foot.append(button(t('Cancel'), close), submit)
    text.focus()
  }

  async apps() {
    const serial = this.target()
    const active = show(t('Open app'))
    const box = input(t('Search package names'), '', 'search')
    const system = check(t('Include system apps'))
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
      if (!matches.length) list.append(note(t('No matching package names.')))
    }
    const load = async () => {
      system.control.disabled = true
      list.replaceChildren(note(t('Loading apps…')))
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
    const active = show(t('UI elements'), true)
    const list = el('div', 'choice-list')
    list.append(note(t('Reading the current screen…')))
    body.append(
      note(t('Select an element to tap its center on the phone. Refresh if the screen changes.')),
      list,
    )
    foot.append(button(t('Refresh'), () => this.nodes(), 'btn', 'RefreshCw'))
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
        el(
          'strong',
          '',
          item.sensitive ? diagnostic('[Hidden]') : item.text || item.description || item.class,
        ),
        el('small', '', item.resource || item.class),
      )
      row.append(
        icon(item.clickable ? 'MousePointerClick' : 'ScanSearch'),
        text,
        el('small', 'coord', x + ', ' + y),
      )
      list.append(row)
    }
    if (!nodes.length) list.append(note(t('No accessible elements on this screen.')))
  }

  companion() {
    const active = show(t('Android app'), true)
    const serial = this.current
    const link = this.receiver
    const state = link?.serial === serial ? link?.state : 'offline'
    body.append(line(t('Notification channel'), receiverLabels[state ?? 'offline'] ?? t('Connecting')))
    const background = this.live ? link?.background : undefined
    if (background) {
      body.append(
        line(t('Background service'), background.running ? t('Running') : t('Off')),
        line(
          t('Battery optimization'),
          background.restricted
            ? t('Background restricted')
            : background.battery_exempt
              ? t('Unrestricted')
              : t('Optimized'),
        ),
      )
    }
    if (serial && link?.detail && link.serial === serial)
      body.append(note(diagnostic(link.detail), 'callout'))
    body.append(
      note(
        t(
          'Grant notification access on your phone. If sync stops in the background, open Background settings, enable the service, allow unrestricted battery use and check auto-start.',
        ),
      ),
      note(
        t(
          'Notifications reach this computer over authorized ADB. The Android app has no internet permission. Local plugins can read synced notifications and include query results in model conversations.',
        ),
      ),
    )
    if (!serial) {
      foot.append(button(t('Connect to your phone'), () => this.connectDialog(), 'btn primary', 'Cable'))
      return
    }
    const install = button(
      state === 'missing' ? t('Install Android app') : t('Install or update'),
      async () => {
        if (serial !== this.current)
          throw new Error(t('The selected phone changed. Reopen this dialog.'))
        install.textContent = t('Confirm installation on your phone…')
        try {
          await call('install_companion', { serial })
          if (active()) close()
          toast(t('Installed. Manage notification access on your phone.'))
          await this.refresh()
        } finally {
          install.textContent = t('Install or update')
        }
      },
      state === 'missing' ? 'btn primary' : 'btn',
      'Download',
    )
    foot.append(install)
    if (state !== 'missing')
      foot.append(
        button(
          t('Background settings'),
          async () => {
            await this.operate({ op: 'background_settings' }, serial)
            if (active()) close()
          },
          'btn',
        ),
        button(
          t('Open Android app'),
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
