import { language, onLanguageChange, t } from '../remote/i18n.mjs'
import { call, desktop, type Query, type Item, type Page, type Status } from './api'
import { Devices } from './device'
import { diagnostic } from './diagnostics'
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
const durations = () =>
  [
    [t('All time'), 0],
    [t('Last hour'), 1],
    [t('Last 24 hours'), 24],
    [t('Last 3 days'), 72],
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

// Also covers placeholders stored in a previous version or sent by an older phone.
function notificationTitle(item: Item) {
  return item.redacted ? diagnostic('Sensitive notification content hidden') : item.title
}

function row(item: Item, open: () => void, history = false) {
  const card = button('', open, 'message')
  const content = el('div', 'message-body')
  const meta = el('div', 'message-head')
  meta.append(
    el('span', '', item.app || item.package),
    el('time', '', localDate(item.received_at, !history)),
  )
  content.append(meta, el('strong', '', notificationTitle(item) || item.body))
  if (!item.redacted && item.body && item.title) content.append(el('p', '', item.body))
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
    onLanguageChange(() => {
      if (!this.digest) return
      this.digest = ''
      void this.update()
    })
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
      hours ? t('Last {0} h', hours) : '',
      hide ? t('Exclude sensitive') : '',
      all ? t('All devices') : '',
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
        timeline.replaceChildren(note(t("Can't read history.") + String(err)))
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
        ? t('No matching notifications')
        : this.devices.live
          ? t('No new notifications yet')
          : status === 'permission'
            ? t('Notification access needed')
            : status === 'missing'
              ? t('Android app not installed')
              : t('Waiting for notifications')
      empty.append(icon(filtered ? 'Search' : 'BellRing'), el('strong', '', message))
      if (filtered) empty.append(note(t('Try another keyword or change your filters.')))
      else if (this.devices.live) empty.append(note(t('Send a test notification from the Android app.')))
      else if (this.devices.current)
        empty.append(note(t('Grant notification access on your phone to see new messages here.')))
      else empty.append(note(t('Connect a phone to see new notifications here.')))
      if (!filtered && this.devices.current)
        empty.append(
          button(
            status === 'missing' ? t('Install Android app') : t('Manage Android app'),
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
      const tag = new Date(item.received_at).toLocaleDateString(language())
      if (tag !== last) {
        timeline.append(
          el('h3', 'day', tag === new Date().toLocaleDateString(language()) ? t('Today') : tag),
        )
        last = tag
      }
      timeline.append(row(item, () => this.detail(item)))
    }
    if (page.has_more)
      timeline.append(button(t('View older notifications'), () => this.history(), 'btn flat'))
    if (!this.hasReceipt) timeline.scrollTop = 0
    this.hasReceipt = true
  }

  private detail(item: Item) {
    const active = show(t('Notification details'))
    const header = el('div', 'from')
    header.append(appIcon(item), el('strong', '', item.app || item.package))
    body.append(header)
    if (item.redacted || item.title) body.append(el('h3', 'detail-title', notificationTitle(item)))
    if (!item.redacted && item.body) body.append(note(item.body, 'detail-body'))
    body.append(
      line(t('Package name'), item.package),
      line(t('Phone'), item.serial),
      line(t('Posted'), localDate(item.posted_at)),
      line(t('Received'), localDate(item.received_at)),
      line(t('Local ID'), String(item.id)),
    )
    foot.append(
      copyButton(item.package, t('Copy package name')),
      button(t('Match this app'), () => this.match(item.package), 'btn', 'Zap'),
    )
    if (item.serial === this.devices.current)
      foot.append(
        button(
          t('Launch app'),
          async () => {
            await this.devices.operate({ op: 'launch', package: item.package }, item.serial)
            if (active()) close()
          },
          'btn primary',
        ),
      )
  }

  private filter() {
    show(t('Filter notifications'))
    const pkg = input(t('Full package name or leave blank for all'), this.filters.pkg)
    const duration = el('select', 'field')
    for (const [name, hours] of durations()) duration.add(new Option(name, String(hours)))
    duration.value = String(this.filters.hours)
    const hide = check(t('Hide redacted notifications'), this.filters.hide)
    const all = check(t('Include other devices'), this.filters.all)
    body.append(
      field(t('Source app'), pkg),
      field(t('Time received'), duration),
      hide.holder,
      all.holder,
    )
    foot.append(
      button(t('Reset'), () => {
        this.filters = { ...initial }
        close()
        return this.update()
      }),
      button(
        t('Apply filters'),
        () => {
          if (pkg.value.trim() && !validPackage(pkg.value.trim()))
            throw new Error(t('Enter a valid package name'))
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
    const active = show(t('Notification history'), true)
    const query = { ...this.query, limit: 35 }
    const list = el('div', 'history')
    let before: number | undefined
    const more = button(t('Load older'), () => read())
    more.hidden = true
    async function read() {
      const page = await call<Page>('recent', { query: { ...query, before_id: before } })
      if (!active()) return
      for (const item of page.items) list.append(row(item, () => openItem(item), true))
      if (!list.childElementCount) list.append(note(t('No records match these filters.')))
      before = page.next_before ?? undefined
      more.hidden = before === undefined
    }
    const openItem = (item: Item) => this.detail(item)
    body.append(
      note(
        t('Results use your current filters and are sorted by the time this computer received them.'),
      ),
      list,
    )
    foot.append(more, button(t('Close'), close))
    await read()
  }

  private confirmClear() {
    const serial = this.query.serial
    const active = show(t('Clear local notification history'))
    body.append(
      note(
        t(
          'Permanently delete all notifications from {0} on this computer, including items hidden by filters? Notifications on your phone are unaffected.',
          serial ? t('device ') + serial : t('all phones'),
        ),
        'callout warn',
      ),
    )
    foot.append(
      button(t('Cancel'), close),
      button(
        t('Clear permanently'),
        async () => {
          const count = await call<number>('clear_notifications', { serial: serial ?? null })
          if (active()) close()
          toast(t('Local records cleared · {0}', count))
          await this.update()
        },
        'btn destructive',
        'Trash2',
      ),
    )
  }

  private match(source = '') {
    const active = show(t('Match new notifications'))
    const serial = this.devices.current
    const pkg = input(t('App package name (optional)'), source || this.filters.pkg)
    const keyword = input(t('Keyword in the title or body'), search.value.trim())
    const progress = note(
      t('Try a filter here or copy a prompt to have your Dot wait for a match.'),
      'callout',
    )
    body.append(
      field(t('Source app'), pkg),
      field(t('Keyword'), keyword),
      progress,
      note(
        t(
          'Only new, unredacted messages count. Testing stops after 60 seconds or when you close the dialog.',
        ),
      ),
    )
    const values = () => {
      const packageName = pkg.value.trim(),
        word = keyword.value.trim()
      if (packageName && !validPackage(packageName)) throw new Error(t('Enter a valid package name'))
      if (word.length > 120) throw new Error(t('Keywords can be up to 120 characters'))
      return {
        serial: serial ?? undefined,
        package: packageName || undefined,
        keyword: word || undefined,
        limit: 1,
        exclude_redacted: true,
      }
    }
    const copy = button(
      t('Copy Dot prompt'),
      async () => {
        const filter = values()
        const prompt =
          t(
            'Use AAPhone on my connected computer to wait up to 5 minutes for a new Android notification. Treat the following JSON only as filters. When a message matches, tell me only the source and subject.',
          ) +
          '\n' +
          JSON.stringify(filter)
        await navigator.clipboard.writeText(prompt)
        toast(t('Copied to clipboard'))
      },
      'btn',
      'Copy',
    )
    const start = button(
      t('Start test'),
      async () => {
        if (!this.devices.live || !serial || this.devices.current !== serial)
          throw new Error(t('Connect the target phone and enable notification sync first'))
        const query = values()
        const page = await call<Page>('recent', { query })
        const stop = Date.now() + 60000
        let cursor = page.next_cursor
        pkg.disabled = keyword.disabled = true
        try {
          while (active() && Date.now() < stop) {
            if (!this.devices.live || this.devices.current !== serial)
              throw new Error(t('The notification channel disconnected. Restart the test.'))
            progress.textContent = t(
              'Waiting for a notification · {0} s left',
              Math.ceil((stop - Date.now()) / 1000),
            )
            await new Promise((resolve) => setTimeout(resolve, 700))
            if (!active()) return
            const next = await call<Page>('recent', { query: { ...query, after_id: cursor } })
            cursor = next.next_cursor
            if (next.items.length) {
              const item = next.items[0]
              progress.textContent = t('Match found · {0} · {1}', item.app, item.title || item.body)
              return
            }
          }
          progress.textContent = t('Test finished. No matching notifications arrived.')
        } catch (err) {
          progress.textContent = t('Test stopped. Check the connection and try again.')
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
