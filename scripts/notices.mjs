// Include upstream notices alongside a local build without exposing any machine-specific paths.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const rustOnly = process.argv.includes('--rust-only')
const checkOnly = process.argv.includes('--check')
const target =
  process.env.CARGO_BUILD_TARGET ??
  /^host: (.+)$/m
    .exec(execFileSync('rustc', ['-vV'], { encoding: 'utf8', windowsHide: true }))?.[1]
    .trim()
if (!target) throw new Error('Rust build target is unknown')
const cargo = JSON.parse(
  execFileSync('cargo', ['metadata', '--locked', '--format-version', '1', '--filter-platform', target], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  }),
)
const read = (path) => readFileSync(path, 'utf8').replaceAll('\r\n', '\n').trim()
const packages = cargo.packages.filter((p) => p.source)
const texts = new Map()
const index = []
const supplemental = new Map()
for (const item of JSON.parse(read(join(root, 'third-party/manifest.json')))) {
  for (const label of item.packages) {
    if (supplemental.has(label)) throw new Error('Duplicate license entry for ' + label)
    supplemental.set(label, item)
  }
}
function licenseTexts(dir, nested = false) {
  const files = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!nested && entry.isDirectory() && /^licenses$/i.test(entry.name)) {
      files.push(...licenseTexts(join(dir, entry.name), true))
    } else if (
      entry.isFile() &&
      (nested || /^(license|licence|copying|notice|copyright)([._-]|$)/i.test(entry.name))
    ) {
      const data = read(join(dir, entry.name))
      if (data) files.push(data)
    }
  }
  return files
}
function collect(label, license, dir, link) {
  const files = licenseTexts(dir)
  const item = supplemental.get(label)
  if (item) {
    files.push(read(join(root, 'third-party', item.file)))
    link += '  ' + item.source
  }
  if (!license || files.length === 0 || files.some((data) => !data)) {
    throw new Error('Review license terms and supply a notice for ' + label)
  }
  index.push([label, license, link].filter(Boolean).join('  '))
  for (const data of files) {
    if (!texts.has(data)) texts.set(data, new Set())
    texts.get(data).add(label)
  }
}
function write(path) {
  if (checkOnly) return
  const lines = [
    read(join(root, 'NOTICE')),
    '',
    read(join(root, 'LICENSE')),
    '',
    'AAPhone third-party software notices',
    '',
    'This inventory covers the locked ' + target + ' build graph, including build tools.',
    'Not every component is linked into every executable.',
    'MPL-2.0 covered files are unmodified. Download their source from the .crate links below.',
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
  const source = pkg.license?.includes('MPL-2.0')
    ? '  https://static.crates.io/crates/' + pkg.name + '/' + pkg.name + '-' + pkg.version + '.crate'
    : ''
  collect(
    pkg.name + ' ' + pkg.version,
    pkg.license,
    dirname(pkg.manifest_path),
    'https://crates.io/crates/' + pkg.name + '/' + pkg.version + source,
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
console.log('Verified notice inputs for ' + target + ' (' + index.length + ' entries)')
