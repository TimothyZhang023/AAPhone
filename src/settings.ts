import { call } from './api'
import type { Devices } from './device'
import type { Preferences } from './preferences'
import { screenMode } from '../remote/display.mjs'
import { screenMenu } from './screen'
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
  const active = show('连接 Dots 与 Codex', true)
  const info = await call<Diagnostics>('diagnostics')
  if (!active()) return
  const command = info.windows
    ? 'pwsh -File ./scripts/install-plugin.ps1'
    : 'node ./scripts/install-plugin.mjs'
  const install = el('details')
  install.open = !info.plugin_files
  install.append(
    el('summary', '', '安装或更新本地插件'),
    note('将便携包解压到任意可写目录，在包根目录运行以下命令。安装脚本会复制插件并注册本地市场。'),
    note(command, 'callout'),
    copyButton(command, '复制安装命令'),
  )
  body.append(
    line('本机插件文件', info.plugin_files ? '已找到' : '未找到'),
    line('本地市场安装目录', info.plugin_dir),
    note('Codex 通过 aaphone-local 市场加载 AAPhone。在插件页确认已启用，新建会话输入 $android-phone。'),
    install,
    note(
      '使用云端 Dot 时，请启用 AAPhone for Dots，在 Dot 个人资料的 Computers 中允许这台电脑，并保持 ChatGPT 桌面应用在线。',
    ),
  )
  const prompt = '用 AAPhone 在我连接的电脑上查看安卓手机的型号和电量，并检查通知同步状态。'
  body.append(note(prompt, 'callout'))
  foot.append(
    copyButton(info.plugin_dir, '复制目录'),
    copyButton(prompt, '复制测试指令'),
    button('完成', close, 'btn primary'),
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
  const active = show('应用设置', true)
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
  const general = panel('general', '通用', 'Settings')
  const network = panel('network', '连接与端口', 'Cable')
  const logs = panel('logs', '本地日志', 'SquareTerminal')
  const about = panel('about', '关于', 'AppWindow')

  const theme = staged($<HTMLSelectElement>('theme'))
  const screen = screenMenu(devices.preferences.screen)
  const hide = check('关闭窗口时隐藏到系统托盘')
  const start = check('启动时直接进入托盘')
  hide.control.disabled = start.control.disabled = !data.tray
  general.append(
    grid(field('应用外观', theme.menu), field('连接时手机屏幕', screen)),
    note(
      target
        ? '更改屏幕选项并保存后，当前手机会通过 ADB 重连一次。仅关闭实体屏时仍可投屏操作。'
        : '屏幕选项在下次连接手机时生效。仅关闭实体屏时仍可投屏操作。',
    ),
    el('h3', '', '系统托盘'),
    hide.holder,
    start.holder,
    note(
      data.tray
        ? '隐藏后暂停本地预览，继续接收通知并保留局域网分享。通过托盘菜单退出应用。'
        : '当前系统托盘不可用，窗口将正常显示和关闭。',
      'callout',
    ),
  )

  const lanPort = numeric('局域网 HTTPS 端口', 1024, 65535)
  const adbPort = numeric('本机 ADB 服务端口', 1024, 65535)
  adbPort.required = false
  adbPort.placeholder = '自动 · 跟随系统'
  const current = data.activeAdbPort
  const maintenance = el('div', 'settings-actions')
  const confirm = el('div', 'settings-confirm')
  confirm.hidden = true
  const serial = devices.selected
  const reconnect = button('重连当前手机', () => devices.reconnect(serial), 'btn', 'RefreshCw')
  reconnect.disabled = !serial
  maintenance.append(
    reconnect,
    button('重启 ADB 服务', () => {
      confirm.hidden = false
    }),
  )
  confirm.append(
    note('将中断所有共用本机 ADB 服务的设备连接，其他开发工具也会暂时断开。', 'callout warn'),
    button(
      '取消',
      () => {
        confirm.hidden = true
      },
      'btn flat',
    ),
    button(
      '确认重启服务',
      async () => {
        await devices.restartAdb()
        confirm.hidden = true
      },
      'btn',
    ),
  )
  network.append(
    grid(field('局域网 HTTPS 端口', lanPort), field('本机 ADB 服务端口', adbPort)),
    note('端口范围为 1024 至 65535。修改分享端口后，使用「局域网访问」中的新网址或二维码重新连接。'),
    line('当前 ADB 服务端口', current ? String(current) : '无法识别'),
    note('ADB 端口留空时跟随系统，默认 5037。修改后需退出并重新打开 AAPhone 和本地插件。'),
    maintenance,
    confirm,
  )

  const level = el('select', 'field')
  for (const [id, text] of Object.entries({
    off: '关闭',
    error: 'Error · 错误',
    warn: 'Warn · 警告',
    info: 'Info · 信息',
    debug: 'Debug · 调试',
    trace: 'Trace · 跟踪',
  })) {
    level.append(new Option(text, id))
  }
  const size = numeric('单份日志上限（MB）', 1, 50)
  logs.append(
    grid(field('日志级别', level), field('单份日志上限（MB）', size)),
    note(
      '保存后立即生效。最多保留 3 份日志，仅记录运行事件，不记录通知正文、画面、剪贴板、配对码或密码。',
    ),
    line('日志目录', data.logDir),
    button('打开日志目录', () => call('open_log_folder'), 'btn', 'ArrowUpRight'),
  )
  if (data.logProblem) logs.append(note('无法写入日志，请检查目录权限或磁盘空间。', 'callout warn'))

  const details = el('details')
  details.append(el('summary', '', 'scrcpy 开源许可'), el('pre', 'license', info.license))
  about.append(
    line('版本', devices.version),
    line('ADB', devices.adb),
    line('本地数据库', info.database),
    line('本地插件', info.plugin_dir),
    line('投屏', 'scrcpy 5.0.1 · WebCodecs'),
    note('手机上的测试通知权限仅用于发送测试消息。建议仅同步需要的应用。'),
    details,
  )

  function fill(prefs: Preferences) {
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
    '恢复默认',
    () => {
      fill(data.defaults)
      theme.menu.value = 'light'
      screen.value = screenMode(data.defaults.screenOnConnect)
      confirm.hidden = true
      toast('已填入默认值，保存后生效')
    },
    'btn flat',
  )
  defaults.classList.add('settings-reset')
  foot.append(
    defaults,
    button('取消', close),
    button(
      '保存设置',
      async () => {
        if (![lanPort, adbPort].every((node) => node.validity.valid)) {
          select('network')
          throw new Error('端口须为 1024 至 65535 之间的整数')
        }
        const adb = adbPort.value === '' ? null : adbPort.valueAsNumber
        if (lanPort.valueAsNumber === (adb ?? current)) {
          select('network')
          throw new Error('局域网端口与 ADB 服务端口不能相同')
        }
        if (!size.validity.valid) {
          select('logs')
          throw new Error('每份日志大小应为 1 至 50 MB 之间的整数')
        }
        const preferences: Preferences = {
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
        if (active()) {
          close()
          toast(
            adb === data.preferences.adbPort
              ? result.message
              : result.message + '。请重启应用和本地插件以使用新 ADB 端口',
            result.warning,
          )
        } else if (result.warning) toast(result.message, true)
      },
      'btn primary',
      'Check',
    ),
  )
}
