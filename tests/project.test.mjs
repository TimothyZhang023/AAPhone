import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { posix } from 'node:path'
import { createHash } from 'node:crypto'

const read = (path) => readFileSync(path, 'utf8')
const json = (path) => JSON.parse(read(path))
const version = json('package.json').version
const local = 'plugins/aaphone/'
const dots = 'plugins/aaphone-dots/'

test('Android, desktop, Rust, local plugin and lock file versions agree', () => {
  const android = read('android/app/build.gradle')
  assert.equal(/versionName\s*=\s*"([^"]+)"/.exec(android)[1], version)
  assert.equal(/version\s*=\s*"([^"]+)"/.exec(read('Cargo.toml'))[1], version)
  for (const path of [
    'package-lock.json',
    'src-tauri/tauri.conf.json',
    local + 'plugin.json',
    local + '.codex-plugin/plugin.json',
  ]) {
    assert.equal(json(path).version, version, path)
  }
  const portable = json(local + 'plugin.json')
  const legacy = json(local + '.codex-plugin/plugin.json')
  assert.deepEqual(portable.extensions['com.openai'].interface, legacy.interface)
  const marketplace = json('.agents/plugins/marketplace.json')
  assert.equal(marketplace.plugins[0].source.path, './plugins/' + portable.name)
  assert.equal(legacy.mcpServers, './.mcp.json')
  const native = json(local + 'mcp.json').mcpServers
  assert.deepEqual(native, json(local + '.mcp.json').mcpServers)
  assert.equal(native.aaphone.command, './bin/aaphone-mcp.exe')
  assert.equal(native.aaphone.type, 'stdio')
  assert.equal(portable.extensions['com.openai'].requires_local_executor, true)
})

test('only trusted main runs can access the Android release signer', () => {
  const workflow = read('.github/workflows/ci.yml')
  const android = workflow.slice(workflow.indexOf('  android:\n'), workflow.indexOf('  windows:\n'))
  assert.match(android, /environment: android-release/)
  assert.match(android, /github\.ref == 'refs\/heads\/main'/)
  assert.match(android, /github\.event_name == 'push'/)
  assert.doesNotMatch(workflow, /pull_request_target/)
  const secrets = (text) => Array.from(text.matchAll(/secrets\.(\w+)/g), (m) => m[1]).sort()
  const step = android
    .split('\n      - name:')
    .find((value) => value.includes('sign-android.ps1 -FromCI'))
  assert.ok(step)
  assert.doesNotMatch(step, /gradlew|npm |cargo |build-android\.ps1/)
  const names = [
    'AAPHONE_ANDROID_KEYSTORE_BASE64',
    'AAPHONE_ANDROID_KEY_PASSWORD',
    'AAPHONE_ANDROID_STORE_PASSWORD',
  ]
  assert.deepEqual(secrets(step), names)
  assert.deepEqual(
    secrets(workflow).filter((name) => name.startsWith('AAPHONE_ANDROID_')),
    names,
  )
  for (const name of names) {
    assert.ok(read('scripts/android-keystore.ps1').includes(name))
    assert.ok(read('scripts/sign-android.ps1').includes('$env:' + name))
  }
  assert.match(read('android/release-cert.sha256').trim(), /^[a-f0-9]{64}$/)
  const gradle = read('android/app/build.gradle')
  assert.ok(!/storeFile|storePassword|keyPassword|keyAlias|\.jks\b/.test(gradle))
  assert.match(gradle, /signingConfig = signingConfigs.debug/)
})

test('isolated Dots skill and native skill match their directories and invocation examples', () => {
  assert.equal(json(dots + 'plugin.json').name, 'aaphone-dots')
  for (const [folder, name] of [
    [dots, 'phone-via-computer'],
    [local, 'android-phone'],
  ]) {
    const skill = folder + 'skills/' + name + '/'
    const md = read(skill + 'SKILL.md')
    assert.equal(/^name: (.+)$/m.exec(md)[1].trim(), name)
    assert.match(md, /^description: .{20,}$/m)
    assert.ok(read(skill + 'agents/openai.yaml').includes('$' + name))
    assert.ok(md.includes('android_devices') && md.includes('notifications_wait'))
  }
  const dotsFiles = json('scripts/plugin-files.json').dots.join('\n')
  assert.doesNotMatch(dotsFiles, /\.exe|mcp\.json|\.apk|\.mjs|\.sqlite/)
})

test('portable documentation includes all local links and their target sections', () => {
  const { portableDocs } = json('scripts/plugin-files.json')
  const contents = new Map(portableDocs.map((file) => [file, read(file)]))
  assert.equal(contents.size, portableDocs.length)
  assert.ok(contents.has('README.md'))
  for (const name of readdirSync('docs').filter((file) => file.endsWith('.md'))) {
    assert.ok(contents.has('docs/' + name), 'Not in the portable package: ' + name)
  }
  for (const [file, source] of contents) {
    if (!file.endsWith('.md')) continue
    const chinese = file.endsWith('.zh-CN.md')
    const partner = chinese ? file.replace('.zh-CN.md', '.md') : file.replace('.md', '.zh-CN.md')
    const link = '[' + (chinese ? 'English' : '简体中文') + '](' + posix.basename(partner) + ')'
    assert.ok(
      source.split('\n').slice(0, 5).join('\n').includes(link),
      file + ' needs a language switch',
    )
    assert.ok(contents.has(partner), 'Missing translation for ' + file)
    for (const [, url] of source.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (url.startsWith('https://')) continue
      const [relative, anchor] = decodeURIComponent(url).split('#')
      const target = relative ? posix.join(posix.dirname(file), relative) : file
      const destination = contents.get(target)
      assert.ok(destination, file + ' links outside the portable package: ' + url)
      if (!anchor) continue
      const sections = Array.from(destination.matchAll(/^#{1,6} (.+)$/gm), ([, title]) =>
        title
          .trim()
          .toLowerCase()
          .replace(/[^\p{L}\p{N}_ -]/gu, '')
          .replaceAll(' ', '-'),
      )
      assert.ok(sections.includes(anchor), file + ' links to a missing section: ' + url)
    }
  }
})

test('desktop permissions cover only local event subscriptions and theme changes', () => {
  const capability = json('src-tauri/capabilities/main.json')
  assert.equal(capability.remote, undefined)
  assert.deepEqual(capability.windows, ['main'])
  assert.deepEqual(capability.permissions.toSorted(), [
    'core:event:allow-listen',
    'core:event:allow-unlisten',
    'core:window:allow-set-theme',
  ])
  assert.doesNotMatch(
    json('src-tauri/tauri.conf.json').app.security.csp,
    /asset:|asset\.localhost|unsafe-eval/,
  )
})

test('Android listener uses the platform binding, no network or backup permissions', () => {
  const manifest = read('android/app/src/main/AndroidManifest.xml')
  assert.doesNotMatch(manifest, /android\.permission\.INTERNET|android:debuggable="true"/)
  assert.match(manifest, /android:allowBackup="false"/)
  assert.match(manifest, /android:permission="android.permission.BIND_NOTIFICATION_LISTENER_SERVICE"/)
  assert.match(manifest, /android:name="\.PhoneListener"[^>]*android:exported="false"/s)
  assert.doesNotMatch(manifest, /android\.permission\.(WAKE_LOCK|REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)/)
  assert.match(
    manifest,
    /android:name="\.SyncService"[^>]*android:exported="false"[^>]*android:foregroundServiceType="specialUse"/s,
  )
  assert.match(manifest, /android:name="\.SyncReceiver"[^>]*android:exported="false"/s)
  assert.match(manifest, /android:name="\.BackgroundActivity"[^>]*android:exported="false"/s)
  for (const action of ['BOOT_COMPLETED', 'MY_PACKAGE_REPLACED']) {
    assert.ok(manifest.includes('android.intent.action.' + action))
  }
})

test('vendored scrcpy server and Gradle bootstrap match the pinned files', () => {
  for (const [path, expected] of [
    [
      'crates/core/assets/scrcpy-server',
      '764eb6f79811d5211fe9df341120882ba9994c7a61b897d7bf3fb662e53bc536',
    ],
    [
      'android/gradle/wrapper/gradle-wrapper.jar',
      '7d3a4ac4de1c32b59bc6a4eb8ecb8e612ccd0cf1ae1e99f66902da64df296172',
    ],
  ]) {
    assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), expected, path)
  }
  assert.equal(read(local + 'assets/scrcpy-LICENSE.txt'), read('crates/core/assets/scrcpy-LICENSE.txt'))
  assert.match(
    read('android/gradle/wrapper/gradle-wrapper.properties'),
    /^distributionSha256Sum=[a-f0-9]{64}$/m,
  )
})
