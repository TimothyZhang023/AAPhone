// Cargo accepts a unit separator even when a checkout path contains spaces.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const paths = [
  [homedir(), '/home/build'],
  [resolve(root), '/build/aaphone'],
  [process.env.CARGO_HOME, '/build/cargo'],
  [process.env.RUSTUP_HOME, '/build/rustup'],
].filter(([path]) => path)

if (process.argv[2] === '--check') {
  for (const file of process.argv.slice(3)) {
    const data = readFileSync(file)
    for (const [path] of paths) {
      for (const prefix of new Set([path, path.replaceAll('\\', '/')])) {
        if (data.includes(prefix) || data.includes(Buffer.from(prefix, 'utf16le'))) {
          throw new Error('Local build path found in ' + file + '. Review compiler path mapping.')
        }
      }
    }
  }
} else {
  const flags =
    process.env.CARGO_ENCODED_RUSTFLAGS?.split('\x1f') ??
    (process.env.RUSTFLAGS ?? '').split(/\s+/).filter(Boolean)
  for (const [path, replacement] of paths) {
    flags.push('--remap-path-prefix=' + path + '=' + replacement)
  }
  process.stdout.write(flags.join('\x1f'))
}
