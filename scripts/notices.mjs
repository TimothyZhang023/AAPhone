// Include upstream notices alongside a local build without exposing any machine-specific paths.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const rustOnly = process.argv.includes('--rust-only')
const cargo = JSON.parse(
  execFileSync(
    'cargo',
    ['metadata', '--locked', '--format-version', '1', '--filter-platform', 'x86_64-pc-windows-msvc'],
    { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true },
  ),
)
const read = (path) => readFileSync(path, 'utf8').replaceAll('\r\n', '\n').trim()
const packages = cargo.packages.filter((p) => p.source)
const texts = new Map()
const index = []
function collect(label, license, dir, link) {
  index.push([label, license, link].filter(Boolean).join('  '))
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !/^(license|licence|copying|notice|copyright)([._-]|$)/i.test(entry.name))
      continue
    const data = read(join(dir, entry.name))
    if (!data) continue
    if (!texts.has(data)) texts.set(data, new Set())
    texts.get(data).add(label)
  }
}
function write(path) {
  const lines = [
    'AAPhone third-party software notices',
    '',
    'This inventory includes dependencies from the locked Windows build graph.',
    'scrcpy-server v5.0.1   https://github.com/Genymobile/scrcpy/releases/tag/v5.0.1',
    read(join(root, 'crates/core/assets/scrcpy-LICENSE.txt')),
    '',
    ...index.toSorted(),
    '',
  ]
  for (const [content, labels] of texts) {
    lines.push('='.repeat(72), ...[...labels].toSorted(), '', content, '')
  }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, lines.join('\n'))
}
for (const pkg of packages) {
  collect(
    pkg.name + ' ' + pkg.version,
    pkg.license,
    dirname(pkg.manifest_path),
    'https://crates.io/crates/' + pkg.name + '/' + pkg.version,
  )
  if (pkg.name === 'openh264-sys2') {
    collect(
      'OpenH264 (bundled in ' + pkg.name + ' ' + pkg.version + ')',
      'BSD-2-Clause',
      join(dirname(pkg.manifest_path), 'upstream'),
      'https://github.com/cisco/openh264',
    )
  }
}
write(join(root, 'plugins/aaphone/assets/THIRD-PARTY.txt'))
if (!rustOnly) {
  const npm = JSON.parse(read(join(root, 'package-lock.json')))
  for (const [path, pkg] of Object.entries(npm.packages)) {
    if (!path || pkg.dev) continue
    const name = path.split('node_modules/').at(-1)
    collect(
      name + ' ' + pkg.version,
      pkg.license,
      join(root, path),
      'https://www.npmjs.com/package/' + name + '/v/' + pkg.version,
    )
  }
  write(join(root, 'out/THIRD-PARTY.txt'))
}
