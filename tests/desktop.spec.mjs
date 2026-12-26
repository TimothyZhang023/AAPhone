import { test, expect } from '@playwright/test'

// Only Tauri's IPC boundary is replaced. The actual UI, display settings and event handlers run.
async function open(page, serials = ['A']) {
  await page.addInitScript((names) => {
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
      panels: [],
      transfers: [],
      maintenance: [],
      preferences: null,
      openedLogs: false,
      defaults: {
        lanPort: 8843,
        adbPort: null,
        logLevel: 'info',
        logSizeMb: 5,
        closeToTray: true,
        startInTray: false,
      },
      resources: {
        cpu_percent: 24,
        cores: 8,
        memory: { used_kib: 5242880, total_kib: 8388608 },
      },
      streams: 0,
      snapshots: 0,
      rotations: [],
      receiver: {
        state: 'live',
        background: { running: true, battery_exempt: true, restricted: false },
      },
      lan: {
        running: false,
        enabled: false,
        networks: [{ ip: '192.168.1.20', prefix: 24 }],
        url: null,
        qr: null,
        fingerprint: 'Test fingerprint',
        model: 'Phone A',
        generated: false,
        sessions: 0,
        problem: null,
      },
      shares: [],
      inbox: [],
      cleared: [],
      error: false,
      notify(title, body = '提醒内容', pkg = 'app.calendar', redacted = false) {
        const id = (this.inbox[0]?.id ?? 0) + 1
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
            return {
              resources: active && params.resources ? state.resources : null,
              active,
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
          case 'lan_enable':
            state.shares.push(params)
            Object.assign(state.lan, {
              running: true,
              enabled: true,
              generated: true,
              sessions: 1,
              url: 'https://' + params.ip + ':' + (state.preferences?.lanPort ?? 8843),
              qr: Array(25 * 25).fill(false),
            })
            return state.lan
          case 'lan_revoke':
            state.lan.sessions = 0
            return state.lan
          case 'lan_disable':
            Object.assign(state.lan, { running: false, enabled: false, sessions: 0 })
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
          case 'mirror_start':
            state.encoding = params.options
            state.fps = params.options.fps
            state.streams++
            state.size = params.options.size
            if (window.testVideo) {
              window.testVideo.channel = params.frames
              return { bitrate: 13500000, fps: params.options.fps }
            }
            if (window.disconnectPreview) {
              params.frames.onmessage(new ArrayBuffer(0))
              return
            }
            throw new Error('Test unsupported WebCodecs')
          case 'mirror_resync':
            window.testVideo.resync.push(params)
            return
          case 'mirror_stop':
            return
          case 'screen':
            state.snapshots++
            return png
          case 'device_action':
            state.actions.push(params)
            return
          case 'blank_display':
            state.panels.push(params.serial)
            return
          case 'recent': {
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
            state.inbox = []
            return 1
          case 'diagnostics':
            return {
              windows: !state.unix,
              plugin_files: !state.noPlugin,
              plugin_dir: 'test/marketplace/plugins/aaphone',
              license: 'Test',
              database: 'test',
            }
          case 'app_settings':
            return {
              preferences: state.preferences ?? state.defaults,
              defaults: state.defaults,
              activeAdbPort: 5037,
              tray: !state.noTray,
              logDir: 'test/logs',
              logProblem: false,
            }
          case 'save_app_settings':
            if (params.preferences.lanPort === 19999)
              throw new Error('无法监听局域网端口 19999，请检查端口占用')
            state.preferences = params.preferences
            return
          case 'open_log_folder':
            state.openedLogs = true
            return
          case 'adb_maintenance':
            state.maintenance.push(params.action)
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
  }, serials)
  await page.goto('/')
  await expect(page.locator('#connection-label')).not.toHaveText('检查设备中')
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
  await expect(page.locator('#theme')).toHaveValue('light')
  expect(await page.evaluate(() => window.deviceTest.preferences)).toBeNull()
  await port.fill('9443')
  await dialog.getByLabel('本机 ADB 服务端口').fill('15037')
  await click('保存设置')
  await expect(dialog).not.toBeVisible()
  expect(await page.evaluate(() => window.deviceTest.preferences)).toEqual({
    lanPort: 9443,
    adbPort: 15037,
    closeToTray: true,
    startInTray: true,
    logLevel: 'debug',
    logSizeMb: 8,
  })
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
  await expect(dialog).toContainText('test/marketplace/plugins/aaphone')
  await expect(dialog).toContainText('aaphone-local')
  await dialog.locator('summary').click()
  await expect(dialog).toContainText('pwsh -File ./scripts/install-plugin.ps1')
})

test('desktop offers recovery without a device and handles missing tray support', async ({ page }) => {
  await open(page, [])
  await page.evaluate(() => {
    window.deviceTest.noTray = true
    window.deviceTest.noPlugin = true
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
  await expect(page.getByText('node ./scripts/install-plugin.mjs')).toBeVisible()
})

test('desktop plays the same H.264 stream via MSE when WebCodecs decoding is unavailable', async ({
  page,
}) => {
  await page.addInitScript(() => {
    window.VideoDecoder = undefined
    window.testVideo = { resync: [] }
  })
  await open(page)
  const available = await page.evaluate(
    async () =>
      !!window.VideoEncoder &&
      !!window.MediaSource &&
      (
        await VideoEncoder.isConfigSupported({
          codec: 'avc1.42001f',
          width: 128,
          height: 256,
          bitrate: 160000,
          framerate: 30,
          avc: { format: 'annexb' },
        })
      ).supported,
  )
  test.skip(!available, 'The test runner has no H.264 encoder or MSE')
  await page.waitForFunction(() => window.testVideo.channel)
  await page.evaluate(async () => {
    const width = 128,
      height = 256
    const send = (flags, data = new Uint8Array(), timestamp = 0) => {
      const raw = new Uint8Array(12 + data.length)
      const view = new DataView(raw.buffer)
      view.setBigUint64(0, BigInt(timestamp))
      raw[0] = flags
      if (flags === 0x80) {
        view.setUint32(4, width)
        view.setUint32(8, height)
      }
      raw.set(data, 12)
      window.testVideo.channel.onmessage(raw.buffer)
    }
    const canvas = new OffscreenCanvas(width, height)
    const context = canvas.getContext('2d')
    let failed
    const encoder = new VideoEncoder({
      output(chunk) {
        const data = new Uint8Array(chunk.byteLength)
        chunk.copyTo(data)
        if (chunk.timestamp === 0) send(0x40, data)
        send(chunk.type === 'key' ? 0x20 : 0, data, chunk.timestamp)
      },
      error(e) {
        failed = e
      },
    })
    encoder.configure({
      codec: 'avc1.42001f',
      width,
      height,
      framerate: 30,
      bitrate: 160000,
      latencyMode: 'realtime',
      avc: { format: 'annexb' },
    })
    send(0x80)
    for (let i = 0; i < 12; i++) {
      context.fillStyle = 'rgb(30,160,' + i * 12 + ')'
      context.fillRect(0, 0, width, height)
      const frame = new VideoFrame(canvas, { timestamp: i * 33333 })
      encoder.encode(frame, { keyFrame: i % 4 === 0 })
      frame.close()
      await new Promise((resolve) => setTimeout(resolve, 26))
    }
    await encoder.flush()
    encoder.close()
    if (failed) throw failed
  })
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
      errors: ['目录 · 仅支持普通文件'],
    }),
  )
  const panel = page.locator('#transfer')
  await expect(panel).toContainText('1 个文件已保存到「下载」 · 已安装 1 个 APK')
  await expect(panel).toContainText('资料 (1).txt')
  await expect(panel).toContainText('仅支持普通文件')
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

test('LAN sharing is opt-in and bound to the chosen device, with hidden credentials and revocation', async ({
  page,
}) => {
  await page.setViewportSize({ width: 880, height: 600 })
  await open(page, [])
  const button = (name) => page.getByRole('button', { name, exact: true })
  await page.locator('#lan').click()
  await expect(button('开启局域网访问')).toBeDisabled()
  await page.keyboard.press('Escape')
  await page.evaluate(() => window.deviceTest.names.push('A'))
  await page.locator('#refresh').click()
  await expect(page.locator('#serial')).toHaveText('A')
  await page.locator('#lan').click()
  await button('开启局域网访问').click()
  await expect(page.locator('.lan-url')).toHaveText('https://192.168.1.20:8843')
  expect(await page.evaluate(() => window.deviceTest.shares)).toEqual([
    { serial: 'A', ip: '192.168.1.20' },
  ])
  await expect(page.locator('.lan-qr')).toBeVisible()
  await expect(page.locator('#lan-live')).toHaveText('1')
  await expect(page.locator('#dialog')).not.toContainText('fake-for-ui-only')
  await button('查看密码').click()
  await expect(page.locator('.lan-secret')).toHaveText('fake-for-ui-only')
  await button('完成').click()
  await expect(page.locator('#dialog')).not.toContainText('fake-for-ui-only')
  await page.locator('#lan').click()
  await button('断开所有浏览器').click()
  await expect(page.locator('#lan-live')).toHaveText('')
  await page.getByText('更改访问密码', { exact: true }).click()
  await page.getByPlaceholder('至少 12 个字符').fill('dummy-password')
  await button('保存新密码').click()
  await expect(page.locator('#dialog-error')).toHaveText('请重复输入同一新密码')
  await page.getByPlaceholder('再次输入新密码').fill('dummy-password')
  await button('保存新密码').click()
  await expect(page.locator('#dialog')).toContainText('正在使用自定义密码')
  await expect(button('查看密码')).toHaveCount(0)
  await page.getByText('更改访问密码', { exact: true }).click()
  await button('生成新密码').click()
  await expect(button('查看密码')).toBeVisible()
  await button('关闭分享').click()
  await expect(button('开启局域网访问')).toBeEnabled()
  await expect(page.locator('#lan-live')).toBeHidden()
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
  await choose('#stream-mode', 'h265')
  await expect(page.locator('#veil')).toContainText('切回 H.264')
  await choose('#bitrate', '8')
  await choose('#fps-limit', '30')
  await page.selectOption('#quality', '1080')
  await expect.poll(encoding).toEqual({ size: 1080, fps: 30, codec: 'h265', mbps: 8 })
  await page.click('#display-settings')
  await expect(page.locator('#bitrate option').first()).toHaveText('自动 · 6 Mbps')
  await expect(page.locator('#bitrate')).toHaveValue('8')
  await page.selectOption('#stream-mode', 'direct')
  await expect.poll(encoding).toEqual({ size: 1080, fps: 30, codec: 'h264', mbps: 8 })
  expect(await page.evaluate(() => window.deviceTest.snapshots)).toBe(0)
})

test('desktop keeps the newest frame, recovers from backlog and retries hardware errors', async ({
  page,
}) => {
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
        video.channel.onmessage(packet.buffer)
      },
      start() {
        video.send(0x80)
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
  await open(page)
  await page.waitForFunction(() => window.testVideo.channel)
  await page.evaluate(() => {
    const video = window.testVideo
    video.start()
    video.decoder.decodeQueueSize = 1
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
  await page.waitForFunction(() => window.deviceTest.streams === 2)
  await page.evaluate(() => window.testVideo.start())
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
  expect(await actions(page)).toEqual([])
  expect(await panels()).toEqual(['B'])
  await page.click('#devices')
  await page.locator('.choice').filter({ hasText: 'Phone A' }).click()
  const wake = { serial: 'A', action: { op: 'key', key: 'wake' } }
  await expect.poll(() => actions(page)).toEqual([wake])
  await page.evaluate(() => {
    window.deviceTest.names = ['B']
  })
  await page.click('#refresh')
  await expect(page.locator('#connection-label')).toHaveText('等待重连')
  await page.evaluate(() => window.deviceTest.names.push('A'))
  await page.click('#refresh')
  await expect.poll(() => actions(page)).toEqual([wake, wake])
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
  expect(tap.action.op).toBe('tap')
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
