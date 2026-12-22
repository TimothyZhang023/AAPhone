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

async function verify(requested, input) {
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
    await call(first, 'android_launch', { serial, package: pkg })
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
    await second.request('resources/unsubscribe', { uri })
    console.log('首个客户端退出后继续接收、历史查询、去重与翻页通过')
    if (input) {
      await verifyInput(
        (name, args = {}) => call(second, name, { ...args, serial }),
        () => foreground(second),
      )
    }
  } finally {
    await Promise.all([close(first), close(second)])
  }
}

try {
  const { values } = parseArgs({
    options: { serial: { type: 'string' }, input: { type: 'boolean' }, help: { type: 'boolean' } },
  })
  if (values.help) {
    console.log(
      'node scripts/check-phone.mjs [--serial SERIAL] [--input]  打开选中的手机端并发送两条 AAPhone 测试通知。--input 额外测试包名输入并取消编辑。',
    )
  } else {
    await verify(values.serial ?? process.env.AAPHONE_PHONE_SERIAL, values.input)
  }
} catch (error) {
  console.error('真机验收失败', error.message)
  process.exitCode = 1
}
