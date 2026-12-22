import { Channel } from '@tauri-apps/api/core'
import { ScrcpyVideoCodecId } from '@yume-chan/scrcpy'
import { WebCodecsVideoDecoder } from '@yume-chan/scrcpy-decoder-webcodecs'
import { call, action, type Info } from './api'
import { $, bind, el, icon, setIcon, toast } from './ui'

type Point = { x: number; y: number }
type Contact = 'down' | 'move' | 'up' | 'cancel'
type Mode = 'offline' | 'starting' | 'paused' | 'live' | 'compat'
type Gesture = Point & {
  pointer: number
  start: number
  width: number
  height: number
  serial: string
  id: number
}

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
  private gesture?: Gesture
  private touches = Promise.resolve()
  private lastSize = [9, 20]
  private wheelAt = 0
  private lastMove = 0

  constructor() {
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
    canvas.addEventListener('pointerdown', this.down)
    canvas.addEventListener('pointermove', this.move)
    canvas.addEventListener('pointerup', (event) => this.end(event, 'up'))
    canvas.addEventListener('pointercancel', (event) => this.end(event, 'cancel'))
    canvas.addEventListener('lostpointercapture', (event) => this.end(event, 'cancel'))
    canvas.addEventListener('wheel', this.wheel, { passive: false })
    canvas.addEventListener('contextmenu', (event) => {
      event.preventDefault()
      if (this.serial && this.ready)
        void action(this.serial, { op: 'key', key: 'back' }).catch(this.warn)
    })
    canvas.addEventListener('keydown', (event) => {
      const map: Record<string, string> = {
        Backspace: 'delete',
        Enter: 'enter',
        Home: 'home',
        ArrowDown: 'down',
        ArrowUp: 'up',
        ArrowLeft: 'left',
        ArrowRight: 'right',
        Escape: 'back',
      }
      if (
        !this.serial ||
        !this.ready ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        !map[event.key]
      )
        return
      if (event.key === 'Escape' && document.body.classList.contains('focus')) return
      event.preventDefault()
      void action(this.serial, { op: 'key', key: map[event.key] }).catch(this.warn)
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
    const id = this.id++
    this.gesture = undefined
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
    if (this.gesture && this.mode === 'live') this.send(this.gesture, this.gesture, 'cancel')
    this.gesture = undefined
    this.lastSize = [width, height]
    canvas.width = width
    canvas.height = height
    this.fit()
  }

  private fit() {
    const [width, height] = this.lastSize
    const scale = Math.max(
      0,
      Math.min((viewport.clientWidth - 54) / width, (viewport.clientHeight - 22) / height),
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
          if (this.gesture) this.reconnectTimer = window.setTimeout(reconnect, 500)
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
              streamLabel.title = 'scrcpy · H.264'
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

  private position(event: PointerEvent): Point {
    const rect = canvas.getBoundingClientRect()
    const clamp = (value: number, max: number) => Math.max(0, Math.min(max - 1, Math.floor(value)))
    return {
      x: clamp(((event.clientX - rect.left) / rect.width) * canvas.width, canvas.width),
      y: clamp(((event.clientY - rect.top) / rect.height) * canvas.height, canvas.height),
    }
  }

  private send(g: Gesture, at: Point, action: Contact) {
    this.touches = this.touches
      .then(async () => {
        if (this.id !== g.id) return
        await call('touch', {
          serial: g.serial,
          id: g.id,
          event: { action, x: at.x, y: at.y, width: g.width, height: g.height },
        })
      })
      .catch((err) => {
        if (this.id === g.id) {
          this.gesture = undefined
          this.warn(err)
        }
      })
  }

  private down = (event: PointerEvent) => {
    if (!this.serial || event.button !== 0 || this.gesture || !this.ready) return
    canvas.focus({ preventScroll: true })
    canvas.setPointerCapture(event.pointerId)
    const start = this.position(event)
    this.gesture = {
      ...start,
      serial: this.serial,
      id: this.id,
      pointer: event.pointerId,
      start: performance.now(),
      width: canvas.width,
      height: canvas.height,
    }
    if (this.mode === 'live') this.send(this.gesture, start, 'down')
  }
  private move = (event: PointerEvent) => {
    const g = this.gesture
    if (
      !g ||
      this.mode !== 'live' ||
      event.pointerId !== g.pointer ||
      performance.now() - this.lastMove < 14
    )
      return
    this.lastMove = performance.now()
    this.send(g, this.position(event), 'move')
  }
  private end(event: PointerEvent, actionName: Contact) {
    const g = this.gesture
    if (!g || event.pointerId !== g.pointer) return
    this.gesture = undefined
    const at = this.position(event)
    if (this.mode === 'live') this.send(g, at, actionName)
    else if (actionName === 'up' && this.mode === 'compat') {
      const duration = Math.max(60, Math.min(5000, Math.round(performance.now() - g.start)))
      const tap = Math.hypot(g.x - at.x, g.y - at.y) < 10 && duration < 450
      void action(
        g.serial,
        tap
          ? { op: 'tap', x: g.x, y: g.y }
          : { op: 'swipe', x1: g.x, y1: g.y, x2: at.x, y2: at.y, duration_ms: duration },
      ).catch(this.warn)
    }
  }

  private wheel = (event: WheelEvent) => {
    event.preventDefault()
    if (!this.serial || performance.now() - this.wheelAt < 280 || this.gesture || !this.ready) return
    this.wheelAt = performance.now()
    const serial = this.serial
    const id = this.id
    const down = event.deltaY > 0
    void call<Info>('device_info', { serial })
      .then((info) => {
        if (this.serial !== serial || id !== this.id || !this.ready) return
        const x = Math.floor(info.width * 0.5)
        return action(serial, {
          op: 'swipe',
          x1: x,
          x2: x,
          y1: Math.floor(info.height * (down ? 0.68 : 0.32)),
          y2: Math.floor(info.height * (down ? 0.32 : 0.68)),
          duration_ms: 185,
        })
      })
      .catch(this.warn)
  }
}
