import { t } from '../remote/i18n.mjs'
import { diagnostic } from './diagnostics'
import { call, desktop } from './api'
import type { Devices } from './device'
import { settings } from './settings'
import {
  $,
  bind,
  body,
  button,
  check,
  close,
  copyButton,
  el,
  error,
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
  public_udp: boolean
  enabled: boolean
  all_interfaces: boolean
  networks: { ip: string; prefix: number }[]
  url: string | null
  urls: string[]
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
    ? t('Sharing {0} · Signed-in browsers · {1}', info.model, info.sessions)
    : t('LAN access')
}
function qr(pixels: boolean[]) {
  const side = Math.sqrt(pixels.length)
  const canvas = el('canvas', 'lan-qr')
  canvas.setAttribute('aria-label', t('QR code for the web address. Does not include the password.'))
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
    const active = show(t('LAN access'), true)
    const info = await current()
    if (!active()) return
    const update = async (cmd: string, args?: Record<string, unknown>) => {
      const next = await call<LanInfo>(cmd, args)
      mark(next)
      if (active()) await render()
    }
    const stunToggle = () => {
      const box = el('div', 'lan-option')
      const { holder, control } = check(t('Public UDP (STUN)'), info.public_udp)
      control.id = 'lan-public-udp'
      control.onchange = async () => {
        const enabled = control.checked
        control.disabled = true
        $('dialog-error').hidden = true
        try {
          const next = await call<LanInfo>('lan_public_udp', { enabled })
          if (!active()) return
          mark(next)
          control.checked = next.public_udp
        } catch (err) {
          if (!active()) return
          control.checked = !enabled
          error(err)
        } finally {
          control.disabled = false
        }
      }
      box.append(
        holder,
        note(
          t(
            'Allow browsers to use STUN for direct public UDP WebRTC until turned off. External STUN servers see both public IP addresses and ports.',
          ),
        ),
      )
      return box
    }
    foot.append(button(t('Port settings'), () => settings(devices, 'network'), 'btn flat', 'Settings2'))
    if (info.problem) body.append(note(diagnostic(info.problem), 'callout warn'))
    if (!info.running) {
      const serial = devices.current
      body.append(
        note(
          t(
            'Control this phone from another device on the same network. AAPhone creates a password the first time you share.',
          ),
        ),
      )
      if (!serial) body.append(note(t('Select a connected phone to share first.'), 'callout'))
      const select = el('select', 'field')
      select.id = 'lan-network'
      const all = el('option', '', t('All IP addresses (0.0.0.0)'))
      all.value = ''
      select.append(all)
      for (const n of info.networks) {
        const o = el('option', '', n.ip + ' / ' + n.prefix)
        o.value = n.ip
        select.append(o)
      }
      select.value = ''
      body.append(
        field(t('Listening address'), select),
        note(
          t(
            'Listens on all IPv4 addresses by default, or pick one subnet to restrict access. Sharing resumes when AAPhone starts and stays tied to the original phone.',
          ),
          'callout',
        ),
        stunToggle(),
      )
      if (!info.networks.length) body.append(note(t('No local IPv4 address available.')))
      if (info.enabled) foot.append(button(t('Stop sharing'), () => update('lan_disable')))
      const enable = button(
        t('Enable LAN access'),
        () => update('lan_enable', { ip: select.value || null, serial }),
        'btn primary',
        'Wifi',
      )
      enable.disabled = !serial
      foot.append(enable)
      return
    }
    const url = info.url ?? info.urls[0]!
    const share = el('div', 'lan-share')
    if (info.qr) share.append(qr(info.qr))
    const address = el('div')
    address.append(
      el('strong', 'lan-url', url),
      note(t('Scan or open the address on your local network. The QR code contains only the URL.')),
      copyButton(url, t('Copy URL')),
    )
    share.append(address)
    const count = line(t('Signed-in browsers'), String(info.sessions))
    const listening = info.all_interfaces ? t('All IP addresses (0.0.0.0)') : new URL(url).hostname
    body.append(share, line(t('Listening on'), listening))
    const extras = (info.urls ?? []).filter((u) => u !== url)
    if (extras.length) {
      const extraRow = el('div', 'lan-extra-urls')
      extraRow.append(el('span', '', t('Other addresses')))
      const list = el('div', 'candidates')
      for (const other of extras) {
        list.append(
          button(
            other,
            async () => {
              await navigator.clipboard.writeText(other)
              toast(t('Copied to clipboard'))
            },
            'btn tag',
            'Copy',
          ),
        )
      }
      extraRow.append(list)
      body.append(extraRow)
    }
    body.append(line(t('Shared phone'), info.model), count)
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
        reveal.textContent = t('View password')
      }
      const reveal = button(t('View password'), async () => {
        if (visible) {
          hide()
          return
        }
        const password = await call<string>('lan_password')
        if (!active()) return
        value.textContent = password
        visible = true
        reveal.textContent = t('Hide password')
        window.setTimeout(hide, 30000)
      })
      const copy = button(t('Copy password'), async () => {
        const secret = await call<string>('lan_password')
        if (!active()) return
        await navigator.clipboard.writeText(secret)
        toast(t('Password copied'))
      })
      $('dialog').addEventListener('close', hide, { once: true })
      password.append(value, reveal, copy)
    } else password.append(note(t('You use a custom password. Reset it below if you forgot it.')))
    body.append(password)
    const manage = el('details', 'lan-edit')
    manage.append(el('summary', '', t('Change access password')))
    const text = input(t('At least 12 characters'), '', 'password')
    text.autocomplete = 'new-password'
    const repeat = input(t('Repeat the new password'), '', 'password')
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
      toast(t('Password changed. All browsers signed out.'))
    }
    ops.append(
      button(t('Generate password'), () => change(null)),
      button(
        t('Save password'),
        () => {
          if (!text.value || text.value !== repeat.value)
            throw new Error(t('Enter the same password twice'))
          return change(text.value)
        },
        'btn primary',
      ),
    )
    manage.append(
      note(
        t(
          "Changing the password signs out every browser. You can't view a custom password after saving it.",
        ),
      ),
      text,
      repeat,
      ops,
    )
    body.append(manage)
    body.append(stunToggle())
    const cert = el('details', 'lan-cert')
    cert.append(
      el('summary', '', t('First connection and certificate fingerprint')),
      note(
        t(
          'This computer uses a self-signed certificate. Compare the SHA-256 fingerprint below with your browser before continuing. No root certificate is required.',
        ),
      ),
      el('code', '', info.fingerprint),
    )
    body.append(
      cert,
      note(
        t(
          'Browsers can stay signed in for 30 days. Stopping sharing, changing the password or signing out all browsers revokes access. Keep your password private and avoid public port forwarding.',
        ),
      ),
    )
    foot.append(
      button(t('Stop sharing'), () => update('lan_disable'), 'btn danger'),
      button(t('Sign out all browsers'), async () => {
        await update('lan_revoke')
        toast(t('All browsers signed out'))
      }),
      button(t('Done'), close, 'btn primary'),
    )
  }
  bind('lan', render)
}
