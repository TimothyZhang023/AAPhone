import { Channel } from '@tauri-apps/api/core'
import { DesktopDecoder } from './decoder'
import { mediaSource } from '../remote/mse.mjs'
import {
  bitrateMenu,
  minAutoMbps,
  frameRate,
  rotationPanel,
  streamSummary,
  type Rotation,
} from '../remote/display.mjs'
import { bindPhoneInput } from '../remote/input.mjs'
import { call, action, type Device } from './api'
import { screenFields } from './screen'
import {
  $,
  bind,
  body,
  button,
  check,
  close,
  el,
  field,
  foot,
  icon,
  note,
  setIcon,
  show,
  toast,
} from './ui'

type Mode = 'hidden' | 'offline' | 'starting' | 'paused' | 'live' | 'still' | 'error'

const viewport = $('viewport')
const frame = $('phone')
const canvas = $<HTMLCanvasElement>('display')
const media = $<HTMLVideoElement>('media-display')
const context = canvas.getContext('2d', { alpha: false })!
const quality = $<HTMLSelectElement>('quality')
const pauseButton = $('pause')
const streamLabel = $('stream-label')
const veil = $('veil')
const reconnectDelays = [3000, 10000, 30000]

export class Preview {
  private serial: string | null = null
  private route = 'ADB'
  private id = 0
  private mode: Mode = 'offline'
  private rate = frameRate($('fps'), $('bandwidth'), (now) => {
    this.decoder?.report(now)
    if (body.querySelector('#stream-details')) this.updateDetails()
  })
  private resolutions = new Map<string, string>()
  private maxFps = 60
  private minimized = false
  private codec: 'h264' | 'h265' = 'h264'
  private mbps = 0
  private effective?: { bitrate: number; fps: number }
  private still = false
  private decoder?: DesktopDecoder
  private timer?: number
  private reconnectTimer?: number
  private input: ReturnType<typeof bindPhoneInput>
  private touches = Promise.resolve()
  private lastSize = [9, 20]

  constructor(compose: (text: string) => void) {
    new ResizeObserver(() => this.fit()).observe(viewport)
    // A minimized desktop must not keep a second full-size encoder busy
    // while the user is controlling the phone from a browser.
    let suspend: number | undefined
    document.addEventListener('visibilitychange', () => {
      clearTimeout(suspend)
      if (document.hidden) {
        suspend = window.setTimeout(() => {
          if (document.hidden && (this.ready || this.mode === 'starting')) {
            this.stop()
            this.indicate('hidden', '桌面预览已隐藏')
          }
        }, 1500)
      } else if (!this.minimized && this.mode === 'hidden') void this.start()
    })
    bind('pause', () => (this.mode === 'paused' ? this.start() : this.pause()))
    bind('retry-stream', () => this.start())
    quality.onchange = () => {
      this.resolutions.set(this.route, quality.value)
      if (this.serial && this.mode !== 'paused') void this.start()
    }
    bind('display-settings', () => this.settings())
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

  private settings() {
    const serial = this.serial
    if (!serial) return
    const active = show('投屏与方向设置')
    const mode = el('select', 'field')
    mode.id = 'stream-mode'
    mode.append(
      new Option('H.264 直传', 'direct'),
      new Option('H.265 直传', 'h265'),
      new Option('截图模式', 'still'),
    )
    mode.value = this.still ? 'still' : this.codec === 'h265' ? 'h265' : 'direct'
    const bitrate = el('select', 'field')
    bitrate.id = 'bitrate'
    bitrateMenu(bitrate, Number(quality.value), this.maxFps, this.mbps)
    bitrate.disabled = this.still
    const fps = el('select', 'field')
    fps.id = 'fps-limit'
    for (const n of [60, 30, 15]) fps.append(new Option(n + ' FPS', String(n)))
    fps.value = String(this.maxFps)
    fps.disabled = this.still
    mode.onchange =
      bitrate.onchange =
      fps.onchange =
        () => {
          close()
          if (this.serial !== serial) return
          this.still = mode.value === 'still'
          this.codec = mode.value === 'h265' ? 'h265' : 'h264'
          this.mbps = Number(bitrate.value)
          quality.disabled = this.still
          this.maxFps = Number(fps.value)
          if (this.mode !== 'paused') void this.start()
        }
    const select = el('select', 'field')
    select.id = 'rotation'
    const { control: force, holder } = check('覆盖应用指定的方向')
    force.id = 'force-rotation'
    const apply = el('button', 'btn primary', '应用')
    apply.id = 'apply-rotation'
    const status = note('正在读取手机方向…')
    status.id = 'rotation-status'
    status.setAttribute('role', 'status')
    const details = note('')
    details.id = 'stream-details'
    body.append(
      field('传输模式', mode),
      field('目标码率', bitrate),
      field('帧率上限', fps),
      ...(this.route === 'USB' && !this.still
        ? [note('USB 默认优先帧率，最长边 1600 px、上限 60 FPS。可在主窗口选择原画。')]
        : []),
      details,
      note(
        this.still
          ? '截图模式每秒更新约一次，仅本次开启。'
          : this.codec === 'h265'
            ? '手机硬件可能对齐画面尺寸。自动码率最低 ' + minAutoMbps + ' Mbps。手动码率保持固定。'
            : '自动码率随分辨率和帧率调整，最低 ' + minAutoMbps + ' Mbps。手动码率保持固定。',
      ),
      ...screenFields(),
      field('手机方向', select),
      holder,
      status,
    )
    this.updateDetails()
    foot.append(button('关闭', close), apply)
    const refresh = rotationPanel({ select, force, apply, status }, (change) => {
      if (!active() || this.serial !== serial) throw new Error('手机已切换')
      return call<Rotation>('phone_rotation', { serial, change })
    })
    void refresh()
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
    return this.mode === 'live' || this.mode === 'still'
  }

  private warn = (e: unknown) => toast(String(e), true)

  private focus() {
    const on = document.body.classList.toggle('focus')
    setIcon($('focus'), on ? 'Minimize' : 'Maximize', on ? '退出专注模式' : '专注模式')
  }

  setDevice(serial: string | null, minimized: boolean, transport?: Device['transport']) {
    this.route = transport === 'usb' ? 'USB' : transport === 'wireless' ? '无线 ADB' : 'ADB'
    this.minimized = minimized
    // Restore only the selected device, even when the user switched
    // devices while this window was minimized.
    if (this.serial === serial) {
      if (minimized && (this.ready || this.mode === 'starting')) {
        this.stop()
        this.indicate('hidden', '桌面预览已隐藏')
      } else if (!minimized && !document.hidden && this.mode === 'hidden') void this.start()
      return
    }
    this.stop()
    this.serial = serial
    this.still = false
    this.codec = 'h264'
    quality.disabled = false
    frame.hidden = !serial
    $('offline').hidden = !!serial
    if (!serial) {
      this.indicate('offline', '等待连接')
      return
    }
    quality.value = this.resolutions.get(this.route) ?? (this.route === 'USB' ? '1600' : '0')
    this.size(9, 20)
    void this.start()
  }

  // Wait for both the browser gesture and the last queued Up to finish.
  // Ignore stale status replies if this preview was paused or replaced.
  followRemote(id: number) {
    const idle = () =>
      this.id === id &&
      (this.mode === 'live' || this.mode === 'starting') &&
      !this.input.active &&
      !document.hidden &&
      !this.minimized
    if (!idle()) return
    const pending = this.touches
    void pending.then(() => {
      if (idle() && this.touches === pending) void this.start()
    })
  }

  private stop() {
    this.effective = undefined
    this.rate.reset()
    this.input.reset()
    const id = this.id++
    if (this.timer) window.clearTimeout(this.timer)
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer)
    this.decoder?.reset()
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
    this.updateDetails()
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
        mode === 'paused'
          ? icon('Pause')
          : mode === 'error'
            ? icon('CircleAlert')
            : icon('LoaderCircle', 'spin'),
        el('span', '', message),
      )
      if (mode === 'error')
        veil.append(
          el(
            'span',
            'stream-help',
            this.codec === 'h265'
              ? '请检查手机和电脑是否支持 H.265，或在投屏设置中切回 H.264。'
              : '请重试，或在投屏设置中手动选择截图模式。',
          ),
        )
    }
  }

  private updateDetails() {
    const details = body.querySelector<HTMLElement>('#stream-details')
    const summary =
      this.mode === 'live'
        ? streamSummary(
            this.codec,
            canvas.width,
            canvas.height,
            Number(quality.value),
            this.maxFps,
            this.effective ? this.effective.bitrate / 1_000_000 : this.mbps,
          ) +
          (this.effective && this.effective.fps < this.maxFps
            ? ' · 远程优先，本机上限 ' + this.effective.fps + ' FPS'
            : '')
        : ''
    const policy = this.decoder?.media
      ? '系统播放器 · MSE'
      : this.decoder?.acceleration === 'prefer-hardware'
        ? '优先硬解'
        : '系统自动选择解码器'
    if (summary) streamLabel.title = 'scrcpy · ' + summary + ' · ' + policy
    if (details) {
      details.hidden = !summary
      details.textContent = summary
        ? [summary, policy, this.decoder?.stats].filter(Boolean).join(' · ')
        : ''
    }
  }

  private size(width: number, height: number) {
    if (width === canvas.width && height === canvas.height) return
    // Never replay an old pointer position onto a rotated or resized display.
    this.input.cancel()
    this.lastSize = [width, height]
    canvas.width = width
    canvas.height = height
    this.updateDetails()
    this.fit()
  }

  private fit() {
    const [width, height] = this.lastSize
    const scale = Math.max(
      0,
      Math.min((viewport.clientWidth - 26) / width, (viewport.clientHeight - 54) / height),
    )
    frame.style.width = Math.floor(width * scale) + 'px'
    frame.style.height = Math.floor(height * scale) + 'px'
    frame.style.setProperty(
      '--corner',
      Math.max(12, Math.min(30, Math.min(width, height) * scale * 0.072)) + 'px',
    )
  }

  private async start(
    attempt = 0,
    acceleration: HardwareAcceleration = 'prefer-hardware',
    player = typeof VideoDecoder !== 'function',
  ) {
    if (!this.serial) return
    this.stop()
    const serial = this.serial,
      id = this.id
    if (document.hidden || this.minimized) {
      this.indicate('hidden', '桌面预览已隐藏')
      return
    }
    this.indicate('starting', '启动投屏中')
    streamLabel.title = ''
    if (this.still) return this.snapshot(serial, id)
    let liveSince = 0
    const failed = (e: unknown, disconnected = false) => {
      if (this.id !== id || this.mode === 'still') return
      const retry = disconnected || this.mode === 'live' || attempt > 0
      this.stop()
      const reason = e instanceof Error ? e.message : String(e)
      streamLabel.title = reason
      // Reconnect using the chosen codec only. Screenshots always
      // require an explicit choice in display settings.
      const index = liveSince && performance.now() - liveSince > 30000 ? 0 : attempt
      if (retry && index < reconnectDelays.length) {
        this.indicate('starting', '正在重新连接')
        const retryId = this.id
        this.reconnectTimer = window.setTimeout(() => {
          if (retryId === this.id && this.serial === serial)
            void this.start(index + 1, acceleration, player)
        }, reconnectDelays[index])
      } else {
        this.indicate('error', '直传失败')
      }
    }
    try {
      if (player && !mediaSource()) throw new Error('当前 WebView 不支持 WebCodecs 或 MSE')
      const options = {
        codec: this.codec,
        mbps: this.mbps,
        size: Number(quality.value),
        fps: this.maxFps,
      }
      const decoderError = (reason: unknown) => {
        if (this.id !== id) return
        if (!player && acceleration === 'prefer-hardware') void this.start(attempt, 'no-preference')
        else if (!player && mediaSource()) void this.start(attempt, 'no-preference', true)
        else failed(reason)
      }
      const expectFrame = () => {
        window.clearTimeout(this.timer)
        this.timer = window.setTimeout(() => decoderError(new Error('未收到解码画面')), 6000)
      }
      const decoder = new DesktopDecoder(
        this.codec,
        this.maxFps,
        acceleration,
        {
          error: decoderError,
          resync: () => {
            expectFrame()
            void call('mirror_resync', { serial, id }).catch(failed)
          },
          draw: (video, count) => {
            if (this.id !== id) return
            if (this.timer !== undefined) {
              window.clearTimeout(this.timer)
              this.timer = undefined
            }
            if (video instanceof HTMLVideoElement) {
              this.size(video.videoWidth, video.videoHeight)
            } else {
              this.size(video.displayWidth, video.displayHeight)
              context.drawImage(video, 0, 0)
            }
            this.rate.tick(count)
            if (this.mode !== 'live') {
              liveSince = performance.now()
              this.indicate('live', this.route + ' 直传')
            }
          },
        },
        player ? media : undefined,
      )
      this.decoder = decoder
      const frames = new Channel<ArrayBuffer>((raw) => {
        if (id !== this.id) return
        if (raw.byteLength < 12) {
          failed(new Error('投屏连接中断'), true)
          return
        }
        const header = new DataView(raw)
        const flags = header.getUint8(0)
        if (flags & 0x80) {
          decoder.reset()
          expectFrame()
          this.size(header.getUint32(4), header.getUint32(8))
          return
        }
        const data = new Uint8Array(raw, 12)
        this.rate.received(data.byteLength)
        try {
          decoder.push(header, data, canvas.width, canvas.height)
        } catch (error) {
          decoderError(error)
        }
      })
      const effective = await call<{ bitrate: number; fps: number }>('mirror_start', {
        serial,
        id,
        options,
        frames,
      })
      if (this.id !== id) {
        await call('mirror_stop', { id })
      } else {
        this.effective = effective
        this.updateDetails()
        if (this.mode === 'starting') expectFrame()
      }
    } catch (e) {
      failed(e)
    }
  }

  private async snapshot(serial: string, id: number) {
    if (this.id !== id) return
    try {
      const png = await call<ArrayBuffer>('screen', { serial })
      const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }))
      try {
        if (this.id !== id) return
        this.rate.received(png.byteLength)
        this.size(bitmap.width, bitmap.height)
        context.drawImage(bitmap, 0, 0)
        this.rate.tick()
        if (this.mode !== 'still') this.indicate('still', '截图模式')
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
