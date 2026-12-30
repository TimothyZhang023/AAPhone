// Optional read-only physical-phone smoke test, served by the disposable Rust fixture.
import { chromium } from '@playwright/test'
import assert from 'node:assert/strict'
let input = ''
process.stdin.setEncoding('utf8')
for await (const part of process.stdin) input += part
const { url, password } = JSON.parse(input)
const browser = await chromium.launch({ channel: process.env.AAPHONE_BROWSER || 'msedge' })
try {
  const page = await browser.newPage({ ignoreHTTPSErrors: true })
  page.setDefaultTimeout(25000)
  await page.routeWebSocket('**/api/audio**', (socket) => socket.close())
  const issues = []
  page.on('pageerror', (e) => issues.push(e.message))
  await page.goto(url)
  await page.fill('#password', password)
  await page.click('#connect')
  await page.locator('#display').waitFor()
  await page.click('#more')
  for (const [mode, protocol] of [
    ['rtc-udp', 'UDP'],
    ['rtc-tcp', 'TCP'],
  ]) {
    await page.selectOption('#playback-backend', mode)
    await page.waitForFunction(
      (p) =>
        globalThis.document.querySelector('#protocol').textContent === p &&
        globalThis.document.querySelector('#native-video').videoWidth > 0 &&
        globalThis.document.querySelector('#state').title.includes('WebRTC'),
      protocol,
    )
    console.log('WebRTC ' + protocol + ' received a video frame')
  }
  await page.selectOption('#playback-backend', 'auto')
  await page.waitForFunction(
    () =>
      globalThis.document.querySelector('#protocol').textContent === 'TCP' &&
      !globalThis.document.querySelector('#state').title.includes('WebRTC') &&
      !globalThis.document.querySelector('#display').hidden,
  )
  assert.equal(issues.length, 0, issues.join(', '))
  console.log('Direct mode recovered after WebRTC')
} finally {
  await browser.close()
}
