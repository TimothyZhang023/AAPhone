import { call, desktop } from './api'
import type { Devices } from './device'
import { settings } from './settings'
import {
  $,
  bind,
  body,
  button,
  close,
  copyButton,
  el,
  field,
  foot,
  input,
  line,
  note,
  show,
  toast,
} from './ui'

type LanInfo = {
  running: boolean
  enabled: boolean
  networks: { ip: string; prefix: number }[]
  url: string | null
  qr: boolean[] | null
  fingerprint: string
  model: string
  generated: boolean
  sessions: number
  problem: string | null
}

function mark(info: LanInfo) {
  const lamp = $('lan-live')
  lamp.hidden = !info.running
  lamp.textContent = info.sessions ? String(info.sessions) : ''
  $('lan').title = info.running
    ? '正在分享 ' + info.model + ' · 已登录 ' + info.sessions + ' 个浏览器'
    : '局域网访问'
}
function qr(pixels: boolean[]) {
  const side = Math.sqrt(pixels.length)
  const canvas = el('canvas', 'lan-qr')
  canvas.setAttribute('aria-label', '浏览器网址二维码，不含密码')
  canvas.width = canvas.height = (side + 8) * 5
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.fillStyle = '#0c2424'
  pixels.forEach((p, i) => {
    if (p) ctx.fillRect(((i % side) + 4) * 5, (Math.floor(i / side) + 4) * 5, 5, 5)
  })
  return canvas
}

export function initLan(devices: Devices) {
  if (!desktop) {
    $('lan').hidden = true
    return
  }
  async function current(summary = false) {
    const data = await call<LanInfo>('lan_status', { summary })
    mark(data)
    return data
  }
  void current(true).catch(() => {})
  const refresh = window.setInterval(() => {
    if (!document.hidden) void current(true).catch(() => {})
  }, 6000)
  window.addEventListener('pagehide', () => window.clearInterval(refresh))
  const render = async () => {
    const active = show('局域网访问', true)
    const info = await current()
    if (!active()) return
    const update = async (cmd: string, args?: Record<string, unknown>) => {
      const next = await call<LanInfo>(cmd, args)
      mark(next)
      if (active()) await render()
    }
    foot.append(button('端口设置', () => settings(devices, 'network'), 'btn flat', 'Settings2'))
    if (info.problem) body.append(note(info.problem, 'callout warn'))
    if (!info.running) {
      const serial = devices.current
      body.append(
        note('使用同一局域网的 iPhone、iPad 或 Mac 控制当前手机。首次开启时自动生成访问密码。'),
      )
      if (!serial) body.append(note('请先连接并选择要分享的手机。', 'callout'))
      const select = el('select', 'field')
      for (const n of info.networks) {
        const o = el('option', '', n.ip + ' / ' + n.prefix)
        o.value = n.ip
        select.append(o)
      }
      body.append(
        field('允许访问的局域网', select),
        note(
          '仅接受所选网段和本机的 HTTPS 连接。开启后桌面程序下次启动时会恢复分享，切换手机不会转移访问权。',
          'callout',
        ),
      )
      if (!info.networks.length) body.append(note('未发现可用的局域网 IPv4 地址。'))
      if (info.enabled) foot.append(button('关闭分享', () => update('lan_disable')))
      const enable = button(
        '开启局域网访问',
        () => update('lan_enable', { ip: select.value, serial }),
        'btn primary',
        'Wifi',
      )
      enable.disabled = !serial || !info.networks.length
      foot.append(enable)
      return
    }
    const url = info.url!
    const share = el('div', 'lan-share')
    if (info.qr) share.append(qr(info.qr))
    const address = el('div')
    address.append(
      el('strong', 'lan-url', url),
      note('同一局域网下扫码或在浏览器打开，二维码只包含网址。'),
      copyButton(url, '复制网址'),
    )
    share.append(address)
    const count = line('已登录的浏览器', String(info.sessions))
    body.append(share, line('分享的手机', info.model), count)
    const timer = window.setInterval(async () => {
      if (!active()) {
        clearInterval(timer)
        return
      }
      const live = await current(true).catch(() => null)
      if (live && active()) count.querySelector('strong')!.textContent = String(live.sessions)
    }, 3000)

    const password = el('div', 'lan-access')
    if (info.generated) {
      const value = el('code', 'lan-secret', '•••• •••• •••• ••••')
      let visible = false
      function hide() {
        visible = false
        value.textContent = '•••• •••• •••• ••••'
        reveal.textContent = '查看密码'
      }
      const reveal = button('查看密码', async () => {
        if (visible) {
          hide()
          return
        }
        const password = await call<string>('lan_password')
        if (!active()) return
        value.textContent = password
        visible = true
        reveal.textContent = '隐藏密码'
        window.setTimeout(hide, 30000)
      })
      const copy = button('复制密码', async () => {
        const secret = await call<string>('lan_password')
        if (!active()) return
        await navigator.clipboard.writeText(secret)
        toast('密码已复制')
      })
      $('dialog').addEventListener('close', hide, { once: true })
      password.append(value, reveal, copy)
    } else password.append(note('正在使用自定义密码。如有遗忘，可在下方重新设置。'))
    body.append(password)
    const manage = el('details', 'lan-edit')
    manage.append(el('summary', '', '更改访问密码'))
    const text = input('至少 12 个字符', '', 'password')
    text.autocomplete = 'new-password'
    const repeat = input('再次输入新密码', '', 'password')
    repeat.autocomplete = 'new-password'
    $('dialog').addEventListener(
      'close',
      () => {
        text.value = ''
        repeat.value = ''
      },
      { once: true },
    )
    const ops = el('div', 'lan-buttons')
    const change = async (password: string | null) => {
      await update('lan_change_password', { password })
      toast('密码已更改，已有浏览器已退出')
    }
    ops.append(
      button('生成新密码', () => change(null)),
      button(
        '保存新密码',
        () => {
          if (!text.value || text.value !== repeat.value) throw new Error('请重复输入同一新密码')
          return change(text.value)
        },
        'btn primary',
      ),
    )
    manage.append(note('更改密码会断开所有浏览器。自定义密码保存后无法查看。'), text, repeat, ops)
    body.append(manage)
    const cert = el('details', 'lan-cert')
    cert.append(
      el('summary', '', '首次连接与证书指纹'),
      note(
        '本机使用自签名证书。首次访问时请对照下面的 SHA-256 指纹，确认是这台电脑后再继续。无需安装根证书。',
      ),
      el('code', '', info.fingerprint),
    )
    body.append(
      cert,
      note(
        '浏览器可选择保持登录 30 天。关闭分享、更改密码或断开所有浏览器会取消记忆。请保管好密码，不要将端口转发到公网。',
      ),
    )
    foot.append(
      button('关闭分享', () => update('lan_disable'), 'btn danger'),
      button('断开所有浏览器', async () => {
        await update('lan_revoke')
        toast('已断开所有浏览器')
      }),
      button('完成', close, 'btn primary'),
    )
  }
  bind('lan', render)
}
