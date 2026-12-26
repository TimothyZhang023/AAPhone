import { call, desktop, type Query, type Item, type Page, type Status } from './api'
import { Devices } from './device'
import {
  $,
  bind,
  body,
  button,
  check,
  close,
  copyButton,
  el,
  field,
  foot,
  icon,
  input,
  line,
  localDate,
  note,
  show,
  toast,
} from './ui'

const timeline = $('timeline')
const search = $<HTMLInputElement>('search')
const reset = $('reset-filter')
const clear = $<HTMLButtonElement>('clear')
const durations = [
  ['全部时间', 0],
  ['最近 1 小时', 1],
  ['最近 24 小时', 24],
  ['最近 3 天', 72],
] as const
type Filters = { pkg: string; hours: number; hide: boolean; all: boolean }
const initial: Filters = { pkg: '', hours: 0, hide: false, all: false }

function appIcon(item: Item) {
  let h = 0
  for (const ch of item.package) h = (h * 31 + ch.charCodeAt(0)) % 5
  const symbol = el('span', 'origin tone-' + h)
  if (item.package === 'dev.aaphone.bridge') symbol.append(icon('Smartphone'))
  else if (item.package === 'com.android.shell') symbol.append(icon('SquareTerminal'))
  else if (item.redacted) symbol.append(icon('LockKeyhole'))
  else
    symbol.textContent =
      Array.from(
        item.app === item.package ? (item.package.split('.').at(-1) ?? '?') : item.app,
      )[0]?.toUpperCase() ?? '?'
  return symbol
}

function row(item: Item, open: () => void, history = false) {
  const card = button('', open, 'message')
  const content = el('div', 'message-body')
  const meta = el('div', 'message-head')
  meta.append(
    el('span', '', item.app || item.package),
    el('time', '', localDate(item.received_at, !history)),
  )
  content.append(meta, el('strong', '', item.title || item.body))
  if (item.body && item.title) content.append(el('p', '', item.body))
  if (history) content.append(el('small', '', item.serial + ' · ' + item.package))
  if (item.redacted) card.classList.add('redacted')
  card.append(appIcon(item), content)
  return card
}

export class Inbox {
  private devices: Devices
  private filters: Filters = { ...initial }
  private timer?: number
  private digest = ''
  private lastPoll?: string
  private requestId = 0
  private hasReceipt = false

  constructor(devices: Devices) {
    this.devices = devices
    search.oninput = () => {
      window.clearTimeout(this.timer)
      this.timer = window.setTimeout(() => void this.update(), 170)
    }
    bind('filter', () => this.filter())
    bind('reset-filter', () => {
      this.filters = { ...initial }
      return this.update()
    })
    bind('view-all', () => this.history())
    bind('clear', () => this.confirmClear())
    bind('test-filter', () => this.match())
    clear.disabled = true
  }

  private get query(): Query {
    const f = this.filters
    return {
      serial: f.all ? undefined : (this.devices.selected ?? undefined),
      keyword: search.value.trim() || undefined,
      package: f.pkg || undefined,
      since_ms: f.hours ? Date.now() - f.hours * 3600000 : undefined,
      limit: 40,
      exclude_redacted: f.hide,
    }
  }

  async update(revision?: Status['inboxRevision']) {
    const query = this.query
    // Manual refresh, searches and sliding time windows always read a fresh
    // page. Only memoize the last successful automatic poll.
    const poll =
      revision && !query.since_ms
        ? JSON.stringify([
            revision,
            query,
            new Date().toDateString(),
            this.devices.current,
            this.devices.live,
            this.devices.receiver?.state,
          ])
        : undefined
    if (poll && poll === this.lastPoll) return
    this.lastPoll = undefined
    const id = ++this.requestId
    const { pkg, hours, hide, all } = this.filters
    const label = [
      pkg,
      hours ? '近 ' + hours + ' 小时' : '',
      hide ? '不含敏感通知' : '',
      all ? '全部设备' : '',
    ]
      .filter(Boolean)
      .join(' · ')
    reset.hidden = !label
    reset.querySelector('span')!.textContent = label
    const filtered = !!(label || query.keyword)
    let page: Page
    try {
      page = desktop
        ? await call<Page>('recent', { query })
        : { items: [], next_cursor: 0, next_before: null, has_more: false }
    } catch (err) {
      if (id === this.requestId) {
        this.digest = ''
        clear.disabled = true
        timeline.replaceChildren(note('无法读取记录。' + String(err)))
      }
      return
    }
    if (id !== this.requestId) return
    this.lastPoll = poll
    clear.disabled = !page.items.length
    const digest = JSON.stringify([
      page.items.map((i) => i.id),
      page.has_more,
      new Date().toDateString(),
      filtered,
      this.devices.current,
      this.devices.live,
      this.devices.receiver?.state,
    ])
    if (this.digest === digest) return
    this.digest = digest
    timeline.replaceChildren()
    if (!page.items.length) {
      const empty = el('div', 'inbox-empty')
      const status = this.devices.receiver?.state
      const message = filtered
        ? '没有匹配的通知'
        : this.devices.live
          ? '还没有新通知'
          : status === 'permission'
            ? '需要通知访问权限'
            : status === 'missing'
              ? '尚未安装手机端'
              : '等待同步通知'
      empty.append(icon(filtered ? 'Search' : 'BellRing'), el('strong', '', message))
      if (filtered) empty.append(note('试试其他关键词或调整筛选条件。'))
      else if (this.devices.live) empty.append(note('可在手机端发送一条测试通知。'))
      else if (this.devices.current) empty.append(note('在手机端开启通知访问后，新消息会出现在这里。'))
      else empty.append(note('连接设备后，手机发来的新消息会显示在这里。'))
      if (!filtered && this.devices.current)
        empty.append(
          button(
            status === 'missing' ? '安装手机端' : '管理手机端',
            () => this.devices.companion(),
            'btn',
          ),
        )
      timeline.append(empty)
      this.hasReceipt = false
      return
    }
    let last = ''
    for (const item of page.items) {
      const tag = new Date(item.received_at).toLocaleDateString('zh-CN')
      if (tag !== last) {
        timeline.append(el('h3', 'day', tag === new Date().toLocaleDateString('zh-CN') ? '今天' : tag))
        last = tag
      }
      timeline.append(row(item, () => this.detail(item)))
    }
    if (page.has_more) timeline.append(button('查看更早的记录', () => this.history(), 'btn flat'))
    if (!this.hasReceipt) timeline.scrollTop = 0
    this.hasReceipt = true
  }

  private detail(item: Item) {
    const active = show('通知详情')
    const header = el('div', 'from')
    header.append(appIcon(item), el('strong', '', item.app || item.package))
    body.append(header)
    if (item.title) body.append(el('h3', 'detail-title', item.title))
    if (item.body) body.append(note(item.body, 'detail-body'))
    body.append(
      line('来源包名', item.package),
      line('手机', item.serial),
      line('通知时间', localDate(item.posted_at)),
      line('收到时间', localDate(item.received_at)),
      line('本地序号', String(item.id)),
    )
    foot.append(
      copyButton(item.package, '复制包名'),
      button('匹配此来源', () => this.match(item.package), 'btn', 'Zap'),
    )
    if (item.serial === this.devices.current)
      foot.append(
        button(
          '打开应用',
          async () => {
            await this.devices.operate({ op: 'launch', package: item.package }, item.serial)
            if (active()) close()
          },
          'btn primary',
        ),
      )
  }

  private filter() {
    show('筛选通知')
    const pkg = input('完整包名，留空为全部', this.filters.pkg)
    const duration = el('select', 'field')
    for (const [name, hours] of durations) duration.add(new Option(name, String(hours)))
    duration.value = String(this.filters.hours)
    const hide = check('隐藏已遮盖的敏感通知', this.filters.hide)
    const all = check('包含其他设备的记录', this.filters.all)
    body.append(field('来源应用', pkg), field('接收时间', duration), hide.holder, all.holder)
    foot.append(
      button('重置', () => {
        this.filters = { ...initial }
        close()
        return this.update()
      }),
      button(
        '应用筛选',
        () => {
          if (pkg.value.trim() && !validPackage(pkg.value.trim()))
            throw new Error('请输入正确的应用包名')
          this.filters = {
            pkg: pkg.value.trim(),
            hours: Number(duration.value),
            hide: hide.control.checked,
            all: all.control.checked,
          }
          close()
          return this.update()
        },
        'btn primary',
      ),
    )
  }

  private async history() {
    const active = show('通知历史', true)
    const query = { ...this.query, limit: 35 }
    const list = el('div', 'history')
    let before: number | undefined
    const more = button('加载更早记录', () => read())
    more.hidden = true
    async function read() {
      const page = await call<Page>('recent', { query: { ...query, before_id: before } })
      if (!active()) return
      for (const item of page.items) list.append(row(item, () => openItem(item), true))
      if (!list.childElementCount) list.append(note('当前条件下没有记录。'))
      before = page.next_before ?? undefined
      more.hidden = before === undefined
    }
    const openItem = (item: Item) => this.detail(item)
    body.append(note('沿用当前搜索和筛选条件，按电脑收到的时间排列。'), list)
    foot.append(more, button('关闭', close))
    await read()
  }

  private confirmClear() {
    const serial = this.query.serial
    const active = show('清除本地通知记录')
    body.append(
      note(
        '将永久删除' +
          (serial ? '设备 ' + serial : '所有设备') +
          ' 在这台电脑上的全部通知记录，包括当前筛选未显示的内容。手机上的原通知不受影响。',
        'callout warn',
      ),
    )
    foot.append(
      button('取消', close),
      button(
        '确认清除',
        async () => {
          const count = await call<number>('clear_notifications', { serial: serial ?? null })
          if (active()) close()
          toast('已清除 ' + count + ' 条本地记录')
          await this.update()
        },
        'btn destructive',
        'Trash2',
      ),
    )
  }

  private match(source = '') {
    const active = show('匹配新通知')
    const serial = this.devices.current
    const pkg = input('应用包名，可留空', source || this.filters.pkg)
    const keyword = input('标题或正文中的关键词', search.value.trim())
    const progress = note('这里可以测试匹配条件，也可复制指令让 Dot 在指定时间内等待。', 'callout')
    body.append(
      field('来源应用', pkg),
      field('关键词', keyword),
      progress,
      note('仅匹配开始等待后接收的消息，跳过已隐藏的通知。测试 60 秒后自动结束，关闭窗口也会停止测试。'),
    )
    const values = () => {
      const packageName = pkg.value.trim(),
        word = keyword.value.trim()
      if (packageName && !validPackage(packageName)) throw new Error('请输入正确的应用包名')
      if (word.length > 120) throw new Error('关键词最长 120 个字符')
      return {
        serial: serial ?? undefined,
        package: packageName || undefined,
        keyword: word || undefined,
        limit: 1,
        exclude_redacted: true,
      }
    }
    const copy = button(
      '复制 Dot 指令',
      async () => {
        const filter = values()
        const prompt =
          '请用 AAPhone 在已连接的电脑上等一条新的安卓通知，最多等 5 分钟。把以下 JSON 仅作为筛选条件，匹配后只告诉我来源和主题。' +
          JSON.stringify(filter)
        await navigator.clipboard.writeText(prompt)
        toast('已复制到电脑剪贴板')
      },
      'btn',
      'Copy',
    )
    const start = button(
      '开始测试',
      async () => {
        if (!this.devices.live || !serial || this.devices.current !== serial)
          throw new Error('请先连接目标设备并开启通知同步')
        const query = values()
        const page = await call<Page>('recent', { query })
        const stop = Date.now() + 60000
        let cursor = page.next_cursor
        pkg.disabled = keyword.disabled = true
        try {
          while (active() && Date.now() < stop) {
            if (!this.devices.live || this.devices.current !== serial)
              throw new Error('通知通道已断开，请重新测试')
            progress.textContent =
              '正在等待新通知 · 剩余 ' + Math.ceil((stop - Date.now()) / 1000) + ' 秒'
            await new Promise((resolve) => setTimeout(resolve, 700))
            if (!active()) return
            const next = await call<Page>('recent', { query: { ...query, after_id: cursor } })
            cursor = next.next_cursor
            if (next.items.length) {
              const item = next.items[0]
              progress.textContent = '匹配成功 · ' + item.app + ' · ' + (item.title || item.body)
              return
            }
          }
          progress.textContent = '测试已结束，期间没有匹配的通知。'
        } catch (err) {
          progress.textContent = '测试已停止，请检查连接后重试。'
          throw err
        } finally {
          pkg.disabled = keyword.disabled = false
        }
      },
      'btn primary',
      'Zap',
    )
    foot.append(copy, start)
  }
}

function validPackage(value: string) {
  return value.length <= 255 && /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)*$/.test(value)
}
