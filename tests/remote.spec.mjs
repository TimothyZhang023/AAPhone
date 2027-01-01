import { test, expect } from '@playwright/test'
import { avcFixture } from './avc-fixture.mjs'
import { hevcFixture } from './hevc-fixture.mjs'
import { fileURLToPath } from 'node:url'
import { readdirSync, readFileSync } from 'node:fs'

const origin = 'https://remote.invalid:8843'
// Static files only, with the same public directory as the embedded site.
const assets = new Map([
  ['/', 'remote/index.html'],
  ['/icon.png', 'src-tauri/icons/icon.png'],
  ['/app.webmanifest', 'remote/app.webmanifest'],
])
for (const name of readdirSync(new URL('../remote/', import.meta.url))) {
  if (/^[a-z0-9-]+\.(mjs|css)$/.test(name)) assets.set('/' + name, 'remote/' + name)
}

// Static page, mocked network boundary. Never connect to an ADB server, real LAN or phone here.
async function fixture(
  page,
  {
    language = 'zh-CN',
    live = false,
    acknowledgeTaps = true,
    hevc = false,
    avc = false,
    publicUdp = false,
    audio,
    nativeFullscreen = false,
    autofill = false,
  } = {},
) {
  if (language === 'zh-CN')
    await page.addInitScript(() => {
      if (!localStorage.getItem('aaphone.language')) localStorage.setItem('aaphone.language', 'zh-CN')
    })
  const actions = []
  const events = []
  const streams = []
  if (!audio) await page.addInitScript(() => localStorage.setItem('aaphone.audioOutput', 'phone'))
  await page.routeWebSocket('wss://remote.invalid:8843/api/audio**', audio || ((ws) => ws.close()))
  const requests = {
    screenshots: 0,
    resources: 0,
    overviews: 0,
    streams: [],
    credentials: [],
    rotations: [],
    sync: 0,
  }
  let active
  let videoSocket
  const sendFormat = async (width, height, beforeKey) => {
    const { csd, frame } = hevcFixture({ width, height })
    const session = Buffer.alloc(12)
    session[0] = 0x80
    session.writeUInt32BE(width, 4)
    session.writeUInt32BE(height, 8)
    videoSocket.send(session)
    if (beforeKey) await beforeKey()
    for (const [flag, nal] of [
      [0x40, csd],
      [0x20, frame],
    ]) {
      const header = Buffer.alloc(12)
      header[0] = flag
      header.writeUInt32BE(nal.length, 8)
      videoSocket.send(Buffer.concat([header, nal]))
    }
  }
  const jpeg = async (width, height, color = '#306657') => {
    const bytes = await page.evaluate(
      ([width, height, color]) => {
        const c = document.createElement('canvas')
        c.width = width
        c.height = height
        const g = c.getContext('2d')
        g.fillStyle = color
        g.fillRect(0, 0, width, height)
        return c.toDataURL('image/jpeg').split(',')[1]
      },
      [width, height, color],
    )
    return Buffer.from(bytes, 'base64')
  }
  // The page can replace a stream before displaying its first frame. Keep
  // socket callbacks independent of the next stream and of page teardown.
  const previews = new Map()
  if (live) {
    for (const height of [720, 1080, 1600, 1920, 2400])
      previews.set(height, await jpeg(Math.round(height * 0.45), height))
  }
  const video = async (width, height, color) => {
    active.send(await jpeg(width, height, color))
    await expect
      .poll(() => page.locator('#display').evaluate((c) => [c.width, c.height]))
      .toEqual([width, height])
  }
  let loggedIn = false,
    online = true
  const frame = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 480
    canvas.height = 1080
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#306657'
    ctx.fillRect(0, 0, 480, 1080)
    return canvas.toDataURL().split(',')[1]
  })
  await page.route(origin + '/**', async (route) => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    const asset = assets.get(path)
    if (asset) return route.fulfill({ path: fileURLToPath(new URL('../' + asset, import.meta.url)) })
    if (req.headers()['x-aaphone'] !== '1') return route.fulfill({ status: 403 })
    if (autofill && path === '/api/status') {
      // A password manager may fill the input before the first status response.
      autofill = false
      await page.locator('#password').evaluate((input) => {
        input.value = 'test-fixture'
      })
    }
    if (path === '/api/login') {
      const credentials = req.postDataJSON()
      expect(Object.keys(credentials).sort()).toEqual(['password', 'remember'])
      requests.credentials.push(credentials.remember)
      loggedIn = credentials.password === 'test-fixture'
      return route.fulfill({ status: loggedIn ? 204 : 401 })
    }
    if (!loggedIn) return route.fulfill({ status: 401 })
    if (path === '/api/status') {
      const monitor = new URL(req.url()).searchParams.get('resources') === 'true'
      if (monitor) requests.resources++
      const overview = new URL(req.url()).searchParams.get('overview') === 'true'
      if (overview) requests.overviews++
      return route.fulfill({
        json: {
          model: 'Android 本地测试设备',
          publicUdp,
          transport: online ? 'usb' : null,
          overview:
            overview && online
              ? { android: '15', width: 1080, height: 2400, battery: 52, charging: true }
              : null,
          online,
          resources:
            monitor && online
              ? { cpu_percent: 37, cores: 8, memory: { used_kib: 5242880, total_kib: 8388608 } }
              : null,
        },
      })
    }
    if (path === '/api/frame') {
      requests.screenshots++
      return route.fulfill({ contentType: 'image/png', body: Buffer.from(frame, 'base64') })
    }
    if (path === '/api/rotation') {
      const change = req.postDataJSON()
      requests.rotations.push(change)
      return route.fulfill({
        json: { mode: change.mode || 'portrait', actual: 'portrait', forced: change.force ?? false },
      })
    }
    if (path === '/api/input') {
      actions.push(req.postDataJSON())
      return route.fulfill({ status: 204 })
    }
    if (path === '/api/logout') loggedIn = false
    return route.fulfill({ status: path === '/api/logout' ? 204 : 404 })
  })
  await page.routeWebSocket('wss://remote.invalid:8843/api/stream**', async (ws) => {
    const params = new URL(ws.url()).searchParams
    requests.streams.push(Object.fromEntries(params))
    if (params.get('transport') === 'stun') {
      ws.onMessage((raw) => {
        if (typeof raw === 'string' && raw.startsWith('v=0')) {
          requests.publicOffer = raw
          ws.send('rtc-timeout')
        }
      })
      return
    }
    ws.onMessage((raw) => {
      if (raw === 'keepalive' || /^paint:\d+$/.test(raw)) return
      if (raw === 'sync') {
        requests.sync++
        return
      }
      const event = JSON.parse(raw)
      if (event.op !== 'prepare') events.push(event)
      if (event.op === 'tap' && acknowledgeTaps) ws.send(JSON.stringify({ tap: event.seq, ok: true }))
    })
    if (avc) {
      videoSocket = ws
      return
    }
    const size = Number(params.get('size'))
    if (hevc && params.get('codec') === 'h265') {
      videoSocket = ws
      const [width, height] = size === 1080 ? [480, 1072] : [1072, 2400]
      await sendFormat(width, height)
      return
    }
    if (!live || params.get('jpeg') !== '1') return ws.send('unavailable')
    streams.push(params.get('size'))
    active = ws
    ws.send(previews.get(size || 2400))
  })
  if (!nativeFullscreen)
    await page.addInitScript(() => {
      Object.defineProperty(document.documentElement || Element.prototype, 'requestFullscreen', {
        value: undefined,
      })
      Object.defineProperty(Element.prototype, 'webkitRequestFullscreen', { value: undefined })
    })
  await page.goto(origin)
  await expect(page.locator('#login')).toBeVisible()
  const login = async (select = true) => {
    await page.fill('#password', 'test-fixture')
    await page.click('#connect')
    await expect(page.locator('#remote')).toBeVisible()
    if (select) {
      await page.click('#more')
      await page.selectOption('#stream-mode', live ? 'jpeg' : 'still')
      await page.click('#tools [data-close]')
    }
  }
  return {
    requests,
    actions,
    events,
    streams,
    video,
    sendFormat,
    sendVideo: (data) => videoSocket.send(data),
    tapReply: (seq, ok) => active.send(JSON.stringify({ tap: seq, ok })),
    login,
    revoke: () => {
      loggedIn = false
    },
    setOnline: (v) => {
      online = v
    },
  }
}

test('theme text fits between the icon and a single arrow in both languages', async ({ page }) => {
  const { login } = await fixture(page)
  async function check(selector) {
    const menu = page.locator(selector)
    await expect(menu).toBeVisible()
    await expect(menu).toHaveCSS('appearance', 'none')
    const layout = await menu.evaluate((select) => {
      const style = getComputedStyle(select)
      const icon = getComputedStyle(select.parentElement, '::before')
      const arrow = getComputedStyle(select.parentElement, '::after')
      const ctx = document.createElement('canvas').getContext('2d')
      ctx.font = style.fontSize + ' ' + style.fontFamily
      const text = Math.max(
        ...Array.from(select.options, (option) => ctx.measureText(option.text).width),
      )
      const left = parseFloat(style.paddingLeft),
        right = parseFloat(style.paddingRight)
      return {
        iconGap: icon.display === 'none' ? left : left - parseFloat(icon.left) - parseFloat(icon.width),
        arrow: arrow.content,
        arrowGap: right - parseFloat(arrow.right) - parseFloat(arrow.width),
        extra: select.clientWidth - left - right - text,
      }
    })
    expect(layout.iconGap).toBeGreaterThanOrEqual(4)
    expect(layout.arrow).not.toBe('none')
    expect(layout.arrowGap).toBeGreaterThanOrEqual(4)
    expect(layout.extra).toBeGreaterThanOrEqual(-1)
  }
  for (const language of ['en', 'zh-CN']) {
    await page.selectOption('#login-language', language)
    for (const width of [320, 375, 1260]) {
      await page.setViewportSize({ width, height: 800 })
      await check('#login-theme')
    }
  }
  await login()
  await check('#toolbar-theme')
  await page.setViewportSize({ width: 320, height: 740 })
  await page.click('#more')
  await check('#theme')
})

test('the login card fits portrait and landscape without a display setting', async ({ page }) => {
  const { actions, requests } = await fixture(page)
  await expect(page.locator('#login-form select')).toHaveCount(2)
  await expect(page.locator('#login-language')).toHaveValue('zh-CN')
  await expect(page.locator('#login-theme')).toBeVisible()
  await expect(page.locator('#login-form')).not.toContainText('连接时手机屏幕')
  for (const [width, height] of [
    [320, 568],
    [390, 844],
    [568, 320],
    [844, 390],
  ]) {
    await page.setViewportSize({ width, height })
    await expect(page.locator('#connect')).toBeInViewport({ ratio: 1 })
    await expect(page.locator('#password')).toBeInViewport({ ratio: 1 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
  }
  expect(actions).toEqual([])
  expect(requests.streams).toEqual([])
})

test('mobile password autofill survives the initial session check and clears on logout', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const { requests } = await fixture(page, { autofill: true })
  const password = page.locator('#password')
  await expect(password).toHaveValue('test-fixture')
  const form = page.locator('#login-form')
  await expect(form).toHaveAttribute('method', 'post')
  await expect(form).toHaveAttribute('action', '/api/login')
  await expect(form.locator('input[autocomplete="username"]')).toHaveValue('AAPhone')
  await expect(password).toHaveAttribute('autocomplete', 'current-password')
  await expect(page.locator('#remember')).not.toBeChecked()
  await page.check('#remember')
  await password.press('Enter')
  await expect(page.locator('#remote')).toBeVisible()
  await expect(form).toHaveCount(0)
  expect(requests.credentials).toEqual([true])
  expect(
    await page.evaluate(() =>
      [location.href, ...Object.values(localStorage), ...Object.values(sessionStorage)].some((value) =>
        value.includes('test-fixture'),
      ),
    ),
  ).toBe(false)

  // A valid session bypasses the form entirely and never resubmits credentials.
  await page.reload()
  await expect(page.locator('#remote')).toBeVisible()
  await expect(form).toHaveCount(0)
  expect(requests.credentials).toEqual([true])
  await page.click('#more')
  await page.click('#logout')
  await expect(password).toBeVisible()
  await expect(password).toHaveValue('')
  await expect(password).toHaveAttribute('type', 'password')
  await expect(page.locator('#remember')).not.toBeChecked()
})

test('switching apps masks the password and leaving the page clears it', async ({ page }) => {
  const { requests } = await fixture(page)
  const password = page.locator('#password')
  await password.fill('test-fixture')
  await page.click('#show-password')
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
    delete document.hidden
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect(password).toHaveAttribute('type', 'password')
  await expect(password).toHaveValue('test-fixture')
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')))
  await expect(password).toHaveValue('')
  expect(requests.credentials).toEqual([])
})

test('password stays masked and editable on failed login without changing the session choice', async ({
  page,
}) => {
  const { requests } = await fixture(page)
  const password = page.locator('#password')
  await page.check('#remember')
  await password.fill('test-fixture')
  await page.click('#show-password')
  await expect(password).toHaveAttribute('type', 'text')
  await page.route(origin + '/api/login', (route) => route.abort(), { times: 1 })
  await page.click('#connect')
  await expect(page.locator('#error')).toContainText('连接中断')
  await expect(password).toHaveAttribute('type', 'password')
  await expect(password).toHaveValue('test-fixture')
  await expect(page.locator('#remember')).toBeChecked()
  await password.fill('typo')
  await page.click('#connect')
  await expect(page.locator('#error')).toContainText('密码不正确')
  await page.selectOption('#login-language', 'en')
  await expect(page.locator('#error')).toHaveText('Incorrect password. Try again.')
  await page.selectOption('#login-language', 'zh-CN')
  await expect(page.locator('#error')).toContainText('密码不正确')
  await expect(password).toHaveValue('typo')
  await expect(page.locator('#remember')).toBeChecked()

  await page.uncheck('#remember')
  await password.fill('test-fixture')
  await page.click('#connect')
  await expect(page.locator('#remote')).toBeVisible()
  await page.click('#more')
  await page.click('#logout')
  await expect(password).toHaveValue('')
  await expect(page.locator('#error')).toBeHidden()
  expect(requests.credentials).toEqual([true, false])
})

test('web theme follows the system, persists and leaves active video and shortcuts usable', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'light' })
  const { login, video, actions, streams } = await fixture(page, { live: true })
  const root = page.locator('html')
  await expect(root).toHaveCSS('color-scheme', 'dark')
  await page.selectOption('#login-theme', 'light')
  await page.reload()
  await expect(page.locator('#login-theme')).toHaveValue('light')
  await expect(root).toHaveCSS('color-scheme', 'light')
  await login()
  await video(1080, 2400)
  const count = streams.length
  await expect(page.locator('#quick')).toBeVisible()
  const rect = await page.locator('#display').boundingBox()
  // Both PC clients use the same 58px header, 48px stage tools and 54px frame allowance.
  expect(rect.height).toBe(830 - 58 - 48 - 54)
  const nav = await page.locator('.nav-keys').boundingBox()
  expect(nav.width).toBe(rect.width)
  expect(nav.y).toBeCloseTo(rect.y + rect.height, 0)
  expect(rect.x).toBeGreaterThan((await page.locator('#quick').boundingBox()).width)
  await page.selectOption('#toolbar-theme', 'auto')
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(root).toHaveAttribute('data-theme', 'dark')
  await page.click('#more')
  await expect(page.locator('#theme')).toHaveValue('auto')
  await page.selectOption('#theme', 'light')
  await expect(page.locator('#toolbar-theme')).toHaveValue('light')
  await expect(root).toHaveAttribute('data-theme', 'light')
  await page.click('#tools [data-close]')
  expect(streams).toHaveLength(count)
  await page.click('[data-shortcut="volume_down"]')
  await expect.poll(() => actions).toEqual([{ op: 'key', key: 'volume_down' }])
  await video(2400, 1080)
  await expect(page.locator('#quick')).toBeHidden()
  await expect(page.locator('#appbar #compact-device')).toContainText('Android 本地测试设备')
  await page.click('#toggle-rail')
  await expect(page.locator('#quick')).toBeVisible()
  await page.click('#toggle-inspector')
  await expect(page.locator('#dock #resolution')).toBeVisible()
  await page.click('#toggle-rail')
  await expect(page.locator('#quick')).toBeHidden()
  await expect(page.locator('#dock #resolution')).toBeVisible()
  await video(1080, 2400)
  await expect(page.locator('#toggle-inspector')).toBeHidden()
  await expect(page.locator('#toggle-rail')).toBeHidden()
  await page.click('#fullscreen')
  await expect(page.locator('#quick')).toBeHidden()
  await page.click('#leave')
  await expect(page.locator('#quick')).toBeVisible()
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(page.locator('#quick')).toBeHidden()
  await page.click('#more')
  await expect(page.locator('#theme')).toBeVisible()
})

test('remote resources only poll while the authenticated sidebar is visible', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const { login, video, requests } = await fixture(page, { live: true })
  await login()
  await video(1080, 2400)
  expect(requests.resources).toBe(0)
  await page.setViewportSize({ width: 1240, height: 850 })
  const panel = page.locator('#resources')
  await expect(panel).toContainText('37%')
  await expect(panel).toContainText('5.0 / 8.0 GiB')
  await expect(panel.locator('progress')).toHaveCount(2)
  await page.click('#fullscreen')
  await expect(panel).toBeHidden()
  const count = requests.resources
  await page.waitForTimeout(2150)
  expect(requests.resources).toBe(count)
  await page.click('#leave')
  await expect.poll(() => requests.resources).toBeGreaterThan(count)
  await expect(panel).toBeVisible()
})

test('panel control requires a connected phone and survives video changes until logout', async ({
  page,
}) => {
  const panels = []
  await page.routeWebSocket('wss://remote.invalid:8843/api/display-off', (ws) => {
    const index = panels.push('open') - 1
    ws.onClose(() => {
      panels[index] = 'closed'
    })
    ws.send('ready')
  })
  const { login, actions, setOnline } = await fixture(page, { live: true })
  await expect(page.locator('#login-form')).not.toContainText('连接时手机屏幕')
  setOnline(false)
  await login(false)
  await expect(page.locator('#state')).toHaveText('等待重连')
  expect(panels).toEqual([])
  await page.click('#more')
  await expect(page.locator('#connect-screen')).toHaveValue('keep')
  await page.selectOption('#connect-screen', 'off')
  expect(panels).toEqual([])
  setOnline(true)
  await page.selectOption('#stream-mode', 'jpeg')
  await expect(page.locator('#display')).toBeVisible()
  await expect.poll(() => panels).toEqual(['open'])
  await page.selectOption('#fps-limit', '30')
  await expect(page.locator('#display')).toBeVisible()
  await page.selectOption('#connect-screen', 'wake')
  expect(actions).toEqual([])
  expect(panels).toEqual(['open'])
  await page.click('#logout')
  await expect.poll(() => panels).toEqual(['closed'])
  await page.reload()
  await expect(page.locator('#login-form')).not.toContainText('连接时手机屏幕')
  await login()
  await expect(page.locator('#connect-screen')).toHaveValue('wake')
  await expect(page.locator('#display')).toBeVisible()
  await expect.poll(() => actions).toEqual([{ op: 'key', key: 'wake' }])
  expect(panels).toEqual(['closed'])
})

test('panel-only mode can be cancelled with wake without changing the saved preference', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 568 })
  let opened = 0
  let released = false
  await page.routeWebSocket('wss://remote.invalid:8843/api/display-off', (ws) => {
    opened++
    ws.onClose(() => {
      released = true
    })
    ws.send('ready')
  })
  await page.addInitScript(() => localStorage.setItem('aaphone.screenOnConnect', 'off'))
  const { login, actions } = await fixture(page, { live: true })
  expect(opened).toBe(0)
  await login()
  await expect(page.locator('#display')).toBeVisible()
  await page.click('#more')
  await page.click('#sections [data-section=device]')
  await expect(page.locator('#connect-screen')).toHaveValue('off')
  await expect(page.locator('#connect-screen')).toBeVisible()
  expect((await page.locator('#connect-screen').boundingBox()).width).toBeGreaterThan(145)
  await page.click('[data-key="wake"]')
  await expect.poll(() => released).toBe(true)
  await page.click('#more')
  await expect(page.locator('#connect-screen')).toHaveValue('off')
  await page.click('#retry')
  await expect(page.locator('#display')).toBeVisible()
  expect(opened).toBe(1)
  expect(actions).toEqual([{ op: 'key', key: 'wake' }])
})

// Exercise server rejection independently of browser codec availability.
// The server returns "unavailable" before the first encoded packet arrives.
async function unavailableDirectStream(page) {
  await page.addInitScript(() => {
    window.VideoDecoder ??= class {}
  })
  return fixture(page, { live: true })
}

test('direct mode never selects a conversion or screenshot after a failure or retry', async ({
  page,
}) => {
  const { login, requests } = await unavailableDirectStream(page)
  await expect(page.locator('#remember')).not.toBeChecked()
  await page.check('#remember')
  await login(false)
  await expect(page.locator('#recovery')).toBeVisible()
  await expect(page.locator('#display')).toBeHidden()
  await page.click('#try-again')
  await expect(page.locator('#recovery')).toBeVisible()
  expect(requests.credentials).toEqual([true])
  expect(requests.screenshots).toBe(0)
  expect(requests.streams).toEqual(Array(2).fill({ size: '0', fps: '60' }))
  await page.click('#open-settings')
  await expect(page.locator('#stream-mode')).toHaveValue('direct')
  await expect(page.locator('#stream-mode option')).toHaveText([
    'H.264 直传',
    'H.265 直传',
    'JPEG 兼容模式',
    '截图模式',
  ])
  await expect(page.locator('#rotation')).toHaveValue('portrait')
  await expect(page.locator('#apply-rotation')).toHaveText('应用')
  await page.selectOption('#rotation', 'landscape')
  await page.check('#force-rotation')
  await page.click('#apply-rotation')
  await expect(page.locator('#rotation-status')).toContainText('已锁定横屏')
  await page.selectOption('#rotation', 'auto')
  await expect(page.locator('#force-rotation')).toBeDisabled()
  await page.click('#apply-rotation')
  await expect(page.locator('#rotation-status')).toContainText('自动旋转')
  await expect(page.locator('#apply-rotation')).toHaveText('应用')
  expect(requests.rotations).toEqual([
    {},
    { mode: 'landscape', force: true },
    { mode: 'auto', force: false },
  ])
  await page.selectOption('#fps-limit', '30')
  await expect(page.locator('#recovery')).toBeVisible()
  expect(requests.streams.at(-1)).toEqual({ size: '0', fps: '30' })
  await expect(page.locator('#tools')).toBeVisible()
  await page.selectOption('#stream-mode', 'jpeg')
  await page.click('#tools [data-close]')
  await expect(page.locator('#display')).toBeVisible()
  await expect(page.locator('#fps')).toHaveText(/^[0-9]+ FPS$/)
  expect(requests.streams.at(-1)).toEqual({ size: '0', fps: '30', jpeg: '1', ack: 'paint' })
  await page.reload()
  await expect(page.locator('#display')).toBeVisible()
  expect(requests.streams.at(-1)).toEqual({ size: '0', fps: '30', jpeg: '1', ack: 'paint' })
  expect(requests.screenshots).toBe(0)
})

test('resolution and bitrate stay together in settings and sync with the full-screen shortcut', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 560 })
  const { login, requests } = await unavailableDirectStream(page)
  await login(false)
  await expect(page.locator('#recovery')).toBeVisible()
  await page.click('#open-settings')
  const panel = page.getByRole('dialog', { name: '设置与控制' })
  const resolution = panel.getByLabel('分辨率', { exact: true })
  const bitrate = panel.getByLabel('目标码率')
  const done = panel.getByRole('button', { name: '完成' })
  for (const field of [resolution, bitrate]) {
    await expect(field).toBeInViewport({ ratio: 1 })
    await expect(field).toBeEnabled()
  }
  await expect(resolution.locator('option')).toHaveText([
    '原画',
    '随窗口',
    '最长边 720 px',
    '最长边 1080 px',
    '最长边 1600 px',
    '最长边 1920 px',
  ])
  await resolution.selectOption('1600')
  await expect.poll(() => requests.streams.at(-1)).toEqual({ size: '1600', fps: '60' })
  await expect(page.locator('#bitrate option:checked')).toHaveText('自动 · 13.5 Mbps')
  await bitrate.selectOption('8')
  await expect.poll(() => requests.streams.at(-1)).toEqual({ size: '1600', fps: '60', mbps: '8' })
  await done.click()
  await expect(page.locator('#quality')).toHaveValue('1600')
  await page.click('#fullscreen')
  await page.selectOption('#quality', '720')
  await expect.poll(() => requests.streams.at(-1)).toEqual({ size: '720', fps: '60', mbps: '8' })
  await page.setViewportSize({ width: 844, height: 390 })
  await page.click('#more')
  await expect(resolution).toHaveValue('720')
  await expect(bitrate).toHaveValue('8')
  await expect(resolution).toBeInViewport({ ratio: 1 })
  await expect(bitrate).toBeInViewport({ ratio: 1 })
  await bitrate.selectOption('0')
  await expect.poll(() => requests.streams.at(-1)).toEqual({ size: '720', fps: '60' })
  await expect(page.locator('#bitrate option:checked')).toHaveText('自动 · 4.5 Mbps')
  await expect(page.locator('#mode-info')).toContainText('自动码率最低 4 Mbps')
  for (const fps of ['15', '30']) {
    await page.selectOption('#fps-limit', fps)
    await expect.poll(() => requests.streams.at(-1)).toEqual({ size: '720', fps })
    await expect(page.locator('#bitrate option:checked')).toHaveText('自动 · 4 Mbps')
  }
  await bitrate.selectOption('2')
  await expect.poll(() => requests.streams.at(-1)).toEqual({ size: '720', fps: '30', mbps: '2' })
  await expect(page.locator('#mode-info')).not.toContainText('自动码率最低')
  await expect(page.locator('#bitrate option:checked')).toHaveText('2 Mbps')
  await bitrate.selectOption('0')
  await page.selectOption('#fps-limit', '60')
  await page.selectOption('#stream-mode', 'jpeg')
  await expect(bitrate).toBeDisabled()
  await resolution.selectOption('1080')
  await expect(page.locator('#stream-details')).toHaveText('JPEG · 486 × 1080')
  expect(requests.streams.at(-1)).toEqual({ size: '1080', fps: '60', jpeg: '1', ack: 'paint' })
  await page.selectOption('#stream-mode', 'still')
  await expect(resolution).toBeDisabled()
  await expect(page.locator('#quality')).toBeDisabled()
  await expect(page.locator('#mode-info')).toContainText('原始尺寸')
  await page.selectOption('#stream-mode', 'direct')
  await expect(resolution).toBeEnabled()
  await expect(bitrate).toBeEnabled()
  await expect.poll(() => requests.streams.at(-1)).toEqual({ size: '1080', fps: '60' })
  await page.locator('#logout').scrollIntoViewIfNeeded()
  await expect(done).toBeInViewport({ ratio: 1 })
  await done.click()
  await expect(page.locator('#quality')).toHaveValue('1080')
  await expect(page.locator('#leave')).toBeVisible()
})

test('HEVC uses the selected codec and bitrate and maps the entire aligned picture', async ({
  page,
}) => {
  await page.addInitScript(() => {
    // Substitute only the decode step. Feed the real packet parser, WebCodecs
    // chunks and input mapper with a synthetic, hardware-aligned session.
    window.VideoDecoder = class {
      constructor({ output }) {
        this.output = output
      }
      configure(config) {
        this.config = config
        window.lastConfig = config
      }
      decode(chunk) {
        const payload = new Uint8Array(chunk.byteLength)
        chunk.copyTo(payload)
        window.keyData = Array.from(payload)
        const c = document.createElement('canvas')
        c.width = this.config.codedWidth
        c.height = this.config.codedHeight
        this.output(new VideoFrame(c, { timestamp: chunk.timestamp }))
      }
      close() {
        this.state = 'closed'
      }
    }
  })
  const { login, requests, events } = await fixture(page, { hevc: true })
  await login(false)
  await expect(page.locator('#recovery')).toBeVisible()
  const choose = async (selector, value) => {
    await page.click('#more')
    await page.selectOption(selector, value)
    await page.click('#tools [data-close]')
    await expect(page.locator('#display')).toBeVisible()
  }
  await choose('#stream-mode', 'h265')
  await expect(page.locator('#dimensions')).toHaveText('1072 × 2400')
  const { csd, frame } = hevcFixture()
  expect(await page.evaluate(() => window.lastConfig)).toMatchObject({
    codec: 'hvc1.1.6.L153.B0',
    codedWidth: 1072,
    codedHeight: 2400,
  })
  expect(await page.evaluate(() => window.keyData)).toEqual([...csd, ...frame])
  await page.click('#more')
  await expect(page.locator('#bitrate option:checked')).toHaveText('自动 · 24 Mbps')
  await expect(page.locator('#stream-details')).toContainText('1072 × 2400')
  await page.selectOption('#resolution', '1080')
  await expect(page.locator('#stream-details')).toHaveText('H.265 · 480 × 1072 · 目标 9 Mbps')
  await expect(page.locator('#bitrate option:checked')).toHaveText('自动 · 9 Mbps')
  expect(requests.streams.at(-1)).toEqual({ size: '1080', fps: '60', codec: 'h265' })
  await page.selectOption('#bitrate', '8')
  await expect(page.locator('#state')).toHaveAttribute('title', /目标 8 Mbps/)
  await expect(page.locator('#stream-details')).toHaveText('H.265 · 480 × 1072 · 目标 8 Mbps')
  await page.selectOption('#fps-limit', '30')
  await expect(page.locator('#display')).toBeVisible()
  expect(requests.streams.at(-1)).toEqual({ size: '1080', fps: '30', codec: 'h265', mbps: '8' })
  await page.selectOption('#resolution', '0')
  await expect(page.locator('#stream-details')).toHaveText('H.265 · 1072 × 2400 · 目标 8 Mbps')
  await page.click('#tools [data-close]')
  await page.click('#fullscreen')
  for (const [size, w, h] of [
    ['1080', 480, 1072],
    ['0', 1072, 2400],
  ]) {
    await page.selectOption('#quality', size)
    await expect(page.locator('#resolution')).toHaveValue(size)
    await expect(page.locator('#dimensions')).toHaveText(w + ' × ' + h)
    expect(requests.streams.at(-1)).toEqual({ size, fps: '30', codec: 'h265', mbps: '8' })
    const { rect } = await assertLayout(page)
    for (const [px, py] of [
      [0.01, 0.01],
      [0.99, 0.01],
      [0.01, 0.99],
      [0.99, 0.99],
    ]) {
      const start = events.length
      await page.mouse.click(rect.x + rect.width * px, rect.y + rect.height * py)
      await expect.poll(() => events.length).toBe(start + 2)
      expect(events[start]).toMatchObject({ action: 'down', width: w, height: h })
      expect(Math.abs(events[start].x / w - px) * rect.width).toBeLessThan(1.5)
      expect(Math.abs(events[start].y / h - py) * rect.height).toBeLessThan(1.5)
    }
  }
  await choose('#bitrate', '0')
  expect(requests.streams.at(-1)).toEqual({ size: '0', fps: '30', codec: 'h265' })
  await choose('#resolution', '720')
  await expect(page.locator('#stream-details')).toContainText('目标 4 Mbps')
  await choose('#bitrate', '2')
  await expect(page.locator('#stream-details')).toContainText('目标 2 Mbps')
  expect(requests.screenshots).toBe(0)
})

test('temporary downscaling requires explicit consent and cannot override fixed choices', async ({
  page,
}) => {
  const { login, requests } = await unavailableDirectStream(page)
  await login(false)
  await expect(page.locator('#recovery')).toBeVisible()
  await page.click('#open-settings')
  const option = page.getByLabel('弱网时允许降低分辨率')
  await expect(option).not.toBeChecked()
  await option.check()
  await expect.poll(() => requests.streams.at(-1)).toEqual({ size: '0', fps: '60', adaptive: '1' })
  await page.selectOption('#stream-mode', 'h265')
  await expect
    .poll(() => requests.streams.at(-1))
    .toEqual({ size: '0', fps: '60', codec: 'h265', adaptive: '1' })
  await page.selectOption('#bitrate', '8')
  await expect(option).toBeHidden()
  await expect
    .poll(() => requests.streams.at(-1))
    .toEqual({ size: '0', fps: '60', codec: 'h265', mbps: '8' })
  await page.selectOption('#bitrate', '0')
  await expect(option).toBeChecked()
  await page.selectOption('#resolution', '720')
  await expect(option).toBeHidden()
  await expect.poll(() => requests.streams.at(-1)).toEqual({ size: '720', fps: '60', codec: 'h265' })
  await page.selectOption('#resolution', '1600')
  await expect
    .poll(() => requests.streams.at(-1))
    .toEqual({ size: '1600', fps: '60', codec: 'h265', adaptive: '1' })
  await page.selectOption('#stream-mode', 'jpeg')
  await expect(option).toBeHidden()
  await expect
    .poll(() => requests.streams.at(-1))
    .toEqual({ size: '1600', fps: '60', jpeg: '1', ack: 'paint' })
  await page.reload()
  await expect(page.locator('#display')).toBeVisible()
  await page.click('#more')
  await expect(option).toBeChecked()
  await expect(option).toBeHidden()
  expect(requests.streams.at(-1).adaptive).toBeUndefined()
  expect(requests.streams.at(-1).size).toBe('1600')
})

test('a one-frame decode delay keeps full cadence and only coalesces bursts', async ({ page }) => {
  await page.addInitScript(() => {
    window.paints = []
    window.VideoDecoder = class {
      constructor({ output }) {
        const canvas = document.createElement('canvas')
        canvas.width = 64
        canvas.height = 128
        window.frameAt = (timestamp, now) => {
          const original = performance.now
          performance.now = () => now
          try {
            output(new VideoFrame(canvas, { timestamp }))
          } finally {
            performance.now = original
          }
        }
      }
      configure() {}
      decode(chunk) {
        window.newest = chunk.timestamp
      }
      close() {}
    }
    const draw = CanvasRenderingContext2D.prototype.drawImage
    CanvasRenderingContext2D.prototype.drawImage = function (frame, ...args) {
      if (this.canvas.id === 'display') window.paints.push(frame.timestamp)
      return draw.call(this, frame, ...args)
    }
  })
  const { login, sendVideo } = await fixture(page, { hevc: true })
  await login(false)
  await expect(page.locator('#recovery')).toBeVisible()
  await page.click('#more')
  await page.selectOption('#stream-mode', 'h265')
  await expect.poll(() => page.evaluate(() => window.newest)).toBe(0)
  const delta = Buffer.alloc(13)
  delta.writeUInt32BE(1, 8)
  for (const pts of [16667, 33334, 50001, 66668]) {
    delta.writeUInt32BE(pts, 4)
    sendVideo(delta)
    await expect.poll(() => page.evaluate(() => window.newest)).toBe(pts)
    await page.evaluate((pts) => window.frameAt(pts - 16667, pts / 1000), pts)
  }
  await page.evaluate(() => {
    window.frameAt(55000, 67)
    window.frameAt(66668, 68)
  })
  await expect.poll(() => page.evaluate(() => window.paints)).toEqual([0, 16667, 33334, 50001, 66668])
})

test('iOS without Worker defaults to native and can switch to WebCodecs', async ({ page }) => {
  await page.addInitScript(() => {
    window.Worker = undefined
    Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' })
    Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5 })
    window.VideoDecoder = class {
      constructor({ output }) {
        this.output = output
        this.decodeQueueSize = 0
      }
      configure(config) {
        this.config = config
      }
      decode(chunk) {
        const canvas = document.createElement('canvas')
        canvas.width = this.config.codedWidth
        canvas.height = this.config.codedHeight
        this.output(new VideoFrame(canvas, { timestamp: chunk.timestamp }))
      }
      close() {
        this.state = 'closed'
      }
    }
  })
  const { login, requests, sendVideo } = await fixture(page, { avc: true })
  const packets = await avcFixture(page)
  test.skip(!packets, 'The test runner has no H.264 encoder or MSE')
  await login(false)
  await expect.poll(() => requests.streams.length).toBe(1)
  for (const packet of packets) {
    sendVideo(Buffer.from(packet))
    await new Promise((resolve) => setTimeout(resolve, 26))
  }
  const native = page.locator('#native-video')
  await expect(native).toBeVisible()
  const originalSource = await native.getAttribute('src')
  expect(originalSource).toBeTruthy()
  // Encoder refresh repeats the same dimensions and parameter sets.
  // Do not tear down the native video or reset its visible surface.
  for (const packet of packets) {
    sendVideo(Buffer.from(packet))
    await new Promise((resolve) => setTimeout(resolve, 26))
  }
  await expect(native).toHaveAttribute('src', originalSource)
  await expect(native).toBeVisible()
  await page.click('#more')
  await page.selectOption('#playback-backend', 'webcodecs')
  await expect.poll(() => requests.streams.length).toBe(2)
  for (const packet of packets) sendVideo(Buffer.from(packet))
  await expect(page.locator('#state')).toHaveAttribute('title', /WebCodecs/)
  await expect(page.locator('#native-video')).toBeHidden()
})

test('iOS worker renders via OffscreenCanvas, shrinks hit-test canvas and retains idle frames', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' })
    Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5 })
  })
  await page.context().route(origin + '/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    const asset = assets.get(path)
    if (asset) return route.fulfill({ path: fileURLToPath(new URL('../' + asset, import.meta.url)) })
    return route.fallback()
  })
  const { login, requests, events, sendVideo } = await fixture(page, { avc: true })
  const packets = await avcFixture(page)
  test.skip(!packets, 'The test runner has no H.264 encoder or MSE')
  await login(false)
  await expect.poll(() => requests.streams.length).toBe(1)
  for (const packet of packets) {
    sendVideo(Buffer.from(packet))
    await new Promise((resolve) => setTimeout(resolve, 35))
  }
  await expect(page.locator('#state')).toHaveAttribute('title', /WebCodecs \(Worker\) · Offscreen/)
  await expect(page.locator('#native-video')).toBeHidden()
  const surface = page.locator('#screen .offscreen-display')
  await expect(surface).toBeVisible()
  // The interactive hit-test canvas shrinks to 1x1 while OffscreenCanvas owns rendering.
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
  await page.waitForTimeout(200)
  const before = await sample()
  await page.waitForTimeout(450)
  expect(await sample()).toEqual(before)
  // Touch coordinates still map against the logical video extent, not the 1x1 hit-test canvas.
  const rect = await page.locator('#display').boundingBox()
  await page.mouse.click(rect.x + rect.width * 0.5, rect.y + rect.height * 0.5)
  await expect.poll(() => events.length).toBeGreaterThanOrEqual(2)
  expect(events[0]).toMatchObject({ action: 'down', width: 128, height: 256 })
  expect(requests.streams).toHaveLength(1)
})

test('worker falls back to transferable VideoFrames when OffscreenCanvas is unavailable', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' })
    Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5 })
    Object.defineProperty(HTMLCanvasElement.prototype, 'transferControlToOffscreen', {
      value: undefined,
      configurable: true,
    })
  })
  await page.context().route(origin + '/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    const asset = assets.get(path)
    if (asset) return route.fulfill({ path: fileURLToPath(new URL('../' + asset, import.meta.url)) })
    return route.fallback()
  })
  const { login, requests, sendVideo } = await fixture(page, { avc: true })
  const packets = await avcFixture(page)
  test.skip(!packets, 'The test runner has no H.264 encoder or MSE')
  await login(false)
  await expect.poll(() => requests.streams.length).toBe(1)
  for (const packet of packets) {
    sendVideo(Buffer.from(packet))
    await new Promise((resolve) => setTimeout(resolve, 35))
  }
  await expect(page.locator('#state')).toHaveAttribute('title', /WebCodecs \(Worker\)$/)
  await expect(page.locator('#native-video')).toBeHidden()
  const canvas = page.locator('#display')
  await expect(canvas).toBeVisible()
  const sample = () =>
    canvas.evaluate((c) => Array.from(c.getContext('2d').getImageData(64, 128, 1, 1).data))
  await expect.poll(async () => (await sample())[1]).toBeGreaterThan(100)
  await page.waitForTimeout(200)
  const before = await sample()
  await page.waitForTimeout(350)
  expect(await sample()).toEqual(before)
  expect(requests.streams).toHaveLength(1)
})

test('WebKit worker avoids VideoTrackGenerator and renders live frames via OffscreenCanvas', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' })
    Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5 })
  })
  const workerSource = readFileSync(new URL('../remote/decoder-worker.mjs', import.meta.url), 'utf8')
  const serveWorker = (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body:
        'globalThis.VideoTrackGenerator = class { constructor() { self.postMessage({ type: "error" }); throw new Error("VideoTrackGenerator must not be used"); } };\n' +
        workerSource,
    })
  await page.context().route(origin + '/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/decoder-worker.mjs') return serveWorker(route)
    const asset = assets.get(path)
    if (asset) return route.fulfill({ path: fileURLToPath(new URL('../' + asset, import.meta.url)) })
    return route.fallback()
  })
  const { login, requests, sendVideo } = await fixture(page, { avc: true })
  await page.route(origin + '/decoder-worker.mjs', serveWorker)
  const packets = await avcFixture(page)
  test.skip(!packets, 'The test runner has no H.264 encoder or MSE')
  await login(false)
  await expect.poll(() => requests.streams.length).toBe(1)
  for (const packet of packets) {
    sendVideo(Buffer.from(packet))
    await new Promise((resolve) => setTimeout(resolve, 35))
  }
  await expect(page.locator('#state')).toHaveAttribute('title', /WebCodecs \(Worker\) · Offscreen/)
  const surface = page.locator('#screen .offscreen-display')
  await expect(surface).toBeVisible()
  const sample = () =>
    surface.evaluate((c) => {
      const tmp = document.createElement('canvas')
      tmp.width = tmp.height = 1
      const ctx = tmp.getContext('2d')
      ctx.drawImage(c, Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1, 0, 0, 1, 1)
      return Array.from(ctx.getImageData(0, 0, 1, 1).data)
    })
  await expect.poll(async () => (await sample())[1]).toBeGreaterThan(100)
  expect(requests.streams).toHaveLength(1)
})

test('a WebCodecs failure switches to MSE on the same socket without a new session', async ({
  page,
}) => {
  await page.addInitScript(() => {
    window.VideoDecoder = class {
      constructor({ error }) {
        this.error = error
      }
      configure() {}
      decode() {
        this.error(new Error('Synthetic decoder failure'))
      }
      close() {
        this.state = 'closed'
      }
    }
  })
  const { login, requests, sendVideo } = await fixture(page, { avc: true })
  const packets = await avcFixture(page)
  test.skip(!packets, 'The test runner has no H.264 encoder or MSE')
  await login(false)
  await expect.poll(() => requests.streams.length).toBe(1)
  for (const packet of packets.slice(0, 3)) sendVideo(Buffer.from(packet))
  await expect.poll(() => requests.sync).toBe(1)
  // Only a keyframe is sent in response. There is no second config or header.
  for (const packet of packets.slice(2)) {
    sendVideo(Buffer.from(packet))
    await new Promise((resolve) => setTimeout(resolve, 26))
  }
  await expect(page.locator('#native-video')).toBeVisible()
  await expect(page.locator('#state')).toHaveAttribute('title', /原生播放器/)
  expect(requests.streams).toEqual([{ size: '0', fps: '60' }])
  expect(requests.screenshots).toBe(0)
})

test('a slow decoder waits for a new keyframe on the same connection and reports adaptive rate', async ({
  page,
}) => {
  await page.addInitScript(() => {
    window.decoded = []
    window.VideoDecoder = class {
      constructor({ output }) {
        this.output = output
        this.decodeQueueSize = 0
      }
      configure(config) {
        this.config = config
      }
      decode(chunk) {
        window.decoded.push([chunk.type, chunk.timestamp])
        const canvas = document.createElement('canvas')
        canvas.width = this.config.codedWidth
        canvas.height = this.config.codedHeight
        this.output(new VideoFrame(canvas, { timestamp: chunk.timestamp }))
        this.decodeQueueSize = 9
      }
      close() {
        this.state = 'closed'
      }
    }
  })
  const { login, requests, events, sendFormat, sendVideo } = await fixture(page, { hevc: true })
  await login(false)
  await expect(page.locator('#recovery')).toBeVisible()
  await page.click('#more')
  await page.check('#adaptive-size')
  await expect.poll(() => requests.streams.at(-1).adaptive).toBe('1')
  await page.selectOption('#stream-mode', 'h265')
  await expect(page.locator('#display')).toBeVisible()
  const n = requests.streams.length
  sendVideo(JSON.stringify({ rttMs: 62 }))
  await expect(page.locator('#delivery')).toHaveText('直传')
  await expect(page.locator('#protocol')).toHaveText('TCP')
  await expect(page.locator('#rtt')).toHaveText('62 ms')
  await expect(page.locator('#link-details')).toContainText('WebSocket 往返延迟 62 ms')
  const packet = (key, pts) => {
    const data = hevcFixture().frame
    const header = Buffer.alloc(12)
    header.writeUInt32BE(pts, 4)
    header.writeUInt32BE(data.length, 8)
    if (key) header[0] = 0x20
    sendVideo(Buffer.concat([header, data]))
  }
  packet(false, 17000)
  packet(false, 34000)
  await expect.poll(() => requests.sync).toBe(1)
  await expect(page.locator('#display')).toBeVisible()
  expect(await page.evaluate(() => window.decoded)).toEqual([['key', 0]])
  sendVideo(JSON.stringify({ bitrate: 12_000_000, skipped: 0, encoderFps: 60 }))
  await expect(page.locator('#network-info')).toContainText('弱网调节中')
  await expect(page.locator('#network-info')).not.toContainText('暂限')
  sendVideo(JSON.stringify({ bitrate: 4_000_000, skipped: 9, encoderFps: 30 }))
  packet(true, 51000)
  await expect
    .poll(() => page.evaluate(() => window.decoded))
    .toEqual([
      ['key', 0],
      ['key', 51000],
    ])
  await expect(page.locator('#stream-details')).toContainText('目标 4 Mbps')
  await expect(page.locator('#network-info')).toContainText('已到自动下限 4 Mbps')
  await expect(page.locator('#network-info')).toContainText('已跳过 9 帧')
  await expect(page.locator('#network-info')).toContainText('H.265 暂限 30 FPS')
  await expect(page.locator('#network-info')).not.toContainText('40 FPS')
  await expect(page.locator('#bitrate option:checked')).toHaveText('自动 · 4 Mbps')
  await expect(page.locator('#bitrate')).toHaveValue('0')
  await expect(page.locator('#resolution')).toHaveValue('0')
  // Automatic downscaling and recovery carry a session header and keyframe
  // over this same socket. Always send touches in the last displayed extent.
  await page.click('#tools [data-close]')
  for (const [w, h, mbps] of [
    [720, 1600, 6],
    [1072, 2400, 24],
  ]) {
    sendVideo(JSON.stringify({ bitrate: mbps * 1_000_000, skipped: 9 }))
    await sendFormat(w, h, async () => {
      await expect(page.locator('#stream-details')).toContainText('目标 ' + mbps + ' Mbps')
      const old = await page.locator('#display').evaluate((c) => ({ width: c.width, height: c.height }))
      const before = events.length
      await page.locator('#display').click()
      await expect.poll(() => events.length).toBe(before + 2)
      expect(events[before]).toMatchObject({ action: 'down', ...old })
    })
    await expect(page.locator('#dimensions')).toHaveText(w + ' × ' + h)
    await expect(page.locator('#stream-details')).toContainText('目标 ' + mbps + ' Mbps')
    await expect(page.locator('#quality')).toHaveValue('0')
    const { rect } = await assertLayout(page)
    const before = events.length
    await page.mouse.click(rect.x + rect.width * 0.92, rect.y + rect.height * 0.07)
    await expect.poll(() => events.length).toBe(before + 2)
    expect(events[before]).toMatchObject({ action: 'down', width: w, height: h })
    expect(Math.abs(events[before].x / w - 0.92) * rect.width).toBeLessThan(1.5)
    expect(Math.abs(events[before].y / h - 0.07) * rect.height).toBeLessThan(1.5)
  }
  await expect(page.locator('#network-info')).not.toContainText('弱网')
  await expect(page.locator('#bitrate option:checked')).toHaveText('自动 · 24 Mbps')
  // Change encoding size with a live pointer. Android must see one
  // continuous gesture in the initial extent, even after refitting.
  const { rect: old } = await assertLayout(page)
  const offset = events.length
  await page.mouse.move(old.x + old.width * 0.5, old.y + old.height * 0.7)
  await page.mouse.down()
  await page.mouse.move(old.x + old.width * 0.5, old.y + old.height * 0.55)
  sendVideo(JSON.stringify({ bitrate: 4_000_000, skipped: 13 }))
  await sendFormat(720, 1600)
  await expect(page.locator('#dimensions')).toHaveText('720 × 1600')
  const { rect: next } = await assertLayout(page)
  await page.mouse.move(next.x + next.width * 0.5, next.y + next.height * 0.15)
  await page.mouse.up()
  await expect.poll(() => events.at(-1)?.action).toBe('up')
  const drag = events.slice(offset)
  expect(drag[0]).toMatchObject({ action: 'down', width: 1072, height: 2400 })
  expect(drag.every((e) => e.width === 1072 && e.height === 2400 && e.action !== 'cancel')).toBeTruthy()
  expect(Math.abs(drag.at(-1).y / 2400 - 0.15) * next.height).toBeLessThan(1.5)
  expect(requests.streams).toHaveLength(n)
  expect(requests.screenshots).toBe(0)
})

test('unavailable HEVC offers explicit H.264 recovery and never selects JPEG', async ({ page }) => {
  const { login, requests } = await unavailableDirectStream(page)
  await login(false)
  await expect(page.locator('#recovery')).toBeVisible()
  await expect(page.locator('#use-avc')).toBeHidden()
  await page.click('#more')
  await page.selectOption('#bitrate', '12')
  await expect(page.locator('#recovery')).toBeVisible()
  await page.selectOption('#stream-mode', 'h265')
  await expect(page.locator('#hint')).toContainText('H.265')
  await expect(page.locator('#stream-details')).toContainText('H.265')
  const attempts = requests.streams.length
  await page.selectOption('#language', 'en')
  await expect(page.locator('#hint')).toContainText('H.265')
  await expect(page.locator('#hint')).toContainText('Retry or change the video mode')
  expect(requests.streams).toHaveLength(attempts)
  await page.selectOption('#language', 'zh-CN')
  await expect(page.locator('#hint')).toContainText('H.265')
  await page.click('#tools [data-close]')
  await expect(page.locator('#use-avc')).toBeVisible()
  await page.click('#try-again')
  await expect(page.locator('#use-avc')).toBeVisible()
  expect(requests.streams.slice(-2)).toEqual(
    Array(2).fill({ size: '0', fps: '60', codec: 'h265', mbps: '12' }),
  )
  expect(requests.screenshots).toBe(0)
  await page.click('#use-avc')
  await expect(page.locator('#recovery')).toBeVisible()
  expect(requests.streams.at(-1)).toEqual({ size: '0', fps: '60', mbps: '12' })
  await page.click('#more')
  await page.selectOption('#stream-mode', 'jpeg')
  await expect(page.locator('#display')).toBeVisible()
  expect(requests.streams.at(-1)).toEqual({ size: '0', fps: '60', jpeg: '1', ack: 'paint' })
  await expect(page.locator('#bitrate')).toBeDisabled()
  await page.selectOption('#stream-mode', 'h265')
  await expect(page.locator('#use-avc')).toBeVisible()
  expect(requests.streams.at(-1)).toMatchObject({ codec: 'h265', mbps: '12' })
})

test('without H.264 support login still wakes once without opening a video socket', async ({ page }) => {
  await page.addInitScript(() => {
    delete window.VideoDecoder
    delete window.MediaSource
    delete window.ManagedMediaSource
  })
  await page.addInitScript(() => localStorage.setItem('aaphone.screenOnConnect', 'wake'))
  const { login, requests, actions } = await fixture(page)
  await login(false)
  await expect(page.locator('#hint')).toContainText('不支持 H.264')
  await expect.poll(() => actions).toEqual([{ op: 'key', key: 'wake' }])
  expect(requests.credentials).toEqual([false])
  expect(requests.streams).toEqual([])
  expect(requests.screenshots).toBe(0)
})

test('mobile remote handles unavailable WebCodecs/WSS, full window, rotation and revocation', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 568 })
  const { actions, login, revoke } = await fixture(page)
  await expect(page.locator('#display')).toBeHidden()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
  await login()
  await expect(page.locator('#state')).toHaveText('截图模式')
  const display = page.locator('#display')
  await expect(display).toBeInViewport()
  const first = await display.boundingBox()
  await page.click('#fullscreen')
  await expect(page.locator('#leave')).toBeVisible()
  // This aspect already has room for the entire picture and a side strip.
  expect(first.height).toBeCloseTo(568, 0)
  await expect.poll(async () => (await display.boundingBox()).height).toBeCloseTo(568, 0)
  await display.click()
  await expect.poll(() => actions.length).toBe(1)
  expect(actions[0]).toMatchObject({ op: 'frame_tap', width: 480, height: 1080 })
  expect(Math.abs(actions[0].x - 240)).toBeLessThan(3)
  expect(Math.abs(actions[0].y - 540)).toBeLessThan(3)
  await page.click('#leave')
  await page.setViewportSize({ width: 844, height: 390 })
  await expect(page.locator('#more')).toBeInViewport()
  await expect(display).toBeInViewport()
  await page.click('#type')
  await page.fill('#text', '仅限测试')
  await expect(page.locator('#write')).toContainText('替换手机剪贴板')
  revoke()
  await expect(page.locator('#login')).toBeVisible()
  await expect(page.locator('#composer')).not.toBeVisible()
  await expect(page.locator('#text')).toHaveValue('')
  await expect(display).toBeHidden()
  await expect(page.locator('#password')).toHaveValue('')
  expect(await display.evaluate((c) => c.getContext('2d').getImageData(2, 2, 1, 1).data[1])).toBe(0)
  expect(actions).toHaveLength(1)
})

test('the remote waits for its original device and never replays taps on reconnect', async ({
  page,
}) => {
  const { actions, login, setOnline } = await fixture(page)
  setOnline(false)
  await login()
  await expect(page.locator('#hint')).toContainText('已分享的手机')
  await expect(page.locator('#display')).toBeHidden()
  setOnline(true)
  await expect(page.locator('#display')).toBeVisible({ timeout: 8000 })
  await page.click('#more')
  await page.click('#tools [data-key="back"]')
  await expect.poll(() => actions).toEqual([{ op: 'key', key: 'back' }])
  await page.click('#more')
  await page.click('#logout')
  await expect(page.locator('#login')).toBeVisible()
  await expect(page.locator('#remote')).toBeHidden()
  expect(actions).toHaveLength(1)
})

async function assertLayout(page) {
  const canvas = page.locator('#display')
  await expect(canvas).toBeInViewport({ ratio: 0.99 })
  const framed = await page.locator('#remote.pc').count()
  const nav = page.locator('#remote .nav-keys')
  if (framed) await expect(nav).toBeVisible()
  else await expect(nav).toBeHidden()
  const rect = await canvas.boundingBox()
  const picture = await page.locator('#screen').boundingBox()
  expect(rect).toEqual(picture)
  const native = page.locator('#native-video')
  if (await native.isVisible()) expect(await native.boundingBox()).toEqual(rect)
  const dims = await canvas.evaluate((c) => [c.width, c.height])
  expect(Math.abs(rect.width / rect.height - dims[0] / dims[1])).toBeLessThan(0.002)
  return { rect, dims }
}

test('fullscreen blends the backdrop across rotations and clears both samples on exit', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const { login, video } = await fixture(page, { live: true })
  await login()
  await expect(page.locator('#display')).toBeVisible()
  await page.click('#fullscreen')
  const overlay = page.locator('#ambient-next')
  const colors = () =>
    page
      .locator('#backdrop canvas')
      .evaluateAll((nodes) =>
        nodes.map((n) => Array.from(n.getContext('2d').getImageData(0, 0, 1, 1).data)),
      )
  await overlay.evaluate((node) => {
    node.addEventListener(
      'transitionrun',
      () => {
        const fade = node.getAnimations()[0]
        if (!fade) return
        fade.pause()
        fade.currentTime = fade.effect.getTiming().duration / 2
        node.dataset.midpoint = getComputedStyle(node).opacity
        fade.play()
      },
      { once: true },
    )
  })
  await video(1080, 480, '#ff0000')
  await expect(overlay).toHaveAttribute('data-midpoint', /0\.\d+/)
  const [first, second] = await colors()
  expect(first[1]).toBeGreaterThan(first[0])
  expect(second[0]).toBeGreaterThan(246)
  await expect(overlay).toHaveCSS('opacity', '1')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(overlay).toHaveCSS('transition-duration', '0s')
  await video(480, 1080, '#0000ff')
  await expect(overlay).toHaveCSS('opacity', '0')
  expect((await colors())[0][2]).toBeGreaterThan(246)
  await page.click('#leave')
  expect(await colors()).toEqual(Array(2).fill([0, 0, 0, 0]))
})

async function revealToolbar(page) {
  if ((await page.locator('#handle').isVisible()) && !(await page.locator('#toolbar').isVisible()))
    await page.click('#handle')
  await expect(page.locator('#toolbar')).toBeVisible()
}
function outside(b, rect) {
  return (
    b.y + b.height <= rect.y + 0.5 ||
    b.y >= rect.y + rect.height - 0.5 ||
    b.x >= rect.x + rect.width - 0.5 ||
    b.x + b.width <= rect.x + 0.5
  )
}

test('compact phone controls fit with a 44px hit area and fill the display in fullscreen', async ({
  browser,
}) => {
  const page = await browser.newPage({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 375, height: 812 },
  })
  try {
    const { login } = await fixture(page, { live: true })
    await login()
    await expect(page.locator('#display')).toBeVisible()
    for (const full of [false, true]) {
      if (full) await page.locator('#fullscreen').tap()
      for (const width of [320, 340, 370, 375, 390, 414, 430]) {
        await page.setViewportSize({ width, height: Math.round(width * 2.165) })
        if (full) {
          await expect(page.locator('#handle')).toBeVisible()
          await expect
            .poll(async () => (await page.locator('#display').boundingBox()).height)
            .toBeCloseTo(Math.round(width * 2.165), 0)
          await revealToolbar(page)
        }
        await expect.poll(async () => (await page.locator('.stage').boundingBox()).width).toBe(width)
        await page.locator('#bandwidth').evaluate((n) => {
          n.textContent = '48.2 Mbps'
        })
        let boundary = 0
        for (const id of ['metrics', 'quality', 'sound', 'more', full ? 'leave' : 'fullscreen']) {
          const control = page.locator(id === 'quality' ? '.quality' : '#' + id)
          await expect(control).toBeInViewport({ ratio: 1 })
          const rect = await control.boundingBox()
          if (id !== 'metrics') {
            expect(rect.width).toBeGreaterThanOrEqual(44)
            expect(rect.height).toBeGreaterThanOrEqual(44)
          }
          expect(rect.x).toBeGreaterThanOrEqual(boundary - 0.5)
          boundary = rect.x + rect.width
        }
      }
    }
  } finally {
    await page.close()
  }
})

test('Home Screen fills the reachable safe area and never sacrifices pixels for controls', async ({
  browser,
}) => {
  const page = await browser.newPage({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 440, height: 956 },
  })
  try {
    await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }))
    const { login, video, events, actions } = await fixture(page, { live: true })
    // Simulate an installed iOS app whose dynamic viewport lost a second 62px.
    await page.addStyleTag({
      content: `
      @media (orientation: portrait) {
        :root { --top:62px; --bottom:34px }
        #remote { height:calc(100dvh - 62px) }
      }
      @media (orientation: landscape) {
        :root { --left:62px; --right:62px; --bottom:21px }
      }`,
    })
    await login()
    await expect(page.locator('#display')).toBeVisible()
    await page.locator('#fullscreen').tap()
    const viewportHeight = () => page.locator('#remote').evaluate((node) => node.clientHeight)
    const tintAlpha = () =>
      page.locator('#ambient').evaluate((c) => c.getContext('2d').getImageData(0, 0, 1, 1).data[3])
    await expect.poll(viewportHeight).toBe(956)
    await expect.poll(tintAlpha).toBe(255)
    for (const [w, h, cw, ch, side, bottom] of [
      [440, 956, 480, 1080, 0, 34],
      [423, 956, 1080, 2400, 0, 34],
      [956, 440, 2400, 1080, 62, 21],
      [440, 956, 1080, 2400, 0, 34],
    ]) {
      await page.setViewportSize({ width: w, height: h })
      await video(cw, ch)
      await expect.poll(viewportHeight).toBe(h)
      const { rect } = await assertLayout(page)
      const top = w < h ? 62 : 0
      const width = w - side * 2
      const height = h - top - bottom
      const aspect = cw / ch
      const largest = Math.min(width, height * aspect)
      expect(rect.width).toBeCloseTo(largest, 0)
      expect(rect.y + rect.height).toBeLessThanOrEqual(h - bottom + 1)
      expect(rect.x).toBeGreaterThanOrEqual(side - 0.5)
      if (w < h && width - 44 >= height * aspect) {
        expect(rect.y).toBeCloseTo(top, 0)
        expect(rect.height).toBeCloseTo(860, 0)
        expect(rect.y + rect.height).toBeCloseTo(h - bottom, 0)
      }
      if (width - largest >= 44 || height - largest / aspect >= 44) {
        await expect(page.locator('#handle')).toBeHidden()
        for (const selector of [
          '#more',
          '#leave',
          '#sound',
          '#quality',
          '#fps',
          '#bandwidth',
          '#rtt',
          '#path',
        ]) {
          const control = await page.locator(selector).boundingBox()
          expect(outside(control, rect), selector).toBeTruthy()
          expect(control.x + control.width).toBeLessThanOrEqual(w - side + 0.5)
          expect(control.y + control.height).toBeLessThanOrEqual(h - bottom + 0.5)
        }
      } else {
        await expect(page.locator('#toolbar')).toBeHidden()
        const handle = await page.locator('#handle').boundingBox()
        expect(handle.x).toBeGreaterThan(side)
        expect(handle.y).toBeGreaterThan(top)
        expect(handle.x + handle.width).toBeLessThan(w - side)
        expect(handle.y + handle.height).toBeLessThan(h - bottom)
      }
      for (const [x, y] of [
        [0.01, 0.01],
        [0.99, 0.01],
        [0.01, 0.99],
        [0.99, 0.99],
      ]) {
        const index = events.length
        await page.touchscreen.tap(rect.x + rect.width * x, rect.y + rect.height * y)
        await expect.poll(() => events.length).toBe(index + 2)
        expect(events[index]).toMatchObject({ action: 'down', width: cw, height: ch })
        expect(Math.abs(events[index].x / cw - x) * rect.width).toBeLessThan(1.5)
        expect(Math.abs(events[index].y / ch - y) * rect.height).toBeLessThan(1.5)
      }
    }
    // Some launches instead expose only a shorter window. The bottom must still be usable.
    await page.addStyleTag({ content: ':root{height:956px;--top:0px}' })
    await page.setViewportSize({ width: 440, height: 894 })
    await expect.poll(viewportHeight).toBe(894)
    await assertLayout(page)
    await revealToolbar(page)
    for (const key of ['back', 'home', 'recents']) {
      await page.locator('#more').tap()
      await page.locator('#tools [data-key="' + key + '"]').tap()
      await expect(page.locator('#tools')).toBeHidden()
    }
    await expect.poll(() => actions.map((a) => a.key)).toEqual(['back', 'home', 'recents'])
    await page.locator('#leave').tap()
    await expect.poll(tintAlpha).toBe(0)
    await expect(page.locator('#fullscreen')).toBeVisible()
  } finally {
    await page.close()
  }
})

test('native resolution, quality and edge coordinates track the full picture across layouts', async ({
  page,
}) => {
  const { login, streams, video, events, actions } = await fixture(page, { live: true })
  await login()
  await expect(page.locator('#state')).toHaveAttribute('data-mode', 'jpeg')
  await expect(page.locator('#quality')).toHaveValue('0')
  await expect(page.locator('#dimensions')).toHaveText('1080 × 2400')
  for (const [w, h, full] of [
    [1300, 850, false],
    [1300, 850, true],
    [390, 844, true],
    [375, 812, false],
    [360, 780, true],
    [844, 390, true],
    [844, 390, false],
    [320, 568, false],
    [320, 568, true],
  ]) {
    await page.setViewportSize({ width: w, height: h })
    if (full !== !!(await page.locator('body.full').count())) {
      if (!full) await revealToolbar(page)
      await page.click(full ? '#fullscreen' : '#leave')
    }
    for (const [cw, ch] of [
      [1080, 2400],
      [2400, 1080],
    ]) {
      await video(cw, ch)
      const { rect, dims } = await assertLayout(page)
      expect(dims).toEqual([cw, ch])
      if (full) {
        expect(rect.width).toBeCloseTo(Math.min(w, (h * cw) / ch), 0)
        expect(rect.height).toBeCloseTo(Math.min(h, (w * ch) / cw), 0)
      }
      if (await page.locator('#handle').isVisible()) {
        expect(full).toBe(true)
        await expect(page.locator('#handle')).toBeInViewport({ ratio: 1 })
        await expect(page.locator('#toolbar')).toBeHidden()
      } else {
        for (const id of ['#fps', '#bandwidth', '#rtt', '#path', '#more', '#quality']) {
          const label = page.locator(id)
          await expect(label).toBeInViewport({ ratio: 1 })
          expect(outside(await label.boundingBox(), rect), id).toBeTruthy()
        }
      }
      if (w === 320 && full && cw < ch) {
        await expect(page.locator('.aside.compact #quality')).toBeInViewport({ ratio: 1 })
        await expect(page.locator('.aside.compact .quality svg')).toBeInViewport({ ratio: 1 })
      }
      for (const [px, py] of [
        [0.03, 0.03],
        [0.97, 0.03],
        [0.5, 0.5],
        [0.03, 0.97],
        [0.97, 0.97],
      ]) {
        const start = events.length
        await page.mouse.click(rect.x + rect.width * px, rect.y + rect.height * py)
        await expect.poll(() => events.length).toBe(start + 2)
        const [down, up] = events.slice(start)
        expect([down.action, up.action]).toEqual(['down', 'up'])
        expect([down.width, down.height]).toEqual([cw, ch])
        expect(Math.abs(down.x / cw - px) * rect.width).toBeLessThan(1.5)
        expect(Math.abs(down.y / ch - py) * rect.height).toBeLessThan(1.5)
      }
    }
  }
  for (const size of ['1920', '1600', '1080', '720', '0']) {
    await revealToolbar(page)
    await page.selectOption('#quality', size)
    await expect(page.locator('#state')).toHaveAttribute('data-mode', 'jpeg')
    const { rect, dims } = await assertLayout(page)
    expect(dims[1]).toBe(Number(size) || 2400)
    await page.mouse.click(rect.x + rect.width * 0.2, rect.y + rect.height * 0.7)
    await expect.poll(() => events.at(-1)?.height).toBe(dims[1])
    expect(Math.abs(events.at(-1).x / dims[0] - 0.2)).toBeLessThan(0.02)
    expect(Math.abs(events.at(-1).y / dims[1] - 0.7)).toBeLessThan(0.02)
  }
  expect(streams).toEqual(['0', '1920', '1600', '1080', '720', '0'])
  await revealToolbar(page)
  for (const key of ['back', 'home', 'recents']) {
    await page.click('#more')
    await page.click('#tools [data-key="' + key + '"]')
  }
  await expect.poll(() => actions.map((a) => a.key)).toEqual(['back', 'home', 'recents'])
})

test('live drag flushes the last movement, cancels on rotation, supports horizontal wheel and edges', async ({
  page,
}) => {
  const { login, events, video } = await fixture(page, { live: true })
  await login()
  const { rect } = await assertLayout(page)
  const y = rect.y + rect.height * 0.42
  await page.mouse.move(rect.x + rect.width * 0.8, y)
  await page.mouse.down()
  await page.mouse.move(rect.x + rect.width * 0.3, y, { steps: 6 })
  await page.mouse.move(rect.x - 30, y)
  await page.mouse.up()
  await expect.poll(() => events.at(-1)?.action).toBe('up')
  expect(events[0].action).toBe('down')
  expect(events[0].elapsed_ms).toBe(0)
  expect(events.at(-2)).toMatchObject({ action: 'move', x: 0, y: events[0].y })
  expect(events.at(-1)).toMatchObject({ action: 'up', x: 0 })
  expect(events.at(-1).elapsed_ms).toBeGreaterThan(0)
  expect(events.slice(1).every((e, i) => e.elapsed_ms >= events[i].elapsed_ms)).toBe(true)
  events.length = 0
  await page.mouse.move(rect.x + rect.width * 0.5, y)
  await page.mouse.down()
  await video(2400, 1080)
  await page.mouse.up()
  await expect.poll(() => events.map((e) => e.action)).toEqual(['down', 'cancel'])
  expect(events.at(-1).height).toBe(2400)
  events.length = 0
  await page.locator('#display').hover()
  await page.mouse.wheel(100, 0)
  await expect.poll(() => events.at(-1)?.action).toBe('up')
  expect(events[0].x).toBeGreaterThan(events.at(-1).x)
  expect(events[0].y).toBe(events.at(-1).y)
  expect(events.filter((e) => e.action === 'move').length).toBeGreaterThan(3)
  events.length = 0
  await page.mouse.down()
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  await page.mouse.up()
  await expect.poll(() => events.map((e) => e.action)).toEqual(['down', 'cancel'])
})

test('wheel scales CSS pixels, lines and pages, combines bursts and yields to clicks', async ({
  page,
}) => {
  const { login, events } = await fixture(page, { live: true })
  await login()
  const canvas = page.locator('#display')
  await canvas.waitFor()
  const wheel = (inputs) =>
    canvas.evaluate((el, inputs) => {
      const rect = el.getBoundingClientRect()
      for (const data of inputs) {
        el.dispatchEvent(
          new WheelEvent('wheel', {
            clientX: rect.left + rect.width * 0.32,
            clientY: rect.top + rect.height * 0.5,
            cancelable: true,
            ...data,
          }),
        )
      }
      return { height: rect.height, width: rect.width }
    }, inputs)
  const finish = async () => {
    await expect.poll(() => events.at(-1)?.action).toBe('up')
    const samples = events.splice(0)
    expect(samples.filter((e) => e.action === 'down')).toHaveLength(1)
    const last = samples.at(-1)
    expect(samples.at(-2)).toMatchObject({ action: 'move', x: last.x, y: last.y })
    expect(last.elapsed_ms - samples.at(-2).elapsed_ms).toBeGreaterThan(40)
    return [samples[0], last]
  }
  const rect = await wheel([
    { deltaY: 100, ctrlKey: true },
    ...Array.from({ length: 40 }, () => ({ deltaY: 0.5 })),
    { deltaY: 60 },
    { deltaY: -15 },
  ])
  const [from, to] = await finish()
  expect(from.x / from.width).toBeCloseTo(0.32, 2)
  expect(from.x).toBe(to.x)
  expect(from.y - to.y).toBe(Math.round((65 * from.height) / rect.height))
  await wheel([{ deltaMode: 1, deltaY: -3, shiftKey: true }])
  const [left, right] = await finish()
  expect(right.x - left.x).toBe(Math.round((48 * left.width) / rect.width))
  expect(right.y).toBe(left.y)
  await wheel([{ deltaMode: 2, deltaY: 1 }])
  const [bottom, top] = await finish()
  expect(bottom.y - top.y).toBe(Math.round(bottom.height * 0.75))
  await canvas.hover()
  await wheel([{ deltaY: 80 }])
  await page.mouse.click((await canvas.boundingBox()).x + 30, (await canvas.boundingBox()).y + 40)
  await expect
    .poll(() => events.filter((e) => e.action !== 'move').map((e) => e.action))
    .toEqual(['down', 'cancel', 'down', 'up'])
})

test('desktop typing stays ordered, honors IME confirmation and isolates menus, logout and login', async ({
  page,
}) => {
  const { events, login, actions } = await fixture(page, { live: true })
  await login()
  await page.locator('#display').click()
  await page.keyboard.type('Az 42!')
  for (const key of ['Backspace', 'Delete', 'ArrowLeft', 'ArrowRight', 'Enter', 'Tab'])
    await page.keyboard.press(key)
  await expect.poll(() => events.length).toBe(14)
  expect(
    events
      .slice(2, 8)
      .map((e) => e.text)
      .join(''),
  ).toBe('Az 42!')
  expect(events.slice(8).map((e) => e.key)).toEqual([
    'delete',
    'forward_delete',
    'left',
    'right',
    'enter',
    'tab',
  ])
  await page.keyboard.press('Control+a')
  await page.keyboard.press('Control+Shift+ArrowLeft')
  await page.keyboard.press('Control+Backspace')
  await expect
    .poll(() => events.slice(14))
    .toEqual([
      { op: 'edit', key: 'a', ctrl: true },
      { op: 'edit', key: 'left', ctrl: true, shift: true },
      { op: 'edit', key: 'backspace', ctrl: true },
    ])
  await page.keyboard.press('F3')
  await expect(page.locator('#text')).toBeFocused()
  await page.keyboard.type('uncommitted')
  await page.keyboard.press('Control+Backspace')
  await page.keyboard.press('Escape')
  await expect(page.locator('.phone-keyboard')).toBeFocused()
  expect(events.length).toBe(17)
  expect(actions).toHaveLength(0)
  // An IME can issue several provisional inputs before delivering a single commit.
  await page.locator('.phone-keyboard').evaluate((field) => {
    field.dispatchEvent(new CompositionEvent('compositionstart'))
    field.value = 'shuru'
    field.dispatchEvent(new InputEvent('input', { isComposing: true }))
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true }))
    field.value = '输入测试'
    field.dispatchEvent(new CompositionEvent('compositionend', { data: field.value }))
    field.dispatchEvent(new InputEvent('input'))
  })
  await expect(page.locator('#text')).toHaveValue('输入测试')
  await expect(page.locator('#write')).toContainText('替换手机剪贴板')
  expect(events.length).toBe(17)
  expect(actions).toHaveLength(0)
  await page.keyboard.press('Control+Enter')
  await expect.poll(() => actions).toEqual([{ op: 'text', text: '输入测试', paste: true }])
  await page.click('#more')
  await page.keyboard.type('blocked')
  await page.click('#logout')
  await page.fill('#password', 'not-phone-input')
  await page.keyboard.press('Backspace')
  expect(events.length).toBe(17)
})

// Chromium supports native touch drags via CDP. Other engines still exercise
// actual hit testing, pointer capture, bounds and the same forwarding path.
async function dragPointer(page, points) {
  const context = page.context()
  if (context.browser().browserType().name() !== 'chromium') {
    await page.mouse.move(...points[0])
    await page.mouse.down()
    for (const [x, y] of points.slice(1)) await page.mouse.move(x, y)
    return page.mouse.up()
  }
  const session = await context.newCDPSession(page)
  try {
    for (const [i, [x, y]] of points.entries())
      await session.send('Input.dispatchTouchEvent', {
        type: i === 0 ? 'touchStart' : 'touchMove',
        touchPoints: [{ x, y }],
      })
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  } finally {
    await session.detach()
  }
}

test('fullscreen swipes can begin on every Android gesture edge without hitting the toolbar', async ({
  browser,
}) => {
  const page = await browser.newPage({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
  })
  try {
    const { login, events, actions } = await fixture(page, { live: true })
    await page.addStyleTag({ content: ':root { --top:47px; --bottom:34px }' })
    await login()
    await page.tap('#fullscreen')
    await expect.poll(async () => (await page.locator('#display').boundingBox()).height).toBe(763)
    const { rect } = await assertLayout(page)
    expect(rect.y).toBe(47)
    for (const [x, y, dx, dy] of [
      [rect.width / 2, rect.height - 1, 0, -160],
      [1, rect.height / 2, 115, 0],
      [rect.width - 1, rect.height / 2, -115, 0],
    ]) {
      const offset = events.length
      await dragPointer(
        page,
        [0, 0.5, 1].map((t) => [rect.x + x + dx * t, rect.y + y + dy * t]),
      )
      await expect.poll(() => events.slice(offset).at(-1)?.action).toBe('up')
      const gesture = events.slice(offset)
      expect(gesture[0]).toMatchObject({ action: 'down', width: 1080, height: 2400 })
      expect(gesture.some((e) => e.action === 'move')).toBeTruthy()
      for (const [e, t] of [
        [gesture[0], 0],
        [gesture.at(-1), 1],
      ]) {
        expect(Math.abs((e.x / 1080) * rect.width - (x + dx * t))).toBeLessThan(1.5)
        expect(Math.abs((e.y / 2400) * rect.height - (y + dy * t))).toBeLessThan(1.5)
      }
    }
    expect(actions).toHaveLength(0)
  } finally {
    await page.close()
  }
})

test('touch targets the non-editable picture and never focuses a local keyboard', async ({
  browser,
}) => {
  const p = await browser.newPage({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
  })
  try {
    const { login, events } = await fixture(p, { live: true })
    await login()
    await expect(p.locator('#type')).toBeHidden()
    for (const full of [false, true]) {
      if (full) await p.locator('#fullscreen').tap()
      const { rect } = await assertLayout(p)
      const before = events.length
      await p.touchscreen.tap(rect.x + rect.width * 0.32, rect.y + rect.height * 0.71)
      await expect.poll(() => events.length).toBe(before + 2)
      expect(await p.evaluate(() => document.activeElement.id)).toBe('display')
      expect(events[before].action).toBe('down')
      expect(Math.abs(events[before].x / 1080 - 0.32)).toBeLessThan(0.01)
      expect(Math.abs(events[before].y / 2400 - 0.71)).toBeLessThan(0.01)
    }
  } finally {
    await p.close()
  }
})

test('screenshot mode keeps taps, keyboard input, long presses and swipes ordered', async ({ page }) => {
  const { login, actions } = await fixture(page)
  await login()
  await page.locator('#display').click()
  await page.keyboard.type('Hi')
  await page.keyboard.press('Backspace')
  await page.mouse.down()
  await page.waitForTimeout(510)
  await page.mouse.up()
  await page.mouse.wheel(-125, 0)
  await expect.poll(() => actions.filter((a) => a.op === 'swipe').length).toBe(2)
  expect(actions[0]).toMatchObject({ op: 'frame_tap', width: 480, height: 1080 })
  const typing = actions.slice(1, -3)
  expect(typing.every((a) => a.op === 'text' && !a.paste)).toBe(true)
  expect(typing.map((a) => a.text).join('')).toBe('Hi')
  const [backspace, hold, swipe] = actions.slice(-3)
  expect(backspace).toEqual({ op: 'key', key: 'delete' })
  expect(hold.x1).toBe(hold.x2)
  expect(hold.duration_ms).toBeGreaterThanOrEqual(450)
  expect(swipe.x2).toBeGreaterThan(swipe.x1)
})

test('touch preserves the timed flick tail across browser batches and flushes before lift', async ({
  page,
}) => {
  const { login, events } = await fixture(page, { live: true })
  await login()
  const canvas = page.locator('#display')
  await canvas.waitFor()
  await canvas.evaluate((el) => {
    const r = el.getBoundingClientRect()
    const down = performance.now()
    function sample(type, ms, pos, id = 71) {
      const p = new PointerEvent('pointer' + type, {
        isPrimary: true,
        pointerId: id,
        pointerType: 'touch',
        clientX: r.x + r.width / 2,
        clientY: r.y + pos * r.height,
        button: 0,
        buttons: type === 'up' ? 0 : 1,
      })
      Object.defineProperty(p, 'timeStamp', { value: down + ms })
      return p
    }
    el.setPointerCapture = () => {}
    try {
      el.dispatchEvent(sample('down', 0, 0.8))
      // A delayed Safari/Chromium paint or several callbacks in one task.
      // Repeated samples, a different pointer and a future point must not leak in.
      const last = sample('move', 48, 0.47)
      Object.defineProperty(last, 'getCoalescedEvents', {
        value: () => [
          sample('move', 16, 0.76),
          sample('move', 24, 0.9, 72),
          sample('move', 32, 0.65),
          sample('move', 30, 0.9),
          sample('move', 60, 0.91),
          last,
        ],
      })
      el.dispatchEvent(last)
      // The next browser event has no historical API. A tiny reversal is
      // a real finger correction and must be forwarded on release.
      const next = sample('move', 64, 0.31)
      Object.defineProperty(next, 'getCoalescedEvents', { value: undefined })
      el.dispatchEvent(next)
      el.dispatchEvent(sample('move', 68, 0.32))
      el.dispatchEvent(sample('up', 72, 0.32))
    } finally {
      delete el.setPointerCapture
    }
  })
  await expect.poll(() => events.at(-1)?.action).toBe('up')
  expect(events.map((e) => e.action)).toEqual(['down', 'move', 'move', 'move', 'move', 'move', 'up'])
  expect(events.map((e) => e.elapsed_ms)).toEqual([0, 16, 32, 48, 64, 68, 72])
  const positions = [0.8, 0.76, 0.65, 0.47, 0.31, 0.32, 0.32]
  for (const [i, e] of events.entries()) {
    expect(Math.abs(e.y / e.height - positions[i])).toBeLessThan(0.002)
  }
})

test('early touch samples are sent once and pending moves cannot escape a cancel', async ({ page }) => {
  const { login, events } = await fixture(page, { live: true })
  await login()
  const canvas = page.locator('#display')
  await canvas.waitFor()
  await canvas.evaluate((el) => {
    const rect = el.getBoundingClientRect()
    const start = performance.now()
    function emit(type, ms, y) {
      const p = new PointerEvent('pointer' + type, {
        pointerId: 27,
        pointerType: 'touch',
        isPrimary: true,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height * y,
        button: 0,
      })
      Object.defineProperty(p, 'timeStamp', { value: start + ms })
      el.dispatchEvent(p)
    }
    el.setPointerCapture = () => {}
    Object.defineProperty(el, 'onpointerrawupdate', { configurable: true, value: null })
    try {
      emit('down', 0, 0.8)
      emit('rawupdate', 16, 0.7)
      emit('rawupdate', 32, 0.5)
      emit('move', 16, 0.69)
      emit('move', 32, 0.49)
      emit('move', 48, 0.3)
      emit('rawupdate', 51, 0.2)
      emit('cancel', 52, 0.2)
      emit('rawupdate', 61, 0.1)
    } finally {
      delete el.onpointerrawupdate
      delete el.setPointerCapture
    }
  })
  await expect.poll(() => events.at(-1)?.action).toBe('cancel')
  expect(events.map((e) => e.action)).toEqual(['down', 'move', 'move', 'move', 'cancel'])
  expect(events.slice(0, -1).map((e) => e.elapsed_ms)).toEqual([0, 16, 32, 48])
  expect(events.at(-1).y).toBe(events.at(-2).y)
  expect(Math.abs(events.at(-1).y / events.at(-1).height - 0.3)).toBeLessThan(0.002)
})

test('mouse release ignores small recoil, respects corrections, and never overshoots', async ({
  page,
}) => {
  const { login, events } = await fixture(page, { live: true })
  await login()
  await page.locator('#display').waitFor()
  const drag = async (samples, pointerType = 'mouse', wait = false, batch = false) => {
    events.length = 0
    await page.locator('#display').evaluate(
      async (canvas, { samples, pointerType, wait, batch }) => {
        // Feed the browser exact fractional positions and timestamps. The real
        // mouse/capture path is exercised separately with page.mouse.
        const rect = canvas.getBoundingClientRect()
        const time = performance.now()
        const send = (action, [x, y, t]) => {
          const event = new PointerEvent('pointer' + action, {
            isPrimary: true,
            pointerId: 101,
            pointerType,
            clientX: rect.x + x * rect.width,
            clientY: rect.y + y * rect.height,
            button: 0,
            buttons: action === 'up' ? 0 : 1,
          })
          Object.defineProperty(event, 'timeStamp', { value: time + t })
          canvas.dispatchEvent(event)
        }
        canvas.setPointerCapture = () => {}
        try {
          send('down', samples[0])
          for (const at of samples.slice(1, -1)) {
            send('move', at)
            if (!batch) await new Promise((resolve) => requestAnimationFrame(resolve))
          }
          if (wait) await new Promise((resolve) => setTimeout(resolve, 150))
          send('up', samples.at(-1))
        } finally {
          delete canvas.setPointerCapture
        }
      },
      { samples, pointerType, wait, batch },
    )
    await expect.poll(() => events.at(-1)?.action).toBe('up')
    return events.map((e) => e.x)
  }
  for (const left of [true, false]) {
    const dir = left ? -1 : 1
    const samples = [
      [0.7, 0],
      [0.55, 50],
      [0.47, 78],
      [0.445, 95],
      [0.44, 112],
      [0.455, 138],
      [0.455, 145],
    ].map(([x, t]) => [left ? x : 1 - x, 0.5, t])
    const positions = await drag(samples)
    expect(positions.slice(1).every((x, i) => dir * (x - positions[i]) >= 0)).toBe(true)
    expect(Math.abs(positions.at(-1) - 1080 * (left ? 0.44 : 0.56))).toBeLessThan(2)
    expect(positions.at(-2)).toBe(positions.at(-1))
    expect(events.slice(1).every((e, i) => e.elapsed_ms >= events[i].elapsed_ms)).toBe(true)
    expect(positions.slice(-4, -1).every((x, i, a) => !i || dir * (x - a[i - 1]) > 0)).toBe(true)
  }
  const stroke = [
    [0.7, 0.5, 0],
    [0.55, 0.5, 60],
    [0.45, 0.5, 90],
  ]
  for (const [end, kind] of [
    [0.66, 'mouse'],
    [0.462, 'touch'],
    [0.462, 'pen'],
  ]) {
    const xs = await drag([...stroke, [end, 0.5, 115], [end, 0.5, 126]], kind)
    expect(Math.abs(xs.at(-1) - end * 1080)).toBeLessThan(2)
    expect(xs.at(-1)).toBeGreaterThan(Math.min(...xs))
    // Deliver an entire turn in a single task, including a reversal inside
    // the 8 ms merge interval. Display refresh timing must not hide the peak.
    const burst = await drag(
      [
        [0.7, 0.5, 0],
        [0.58, 0.5, 16],
        [0.44, 0.5, 20],
        [0.55, 0.5, 22],
        [0.55, 0.5, 25],
      ],
      kind,
      false,
      true,
    )
    expect(Math.abs(Math.min(...burst) / 1080 - 0.44)).toBeLessThan(0.002)
    expect(Math.abs(burst.at(-1) / 1080 - 0.55)).toBeLessThan(0.002)
    expect(events.map((e) => e.elapsed_ms)).toEqual([0, 16, 20, 22, 25])
  }
  const held = await drag([...stroke, [0.43, 0.5, 117], [0.43, 0.5, 410]], 'mouse', true)
  expect(held.at(-1)).toBe(held.at(-2))
  expect(Math.abs(held.at(-1) - 0.43 * 1080)).toBeLessThan(2)
  const precision = await drag([
    [0.7, 0.5, 0],
    [0.57, 0.5, 700],
    [0.4, 0.5, 820],
    [0.41, 0.5, 835],
    [0.41, 0.5, 840],
  ])
  expect(Math.abs(precision.at(-1) - 0.41 * 1080)).toBeLessThan(2)
  const vertical = await drag([
    [0.5, 0.3, 0],
    [0.5, 0.44, 70],
    [0.5, 0.6, 100],
    [0.5, 0.59, 115],
    [0.5, 0.59, 125],
  ])
  expect(new Set(vertical).size).toBe(1)
  expect(Math.abs(events.at(-1).y - 0.59 * 2400)).toBeLessThan(2)
})

test('remote sound waits for playback, stays up through video switches and releases on hide and logout', async ({
  page,
}) => {
  const audio = []
  const progress = []
  const closed = []
  await page.addInitScript(() => {
    Object.defineProperty(window, 'AudioDecoder', { value: undefined })
    const Player = window.AudioContext
    // Emulate a mobile autoplay gate. Drive real AudioBufferSourceNodes
    // once a trusted control is used, with synthetic silence only.
    window.allowed = false
    window.AudioContext = class extends Player {
      get state() {
        return window.allowed ? super.state : 'suspended'
      }
      async resume() {
        if (window.allowed) return super.resume()
      }
    }
  })
  const f = await fixture(page, {
    live: true,
    audio: (ws) => {
      const i = audio.length
      audio.push(new URL(ws.url()).search)
      ws.onMessage((data) => progress.push(data))
      ws.onClose(() => closed.push(i))
      const buf = Buffer.alloc(12 + 3840)
      buf.writeUInt32BE(3840, 8)
      ws.send(buf)
    },
  })
  await f.login()
  const info = page.locator('#audio-info')
  await expect(info).toHaveAttribute('data-mode', 'blocked')
  expect(audio).toHaveLength(0)
  await page.click('#more')
  await expect(page.locator('#audio-output')).toHaveValue('remote')
  await page.evaluate(() => {
    window.allowed = true
  })
  await page.click('#audio-retry')
  await expect(info).toContainText('PCM')
  await expect.poll(() => progress.length).toBeGreaterThan(0)
  expect(progress[0]).toBe('playing')
  await page.selectOption('#resolution', '1080')
  await expect(page.locator('#display')).toBeVisible()
  await page.selectOption('#stream-mode', 'still')
  await expect(page.locator('#state')).toHaveText('截图模式')
  expect(audio).toEqual(['?codec=raw'])
  expect(closed).toHaveLength(0)
  await page.selectOption('#audio-output', 'phone')
  await expect.poll(() => closed).toEqual([0])
  await expect(info).toHaveAttribute('data-mode', 'phone')
  await page.click('#tools [data-close]')
  await page.click('#sound')
  await expect(info).toHaveAttribute('data-mode', 'playing')
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect.poll(() => closed).toHaveLength(2)
  await page.evaluate(() => {
    delete document.hidden
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect(info).toHaveAttribute('data-mode', 'playing')
  await page.click('#more')
  await page.click('#logout')
  await expect(page.locator('#login')).toBeVisible()
  await expect.poll(() => closed).toHaveLength(3)
  expect(audio).toHaveLength(3)
})

test('a lost audio connection retries once while the picture stays live', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(window, 'AudioDecoder', { value: undefined }))
  const sockets = []
  const f = await fixture(page, {
    live: true,
    audio: (ws) => {
      sockets.push(ws)
      const packet = Buffer.alloc(12 + 3840)
      packet.writeUInt32BE(3840, 8)
      ws.send(packet)
    },
  })
  await f.login()
  const info = page.locator('#audio-info')
  await expect(info).toHaveAttribute('data-mode', 'playing')
  const count = f.requests.streams.length
  await sockets[0].close()
  await expect.poll(() => sockets.length).toBe(2)
  await expect(info).toHaveAttribute('data-mode', 'playing')
  await sockets[1].close()
  await expect(info).toHaveAttribute('data-mode', 'error')
  expect(f.requests.streams.length).toBe(count)
  await expect(page.locator('#display')).toBeVisible()
})

test('the audio socket falls back independently and a busy output never interrupts video', async ({
  page,
}) => {
  const attempts = []
  const f = await fixture(page, {
    live: true,
    audio: (ws) => {
      const name = new URL(ws.url()).searchParams.get('codec')
      attempts.push(name)
      ws.send(name === 'raw' ? 'busy' : 'unavailable')
    },
  })
  await f.login()
  await expect(page.locator('#audio-info')).toHaveAttribute('data-mode', 'error')
  await expect(page.locator('#audio-info')).toContainText('另一个窗口')
  await expect(page.locator('#display')).toBeVisible()
  expect(attempts.at(-1)).toBe('raw')
  expect(new Set(attempts).size).toBe(attempts.length)
  expect(f.streams).toHaveLength(1)
  await page.click('#more')
  await page.selectOption('#audio-output', 'phone')
  await page.reload()
  await expect(page.locator('#audio-output')).toHaveValue('phone')
  await expect(page.locator('#audio-info')).toHaveAttribute('data-mode', 'phone')
})

test('a suspended audio clock leaves the speaker on the phone and keeps video usable', async ({
  page,
}) => {
  // Some browsers expose Web Audio even without a usable output device.
  await page.addInitScript(() => {
    window.AudioContext = class {
      state = 'suspended'
      async resume() {}
      async close() {}
    }
  })
  let attempts = 0
  const { login, streams } = await fixture(page, {
    live: true,
    audio: (ws) => {
      attempts++
      ws.close()
    },
  })
  await login()
  const info = page.locator('#audio-info')
  await expect(info).toHaveAttribute('data-mode', 'blocked')
  await page.click('#more')
  await page.click('#audio-retry')
  await expect(info).toHaveAttribute('data-mode', 'blocked')
  await page.selectOption('#audio-output', 'phone')
  await expect(info).toHaveAttribute('data-mode', 'phone')
  await page.click('#tools [data-close]')
  await expect(page.locator('#display')).toBeVisible()
  expect(streams).toEqual(['0'])
  expect(attempts).toBe(0)
})

test('a browser without Web Audio never takes over the phone speaker', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'AudioContext', { value: undefined })
    Object.defineProperty(window, 'webkitAudioContext', { value: undefined })
  })
  let connections = 0
  const f = await fixture(page, {
    live: true,
    audio: (ws) => {
      connections++
      ws.close()
    },
  })
  await f.login()
  await expect(page.locator('#audio-info')).toHaveAttribute('data-mode', 'unsupported')
  await expect(page.locator('#audio-output')).toHaveValue('phone')
  await expect(page.locator('#audio-output')).toBeDisabled()
  await page.click('#sound')
  await expect(page.locator('#toast')).toContainText('声音留在手机上')
  await expect(page.locator('#display')).toBeVisible()
  expect(connections).toBe(0)
})

test('PC controls use the shared phone frame and the scoped read-only overview', async ({ page }) => {
  const { login, requests, actions, streams } = await fixture(page, { live: true })
  await login()
  await expect(page.locator('#display')).toBeVisible()
  await expect(page.locator('#android')).toHaveText('Android 15')
  await expect(page.locator('#device-size')).toHaveText('1080 × 2400')
  await expect(page.locator('#transport')).toHaveText('USB')
  await expect(page.locator('#battery')).toHaveText('52%')
  await expect(page.locator('#battery use')).toHaveAttribute('href', '#i-charging')
  await expect(page.locator('#connection-label')).toHaveText('已连接')
  await expect(page.locator('#dock #stream-mode')).toHaveValue('jpeg')
  expect(requests.overviews).toBe(1)
  await page.click('#refresh')
  await expect.poll(() => requests.overviews).toBe(2)
  await expect(page.locator('#refresh')).toBeEnabled()
  for (const key of [
    'back',
    'home',
    'recents',
    'play_pause',
    'mute',
    'volume_up',
    'power',
    'notifications',
    'collapse',
    'companion',
  ]) {
    await page.click('[data-shortcut="' + key + '"]')
  }
  await expect
    .poll(() => actions)
    .toEqual([
      ...['back', 'home', 'recents', 'play_pause', 'mute', 'volume_up', 'power'].map((key) => ({
        op: 'key',
        key,
      })),
      { op: 'notifications' },
      { op: 'collapse' },
      { op: 'companion' },
    ])
  await page.click('[data-shortcut="type"]')
  await expect(page.locator('#text')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(page.locator('#composer')).toBeHidden()
  expect(requests.screenshots).toBe(0)
  const download = page.waitForEvent('download')
  await page.click('[data-shortcut="capture"]')
  const item = await download
  expect(item.suggestedFilename()).toMatch(/^AAPhone-.*\.png$/)
  expect(await item.failure()).toBeNull()
  expect(requests.screenshots).toBe(1)
  const original = await page.locator('#display').boundingBox()
  await page.click('#focus')
  await expect(page.locator('#appbar')).toBeHidden()
  await expect(page.locator('#quick')).toBeHidden()
  await expect(page.locator('#inspector')).toBeHidden()
  await expect(page.locator('.nav-keys')).toBeVisible()
  await expect
    .poll(async () => (await page.locator('#display').boundingBox()).height)
    .toBeGreaterThan(original.height)
  await page.click('#more')
  await expect(page.locator('#tools #resolution')).toHaveValue('0')
  await page.keyboard.press('Escape')
  await expect(page.locator('#tools')).toBeHidden()
  await expect(page.locator('#quick')).toBeHidden()
  await page.keyboard.press('Escape')
  await expect(page.locator('#quick')).toBeVisible()
  await expect(page.locator('#dock #resolution')).toBeVisible()
  expect(streams).toEqual(['0'])
  await page.selectOption('#dock #resolution', '1080')
  await expect(page.locator('#quality')).toHaveValue('1080')
  await expect(page.locator('#dimensions')).toHaveText('486 × 1080')
  await page.click('#screen-options')
  await expect(page.locator('#connect-screen')).toBeInViewport({ ratio: 1 })
  await page.click('#tools [data-close]')
  await page.click('#sign-out')
  await expect(page.locator('#login')).toBeVisible()
  await expect(page.locator('#battery')).toHaveText('—')
  await expect(page.locator('#device')).toHaveText('Android')
})

test('a user pause stops video, persists across layout, settings and visibility until resume', async ({
  page,
}) => {
  const { login, streams, requests } = await fixture(page, { live: true })
  await login()
  await expect(page.locator('#display')).toBeVisible()
  await page.click('#pause')
  await expect(page.locator('#state')).toHaveAttribute('data-mode', 'paused')
  await expect(page.locator('#display')).toBeHidden()
  await expect(page.locator('#pause')).toHaveAccessibleName('恢复投屏')
  const polls = requests.resources
  await page.selectOption('#quality', '720')
  await page.setViewportSize({ width: 390, height: 844 })
  await page.click('#more')
  await page.selectOption('#fps-limit', '30')
  await page.click('#tools [data-close]')
  await page.evaluate(() => {
    for (const hidden of [true, false]) {
      Object.defineProperty(document, 'hidden', { value: hidden, configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
    }
    delete document.hidden
  })
  await page.waitForTimeout(2150)
  expect(requests.resources).toBe(polls)
  expect(streams).toEqual(['0'])
  await page.click('#resume')
  await expect(page.locator('#display')).toBeVisible()
  expect(streams).toEqual(['0', '720'])
  expect(requests.streams.at(-1)).toMatchObject({ size: '720', fps: '30' })
  await page.click('#more')
  await page.click('#hold')
  await expect(page.locator('#resume')).toBeVisible()
  await page.setViewportSize({ width: 1260, height: 830 })
  await page.click('#retry-stream')
  await expect(page.locator('#display')).toBeVisible()
  expect(streams).toEqual(['0', '720', '720'])
})

test('follow window waits for idle and never sends a named size or changes a manual choice', async ({
  page,
}) => {
  const { login, streams, requests } = await fixture(page, { live: true })
  await login()
  await expect(page.locator('#display')).toBeVisible()
  await page.selectOption('#quality', 'window')
  await expect(page.locator('#dimensions')).toHaveText('324 × 720')
  await expect(page.locator('#resolution')).toHaveValue('window')
  expect(streams).toEqual(['0', '720'])
  for (const height of [930, 1330, 1000]) await page.setViewportSize({ width: 1260, height })
  await expect(page.locator('#dimensions')).toHaveText('486 × 1080')
  expect(streams).toEqual(['0', '720', '1080'])
  await page.setViewportSize({ width: 1260, height: 1430 })
  await page.locator('#display').hover()
  await page.mouse.down()
  await page.waitForTimeout(1100)
  expect(streams).toEqual(['0', '720', '1080'])
  await page.mouse.up()
  await expect(page.locator('#dimensions')).toHaveText('720 × 1600')
  await page.setViewportSize({ width: 1260, height: 690 })
  await page.selectOption('#quality', '0')
  await expect(page.locator('#dimensions')).toHaveText('1080 × 2400')
  await page.waitForTimeout(1000)
  expect(streams).toEqual(['0', '720', '1080', '1600', '0'])
  expect(requests.streams.every((q) => q.fps === '60')).toBe(true)
  await expect(page.locator('#bitrate option').first()).not.toContainText('NaN')
})

test('fullscreen handle moves without sending a touch and gives access to controls and exit', async ({
  browser,
}) => {
  const page = await browser.newPage({
    isMobile: true,
    hasTouch: true,
    viewport: { width: 390, height: 844 },
  })
  try {
    const { login, events, streams } = await fixture(page, { live: true })
    await login()
    await page.tap('#fullscreen')
    const button = page.locator('#handle')
    await expect(button).toBeVisible()
    await expect(page.locator('#toolbar')).toBeHidden()
    const box = await button.boundingBox()
    await dragPointer(page, [
      [box.x + 22, box.y + 22],
      [185, 345],
      [38, 577],
    ])
    await expect.poll(async () => (await button.boundingBox()).x).toBeLessThan(50)
    await expect(page.locator('#toolbar')).toBeHidden()
    await button.tap()
    await expect(button).toHaveAttribute('aria-expanded', 'true')
    await page.tap('#more')
    await page.tap('#compose')
    await expect(page.locator('#text')).toBeFocused()
    await page.tap('#composer [data-close]')
    expect(events).toEqual([])
    await page.touchscreen.tap(box.x + 22, box.y + 22)
    await expect.poll(() => events.length).toBe(2)
    await expect(page.locator('#toolbar')).toBeHidden()
    await button.tap()
    await page.tap('#leave')
    await expect(page.locator('#fullscreen')).toBeVisible()
    await expect(button).toBeHidden()
    expect(streams).toEqual(['0'])
  } finally {
    await page.close()
  }
})

test('a real fullscreenchange restores the desktop without reopening the stream', async ({ page }) => {
  const { login, streams } = await fixture(page, { live: true, nativeFullscreen: true })
  await login()
  await expect(page.locator('#display')).toBeVisible()
  await page.click('#fullscreen')
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement === document.documentElement))
    .toBe(true)
  await expect(page.locator('#appbar')).toBeHidden()
  await page.evaluate(() => document.exitFullscreen())
  await expect(page.locator('#appbar')).toBeVisible()
  await expect(page.locator('#dock #stream-mode')).toHaveValue('jpeg')
  expect(streams).toEqual(['0'])
})

test('mobile status borrows the same facts and meters only while visible and cancels on close', async ({
  browser,
}) => {
  const page = await browser.newPage({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
  })
  try {
    const { login, requests, streams } = await fixture(page, { live: true })
    await login()
    await expect(page.locator('#display')).toBeVisible()
    await page.tap('#more')
    await expect(page.locator('#sections [data-section=picture]')).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await expect(page.locator('#resolution')).toBeInViewport({ ratio: 1 })
    await expect(page.locator('#phone-status')).toBeHidden()
    expect(requests.resources).toBe(0)
    expect(requests.overviews).toBe(0)
    expect(requests.rotations).toEqual([])
    await page.tap('#sections [data-section=status]')
    await expect(page.locator('#phone-status #resources')).toContainText('37%')
    await expect(page.locator('#phone-status #android')).toHaveText('Android 15')
    await expect(page.locator('#stream-info')).toBeVisible()
    await expect(page.locator('#phone-status #resources progress')).toHaveCount(2)
    expect(requests.overviews).toBe(1)
    await page.tap('#sections [data-section=device]')
    await expect(page.locator('#phone-status')).toBeHidden()
    await expect(page.locator('#rotation')).toHaveValue('portrait')
    const count = requests.resources
    await page.waitForTimeout(2100)
    expect(requests.resources).toBe(count)
    await page.tap('#sections [data-section=status]')
    await expect(page.locator('#phone-status #resources')).toBeVisible()
    expect(requests.overviews).toBe(1)
    await page.tap('#tools [data-close]')
    await expect(page.locator('#quick #resources')).toBeHidden()
    const closed = requests.resources
    await page.waitForTimeout(2100)
    expect(requests.resources).toBe(closed)
    await page.tap('#more')
    await expect(page.locator('#sections [data-section=picture]')).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await page.touchscreen.tap(100, 90)
    await expect(page.locator('#tools')).toBeHidden()
    expect(streams).toEqual(['0'])
  } finally {
    await page.close()
  }
})

test('the dock and compact sheet share a single form across rotations, resizes and sign-out', async ({
  page,
}) => {
  const { login, video, streams, requests } = await fixture(page, { live: true })
  await login()
  await expect(page.locator('#display')).toBeVisible()
  const mode = page.locator('#stream-mode')
  const original = await mode.elementHandle()
  await page.selectOption('#dock #fps-limit', '30')
  await page.selectOption('#quality', '1080')
  await expect(page.locator('#dimensions')).toHaveText('486 × 1080')
  const count = streams.length
  for (const [width, height, panel, dock] of [
    [1260, 830, true, true],
    [840, 670, true, false],
    [880, 600, true, true],
    [1366, 768, true, true],
    [390, 844, false, false],
    [1440, 900, true, true],
  ]) {
    await page.setViewportSize({ width, height })
    await expect(page.locator('#inspector')).toHaveCount(1)
    await expect.poll(() => page.locator('#inspector').isVisible()).toBe(dock)
    await expect.poll(() => page.locator('#quick').isVisible()).toBe(panel)
    await expect(page.locator('#stream-controls')).toHaveCount(1)
    await expect(page.locator('#resolution')).toHaveValue('1080')
    await expect(page.locator('#fps-limit')).toHaveValue('30')
  }
  await page.click('#more')
  await page.setViewportSize({ width: 375, height: 812 })
  await expect(page.locator('#sections')).toBeVisible()
  await page.click('#sections [data-section=status]')
  await expect(page.locator('#phone-status #resources')).toBeVisible()
  await page.setViewportSize({ width: 1260, height: 830 })
  await expect(page.locator('#quick #resources')).toBeVisible()
  await expect(page.locator('#tools #stream-mode')).toBeVisible()
  await page.click('#tools [data-close]')
  await expect(page.locator('#dock #stream-mode')).toBeVisible()
  await video(2400, 1080)
  await expect(page.locator('#quick')).toBeHidden()
  await expect(page.locator('#inspector')).toBeHidden()
  await video(1080, 2400)
  await expect(page.locator('#dock #stream-mode')).toBeVisible()
  expect(await original.evaluate((n) => n === document.getElementById('stream-mode'))).toBe(true)
  expect(streams.length).toBe(count)
  expect(requests.streams.at(-1)).toMatchObject({ size: '1080', fps: '30' })
})

test('the mobile editor keeps text and confirmation above a floating keyboard in fullscreen', async ({
  browser,
}) => {
  const page = await browser.newPage({
    isMobile: true,
    hasTouch: true,
    viewport: { width: 390, height: 844 },
  })
  try {
    const { login, streams, actions, events } = await fixture(page, { live: true })
    await login()
    await page.tap('#fullscreen')
    await revealToolbar(page)
    await page.tap('#more')
    await page.tap('#compose')
    const editor = page.locator('#text')
    await expect(editor).toBeFocused()
    await editor.fill('模拟输入')
    const keyboard = async (top, height) => {
      await page.evaluate(
        ([offsetTop, height]) => {
          Object.defineProperties(window.visualViewport, {
            offsetTop: { configurable: true, value: offsetTop },
            height: { configurable: true, value: height },
          })
          window.visualViewport.dispatchEvent(new Event('resize'))
        },
        [top, height],
      )
      for (const selector of ['#write', '#text', '#composer [data-close]', '#input-hint']) {
        await expect
          .poll(
            async () => {
              const box = await page.locator(selector).boundingBox()
              return !!box && box.y >= top - 1 && box.y + box.height <= top + height + 1
            },
            { message: selector + ' must stay in the visible viewport' },
          )
          .toBe(true)
      }
      await expect(editor).toHaveValue('模拟输入')
      await expect(page.locator('#write')).toContainText('替换手机剪贴板')
      await expect(page.locator('#input-hint')).not.toContainText('Ctrl', { useInnerText: true })
    }
    await keyboard(0, 440)
    await keyboard(67, 376)
    await page.setViewportSize({ width: 844, height: 390 })
    await keyboard(0, 158)
    await keyboard(35, 180)
    await page.tap('#composer [data-close]')
    await expect(page.locator('#composer')).toBeHidden()
    await expect(page.locator('body')).toHaveClass(/full/)
    expect(streams).toEqual(['0'])
    expect(actions).toEqual([])
    expect(events).toEqual([])
  } finally {
    await page.close()
  }
})

test('English is the browser default and changing language preserves autofill and a live stream', async ({
  page,
}) => {
  const errors = []
  page.on('pageerror', (e) => errors.push(e.stack))
  const { requests, login, events, actions } = await fixture(page, {
    language: 'en',
    live: true,
    autofill: true,
  })
  const html = page.locator('html')
  await expect(html).toHaveAttribute('lang', 'en')
  await expect(page.locator('#login-language')).toHaveValue('en')
  await expect(page.locator('#connect')).toHaveText('Connect')
  await expect(page.locator('#show-password')).toHaveAccessibleName('Show password')
  await page.check('#remember')
  await page.selectOption('#login-language', 'zh-CN')
  await expect(page.locator('#password')).toHaveValue('test-fixture')
  await expect(page.locator('#remember')).toBeChecked()
  await expect(page.locator('#connect')).toHaveText('连接')
  await expect(page.locator('#show-password')).toHaveAccessibleName('显示密码')
  expect(requests.credentials).toEqual([])
  await login()
  await expect(page.locator('#display')).toBeVisible()
  await page.click('#more')
  const started = requests.streams.length
  const prev = [...events]
  const quality = await page.inputValue('#quality')
  await expect(page.locator('#language')).toHaveValue('zh-CN')
  await page.selectOption('#language', 'en')
  expect(errors).toEqual([])
  await expect(html).toHaveAttribute('lang', 'en')
  await expect(page.locator('#language')).toHaveValue('en')
  await expect(page.locator('#settings-title')).toHaveText('Settings and controls')
  await expect(page.locator('#stream-mode option:checked')).toHaveText('JPEG (compat.)')
  await expect(page.locator('#stream-mode')).toHaveValue('jpeg')
  await expect(page.locator('#quality')).toHaveValue(quality)
  await expect(page.locator('#connection-label')).toHaveText('Connected')
  await expect(page.locator('#theme option:checked')).toHaveText('Dark')
  await expect(page.locator('#connect-screen option:checked')).toHaveText('Keep as is')
  await expect(page.locator('#state')).toHaveText('JPEG')
  expect(requests.streams).toHaveLength(started)
  expect(events).toEqual(prev)
  expect(actions).toEqual([])
  await page.selectOption('#language', 'zh-CN')
  await page.click('#logout')
  await expect(page.locator('#login-language')).toHaveValue('zh-CN')
  await page.reload()
  await expect(page.locator('#connect')).toHaveText('连接')
})

test('English login fits a small phone in portrait and landscape', async ({ page }) => {
  await fixture(page, { language: 'en' })
  for (const [width, height] of [
    [320, 568],
    [390, 844],
    [568, 320],
    [844, 390],
  ]) {
    await page.setViewportSize({ width, height })
    await expect(page.locator('#connect')).toBeInViewport({ ratio: 1 })
    await expect(page.locator('#password')).toBeInViewport({ ratio: 1 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
  }
})

test('language stays usable without storage and preserves the password field', async ({ page }) => {
  await page.addInitScript(() => {
    const set = Storage.prototype.setItem
    Storage.prototype.setItem = function (name, value) {
      if (name === 'aaphone.language') throw new DOMException('Unavailable', 'QuotaExceededError')
      set.call(this, name, value)
    }
  })
  const { requests } = await fixture(page, { language: 'en', autofill: true })
  await page.selectOption('#login-language', 'zh-CN')
  await expect(page.locator('#toast')).toContainText('本次语言切换仅当前会话有效')
  await expect(page.locator('#password')).toHaveValue('test-fixture')
  await page.selectOption('#login-language', 'en')
  await expect(page.locator('#toast')).toContainText('Language changed for this session only')
  expect(requests.credentials).toEqual([])
})

test('a language change on mobile preserves unsent text and leaves the phone untouched', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 740 })
  const { login, actions, requests } = await fixture(page, { language: 'en', live: true })
  await login()
  await expect(page.locator('#display')).toBeVisible()
  await page.click('#more')
  await page.selectOption('#language', 'zh-CN')
  await expect(page.locator('#language')).toHaveValue('zh-CN')
  await page.click('#compose')
  const text = page.locator('#text')
  await text.fill('Connected 中文 {1} $&')
  const count = requests.streams.length
  await page.evaluate(() =>
    window.dispatchEvent(new StorageEvent('storage', { key: 'aaphone.language', newValue: 'en' })),
  )
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await expect(text).toHaveValue('Connected 中文 {1} $&')
  await expect(page.locator('#language')).toHaveValue('en')
  expect(requests.streams).toHaveLength(count)
  expect(actions).toEqual([])
})

test('snapshot timed region taps use the displayed extent without extra overview requests', async ({
  page,
}) => {
  const { login, requests, actions } = await fixture(page, { language: 'en' })
  await login()
  await expect(page.locator('#display')).toBeVisible()
  await page.click('#timed-tap')
  await page.selectOption('#timed-tap-mode', 'center')
  await page.fill('#timed-tap-count', '10')
  await page.fill('#timed-tap-interval', '10')
  await page.fill('#timed-tap-jitter', '0')
  const before = requests.overviews
  await page.click('#timed-tap-toggle')
  await expect(page.locator('#timed-tap-panel')).toContainText('Completed: 10 / 10')
  expect(requests.overviews).toBe(before)
  expect(actions).toEqual(
    Array(10).fill({ op: 'frame_tap', x: 240, y: 540, width: 480, height: 1080, interval_ms: 10 }),
  )
})

test('timed region taps default to the full display, validate parameters and draw confirmed hits', async ({
  page,
}) => {
  const { login, events, actions, requests } = await fixture(page, { live: true, language: 'en' })
  await login()
  await expect(page.locator('#display')).toBeVisible()
  await page.click('#timed-tap')
  await expect(page.locator('#timed-tap-mode')).toHaveValue('random')
  await expect(page.locator('#timed-tap-interval')).toHaveValue('100')
  await expect(page.locator('#timed-tap-count')).toHaveValue('9999')
  await expect(page.locator('#timed-tap-jitter')).toHaveValue('30')
  await expect(page.locator('#timed-tap-panel')).toContainText('Full screen selected')
  const toggle = page.locator('#timed-tap-toggle')
  await expect(toggle).toBeEnabled()
  for (const [field, invalid, valid] of [
    ['interval', '9', '10'],
    ['count', '10000', '12'],
    ['jitter', '101', '30'],
  ]) {
    await page.fill('#timed-tap-' + field, invalid)
    await toggle.click()
    await expect(toggle).toHaveText('Start')
    await page.fill('#timed-tap-' + field, valid)
  }
  expect(events.filter((a) => a.op === 'tap')).toEqual([])
  const probes = requests.overviews
  await toggle.click()
  await expect(page.locator('#timed-tap-panel')).toContainText('Completed: 12 / 12')
  const taps = events.filter((a) => a.op === 'tap')
  expect(taps).toHaveLength(12)
  expect(taps.every((tap) => tap.interval_ms >= 10 && tap.interval_ms <= 13)).toBeTruthy()
  expect(actions).toEqual([])
  expect(requests.overviews - probes).toBeLessThan(2)
  await expect(page.locator('#timed-tap-speed')).toContainText('taps/s')
  expect(taps.every((t, i) => t.seq === i + 1 && t.x < t.width && t.y < t.height)).toBeTruthy()
  expect(new Set(taps.map((a) => a.x + ',' + a.y)).size).toBeGreaterThan(9)
  for (const selector of ['#timed-tap-heatmap', '.timed-tap-outline canvas']) {
    const map = page.locator(selector)
    await expect(map).toBeVisible()
    expect(
      await map.evaluate((c) =>
        c
          .getContext('2d')
          .getImageData(0, 0, c.width, c.height)
          .data.some((n) => n > 0),
      ),
    ).toBe(true)
  }
  await page.click('#timed-tap-full')
  await expect(page.locator('.timed-tap-summary')).toContainText('0 / 100')
})

test('timed region taps wait exactly five configured intervals without jitter after release', async ({
  page,
}) => {
  const { login, events } = await fixture(page, { live: true, language: 'en' })
  await login()
  await page.click('#timed-tap')
  await page.fill('#timed-tap-interval', '10')
  await page.fill('#timed-tap-jitter', '100')
  await page.fill('#timed-tap-count', '1')
  await page.locator('#display').hover()
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') })
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'))
  await page.keyboard.press('Control+d')
  await page.mouse.down()
  const panel = page.locator('#timed-tap-panel')
  await expect(panel).toContainText('Resumes after 50 ms idle')
  await page.clock.runFor(100)
  await page.mouse.up()
  await page.clock.runFor(49)
  await expect(panel).toContainText('Keep paused')
  expect(events.some((e) => e.op === 'tap')).toBe(false)
  await page.clock.runFor(1)
  await expect(panel).toContainText('Completed: 1 / 1')
})

test('timed region taps resume the same run only after the last manual input is idle', async ({
  page,
}) => {
  const { login, events } = await fixture(page, { live: true, language: 'en' })
  const taps = () => events.filter((e) => e.op === 'tap').length
  await login()
  const canvas = page.locator('#display')
  await expect(canvas).toBeVisible()
  await page.click('#timed-tap')
  await page.fill('#timed-tap-interval', '350')
  await page.fill('#timed-tap-jitter', '0')
  await page.fill('#timed-tap-count', '3')
  await canvas.hover()
  // Hold the clock at the first tap while the mock WebSocket acknowledges it.
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') })
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'))
  await page.keyboard.press('Control+d')
  await page.clock.runFor(350)
  await expect.poll(taps).toBe(1)
  await page.mouse.down()
  await expect(page.locator('#timed-tap-toggle')).toHaveText('Keep paused')
  await expect(page.locator('#timed-tap-panel')).toContainText('Resumes after 1750 ms idle')
  await page.clock.runFor(2200)
  expect(taps()).toBe(1)
  await page.mouse.up()
  await page.clock.runFor(1200)
  await page.keyboard.press('ArrowDown')
  await page.clock.runFor(1150)
  expect(taps()).toBe(1)
  await page.mouse.wheel(0, 80)
  await expect.poll(() => events.filter((e) => e.action === 'down').length).toBe(2)
  await page.clock.runFor(1749)
  expect(taps()).toBe(1)
  await page.clock.runFor(1)
  await expect(page.locator('#timed-tap-panel')).toContainText('Running: 2 / 3')
  expect(taps()).toBe(2)
  await page.clock.runFor(350)
  await expect(page.locator('#timed-tap-panel')).toContainText('Completed: 3 / 3')
  expect(taps()).toBe(3)
  await expect(page.locator('.timed-tap-summary')).not.toContainText('0 / 100')
})

test('timed region taps never resume after the last pending tap or an uncertain write', async ({
  page,
}) => {
  const { login, events, tapReply } = await fixture(page, {
    live: true,
    language: 'en',
    acknowledgeTaps: false,
  })
  await login()
  const canvas = page.locator('#display')
  await expect(canvas).toBeVisible()
  await page.click('#timed-tap')
  await page.fill('#timed-tap-interval', '20')
  await page.fill('#timed-tap-count', '1')
  const taps = () => events.filter((e) => e.op === 'tap').length
  for (const ok of [true, false]) {
    await page.click('#timed-tap-toggle')
    await expect.poll(taps).toBe(ok ? 1 : 2)
    await canvas.click()
    await expect(page.locator('#timed-tap-toggle')).toHaveText('Keep paused')
    tapReply(ok ? 1 : 2, ok)
    await expect(page.locator('#timed-tap-panel')).toContainText(
      ok ? 'Completed: 1 / 1' : 'Tap not confirmed',
    )
    await page.waitForTimeout(2100)
    expect(taps()).toBe(ok ? 1 : 2)
  }
})

test('timed region taps wait for matching stream writes and never replay failures', async ({ page }) => {
  const { login, events, actions, tapReply } = await fixture(page, {
    live: true,
    language: 'en',
    acknowledgeTaps: false,
  })
  await login()
  await expect(page.locator('#display')).toBeVisible()
  await page.click('#timed-tap')
  await page.fill('#timed-tap-interval', '10')
  await page.fill('#timed-tap-count', '3')
  await page.click('#timed-tap-toggle')
  await expect.poll(() => events.length).toBe(1)
  tapReply(99, true)
  await page.waitForTimeout(100)
  expect(events).toHaveLength(1)
  await expect(page.locator('.timed-tap-summary')).toContainText('0 / 100')
  tapReply(1, true)
  await expect.poll(() => events.length).toBe(2)
  tapReply(2, false)
  await expect(page.locator('#timed-tap-panel')).toContainText('Tap not confirmed')
  expect(events).toHaveLength(2)
  expect(actions).toEqual([])
})

test('timed region taps select without forwarding, pause with shortcut, resume and stop on resize', async ({
  page,
}) => {
  const { login, events, video } = await fixture(page, { live: true })
  await login()
  const canvas = page.locator('#display')
  await expect(canvas).toBeVisible()
  await page.click('#timed-tap')
  await page.fill('#timed-tap-interval', '1000')
  await page.fill('#timed-tap-jitter', '0')
  await page.selectOption('#timed-tap-mode', 'center')
  await page.fill('#timed-tap-count', '3')
  await page.click('#timed-tap-pick')
  const rect = await canvas.boundingBox()
  await page.mouse.move(rect.x + rect.width * 0.2, rect.y + rect.height * 0.2)
  await page.mouse.down()
  await page.mouse.move(rect.x + rect.width * 0.4, rect.y + rect.height * 0.4, { steps: 4 })
  await page.mouse.up()
  await expect(page.locator('#timed-tap-toggle')).toBeEnabled()
  expect(events.filter((a) => a.op === 'tap')).toEqual([])
  await page.keyboard.press('Meta+d')
  await expect.poll(() => events.filter((a) => a.op === 'tap').length).toBe(1)
  await page.keyboard.press('Meta+d')
  await page.waitForTimeout(1300)
  expect(events.filter((a) => a.op === 'tap')).toHaveLength(1)
  const tap = events.find((a) => a.op === 'tap')
  expect(tap.x / tap.width).toBeCloseTo(0.3, 1)
  expect(tap.y / tap.height).toBeCloseTo(0.3, 1)
  await page.keyboard.press('Control+d')
  await expect.poll(() => events.filter((a) => a.op === 'tap').length).toBe(2)
  await video(720, 324)
  await expect(page.locator('#timed-tap-toggle')).toBeDisabled()
  await page.waitForTimeout(1300)
  expect(events.filter((a) => a.op === 'tap')).toHaveLength(2)
})

test('mobile timed region taps remember settings and selected area but never auto-start on reload', async ({
  browser,
}) => {
  const page = await browser.newPage({
    isMobile: true,
    hasTouch: true,
    viewport: { width: 320, height: 568 },
  })
  try {
    const { login, events } = await fixture(page, { live: true, language: 'en' })
    await login()
    const canvas = page.locator('#display')
    await expect(canvas).toBeVisible()
    await page.tap('#more')
    await page.tap('#timed-tap-tools')
    await expect(page.locator('#timed-tap-panel')).toBeVisible()
    await page.fill('#timed-tap-interval', '1400')
    await page.fill('#timed-tap-jitter', '7')
    await page.fill('#timed-tap-count', '3')
    await page.selectOption('#timed-tap-mode', 'center')
    await page.tap('#timed-tap-pick')
    await expect(page.locator('#timed-tap-panel')).toBeHidden()
    const b = await canvas.boundingBox()
    await dragPointer(page, [
      [b.x + b.width * 0.25, b.y + b.height * 0.15],
      [b.x + b.width * 0.5, b.y + b.height * 0.35],
    ])
    await expect(page.locator('#timed-tap-toggle')).toBeEnabled()
    expect(events).toEqual([])
    expect(events.filter((a) => a.op === 'tap')).toEqual([])
    await page.tap('#timed-tap-toggle')
    await expect.poll(() => events.filter((a) => a.op === 'tap').length).toBe(1)
    await page.tap('#timed-tap-toggle')
    await page.reload()
    await expect(canvas).toBeVisible()
    await page.waitForTimeout(1600)
    expect(events.filter((a) => a.op === 'tap')).toHaveLength(1)
    await page.tap('#more')
    await page.tap('#timed-tap-tools')
    await expect(page.locator('#timed-tap-interval')).toHaveValue('1400')
    await expect(page.locator('#timed-tap-jitter')).toHaveValue('7')
    await expect(page.locator('#timed-tap-count')).toHaveValue('3')
    await expect(page.locator('#timed-tap-mode')).toHaveValue('center')
    await expect(page.locator('#timed-tap-panel')).toContainText('Saved region restored')
    await expect(page.locator('#timed-tap-toggle')).toBeEnabled()
    const panel = await page.locator('#timed-tap-panel').boundingBox()
    expect(panel.x).toBeGreaterThanOrEqual(0)
    expect(panel.x + panel.width).toBeLessThanOrEqual(320)
    await page.tap('#timed-tap-close')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.tap('#timed-tap')
    await expect(page.locator('#timed-tap-panel')).toBeVisible()
  } finally {
    await page.close()
  }
})

test('web video preferences restore playback engine, codec, resolution, bitrate and FPS on reload', async ({
  page,
}) => {
  const { login, requests } = await unavailableDirectStream(page)
  await login(false)
  await expect(page.locator('#recovery')).toBeVisible()
  await page.click('#open-settings')
  await page.selectOption('#stream-mode', 'h265')
  await page.selectOption('#playback-backend', 'worker')
  await page.selectOption('#resolution', '1080')
  await page.selectOption('#fps-limit', '30')
  await page.selectOption('#bitrate', '8')
  await page.reload()
  await expect(page.locator('#recovery')).toBeVisible()
  await page.click('#open-settings')
  await expect(page.locator('#stream-mode')).toHaveValue('h265')
  await expect(page.locator('#playback-backend')).toHaveValue('worker')
  await expect(page.locator('#resolution')).toHaveValue('1080')
  await expect(page.locator('#fps-limit')).toHaveValue('30')
  await expect(page.locator('#bitrate')).toHaveValue('8')
  expect(requests.streams.at(-1)).toEqual({ size: '1080', fps: '30', codec: 'h265', mbps: '8' })
})

test('public UDP requires the desktop STUN switch to be enabled', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('aaphone.videoSettings.v1', JSON.stringify({ engine: 'rtc-stun' }))
    window.RTCPeerConnection = class {
      constructor() {
        window.unexpectedIce = true
      }
    }
  })
  let prompted = false
  page.on('dialog', (dialog) => {
    prompted = true
    return dialog.dismiss()
  })
  const { login, requests } = await fixture(page, { avc: true })
  await login(false)
  await expect(page.locator('#toast')).toContainText('先在电脑')
  await page.click('#more')
  const engine = page.locator('#playback-backend')
  await expect(engine).toHaveValue('auto')
  await engine.selectOption('rtc-stun')
  await expect(engine).toHaveValue('auto')
  await expect(page.locator('#toast')).toContainText('先在电脑')
  expect(prompted).toBe(false)
  expect(requests.streams.some((s) => s.transport === 'stun')).toBe(false)
  expect(await page.evaluate(() => !!window.unexpectedIce)).toBe(false)
})

test('public UDP persists without prompts, sends gathered SDP and falls back to WebSocket', async ({
  page,
}) => {
  await page.addInitScript(() => {
    window.RTCPeerConnection = class extends EventTarget {
      constructor(config) {
        super()
        window.publicIceServers = config.iceServers
        this.iceGatheringState = 'complete'
      }
      addTransceiver() {}
      async createOffer() {
        return { type: 'offer', sdp: 'v=0\r\na=rtpmap:96 H264/90000\r\n' }
      }
      async setLocalDescription(description) {
        this.localDescription = {
          ...description,
          sdp:
            description.sdp +
            'a=candidate:1 1 udp 100 8.8.8.8 54321 typ srflx raddr 10.0.0.2 rport 54321\r\n',
        }
      }
      close() {}
    }
  })
  let prompted = false
  page.on('dialog', (dialog) => {
    prompted = true
    return dialog.dismiss()
  })
  const { login, requests } = await fixture(page, { avc: true, publicUdp: true })
  await login(false)
  await page.click('#more')
  await page.selectOption('#playback-backend', 'rtc-stun')
  expect(prompted).toBe(false)
  await expect.poll(() => !!requests.publicOffer).toBe(true)
  expect(requests.publicOffer).toContain('typ srflx')
  expect(await page.evaluate(() => window.publicIceServers[0].urls)).toContain(
    'stun:stun.chat.bilibili.com:3478',
  )
  await expect
    .poll(() => requests.streams.slice(-2).map((stream) => stream.transport || 'direct'))
    .toEqual(['stun', 'direct'])
  await expect(page.locator('#playback-backend')).toHaveValue('rtc-stun')
  await expect(page.locator('#rtc-diagnostic-panel')).toBeVisible()
  await expect(page.locator('#rtc-diagnostics')).not.toBeVisible()
  await page.locator('#rtc-diagnostic-panel summary').click()
  await expect(page.locator('#rtc-diagnostics')).toBeVisible()
  await expect(page.locator('#rtc-diagnostics')).toContainText('Browser STUN (complete): 1')
  await expect(page.locator('#rtc-diagnostics')).not.toContainText(/8\.8\.8\.8|54321|raddr/)
  await expect(page.locator('#rtc-diagnostics')).toContainText('SDP: offer sent')
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem('aaphone.videoSettings.v1')).engine),
  ).toBe('rtc-stun')
  await page.reload()
  await expect(page.locator('#remote')).toBeVisible()
  await expect(page.locator('#playback-backend')).toHaveValue('rtc-stun')
  await expect.poll(() => requests.streams.filter((s) => s.transport === 'stun').length).toBe(2)
  expect(prompted).toBe(false)
})
