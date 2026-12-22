import { Channel } from '@tauri-apps/api/core'
import { ScrcpyVideoCodecId } from '@yume-chan/scrcpy'
import { WebCodecsVideoDecoder } from '@yume-chan/scrcpy-decoder-webcodecs'
import { bindPhoneInput } from '../remote/input.mjs'
import { call, action } from './api'
import { $, bind, el, icon, setIcon, toast } from './ui'

type Mode = 'offline' | 'starting' | 'paused' | 'live' | 'compat'

const viewport = $('viewport')
const frame = $('phone')
const canvas = $<HTMLCanvasElement>('display')
const context = canvas.getContext('2d', { alpha: false })!
const quality = $<HTMLSelectElement>('quality')
const pauseButton = $('pause')
const streamLabel = $('stream-label')
const veil = $('veil')
const reconnectDelays = [3000, 10000, 30000]

export class Preview {
  private serial: string | null = null
  private id = 0
  private mode: Mode = 'offline'
  private decoder?: WebCodecsVideoDecoder
  private timer?: number
  private reconnectTimer?: number
  private input: ReturnType<typeof bindPhoneInput>
  private touches = Promise.resolve()
  private lastSize = [9, 20]

  constructor(compose: (text: string) => void) {
    new ResizeObserver(() => this.fit()).observe(viewport)
    bind('pause', () => (this.mode === 'paused' ? this.start() : this.pause()))
    bind('retry-stream', () => this.start())
    quality.onchange = () => {
      if (this.serial && this.mode !== 'paused') void this.start()
    }
    bind('focus', () => this.focus())
    window.addEventListener('keydown', (event) => {
      if ($<HTMLDialogElement>('dialog').open) return
      if (event.key === 'Escape' && document.body.classList.contains('focus')) this.focus()
    })
    this.input = bindPhoneInput(canvas, {
      ready: () => this.ready && !!this.serial && !$<HTMLDialogElement>('dialog').open,
      live: () => this.mode === 'live',
      send: (event) => this.enqueue((serial, id) => call('touch', { serial, id, event })),
      fallback: (data) => this.enqueue((serial) => action(serial, data)),
      compose,
    })
  }

  private enqueue(task: (serial: string, id: number) => Promise<void>) {
    const serial = this.serial,
      id = this.id
    if (!serial) return
    this.touches = this.touches
      .then(async () => {
        if (id === this.id && serial === this.serial) await task(serial, id)
      })
      .catch((err) => {
        if (id === this.id) {
          this.input.cancel()
          this.warn(err)
        }
      })
  }

  private get ready() {
    return this.mode === 'live' || this.mode === 'compat'
  }

  private warn = (e: unknown) => toast(String(e), true)

  private focus() {
    const on = document.body.classList.toggle('focus')
    setIcon($('focus'), on ? 'Minimize' : 'Maximize', on ? '退出专注模式' : '专注模式')
  }

  setDevice(serial: string | null) {
    if (this.serial === serial) return
    this.stop()
    this.serial = serial
    frame.hidden = !serial
    $('offline').hidden = !!serial
    if (!serial) {
      this.indicate('offline', '等待连接')
      return
    }
    this.size(9, 20)
    void this.start()
  }

  private stop() {
    this.input.reset()
    const id = this.id++
    if (this.timer) window.clearTimeout(this.timer)
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer)
    this.decoder?.dispose()
    this.decoder = undefined
    context.clearRect(0, 0, canvas.width, canvas.height)
    if (this.serial) void call('mirror_stop', { id }).catch(() => {})
  }

  private pause() {
    this.stop()
    this.indicate('paused', '已暂停')
  }

  private indicate(mode: Mode, message: string) {
    this.mode = mode
    const live = this.ready
    viewport.classList.toggle('ready', live)
    $('stream-state').classList.toggle('online', live)
    streamLabel.textContent = message
    setIcon(
      pauseButton,
      mode === 'paused' ? 'Play' : 'Pause',
      mode === 'paused' ? '恢复投屏' : '暂停投屏',
    )
    veil.hidden = live || mode === 'offline'
    if (!veil.hidden) {
      veil.replaceChildren(
        mode === 'paused' ? icon('Pause') : icon('LoaderCircle', 'spin'),
        el('span', '', message),
      )
    }
  }

  private size(width: number, height: number) {
    if (width === canvas.width && height === canvas.height) return
    // Never replay an old pointer position onto a rotated or resized display.
    this.input.cancel()
    this.lastSize = [width, height]
    canvas.width = width
    canvas.height = height
    this.fit()
  }

  private fit() {
    const [width, height] = this.lastSize
    const scale = Math.max(
      0,
      Math.min((viewport.clientWidth - 54) / width, (viewport.clientHeight - 62) / height),
    )
    frame.style.width = Math.floor(width * scale) + 'px'
    frame.style.height = Math.floor(height * scale) + 'px'
    frame.style.setProperty(
      '--corner',
      Math.max(12, Math.min(30, Math.min(width, height) * scale * 0.072)) + 'px',
    )
  }

  private async start(attempt = 0) {
    if (!this.serial) return
    this.stop()
    const serial = this.serial,
      id = this.id
    this.indicate('starting', '启动投屏中')
    let liveSince = 0
    const fallback = (e: unknown, disconnected = false) => {
      if (this.id !== id || this.mode === 'compat') return
      const retry = disconnected || this.mode === 'live' || attempt > 0
      this.stop()
      const reason = e instanceof Error ? e.message : String(e)
      streamLabel.title = reason
      this.indicate('starting', '切换到兼容模式')
      void this.snapshot(serial, this.id)
      // A short ADB outage may fall between device polls. Retry the stream after
      // EOF, but leave permanently unsupported decoders in screenshot mode.
      const index = liveSince && performance.now() - liveSince > 30000 ? 0 : attempt
      if (retry && index < reconnectDelays.length) {
        const fallbackId = this.id
        const reconnect = () => {
          if (fallbackId !== this.id || this.serial !== serial) return
          if (this.input.active) this.reconnectTimer = window.setTimeout(reconnect, 500)
          else void this.start(index + 1)
        }
        this.reconnectTimer = window.setTimeout(reconnect, reconnectDelays[index])
      }
    }
    try {
      if (!WebCodecsVideoDecoder.isSupported) throw new Error('当前 WebView 不支持 WebCodecs')
      const decoder = new WebCodecsVideoDecoder({
        codec: ScrcpyVideoCodecId.H264,
        renderer: {
          setSize: (w, h) => {
            if (this.id === id) this.size(w, h)
          },
          draw: (video) => {
            if (this.id !== id) return
            context.drawImage(video, 0, 0, canvas.width, canvas.height)
            if (this.mode !== 'live') {
              liveSince = performance.now()
              this.indicate('live', '实时投屏')
              streamLabel.title = 'scrcpy · H.264 · ' + canvas.width + ' × ' + canvas.height
            }
          },
        },
      })
      this.decoder = decoder
      const writer = decoder.writable.getWriter()
      void writer.closed.catch(fallback)
      const frames = new Channel<ArrayBuffer>((raw) => {
        if (id !== this.id) return
        if (raw.byteLength < 12) {
          fallback(new Error('投屏连接中断'), true)
          return
        }
        const header = new DataView(raw)
        const flags = header.getUint8(0)
        if (flags & 0x80) {
          this.size(header.getUint32(4), header.getUint32(8))
          return
        }
        const data = new Uint8Array(raw, 12)
        if (flags & 0x40) void writer.write({ type: 'configuration', data }).catch(fallback)
        else
          void writer
            .write({
              type: 'data',
              keyframe: !!(flags & 0x20),
              data,
              pts: header.getBigUint64(0) & ((1n << 61n) - 1n),
            })
            .catch(fallback)
      })
      await call('mirror_start', { serial, id, maxSize: Number(quality.value), frames })
      if (this.id !== id) {
        await call('mirror_stop', { id })
      } else {
        this.timer = window.setTimeout(() => {
          if (id === this.id && this.mode === 'starting') fallback(new Error('未收到解码画面'))
        }, 6000)
      }
    } catch (e) {
      fallback(e)
    }
  }

  private async snapshot(serial: string, id: number) {
    if (this.id !== id) return
    try {
      const png = await call<ArrayBuffer>('screen', { serial })
      const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }))
      try {
        if (this.id !== id) return
        this.size(bitmap.width, bitmap.height)
        context.drawImage(bitmap, 0, 0)
        if (this.mode !== 'compat') this.indicate('compat', '截图模式')
      } finally {
        bitmap.close()
      }
    } catch (e) {
      if (id !== this.id) return
      this.indicate('starting', '正在重新连接')
      streamLabel.title = String(e)
    }
    if (this.id === id) this.timer = window.setTimeout(() => void this.snapshot(serial, id), 1000)
  }
}
