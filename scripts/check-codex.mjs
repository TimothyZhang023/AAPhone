import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'

// --dots also refreshes the user's private plugin catalog. No turn or cloud task is submitted.
const host = spawn('codex', ['app-server', '--listen', 'stdio://'], {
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
    const timer = setTimeout(() => reject(new Error('Timeout from ' + method)), 45000)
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
    clientInfo: { name: 'aaphone_check', version: '0.1.2' },
    capabilities: { experimentalApi: true },
  })
  send({ method: 'initialized' })
  const cwd = process.cwd()
  if (process.argv.includes('--dots')) {
    const catalog = await call('plugin/list', {
      marketplaceKinds: ['created-by-me-remote'],
      forceRefetch: true,
    })
    const dots = catalog.marketplaces.flatMap((m) => m.plugins).find((p) => p.name === 'aaphone-dots')
    assert(dots?.installed && dots.enabled, 'AAPhone for Dots is not enabled for this account')
    console.log('Account plugin', dots.name, dots.version, 'enabled')
  }
  const plugins = await call('plugin/read', {
    pluginName: 'aaphone',
    marketplacePath: resolve('.agents/plugins/marketplace.json'),
  })
  console.log(
    'Plugin',
    plugins.plugin?.summary?.id,
    'skills',
    plugins.plugin?.skills?.map((s) => s.name),
    'servers',
    plugins.plugin?.mcpServers,
  )
  const skills = await call('skills/list', { cwds: [cwd], forceReload: true })
  const match = skills.data
    .flatMap((entry) => entry.skills)
    .filter((s) => s.name.includes('android-phone'))
  console.log(
    'Enabled skills',
    match.filter((s) => s.enabled).map((s) => s.name),
  )
  if (process.argv.includes('--dots')) {
    const skill = skills.data
      .flatMap((entry) => entry.skills)
      .find((s) => s.enabled && s.name.endsWith('phone-via-computer'))
    assert(skill, 'Missing enabled Dots skill')
    console.log('Account skill', skill.name)
  }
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
  assert(tools.includes('notifications_wait'))
  const result = await call('mcpServer/tool/call', {
    server: server.name,
    threadId,
    tool: 'android_devices',
    arguments: {},
  })
  assert(!result.isError)
  console.log('android_devices returned', result.structuredContent?.devices?.length, 'devices')
  assert(Array.isArray(result.structuredContent?.devices))
  assert(
    match.some((s) => s.enabled),
    'Skill not enabled',
  )
  const status = await call('mcpServer/tool/call', {
    server: server.name,
    threadId,
    tool: 'notifications_status',
    arguments: {},
  })
  assert(!status.isError && Number.isInteger(status.structuredContent?.next_cursor))
  console.log('Notification receiver', status.structuredContent.receiver.state)
} finally {
  for (const { timer } of pending.values()) clearTimeout(timer)
  host.stdin.end()
  const kill = setTimeout(() => {
    if (host.exitCode === null) host.kill()
  }, 3000)
  kill.unref()
}
