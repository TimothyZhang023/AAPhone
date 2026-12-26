// Run explicitly on an unlocked, authorized phone. Only the companion app is operated.
import { companionLabels } from './companion-labels.mjs'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { binary, LocalClient } from '../plugins/aaphone/skills/android-phone/scripts/phone.mjs'

const pkg = 'dev.aaphone.bridge'
const uri = 'aaphone://notifications/recent'

function check(ok, message) {
  if (!ok) throw new Error(message)
}
async function until(predicate, message) {
  const deadline = Date.now() + 15000
  do {
    if (await predicate()) return
    await delay(350)
  } while (Date.now() < deadline)
  throw new Error(message)
}

async function close(client) {
  if (!client?.child.pid || client.child.exitCode !== null || client.child.signalCode) return
  const done = once(client.child, 'exit')
  client.close()
  await done
}

// This opt-in test edits a temporary dialog and only dismisses it. Never press Save.
async function verifyInput(call, foreground, labels) {
  const nodes = async () => {
    await foreground()
    return (await call('android_ui')).nodes.filter((n) => n.package === pkg)
  }
  const has = (items, text) => items.some((n) => n.text === text && n.enabled)
  const editor = (items) => items.find((n) => n.class === 'android.widget.EditText')
  const range = labels.source_filter.replace('%1$s', labels.all_apps)
  const start = await nodes()
  check(
    has(start, range) && has(start, labels.select_sources),
    'The input check requires the default sync scope and a visible source selector.',
  )
  await call('android_tap_node', { selector: labels.select_sources })
  await delay(600)
  const dialog = await nodes()
  const field = editor(dialog)
  check(
    field && has(dialog, labels.cancel) && has(dialog, labels.package_title),
    'AAPhone source settings did not open.',
  )
  try {
    if (!field.focused) {
      const [x, y] = field.center
      await foreground()
      await call('android_tap', { x, y })
      await delay(600)
    }
    check(editor(await nodes())?.focused, 'The package name field is not focused.')
    const text = 'dev.aaphone.check42'
    await foreground()
    await call('android_type', { text, paste: false })
    await delay(500)
    check(editor(await nodes())?.text === text, 'The phone keyboard changed the package name.')
  } finally {
    // Back can dismiss the keyboard or the dialog. Query again before taking action.
    let current = await nodes()
    if (editor(current) && has(current, labels.cancel)) {
      await call('android_key', { key: 'back' })
      await delay(600)
      current = await nodes()
    }
    if (editor(current) && has(current, labels.cancel)) {
      await call('android_tap_node', { selector: labels.cancel })
      await delay(600)
      current = await nodes()
    }
    check(!editor(current) && has(current, range), 'Check the source selection dialog on the phone.')
  }
  console.log('Typing, cancelling and preserving sync scope passed.')
}

// Exercise both MCP wire revisions against the same Android notification. The current
// protocol uses inline client capabilities on a dedicated long-lived listen request.
async function verifyBackground(bin, client, serial, updates, labels) {
  const modern = new LocalClient(bin)
  const id = 'background-check'
  let acknowledged = false,
    updated = false
  const call = async (name, args = {}) =>
    (await client.call(name, { serial, ...args })).structuredContent
  const selector = labels.guide_test
  const panel = async () => {
    await call('android_panel', { panel: 'background_settings' })
    for (const wait of [850, 400]) {
      await delay(wait)
      check(
        (await call('android_info')).foreground === pkg,
        'Background settings did not open or another app is in front.',
      )
      const items = (await call('android_ui')).nodes.filter((n) => n.package === pkg)
      check(
        (await call('android_info')).foreground === pkg,
        'The foreground app changed while reading Background settings. Stopped.',
      )
      if (items.some((n) => n.text === selector)) return items
    }
    throw new Error('Show Background settings with the test button visible.')
  }
  try {
    modern.onNotification = (msg) => {
      if (msg.params?._meta?.['io.modelcontextprotocol/subscriptionId'] !== id) return
      if (
        msg.method === 'notifications/subscriptions/acknowledged' &&
        msg.params.notifications?.resourceSubscriptions?.includes(uri)
      )
        acknowledged = true
      if (msg.method === 'notifications/resources/updated' && msg.params.uri === uri) updated = true
    }
    modern.send({
      method: 'subscriptions/listen',
      id,
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
        notifications: { resourceSubscriptions: [uri] },
      },
    })
    await until(() => acknowledged, 'The new MCP client did not acknowledge the subscription.')
    const items = await panel()
    const { next_cursor: after_id, receiver: initial } = (await client.call('notifications_status'))
      .structuredContent
    check(
      initial.serial === serial && initial.state === 'live',
      'The notification channel for this phone is not ready.',
    )
    check(
      initial.background?.running && items.some((n) => n.text === labels.background_stop),
      initial.background?.running === false && items.some((n) => n.text === labels.background_start)
        ? 'Start the background service on your phone first.'
        : 'The computer and phone disagree on service status. Try again shortly.',
    )
    check(
      items.some((n) => n.text === selector && n.enabled),
      'Wait for the previous background test to finish.',
    )
    const before = updates()
    updated = false
    check((await call('android_info')).foreground === pkg, 'The foreground app changed.')
    await call('android_tap_node', { selector })
    await delay(1600)
    check(
      (await call('android_info')).foreground !== pkg,
      'The companion did not move to the background.',
    )
    const keyword = labels.background_test_title
    const result = await call('notifications_wait', {
      package: pkg,
      keyword,
      after_id,
      timeout_ms: 32000,
    })
    check(
      !result.timed_out && result.items.length === 1 && result.items[0].title === keyword,
      'Expected one background test notification.',
    )
    await until(
      () => updated && updates() > before,
      'Only one or neither of the two MCP subscriptions received an update.',
    )
    const { receiver } = (await client.call('notifications_status')).structuredContent
    check(
      receiver.state === 'live' && receiver.serial === serial && receiver.background?.running,
      'The computer did not confirm background service status.',
    )
    check(
      (await call('android_info')).foreground !== pkg,
      'The companion came to the foreground before the test ended.',
    )
    const final = await panel()
    check(
      final.some((n) => n.text.startsWith(labels.guide_test_ack.split(' · ')[0])),
      'The phone did not receive confirmation from the computer.',
    )
    console.log(
      'Background receipt, acknowledgement, resources/subscribe and subscriptions/listen passed.',
    )
  } finally {
    if (acknowledged)
      modern.send({
        method: 'notifications/cancelled',
        params: { requestId: id, reason: 'Check complete' },
      })
    await close(modern)
  }
}

async function verify(requested, input, background) {
  const bin = process.env.AAPHONE_MCP_BIN || binary
  const first = new LocalClient(bin)
  let second
  const call = async (client, name, args = {}) => (await client.call(name, args)).structuredContent
  try {
    const hello = await first.initialize()
    const { active, devices } = await call(first, 'android_devices')
    const serial = requested ?? active
    check(serial && serial === active, 'Select the physical test phone in AAPhone on the computer.')
    const device = devices.find((d) => d.serial === serial && d.state === 'device')
    check(
      device && ['usb', 'wireless'].includes(device.transport),
      'The phone is offline or unauthorized.',
    )
    const apps = await call(first, 'android_apps', { serial, filter: pkg })
    check(apps.packages.includes(pkg), 'Install AAPhone on your phone first.')
    const foreground = async (client) => {
      const info = await call(client, 'android_info', { serial })
      check(
        info.foreground === pkg,
        'Stopped because AAPhone is not in front. Unlock the phone and open AAPhone.',
      )
      return info
    }
    await call(first, 'android_panel', { serial, panel: 'companion' })
    await delay(500)
    const info = await foreground(first)
    console.log(
      'MCP',
      hello.serverInfo.version,
      device.transport,
      'Android',
      info.android,
      info.width + '×' + info.height,
    )
    const image = await first.call('android_screenshot', { serial })
    const png = Buffer.from(
      image.content.find((c) => c.type === 'image' && c.mimeType === 'image/png')?.data ?? '',
      'base64',
    )
    check(
      png.length > 24 && png.readUInt32BE(16) === info.width && png.readUInt32BE(20) === info.height,
      'Screenshot dimensions do not match. Keep the phone orientation steady.',
    )
    const live = async (client) => {
      const { receiver } = await call(client, 'notifications_status')
      return receiver.serial === serial && receiver.state === 'live'
    }
    await until(() => live(first), 'Check notification access and the sync switch on the phone.')
    console.log('Launch, native resolution screenshot and notification connection passed.')

    second = new LocalClient(bin)
    await second.initialize()
    let changes = 0
    second.onNotification = (msg) => {
      if (msg.method === 'notifications/resources/updated' && msg.params?.uri === uri) changes++
    }
    await second.request('resources/subscribe', { uri })
    await foreground(first)
    const labels = companionLabels((await call(first, 'android_ui', { serial })).nodes)
    const { send_test: button, test_title: title } = labels
    const filter = { serial, package: pkg, keyword: title }
    const send = async (client) => {
      await foreground(client)
      const { nodes } = await call(client, 'android_ui', { serial, contains: button })
      check(
        nodes.length === 1 && nodes[0].package === pkg && nodes[0].text === button && nodes[0].enabled,
        'Open AAPhone and make sure Send test notification is visible and enabled.',
      )
      const { next_cursor: after_id } = await call(second, 'notifications_status')
      const before = changes
      await foreground(client)
      const [page] = await Promise.all([
        call(second, 'notifications_wait', { ...filter, after_id, timeout_ms: 20000 }),
        call(client, 'android_tap_node', { serial, selector: button }),
      ])
      check(!page.timed_out, 'Timed out. Allow AAPhone to post test notifications on the phone.')
      check(
        page.items.length === 1 && page.items[0].id > after_id && page.items[0].title === title,
        'The test notification was out of order or duplicated.',
      )
      await until(() => changes > before, 'No MCP resource update received.')
      return page.items[0].id
    }
    const firstId = await send(first)
    console.log('UI inspection, tap, notification wait and subscription passed.')
    await close(first)
    await until(() => live(second), 'Notification sync did not recover after the first client exited.')
    const secondId = await send(second)
    const latest = await call(second, 'notifications_recent', { ...filter, limit: 1 })
    check(
      latest.items[0]?.id === secondId && latest.has_more && latest.next_before,
      'The newest event is missing from notification history.',
    )
    const older = await call(second, 'notifications_recent', {
      ...filter,
      before_id: latest.next_before,
      limit: 1,
    })
    check(older.items[0]?.id === firstId, 'Pagination failed or the notification was delivered twice.')
    console.log('Client handoff, history, deduplication and pagination passed.')
    if (input) {
      await verifyInput(
        (name, args = {}) => call(second, name, { ...args, serial }),
        () => foreground(second),
        labels,
      )
    }
    if (background) await verifyBackground(bin, second, serial, () => changes, labels)
    await second.request('resources/unsubscribe', { uri })
  } finally {
    await Promise.all([close(first), close(second)])
  }
}

try {
  const { values } = parseArgs({
    options: {
      serial: { type: 'string' },
      input: { type: 'boolean' },
      background: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  })
  if (values.help) {
    console.log(
      'node scripts/check-phone.mjs [--serial SERIAL] [--input] [--background]  Sends two AAPhone test notifications. --input tests typing and cancels the edit. --background sends one more from the background and checks both MCP subscriptions.',
    )
  } else {
    await verify(values.serial ?? process.env.AAPHONE_PHONE_SERIAL, values.input, values.background)
  }
} catch (error) {
  console.error('Physical device check failed', error.message)
  process.exitCode = 1
}
