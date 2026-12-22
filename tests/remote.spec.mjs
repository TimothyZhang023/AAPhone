import { test, expect } from '@playwright/test'
import { fileURLToPath } from 'node:url'

const origin = 'https://remote.invalid:8843'
const assets = new Map([
  ['/', 'remote/index.html'],
  ['/remote.mjs', 'remote/remote.mjs'],
  ['/remote.css', 'remote/remote.css'],
  ['/app.webmanifest', 'remote/app.webmanifest'],
  ['/icon.png', 'src-tauri/icons/icon.png'],
])

// Static page, mocked network boundary. Never connect to an ADB server, real LAN or phone here.
async function fixture(page) {
  const actions = []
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
  await page.routeWebSocket('wss://remote.invalid:8843/api/stream**', (ws) => ws.send('fallback'))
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
