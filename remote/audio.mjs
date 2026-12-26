import { onLanguageChange, t } from './i18n.mjs'
// Device output only. The transport stays up across quality/codec changes.
// Keep the browser's audio clock running continuously across incoming packets.
const names = { opus: 'Opus', aac: 'AAC', raw: 'PCM' }
const formats = {
  opus: { codec: 'opus', sampleRate: 48000, numberOfChannels: 2 },
  aac: { codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2 },
}

export async function audioCodecs(Decoder) {
  const supported = []
  for (const [name, config] of Object.entries(formats)) {
    try {
      if (Decoder && (await Decoder.isConfigSupported(config)).supported) supported.push(name)
    } catch {
      // Safari versions without a compatible AudioDecoder can play PCM directly.
    }
  }
  return [...supported, 'raw']
}

export function pcmBuffer(context, bytes) {
  if (!bytes.byteLength || bytes.byteLength % 4) throw Error(t('Invalid stereo data'))
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const buffer = context.createBuffer(2, bytes.byteLength / 4, 48000)
  for (let ch = 0; ch < 2; ch++) {
    const plane = buffer.getChannelData(ch)
    for (let i = 0; i < plane.length; i++) plane[i] = view.getInt16(i * 4 + ch * 2, true) / 32768
  }
  return buffer
}

export function audioQueue(context) {
  let end = 0,
    videoAt = -Infinity,
    videoPts = 0,
    lateSince
  const pending = new Set()
  function clear() {
    for (const s of pending) {
      s.onended = null
      s.stop()
      s.disconnect()
    }
    pending.clear()
    end = 0
    lateSince = undefined
  }
  return {
    clear,
    video(pts) {
      videoPts = pts
      videoAt = context.currentTime
    },
    play(buffer, pts) {
      const now = context.currentTime
      // Both scrcpy timestamps are microseconds. Only trust a recent
      // WebCodecs presentation with a comparable clock. Static screens
      // and MSE use the short independent jitter buffer.
      const age = now - videoAt
      const lead = (pts - videoPts) / 1e6 - age
      const aligned = age < 0.12 && Math.abs(lead) < 0.36
      // Skip a burst of old audio. If the two clocks stay offset,
      // keep playing with the short audio buffer instead of going mute.
      if (aligned && lead < -0.15) {
        lateSince ??= now
        if (now - lateSince < 0.12) return false
      } else lateSince = undefined
      if (end - now > 0.18 || pending.size >= 48) clear()
      if (end < now + 0.002) end = now + (aligned ? Math.max(0.032, Math.min(0.14, lead)) : 0.046)
      const source = context.createBufferSource()
      source.buffer = buffer
      source.connect(context.destination)
      source.onended = () => {
        pending.delete(source)
        source.disconnect()
      }
      source.start(end)
      pending.add(source)
      end += buffer.duration
      return true
    },
  }
}

function openDecoder(context, codec, play, error) {
  let decoder
  if (codec !== 'raw') {
    decoder = new AudioDecoder({
      output(frame) {
        try {
          const buffer = context.createBuffer(
            frame.numberOfChannels,
            frame.numberOfFrames,
            frame.sampleRate,
          )
          for (let i = 0; i < frame.numberOfChannels; i++)
            frame.copyTo(buffer.getChannelData(i), { planeIndex: i, format: 'f32-planar' })
          play(buffer, frame.timestamp)
        } catch {
          error()
        } finally {
          frame.close()
        }
      },
      error,
    })
  }
  return {
    close() {
      if (decoder && decoder.state !== 'closed') decoder.close()
    },
    packet(data) {
      if (!(data instanceof ArrayBuffer) || data.byteLength <= 12) throw Error(t('Invalid audio data'))
      const header = new DataView(data)
      if (header.getUint32(8) !== data.byteLength - 12) throw Error(t('Unexpected audio packet length'))
      const bytes = new Uint8Array(data, 12)
      if (header.getUint8(0) & 0x40) {
        // Opus is raw packets, not an Ogg container. AAC requires its ASC.
        if (codec === 'aac') decoder.configure({ ...formats.aac, description: bytes })
        return
      }
      const timestamp = Number(header.getBigUint64(0) & ((1n << 61n) - 1n))
      if (codec === 'raw') return play(pcmBuffer(context, bytes), timestamp)
      if (codec === 'opus' && decoder.state === 'unconfigured') decoder.configure(formats.opus)
      if (decoder.decodeQueueSize >= 8) return
      decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp, data: bytes, transfer: [data] }))
    },
  }
}

function browserOutput(codec, receive, disconnected) {
  const socket = new WebSocket('wss://' + location.host + '/api/audio?codec=' + codec)
  socket.binaryType = 'arraybuffer'
  socket.onmessage = ({ data }) => receive(data)
  socket.onclose = disconnected
  return {
    played() {
      if (socket.readyState === WebSocket.OPEN) socket.send('playing')
    },
    close() {
      socket.onmessage = socket.onclose = null
      socket.close()
    },
  }
}

export function bindSound({
  select,
  info,
  retry,
  shortcut,
  toast,
  renderIcon,
  openOutput = browserOutput,
  preference = 'aaphone.audioOutput',
}) {
  try {
    if (preference && localStorage.getItem(preference) === 'phone') select.value = 'phone'
  } catch {
    /* Private browsing may restrict storage. */
  }
  let context, queue, output, decoder, fallback, timeout, pause, previousType
  let ready = false,
    opening = false,
    failed = false,
    generation = 0
  const wanted = () => select.value === 'remote'
  const supported = globalThis.AudioContext || globalThis.webkitAudioContext
  let describe
  onLanguageChange(() => {
    if (describe) status(info.dataset.mode, describe)
  })
  function status(mode, label) {
    describe = label
    const text = label()
    info.textContent = text
    info.dataset.mode = shortcut.dataset.mode = mode
    retry.hidden = mode !== 'error' && mode !== 'blocked'
    retry.textContent = mode === 'blocked' ? t('Enable audio') : t('Retry audio')
    const action = !supported
      ? t('Why audio is unavailable')
      : mode === 'playing' || mode === 'loading'
        ? t('Play on phone')
        : t('Play here')
    shortcut.title = supported ? text + ' · ' + action : text
    shortcut.setAttribute('aria-label', action)
    if (renderIcon) renderIcon(mode === 'playing')
    else
      shortcut.querySelector('use').setAttribute('href', mode === 'playing' ? '#i-speaker' : '#i-quiet')
  }
  function idle() {
    if (!supported) {
      select.value = 'phone'
      select.disabled = true
      status('unsupported', () => t('Audio playback is unavailable here. Sound stays on your phone.'))
    } else if (!wanted()) status('phone', () => t('Audio plays on your Android phone'))
    else
      status('waiting', () => t('Audio will play here instead of on your phone when streaming starts.'))
  }
  function closeStream() {
    generation++
    clearTimeout(timeout)
    clearTimeout(fallback)
    opening = false
    output?.close()
    output = undefined
    decoder?.close()
    decoder = undefined
    queue?.clear()
  }
  function release() {
    closeStream()
    if (context) {
      context.onstatechange = null
      void context.close().catch(() => {})
      context = queue = undefined
    }
    if (previousType !== undefined) {
      try {
        navigator.audioSession.type = previousType
      } catch {
        /* Optional on iOS. */
      }
      previousType = undefined
    }
  }
  function error(message) {
    release()
    failed = true
    status('error', message)
    toast(message())
  }
  function connect(codecs, retryConnection = true) {
    if (!ready || !wanted() || document.hidden || context?.state !== 'running') return
    const codec = codecs[0]
    if (!codec) return error(() => t("Can't forward audio. Video is still available."))
    if (previousType === undefined && navigator.audioSession) {
      try {
        previousType = navigator.audioSession.type
        navigator.audioSession.type = 'playback'
      } catch {
        /* Web Audio still works without the audio session API. */
      }
    }
    status('loading', () => t('Connecting audio…'))
    const id = ++generation
    const next = () => {
      if (generation !== id) return
      closeStream()
      opening = true
      fallback = setTimeout(() => {
        opening = false
        connect(codecs.slice(1), retryConnection)
      }, 350)
    }
    try {
      let acknowledged = -Infinity
      let playing = false
      decoder = openDecoder(
        context,
        codec,
        (buffer, pts) => {
          if (id !== generation || context.state !== 'running') return
          if (!queue.play(buffer, pts)) return
          if (!playing) {
            clearTimeout(timeout)
            playing = true
            status(
              'playing',
              () =>
                t('Playing here · ') +
                names[codec] +
                (codec === 'raw' ? t(' · about 1.54 Mbps') : ' · 96 kbps'),
            )
          }
          const now = context.currentTime
          if (now - acknowledged >= 0.08) {
            output?.played?.()
            acknowledged = now
          }
        },
        next,
      )
      const receive = (data) => {
        if (generation !== id) return
        if (data === 'busy') return error(() => t('Another window is playing audio from this phone'))
        if (data === 'unavailable') return next()
        try {
          decoder.packet(data)
        } catch {
          next()
        }
      }
      const disconnected = () => {
        if (id !== generation) return
        if (!playing || !retryConnection) return error(() => t('Audio disconnected. Retry in settings.'))
        closeStream()
        status('loading', () => t('Reconnecting audio…'))
        opening = true
        fallback = setTimeout(() => {
          opening = false
          connect(codecs, false)
        }, 650)
      }
      output = openOutput(codec, receive, disconnected)
      timeout = setTimeout(next, 8000)
    } catch {
      next()
    }
  }
  function update() {
    if (!ready || !context || !wanted() || document.hidden || failed) return
    if (context.state !== 'running') {
      closeStream()
      status('blocked', () => t('Tap to enable remote audio'))
      return
    }
    if (output || opening) return
    opening = true
    const id = generation
    void audioCodecs(globalThis.AudioDecoder).then((codecs) => {
      if (id !== generation) return
      opening = false
      connect(codecs)
    })
  }
  // This must run synchronously in the sign-in or first interaction,
  // before an await loses iOS's transient user activation.
  function unlock(gesture = true) {
    if (!supported || !wanted() || document.hidden || failed) return
    try {
      if (!context) {
        context = new supported({ latencyHint: 'interactive' })
        queue = audioQueue(context)
        context.onstatechange = update
      }
      if (gesture && context.state !== 'running') void context.resume().catch(() => {})
      update()
    } catch {
      error(() => t("Your browser couldn't start audio. Try again."))
    }
  }
  function choose(choice) {
    if (!supported) return toast(info.textContent)
    select.value = choice
    try {
      if (preference) localStorage.setItem(preference, choice)
    } catch {
      /* In-memory choice still applies. */
    }
    release()
    failed = false
    idle()
    if (wanted()) unlock()
  }
  select.onchange = () => choose(select.value)
  retry.onclick = () => choose('remote')
  shortcut.onclick = () =>
    choose(['playing', 'loading'].includes(shortcut.dataset.mode) ? 'phone' : 'remote')
  const activate = (e) => {
    if (
      e.isTrusted &&
      ready &&
      !shortcut.contains(e.target) &&
      e.target !== select &&
      e.target !== retry &&
      context?.state !== 'running'
    )
      unlock()
  }
  for (const event of ['pointerup', 'touchend', 'keydown', 'click'])
    document.addEventListener(event, activate, { passive: true, capture: true })
  idle()
  return {
    unlock,
    present() {
      clearTimeout(pause)
      ready = true
      unlock(false)
    },
    video(timestamp) {
      queue?.video(timestamp)
    },
    switching() {
      if (!ready) return
      clearTimeout(pause)
      pause = setTimeout(() => this.stop(), 8000)
    },
    stop(resetOutput = false) {
      if (resetOutput) select.value = 'phone'
      clearTimeout(pause)
      ready = false
      failed = false
      release()
      idle()
    },
  }
}
