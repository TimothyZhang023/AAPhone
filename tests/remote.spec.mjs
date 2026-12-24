import { test, expect } from '@playwright/test'
import { hevcFixture } from './hevc-fixture.mjs'
import { fileURLToPath } from 'node:url'

const origin = 'https://remote.invalid:8843'
const assets = new Map([
  ['/', 'remote/index.html'],
  ['/remote.mjs', 'remote/remote.mjs'],
  ['/audio.mjs', 'remote/audio.mjs'],
  ['/input.mjs', 'remote/input.mjs'],
  ['/display.mjs', 'remote/display.mjs'],
  ['/mse.mjs', 'remote/mse.mjs'],
  ['/rtc.mjs', 'remote/rtc.mjs'],
  ['/remote.css', 'remote/remote.css'],
  ['/app.webmanifest', 'remote/app.webmanifest'],
  ['/icon.png', 'src-tauri/icons/icon.png'],
])

// Static page, mocked network boundary. Never connect to an ADB server, real LAN or phone here.
async function fixture(page, { live = false, hevc = false, rtc = false, audio } = {}) {
  const actions = []
  const events = []
  const streams = []
  if (!audio) await page.addInitScript(() => localStorage.setItem('aaphone.audioOutput', 'phone'))
  await page.routeWebSocket('wss://remote.invalid:8843/api/audio**', audio || ((ws) => ws.close()))
  const requests = {
    screenshots: 0,
    streams: [],
    credentials: [],
    rotations: [],
    sync: 0,
    loss: [],
    delivered: [],
  }
  let active
  let hevcSocket
  const sendFormat = async (width, height, beforeKey) => {
    const { csd, frame } = hevcFixture({ width, height })
    const session = Buffer.alloc(12)
    session[0] = 0x80
    session.writeUInt32BE(width, 4)
    session.writeUInt32BE(height, 8)
    hevcSocket.send(session)
    if (beforeKey) await beforeKey()
    for (const [flag, nal] of [
      [0x40, csd],
      [0x20, frame],
    ]) {
      const header = Buffer.alloc(12)
      header[0] = flag
      header.writeUInt32BE(nal.length, 8)
      hevcSocket.send(Buffer.concat([header, nal]))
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
    if (path === '/api/login') {
      requests.credentials.push(req.postDataJSON().remember)
      loggedIn = req.postDataJSON().password === 'test-fixture'
      return route.fulfill({ status: loggedIn ? 204 : 401 })
    }
    if (!loggedIn) return route.fulfill({ status: 401 })
    if (path === '/api/status') return route.fulfill({ json: { model: 'Android 本地测试设备', online } })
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
    ws.onMessage((raw) => {
      if (raw === 'keepalive') return
      if (rtc && params.has('rtc') && raw.startsWith('rtc-rx:')) {
        requests.delivered.push(Number(raw.slice(7)))
        return
      }
      if (rtc && params.has('rtc') && raw.startsWith('rtc-loss:')) {
        requests.loss.push(Number(raw.slice(9)))
        return
      }
      if (rtc && params.has('rtc') && raw.startsWith('v=0')) {
        ws.send('v=0\r\na=sendonly\r\n')
        ws.send(JSON.stringify({ transport: params.get('transport') || 'udp' }))
        ws.send(JSON.stringify({ rttMs: 84 }))
        return
      }
      if (raw === 'sync') {
        requests.sync++
        return
      }
      const event = JSON.parse(raw)
      if (event.op !== 'prepare') events.push(event)
    })
    if (rtc && params.has('rtc')) return
    const size = Number(params.get('size'))
    if (hevc && params.get('codec') === 'h265') {
      hevcSocket = ws
      const [width, height] = size === 1080 ? [480, 1072] : [1072, 2400]
      await sendFormat(width, height)
      return
    }
    if (!live || params.get('jpeg') !== '1') return ws.send('unavailable')
    streams.push(params.get('size'))
    active = ws
    ws.send(previews.get(size || 2400))
  })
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
      await expect(page.locator('#stream-mode')).toHaveValue('direct')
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
    sendVideo: (data) => hevcSocket.send(data),
    login,
    revoke: () => {
      loggedIn = false
    },
    setOnline: (v) => {
      online = v
    },
  }
}

test('direct mode never selects a conversion or screenshot after a failure or retry', async ({
  page,
}) => {
  const { login, requests } = await fixture(page, { live: true })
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
  await expect(page.locator('#rotation')).toHaveValue('portrait')
  await page.selectOption('#rotation', 'landscape')
  await page.check('#force-rotation')
  await page.click('#apply-rotation')
  await expect(page.locator('#rotation-status')).toContainText('已锁定横屏')
  await page.selectOption('#rotation', 'auto')
  await expect(page.locator('#force-rotation')).toBeDisabled()
  await page.click('#apply-rotation')
  await expect(page.locator('#rotation-status')).toContainText('自动旋转')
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
  expect(requests.streams.at(-1)).toEqual({ size: '0', fps: '30', jpeg: '1' })
  await page.reload()
  await expect(page.locator('#recovery')).toBeVisible()
  expect(requests.streams.at(-1).jpeg).toBeUndefined()
  expect(requests.screenshots).toBe(0)
})

test('resolution and bitrate stay together in settings and sync with the full-screen shortcut', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 560 })
  const { login, requests } = await fixture(page, { live: true })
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
    '最长边 1920 px',
    '最长边 1600 px',
    '最长边 1080 px',
    '最长边 720 px',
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
  expect(requests.streams.at(-1)).toEqual({ size: '1080', fps: '60', jpeg: '1' })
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
  const { login, requests } = await fixture(page, { live: true })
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
  await expect.poll(() => requests.streams.at(-1)).toEqual({ size: '1600', fps: '60', jpeg: '1' })
  await page.reload()
  await expect(page.locator('#recovery')).toBeVisible()
  await page.click('#open-settings')
  await expect(option).not.toBeChecked()
  expect(requests.streams.at(-1).adaptive).toBeUndefined()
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
  expect(await page.evaluate(() => window.paints)).toEqual([0, 16667, 33334, 50001, 66668])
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
  await expect(page.locator('#loss')).toHaveText('丢包 —')
  await expect(page.locator('#link-details')).toContainText('TCP')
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

test('WebRTC renders a receive-only video, preserves touch mapping and releases the player', async ({
  page,
}) => {
  await page.addInitScript(() => {
    // No real network or media devices. The browser presents a synthetic
    // canvas track through the same native video element as a remote peer.
    delete window.VideoDecoder
    delete window.MediaSource
    delete window.ManagedMediaSource
    window.peers = []
    window.missingIce = 0
    window.RTCRtpReceiver = class {
      static getCapabilities() {
        return { codecs: [{ mimeType: 'video/H265' }] }
      }
    }
    window.RTCPeerConnection = class {
      constructor(options) {
        this.options = options
        this.tracks = []
        window.peers.push(this)
      }
      addTransceiver(kind, options) {
        this.tracks.push([kind, options.direction])
      }
      async createOffer() {
        return { type: 'offer', sdp: 'v=0\r\na=rtpmap:108 H264/90000\r\na=rtpmap:112 H265/90000\r\n' }
      }
      async setLocalDescription() {}
      async getStats() {
        window.missingIce++
        throw new Error('Full ICE stats unavailable')
      }
      async setRemoteDescription(answer) {
        this.answer = answer.type
        const source = document.createElement('canvas')
        source.width = 480
        source.height = 1080
        const ctx = source.getContext('2d')
        this.track = source.captureStream(30).getVideoTracks()[0]
        let n = 0
        this.ontrack({
          track: this.track,
          receiver: {
            jitterBufferTarget: null,
            async getStats() {
              const sample = {
                type: 'inbound-rtp',
                kind: 'video',
                ssrc: 123,
                timestamp: n * 160,
                bytesReceived: n * 66000,
                packetsReceived: n * 60,
                packetsLost: n * 25,
              }
              if (!window.staticScreen) n++
              return [sample]
            },
          },
        })
        ctx.fillRect(0, 0, source.width, source.height)
      }
      close() {
        this.closed = true
      }
    }
  })
  const { login, requests, events } = await fixture(page, { rtc: true })
  await login(false)
  await page.click('#more')
  await page.selectOption('#resolution', '1080')
  await page.selectOption('#bitrate', '8')
  await page.selectOption('#stream-mode', 'rtc')
  await expect(page.locator('#stream-details')).toHaveText('WebRTC · H.264 · 480 × 1080 · 目标 8 Mbps')
  await page.click('#tools [data-close]')
  await expect(page.locator('#bandwidth')).toHaveText(/^[1-4]\.\d Mbps$/)
  await expect(page.locator('#delivery')).toHaveText('WebRTC')
  await expect(page.locator('#protocol')).toHaveText('UDP')
  await expect(page.locator('#rtt')).toHaveText('84 ms')
  await expect(page.locator('#loss')).toHaveText('丢包 29.4%')
  expect(await page.evaluate(() => window.missingIce)).toBeGreaterThan(0)
  expect(requests.streams).toEqual([{ size: '1080', fps: '60', mbps: '8', rtc: '1' }])
  expect(
    await page.evaluate(() => {
      const peer = window.peers[0]
      return [peer.options.iceServers, peer.tracks, peer.answer]
    }),
  ).toEqual([[], [['video', 'recvonly']], 'answer'])
  await page.click('#fullscreen')
  const { rect, dims } = await assertLayout(page)
  expect(dims).toEqual([480, 1080])
  expect(await page.locator('#native-video').boundingBox()).toEqual(rect)
  await page.mouse.click(rect.x + rect.width * 0.25, rect.y + rect.height * 0.5)
  await expect.poll(() => events.some((e) => e.action === 'up')).toBeTruthy()
  const down = events.find((e) => e.action === 'down')
  expect(down).toMatchObject({ width: 480, height: 1080 })
  expect(Math.abs(down.x - 120)).toBeLessThan(3)
  expect(Math.abs(down.y - 540)).toBeLessThan(3)
  await page.evaluate(() => {
    const peer = window.peers[0]
    peer.iceConnectionState = 'failed'
    peer.oniceconnectionstatechange()
  })
  await expect(page.locator('#state')).toHaveText('等待重连')
  await expect(page.locator('#display')).toBeVisible({ timeout: 6000 })
  expect(requests.streams).toEqual(Array(2).fill({ size: '1080', fps: '60', mbps: '8', rtc: '1' }))
  expect(requests.loss).toEqual([])
  await page.click('#more')
  await page.selectOption('#stream-mode', 'rtc-hevc')
  await expect(page.locator('#stream-details')).toContainText('WebRTC · H.265')
  expect(requests.streams.at(-1)).toEqual({
    size: '1080',
    fps: '60',
    mbps: '8',
    rtc: '1',
    codec: 'h265',
  })
  await page.selectOption('#bitrate', '0')
  await expect.poll(() => requests.loss).toEqual([3300])
  await page.selectOption('#rtc-transport', 'tcp')
  await expect(page.locator('#route-info')).toHaveText('视频通道 · TCP 8843')
  await expect(page.locator('#protocol')).toHaveText('TCP')
  await expect.poll(() => requests.delivered.length).toBeGreaterThan(1)
  await page.evaluate(() => {
    window.staticScreen = true
  })
  await expect(page.locator('#bandwidth')).toHaveText('0 kbps')
  await expect(page.locator('#fps')).toHaveText('0 FPS')
  await expect(page.locator('#loss')).toHaveText('丢包 —')
  expect(requests.loss).toEqual([3300])
  expect(requests.delivered[1]).toBeGreaterThan(requests.delivered[0])
  expect(requests.streams.at(-1)).toMatchObject({ rtc: '1', codec: 'h265', transport: 'tcp' })
  await page.selectOption('#stream-mode', 'direct')
  await expect(page.locator('#recovery')).toBeVisible()
  expect(
    await page.evaluate(() => window.peers.every((p) => p.closed && p.track.readyState === 'ended')),
  ).toBeTruthy()
  expect(
    await page.locator('#native-video').evaluate((v) => v.hidden && v.srcObject === null),
  ).toBeTruthy()
  expect(requests.screenshots).toBe(0)
})

test('WebRTC network failure retains the codec and quality, while UDP only stays explicit', async ({
  page,
}) => {
  await page.addInitScript(() => {
    window.RTCRtpReceiver = class {
      static getCapabilities() {
        return { codecs: [{ mimeType: 'video/H265' }] }
      }
    }
    window.RTCPeerConnection = class {
      addTransceiver() {}
      async createOffer() {
        return { type: 'offer', sdp: 'v=0\r\na=rtpmap:108 H264/90000\r\na=rtpmap:112 H265/90000\r\n' }
      }
      async setLocalDescription() {}
      async setRemoteDescription() {
        window.failIce = () => {
          this.iceConnectionState = 'failed'
          this.oniceconnectionstatechange()
        }
      }
      close() {
        delete window.failIce
      }
    }
  })
  const { login, requests } = await fixture(page, { rtc: true })
  await login(false)
  await page.click('#more')
  await expect(page.locator('#rtc-transport')).toBeHidden()
  await page.selectOption('#resolution', '1080')
  await page.selectOption('#fps-limit', '30')
  await page.check('#adaptive-size')
  await page.selectOption('#stream-mode', 'rtc-hevc')
  await expect(page.locator('#rtc-transport')).toHaveValue('auto')
  const failIce = async () => {
    await page.waitForFunction(() => !!window.failIce)
    await page.evaluate(() => window.failIce())
  }
  await failIce()
  const hevc = { size: '1080', fps: '30', codec: 'h265', adaptive: '1' }
  await expect.poll(() => requests.streams.slice(-2)).toEqual([{ ...hevc, rtc: '1' }, hevc])
  await expect(page.locator('#stream-mode')).toHaveValue('h265')
  await expect(page.locator('#rtc-transport')).toBeHidden()
  await page.selectOption('#bitrate', '8')
  await page.selectOption('#stream-mode', 'rtc')
  await page.selectOption('#rtc-transport', 'udp')
  await failIce()
  await expect(page.locator('#hint')).toContainText('UDP 未接通')
  const fixed = { size: '1080', fps: '30', mbps: '8' }
  expect(requests.streams.at(-1)).toEqual({ ...fixed, rtc: '1', transport: 'udp' })
  await expect(page.locator('#stream-mode')).toHaveValue('rtc')
  await page.selectOption('#rtc-transport', 'tcp')
  await failIce()
  await expect
    .poll(() => requests.streams.slice(-2))
    .toEqual([{ ...fixed, rtc: '1', transport: 'tcp' }, fixed])
  await expect(page.locator('#stream-mode')).toHaveValue('direct')
  expect(requests.streams.some((s) => s.jpeg)).toBeFalsy()
  expect(requests.screenshots).toBe(0)
})

test('WebRTC support and negotiation failures offer explicit direct recovery without JPEG', async ({
  page,
}) => {
  await page.addInitScript(() => {
    delete window.RTCPeerConnection
    delete window.RTCRtpReceiver
  })
  const { login, requests } = await fixture(page, { rtc: true })
  await login(false)
  await expect(page.locator('#recovery')).toBeVisible()
  await page.click('#more')
  await page.selectOption('#stream-mode', 'rtc')
  await expect(page.locator('#hint')).toContainText('不支持 WebRTC')
  await expect(page.locator('#stream-mode option[value="rtc-hevc"]')).toBeDisabled()
  await page.click('#tools [data-close]')
  await expect(page.locator('#use-avc')).toHaveText('切回 H.264 直传')
  expect(requests.streams).toHaveLength(1)
  await page.evaluate(() => {
    window.RTCPeerConnection = class {
      addTransceiver() {}
      async createOffer() {
        return { type: 'offer', sdp: 'v=0\r\na=rtpmap:96 VP8/90000\r\n' }
      }
      close() {}
    }
  })
  await page.click('#try-again')
  await expect(page.locator('#hint')).toContainText('未提供 WebRTC H.264')
  await page.click('#use-avc')
  await expect(page.locator('#recovery')).toBeVisible()
  await expect(page.locator('#stream-mode')).toHaveValue('direct')
  expect(requests.streams.at(-1)).toEqual({ size: '0', fps: '60' })
  expect(requests.streams.some((s) => s.jpeg)).toBeFalsy()
  expect(requests.screenshots).toBe(0)
})

test('unavailable HEVC offers explicit H.264 recovery and never selects JPEG', async ({ page }) => {
  const { login, requests } = await fixture(page, { live: true })
  await login(false)
  await expect(page.locator('#recovery')).toBeVisible()
  await expect(page.locator('#use-avc')).toBeHidden()
  await page.click('#more')
  await page.selectOption('#bitrate', '12')
  await expect(page.locator('#recovery')).toBeVisible()
  await page.selectOption('#stream-mode', 'h265')
  await expect(page.locator('#hint')).toContainText('H.265')
  await expect(page.locator('#stream-details')).toContainText('H.265')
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
  expect(requests.streams.at(-1)).toEqual({ size: '0', fps: '60', jpeg: '1' })
  await expect(page.locator('#bitrate')).toBeDisabled()
  await page.selectOption('#stream-mode', 'h265')
  await expect(page.locator('#use-avc')).toBeVisible()
  expect(requests.streams.at(-1)).toMatchObject({ codec: 'h265', mbps: '12' })
})

test('without H.264 support login does not open a socket or request frames', async ({ page }) => {
  await page.addInitScript(() => {
    delete window.VideoDecoder
    delete window.MediaSource
    delete window.ManagedMediaSource
  })
  const { login, requests } = await fixture(page)
  await login(false)
  await expect(page.locator('#hint')).toContainText('不支持 H.264')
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
  await expect(page.locator('#remote [data-key]')).toHaveCount(0)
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

test('narrow mobile headers fit audio, metrics and the fullscreen controls', async ({ browser }) => {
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
      for (const width of [370, 375, 390, 414, 430]) {
        await page.setViewportSize({ width, height: Math.round(width * 2.165) })
        let boundary = 0
        for (const id of [
          'metrics',
          'quality',
          'sound',
          ...(full ? ['more', 'leave'] : ['fullscreen', 'more']),
        ]) {
          const control = page.locator('#' + id)
          await expect(control).toBeInViewport({ ratio: 1 })
          const rect = await control.boundingBox()
          expect(rect.x).toBeGreaterThanOrEqual(boundary - 0.5)
          boundary = rect.x + rect.width
        }
      }
    }
  } finally {
    await page.close()
  }
})

test('Home Screen fullscreen uses reachable height and keeps controls off the picture', async ({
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
      const largest = Math.max(
        Math.min(width - 44, height * aspect),
        Math.min(width, (height - 44) * aspect),
      )
      expect(rect.width).toBeCloseTo(largest, 0)
      expect(rect.y + rect.height).toBeLessThanOrEqual(h - bottom + 1)
      expect(rect.x).toBeGreaterThanOrEqual(side - 0.5)
      if (w < h && width - 44 >= height * aspect) {
        expect(rect.y).toBeCloseTo(top, 0)
        expect(rect.height).toBeCloseTo(860, 0)
        expect(rect.y + rect.height).toBeCloseTo(h - bottom, 0)
      }
      for (const selector of [
        '#more',
        '#leave',
        '#sound',
        '#quality',
        '#fps',
        '#bandwidth',
        '#rtt',
        '#loss',
        '#path',
      ]) {
        const control = await page.locator(selector).boundingBox()
        expect(
          control.x >= rect.x + rect.width - 0.5 || control.y + control.height <= rect.y + 0.5,
        ).toBeTruthy()
        expect(control.x + control.width).toBeLessThanOrEqual(w - side + 0.5)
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
      for (const id of ['#fps', '#bandwidth', '#rtt', '#loss', '#path', '#more']) {
        const label = page.locator(id)
        await expect(label).toBeInViewport({ ratio: 1 })
        const b = await label.boundingBox()
        expect(
          b.y + b.height <= rect.y + 1 || b.x >= rect.x + rect.width - 1 || b.x + b.width <= rect.x + 1,
        ).toBeTruthy()
      }
      if (w === 320 && full && cw < ch) {
        // In the narrow side rail, a custom arrow replaces the native select indicator.
        const shortcut = page.locator('.aside.compact #quality')
        await expect(shortcut).toBeInViewport({ ratio: 1 })
        await expect(shortcut).not.toHaveCSS('background-image', 'none')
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
    const session = await page.context().newCDPSession(page)
    for (const [x, y, dx, dy] of [
      [rect.width / 2, rect.height - 1, 0, -160],
      [1, rect.height / 2, 115, 0],
      [rect.width - 1, rect.height / 2, -115, 0],
    ]) {
      const offset = events.length
      for (const i of [0, 1, 2, 3]) {
        await session.send('Input.dispatchTouchEvent', {
          type: i === 0 ? 'touchStart' : i === 3 ? 'touchEnd' : 'touchMove',
          touchPoints: i === 3 ? [] : [{ x: rect.x + x + (dx * i) / 2, y: rect.y + y + (dy * i) / 2 }],
        })
      }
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
  await expect.poll(() => actions.length).toBe(6)
  expect(actions.map((a) => a.op)).toEqual(['tap', 'text', 'text', 'key', 'swipe', 'swipe'])
  expect(actions[4].x1).toBe(actions[4].x2)
  expect(actions[4].duration_ms).toBeGreaterThanOrEqual(450)
  expect(actions[5].x2).toBeGreaterThan(actions[5].x1)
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
  await expect(page.locator('#display')).toBeVisible()
  expect(connections).toBe(0)
})
