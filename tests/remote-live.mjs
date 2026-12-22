// Explicit acceptance test. The Rust test starts a real HTTPS server with a disposable password.
import { strict as assert } from 'node:assert'
import { X509Certificate } from 'node:crypto'
import { request } from 'node:https'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, webkit } from '@playwright/test'
import { LocalClient } from '../plugins/aaphone/skills/android-phone/scripts/phone.mjs'

let input = ''
process.stdin.setEncoding('utf8')
for await (const part of process.stdin) input += part
const { url, password, certificate } = JSON.parse(input)
const base = new URL(url)
assert.equal(base.protocol, 'https:')
assert.equal(base.hostname, process.env.AAPHONE_LAN_IP)
assert.equal(base.port, '18843')
const ca = new X509Certificate(Buffer.from(certificate)).toString()
const serial = process.env.AAPHONE_PHONE_SERIAL
const binary =
  process.env.AAPHONE_MCP_BIN ||
  fileURLToPath(new URL('../target/debug/aaphone-mcp.exe', import.meta.url))
const client = new LocalClient(binary)
const pkg = 'dev.aaphone.bridge'
const call = async (name, data = {}) => (await client.call(name, { serial, ...data })).structuredContent
async function probe(path, method = 'GET', data, origin = url) {
  return new Promise((resolve, reject) => {
    const req = request(
      new URL(path, base),
      {
        ca,
        method,
        timeout: 6000,
        headers: { 'X-AAPhone': '1', Origin: origin, 'Content-Type': 'application/json' },
      },
      (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode))
      },
    )
    req.on('error', reject)
    req.on('timeout', () => req.destroy(Error('LAN request timed out')))
    req.end(data ? JSON.stringify(data) : undefined)
  })
}
async function guard() {
  const state = await call('android_info')
  assert(state.foreground === pkg, 'The phone must be on AAPhone')
  return state
}
async function target(label) {
  const info = await guard()
  const list = (await call('android_ui', { contains: label })).nodes.filter(
    (n) => n.text === label && n.package === pkg && n.enabled,
  )
  assert(list.length === 1, 'Control missing in AAPhone: ' + label)
  const [x, y] = list[0].center
  return { x: x / info.width, y: y / info.height, ratio: info.width / info.height }
}
async function press(page, label, mobile) {
  const { x, y, ratio } = await target(label)
  await page.locator('#display').waitFor({ timeout: 14000 })
  const rect = await page.locator('#display').boundingBox()
  assert(rect && Math.abs(rect.width / rect.height - ratio) < 0.04, 'Remote screen ratio differs')
  await guard()
  if (mobile) await page.touchscreen.tap(rect.x + rect.width * x, rect.y + rect.height * y)
  else await page.mouse.click(rect.x + rect.width * x, rect.y + rect.height * y)
  await delay(1000)
}
async function assertPicture(page, limit = 0) {
  const info = await guard()
  const canvas = page.locator('#display')
  const native = Math.max(info.width, info.height)
  const max = Math.min(native, limit || native)
  await page.waitForFunction((max) => {
    const c = globalThis.document.getElementById('display')
    return !c.hidden && Math.abs(Math.max(c.width, c.height) - max) < 16
  }, max)
  const [width, height] = await canvas.evaluate((c) => [c.width, c.height])
  assert(Math.abs(width / height - info.width / info.height) < 0.02, 'Bad picture aspect ratio')
  const rect = await canvas.boundingBox()
  const bar = await page.locator('#navigation').boundingBox()
  assert(
    bar && Math.abs(bar.width - rect.width) < 1 && Math.abs(bar.y - rect.y - rect.height) < 1,
    'Incorrect navigation placement',
  )
  console.log('Selected', limit || 'native', 'decoded', width, 'x', height, 'aligned controls PASS')
}

// Use a temporary editor in the companion. Never save the filter or touch the clipboard.
async function verifyWebInput(page, mobile) {
  const nodes = async () => {
    await guard()
    return (await call('android_ui')).nodes.filter((n) => n.package === pkg && n.enabled)
  }
  const editor = (items) => items.find((n) => n.class === 'android.widget.EditText')
  const has = (items, t) => items.some((n) => n.text === t)
  const all = '来源范围 · 全部应用'
  assert(has(await nodes(), all), 'Input check needs default notification scope')
  await press(page, '选择来源应用', mobile)
  try {
    const dialog = await nodes()
    const field = editor(dialog)
    assert(field && has(dialog, '取消') && has(dialog, '只同步这些包名'), 'Missing temporary editor')
    const info = await guard()
    const [x, y] = field.center
    const rect = await page.locator('#display').boundingBox()
    const left = rect.x + (rect.width * x) / info.width
    const top = rect.y + (rect.height * y) / info.height
    if (mobile) await page.touchscreen.tap(left, top)
    else await page.mouse.click(left, top)
    await delay(650)
    assert(editor(await nodes())?.focused, 'Browser click missed editor')
    if (mobile) {
      assert.equal(await page.locator('input:focus,textarea:focus,[contenteditable]:focus').count(), 0)
      console.log('Touch focused only the Android editor PASS')
      return
    }
    await guard()
    await page.keyboard.type('dev.aaphone.check40')
    await page.keyboard.press('Backspace')
    await page.keyboard.type('2')
    await delay(800)
    assert(
      editor(await nodes())?.text === 'dev.aaphone.check42',
      'Typed text and Backspace did not arrive in order',
    )
    await guard()
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('Delete')
    await page.keyboard.type('3')
    await delay(600)
    assert(
      editor(await nodes())?.text === 'dev.aaphone.check43',
      'Cursor and delete keys did not arrive in order',
    )
  } finally {
    let items = await nodes()
    if (editor(items) && has(items, '取消')) {
      await call('android_key', { key: 'back' })
      await delay(600)
      items = await nodes()
    }
    if (editor(items) && has(items, '取消')) {
      await call('android_tap_node', { selector: '取消' })
      await delay(600)
      items = await nodes()
    }
    assert(!editor(items) && has(items, all), 'Original notification scope check failed')
  }
  console.log('Keyboard, Backspace, cursor, Delete, cancel and original scope PASS')
}
async function browserTest(engine, mobile) {
  const browser = await engine.launch(mobile ? {} : { channel: process.env.AAPHONE_BROWSER || 'msedge' })
  try {
    const page = await browser.newPage({
      ignoreHTTPSErrors: true,
      viewport: mobile ? { width: 390, height: 844 } : { width: 1320, height: 850 },
      isMobile: mobile,
      hasTouch: mobile,
      locale: 'zh-CN',
    })
    // Video and input checks never need to route the user's sound.
    await page.addInitScript(() => localStorage.setItem('aaphone.audioOutput', 'phone'))
    const rtcHevc = !mobile && process.env.AAPHONE_WEB_RTC_HEVC === '1'
    const rtc = rtcHevc || (!mobile && process.env.AAPHONE_WEB_RTC === '1')
    const hevc = !mobile && process.env.AAPHONE_WEB_HEVC === '1'
    const player = !mobile && process.env.AAPHONE_WEB_PLAYER === '1'
    if (mobile)
      await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }))
    if (player) await page.addInitScript(() => delete globalThis.VideoDecoder)
    const issues = []
    let wireSize,
      lastQuery,
      streams = 0,
      liveFrames = 0
    page.on('websocket', (socket) => {
      if (new URL(socket.url()).pathname !== '/api/stream') return
      lastQuery = Object.fromEntries(new URL(socket.url()).searchParams)
      const current = ++streams
      wireSize = undefined
      liveFrames = 0
      socket.on('framereceived', ({ payload }) => {
        if (current !== streams) return
        ++liveFrames
        if (Buffer.isBuffer(payload) && payload.length === 12 && payload[0] & 128) {
          wireSize = [payload.readUInt32BE(4), payload.readUInt32BE(8)]
        }
      })
    })
    if (process.env.AAPHONE_WEB_DIAGNOSTICS) {
      const t = Date.now()
      const log = (...args) => console.log(Date.now() - t, ...args)
      page.on('websocket', (socket) => {
        log('websocket', new URL(socket.url()).search)
        let frames = 0
        socket.on('framereceived', (msg) => {
          if (++frames === 1 || frames % 25 === 0) log('frames', frames, msg.payload.length)
        })
        socket.on('close', () => log('socket closed', frames))
      })
      page.on('response', (resp) => {
        if (resp.url().startsWith('https:')) log(resp.status(), new URL(resp.url()).pathname)
      })
      page.on('pageerror', (e) => log('web error', e.name))
    }
    page.on('pageerror', (err) => issues.push(err.name))
    page.setDefaultTimeout(18000)
    await page.goto(url)
    await page.locator('#password').waitFor()
    assert.equal(await page.locator('#remote').isVisible(), false)
    await page.fill('#password', 'wrong-local-test')
    await page.click('#connect')
    await page.locator('#error').waitFor()
    assert((await page.locator('#error').textContent()).includes('密码不正确'))
    await page.fill('#password', password)
    if (!mobile) await page.check('#remember')
    await page.click('#connect')
    await page.locator('#remote').waitFor()
    const direct = await page.evaluate(
      () => !!(globalThis.VideoDecoder || globalThis.MediaSource || globalThis.ManagedMediaSource),
    )
    if (!direct) {
      await page.locator('#recovery').waitFor()
      assert.equal(streams, 0, 'Client should not request JPEG automatically')
      await page.click('#open-settings')
      assert.equal(await page.locator('#stream-mode').inputValue(), 'direct')
      await page.selectOption('#stream-mode', 'jpeg')
      await page.click('#tools [data-close]')
    }
    await page.locator('#display').waitFor()
    if (rtc) {
      assert(direct, 'Need a browser with direct H.264 and WebRTC support')
      await page.click('#more')
      const transport = rtcHevc ? { rtc: '1', codec: 'h265' } : { rtc: '1' }
      await page.selectOption('#stream-mode', rtcHevc ? 'rtc-hevc' : 'rtc')
      if (process.env.AAPHONE_WEB_TCP === '1') {
        transport.transport = 'tcp'
        await page.selectOption('#rtc-transport', 'tcp')
      }
      await assertPicture(page)
      assert.deepEqual(lastQuery, { size: '0', fps: '60', ...transport })
      const active = () =>
        page
          .locator('#native-video')
          .evaluate(
            (v) =>
              !v.hidden &&
              v.srcObject?.getVideoTracks().length === 1 &&
              v.srcObject.getVideoTracks()[0].readyState === 'live' &&
              !v.srcObject.getAudioTracks().length,
          )
      assert(await active(), 'Missing WebRTC video')
      await page.locator('#route-info').waitFor()
      const path = await page.locator('#route-info').textContent()
      assert.match(path, transport.transport === 'tcp' ? /TCP/ : /TCP|UDP/)
      await page
        .locator('#bandwidth')
        .filter({ hasText: /^[0-9<]/ })
        .waitFor()
      assert.equal(await page.locator('#delivery').textContent(), 'WebRTC')
      assert.equal(await page.locator('#protocol').textContent(), path.includes('TCP') ? 'TCP' : 'UDP')
      await page
        .locator('#rtt')
        .filter({ hasText: /^<?[0-9]+ ms$/ })
        .waitFor()
      assert.match(await page.locator('#loss').textContent(), /^丢包 (—|<?[0-9.]+%)$/)
      assert.equal(wireSize, undefined, 'Video was sent over the signalling socket')
      assert.match(
        await page.locator('#state').getAttribute('title'),
        rtcHevc ? /WebRTC · H\.265/ : /WebRTC · H\.264/,
      )
      await page.selectOption('#resolution', '1080')
      await assertPicture(page, 1080)
      await page.selectOption('#bitrate', '4')
      await assertPicture(page, 1080)
      assert.deepEqual(lastQuery, { size: '1080', fps: '60', ...transport, mbps: '4' })
      await page.click('#tools [data-close]')
      await page.click('#fullscreen')
      await page.locator('#leave').waitFor()
      await delay(450)
      assert(await active())
      assert.deepEqual(
        await page.locator('#native-video').boundingBox(),
        await page.locator('#display').boundingBox(),
      )
      const stream = streams
      await press(page, '后台运行设置', false)
      await target('返回主页')
      await press(page, '返回主页', false)
      await target('发送测试通知')
      assert.equal(streams, stream, 'WebRTC restarted during control')
      await page.click('#leave')
      await page.selectOption('#quality', '0')
      await assertPicture(page)
      assert.deepEqual(lastQuery, { size: '0', fps: '60', ...transport, mbps: '4' })
      await page.click('#more')
      await page.selectOption('#bitrate', '0')
      await assertPicture(page)
      await page.selectOption('#stream-mode', 'direct')
      await assertPicture(page)
      assert.equal(await page.locator('#delivery').textContent(), '直传')
      assert.equal(await page.locator('#protocol').textContent(), 'TCP')
      await page
        .locator('#rtt')
        .filter({ hasText: /^<?[0-9]+ ms$/ })
        .waitFor()
      assert.equal(await page.locator('#loss').textContent(), '丢包 —')
      assert.deepEqual(lastQuery, { size: '0', fps: '60' })
      assert.equal(await page.locator('#native-video').evaluate((v) => v.srcObject === null), true)
      await page.click('#tools [data-close]')
      console.log(
        'WebRTC',
        rtcHevc ? 'H.265' : 'H.264',
        path,
        'native, 1080, 4 Mbps, fullscreen controls, direct recovery PASS',
      )
    }
    if (hevc) {
      assert(direct, 'Need a browser with HEVC support')
      assert.equal(await page.locator('#stream-mode').inputValue(), 'direct')
      await page.click('#more')
      await page.selectOption('#stream-mode', 'h265')
      await page.locator('#display').waitFor()
      assert.deepEqual(lastQuery, { size: '0', fps: '60', codec: 'h265' })
      await page.selectOption('#resolution', '1080')
      await assertPicture(page, 1080)
      assert.deepEqual(lastQuery, { size: '1080', fps: '60', codec: 'h265' })
      assert.equal(await page.locator('#quality').inputValue(), '1080')
      await page.selectOption('#bitrate', '8')
      await assertPicture(page, 1080)
      assert.deepEqual(lastQuery, { size: '1080', fps: '60', codec: 'h265', mbps: '8' })
      assert.match(await page.locator('#stream-details').textContent(), /目标 8 Mbps/)
      await page.click('#tools [data-close]')
      await page.selectOption('#quality', '0')
      await assertPicture(page)
      assert.equal(await page.locator('#resolution').inputValue(), '0')
      assert.deepEqual(lastQuery, { size: '0', fps: '60', codec: 'h265', mbps: '8' })
      const title = await page.locator('#state').getAttribute('title')
      assert(title.includes('H.265') && title.includes('8 Mbps'))
      assert(title.includes(player ? '原生播放器' : 'WebCodecs'), 'Wrong HEVC player')
      const size = await page.locator('#display').evaluate((c) => [c.width, c.height])
      assert.deepEqual(size, wireSize, 'HEVC decode cropped the scrcpy session')
      console.log('H.265 dialog 1080 auto to 8 Mbps, toolbar native at 8 Mbps PASS', wireSize)
    }
    const connected = streams
    if (!hevc && !rtc) assert.equal(connected, 1)
    const mode = await page.locator('#state').getAttribute('data-mode')
    console.log(
      engine.name(),
      'video mode:',
      mode,
      'WebCodecs:',
      await page.evaluate(() => typeof VideoDecoder !== 'undefined'),
    )
    if (!mobile) assert.equal(mode, 'live')
    else assert(['live', 'jpeg'].includes(mode), 'WebKit has no live stream')
    assert.equal(await page.locator('#quality').inputValue(), '0')
    await assertPicture(page)
    if (player) assert(!(await page.locator('#native-video').evaluate((v) => v.hidden)))
    const visible = await page.locator('#display').evaluate((c) => {
      const v = globalThis.document.querySelector('#native-video')
      const ctx = (v.hidden ? c : globalThis.document.createElement('canvas')).getContext('2d')
      if (!v.hidden)
        ctx.drawImage(v, Math.floor(c.width / 2), Math.floor(c.height / 2), 8, 8, 0, 0, 8, 8)
      const { data } = ctx.getImageData(
        v.hidden ? Math.floor(c.width / 2) : 0,
        v.hidden ? Math.floor(c.height / 2) : 0,
        8,
        8,
      )
      return data.some((v, i) => i % 4 !== 3 && v > 32)
    })
    assert(visible, 'Decoded frame is blank')
    const auth = await page.context().cookies(url)
    assert(
      auth.some((c) => c.name === '__Host-aaphone' && c.secure && c.httpOnly && c.sameSite === 'Strict'),
    )
    const session = auth.find((c) => c.name === '__Host-aaphone')
    if (!mobile)
      assert(Math.abs(session.expires - Date.now() / 1000 - 2592000) < 60, 'Missing persistent cookie')
    else assert.equal(session.expires, -1)
    await page.click('#more')
    await page.locator('#rotation:enabled').waitFor()
    assert.equal(await page.locator('#fps-limit').inputValue(), '60')
    await page.click('#tools [data-close]')
    if (mobile)
      await page.evaluate(() => {
        const root = globalThis.document.documentElement.style
        root.setProperty('--top', '47px')
        root.setProperty('--bottom', '34px')
      })
    await page.click('#fullscreen')
    await page.locator('#leave').waitFor()
    await delay(550)
    await assertPicture(page)
    const frame = await page.locator('#display').boundingBox()
    if (player) assert.deepEqual(await page.locator('#native-video').boundingBox(), frame)
    if (mobile) {
      const home = await page.locator('[data-key="home"]').boundingBox()
      const controls = await page.locator('#toolbar').boundingBox()
      assert(
        Math.abs(frame.y - 47) < 1 && Math.abs(home.y + home.height - 810) < 1,
        'Incorrect fullscreen safe area',
      )
      assert(controls.x >= frame.x + frame.width - 1, 'Toolbar obstructed the screen')
      console.log('Mobile fullscreen uses available height, navigation and controls clear')
    }
    await press(page, '后台运行设置', mobile)
    if (mobile)
      assert(
        (await page.locator('input:focus,textarea:focus,[contenteditable]:focus').count()) === 0,
        'Touch focused a local editor',
      )
    await target('返回主页')
    await page.click('#leave')
    await page.locator('#fullscreen').waitFor()
    if (mobile) {
      await page.evaluate(() => {
        const root = globalThis.document.documentElement.style
        root.removeProperty('--top')
        root.removeProperty('--bottom')
      })
      await page.setViewportSize({ width: 844, height: 390 })
    }
    await delay(600)
    await assertPicture(page)
    await press(page, '返回主页', mobile)
    await target('发送测试通知')
    assert.equal(streams, connected, 'Live stream restarted during interaction')
    assert(liveFrames >= 4, 'Too few frames for the two screen changes')
    assert.equal(await page.locator('#state').getAttribute('data-mode'), mode)
    if (process.env.AAPHONE_WEB_INPUT === '1') await verifyWebInput(page, mobile)
    for (const size of [1920, 1600, 1080, 720, 0]) {
      await page.selectOption('#quality', String(size))
      await assertPicture(page, size)
      assert.equal(await page.locator('#resolution').inputValue(), String(size))
      if (hevc) {
        assert.deepEqual(await page.locator('#display').evaluate((c) => [c.width, c.height]), wireSize)
        assert.deepEqual(lastQuery, { size: String(size), fps: '60', codec: 'h265', mbps: '8' })
        assert.equal(await page.locator('#native-video').evaluate((v) => !v.hidden), player)
      }
      assert.equal(await page.locator('#state').getAttribute('data-mode'), mode)
      if (size === 720) {
        await press(page, '后台运行设置', mobile)
        await target('返回主页')
      } else if (!size) {
        await press(page, '返回主页', mobile)
        await target('发送测试通知')
      }
    }
    if (hevc) {
      await page.click('#more')
      await page.selectOption('#fps-limit', '30')
      await assertPicture(page)
      assert.deepEqual(lastQuery, { size: '0', fps: '30', codec: 'h265', mbps: '8' })
      await page.selectOption('#stream-mode', 'direct')
      await assertPicture(page)
      assert.deepEqual(lastQuery, { size: '0', fps: '30', mbps: '8' })
      await page.selectOption('#resolution', '720')
      await assertPicture(page, 720)
      assert.deepEqual(lastQuery, { size: '720', fps: '30', mbps: '8' })
      await page.selectOption('#bitrate', '0')
      await assertPicture(page, 720)
      assert.deepEqual(lastQuery, { size: '720', fps: '30' })
      await page.click('#tools [data-close]')
      console.log('HEVC to AVC and independent FPS, size, bitrate PASS')
    }
    await page.click('#more')
    await page.selectOption('#stream-mode', 'still')
    await page.click('#tools [data-close]')
    await page.locator('#state[data-mode="still"]').waitFor({ state: 'attached' })
    const cursor = (await client.call('notifications_status')).structuredContent.next_cursor
    await press(page, '发送测试通知', mobile)
    const result = await call('notifications_wait', {
      after_id: cursor,
      package: pkg,
      keyword: 'AAPhone 连接测试',
      timeout_ms: 14000,
    })
    assert(
      !result.timed_out && result.items.length === 1 && result.items[0].title === 'AAPhone 连接测试',
    )
    await page.click('#more')
    await page.click('#logout')
    await page.locator('#password').waitFor()
    assert(!(await page.context().cookies(url)).some((c) => c.name === '__Host-aaphone'))
    assert(!issues.length, 'Unexpected script errors: ' + issues.join(','))
    console.log(
      engine.name(),
      mobile ? 'touch + landscape' : 'mouse',
      'login, live pixels, focus, two phone controls, manual screenshot notification ACK, logout PASS',
    )
  } finally {
    await browser.close()
  }
}
try {
  await client.initialize()
  const state = (await client.call('android_devices')).structuredContent
  assert(
    serial &&
      serial === state.active &&
      state.receiver.state === 'live' &&
      state.receiver.serial === serial,
    'Select an online test phone',
  )
  assert.equal(await probe('/'), 200)
  assert.equal(await probe('/api/status'), 401)
  assert.equal(await probe('/api/frame'), 401)
  assert.equal(await probe('/api/audio?codec=opus'), 401)
  assert.equal(await probe('/api/audio?codec=opus', 'GET', undefined, 'https://other.invalid'), 403)
  assert.equal(await probe('/api/rotation', 'POST', {}), 401)
  assert.equal(await probe('/api/input', 'POST', { op: 'companion' }), 401)
  assert.equal(
    await probe('/api/login', 'POST', { password: 'wrong-local-test' }, 'https://other.invalid'),
    403,
  )
  console.log('TLS host certificate, anonymous frames/input, cross-origin refusal PASS')
  for (const [engine, mobile] of [
    [chromium, false],
    [webkit, true],
  ]) {
    if (process.env.AAPHONE_WEB_ENGINE && process.env.AAPHONE_WEB_ENGINE !== engine.name()) continue
    await call('android_panel', { panel: 'companion' })
    await delay(850)
    await target('发送测试通知')
    await browserTest(engine, mobile)
  }
} finally {
  client.close()
}
