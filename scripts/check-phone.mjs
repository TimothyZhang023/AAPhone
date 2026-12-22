// Run explicitly on an unlocked, authorized phone. Only the companion app is operated.
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { binary, LocalClient } from '../plugins/aaphone/skills/android-phone/scripts/phone.mjs'

const pkg = 'dev.aaphone.bridge'
const title = 'AAPhone 连接测试'
const button = '发送测试通知'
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
async function verifyInput(call, foreground) {
  const nodes = async () => {
    await foreground()
    return (await call('android_ui')).nodes.filter((n) => n.package === pkg)
  }
  const has = (items, text) => items.some((n) => n.text === text && n.enabled)
  const editor = (items) => items.find((n) => n.class === 'android.widget.EditText')
  const range = '来源范围 · 全部应用'
  const start = await nodes()
  check(has(start, range) && has(start, '选择来源应用'), '仅在默认同步范围且来源设置可见时执行输入检查')
  await call('android_tap_node', { selector: '选择来源应用' })
  await delay(600)
  const dialog = await nodes()
  const field = editor(dialog)
  check(field && has(dialog, '取消') && has(dialog, '只同步这些包名'), '未打开 AAPhone 来源设置')
  try {
    if (!field.focused) {
      const [x, y] = field.center
      await foreground()
      await call('android_tap', { x, y })
      await delay(600)
    }
    check(editor(await nodes())?.focused, '包名输入框未获得焦点')
    const text = 'dev.aaphone.check42'
    await foreground()
    await call('android_type', { text, paste: false })
    await delay(500)
    check(editor(await nodes())?.text === text, '手机输入法改写了包名')
  } finally {
    // Back can dismiss the keyboard or the dialog. Query again before taking action.
    let current = await nodes()
    if (editor(current) && has(current, '取消')) {
      await call('android_key', { key: 'back' })
      await delay(600)
      current = await nodes()
    }
    if (editor(current) && has(current, '取消')) {
      await call('android_tap_node', { selector: '取消' })
      await delay(600)
      current = await nodes()
    }
    check(!editor(current) && has(current, range), '请检查手机上的来源设置对话框')
  }
  console.log('包名逐字输入、取消编辑和同步范围核对通过')
}

// Exercise both MCP wire revisions against the same Android notification. The current
// protocol uses inline client capabilities on a dedicated long-lived listen request.
async function verifyBackground(bin, client, serial, updates) {
  const modern = new LocalClient(bin)
  const id = 'background-check'
  let acknowledged = false,
    updated = false
  const call = async (name, args = {}) =>
    (await client.call(name, { serial, ...args })).structuredContent
  const selector = '退到后台并测试'
  const panel = async () => {
    await call('android_panel', { panel: 'background_settings' })
    for (const wait of [850, 400]) {
      await delay(wait)
      check((await call('android_info')).foreground === pkg, '未打开后台运行设置或前台已切换')
      const items = (await call('android_ui')).nodes.filter((n) => n.package === pkg)
      check((await call('android_info')).foreground === pkg, '读取后台运行设置时前台已切换，已停止操作')
      if (items.some((n) => n.text === selector)) return items
    }
    throw new Error('未找到后台测试按钮，请确认后台运行设置页面可见')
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
    await until(() => acknowledged, '新版 MCP 未确认订阅')
    const items = await panel()
    const { next_cursor: after_id, receiver: initial } = (await client.call('notifications_status'))
      .structuredContent
    check(initial.serial === serial && initial.state === 'live', '当前手机的通知通道未就绪')
    check(
      initial.background?.running && items.some((n) => n.text === '停止常驻服务'),
      initial.background?.running === false && items.some((n) => n.text === '开启常驻服务')
        ? '请先在手机端开启常驻服务'
        : '手机与电脑的常驻服务状态尚未同步，请稍后再试',
    )
    check(
      items.some((n) => n.text === selector && n.enabled),
      '后台测试按钮暂不可用，请等待上一次测试结束',
    )
    const before = updates()
    updated = false
    check((await call('android_info')).foreground === pkg, '前台已切换')
    await call('android_tap_node', { selector })
    await delay(1600)
    check((await call('android_info')).foreground !== pkg, '手机端未进入后台')
    const keyword = 'AAPhone 后台测试'
    const result = await call('notifications_wait', {
      package: pkg,
      keyword,
      after_id,
      timeout_ms: 32000,
    })
    check(
      !result.timed_out && result.items.length === 1 && result.items[0].title === keyword,
      '未收到唯一的后台测试通知',
    )
    await until(() => updated && updates() > before, '未同时收到两种 MCP 订阅更新')
    const { receiver } = (await client.call('notifications_status')).structuredContent
    check(
      receiver.state === 'live' && receiver.serial === serial && receiver.background?.running,
      '电脑未确认常驻服务状态',
    )
    check((await call('android_info')).foreground !== pkg, '测试结束前手机端返回了前台')
    const final = await panel()
    check(
      final.some((n) => n.text.startsWith('上次后台测试已送达电脑')),
      '手机端未确认电脑回执',
    )
    console.log('后台接收、回执、resources/subscribe 和 subscriptions/listen 两种订阅通过')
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
    check(serial && serial === active, '请在 AAPhone 桌面端选择要验收的实体手机')
    const device = devices.find((d) => d.serial === serial && d.state === 'device')
    check(device && ['usb', 'wireless'].includes(device.transport), '手机不在线或未授权')
    const apps = await call(first, 'android_apps', { serial, filter: pkg })
    check(apps.packages.includes(pkg), '请先安装 AAPhone 手机端')
    const foreground = async (client) => {
      const info = await call(client, 'android_info', { serial })
      check(info.foreground === pkg, '当前前台不是 AAPhone，已停止操作。请解锁手机并打开 AAPhone')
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
      '截图尺寸与当前方向不符，请保持手机方向稳定',
    )
    const live = async (client) => {
      const { receiver } = await call(client, 'notifications_status')
      return receiver.serial === serial && receiver.state === 'live'
    }
    await until(() => live(first), '手机通知通道未就绪，请检查通知访问和同步开关')
    console.log('应用启动、原分辨率截图、通知连接通过')

    second = new LocalClient(bin)
    await second.initialize()
    let changes = 0
    second.onNotification = (msg) => {
      if (msg.method === 'notifications/resources/updated' && msg.params?.uri === uri) changes++
    }
    await second.request('resources/subscribe', { uri })
    const filter = { serial, package: pkg, keyword: title }
    const send = async (client) => {
      await foreground(client)
      const { nodes } = await call(client, 'android_ui', { serial, contains: button })
      check(
        nodes.length === 1 && nodes[0].package === pkg && nodes[0].text === button && nodes[0].enabled,
        '请打开手机端，确保“发送测试通知”按钮可见且可用',
      )
      const { next_cursor: after_id } = await call(second, 'notifications_status')
      const before = changes
      await foreground(client)
      const [page] = await Promise.all([
        call(second, 'notifications_wait', { ...filter, after_id, timeout_ms: 20000 }),
        call(client, 'android_tap_node', { serial, selector: button }),
      ])
      check(!page.timed_out, '等待超时，请在手机上允许 AAPhone 发送测试通知')
      check(
        page.items.length === 1 && page.items[0].id > after_id && page.items[0].title === title,
        '测试通知未按序到达或重复投递',
      )
      await until(() => changes > before, '未收到 MCP 资源更新事件')
      return page.items[0].id
    }
    const firstId = await send(first)
    console.log('界面识别、按钮点击、新通知等待、资源订阅通过')
    await close(first)
    await until(() => live(second), '首个客户端退出后通知未恢复')
    const secondId = await send(second)
    const latest = await call(second, 'notifications_recent', { ...filter, limit: 1 })
    check(
      latest.items[0]?.id === secondId && latest.has_more && latest.next_before,
      '通知历史缺少最新记录',
    )
    const older = await call(second, 'notifications_recent', {
      ...filter,
      before_id: latest.next_before,
      limit: 1,
    })
    check(older.items[0]?.id === firstId, '通知分页错误或重复投递')
    console.log('首个客户端退出后继续接收、历史查询、去重与翻页通过')
    if (input) {
      await verifyInput(
        (name, args = {}) => call(second, name, { ...args, serial }),
        () => foreground(second),
      )
    }
    if (background) await verifyBackground(bin, second, serial, () => changes)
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
      'node scripts/check-phone.mjs [--serial SERIAL] [--input] [--background]  发送两条 AAPhone 测试通知。--input 检查包名输入并取消编辑。--background 将手机端移入后台，再发一条测试通知并核对两种 MCP 订阅。',
    )
  } else {
    await verify(values.serial ?? process.env.AAPHONE_PHONE_SERIAL, values.input, values.background)
  }
} catch (error) {
  console.error('真机验收失败', error.message)
  process.exitCode = 1
}
