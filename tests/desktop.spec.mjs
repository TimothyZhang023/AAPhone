import { test, expect } from '@playwright/test'

// Only Tauri's IPC boundary is replaced. The actual UI, display settings and event handlers run.
async function open(page, serials = ['A']) {
  await page.addInitScript((names) => {
    window.isTauri = true
    const device = (serial) => ({ serial, model: 'Phone ' + serial, transport: 'usb', state: 'device' })
    const state = (window.deviceTest = {
      names,
      selected: null,
      actions: [],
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
    window.__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      unregisterCallback: () => {},
      async invoke(cmd, params = {}) {
        const selected = state.selected
        const active = selected
          ? (state.names.find((s) => s === selected) ?? null)
          : state.names.length === 1
            ? state.names[0]
            : null
        switch (cmd) {
          case 'status':
            return {
              active,
              minimized: !!state.minimized,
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
              url: 'https://' + params.ip + ':8843',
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
            if (window.disconnectPreview) {
              params.frames.onmessage(new ArrayBuffer(0))
              return
            }
            throw new Error('Test unsupported WebCodecs')
          case 'mirror_stop':
            return
          case 'screen':
            state.snapshots++
            return png
          case 'device_action':
            state.actions.push(params)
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
            return { plugin_files: true, license: 'Test', database: 'test' }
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
  await page.selectOption('#rotation', 'lock')
  await page.check('#force-rotation')
  await page.click('#apply-rotation')
  await expect
    .poll(() => page.evaluate(() => window.deviceTest.rotations))
    .toEqual([
      { serial: 'A', change: {} },
      { serial: 'A', change: { mode: 'lock', force: true } },
    ])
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
  await expect.poll(encoding).toEqual({ size: 0, fps: 60, codec: 'h264', mbps: 0 })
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

test('offline, wireless connection and returning to the selected device', async ({ page }) => {
  await page.setViewportSize({ width: 880, height: 600 })
  await open(page, [])
  await expect(page.locator('#offline')).toBeVisible()
  await expect(page.locator('#capture')).toBeDisabled()
  await page.locator('#offline-connect').click()
  await page.getByRole('button', { name: '192.168.50.2:35511' }).click()
  await page.getByRole('button', { name: '连接', exact: true }).click()
  await expect(page.locator('#serial')).toHaveText('192.168.50.2:35511')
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

test('desktop uses native size, attaches navigation and directs typing only into the selected preview', async ({
  page,
}) => {
  await open(page)
  const display = page.locator('#display')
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
