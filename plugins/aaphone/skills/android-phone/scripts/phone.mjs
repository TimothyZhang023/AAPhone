// No package installation needed. Stdio adapter for a local task without native MCP discovery.
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { writeFile } from 'node:fs/promises'
import manifest from '../../../plugin.json' with { type: 'json' }

const program = process.platform === 'win32' ? 'aaphone-mcp.exe' : 'aaphone-mcp'
export const binary = fileURLToPath(new URL('../../../bin/' + program, import.meta.url))

export class LocalClient {
  #id = 0
  #pending = new Map()
  #closed = false
  constructor(executable = binary, env = process.env) {
    this.child = spawn(executable, [], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] })
    const lines = createInterface({ input: this.child.stdout })
    const fail = (err) => {
      this.#closed = true
      for (const entry of this.#pending.values()) {
        clearTimeout(entry.timer)
        entry.reject(err)
      }
      this.#pending.clear()
    }
    this.child.on('error', fail)
    this.child.stdin.on('error', fail)
    this.child.on('exit', (code) => fail(new Error('AAPhone exited with code ' + code)))
    lines.on('line', (line) => {
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        return fail(new Error('Malformed MCP reply'))
      }
      if (msg.method) {
        this.onNotification?.(msg)
        return
      }
      const entry = this.#pending.get(msg.id)
      if (!entry) return
      this.#pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error) entry.reject(new Error(msg.error.message))
      else entry.resolve(msg.result)
    })
  }
  send(msg) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
  }
  request(method, params = {}, timeout = 65000) {
    if (this.#closed) return Promise.reject(new Error('AAPhone client is closed'))
    const id = ++this.#id
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        if (!this.#closed)
          this.send({ method: 'notifications/cancelled', params: { requestId: id, reason: 'Timeout' } })
        reject(new Error(method + ' timed out'))
      }, timeout)
      this.#pending.set(id, { resolve, reject, timer })
      this.send({ id, method, params })
    })
  }
  async initialize() {
    const result = await this.request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'aaphone-local', version: manifest.version },
    })
    this.send({ method: 'notifications/initialized' })
    return result
  }
  async call(name, args = {}) {
    const result = await this.request('tools/call', { name, arguments: args })
    if (result.isError)
      throw new Error(result.structuredContent?.error ?? result.content?.[0]?.text ?? 'AAPhone failed')
    return result
  }
  close() {
    this.#closed = true
    this.child.stdin.end()
    const timer = setTimeout(() => {
      if (this.child.exitCode === null) this.child.kill()
    }, 2500)
    timer.unref()
  }
}

async function main() {
  const args = process.argv.slice(2)
  const tool = args.shift()
  const flag = args.indexOf('--image')
  const image = flag < 0 ? undefined : args.splice(flag, 2)[1]
  if (
    !tool ||
    args.length > 1 ||
    (tool === 'android_screenshot' && !image) ||
    (image && tool !== 'android_screenshot')
  ) {
    throw new Error('Usage: node phone.mjs --list | TOOL [json] [--image NEW_FILE.png]')
  }
  let raw = args[0]
  if (raw === '-') {
    raw = ''
    process.stdin.setEncoding('utf8')
    for await (const text of process.stdin) raw += text
  }
  const parameters = JSON.parse(raw?.trim() || '{}')
  const client = new LocalClient()
  try {
    await client.initialize()
    if (tool === '--list')
      return console.log(JSON.stringify((await client.request('tools/list')).tools, null, 2))
    const result = await client.call(tool, parameters)
    if (image) {
      const block = result.content.find((c) => c.type === 'image' && c.mimeType === 'image/png')
      if (!block) throw new Error('No screenshot returned')
      await writeFile(image, Buffer.from(block.data, 'base64'), { flag: 'wx' })
    }
    console.log(JSON.stringify(result.structuredContent, null, 2))
  } finally {
    client.close()
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
