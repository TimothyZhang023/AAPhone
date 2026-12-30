import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import manifest from '../plugins/aaphone/plugin.json' with { type: 'json' }

// --dots also refreshes the user's private plugin catalog. No turn or cloud task is submitted.
const cwd = fileURLToPath(new URL('../', import.meta.url))
const checkDots = process.argv.includes('--dots')
const checkPhone = process.argv.includes('--phone')
const discoveryOnly = process.argv.includes('--discovery-only')
assert(!(discoveryOnly && checkPhone), 'Choose either discovery or phone checks')
const host = spawn('codex', ['app-server', '--listen', 'stdio://'], {
  cwd,
  windowsHide: true,
  stdio: ['pipe', 'pipe', 'pipe'],
})
const lines = createInterface({ input: host.stdout })
let serial = 0
const pending = new Map()
const send = (msg) => host.stdin.write(JSON.stringify(msg) + '\n')
const call = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++serial
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error('Timeout from ' + method))
    }, 45000)
    pending.set(id, { resolve, reject, timer })
    send({ id, method, params })
  })
lines.on('line', (line) => {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  if (message.method) {
    if ('id' in message)
      send({ id: message.id, error: { code: -32601, message: 'Unsupported by test client' } })
    return
  }
  const entry = pending.get(message.id)
  if (!entry) return
  pending.delete(message.id)
  clearTimeout(entry.timer)
  if (message.error) entry.reject(new Error(message.error.message))
  else entry.resolve(message.result)
})
host.stderr.on('data', (chunk) => {
  const text = chunk
    .toString()
    .split('\n')
    .filter((row) => row.toLowerCase().includes('aaphone') && /warn|fail|error/i.test(row))
  if (text.length) console.error(text.join('\n').slice(0, 900))
})
function fail(error) {
  for (const { timer, reject } of pending.values()) {
    clearTimeout(timer)
    reject(error)
  }
  pending.clear()
}
host.on('error', fail)
host.stdin.on('error', fail)
host.on('exit', (code) => fail(new Error('Codex exited ' + code)))
try {
  await call('initialize', {
    clientInfo: { name: 'aaphone_check', version: manifest.version },
    capabilities: { experimentalApi: true },
  })
  send({ method: 'initialized' })
  if (checkDots) {
    const catalog = await call('plugin/list', {
      marketplaceKinds: ['created-by-me-remote'],
      forceRefetch: true,
    })
    const dots = catalog.marketplaces.flatMap((m) => m.plugins).find((p) => p.name === 'aaphone-dots')
    assert(dots?.installed && dots.enabled, 'AAPhone for ChatGPT Dots is not enabled for this account')
    const detail = await call('plugin/read', {
      pluginName: dots.remotePluginId,
      remoteMarketplaceName: 'created-by-me-remote',
    })
    assert(
      detail.plugin?.skills?.some((s) => s.name === 'phone-via-computer'),
      'Missing Dots routing skill in account plugin',
    )
    console.log('Account plugin', dots.name, dots.version, 'enabled')
  }
  const plugins = await call('plugin/read', {
    pluginName: 'aaphone',
    marketplacePath: fileURLToPath(new URL('../.agents/plugins/marketplace.json', import.meta.url)),
  })
  console.log(
    'Plugin',
    plugins.plugin?.summary?.id,
    'skills',
    plugins.plugin?.skills?.map((s) => s.name),
    'servers',
    plugins.plugin?.mcpServers,
  )
  // On cold startup, remote plugin metadata can arrive ahead of the local skill cache.
  const expected = ['aaphone:android-phone']
  if (checkDots) expected.push('aaphone-dots:phone-via-computer')
  let missing = expected
  for (const wait of [0, 300, 600, 1200, 2400, 4000]) {
    if (wait) await delay(wait)
    const result = await call('skills/list', { cwds: [cwd], forceReload: true })
    const enabled = new Set(
      result.data
        .flatMap((entry) => entry.skills)
        .filter((s) => s.enabled)
        .map((s) => s.name),
    )
    missing = expected.filter((name) => !enabled.has(name))
    if (!missing.length) break
  }
  assert(!missing.length, 'Skills not enabled after refresh: ' + missing.join(', '))
  console.log('Enabled skills', expected)
  const start = await call('thread/start', { cwd, ephemeral: true })
  const threadId = start.thread.id
  const { data } = await call('mcpServerStatus/list', { threadId, limit: 200 })
  const server = data.find((s) => s.name.includes('aaphone'))
  if (!server) throw new Error('No local AAPhone server registered')
  const tools = Object.keys(server.tools)
  console.log(
    'MCP',
    server.name,
    'tools',
    tools.length,
    server.runtimeStatus?.status ?? '',
    server.toolsError ?? '',
  )
  assert(tools.includes('android_devices'))
  assert(tools.includes('android_rotation'))
  const type = server.tools.android_type
  const input = type?.inputSchema ?? type?.input_schema
  assert.equal(input?.properties?.paced?.type, 'boolean', 'Reload the local plugin for paced text entry')
  assert(tools.includes('notifications_wait'))
  if (!discoveryOnly) {
    const run = async (tool, args = {}) => {
      const result = await call('mcpServer/tool/call', {
        server: server.name,
        threadId,
        tool,
        arguments: args,
      })
      assert(!result.isError && result.structuredContent, tool + ' failed in Codex')
      return result.structuredContent
    }
    const { devices, active } = await run('android_devices')
    assert(Array.isArray(devices))
    console.log('android_devices returned', devices.length, 'devices')
    let status = await run('notifications_status')
    assert(Number.isInteger(status.next_cursor))
    if (checkPhone) {
      const phone = devices.find((d) => d.serial === active && d.state === 'device')
      assert(
        phone && ['usb', 'wireless'].includes(phone.transport),
        'Choose a connected phone in AAPhone',
      )
      if (process.env.AAPHONE_PHONE_SERIAL) {
        assert(active === process.env.AAPHONE_PHONE_SERIAL, 'Unexpected phone selected')
      }
      const info = await run('android_info', { serial: active })
      assert(info.serial === active && info.width > 0 && info.height > 0, 'Missing phone details')
      console.log(
        'Active phone',
        info.model,
        phone.transport,
        'Android',
        info.android,
        info.width + '×' + info.height,
      )
      const live = () => status.receiver.serial === active && status.receiver.state === 'live'
      for (let attempt = 0; attempt < 20 && !live(); attempt++) {
        await delay(500)
        status = await run('notifications_status')
      }
      assert(live(), 'Phone receiver not live. Check notification access and sync settings')
    }
    console.log('Notification receiver', status.receiver.state)
  }
} finally {
  for (const { timer } of pending.values()) clearTimeout(timer)
  host.stdin.end()
  const kill = setTimeout(() => {
    if (host.exitCode === null) host.kill()
  }, 3000)
  kill.unref()
}
