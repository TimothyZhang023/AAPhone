// macOS/Linux. Stage and install from the same explicit list used by Windows.
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const source = join(root, 'plugins/aaphone')
const read = (path) => JSON.parse(readFileSync(path, 'utf8'))
const name = 'aaphone-local'
const id = 'aaphone@' + name
const server = 'bin/aaphone-mcp'

export function stagePlugin(market, binary = join(source, server)) {
  const manifest = '.agents/plugins/marketplace.json'
  mkdirSync(dirname(join(market, manifest)), { recursive: true })
  copyFileSync(join(root, manifest), join(market, manifest))
  for (const file of read(join(root, 'scripts/plugin-files.json')).local) {
    const dest = join(market, 'plugins/aaphone', file)
    mkdirSync(dirname(dest), { recursive: true })
    if (basename(file) === 'mcp.json' || file === '.mcp.json') {
      const config = read(join(source, file))
      config.mcpServers.aaphone.command = './' + server
      writeFileSync(dest, JSON.stringify(config, null, 2) + '\n')
    } else if (file === server) {
      copyFileSync(binary, dest)
      chmodSync(dest, 0o755)
    } else {
      copyFileSync(join(source, file), dest)
    }
  }
}

function install() {
  if (process.platform === 'win32') throw new Error('On Windows, run scripts/install-plugin.ps1.')
  const base =
    process.platform === 'darwin'
      ? join(homedir(), 'Library/Application Support')
      : process.env.XDG_DATA_HOME || join(homedir(), '.local/share')
  const market = join(base, 'AAPhone/marketplace')
  const codex = (...args) =>
    JSON.parse(execFileSync('codex', ['plugin', ...args, '--json'], { encoding: 'utf8' }))
  const existing = codex('marketplace', 'list').marketplaces.find((item) => item.name === name)
  if (existing && resolve(existing.root) !== resolve(market)) {
    throw new Error('A different marketplace is already registered at ' + existing.root)
  }
  stagePlugin(market)
  if (!existing) codex('marketplace', 'add', market)
  const version = read(join(source, 'plugin.json')).version
  const enabled = () =>
    codex('list', '-m', name).installed.some(
      (p) => p.name === 'aaphone' && p.enabled && p.version === version,
    )
  if (!enabled()) codex('add', id)
  if (!enabled()) throw new Error('Codex has not enabled the expected plugin version')
  console.log('Enabled', id, version, join(market, 'plugins/aaphone'))
}

if (import.meta.main) install()
