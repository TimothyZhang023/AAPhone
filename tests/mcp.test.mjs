import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { LocalClient } from '../plugins/aaphone/skills/android-phone/scripts/phone.mjs'

const bin =
  process.env.AAPHONE_MCP_BIN ||
  resolve('target/debug/aaphone-mcp' + (process.platform === 'win32' ? '.exe' : ''))
const uri = 'aaphone://notifications/recent'

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'aaphone-mcp-test-'))
  const clients = []
  const env = { ...process.env, AAPHONE_DATA_DIR: dir }
  env.AAPHONE_ADB = join(dir, 'nonexistent-adb')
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
  const guide = await readFile(new URL('../docs/mcp.md', import.meta.url), 'utf8')
  const documented = Array.from(
    guide.matchAll(/^\|\s*`((?:android|notifications)_\w+)`\s*\|/gm),
    ([, name]) => name,
  )
  assert.deepEqual(documented.sort(), Object.keys(byName).sort(), 'Document each advertised tool once')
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
      'android_rotation',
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
  assert.match(JSON.stringify(byName.android_panel.inputSchema), /background_settings/)
  assert.match(JSON.stringify(byName.android_key.inputSchema), /"forward_delete"/)
  assert.match(JSON.stringify(byName.android_rotation.inputSchema), /"reverse_landscape"/)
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

test('MCP 2026-07-28 acknowledges an inline resource subscription on the listen request', async (t) => {
  const client = (await setup(t))()
  const id = 'recent-ack'
  const ack = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Missing subscription acknowledgement')), 6000)
    client.onNotification = (msg) => {
      if (msg.method !== 'notifications/subscriptions/acknowledged') return
      clearTimeout(timeout)
      resolve(msg.params)
    }
  })
  client.send({
    id,
    method: 'subscriptions/listen',
    params: {
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
      },
      notifications: { resourceSubscriptions: [uri] },
    },
  })
  const params = await ack
  assert.equal(params._meta['io.modelcontextprotocol/subscriptionId'], id)
  assert.deepEqual(params.notifications.resourceSubscriptions, [uri])
  client.send({
    method: 'notifications/cancelled',
    params: { requestId: id, reason: 'Checked acknowledgement' },
  })
})

test('offline history, bounded waits and invalid parameters do not require a phone', async (t) => {
  const client = (await setup(t))()
  await client.initialize()
  await assert.rejects(client.call('android_devices'), /ADB/)
  await assert.rejects(client.call('android_connect', { address: '8.8.8.8:5555' }))
  await assert.rejects(client.call('android_connect', { address: '127.0.0.1:5555' }), /局域网/)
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
