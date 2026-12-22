import { test, expect } from '@playwright/test'
import { fileURLToPath } from 'node:url'

const origin = 'https://remote.invalid:8843'
const assets = new Map([
  ['/', 'remote/index.html'],
  ['/remote.mjs', 'remote/remote.mjs'],
  ['/input.mjs', 'remote/input.mjs'],
  ['/remote.css', 'remote/remote.css'],
  ['/app.webmanifest', 'remote/app.webmanifest'],
  ['/icon.png', 'src-tauri/icons/icon.png'],
])

// Static page, mocked network boundary. Never connect to an ADB server, real LAN or phone here.
async function fixture(page, { live = false } = {}) {
  const actions = []
  const events = []
  const streams = []
  let active
  const video = async (width, height) => {
    const bytes = await page.evaluate(
      ([width, height]) => {
        const c = document.createElement('canvas')
        c.width = width
        c.height = height
        const g = c.getContext('2d')
        g.fillStyle = '#306657'
        g.fillRect(0, 0, width, height)
        return c.toDataURL('image/jpeg').split(',')[1]
      },
      [width, height],
    )
    active.send(Buffer.from(bytes, 'base64'))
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
    if (path === '/api/login') {
      loggedIn = req.postDataJSON().password === 'test-fixture'
      return route.fulfill({ status: loggedIn ? 204 : 401 })
    }
    if (!loggedIn) return route.fulfill({ status: 401 })
    if (path === '/api/status') return route.fulfill({ json: { model: 'Android 本地测试设备', online } })
    if (path === '/api/frame')
      return route.fulfill({ contentType: 'image/png', body: Buffer.from(frame, 'base64') })
    if (path === '/api/input') {
      actions.push(req.postDataJSON())
      return route.fulfill({ status: 204 })
    }
    if (path === '/api/logout') loggedIn = false
    return route.fulfill({ status: path === '/api/logout' ? 204 : 404 })
  })
  await page.routeWebSocket('wss://remote.invalid:8843/api/stream**', async (ws) => {
    const params = new URL(ws.url()).searchParams
    if (!live || !params.has('jpeg')) return ws.send('fallback')
    const size = Number(params.get('size'))
    streams.push(params.get('size'))
    active = ws
    ws.onMessage((raw) => {
      if (raw === 'keepalive') return
      const event = JSON.parse(raw)
      if (event.op !== 'prepare') events.push(event)
    })
    const height = size || 2400
    await video(Math.round(height * 0.45), height)
  })
  await page.addInitScript(() => {
    Object.defineProperty(document.documentElement || Element.prototype, 'requestFullscreen', {
      value: undefined,
    })
    Object.defineProperty(Element.prototype, 'webkitRequestFullscreen', { value: undefined })
  })
  await page.goto(origin)
  await expect(page.locator('#login')).toBeVisible()
  const login = async () => {
    await page.fill('#password', 'test-fixture')
    await page.click('#connect')
    await expect(page.locator('#remote')).toBeVisible()
  }
  return {
    actions,
    events,
    streams,
    video,
    login,
    revoke: () => {
      loggedIn = false
    },
    setOnline: (v) => {
      online = v
    },
  }
}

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
  await expect.poll(async () => (await display.boundingBox()).height).toBeGreaterThan(first.height)
  await display.click()
  await expect.poll(() => actions.length).toBe(1)
  expect(actions[0].op).toBe('tap')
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
  await page.click('[data-key="back"]')
  await expect.poll(() => actions).toEqual([{ op: 'key', key: 'back' }])
  await page.click('#more')
  await page.click('#logout')
  await expect(page.locator('#login')).toBeVisible()
  await expect(page.locator('#remote')).toBeHidden()
  expect(actions).toHaveLength(1)
})

async function assertLayout(page) {
  const canvas = page.locator('#display')
  const bar = page.locator('#navigation')
  await expect(canvas).toBeInViewport({ ratio: 0.99 })
  await expect(bar).toBeInViewport({ ratio: 0.99 })
  const rect = await canvas.boundingBox()
  const buttons = await bar.boundingBox()
  expect(Math.abs(buttons.x - rect.x)).toBeLessThan(1)
  expect(Math.abs(buttons.width - rect.width)).toBeLessThan(1)
  expect(Math.abs(buttons.y - rect.y - rect.height)).toBeLessThan(1)
  const dims = await canvas.evaluate((c) => [c.width, c.height])
  expect(Math.abs(rect.width / rect.height - dims[0] / dims[1])).toBeLessThan(0.002)
  for (const which of ['back', 'home', 'recents']) {
    const b = await bar.locator('[data-key="' + which + '"]').boundingBox()
    expect(Math.abs(b.width - rect.width / 3)).toBeLessThan(1)
  }
  return { rect, dims }
}

test('native resolution, live quality and bottom navigation track the picture across layouts', async ({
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
    [844, 390, true],
    [844, 390, false],
    [320, 568, false],
  ]) {
    await page.setViewportSize({ width: w, height: h })
    if (full !== (await page.locator('#leave').isVisible()))
      await page.click(full ? '#fullscreen' : '#leave')
    await expect(page.locator('#quality')).toBeInViewport()
    for (const [cw, ch] of [
      [1080, 2400],
      [2400, 1080],
    ]) {
      await video(cw, ch)
      const { rect, dims } = await assertLayout(page)
      expect(dims).toEqual([cw, ch])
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
  await page.click('#fullscreen')
  for (const size of ['1920', '1600', '1080', '720', '0']) {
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
  for (const key of ['back', 'home', 'recents']) await page.click('nav [data-key="' + key + '"]')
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
  expect(events.length).toBe(14)
  expect(actions).toHaveLength(0)
  await page.keyboard.press('Control+Enter')
  await expect.poll(() => actions).toEqual([{ op: 'text', text: '输入测试', paste: true }])
  await page.click('#more')
  await page.keyboard.type('blocked')
  await page.click('#logout')
  await page.fill('#password', 'not-phone-input')
  await page.keyboard.press('Backspace')
  expect(events.length).toBe(14)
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
  await expect.poll(() => actions.length).toBe(6)
  expect(actions.map((a) => a.op)).toEqual(['tap', 'text', 'text', 'key', 'swipe', 'swipe'])
  expect(actions[4].x1).toBe(actions[4].x2)
  expect(actions[4].duration_ms).toBeGreaterThanOrEqual(450)
  expect(actions[5].x2).toBeGreaterThan(actions[5].x1)
})
