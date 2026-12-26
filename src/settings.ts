import { languageMenu, normalizeLanguage, t } from '../remote/i18n.mjs'
import { call } from './api'
import type { Devices } from './device'
import type { Preferences } from './preferences'
import { screenMode } from '../remote/display.mjs'
import { screenMenu, showSaveResult } from './screen'
import {
  $,
  body,
  button,
  check,
  close,
  copyButton,
  el,
  field,
  foot,
  input,
  line,
  note,
  show,
  toast,
} from './ui'

type Diagnostics = {
  windows: boolean
  database: string
  plugin_files: boolean
  plugin_dir: string
  license: string
}
type Tab = 'general' | 'network' | 'logs' | 'about'

export async function pluginSetup() {
  const active = show('AAPhone for ChatGPT Dots', true)
  const info = await call<Diagnostics>('diagnostics')
  if (!active()) return
  const command = info.windows
    ? 'pwsh -File ./scripts/install-plugin.ps1'
    : 'node ./scripts/install-plugin.mjs'
  const install = el('details')
  install.open = !info.plugin_files
  install.append(
    el('summary', '', t('Install or update the local plugin')),
    note(
      t(
        'Extract the portable package to a writable folder. Run this command there to copy the plugin and register the local marketplace.',
      ),
    ),
    note(command, 'callout'),
    copyButton(command, t('Copy install command')),
  )
  body.append(
    note(
      t(
        'Ask your Dot to check your battery, open an app or wait for a calendar reminder. AAPhone runs the task on the computer connected to your Android phone.',
      ),
    ),
    line(t('Local plugin files'), info.plugin_files ? t('Found') : t('Not found')),
    line(t('Marketplace folder'), info.plugin_dir),
    install,
    note(
      t(
        'Enable AAPhone for ChatGPT Dots in ChatGPT. In your Dot’s Computers settings, allow the Windows PC that has the local plugin. Keep the ChatGPT desktop app online on that PC.',
      ),
    ),
    note(
      t(
        'To use Codex directly, enable AAPhone from aaphone-local in Plugins. Start a new session and type $android-phone.',
      ),
    ),
  )
  const prompt = t(
    'Use AAPhone to check my Android phone’s model, battery level and notification sync status. Do not read the screen or notification content.',
  )
  body.append(note(prompt, 'callout'))
  foot.append(
    copyButton(info.plugin_dir, t('Copy folder')),
    copyButton(prompt, t('Copy test prompt')),
    button(t('Done'), close, 'btn primary'),
  )
}

function numeric(label: string, min: number, max: number) {
  const node = input(label, '', 'number')
  node.min = String(min)
  node.max = String(max)
  node.step = '1'
  node.required = true
  return node
}

function grid(...items: HTMLElement[]) {
  const row = el('div', 'settings-grid')
  row.append(...items)
  return row
}

// Keep the toolbar's theme unchanged until Save succeeds.
function staged(original: HTMLSelectElement) {
  const menu = original.cloneNode(true) as HTMLSelectElement
  menu.className = 'field'
  menu.removeAttribute('id')
  menu.removeAttribute('aria-label')
  menu.removeAttribute('data-theme-menu')
  menu.value = original.value
  return {
    menu,
    apply() {
      if (original.value !== menu.value) {
        original.value = menu.value
        original.dispatchEvent(new Event('change'))
      }
    },
  }
}

export async function settings(devices: Devices, initial: Tab = 'general') {
  const active = show(t('App settings'), true)
  const target = devices.current
  const [data, info] = await Promise.all([devices.preferences.read(), call<Diagnostics>('diagnostics')])
  if (!active()) return
  const tabs = el('div', 'tabs')
  const panes = el('div', 'settings-panes')
  body.append(tabs, panes)
  const panels = new Map<Tab, { pane: HTMLElement; tab: HTMLButtonElement }>()
  function select(name: Tab) {
    for (const [id, { pane, tab }] of panels) {
      pane.hidden = id !== name
      tab.classList.toggle('active', id === name)
      tab.setAttribute('aria-pressed', String(id === name))
    }
    body.scrollTop = 0
  }
  function panel(id: Tab, title: string, symbol: string) {
    const tab = button(title, () => select(id), 'tab', symbol)
    const pane = el('section', 'settings-pane')
    panels.set(id, { pane, tab })
    tabs.append(tab)
    panes.append(pane)
    return pane
  }
  const general = panel('general', t('General'), 'Settings')
  const network = panel('network', t('Connections'), 'Cable')
  const logs = panel('logs', t('Local logs'), 'SquareTerminal')
  const about = panel('about', t('About'), 'AppWindow')

  const theme = staged($<HTMLSelectElement>('theme'))
  const language = languageMenu(el('select', 'field'))
  language.id = 'app-language'
  const screen = screenMenu(devices.preferences.screen)
  const hide = check(t('Close to the system tray'))
  const start = check(t('Start in the tray'))
  hide.control.disabled = start.control.disabled = !data.tray
  general.append(
    grid(field(t('Language'), language), field(t('App theme'), theme.menu)),
    field(t('Phone screen on connect'), screen),
    note(
      target
        ? t(
            'Changing this screen setting reconnects the current phone over ADB once. With the display off, mirroring and controls stay available.',
          )
        : t('Applies next time you connect. Mirroring and controls still work with the display off.'),
    ),
    el('h3', '', t('System tray')),
    hide.holder,
    start.holder,
    note(
      data.tray
        ? t(
            'Hiding the window pauses the local preview. Notifications and LAN sharing stay active. Use the tray menu to quit.',
          )
        : t('The tray is unavailable. Closing the window quits the app.'),
      'callout',
    ),
  )

  const lanPort = numeric(t('LAN HTTPS port'), 1024, 65535)
  const adbPort = numeric(t('Local ADB server port'), 1024, 65535)
  adbPort.required = false
  adbPort.placeholder = t('Auto · system default')
  const current = data.activeAdbPort
  const maintenance = el('div', 'settings-actions')
  const confirm = el('div', 'settings-confirm')
  confirm.hidden = true
  const serial = devices.selected
  const reconnect = button(t('Reconnect phone'), () => devices.reconnect(serial), 'btn', 'RefreshCw')
  reconnect.disabled = !serial
  maintenance.append(
    reconnect,
    button(t('Restart ADB server'), () => {
      confirm.hidden = false
    }),
  )
  confirm.append(
    note(
      t('This briefly disconnects all devices and developer tools using this ADB server.'),
      'callout warn',
    ),
    button(
      t('Cancel'),
      () => {
        confirm.hidden = true
      },
      'btn flat',
    ),
    button(
      t('Restart server'),
      async () => {
        await devices.restartAdb()
        confirm.hidden = true
      },
      'btn',
    ),
  )
  network.append(
    grid(field(t('LAN HTTPS port'), lanPort), field(t('Local ADB server port'), adbPort)),
    note(
      t(
        'Use ports 1024–65535. After changing the sharing port, reconnect using the new URL or QR code under LAN access.',
      ),
    ),
    line(t('Active ADB port'), current ? String(current) : t('Unknown')),
    note(
      t(
        'Leave blank for the system default, usually 5037. Restart AAPhone and the local plugin after changing this port.',
      ),
    ),
    maintenance,
    confirm,
  )

  const level = el('select', 'field')
  for (const [id, text] of Object.entries({
    off: t('Off'),
    error: t('Error'),
    warn: t('Warning'),
    info: t('Info'),
    debug: t('Debug'),
    trace: t('Trace'),
  })) {
    level.append(new Option(text, id))
  }
  const size = numeric(t('Max size per log (MB)'), 1, 50)
  logs.append(
    grid(field(t('Log level'), level), field(t('Max size per log (MB)'), size)),
    note(
      t(
        'Changes take effect on save. Up to three logs record app events. Notification text, screen content, clipboard data, pairing codes and passwords are excluded.',
      ),
    ),
    line(t('Log folder'), data.logDir),
    button(t('Open log folder'), () => call('open_log_folder'), 'btn', 'ArrowUpRight'),
  )
  if (data.logProblem)
    logs.append(
      note(t("Can't write logs. Check folder permissions and available space."), 'callout warn'),
    )

  const details = el('details')
  details.append(el('summary', '', t('scrcpy license')), el('pre', 'license', info.license))
  about.append(
    line(t('Version'), devices.version),
    line('ADB', devices.adb),
    line(t('Local database'), info.database),
    line(t('Local plugin'), info.plugin_dir),
    line(t('Mirroring'), 'scrcpy 5.0.1 · WebCodecs'),
    note(
      t(
        'The Android app requests permission to post notifications only for testing. Sync only the apps you need.',
      ),
    ),
    details,
  )

  function fill(prefs: Preferences) {
    language.value = normalizeLanguage(prefs.language)
    lanPort.value = String(prefs.lanPort)
    adbPort.value = prefs.adbPort == null ? '' : String(prefs.adbPort)
    level.value = prefs.logLevel
    size.value = String(prefs.logSizeMb)
    hide.control.checked = data.tray && prefs.closeToTray
    start.control.checked = data.tray && prefs.startInTray
  }
  fill(data.preferences)
  select(initial)
  const defaults = button(
    t('Restore defaults'),
    () => {
      fill(data.defaults)
      theme.menu.value = 'light'
      screen.value = screenMode(data.defaults.screenOnConnect)
      confirm.hidden = true
      toast(t('Defaults filled in. Save to apply.'))
    },
    'btn flat',
  )
  defaults.classList.add('settings-reset')
  foot.append(
    defaults,
    button(t('Cancel'), close),
    button(
      t('Save settings'),
      async () => {
        if (![lanPort, adbPort].every((node) => node.validity.valid)) {
          select('network')
          throw new Error(t('Enter a whole number from 1024 to 65535'))
        }
        const adb = adbPort.value === '' ? null : adbPort.valueAsNumber
        if (lanPort.valueAsNumber === (adb ?? current)) {
          select('network')
          throw new Error(t('LAN and ADB ports must be different'))
        }
        if (!size.validity.valid) {
          select('logs')
          throw new Error(t('Enter a log size from 1 to 50 MB in whole numbers'))
        }
        const preferences: Preferences = {
          language: normalizeLanguage(language.value),
          lanPort: lanPort.valueAsNumber,
          adbPort: adb,
          logLevel: level.value,
          logSizeMb: size.valueAsNumber,
          closeToTray: hide.control.checked,
          startInTray: start.control.checked,
          screenOnConnect: screenMode(screen.value),
        }
        const result = await devices.preferences.save(preferences, target)
        theme.apply()
        if (active()) close()
        else if (result.status !== 'reconnect-failed') return
        showSaveResult(result, adb !== data.preferences.adbPort)
      },
      'btn primary',
      'Check',
    ),
  )
}
