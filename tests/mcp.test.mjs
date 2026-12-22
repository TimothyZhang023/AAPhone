import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { LocalClient } from '../plugins/aaphone/skills/android-phone/scripts/phone.mjs'

const bin =
  process.env.AAPHONE_MCP_BIN ||
  resolve('target/debug/aaphone-mcp' + (process.platform === 'win32' ? '.exe' : ''))
const uri = 'aaphone://notifications/recent'
const serial = process.env.AAPHONE_TEST_SERIAL

async function setup(t, live = false) {
  const dir = await mkdtemp(join(tmpdir(), 'aaphone-mcp-test-'))
  const clients = []
  const env = { ...process.env, AAPHONE_DATA_DIR: dir }
  if (!live) env.AAPHONE_ADB = join(dir, 'nonexistent-adb')
  t.after(async () => {
    for (const client of clients) {
      if (client.child.exitCode !== null || client.child.signalCode || !client.child.pid) continue
      const done = once(client.child, 'exit')
      client.close()
      await done
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 4 })
  })
  return () => {
    const client = new LocalClient(bin, env)
    clients.push(client)
    return client
  }
}

test('MCP advertises typed Android tools and a single subscribable resource', async (t) => {
  const client = (await setup(t))()
  const hello = await client.initialize()
  assert.equal(hello.serverInfo.name, 'aaphone')
  assert.equal(hello.capabilities.resources.subscribe, true)
  const { tools } = await client.request('tools/list')
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]))
  assert.deepEqual(
    Object.keys(byName).sort(),
    [
      'android_devices',
      'android_connect',
      'android_info',
      'android_screenshot',
      'android_ui',
      'android_tap',
      'android_tap_node',
      'android_swipe',
      'android_key',
      'android_type',
      'android_apps',
      'android_launch',
      'android_stop',
      'android_panel',
      'notifications_status',
      'notifications_recent',
      'notifications_wait',
    ].sort(),
  )
  for (const name of [
    'android_devices',
    'android_info',
    'android_apps',
    'android_ui',
    'android_screenshot',
    'notifications_recent',
    'notifications_status',
    'notifications_wait',
  ]) {
    assert.equal(byName[name].annotations.readOnlyHint, true)
  }
  assert.equal(byName.android_stop.annotations.destructiveHint, true)
  assert.ok(byName.notifications_recent.inputSchema.properties.before_id)
  assert.equal(byName.android_swipe.inputSchema.additionalProperties, false)
  const { resources } = await client.request('resources/list')
  assert.deepEqual(
    resources.map((r) => r.uri),
    [uri],
  )
  await client.request('resources/subscribe', { uri })
  const page = await client.request('resources/read', { uri })
  assert.deepEqual(JSON.parse(page.contents[0].text).items, [])
  await client.request('resources/unsubscribe', { uri })
  await assert.rejects(client.request('resources/read', { uri: 'aaphone://unknown' }))
})

test('offline history, bounded waits and invalid parameters do not require a phone', async (t) => {
  const client = (await setup(t))()
  await client.initialize()
  await assert.rejects(client.call('android_devices'), /ADB/)
  await assert.rejects(client.call('android_connect', { address: '8.8.8.8:5555' }))
  await assert.rejects(client.call('android_shell', { command: 'unsupported' }))
  await assert.rejects(client.call('notifications_recent', { limit: 0 }))
  await assert.rejects(client.call('notifications_recent', { after_id: 1, before_id: 2 }))
  await assert.rejects(client.call('notifications_recent', { unknown: true }))
  await assert.rejects(client.call('notifications_wait', { timeout_ms: 50001 }))
  const empty = (await client.call('notifications_wait', { timeout_ms: 50 })).structuredContent
  assert.equal(empty.timed_out, true)
  assert.equal(empty.next_cursor, 0)
  assert.deepEqual(empty.items, [])
  await assert.rejects(
    client.request('tools/call', { name: 'notifications_wait', arguments: { timeout_ms: 3000 } }, 100),
    /timed out/,
  )
  assert.equal((await client.call('notifications_status')).structuredContent.next_cursor, 0)
  client.close()
  await assert.rejects(client.request('tools/list'), /closed/)
})

function adb(...args) {
  return execFileSync(process.env.AAPHONE_ADB || 'adb', args, {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 15000,
  })
}

async function until(predicate) {
  for (let i = 0; i < 60; i++) {
    if (await predicate()) return
    await delay(250)
  }
  assert.fail('Expected state was not observed within 15s')
}

test(
  'two MCP sessions share one receiver, deliver once and recover on receiver exit',
  { skip: !serial, timeout: 90000 },
  async (t) => {
    assert.match(serial, /^emulator-\d+$/)
    const online = adb('devices')
      .split(/\r?\n/)
      .filter((row) => /\sdevice$/.test(row))
      .map((row) => row.split(/\s/)[0])
    assert.deepEqual(online, [serial], 'use one disposable emulator and no other connected devices')
    const open = await setup(t, true)
    const first = open()
    await first.initialize()
    const call = async (client, name, args = {}) => (await client.call(name, args)).structuredContent
    await until(async () => (await call(first, 'notifications_status')).receiver.state === 'live')
    const next = open()
    await next.initialize()
    const events = []
    next.onNotification = (msg) => events.push(msg)
    await next.request('resources/subscribe', { uri })
    assert.equal((await call(first, 'android_devices')).active, serial)
    const info = await call(first, 'android_info', { serial })
    const screenshot = await next.call('android_screenshot', { serial })
    const bytes = Buffer.from(screenshot.content.find((block) => block.type === 'image').data, 'base64')
    assert.equal(bytes.readUInt32BE(16), info.width)
    assert.equal(bytes.readUInt32BE(20), info.height)
    await assert.rejects(first.call('android_tap', { serial, x: info.width, y: info.height }))
    assert.ok(
      (await call(first, 'android_apps', { serial, filter: 'dev.aaphone.bridge' })).packages.includes(
        'dev.aaphone.bridge',
      ),
    )
    const token = 'AATest-' + Date.now()
    const post = (tag, body) =>
      adb(
        '-s',
        serial,
        'shell',
        "cmd notification post -t '" + token + "' aaphone-" + tag + " '" + body + "'",
      )
    const filter = { serial, keyword: token, package: 'com.android.shell' }
    const cursor = (await call(next, 'notifications_status')).next_cursor
    const wait = (after_id, extra = {}) =>
      call(next, 'notifications_wait', { ...filter, after_id, timeout_ms: 15000, ...extra })
    const pending = wait(cursor)
    post('first', '中文消息')
    const result = await pending
    assert.equal(result.timed_out, false)
    assert.equal(result.items[0].body, '中文消息')
    await until(() =>
      events.some((msg) => msg.method === 'notifications/resources/updated' && msg.params.uri === uri),
    )
    const read = await next.request('resources/read', { uri })
    assert.equal(JSON.parse(read.contents[0].text).items.filter((row) => row.title === token).length, 1)
    const closed = once(first.child, 'exit')
    first.child.kill()
    await closed
    post('second', 'after takeover')
    const resumed = await wait(result.next_cursor)
    assert.equal(resumed.items.length, 1)
    assert.equal(resumed.items[0].body, 'after takeover')
    const latest = await call(next, 'notifications_recent', { ...filter, limit: 1 })
    assert.ok(latest.has_more)
    const older = await call(next, 'notifications_recent', { ...filter, before_id: latest.next_before })
    assert.deepEqual(older.items, result.items)
    post('private', '验证码 871413')
    const secret = await wait(resumed.next_cursor, { keyword: undefined, exclude_redacted: false })
    assert.ok(secret.items.some((item) => item.redacted && !item.body))
    assert.ok(!JSON.stringify(secret).includes('871413'))
    const noTrigger = await wait(resumed.next_cursor, { keyword: undefined, timeout_ms: 100 })
    assert.equal(noTrigger.timed_out, true)
    await next.request('resources/unsubscribe', { uri })
  },
)
