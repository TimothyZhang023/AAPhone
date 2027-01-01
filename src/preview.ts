import { onLanguageChange, t } from '../remote/i18n.mjs'
import { DesktopDecoder } from './decoder'
import { desktopSound } from './sound'
import { mediaSource } from '../remote/mse.mjs'
import {
  bindWorkspace,
  bitrateMenu,
  fitPhoneFrame,
  resolutionMenu,
  windowPreset,
  minAutoMbps,
  frameRate,
  rotationPanel,
  streamSummary,
  type Rotation,
} from '../remote/display.mjs'
import { bindPhoneInput, PendingText, textCommands, type StreamEvent } from '../remote/input.mjs'
import { bindTimedTap } from '../remote/timed-tap.mjs'
import { call, action, type Action, type Device } from './api'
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
  private sound = desktopSound(() => this.serial)
  private panels = bindWorkspace(document.body)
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
  private effective?: { bitrate: number; fps: number; sharedSize?: boolean }
  private still = false
  private decoder?: DesktopDecoder
  private timer?: number
  private reconnectTimer?: number
  private input: ReturnType<typeof bindPhoneInput>
  private timedTap: ReturnType<typeof bindTimedTap>
  private touches = Promise.resolve()
  private queuedText = new PendingText()
  private videoSize = { width: 9, height: 20 }
  private visibleEdge = 0
  private windowLimit?: number
  private resizeTimer?: number

  private readonly readVideoSize = () => this.videoSize

  private get sizeLimit() {
    return quality.value === 'window' ? (this.windowLimit ?? 1600) : Number(quality.value)
  }

  constructor(
    compose: (text: string) => void,
    private readonly screenFields: () => HTMLElement[],
  ) {
    resolutionMenu(quality)
    onLanguageChange(() => {
      resolutionMenu(quality)
      const focused = document.body.classList.contains('focus')
      setIcon(
        $('focus'),
        focused ? 'Minimize' : 'Maximize',
        focused ? t('Exit focus mode') : t('Focus mode'),
      )
      this.paintStatus()
    })
    this.panels(0)
    window.addEventListener('resize', () =>
      this.panels(this.serial ? this.videoSize.width / this.videoSize.height : 0),
    )
    new ResizeObserver(() => this.fit()).observe(viewport)
    // A minimized desktop must not keep a second full-size encoder busy
    // while the user is controlling the phone from a browser.
    let suspend: number | undefined
    document.addEventListener('visibilitychange', () => {
      clearTimeout(suspend)
      if (document.hidden) {
        this.sound.stop()
        suspend = window.setTimeout(() => {
          if (document.hidden && (this.ready || this.mode === 'starting')) {
            this.stop()
            this.indicate('hidden', 'Preview hidden')
          }
        }, 1500)
      } else if (!this.minimized && this.mode === 'hidden') void this.start()
      else if (!this.minimized && this.ready) this.sound.present()
    })
    bind('pause', () => (this.mode === 'paused' ? this.start() : this.pause()))
    bind('retry-stream', () => this.start())
    quality.onchange = () => {
      this.resolutions.set(this.route, quality.value)
      this.windowLimit = undefined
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
      extent: this.readVideoSize,
      send: (event) => this.enqueue(event, (serial, id) => call('touch', { serial, id, event })),
      fallback: (data) => this.enqueue(data, (serial) => action(serial, data)),
      compose,
    })
    this.timedTap = bindTimedTap(canvas, $('timed-tap'), {
      ready: () =>
        this.ready && !!this.serial && !this.minimized && !$<HTMLDialogElement>('dialog').open,
      revision: () => this.id,
      inputActive: () => this.input.active,
      extent: this.readVideoSize,
      notify: toast,
      live: () => this.mode === 'live',
      sendTap: (event, current) => {
        const serial = this.serial,
          id = this.id
        this.queuedText.clear()
        const write = this.touches.then(async () => {
          if (!serial || serial !== this.serial || id !== this.id || !current()) return false
          if (event.op === 'frame_tap' && this.mode === 'still') await action(serial, event)
          else if (event.op === 'tap' && this.mode === 'live') await call('touch', { serial, id, event })
          else return false
          return true
        })
        this.touches = write.then(
          () => {},
          () => {},
        )
        return write
      },
    })
  }

  private settings() {
    const serial = this.serial
    if (!serial) return
    const active = show(t('Display and rotation'))
    const mode = el('select', 'field')
    mode.id = 'stream-mode'
    mode.append(
      new Option(t('H.264 direct'), 'direct'),
      new Option(t('H.265 direct'), 'h265'),
      new Option(t('Snapshots'), 'still'),
    )
    mode.value = this.still ? 'still' : this.codec === 'h265' ? 'h265' : 'direct'
    const resolution = el('select', 'field')
    resolution.id = 'stream-resolution'
    resolutionMenu(resolution, 'detail')
    resolution.value = quality.value
    resolution.disabled = this.still
    resolution.onchange = () => {
      close()
      if (this.serial !== serial) return
      quality.value = resolution.value
      quality.dispatchEvent(new Event('change'))
    }
    const bitrate = el('select', 'field')
    bitrate.id = 'bitrate'
    bitrateMenu(bitrate, this.sizeLimit, this.maxFps, this.mbps)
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
    const { control: force, holder } = check(t("Override the app's preferred orientation"))
    force.id = 'force-rotation'
    const apply = el('button', 'btn primary', t('Apply'))
    apply.id = 'apply-rotation'
    const status = note(t('Reading phone rotation…'))
    status.id = 'rotation-status'
    status.setAttribute('role', 'status')
    const details = note('')
    details.id = 'stream-details'
    body.append(
      field(t('Video mode'), mode),
      field(t('Resolution'), resolution),
      field(t('Target bitrate'), bitrate),
      field(t('Max frame rate'), fps),
      ...(!this.still && quality.value === 'window'
        ? [
            note(
              t(
                'Fit uses the displayed pixel size. A smaller window reduces work on your phone at the same frame rate.',
              ),
            ),
          ]
        : this.route === 'USB' && !this.still
          ? [
              note(
                t(
                  'USB defaults to 1600 px at 60 FPS. Choose Fit for a smaller window or Native for full resolution.',
                ),
              ),
            ]
          : []),
      details,
      note(
        this.still
          ? t('Snapshots refresh about once per second for this session.')
          : this.codec === 'h265'
            ? t(
                'The actual resolution may vary slightly by phone. Automatic bitrate targets at least {0} Mbps. Manual bitrate stays fixed.',
                minAutoMbps,
              )
            : t(
                'Automatic bitrate follows resolution and frame rate, with a minimum of {0} Mbps. Manual bitrate stays fixed.',
                minAutoMbps,
              ),
      ),
      ...this.sound.fields(),
      ...this.screenFields(),
      field(t('Phone rotation'), select),
      holder,
      status,
    )
    this.updateDetails()
    foot.append(button(t('Close'), close), apply)
    const refresh = rotationPanel({ select, force, apply, status }, (change) => {
      if (!active() || this.serial !== serial) throw new Error(t('Phone changed'))
      return call<Rotation>('phone_rotation', { serial, change })
    })
    void refresh()
  }

  // A confirmed draft must follow earlier keystrokes. Keep its dialog open
  // on error and never replay any part on a replacement preview.
  writeText(serial: string, text: string, paste: boolean) {
    const id = this.id
    const direct = !paste && this.mode === 'live'
    this.queuedText.clear()
    const write = this.touches.then(async () => {
      const check = () => {
        if (this.serial !== serial || this.id !== id)
          throw new Error(t('The selected phone changed. Reopen this dialog.'))
      }
      check()
      if (!direct) return action(serial, { op: 'text', text, paste })
      for (const event of textCommands(text)) {
        check()
        await call('touch', { serial, id, event })
      }
    })
    this.touches = write.catch(() => {})
    return write
  }

  private enqueue(event: StreamEvent | Action, task: (serial: string, id: number) => Promise<void>) {
    const serial = this.serial,
      id = this.id
    if (!serial) return
    if (this.queuedText.append(event, id)) return this.touches
    this.touches = this.touches
      .then(async () => {
        this.queuedText.clear(event)
        if (id === this.id && serial === this.serial) await task(serial, id)
      })
      .catch((err) => {
        if (id === this.id) {
          this.input.cancel()
          this.warn(err)
        }
      })
    return this.touches
  }

  private get ready() {
    return this.mode === 'live' || this.mode === 'still'
  }

  private warn = (e: unknown) => toast(String(e), true)

  private focus() {
    this.input.cancel()
    const on = document.body.classList.toggle('focus')
    setIcon($('focus'), on ? 'Minimize' : 'Maximize', on ? t('Exit focus mode') : t('Focus mode'))
  }

  setDevice(serial: string | null, minimized: boolean, transport?: Device['transport']) {
    this.route = transport === 'usb' ? 'USB' : transport === 'wireless' ? 'Wireless ADB' : 'ADB'
    this.minimized = minimized
    // Restore only the selected device, even when the user switched
    // devices while this window was minimized.
    if (this.serial === serial) {
      if (minimized && (this.ready || this.mode === 'starting')) {
        this.stop()
        this.indicate('hidden', 'Preview hidden')
      } else if (!minimized && !document.hidden && this.mode === 'hidden') void this.start()
      return
    }
    if (body.querySelector('#stream-mode')) close()
    this.sound.stop(true)
    this.stop()
    this.serial = serial
    this.still = false
    this.codec = 'h264'
    quality.disabled = false
    frame.hidden = !serial
    $('offline').hidden = !!serial
    if (!serial) {
      this.panels(0)
      this.indicate('offline', 'Waiting')
      return
    }
    quality.value = this.resolutions.get(this.route) ?? (this.route === 'USB' ? '1600' : '0')
    this.windowLimit = undefined
    this.size(9, 20)
    void this.start()
  }

  // Wait for both the browser gesture and the last queued Up to finish.
  // Ignore stale status and resize events after pause or replacement.
  restartWhenIdle(id: number) {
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
    this.timedTap.reset()
    this.effective = undefined
    window.clearTimeout(this.resizeTimer)
    this.rate.reset()
    this.input.reset()
    this.queuedText.clear()
    const id = this.id++
    if (this.timer) window.clearTimeout(this.timer)
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer)
    this.decoder?.reset()
    this.decoder = undefined
    media.hidden = true
    media.srcObject = null
    context.clearRect(0, 0, canvas.width, canvas.height)
    if (this.serial) void call('mirror_stop', { id }).catch(() => {})
  }

  private pause() {
    this.stop()
    this.indicate('paused', 'Paused')
  }

  private statusKey = 'Waiting'

  private indicate(mode: Mode, key: string) {
    this.mode = mode
    this.statusKey = key
    this.paintStatus()
    const live = this.ready
    if (live) this.sound.present()
    else if (mode === 'starting') this.sound.switching()
    else this.sound.stop()
    viewport.classList.toggle('ready', live)
    $('stream-state').classList.toggle('online', live)
  }

  private paintStatus() {
    const mode = this.mode
    const message = t(this.statusKey, t(this.route))
    this.updateDetails()
    streamLabel.textContent = message
    setIcon(
      pauseButton,
      mode === 'paused' ? 'Play' : 'Pause',
      mode === 'paused' ? t('Resume stream') : t('Pause stream'),
    )
    veil.hidden = this.ready || mode === 'offline'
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
              ? t('Check that both devices support H.265 or switch to H.264 in display settings.')
              : t('Retry or switch to Snapshots in display settings.'),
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
            this.videoSize.width,
            this.videoSize.height,
            this.sizeLimit,
            this.maxFps,
            this.effective ? this.effective.bitrate / 1_000_000 : this.mbps,
          ) +
          (quality.value === 'window' ? t(' · Fit') : '') +
          (this.effective?.sharedSize ? t(' · Shared with web') : '') +
          (this.effective && this.effective.fps < this.maxFps
            ? t(' · Web priority, local limit {0} FPS', this.effective.fps)
            : '')
        : ''
    const policy = this.decoder?.policyLabel() ?? t('System-selected decoder')
    if (summary) streamLabel.title = 'scrcpy · ' + summary + ' · ' + policy
    if (details) {
      details.hidden = !summary
      details.textContent = summary
        ? [summary, policy, this.decoder?.stats].filter(Boolean).join(' · ')
        : ''
    }
  }

  private size(width: number, height: number, externalSurface = false) {
    const targetW = externalSurface ? 1 : width
    const targetH = externalSurface ? 1 : height
    const logicalChanged = width !== this.videoSize.width || height !== this.videoSize.height
    if (!logicalChanged && canvas.width === targetW && canvas.height === targetH) return
    if (logicalChanged) {
      this.panels(width / height)
      // Never replay an old pointer position onto a rotated or resized display.
      this.timedTap.reset()
      this.input.cancel()
      this.videoSize.width = width
      this.videoSize.height = height
    }
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW
      canvas.height = targetH
    }
    if (logicalChanged) {
      this.updateDetails()
      this.fit()
    }
  }

  private fit() {
    const { width, height } = this.videoSize
    this.visibleEdge = fitPhoneFrame(frame, viewport, width, height)
    this.decoder?.setViewport(this.visibleEdge)
    this.followWindow()
  }

  private followWindow() {
    window.clearTimeout(this.resizeTimer)
    if (
      !this.visibleEdge ||
      quality.value !== 'window' ||
      this.still ||
      this.windowLimit == null ||
      windowPreset(this.visibleEdge, this.windowLimit) === this.windowLimit
    )
      return
    // Do not restart the encoder during a resize drag or a phone gesture.
    const id = this.id
    this.resizeTimer = window.setTimeout(() => {
      if (id !== this.id || (this.mode !== 'live' && this.mode !== 'starting')) return
      if (this.input.active) return this.followWindow()
      this.restartWhenIdle(id)
    }, 850)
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
      this.indicate('hidden', 'Preview hidden')
      return
    }
    this.indicate('starting', 'Starting stream')
    if (quality.value === 'window') {
      this.fit()
      window.clearTimeout(this.resizeTimer)
      if (this.visibleEdge) this.windowLimit = windowPreset(this.visibleEdge, this.windowLimit)
    }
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
        this.sound.stop()
        this.indicate('starting', 'Trying to reconnect')
        const retryId = this.id
        this.reconnectTimer = window.setTimeout(() => {
          if (retryId === this.id && this.serial === serial)
            void this.start(index + 1, acceleration, player)
        }, reconnectDelays[index])
      } else {
        this.indicate('error', 'Direct stream failed')
      }
    }
    try {
      if (player && !mediaSource())
        throw new Error(t("This computer can't play live video. Choose Snapshots in display settings."))
      const options = {
        codec: this.codec,
        mbps: this.mbps,
        size: this.sizeLimit,
        fps: this.maxFps,
      }
      const decoderError = (reason: unknown) => {
        if (this.id !== id) return
        // Retry the decoder without tearing down the Android encoder,
        // ADB tunnel, display lease or active touch controller.
        if (player || !this.decoder) return failed(reason)
        if (acceleration === 'prefer-hardware') acceleration = 'no-preference'
        else if (mediaSource()) player = true
        else return failed(reason)
        this.decoder.switchBackend(acceleration, player ? media : undefined)
        this.updateDetails()
      }
      const expectFrame = () => {
        window.clearTimeout(this.timer)
        this.timer = window.setTimeout(
          () => decoderError(new Error(t('No decoded frames received'))),
          6000,
        )
      }
      const decoder = new DesktopDecoder(
        this.codec,
        this.maxFps,
        acceleration,
        {
          error: decoderError,
          policyChanged: () => {
            if (this.id === id) this.updateDetails()
          },
          resync: () => {
            expectFrame()
            void call('mirror_resync', { serial, id }).catch(failed)
          },
          present: (w, h, count, timestamp, surface) => {
            if (this.id !== id) return
            if (this.timer !== undefined) {
              window.clearTimeout(this.timer)
              this.timer = undefined
            }
            this.size(w, h, Boolean(surface.video || surface.offscreen))
            if (Number.isFinite(timestamp)) this.sound.video(timestamp)
            this.rate.tick(count, surface.video)
            if (this.mode !== 'live') {
              liveSince = performance.now()
              this.indicate('live', '{0} direct')
            }
          },
          draw: (video, count) => {
            if (this.id !== id) return
            if (this.timer !== undefined) {
              window.clearTimeout(this.timer)
              this.timer = undefined
            }
            if (video instanceof HTMLVideoElement) {
              this.size(video.videoWidth, video.videoHeight, true)
              this.rate.tick(count, video)
            } else {
              this.size(video.displayWidth, video.displayHeight, false)
              context.drawImage(video, 0, 0)
              this.sound.video(video.timestamp)
              this.rate.tick(count)
            }
            if (this.mode !== 'live') {
              liveSince = performance.now()
              this.indicate('live', '{0} direct')
            }
          },
        },
        player ? media : undefined,
        {
          surfaceHost: frame,
          surfaceBefore: media,
          maxEdge: this.visibleEdge,
        },
      )
      this.decoder = decoder
      const effective = await call<{ bitrate: number; fps: number; sharedSize?: boolean }>(
        'mirror_start',
        {
          serial,
          id,
          options,
          flexible: !this.resolutions.has(this.route) || quality.value === 'window',
        },
      )
      if (this.id !== id) {
        await call('mirror_stop', { id })
        return
      }
      this.effective = effective
      this.updateDetails()
      expectFrame()
      const resize = (width: number, height: number) => {
        expectFrame()
        this.size(width, height, decoder.externalSurface)
      }
      // Pull the next frame as soon as decode has been queued, independently
      // of the display refresh. A frozen WebView cannot build a second queue.
      const request = { serial, id }
      while (this.id === id) {
        let raw: ArrayBuffer
        try {
          raw = await call<ArrayBuffer>('mirror_frame', request)
        } catch (err) {
          failed(err, true)
          return
        }
        if (this.id !== id) return
        try {
          this.rate.received(decoder.accept(raw, this.videoSize.width, this.videoSize.height, resize))
        } catch (error) {
          decoderError(error)
        }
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
        if (this.mode !== 'still') this.indicate('still', 'Snapshots')
      } finally {
        bitmap.close()
      }
    } catch (e) {
      if (id !== this.id) return
      this.sound.stop()
      this.indicate('starting', 'Trying to reconnect')
      streamLabel.title = String(e)
    }
    if (this.id === id) this.timer = window.setTimeout(() => void this.snapshot(serial, id), 1000)
  }
}
