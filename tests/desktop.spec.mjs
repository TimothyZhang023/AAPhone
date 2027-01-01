import { test, expect } from '@playwright/test'
import { avcFixture } from './avc-fixture.mjs'

// Only Tauri's IPC boundary is replaced. The actual UI, display settings and event handlers run.
async function open(page, serials = ['A'], language = 'zh-CN') {
  await page.addInitScript(
    ({ names, language }) => {
      window.isTauri = true
      const device = (serial) => ({
        serial,
        model: 'Phone ' + serial,
        transport: serial.includes(':') ? 'wireless' : 'usb',
        state: 'device',
      })
      const state = (window.deviceTest = {
        names,
        selected: null,
        actions: [],
        inputs: [],
        panels: [],
        transfers: [],
        maintenance: [],
        transportId: 1,
        // Mimic the native preferences row across reloads of this test tab.
        preferences: JSON.parse(sessionStorage.getItem('test.appSettings') ?? 'null'),
        openedLogs: false,
        defaults: {
          language: 'en',
          lanPort: 8843,
          adbPort: null,
          logLevel: 'info',
          logSizeMb: 5,
          closeToTray: true,
          startInTray: false,
          screenOnConnect: null,
        },
        resources: {
          cpu_percent: 24,
          cores: 8,
          memory: { used_kib: 5242880, total_kib: 8388608 },
        },
        audio: { starts: [], stops: [], busy: false },
        streams: 0,
        snapshots: 0,
        overviewReads: 0,
        rotations: [],
        receiver: {
          state: 'live',
          background: { running: true, battery_exempt: true, restricted: false },
        },
        lan: {
          running: false,
          enabled: false,
          public_udp: false,
          all_interfaces: true,
          networks: [
            { ip: '192.168.1.20', prefix: 24 },
            { ip: '10.0.0.12', prefix: 24 },
          ],
          url: null,
          urls: [],
          qr: null,
          fingerprint: 'Test fingerprint',
          model: 'Phone A',
          generated: false,
          sessions: 0,
          problem: null,
        },
        shares: [],
        inbox: [],
        recentCalls: 0,
        historyVersion: 0,
        polls: 0,
        cleared: [],
        error: false,
        notify(title, body = '提醒内容', pkg = 'app.calendar', redacted = false) {
          const id = (this.inbox[0]?.id ?? 0) + 1
          this.historyVersion++
          this.inbox.unshift({
            id,
            title,
            body,
            redacted,
            package: pkg,
            app: '日历',
            serial: 'A',
            posted_at: Date.now(),
            received_at: Date.now(),
          })
        },
      })
      const canvas = document.createElement('canvas')
      canvas.width = 360
      canvas.height = 720
      const png = new Promise((resolve) =>
        canvas.toBlob(async (blob) => resolve(await blob.arrayBuffer())),
      )
      const callbacks = new Map()
      let callback = 0
      window.__TAURI_INTERNALS__ = {
        metadata: { currentWindow: { label: 'main' } },
        transformCallback: (fn) => {
          callbacks.set(++callback, fn)
          return callback
        },
        unregisterCallback: () => {},
        async invoke(cmd, params = {}) {
          const selected = state.selected
          const active = selected
            ? (state.names.find((s) => s === selected) ?? null)
            : state.names.length === 1
              ? state.names[0]
              : null
          switch (cmd) {
            case 'plugin:window|set_theme':
              state.theme = params.value
              return
            case 'plugin:event|listen':
              if (params.event === 'desktop-action') {
                state.tray = (payload) => callbacks.get(params.handler)({ payload })
                return params.handler
              }
              if (params.event !== 'phone-drop') throw new Error('Unexpected event')
              state.drag = (payload) => callbacks.get(params.handler)({ payload })
              return params.handler
            case 'transfer_drop':
              state.transfers.push({ serial: params.serial, id: params.id })
              return new Promise((resolve) => {
                state.finishTransfer = resolve
                state.progress = (message) => params.progress.onmessage(message)
              })
            case 'status':
              state.wantsResources = params.resources
              state.polls++
              if (state.delayStatus) await state.delayStatus()
              return {
                inboxRevision: [1, state.historyVersion, null],
                resources: active && params.resources ? state.resources : null,
                active,
                activeTransportId: active ? state.transportId : null,
                minimized: !!state.minimized,
                supportsDrop: !state.unix,
                selected,
                devices: state.names.map(device),
                error: null,
                version: 'test',
                adb: 'adb.exe',
                receiver: {
                  serial: active,
                  ...state.receiver,
                  state: active ? state.receiver.state : 'offline',
                },
              }
            case 'lan_status':
              return state.lan
            case 'lan_enable': {
              state.shares.push(params)
              const port = state.preferences?.lanPort ?? 8843
              const all = params.ip == null
              const urls = all
                ? state.lan.networks.map((n) => 'https://' + n.ip + ':' + port)
                : ['https://' + params.ip + ':' + port]
              if (!urls.length) urls.push('https://127.0.0.1:' + port)
              Object.assign(state.lan, {
                running: true,
                enabled: true,
                all_interfaces: all,
                generated: true,
                sessions: 1,
                url: urls[0],
                urls,
                qr: Array(25 * 25).fill(false),
              })
              return state.lan
            }
            case 'lan_public_udp':
              state.lan.public_udp = params.enabled
              return state.lan
            case 'lan_revoke':
              state.lan.sessions = 0
              return state.lan
            case 'lan_disable':
              Object.assign(state.lan, {
                running: false,
                enabled: false,
                sessions: 0,
                url: null,
                urls: [],
              })
              return state.lan
            case 'lan_password':
              return 'fake-for-ui-only'
            case 'lan_change_password':
              state.lan.generated = params.password == null
              state.lan.sessions = 0
              return state.lan
            case 'select_device':
              state.selected = params.serial
              return
            case 'device_info':
              state.overviewReads++
              return {
                serial: params.serial,
                android: '15',
                width: 360,
                height: 720,
                battery: 52,
                charging: true,
              }
            case 'phone_rotation': {
              state.rotations.push(params)
              return {
                mode: params.change.mode || 'portrait',
                actual: 'portrait',
                forced: params.change.force ?? false,
              }
            }
            case 'audio_start':
              state.audio.starts.push(params)
              if (state.audio.busy) return false
              state.audio.active = params.id
              state.audio.sent = false
              return true
            case 'audio_frame': {
              if (params.id !== state.audio.active) throw Error('stale audio request')
              if (state.audio.sent)
                return new Promise((_, reject) => {
                  state.stopAudio = () => reject(Error('closed'))
                })
              state.audio.sent = true
              const silence = new ArrayBuffer(12 + 3840)
              new DataView(silence).setUint32(8, 3840)
              return silence
            }
            case 'audio_stop':
              state.audio.stops.push(params)
              if (params.id === state.audio.active) {
                state.stopAudio?.()
                state.stopAudio = undefined
                state.audio.active = undefined
              }
              return
            case 'mirror_start':
              state.encoding = params.options
              state.fps = params.options.fps
              state.streams++
              state.size = params.options.size
              state.flexible = params.flexible
              if (window.testVideo) {
                const queue = []
                let waiting
                let prefix = new Uint8Array()
                window.testVideo.reader = {
                  id: params.id,
                  read() {
                    if (waiting) throw Error('Concurrent read')
                    if (queue.length) return queue.shift()
                    return new Promise((resolve, reject) => {
                      waiting = { resolve, reject }
                    })
                  },
                  send(packet) {
                    const joined = new Uint8Array(prefix.length + packet.length)
                    joined.set(prefix)
                    joined.set(packet, prefix.length)
                    if (packet[0] & 0xc0) {
                      prefix = joined
                      return
                    }
                    prefix = new Uint8Array()
                    const buf = joined.buffer
                    if (!waiting) queue.push(buf)
                    else {
                      const { resolve } = waiting
                      waiting = undefined
                      resolve(buf)
                    }
                  },
                  close() {
                    waiting?.reject(new Error('closed'))
                    waiting = undefined
                  },
                }
                return {
                  bitrate: 13500000,
                  fps: params.options.fps,
                  sharedSize: !!window.testVideo.shared,
                }
              }
              if (window.disconnectPreview) return { bitrate: 13500000, fps: params.options.fps }
              throw new Error('Test unsupported WebCodecs')
            case 'mirror_frame':
              if (window.disconnectPreview) throw new Error('test disconnection')
              if (params.id !== window.testVideo?.reader?.id) throw new Error('stale session')
              return window.testVideo.reader.read()
            case 'mirror_resync':
              window.testVideo.resync.push(params)
              return
            case 'mirror_stop':
              if (params.id === window.testVideo?.reader?.id) window.testVideo.reader.close()
              return
            case 'screen':
              state.snapshots++
              return png
            case 'device_action':
              state.actions.push(params)
              return
            case 'touch':
              if (params.id !== window.testVideo?.reader?.id) throw new Error('stale controller')
              state.inputs.push(params)
              return state.writeInput?.(params.event)
            case 'blank_display':
              state.panels.push(params.serial)
              return
            case 'recent': {
              state.recentCalls++
              if (state.error) throw new Error('test failure')
              const q = params.query
              const rows = state.inbox.filter(
                (item) =>
                  (!q.serial || item.serial === q.serial) &&
                  (!q.package || q.package === item.package) &&
                  (!q.keyword || (item.body + item.title).includes(q.keyword)) &&
                  (!q.exclude_redacted || !item.redacted) &&
                  (!q.before_id || q.before_id > item.id) &&
                  (q.after_id === undefined || item.id > q.after_id),
              )
              if (q.after_id !== undefined) rows.reverse()
              const items = rows.slice(0, q.limit)
              const more = rows.length > items.length
              return {
                items,
                next_cursor: state.inbox[0]?.id ?? 0,
                next_before: more ? items.at(-1).id : null,
                has_more: more,
              }
            }
            case 'clear_notifications':
              state.cleared.push(params.serial)
              state.historyVersion++
              state.inbox = []
              return 1
            case 'plugin_status':
              if (state.pluginError) throw state.pluginError
              return state.pluginStatus ?? 'ready'
            case 'install_plugin':
              state.installs = (state.installs ?? 0) + 1
              if (state.installError) throw state.installError
              return (state.pluginStatus = 'ready')
            case 'diagnostics':
              return {
                windows: !state.unix,
                install_command: state.unix
                  ? "'/opt/AA Phone/aaphone' --install-plugin"
                  : "& 'C:\\AA Phone\\AAPhone.exe' --install-plugin | Out-Host",
                plugin_dir: 'test/marketplace/plugins/aaphone',
                license: 'Test',
                database: 'test',
              }
            case 'app_settings':
              return {
                preferences: state.preferences ?? { ...state.defaults, language },
                defaults: state.defaults,
                activeAdbPort: 5037,
                tray: !state.noTray,
                logDir: 'test/logs',
                logProblem: false,
              }
            case 'save_app_settings':
              if (state.rejectSettings) throw new Error('测试保存失败')
              if (params.preferences.lanPort === 19999)
                return Promise.reject(
                  'Could not listen on the LAN port. Check whether it is in use · 19999',
                )
              state.preferences = params.preferences
              sessionStorage.setItem('test.appSettings', JSON.stringify(state.preferences))
              return
            case 'open_log_folder':
              state.openedLogs = true
              return
            case 'adb_maintenance':
              state.maintenance.push(params.action)
              if (state.rejectReconnect) throw new Error('测试重连失败')
              if (!state.holdTransport && state.transportId != null) state.transportId++
              return
            case 'wireless_devices':
              return ['192.168.50.2:35511']
            case 'connect':
              state.names = [params.address]
              state.selected = params.address
              return params.address
            case 'apps':
              return ['app.calendar', 'app.music']
            default:
              throw new Error('Unexpected IPC: ' + cmd)
          }
        },
      }
    },
    { names: serials, language },
  )
  await page.goto('/')
  await expect(page.locator('#connection-label')).not.toHaveText(/^(正在查找设备|Checking devices)$/)
}
const actions = (page) => page.evaluate(() => window.deviceTest.actions)

test('settings stage theme, phone display, ports, tray and log options until Save', async ({ page }) => {
  await open(page)
  const dialog = page.locator('#dialog')
  const click = (name) => dialog.getByRole('button', { name, exact: true }).click()
  await page.getByRole('button', { name: '应用设置' }).click()
  await dialog.getByLabel('应用外观').selectOption('dark')
  await dialog.getByLabel('连接时手机屏幕').selectOption('off')
  await dialog.getByLabel('启动时直接进入托盘').check()
  await click('本地日志')
  await expect(dialog.getByLabel('日志级别')).toHaveValue('info')
  await dialog.getByLabel('日志级别').selectOption('debug')
  await dialog.getByLabel('单份日志上限').fill('8')
  await click('打开日志目录')
  expect(await page.evaluate(() => window.deviceTest.openedLogs)).toBe(true)
  await click('连接与端口')
  const port = dialog.getByLabel('局域网 HTTPS 端口')
  await expect(port).toHaveValue('8843')
  await port.fill('5037')
  await click('保存设置')
  await expect(page.locator('#dialog-error')).toContainText('不能相同')
  await port.fill('70000')
  await click('保存设置')
  await expect(page.locator('#dialog-error')).toContainText('65535')
  await port.fill('19999')
  await click('保存设置')
  await expect(page.locator('#dialog-error')).toContainText('端口占用')
  await expect(page.locator('#dialog-error')).toContainText('19999')
  await expect(page.locator('#theme')).toHaveValue('light')
  expect(await page.evaluate(() => window.deviceTest.preferences)).toBeNull()
  expect(await page.evaluate(() => window.deviceTest.maintenance)).toEqual([])
  await port.fill('9443')
  await dialog.getByLabel('本机 ADB 服务端口').fill('15037')
  await click('保存设置')
  await expect(dialog).not.toBeVisible()
  expect(await page.evaluate(() => window.deviceTest.preferences)).toEqual({
    language: 'zh-CN',
    lanPort: 9443,
    adbPort: 15037,
    closeToTray: true,
    startInTray: true,
    logLevel: 'debug',
    logSizeMb: 8,
    screenOnConnect: 'off',
  })
  expect(await page.evaluate(() => window.deviceTest.maintenance)).toEqual([
    { kind: 'reconnect', serial: 'A' },
  ])
  expect(await page.evaluate(() => window.deviceTest.panels)).toEqual(['A'])
  await expect(page.locator('#theme')).toHaveValue('dark')
  await page.click('#devices')
  await expect(page.locator('#connect-screen')).toHaveValue('off')
  await page.click('#close-dialog')
  await page.click('#lan')
  await click('开启局域网访问')
  await expect(page.locator('.lan-url')).toContainText(':9443')
  await click('端口设置')
  await expect(port).toHaveValue('9443')
  await click('恢复默认')
  await expect(port).toHaveValue('8843')
  await click('保存设置')
  await expect(page.locator('#theme')).toHaveValue('light')
  expect(await page.evaluate(() => window.deviceTest.preferences.screenOnConnect)).toBe('keep')
  expect(await page.evaluate(() => window.deviceTest.maintenance)).toEqual(
    Array(2).fill({ kind: 'reconnect', serial: 'A' }),
  )
})

test('screen migration preserves the original choice and never reconnects on startup', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('aaphone.screenOnConnect', 'off'))
  await open(page)
  const panels = () => page.evaluate(() => window.deviceTest.panels)
  await expect.poll(panels).toEqual(['A'])
  expect(await page.evaluate(() => window.deviceTest.preferences.screenOnConnect)).toBe('off')
  expect(await page.evaluate(() => localStorage.getItem('aaphone.screenOnConnect'))).toBeNull()
  expect(await page.evaluate(() => window.deviceTest.maintenance)).toEqual([])
  await page.click('#about')
  await expect(page.locator('#connect-screen')).toHaveValue('off')
  await page.selectOption('#connect-screen', 'keep')
  await page.getByRole('button', { name: '保存设置' }).click()
  await expect(page.locator('#dialog')).toBeHidden()
  // The old WebView value is injected again. Explicit native "keep" must still win.
  await page.reload()
  await expect(page.locator('#connection-label')).toHaveText('已连接')
  await page.click('#devices')
  await expect(page.locator('#connect-screen')).toHaveValue('keep')
  expect(await panels()).toEqual([])
  expect(await page.evaluate(() => window.deviceTest.maintenance)).toEqual([])
})

test('screen settings wait for the new ADB transport and apply once without a visible disconnect', async ({
  page,
}) => {
  await open(page)
  const maintenance = () => page.evaluate(() => window.deviceTest.maintenance)
  const dialog = page.locator('#dialog')
  const save = () => dialog.getByRole('button', { name: '保存设置' }).click()
  await page.evaluate(() => {
    window.deviceTest.holdTransport = true
  })
  await page.click('#about')
  await page.selectOption('#connect-screen', 'wake')
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  expect(await maintenance()).toEqual([])
  await page.click('#about')
  await expect(page.locator('#connect-screen')).toHaveValue('keep')
  await page.selectOption('#connect-screen', 'wake')
  await save()
  await expect(dialog).toBeHidden()
  expect(await maintenance()).toEqual([{ kind: 'reconnect', serial: 'A' }])
  await page.click('#refresh')
  expect(await actions(page)).toEqual([])
  await page.evaluate(() => {
    window.deviceTest.transportId++
  })
  await page.click('#refresh')
  const wake = { serial: 'A', action: { op: 'key', key: 'wake' } }
  await expect.poll(() => actions(page)).toEqual([wake])
  await page.click('#about')
  await page.getByLabel('应用外观').selectOption('dark')
  await save()
  await expect(dialog).toBeHidden()
  await page.click('#refresh')
  await page.click('#retry-stream')
  expect(await maintenance()).toHaveLength(1)
  expect(await actions(page)).toEqual([wake])
})

test('a late status read cannot reapply a new screen choice during a tray reconnect', async ({
  page,
}) => {
  await open(page)
  await page.evaluate(() => {
    const state = window.deviceTest
    state.transportId++
    state.delayStatus = () =>
      new Promise((resume) => {
        state.delayStatus = null
        state.resumeStatus = resume
      })
    document.getElementById('refresh').click()
  })
  await page.waitForFunction(() => !!window.deviceTest.resumeStatus)
  await page.click('#devices')
  await page.selectOption('#connect-screen', 'off')
  await page.waitForFunction(() => window.deviceTest.preferences?.screenOnConnect === 'off')
  await page.evaluate(() => window.deviceTest.tray('reconnect'))
  await expect(page.locator('#dialog-error')).toContainText('正在重连')
  expect(await page.evaluate(() => window.deviceTest.maintenance)).toEqual([])
  await page.evaluate(() => window.deviceTest.resumeStatus())
  await expect(page.locator('#connect-screen')).toBeEnabled()
  await expect.poll(() => page.evaluate(() => window.deviceTest.panels)).toEqual(['A'])
  expect(await page.evaluate(() => window.deviceTest.maintenance)).toEqual([
    { kind: 'reconnect', serial: 'A' },
  ])
})

test('screen settings skip a replacement phone and reconnect only on explicit changes', async ({
  page,
}) => {
  await open(page)
  await page.click('#about')
  await page.selectOption('#connect-screen', 'off')
  await page.evaluate(() => {
    window.deviceTest.names = ['B']
  })
  await expect(page.locator('#serial')).toHaveText('B')
  await page.getByRole('button', { name: '保存设置' }).click()
  await expect(page.locator('#dialog')).toBeHidden()
  await page.click('#refresh')
  expect(await page.evaluate(() => window.deviceTest.maintenance)).toEqual([])
  expect(await page.evaluate(() => window.deviceTest.panels)).toEqual([])
  expect(await page.evaluate(() => window.deviceTest.preferences.screenOnConnect)).toBe('off')
})

test('quick screen preference rolls back a failed save and retains the choice on reconnect failure', async ({
  page,
}) => {
  await open(page)
  await page.evaluate(() => {
    window.deviceTest.rejectSettings = true
  })
  await page.click('#devices')
  await page.selectOption('#connect-screen', 'off')
  await expect(page.locator('#dialog-error')).toContainText('保存失败')
  await expect(page.locator('#connect-screen')).toHaveValue('keep')
  expect(await page.evaluate(() => window.deviceTest.maintenance)).toEqual([])
  await page.evaluate(() => {
    window.deviceTest.rejectSettings = false
    window.deviceTest.rejectReconnect = true
  })
  await page.selectOption('#connect-screen', 'off')
  await expect(page.locator('#toast')).toContainText('设置已保存，重连失败')
  await expect(page.locator('#connect-screen')).toHaveValue('off')
  expect(await page.evaluate(() => window.deviceTest.preferences.screenOnConnect)).toBe('off')
  await page.click('#close-dialog')
  await page.click('#refresh')
  expect(await page.evaluate(() => window.deviceTest.maintenance)).toEqual([
    { kind: 'reconnect', serial: 'A' },
  ])
  expect(await page.evaluate(() => window.deviceTest.panels)).toEqual([])
})

test('screen menu reconnects a wireless phone once on ADB without transport IDs', async ({ page }) => {
  const serial = '192.168.50.2:35511'
  await open(page, [serial])
  await page.evaluate(() => {
    window.deviceTest.transportId = null
  })
  await page.click('#refresh')
  await page.click('#devices')
  await page.selectOption('#connect-screen', 'off')
  await expect.poll(() => page.evaluate(() => window.deviceTest.panels)).toEqual([serial])
  await page.click('#close-dialog')
  await page.click('#refresh')
  await page.click('#retry-stream')
  expect(await page.evaluate(() => window.deviceTest.maintenance)).toEqual([
    { kind: 'reconnect', serial },
  ])
  expect(await page.evaluate(() => window.deviceTest.panels)).toEqual([serial])
})

test('tray restores the settings and scoped reconnect never silently restarts the server', async ({
  page,
}) => {
  await open(page)
  const dialog = page.locator('#dialog')
  await page.evaluate(() => window.deviceTest.tray('reconnect'))
  await expect
    .poll(() => page.evaluate(() => window.deviceTest.maintenance))
    .toEqual([{ kind: 'reconnect', serial: 'A' }])
  await page.evaluate(() => window.deviceTest.tray('settings'))
  await dialog.getByRole('button', { name: '连接与端口' }).click()
  await dialog.getByRole('button', { name: '重启 ADB 服务' }).click()
  await expect(dialog).toContainText('其他开发工具')
  expect(await page.evaluate(() => window.deviceTest.maintenance.length)).toBe(1)
  await dialog.getByRole('button', { name: '确认重启服务' }).click()
  await expect
    .poll(() => page.evaluate(() => window.deviceTest.maintenance.at(-1)))
    .toEqual({ kind: 'restart_server' })
  await page.click('#close-dialog')
  await page.click('#dots')
  await expect(dialog).toContainText('已在这台电脑上启用本地插件')
  await expect(dialog).not.toContainText('marketplace')
  await expect(dialog.getByRole('button', { name: '复制示例指令' })).toBeVisible()
  await dialog.locator('summary').click()
  await expect(dialog).toContainText("AAPhone.exe' --install-plugin | Out-Host")
})

test('Dots installs, updates or enables the local plugin with one click', async ({ page }) => {
  await open(page, [], 'en')
  for (const [state, action] of [
    ['install', 'Install'],
    ['update', 'Update'],
    ['enable', 'Enable'],
  ]) {
    await page.evaluate((state) => {
      window.deviceTest.pluginStatus = state
      window.deviceTest.installs = 0
    }, state)
    await page.click('#dots')
    const dialog = page.locator('#dialog')
    await expect(dialog.getByText('Manual installation')).toBeVisible()
    await expect(dialog.locator('details')).not.toHaveAttribute('open')
    await expect(dialog).not.toContainText('Copy folder')
    await dialog.getByRole('button', { name: action + ' local plugin' }).click()
    await expect(dialog).toContainText('Local plugin enabled on this computer')
    await expect(dialog).toContainText('Computers')
    expect(await page.evaluate(() => window.deviceTest.installs)).toBe(1)
    await page.click('#close-dialog')
  }
})

test('Dots keeps manual installation and retry available after an error', async ({ page }) => {
  await open(page)
  await page.evaluate(() => {
    window.deviceTest.pluginError =
      'Could not find Codex. Install or update the desktop app or Codex CLI, then retry.'
  })
  await page.click('#dots')
  const dialog = page.locator('#dialog')
  await expect(dialog).toContainText('未找到 Codex')
  await dialog.locator('summary').click()
  await expect(dialog.getByRole('button', { name: '复制安装命令' })).toBeVisible()
  await page.evaluate(() => {
    window.deviceTest.pluginError = null
    window.deviceTest.pluginStatus = 'install'
    window.deviceTest.installError = 'Codex did not respond. Try again.'
  })
  await dialog.getByText('重新检查').click()
  await dialog.getByText('一键安装本地插件').click()
  await expect(dialog).toContainText('Codex 没有响应')
  await expect(dialog).not.toContainText('复制示例指令')
})

test('desktop offers recovery without a device and handles missing tray support', async ({ page }) => {
  await open(page, [])
  await page.evaluate(() => {
    window.deviceTest.noTray = true
    window.deviceTest.pluginStatus = 'install'
    window.deviceTest.unix = true
  })
  await page.click('#about')
  await expect(page.getByLabel('启动时直接进入托盘')).toBeDisabled()
  await page.getByRole('button', { name: '连接与端口' }).click()
  await expect(page.getByRole('button', { name: '重连当前手机' })).toBeDisabled()
  await expect(page.getByRole('button', { name: '重启 ADB 服务' })).toBeEnabled()
  await page.click('#close-dialog')
  await page.click('#refresh')
  await page.click('#devices')
  await expect(page.locator('#dialog')).not.toContainText('APK 自动安装')
  await page.click('#close-dialog')
  await page.click('#dots')
  await page.locator('#dialog summary').click()
  await expect(page.getByText("'/opt/AA Phone/aaphone' --install-plugin")).toBeVisible()
})

test('desktop plays the same H.264 stream via MSE when WebCodecs decoding is unavailable', async ({
  page,
}) => {
  await page.addInitScript(() => {
    window.VideoDecoder = undefined
    window.testVideo = { resync: [] }
  })
  await open(page)
  const packets = await avcFixture(page)
  test.skip(!packets, 'The test runner has no H.264 encoder or MSE')
  await page.waitForFunction(() => window.testVideo.reader)
  await page.evaluate(async (packets) => {
    for (const packet of packets) {
      window.testVideo.reader.send(Uint8Array.from(packet))
      await new Promise((resolve) => setTimeout(resolve, 26))
    }
  }, packets)
  await expect(page.locator('#stream-label')).toHaveText('USB 直传')
  await expect(page.locator('#stream-label')).toHaveAttribute('title', /MSE/)
  await expect(page.locator('#media-display')).toBeVisible()
  expect(await page.evaluate(() => window.deviceTest.snapshots)).toBe(0)
  await page.click('#pause')
  await expect(page.locator('#media-display')).toBeHidden()
  await expect(page.locator('#media-display')).not.toHaveAttribute('src', /.+/)
})

test('desktop remembers appearance, follows system changes and expands the focused preview', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  await open(page)
  const root = page.locator('html')
  await expect(root).toHaveAttribute('data-theme', 'light')
  await expect(page.locator('#theme')).toHaveCSS('appearance', 'none')
  await page.selectOption('#theme', 'dark')
  await expect(root).toHaveCSS('color-scheme', 'dark')
  await page.reload()
  await expect(page.locator('#theme')).toHaveValue('dark')
  await expect.poll(() => page.evaluate(() => window.deviceTest.theme)).toBe('dark')
  await chooseScreenshots(page)
  const streams = await page.evaluate(() => window.deviceTest.streams)
  await page.selectOption('#theme', 'auto')
  await expect.poll(() => page.evaluate(() => window.deviceTest.theme)).toBe(null)
  await page.emulateMedia({ colorScheme: 'light' })
  await expect(root).toHaveAttribute('data-theme', 'light')
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(root).toHaveAttribute('data-theme', 'dark')
  expect(await page.evaluate(() => window.deviceTest.streams)).toBe(streams)
  await page.setViewportSize({ width: 1260, height: 1420 })
  const height = () => page.locator('#display').evaluate((c) => c.clientHeight)
  await expect.poll(height).toBeGreaterThan(1230)
  const normal = await height()
  await page.click('#focus')
  await expect.poll(height).toBeGreaterThan(normal + 50)
  await expect(page.locator('.nav-keys')).toBeInViewport({ ratio: 1 })
  await page.keyboard.press('Escape')
  await expect(page.locator('#theme')).toBeVisible()
})

test('resource meters follow availability, selection, focus and minimization', async ({ page }) => {
  await page.setViewportSize({ width: 880, height: 600 })
  await open(page)
  const panel = page.locator('#resources')
  const cpu = panel.getByRole('progressbar', { name: 'CPU占用率' })
  const memory = panel.getByRole('progressbar', { name: '内存占用率' })
  await expect(panel).toBeInViewport({ ratio: 1 })
  await expect(panel).toContainText('8 核')
  await expect(cpu).toHaveJSProperty('value', 24)
  await expect(panel).toContainText('5.0 / 8.0 GiB')
  await expect(memory).toHaveJSProperty('value', 63)
  await page.evaluate(() => {
    window.deviceTest.resources = { cpu_percent: 0, memory: null }
  })
  await page.click('#refresh')
  await expect(memory).toHaveCount(0)
  await expect(cpu).toHaveJSProperty('value', 0)
  await page.click('#focus')
  await expect.poll(() => page.evaluate(() => window.deviceTest.wantsResources)).toBe(false)
  await page.keyboard.press('Escape')
  await page.evaluate(() => {
    window.deviceTest.minimized = true
  })
  await page.click('#refresh')
  await expect(panel).toBeHidden()
  await page.evaluate(() => {
    window.deviceTest.minimized = false
    window.deviceTest.resources = { cpu_percent: null, memory: { used_kib: 30, total_kib: 10 } }
  })
  await page.click('#refresh')
  await expect(panel).toBeHidden()
  await page.evaluate(() => {
    window.deviceTest.resources = { cpu_percent: 31 }
  })
  await page.click('#refresh')
  await expect(cpu).toHaveJSProperty('value', 31)
  await page.evaluate(() => {
    window.deviceTest.names = []
  })
  await page.click('#refresh')
  await expect(panel).toBeHidden()
})

test('native file drops show APK and download progress and report partial results', async ({ page }) => {
  await page.setViewportSize({ width: 880, height: 600 })
  await open(page)
  const drag = (payload) => page.evaluate((data) => window.deviceTest.drag(data), payload)
  const enter = { type: 'enter', count: 3, apks: 1 }
  await drag(enter)
  await expect(page.locator('#drop-zone')).toContainText('2 个文件保存到「下载」 · 自动安装 1 个 APK')
  await expect(page.locator('#drop-zone')).toContainText('Phone A')
  await drag({ type: 'leave' })
  await expect(page.locator('#drop-zone')).toBeHidden()
  await drag(enter)
  await drag({ type: 'drop', id: 'batch', count: 3 })
  await page.evaluate(() => window.deviceTest.progress({ index: 2, name: '测试.APK', apk: true }))
  await expect(page.locator('#transfer')).toContainText('正在安装 APK · 2 / 3')
  await expect(page.locator('#transfer')).toContainText('请在手机上确认安装')
  await drag(enter)
  await drag({ type: 'drop', id: 'busy', count: 3 })
  expect(await page.evaluate(() => window.deviceTest.transfers)).toEqual([{ serial: 'A', id: 'batch' }])
  await page.evaluate(() =>
    window.deviceTest.finishTransfer({
      saved: ['资料 (1).txt'],
      installed: ['测试.APK'],
      errors: [
        {
          name: 'Directory · Folder',
          message: 'Drop regular files only. Folders and links are unsupported.',
        },
      ],
    }),
  )
  const panel = page.locator('#transfer')
  await expect(panel).toContainText('1 个文件已保存到「下载」 · 已安装 1 个 APK')
  await expect(panel).toContainText('资料 (1).txt')
  await expect(panel).toContainText('仅支持普通文件')
  await expect(panel).toContainText('Directory · Folder')
  await page.click('#dismiss-transfer')
  await expect(panel).toBeHidden()
})

test('dropping files never follows a device switch or submits from a modal', async ({ page }) => {
  await open(page, [])
  const drag = (type) =>
    page.evaluate((type) => window.deviceTest.drag({ type, count: 1, apks: 1, id: 'skip' }), type)
  await drag('enter')
  await drag('drop')
  await expect(page.locator('#toast')).toContainText('请先连接')
  await page.evaluate(() => window.deviceTest.names.push('A'))
  await page.click('#refresh')
  await drag('enter')
  await page.evaluate(() => {
    window.deviceTest.names = ['B']
  })
  await page.click('#refresh')
  await expect(page.locator('#serial')).toHaveText('B')
  await drag('drop')
  await expect(page.locator('#toast')).toContainText('目标手机已切换')
  await page.click('#devices')
  await drag('enter')
  await drag('drop')
  await expect(page.locator('#dialog-error')).toContainText('请关闭对话框')
  expect(await page.evaluate(() => window.deviceTest.transfers)).toEqual([])
})

test('LAN sharing defaults to all IPs, keeps a persistent STUN toggle and hides credentials', async ({
  page,
}) => {
  await page.setViewportSize({ width: 880, height: 600 })
  await open(page, [])
  const button = (name) => page.getByRole('button', { name, exact: true })
  await page.locator('#lan').click()
  await expect(button('开启局域网访问')).toBeDisabled()
  await expect(page.locator('#lan-network')).toHaveValue('')
  await page.keyboard.press('Escape')
  await page.evaluate(() => window.deviceTest.names.push('A'))
  await page.locator('#refresh').click()
  await expect(page.locator('#serial')).toHaveText('A')
  await page.locator('#lan').click()
  await expect(page.locator('#lan-network')).toHaveValue('')
  await button('开启局域网访问').click()
  await expect(page.locator('.lan-url')).toHaveText('https://192.168.1.20:8843')
  await expect(page.locator('#dialog')).toContainText('所有 IP 地址（0.0.0.0）')
  await expect(page.locator('#dialog')).toContainText('https://10.0.0.12:8843')
  expect(await page.evaluate(() => window.deviceTest.shares)).toEqual([{ serial: 'A', ip: null }])
  await expect(page.locator('.lan-qr')).toBeVisible()
  await expect(page.locator('#lan-live')).toHaveText('1')
  const stun = page.locator('#lan-public-udp')
  await expect(stun).not.toBeChecked()
  await expect(page.locator('#dialog')).toContainText('双方的公网 IP 和端口')
  await stun.check()
  await expect(stun).toBeChecked()
  await stun.uncheck()
  await expect(stun).not.toBeChecked()
  await stun.check()
  await expect(stun).toBeChecked()
  await expect(page.locator('#dialog')).not.toContainText('fake-for-ui-only')
  await button('查看密码').click()
  await expect(page.locator('.lan-secret')).toHaveText('fake-for-ui-only')
  await button('完成').click()
  await expect(page.locator('#dialog')).not.toContainText('fake-for-ui-only')
  await page.locator('#lan').click()
  await expect(stun).toBeChecked()
  await button('断开所有浏览器').click()
  await expect(stun).toBeChecked()
  await expect(page.locator('#lan-live')).toHaveText('')
  await page.getByText('更改访问密码', { exact: true }).click()
  await page.getByPlaceholder('至少 12 个字符').fill('dummy-password')
  await button('保存新密码').click()
  await expect(page.locator('#dialog-error')).toHaveText('请重复输入同一新密码')
  await page.getByPlaceholder('再次输入新密码').fill('dummy-password')
  await button('保存新密码').click()
  await expect(page.locator('#dialog')).toContainText('正在使用自定义密码')
  await expect(button('查看密码')).toHaveCount(0)
  await expect(stun).toBeChecked()
  await page.getByText('更改访问密码', { exact: true }).click()
  await button('生成新密码').click()
  await expect(button('查看密码')).toBeVisible()
  await button('关闭分享').click()
  await expect(button('开启局域网访问')).toBeEnabled()
  await expect(stun).toBeChecked()
  await expect(page.locator('#lan-live')).toBeHidden()
  await page.locator('#lan-network').selectOption('192.168.1.20')
  await button('开启局域网访问').click()
  expect(await page.evaluate(() => window.deviceTest.shares.at(-1))).toEqual({
    serial: 'A',
    ip: '192.168.1.20',
  })
  await expect(stun).toBeChecked()
  await button('关闭分享').click()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(880)
})

test('background diagnostics and the phone setup shortcut distinguish a frozen app', async ({
  page,
}) => {
  await open(page)
  await page.locator('#companion').click()
  const dialog = page.locator('#dialog')
  await expect(dialog).toContainText('手机常驻服务运行中')
  await expect(dialog).toContainText('系统电池优化已解除')
  await page.getByRole('button', { name: '后台运行设置', exact: true }).click()
  await expect
    .poll(() => actions(page))
    .toEqual([{ serial: 'A', action: { op: 'background_settings' } }])
  await page.evaluate(() => {
    window.deviceTest.receiver = { state: 'unresponsive', detail: '检查手机端的电池限制' }
  })
  await page.locator('#refresh').click()
  await expect(page.locator('#sync')).toContainText('手机端响应超时')
  await page.locator('#companion').click()
  await expect(dialog).toContainText('检查手机端的电池限制')
  await expect(dialog).not.toContainText('手机常驻服务运行中')
})

async function chooseScreenshots(page) {
  await page.click('#display-settings')
  await page.selectOption('#stream-mode', 'still')
  await expect(page.locator('#stream-label')).toHaveText('截图模式')
}
test('hiding the desktop releases the local preview only and respects manual pause', async ({
  page,
}) => {
  await page.clock.install()
  await open(page)
  await expect(page.locator('#stream-label')).toHaveText('直传失败')
  await chooseScreenshots(page)
  const visibility = async (hidden) =>
    page.evaluate((hidden) => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
      document.dispatchEvent(new Event('visibilitychange'))
    }, hidden)
  await visibility(true)
  await page.clock.fastForward(1800)
  await expect(page.locator('#stream-label')).toHaveText('桌面预览已隐藏')
  const count = () => page.evaluate(() => window.deviceTest.snapshots)
  const stopped = await count()
  await page.clock.fastForward(5000)
  expect(await count()).toBe(stopped)
  await visibility(false)
  await expect(page.locator('#stream-label')).toHaveText('截图模式')
  await expect.poll(count).toBeGreaterThan(stopped)
  await page.click('#pause')
  await visibility(true)
  await page.clock.fastForward(1800)
  await visibility(false)
  await expect(page.locator('#stream-label')).toHaveText('已暂停')
})

test('native minimize works without visibility events and never resumes a manual pause', async ({
  page,
}) => {
  await open(page)
  await expect(page.locator('#stream-label')).toHaveText('直传失败')
  await chooseScreenshots(page)
  const minimize = async (value) => {
    await page.evaluate((value) => {
      window.deviceTest.minimized = value
    }, value)
    await page.click('#refresh')
  }
  await minimize(true)
  await expect(page.locator('#stream-label')).toHaveText('桌面预览已隐藏')
  await minimize(false)
  await expect(page.locator('#stream-label')).toHaveText('截图模式')
  await page.click('#pause')
  await minimize(true)
  await minimize(false)
  await expect(page.locator('#stream-label')).toHaveText('已暂停')
})

test('desktop keeps direct mode until the user explicitly selects screenshots', async ({ page }) => {
  await page.setViewportSize({ width: 880, height: 600 })
  await open(page)
  await expect(page.locator('#stream-label')).toHaveText('直传失败')
  expect(await page.evaluate(() => window.deviceTest.fps)).toBe(60)
  await page.click('#display-settings')
  await expect(page.locator('#stream-mode')).toHaveValue('direct')
  await expect(page.locator('#rotation')).toHaveValue('portrait')
  await expect(page.locator('#apply-rotation')).toHaveText('应用')
  await page.selectOption('#rotation', 'lock')
  await page.check('#force-rotation')
  await page.click('#apply-rotation')
  await expect
    .poll(() => page.evaluate(() => window.deviceTest.rotations))
    .toEqual([
      { serial: 'A', change: {} },
      { serial: 'A', change: { mode: 'lock', force: true } },
    ])
  await expect(page.locator('#apply-rotation')).toHaveText('应用')
  await page.selectOption('#fps-limit', '15')
  await expect(page.locator('#stream-label')).toHaveText('直传失败')
  expect(await page.evaluate(() => window.deviceTest.fps)).toBe(15)
  expect(await page.evaluate(() => window.deviceTest.snapshots)).toBe(0)
  await chooseScreenshots(page)
  await expect(page.locator('#fps')).toHaveText(/^\d+ FPS$/)
  await expect(page.locator('#fps')).toBeInViewport()
  await expect(page.locator('#bandwidth')).toBeInViewport()
  await expect(page.locator('#bandwidth')).toHaveText(/^[<\d.]+ [kM]bps$/)
  await page.click('#display-settings')
  await page.selectOption('#stream-mode', 'direct')
  await expect(page.locator('#stream-label')).toHaveText('直传失败')
})

test('window resolution follows settled physical size, never caps FPS or overrides manual quality', async ({
  page,
}) => {
  await page.addInitScript(() => {
    window.testVideo = { resync: [] }
  })
  await page.setViewportSize({ width: 1260, height: 690 })
  await open(page)
  const streams = () => page.evaluate(() => window.deviceTest.streams)
  const encoding = () => page.evaluate(() => window.deviceTest.encoding)
  await page.selectOption('#quality', 'window')
  await expect.poll(encoding).toMatchObject({ size: 720, fps: 60 })
  const n = await streams()
  for (const height of [900, 1400, 1000]) await page.setViewportSize({ width: 1260, height })
  await expect.poll(encoding).toMatchObject({ size: 1080, fps: 60 })
  expect(await streams()).toBe(n + 1)
  await page.setViewportSize({ width: 1260, height: 1400 })
  await page.selectOption('#quality', '0')
  await page.waitForTimeout(1050)
  expect(await encoding()).toMatchObject({ size: 0, fps: 60 })
  expect(await streams()).toBe(n + 2)
  expect(await page.evaluate(() => window.deviceTest.flexible)).toBe(false)
  await page.click('#pause')
  await page.click('#pause')
  await expect.poll(streams).toBe(n + 3)
  await page.click('#pause')
  await expect(page.locator('#veil')).toContainText('已暂停')
})

test('desktop changes codec, rate and resolution separately without enabling screenshots', async ({
  page,
}) => {
  await open(page)
  const encoding = () => page.evaluate(() => window.deviceTest.encoding)
  const choose = async (selector, value) => {
    await page.click('#display-settings')
    await page.selectOption(selector, value)
    await expect(page.locator('#stream-label')).toHaveText('直传失败')
  }
  await expect.poll(encoding).toEqual({ size: 1600, fps: 60, codec: 'h264', mbps: 0 })
  expect(await page.evaluate(() => window.deviceTest.flexible)).toBe(true)
  await choose('#stream-mode', 'h265')
  await expect(page.locator('#veil')).toContainText('切回 H.264')
  await choose('#bitrate', '8')
  await choose('#fps-limit', '30')
  await page.selectOption('#quality', '1080')
  await expect.poll(encoding).toEqual({ size: 1080, fps: 30, codec: 'h265', mbps: 8 })
  expect(await page.evaluate(() => window.deviceTest.flexible)).toBe(false)
  await page.click('#display-settings')
  await expect(page.locator('#bitrate option').first()).toHaveText('自动 · 6 Mbps')
  await expect(page.locator('#bitrate')).toHaveValue('8')
  await page.selectOption('#stream-mode', 'direct')
  await expect.poll(encoding).toEqual({ size: 1080, fps: 30, codec: 'h264', mbps: 8 })
  expect(await page.evaluate(() => window.deviceTest.snapshots)).toBe(0)
})

async function mockVideo(page) {
  await page.addInitScript(() => {
    const video = (window.testVideo = {
      configs: [],
      resync: [],
      draws: [],
      frames: [],
      send(flags, timestamp = 0, data = [0, 0, 1, 0x65]) {
        const packet = new Uint8Array(12 + data.length)
        const header = new DataView(packet.buffer)
        header.setBigUint64(0, BigInt(timestamp))
        packet[0] = flags
        if (flags === 0x80) {
          header.setUint32(4, 32)
          header.setUint32(8, 64)
        }
        packet.set(data, 12)
        if (!(flags & 0x80)) header.setUint32(8, data.length)
        video.reader.send(packet)
      },
      start() {
        video.send(0x80, 0, [])
        video.send(0x40, 0, [0, 0, 1, 0x67, 0x64, 0, 0x29, 0, 0, 1, 0x68, 0x8a])
        video.send(0x20, 1)
      },
    })
    const surface = new OffscreenCanvas(32, 64)
    surface.getContext('2d').fillRect(0, 0, 32, 64)
    window.VideoDecoder = class {
      decodeQueueSize = 0
      constructor(callbacks) {
        this.callbacks = callbacks
        video.decoder = this
      }
      configure(config) {
        video.configs.push(config)
      }
      decode(chunk) {
        const frame = new VideoFrame(surface, { timestamp: chunk.timestamp })
        video.frames.push(frame)
        this.callbacks.output(frame)
      }
      close() {
        this.state = 'closed'
      }
    }
    const draw = CanvasRenderingContext2D.prototype.drawImage
    CanvasRenderingContext2D.prototype.drawImage = function (frame, ...args) {
      if (frame instanceof VideoFrame) video.draws.push(frame.timestamp)
      return draw.call(this, frame, ...args)
    }
  })
}

async function startTyping(page) {
  await mockVideo(page)
  await open(page)
  await page.waitForFunction(() => window.testVideo.reader)
  await page.evaluate(() => window.testVideo.start())
  await page.locator('#display').click()
  await expect(page.locator('.phone-keyboard')).toBeFocused()
  await page.waitForFunction(() => window.deviceTest.inputs.at(-1)?.event.action === 'up')
  await page.evaluate(() => {
    window.deviceTest.inputs.length = 0
  })
  return () => page.evaluate(() => window.deviceTest.inputs.map(({ event }) => event))
}

test('desktop Alt scrolling supports repeats, stops before lifting and preserves plain arrows', async ({
  page,
}) => {
  const events = await startTyping(page)
  await page.keyboard.down('Alt')
  await page.keyboard.down('ArrowDown')
  await page.keyboard.down('ArrowDown')
  await page.keyboard.up('ArrowDown')
  await page.keyboard.up('Alt')
  await expect.poll(async () => (await events()).at(-1)?.action).toBe('up')
  const small = await events()
  expect(small.filter((e) => e.action === 'down')).toHaveLength(1)
  expect(small[0].y - small.at(-1).y).toBe(Math.round(small[0].height * 0.16))
  expect(small.at(-1).elapsed_ms - small.at(-2).elapsed_ms).toBeGreaterThan(40)
  await page.keyboard.press('Alt+PageUp')
  await expect.poll(async () => (await events()).filter((e) => e.action === 'up')).toHaveLength(2)
  const large = (await events()).slice(small.length)
  expect(large.at(-1).y - large[0].y).toBe(Math.round(large[0].height * 0.75))
  await page.keyboard.press('ArrowUp')
  await expect.poll(async () => (await events()).at(-1)).toEqual({ op: 'key', key: 'up' })
})

test('desktop editing shortcuts only target the focused phone and leave paste and IME scoped', async ({
  page,
}) => {
  const events = await startTyping(page)
  for (const key of [
    'Control+a',
    'Control+c',
    'Control+x',
    'Control+Shift+v',
    'Control+z',
    'Control+Shift+z',
    'Meta+a',
    'Control+ArrowLeft',
    'Shift+ArrowDown',
    'Control+Shift+ArrowRight',
    'Control+Backspace',
    'Control+Delete',
    'Home',
    'End',
    'PageUp',
    'PageDown',
    'Shift+Home',
    'Control+End',
    'Shift+Tab',
    'Shift+Enter',
    'F2',
    'Alt+Home',
  ])
    await page.keyboard.press(key)
  const edited = (key, ctrl = false, shift = false) => ({ op: 'edit', key, ctrl, shift })
  const expected = [
    ...['a', 'c', 'x', 'v', 'z', 'y', 'a'].map((key) => ({ op: 'edit', key, ctrl: true })),
    edited('left', true),
    edited('down', false, true),
    edited('right', true, true),
    { op: 'edit', key: 'backspace', ctrl: true },
    { op: 'edit', key: 'delete', ctrl: true },
    edited('home'),
    edited('end'),
    edited('page_up'),
    edited('page_down'),
    edited('home', false, true),
    edited('end', true),
    { op: 'edit', key: 'tab', shift: true },
    { op: 'edit', key: 'enter', shift: true },
    { op: 'edit', key: 'shift' },
    { op: 'key', key: 'home' },
  ]
  await expect.poll(events).toEqual(expected)
  await page.locator('.phone-keyboard').evaluate((field) => {
    for (const key of ['v', 'p', 'r']) {
      const e = new KeyboardEvent('keydown', { key, ctrlKey: true, cancelable: true })
      if (!field.dispatchEvent(e)) throw new Error('Browser shortcut intercepted')
    }
    const data = new DataTransfer()
    data.setData('text/plain', 'abc 123')
    field.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, cancelable: true }))
    field.dispatchEvent(new CompositionEvent('compositionstart'))
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', shiftKey: true }))
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace' }))
    field.value = '录入'
    field.dispatchEvent(new CompositionEvent('compositionend', { data: field.value }))
    field.dispatchEvent(new InputEvent('input'))
  })
  await expect(page.locator('textarea')).toHaveValue('录入')
  await page.keyboard.press('Control+a')
  await page.keyboard.press('Backspace')
  await page.keyboard.press('Escape')
  await expect.poll(events).toEqual([...expected, { op: 'text', text: 'abc 123' }])
  expect(await actions(page)).toEqual([])
})

test('F3 edits a local draft, cancels cleanly and confirms exactly once without phone Enter', async ({
  page,
}) => {
  const events = await startTyping(page)
  const draft = page.locator('textarea')
  await page.keyboard.down('F2')
  await page.keyboard.down('F2')
  await page.keyboard.up('F2')
  await page.keyboard.press('F3')
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue('')
  await draft.fill('临时文字')
  await draft.evaluate((el) => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true }))
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, repeat: true }))
  })
  await expect(draft).toHaveValue('临时文字')
  await page.keyboard.press('Escape')
  await expect(page.locator('.phone-keyboard')).toBeFocused()
  await page.keyboard.press('F3')
  await expect(draft).toHaveValue('')
  await page.keyboard.type('word 32')
  await page.keyboard.press('Shift+ArrowLeft')
  await page.keyboard.type('4')
  await expect(draft).toHaveValue('word 34')
  await page.keyboard.press(process.platform === 'darwin' ? 'Alt+Backspace' : 'Control+Backspace')
  await page.keyboard.type('42')
  await expect(draft).toHaveValue('word 42')
  await page.keyboard.press('Control+Enter')
  await expect(page.locator('.phone-keyboard')).toBeFocused()
  await expect.poll(events).toEqual([
    { op: 'edit', key: 'shift' },
    { op: 'text', text: 'word 42' },
  ])
  expect(await actions(page)).toEqual([])
})

test('F3 does not keep an automatic clipboard choice after the draft changes', async ({ page }) => {
  const events = await startTyping(page)
  const draft = page.locator('#dialog textarea')
  const paste = page.locator('#dialog').getByRole('checkbox')
  await page.keyboard.press('F3')
  await draft.fill('输入测试')
  await expect(paste).toBeChecked()
  await expect(paste).toBeDisabled()
  await draft.fill('  45  67  ')
  await expect(paste).toBeEnabled()
  await expect(paste).not.toBeChecked()
  await page.keyboard.press('Control+Enter')
  await expect.poll(events).toEqual([{ op: 'text', text: '  45  67  ' }])
  await expect(page.locator('.phone-keyboard')).toBeFocused()
  await page.keyboard.press('F3')
  await paste.check()
  await draft.fill('line one\nline two')
  await expect(paste).toBeDisabled()
  await draft.fill('a b c')
  await expect(paste).toBeEnabled()
  await expect(paste).toBeChecked()
  expect(await actions(page)).toEqual([])
  await page.keyboard.press('Control+Enter')
  await expect
    .poll(() => actions(page))
    .toEqual([{ serial: 'A', action: { op: 'text', text: 'a b c', paste: true } }])
  await expect(page.locator('.phone-keyboard')).toBeFocused()
  await page.keyboard.press('F3')
  await expect(paste).not.toBeChecked()
})

test('desktop combines only pending text and bounds held-key work behind a slow controller', async ({
  page,
}) => {
  const events = await startTyping(page)
  const stall = () =>
    page.evaluate(() => {
      const state = window.deviceTest
      state.writeInput = () =>
        new Promise((resolve) => {
          state.release = resolve
          state.writeInput = undefined
        })
    })
  const resume = () => page.evaluate(() => window.deviceTest.release())
  await stall()
  await page.keyboard.type('abcdef')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.type('12')
  await page.keyboard.insertText('z'.repeat(300))
  await expect.poll(events).toEqual([{ op: 'text', text: 'a' }])
  await resume()
  await expect.poll(events).toEqual([
    { op: 'text', text: 'a' },
    { op: 'text', text: 'bcdef' },
    { op: 'key', key: 'left' },
    { op: 'text', text: '12' },
    { op: 'text', text: 'z'.repeat(300) },
  ])
  await stall()
  for (let i = 0; i < 32; i++) await page.keyboard.down('Backspace')
  await page.keyboard.up('Backspace')
  await resume()
  await page.keyboard.press('Backspace')
  await page.keyboard.down('ArrowRight')
  await page.keyboard.down('ArrowRight')
  await page.keyboard.up('ArrowRight')
  await page.keyboard.down('Enter')
  await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
  await expect
    .poll(async () => (await events()).slice(5).map((e) => e.key))
    .toEqual(['delete', 'delete', 'right', 'right', 'enter'])
  await page.keyboard.down('Delete')
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  await page.keyboard.down('Delete')
  await page.keyboard.up('Delete')
  await page.keyboard.press('ArrowUp')
  await expect
    .poll(async () => (await events()).slice(-2).map((e) => e.key))
    .toEqual(['forward_delete', 'up'])
  expect(await events()).toHaveLength(12)
})

test('desktop keeps the newest frame, recovers from backlog and retries hardware errors', async ({
  page,
}) => {
  await mockVideo(page)
  await open(page)
  await page.waitForFunction(() => window.testVideo.reader)
  await page.evaluate(() => {
    const video = window.testVideo
    video.start()
    video.send(0x20, 2)
    video.send(0, 3)
  })
  await expect(page.locator('#stream-label')).toHaveText('USB 直传')
  expect(await page.evaluate(() => window.testVideo.draws)).toEqual([3])
  expect(await page.evaluate(() => window.testVideo.configs)).toEqual([
    expect.objectContaining({
      codec: 'avc1.640029',
      hardwareAcceleration: 'prefer-hardware',
      optimizeForLatency: true,
    }),
  ])
  expect(await page.evaluate(() => window.testVideo.frames.every((f) => !f.codedWidth))).toBe(true)
  await page.evaluate(() => {
    const video = window.testVideo
    video.decoder.decodeQueueSize = 8
    video.send(0, 4)
    video.send(0, 5)
    video.send(0x20, 6)
  })
  await expect.poll(() => page.evaluate(() => window.testVideo.draws)).toEqual([3, 6])
  expect(await page.evaluate(() => window.testVideo.resync)).toEqual([
    { serial: 'A', id: expect.any(Number) },
  ])
  await page.evaluate(() => window.testVideo.decoder.callbacks.error(new Error('hardware unavailable')))
  await page.waitForFunction(() => window.testVideo.resync.length === 2)
  expect(await page.evaluate(() => window.deviceTest.streams)).toBe(1)
  await page.evaluate(() => window.testVideo.send(0x20, 7))
  await expect.poll(() => page.evaluate(() => window.testVideo.draws.at(-1))).toBe(7)
  await expect(page.locator('#stream-label')).toHaveText('USB 直传')
  expect(await page.evaluate(() => window.testVideo.configs.at(-1).hardwareAcceleration)).toBe(
    'no-preference',
  )
  await page.click('#display-settings')
  await expect(page.locator('#stream-details')).toContainText('系统自动选择解码器')
  await expect(page.locator('#stream-details')).toContainText('帧/秒')
  expect(await page.evaluate(() => window.deviceTest.snapshots)).toBe(0)
})

test('a lost stream retries automatically and pause cancels further retries', async ({ page }) => {
  await page.clock.install()
  await page.addInitScript(() => {
    window.disconnectPreview = true
  })
  await open(page)
  await expect(page.locator('#stream-label')).toHaveText('正在重新连接')
  expect(await page.evaluate(() => window.deviceTest.snapshots)).toBe(0)
  const attempts = () => page.evaluate(() => window.deviceTest.streams)
  expect(await attempts()).toBe(1)
  await page.clock.fastForward(3200)
  await expect.poll(attempts).toBe(2)
  await page.locator('#pause').click()
  await page.clock.fastForward(31000)
  expect(await attempts()).toBe(2)
  await expect(page.locator('#stream-label')).toHaveText('已暂停')
})

test('connection screen choice follows actual device changes, never a preview restart', async ({
  page,
}) => {
  await open(page, ['A', 'B'])
  const panels = () => page.evaluate(() => window.deviceTest.panels)
  await page.click('#devices')
  await expect(page.locator('#connect-screen')).toHaveValue('keep')
  await page.selectOption('#connect-screen', 'off')
  await expect
    .poll(() => page.evaluate(() => window.deviceTest.preferences?.screenOnConnect))
    .toBe('off')
  expect(await page.evaluate(() => window.deviceTest.maintenance)).toEqual([])
  await page.reload()
  await page.click('#devices')
  await expect(page.locator('#connect-screen')).toHaveValue('off')
  expect(await panels()).toEqual([])
  await page.locator('.choice').filter({ hasText: 'Phone B' }).click()
  await expect.poll(panels).toEqual(['B'])
  await page.click('#refresh')
  await page.click('#retry-stream')
  await page.click('#display-settings')
  await page.selectOption('#connect-screen', 'wake')
  await page.keyboard.press('Escape')
  const wakeB = { serial: 'B', action: { op: 'key', key: 'wake' } }
  await expect.poll(() => actions(page)).toEqual([wakeB])
  expect(await page.evaluate(() => window.deviceTest.maintenance)).toEqual([
    { kind: 'reconnect', serial: 'B' },
  ])
  expect(await panels()).toEqual(['B'])
  await page.click('#devices')
  await page.locator('.choice').filter({ hasText: 'Phone A' }).click()
  const wake = { serial: 'A', action: { op: 'key', key: 'wake' } }
  await expect.poll(() => actions(page)).toEqual([wakeB, wake])
  await page.evaluate(() => {
    window.deviceTest.names = ['B']
  })
  await page.click('#refresh')
  await expect(page.locator('#connection-label')).toHaveText('等待重连')
  await page.evaluate(() => window.deviceTest.names.push('A'))
  await page.click('#refresh')
  await expect.poll(() => actions(page)).toEqual([wakeB, wake, wake])
})

test('offline, wireless connection and returning to the selected device', async ({ page }) => {
  await page.setViewportSize({ width: 880, height: 600 })
  await open(page, [])
  await expect(page.locator('#offline')).toBeVisible()
  await expect(page.locator('#capture')).toBeDisabled()
  await page.locator('#offline-connect').click()
  await page.selectOption('#connect-screen', 'off')
  await page.getByRole('button', { name: '192.168.50.2:35511' }).click()
  await page.getByRole('button', { name: '连接', exact: true }).click()
  await expect(page.locator('#serial')).toHaveText('192.168.50.2:35511')
  await expect(page.locator('#quality')).toHaveValue('0')
  await expect(page.locator('#stream-label')).toHaveText('直传失败')
  await page.evaluate(() => {
    window.deviceTest.names = ['B']
  })
  await page.locator('#refresh').click()
  await expect(page.locator('#connection-label')).toHaveText('等待重连')
  await expect(page.locator('#capture')).toBeDisabled()
  await page.evaluate(() => {
    window.deviceTest.names.push(window.deviceTest.selected)
  })
  await page.locator('#refresh').click()
  await expect(page.locator('#model')).toHaveText('Phone 192.168.50.2:35511')
  expect(await page.evaluate(() => window.deviceTest.panels)).toEqual(
    Array(2).fill('192.168.50.2:35511'),
  )
  expect(await actions(page)).toEqual([])
  await expect(page.locator('#display')).toBeInViewport()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(880)
})

test('multiple devices require a choice, stale text cannot go to the next device', async ({ page }) => {
  await open(page, ['A', 'B'])
  await expect(page.locator('#connection-label')).toHaveText('选择设备')
  await expect(page.locator('#type-text')).toBeDisabled()
  await page.locator('#switch-device').click()
  await page.locator('.choice').filter({ hasText: 'Phone A' }).click()
  await page.locator('#type-text').click()
  await page.locator('textarea').fill('你好，AAPhone')
  await expect(page.getByRole('checkbox')).toBeChecked()
  await expect(page.getByRole('checkbox')).toBeDisabled()
  await page.evaluate(() => {
    window.deviceTest.selected = 'B'
  })
  await expect(page.locator('#serial')).toHaveText('B')
  await page.getByRole('button', { name: '写入手机' }).click()
  await expect(page.getByRole('alert')).toContainText('目标手机已切换')
  expect(await actions(page)).toHaveLength(0)
})

test('desktop screenshot typing batches behind a pending tap without crossing edit keys', async ({
  page,
}) => {
  await open(page)
  await chooseScreenshots(page)
  await page.evaluate(() => {
    const ipc = window.__TAURI_INTERNALS__
    const invoke = ipc.invoke
    ipc.invoke = async (cmd, params) => {
      if (cmd === 'device_action' && params.action.op === 'frame_tap')
        await new Promise((resolve) => {
          window.deviceTest.release = resolve
        })
      return invoke(cmd, params)
    }
  })
  await page.locator('#display').click()
  await page.keyboard.type('fast')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.type('12%s')
  await page.keyboard.press('Control+a')
  await page.evaluate(() => window.deviceTest.release())
  await expect
    .poll(async () => (await actions(page)).map((x) => x.action.text ?? x.action.key ?? x.action.op))
    .toEqual(['frame_tap', 'fast', 'left', '12%', 's', 'a'])
})

test('manual screenshot preview maps gestures, pause, navigation, Unicode and app launch', async ({
  page,
}) => {
  await open(page)
  await chooseScreenshots(page)
  const display = page.locator('#display')
  await display.click()
  await expect.poll(() => actions(page)).toHaveLength(1)
  const tap = (await actions(page))[0]
  expect(tap.serial).toBe('A')
  expect(tap.action).toMatchObject({ op: 'frame_tap', width: 360, height: 720 })
  expect(Math.abs(tap.action.x - 180)).toBeLessThan(3)
  expect(Math.abs(tap.action.y - 360)).toBeLessThan(3)
  const rect = await display.boundingBox()
  await page.mouse.move(rect.x + 40, rect.y + rect.height * 0.7)
  await page.mouse.down()
  await page.mouse.move(rect.x + 40, rect.y + rect.height * 0.3)
  await page.mouse.up()
  await expect.poll(() => actions(page)).toHaveLength(2)
  expect((await actions(page))[1].action.op).toBe('swipe')
  await page.locator('#pause').click()
  await expect(page.locator('#stream-label')).toHaveText('已暂停')
  await page.locator('#pause').click()
  await expect(page.locator('#stream-label')).toHaveText('截图模式')
  await page.locator('#focus').click()
  await expect(page.locator('.rail')).toBeHidden()
  await page.keyboard.press('Escape')
  await expect(page.locator('.rail')).toBeVisible()
  await page.getByRole('button', { name: '主屏幕' }).click()
  await page.locator('#type-text').click()
  await page.locator('textarea').fill('中文')
  await page.getByRole('button', { name: '写入手机' }).click()
  await page.locator('#apps').click()
  await page.getByRole('button', { name: 'app.calendar' }).click()
  expect((await actions(page)).slice(2).map((a) => a.action)).toEqual([
    { op: 'key', key: 'home' },
    { op: 'text', text: '中文', paste: true },
    { op: 'launch', package: 'app.calendar' },
  ])
})

test('unchanged status skips history IPC but a new notification and manual refresh are immediate', async ({
  page,
}) => {
  await open(page)
  await page.waitForFunction(() => window.deviceTest.recentCalls === 1)
  const nextPoll = async () => {
    const before = await page.evaluate(() => {
      const n = window.deviceTest.polls
      document.dispatchEvent(new Event('visibilitychange'))
      return n
    })
    await page.waitForFunction((n) => window.deviceTest.polls > n, before)
  }
  const reads = () => page.evaluate(() => window.deviceTest.recentCalls)
  await nextPoll()
  await nextPoll()
  expect(await reads()).toBe(1)
  await page.evaluate(() => window.deviceTest.notify('测试更新'))
  await nextPoll()
  await expect(page.locator('#timeline')).toContainText('测试更新')
  expect(await reads()).toBe(2)
  await page.click('#refresh')
  await expect.poll(reads).toBeGreaterThan(2)
  await page.evaluate(() => {
    window.deviceTest.historyVersion++
    window.deviceTest.inbox = []
    window.deviceTest.receiver.state = 'permission'
  })
  await nextPoll()
  await expect(page.locator('#timeline')).toContainText('需要通知访问权限')
})

test('notification search renders literal text, recovers after errors and confirms clearing', async ({
  page,
}) => {
  await open(page)
  await page.evaluate(() => {
    window.deviceTest.notify('会议', '<img src=x onerror=alert(1)>')
    window.deviceTest.notify('购物')
  })
  await expect(page.locator('.message')).toHaveCount(2)
  await page.locator('#search').fill('会议')
  await expect(page.locator('.message')).toHaveCount(1)
  await expect(page.locator('#timeline img')).toHaveCount(0)
  await page.locator('.message').click()
  await expect(page.locator('.detail-body')).toHaveText('<img src=x onerror=alert(1)>')
  await page.keyboard.press('Escape')
  await page.evaluate(() => {
    window.deviceTest.error = true
  })
  await expect(page.locator('#timeline')).toContainText('无法读取记录')
  await page.evaluate(() => {
    window.deviceTest.error = false
  })
  await expect(page.locator('.message')).toHaveCount(1)
  await page.locator('#clear').click()
  await expect(page.getByRole('dialog')).toContainText('设备 A')
  await page.getByRole('button', { name: '取消' }).click()
  expect(await page.evaluate(() => window.deviceTest.cleared)).toEqual([])
  await page.locator('#clear').click()
  await page.getByRole('button', { name: '确认清除' }).click()
  expect(await page.evaluate(() => window.deviceTest.cleared)).toEqual(['A'])
  await expect(page.locator('.message')).toHaveCount(0)
})

test('notification match ignores old, redacted and unrelated events', async ({ page }) => {
  await open(page)
  await page.evaluate(() => window.deviceTest.notify('会议旧消息'))
  await page.locator('#test-filter').click()
  await page.getByPlaceholder('标题或正文中的关键词').fill('会议')
  await page.getByRole('button', { name: '开始测试' }).click()
  await expect(page.locator('#dialog .callout')).toContainText('正在等待')
  await page.evaluate(() => {
    window.deviceTest.notify('会议敏感提醒', '', 'app.calendar', true)
    window.deviceTest.notify('购物')
    window.deviceTest.notify('会议新消息')
  })
  await expect(page.locator('#dialog .callout')).toContainText('匹配成功 · 日历 · 会议新消息')
})

test('desktop supports native size, attaches navigation and directs typing only into the selected preview', async ({
  page,
}) => {
  await open(page)
  const display = page.locator('#display')
  await expect(page.locator('#quality')).toHaveValue('1600')
  await page.selectOption('#quality', '0')
  await chooseScreenshots(page)
  await expect(page.locator('#quality')).toHaveValue('0')
  expect(await page.evaluate(() => window.deviceTest.size)).toBe(0)
  for (const focus of [false, true]) {
    if (focus) await page.click('#focus')
    // ResizeObserver may resize the phone between two Playwright round trips.
    // Compare both rectangles from the same layout, including during the switch.
    const { rect, bar, focused } = await display.evaluate((canvas) => ({
      rect: canvas.getBoundingClientRect().toJSON(),
      bar: canvas.parentElement.querySelector('.nav-keys').getBoundingClientRect().toJSON(),
      focused: document.body.classList.contains('focus'),
    }))
    expect(focused).toBe(focus)
    expect(rect.width).toBeGreaterThan(0)
    expect(Math.abs(bar.width - rect.width)).toBeLessThan(1)
    expect(Math.abs(bar.y - rect.bottom)).toBeLessThan(1)
  }
  await display.click()
  await page.keyboard.type('z5')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('Backspace')
  await expect.poll(() => actions(page)).toHaveLength(5)
  expect((await actions(page)).slice(1).map((a) => a.action)).toEqual([
    { op: 'text', text: 'z', paste: false },
    { op: 'text', text: '5', paste: false },
    { op: 'key', key: 'left' },
    { op: 'key', key: 'delete' },
  ])
  await page.keyboard.insertText('测试')
  await expect(page.locator('textarea')).toHaveValue('测试')
  await expect(page.getByRole('checkbox')).toBeChecked()
  await page.keyboard.press('Escape')
  await expect(page.locator('#quality')).toBeDisabled()
  await page.click('#display-settings')
  await page.selectOption('#stream-mode', 'direct')
  await page.selectOption('#quality', '720')
  await expect.poll(() => page.evaluate(() => window.deviceTest.size)).toBe(720)
  await page.click('#pause')
  await page.keyboard.type('ignore')
  expect(await actions(page)).toHaveLength(5)
})

test('desktop sound is opt-in, keeps one output through video changes and releases on pause or device switch', async ({
  page,
}) => {
  await page.addInitScript(() => Object.defineProperty(window, 'AudioDecoder', { value: undefined }))
  await open(page)
  await chooseScreenshots(page)
  const audio = () => page.evaluate(() => window.deviceTest.audio)
  const control = page.locator('#sound')
  await expect(control).toHaveAttribute('data-mode', 'phone')
  expect((await audio()).starts).toHaveLength(0)
  await control.click()
  await expect(control).toHaveAttribute('data-mode', 'playing')
  expect((await audio()).starts[0]).toMatchObject({ serial: 'A', codec: 'raw' })
  await page.click('#display-settings')
  await expect(page.locator('#audio-output')).toHaveValue('remote')
  await expect(page.locator('#audio-info')).toContainText('PCM')
  await page.click('#close-dialog')
  await page.click('#retry-stream')
  await expect(page.locator('#stream-label')).toHaveText('截图模式')
  expect((await audio()).starts).toHaveLength(1)
  expect((await audio()).stops).toHaveLength(0)
  await page.click('#pause')
  await expect.poll(async () => (await audio()).stops.length).toBe(1)
  await page.click('#pause')
  await expect(control).toHaveAttribute('data-mode', 'playing')
  expect((await audio()).starts).toHaveLength(2)
  await page.evaluate(() => {
    window.deviceTest.names = ['B']
  })
  await page.click('#refresh')
  await expect(page.locator('#model')).toHaveText('Phone B')
  await expect(control).toHaveAttribute('data-mode', 'phone')
  const ended = await audio()
  expect(ended.starts).toHaveLength(2)
  expect(ended.stops).toEqual(ended.starts.map(({ serial, id }) => ({ serial, id })))
  await chooseScreenshots(page)
  await expect(control).toHaveAttribute('data-mode', 'phone')
  await page.evaluate(() => {
    window.deviceTest.audio.busy = true
  })
  await page.click('#display-settings')
  await page.selectOption('#audio-output', 'remote')
  await expect(page.locator('#audio-info')).toContainText('另一个窗口')
  await expect(page.locator('#stream-label')).toHaveText('截图模式')
  expect((await audio()).stops).toHaveLength(2)
  await page.evaluate(() => {
    window.deviceTest.audio.busy = false
  })
  await page.click('#audio-retry')
  await expect(control).toHaveAttribute('data-mode', 'playing')
  await page.selectOption('#audio-output', 'phone')
  await expect(control).toHaveAttribute('data-mode', 'phone')
  expect((await audio()).stops.at(-1)).toMatchObject({ serial: 'B' })
})

test('desktop and browser offer the same window and fixed sizes inside display settings', async ({
  page,
}) => {
  await open(page)
  await page.click('#display-settings')
  const options = async (selector) =>
    page.locator(selector + ' option').evaluateAll((items) => items.map((item) => item.value))
  const values = ['0', 'window', '720', '1080', '1600', '1920']
  expect(await options('#quality')).toEqual(values)
  expect(await options('#stream-resolution')).toEqual(values)
  await expect(page.locator('#stream-resolution')).toHaveValue('1600')
  await page.selectOption('#stream-resolution', '1080')
  await expect(page.locator('#quality')).toHaveValue('1080')
  await expect
    .poll(() => page.evaluate(() => window.deviceTest.encoding))
    .toMatchObject({ size: 1080, fps: 60 })
  await chooseScreenshots(page)
  await page.click('#display-settings')
  await expect(page.locator('#stream-resolution')).toBeDisabled()
  await expect(page.locator('#quality')).toBeDisabled()
})

test('desktop keeps local panels reachable when they would shrink a tall or rotated preview', async ({
  page,
}) => {
  await open(page)
  await chooseScreenshots(page)
  const device = page.locator('#toggle-rail')
  const inbox = page.locator('#toggle-inspector')
  const search = page.locator('#search')
  await expect(inbox).toBeHidden()
  await expect(device).toBeHidden()
  await search.fill('模拟搜索')
  await page.setViewportSize({ width: 1200, height: 1920 })
  await expect(inbox).toHaveAttribute('aria-expanded', 'true')
  await expect(search).toBeFocused()
  await inbox.click()
  await expect(search).toBeHidden()
  await expect(page.locator('#resources')).toBeVisible()
  await expect
    .poll(async () => (await page.locator('#display').boundingBox()).height)
    .toBeGreaterThan(1700)
  await page.setViewportSize({ width: 880, height: 1920 })
  await expect(device).toHaveAttribute('aria-expanded', 'false')
  await expect(page.locator('#resources')).toBeHidden()
  await expect.poll(() => page.evaluate(() => window.deviceTest.wantsResources)).toBe(false)
  await expect(page.locator('#about')).toBeInViewport({ ratio: 1 })
  await inbox.click()
  await expect(search).toHaveValue('模拟搜索')
  await expect(search).toBeInViewport({ ratio: 1 })
  await device.click()
  await page.click('#refresh')
  await expect(page.locator('#resources')).toBeVisible()
  await expect(page.locator('#focus')).toBeInViewport({ ratio: 1 })
  await page.click('#focus')
  await expect(page.locator('#notification-panel')).toBeHidden()
  await page.keyboard.press('Escape')
  await expect(page.locator('#notification-panel')).toBeVisible()
  await page.setViewportSize({ width: 1260, height: 830 })
  await expect(inbox).toBeHidden()
  await expect(device).toBeHidden()
  await expect(search).toHaveValue('模拟搜索')
  await expect(page.locator('#device-panel')).toBeVisible()
})

test('English desktop switches in place only on Save, remembers Chinese and resets to English', async ({
  page,
}) => {
  const errors = []
  page.on('pageerror', (e) => errors.push(e.stack))
  await mockVideo(page)
  await open(page, ['A'], 'en')
  async function play() {
    await page.waitForFunction(() => window.testVideo.reader)
    await page.evaluate(() => window.testVideo.start())
    expect(errors).toEqual([])
  }
  await play()
  const language = page.locator('#app-language')
  const html = page.locator('html')
  await expect(html).toHaveAttribute('lang', 'en')
  await expect(page.locator('#stream-label')).toHaveText('USB direct')
  await expect(page.locator('#about')).toHaveAccessibleName('App settings')
  await expect(page.locator('#resources')).toContainText('Memory')
  // Names and message bodies may be identical to translated UI keys or include placeholders.
  await page.evaluate(() => {
    window.deviceTest.notify('App settings', 'Connected · {0} · $& · 日历')
    window.deviceTest.notify('旧的隐藏提示', '', 'app.calendar', true)
  })
  await page.click('#refresh')
  await expect(page.locator('#timeline')).toContainText('Sensitive notification content hidden')
  await expect(page.locator('#timeline')).toContainText('Connected · {0} · $& · 日历')
  const initial = await page.evaluate(() => window.deviceTest.streams)
  await page.click('#about')
  await expect(language).toHaveValue('en')
  await language.selectOption('zh-CN')
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(html).toHaveAttribute('lang', 'en')
  await page.click('#about')
  await expect(language).toHaveValue('en')
  await language.selectOption('zh-CN')
  await page.evaluate(() => (window.deviceTest.rejectSettings = true))
  const save = page.getByRole('button', { name: 'Save settings' })
  await save.click()
  await expect(page.locator('#dialog-error')).toBeVisible()
  await expect(html).toHaveAttribute('lang', 'en')
  await page.evaluate(() => (window.deviceTest.rejectSettings = false))
  await save.click()
  expect(errors).toEqual([])
  await expect(html).toHaveAttribute('lang', 'zh-CN')
  await expect(page.locator('#about')).toHaveAccessibleName('应用设置')
  await expect(page.locator('#timeline')).toContainText('App settings')
  await expect(page.locator('#timeline')).toContainText('Connected · {0} · $& · 日历')
  await expect(page.locator('#timeline')).toContainText('已隐藏敏感通知')
  await expect(page.locator('#timeline')).not.toContainText('旧的隐藏提示')
  await expect(page.locator('#stream-label')).toHaveText('USB 直传')
  await expect(page.locator('#resources')).toContainText('内存')
  await expect(page.locator('#connection-label')).toHaveText('已连接')
  await expect(page.locator('#sync-state')).toHaveText('实时同步中')
  await expect(page.locator('#theme option:checked')).toHaveText('浅色')
  expect(await page.evaluate(() => window.deviceTest.streams)).toBe(initial)
  expect(await page.evaluate(() => window.deviceTest.maintenance)).toEqual([])
  await page.reload()
  await play()
  await expect(page.locator('#stream-label')).toHaveText('USB 直传')
  await page.click('#about')
  await expect(language).toHaveValue('zh-CN')
  await page.getByRole('button', { name: '恢复默认' }).click()
  await expect(language).toHaveValue('en')
  await page.getByRole('button', { name: '保存设置' }).click()
  await expect(page.locator('#stream-label')).toHaveText('USB direct')
  await expect(page.locator('#resources')).toContainText('Memory')
  await page.reload()
  await play()
  await expect(page.locator('#stream-label')).toHaveText('USB direct')
})

test('desktop live timed region taps use one stream command per point without shell commands', async ({
  page,
}) => {
  const inputs = await startTyping(page)
  await page.click('#timed-tap')
  await page.fill('#timed-tap-interval', '10')
  await page.fill('#timed-tap-jitter', '0')
  await page.fill('#timed-tap-count', '40')
  const reads = await page.evaluate(() => window.deviceTest.overviewReads)
  await page.click('#timed-tap-toggle')
  await expect(page.locator('#timed-tap-panel')).toContainText('已完成：40 / 40')
  await expect(page.locator('#timed-tap-speed')).toContainText('平均发送间隔')
  const taps = (await inputs()).filter((e) => e.op === 'tap')
  expect(taps).toHaveLength(40)
  expect(taps.every((tap) => tap.interval_ms === 10)).toBeTruthy()
  expect(await page.evaluate(() => window.deviceTest.overviewReads)).toBe(reads)
  expect(
    taps.every((t, i) => t.seq === i + 1 && t.width === 32 && t.height === 64 && t.x < 32 && t.y < 64),
  ).toBeTruthy()
  expect((await actions(page)).filter((a) => ['tap', 'frame_tap'].includes(a.action.op))).toHaveLength(0)
})

test('desktop timed region taps allow a manual pause or stop to cancel auto-resume', async ({
  page,
}) => {
  const inputs = await startTyping(page)
  const taps = async () => (await inputs()).filter((e) => e.op === 'tap')
  const toggle = page.locator('#timed-tap-toggle')
  await page.click('#timed-tap')
  await page.fill('#timed-tap-interval', '200')
  await page.fill('#timed-tap-jitter', '0')
  await toggle.click()
  await page.locator('#display').click()
  await expect(toggle).toHaveText('保持暂停')
  await expect(page.locator('#timed-tap-panel')).toContainText('空闲 1000 ms 后自动继续')
  await toggle.click()
  await expect(toggle).toHaveText('继续')
  const paused = await taps()
  await page.waitForTimeout(2500)
  expect(await taps()).toEqual(paused)
  await toggle.click()
  await page.locator('#display').click()
  await expect(toggle).toHaveText('保持暂停')
  await page.keyboard.press('Escape')
  const stopped = await taps()
  await page.waitForTimeout(2500)
  expect(await taps()).toEqual(stopped)
  await expect(toggle).toHaveText('开始')
})

test('desktop timed region taps bind to the selected device and finish the finite count', async ({
  page,
}) => {
  await open(page)
  await chooseScreenshots(page)
  const canvas = page.locator('#display')
  await expect(canvas).toBeVisible()
  await page.click('#timed-tap')
  await expect(page.locator('#timed-tap-mode')).toHaveValue('random')
  await expect(page.locator('#timed-tap-speed')).toContainText('截图模式')
  await expect(page.locator('#timed-tap-toggle')).toBeEnabled()
  await page.fill('#timed-tap-interval', '10')
  await page.fill('#timed-tap-jitter', '0')
  await page.selectOption('#timed-tap-mode', 'center')
  await page.fill('#timed-tap-count', '2')
  await page.click('#timed-tap-pick')
  const b = await canvas.boundingBox()
  await page.mouse.move(b.x + b.width * 0.3, b.y + b.height * 0.3)
  await page.mouse.down()
  await page.mouse.move(b.x + b.width * 0.7, b.y + b.height * 0.7)
  await page.mouse.up()
  const reads = await page.evaluate(() => window.deviceTest.overviewReads)
  await page.keyboard.press('Control+d')
  await expect
    .poll(async () => (await actions(page)).filter((a) => a.action.op === 'frame_tap'))
    .toHaveLength(2)
  await expect(page.locator('.timed-tap-summary')).toContainText('1 / 100')
  await page.waitForTimeout(150)
  const taps = (await actions(page)).filter((a) => a.action.op === 'frame_tap')
  expect(await page.evaluate(() => window.deviceTest.overviewReads)).toBe(reads)
  expect(taps).toHaveLength(2)
  expect(
    taps.every(
      (a) =>
        a.serial === 'A' &&
        a.action.width === 360 &&
        a.action.height === 720 &&
        Math.abs(a.action.x - 180) < 3 &&
        Math.abs(a.action.y - 360) < 3,
    ),
  ).toBeTruthy()
  await page.reload()
  await chooseScreenshots(page)
  await expect(canvas).toBeVisible()
  await page.click('#timed-tap')
  await expect(page.locator('#timed-tap-interval')).toHaveValue('10')
  await expect(page.locator('#timed-tap-count')).toHaveValue('2')
  await expect(page.locator('#timed-tap-jitter')).toHaveValue('0')
  await expect(page.locator('#timed-tap-mode')).toHaveValue('center')
  await expect(page.locator('#timed-tap-panel')).toContainText('已恢复上次区域')
  await expect(page.locator('.timed-tap-summary')).toContainText('0 / 100')
  expect((await actions(page)).filter((a) => a.action.op === 'frame_tap')).toEqual([])
})

test('desktop renders live H.264 via Worker OffscreenCanvas while keeping logical touch coordinates', async ({
  page,
}) => {
  await page.addInitScript(() => {
    window.testVideo = { resync: [] }
  })
  await open(page)
  const packets = await avcFixture(page)
  test.skip(!packets, 'The test runner has no H.264 encoder or WebCodecs')
  await page.waitForFunction(() => window.testVideo.reader)
  await page.evaluate(async (packets) => {
    for (const packet of packets) {
      window.testVideo.reader.send(Uint8Array.from(packet))
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
  }, packets)
  await expect(page.locator('#stream-label')).toHaveText('USB 直传')
  await expect(page.locator('#stream-label')).toHaveAttribute('title', /Worker · Offscreen/)
  const surface = page.locator('#phone .offscreen-display')
  await expect(surface).toBeVisible()
  expect(await page.locator('#display').evaluate((c) => [c.width, c.height])).toEqual([1, 1])
  const sample = () =>
    surface.evaluate((c) => {
      const tmp = document.createElement('canvas')
      tmp.width = tmp.height = 1
      const ctx = tmp.getContext('2d')
      ctx.drawImage(c, Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1, 0, 0, 1, 1)
      return Array.from(ctx.getImageData(0, 0, 1, 1).data)
    })
  await expect.poll(async () => (await sample())[1]).toBeGreaterThan(100)
  await page.locator('#display').click()
  await expect
    .poll(() => page.evaluate(() => window.deviceTest.inputs.map(({ event }) => event)))
    .toContainEqual(expect.objectContaining({ action: 'down', width: 128, height: 256 }))
})

test('desktop reuses the active VideoDecoder across same-format encoder refreshes', async ({ page }) => {
  await mockVideo(page)
  await open(page)
  await page.waitForFunction(() => window.testVideo.reader)
  await page.evaluate(() => {
    window.testVideo.start()
  })
  await expect(page.locator('#stream-label')).toHaveText('USB 直传')
  expect(await page.evaluate(() => window.testVideo.configs.length)).toBe(1)
  // Repeat identical session + parameter sets + keyframe.
  await page.evaluate(() => {
    window.testVideo.send(0x80, 0, [])
    window.testVideo.send(0x40, 0, [0, 0, 1, 0x67, 0x64, 0, 0x29, 0, 0, 1, 0x68, 0x8a])
    window.testVideo.send(0x20, 20000)
  })
  await expect.poll(() => page.evaluate(() => window.testVideo.draws.at(-1))).toBe(20000)
  expect(await page.evaluate(() => window.testVideo.configs.length)).toBe(1)
})
