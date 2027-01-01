import { t } from './i18n.mjs'
import { presentedFrames } from './display.mjs'

export function platformProfile(nav = globalThis.navigator) {
  const ua = nav?.userAgent || ''
  const platform = nav?.platform || ''
  const touchPoints = nav?.maxTouchPoints || 0
  const appleMobile = /iPad|iPhone|iPod/.test(ua) || (platform === 'MacIntel' && touchPoints > 1)
  const webkit =
    appleMobile || (/AppleWebKit/i.test(ua) && !/Chrome|Chromium|CriOS|Edg|EdgA|OPR|Android/i.test(ua))
  const mobile = appleMobile || /Android|Mobile/i.test(ua)
  return { appleMobile, webkit, mobile }
}

export function supportsOffscreenCanvas() {
  return (
    typeof OffscreenCanvas === 'function' &&
    typeof HTMLCanvasElement === 'function' &&
    typeof HTMLCanvasElement.prototype.transferControlToOffscreen === 'function'
  )
}

const decoderSupportCache = new Map()

export function clearDecoderConfigCache() {
  decoderSupportCache.clear()
}

function decoderConfigKey(baseConfig, preferred) {
  return `${baseConfig.codec}|${baseConfig.codedWidth || 0}x${baseConfig.codedHeight || 0}|${preferred}`
}

export function cachedDecoderConfig(baseConfig, preferred = 'prefer-hardware') {
  if (typeof VideoDecoder !== 'function') return { supported: false }
  if (typeof VideoDecoder.isConfigSupported !== 'function') {
    return {
      supported: true,
      hardwareAcceleration: preferred,
      config: { ...baseConfig, hardwareAcceleration: preferred },
    }
  }
  return decoderSupportCache.get(decoderConfigKey(baseConfig, preferred))
}

export async function resolveDecoderConfig(baseConfig, preferred = 'prefer-hardware') {
  const cached = cachedDecoderConfig(baseConfig, preferred)
  if (cached) return cached
  const candidates =
    preferred === 'prefer-hardware'
      ? ['prefer-hardware', 'no-preference', 'prefer-software']
      : preferred === 'no-preference'
        ? ['no-preference', 'prefer-software']
        : [preferred]
  let resolved = { supported: false }
  for (const hardwareAcceleration of candidates) {
    const candidate = { ...baseConfig, hardwareAcceleration }
    try {
      const check = await VideoDecoder.isConfigSupported(candidate)
      if (check?.supported) {
        resolved = { supported: true, hardwareAcceleration, config: candidate }
        break
      }
    } catch {
      // Try the next acceleration tier before giving up on WebCodecs.
    }
  }
  const key = decoderConfigKey(baseConfig, preferred)
  if (decoderSupportCache.size >= 32) {
    const oldest = decoderSupportCache.keys().next().value
    if (oldest !== undefined) decoderSupportCache.delete(oldest)
  }
  decoderSupportCache.set(key, resolved)
  return resolved
}

// scrcpy stores 61 bits of microsecond time below the three packet flags.
// Read the two words directly to avoid allocating BigInts for every frame.
export function videoTimestamp(header) {
  return (header.getUint32(0) & 0x1fffffff) * 0x100000000 + header.getUint32(4)
}

// Delta frames keep their view into the received packet. Only a keyframe
// needs a new buffer to prefix the codec parameters.
export function videoChunk(config, bytes, key, timestamp) {
  const data = key ? concat(config, bytes) : bytes
  return { type: key ? 'key' : 'delta', timestamp, data, transfer: [data.buffer] }
}

// Pace decoded pictures only. Never skip an encoded dependency just because
// the network or the decoder released several frames in the same task.
// Aligns presentation to display vsync via requestAnimationFrame whenever
// available, falling back to setTimeout in headless environments.
export class FramePacer {
  constructor(draw, maxWait = 16, mergeStartup = false, fps = 60, scheduling) {
    this.draw = draw
    this.maxWait = maxWait
    this.mergeStartup = mergeStartup
    this.fps = Number.isFinite(fps) && fps > 0 ? fps : 60
    this.frameMs = 1000 / this.fps
    this.maxSpacing = Math.max(16, Math.min(70, Math.round(this.frameMs) + 2))
    this.now = scheduling?.now ?? (() => performance.now())
    if (scheduling?.request && scheduling?.cancel) {
      this.request = scheduling.request
      this.cancel = scheduling.cancel
    } else if (
      typeof requestAnimationFrame === 'function' &&
      typeof cancelAnimationFrame === 'function'
    ) {
      this.request = (cb) => requestAnimationFrame(cb)
      this.cancel = (id) => cancelAnimationFrame(id)
    }
    this.vsyncMs = 1000 / 60
    this.lastRaf = undefined
  }

  reset() {
    if (this.raf !== undefined) this.cancel?.(this.raf)
    clearTimeout(this.timer)
    this.pending?.close()
    this.pending =
      this.pendingArrival =
      this.raf =
      this.timer =
      this.lastPts =
      this.lastDraw =
      this.lastRaf =
        undefined
  }

  // True means one picture was coalesced. Replacements share the original
  // deadline so even an uninterrupted burst cannot postpone a paint.
  push(frame, newest = frame.timestamp) {
    if (newest - frame.timestamp > 100000) {
      frame.close()
      return true
    }
    if (this.pending) {
      this.pending.close()
      this.pending = frame
      return true
    }
    const now = this.now()
    const first = this.lastPts === undefined
    const interval = first ? 0 : (frame.timestamp - this.lastPts) / 1000
    const pacing = Math.min(Math.max(16, Math.floor(this.frameMs)), interval)
    const wait = first ? (this.mergeStartup ? this.maxWait : 0) : this.lastDraw + pacing - now
    if (wait > 1 || (first && this.mergeStartup)) {
      this.pending = frame
      this.pendingArrival = now
      if (this.request) {
        this.schedule()
      } else {
        this.timer = setTimeout(
          () => {
            const latest = this.pending
            this.pending = this.pendingArrival = this.timer = undefined
            this.paint(latest)
          },
          Math.min(this.maxWait, Math.max(0, wait)),
        )
      }
    } else this.paint(frame, now)
    return false
  }

  schedule() {
    if (this.raf !== undefined || !this.pending || !this.request) return
    this.raf = this.request((rafNow) => {
      this.raf = undefined
      this.tick(rafNow)
    })
  }

  tick(rafNow) {
    if (!this.pending) return
    if (this.lastRaf !== undefined && Number.isFinite(rafNow)) {
      const dt = rafNow - this.lastRaf
      if (dt >= 4 && dt <= 35) this.vsyncMs = this.vsyncMs * 0.8 + dt * 0.2
    }
    if (Number.isFinite(rafNow)) this.lastRaf = rafNow
    const wall = this.now()
    const frame = this.pending
    if (this.lastPts !== undefined && this.lastDraw !== undefined) {
      const interval = (frame.timestamp - this.lastPts) / 1000
      if (interval > 0 && interval <= 100) {
        const spacing = Math.min(this.maxSpacing, interval)
        const due = Math.min(
          this.pendingArrival + Math.max(this.maxWait, spacing),
          this.lastDraw + spacing,
        )
        const snap = Math.max(2, this.vsyncMs * 0.45)
        if (wall + snap < due && wall - this.pendingArrival < this.maxWait) {
          this.schedule()
          return
        }
      }
    }
    this.pending = this.pendingArrival = undefined
    this.lastRaf = undefined
    this.paint(frame, wall)
  }

  paint(frame, now = this.now()) {
    this.lastDraw = now
    this.lastPts = frame.timestamp
    try {
      this.draw(frame)
    } finally {
      frame.close()
    }
  }
}

// Display-synchronous, latest-frame-only presentation for mobile browsers.
// Encoded dependencies are decoded normally; only decoded pictures are coalesced.
export class AnimationFramePacer {
  constructor(
    draw,
    request = (callback) => requestAnimationFrame(callback),
    cancel = (id) => cancelAnimationFrame(id),
  ) {
    this.draw = draw
    this.request = request
    this.cancel = cancel
  }

  reset() {
    if (this.callback !== undefined) this.cancel(this.callback)
    this.pending?.close()
    this.pending = this.callback = undefined
  }

  push(frame, newest = frame.timestamp) {
    if (newest - frame.timestamp > 100000) {
      frame.close()
      return true
    }
    const replaced = !!this.pending
    this.pending?.close()
    this.pending = frame
    if (this.callback === undefined) {
      this.callback = this.request(() => {
        const latest = this.pending
        this.pending = this.callback = undefined
        if (!latest) return
        try {
          this.draw(latest)
        } finally {
          latest.close()
        }
      })
    }
    return replaced
  }
}

// A small display-clock jitter buffer shared across main thread and dedicated
// workers. Tracks the real display refresh period (60/90/120/144 Hz), uses a
// single monotonic clock domain for arrival and presentation deadlines, snaps
// within half a vsync to eliminate oscillator drift judder, and smoothly absorbs
// arrival jitter only for genuinely early frames without delaying late updates.
export class AdaptiveFramePacer {
  constructor(
    paint,
    release,
    {
      fps = 60,
      request = (cb) => requestAnimationFrame(cb),
      cancel = (id) => cancelAnimationFrame(id),
      now = () => performance.now(),
    } = {},
  ) {
    Object.assign(this, { paint, release, request, cancel, now })
    this.frames = []
    this.jitter = 0
    this.vsyncMs = 1000 / 60
    this.lastRaf = undefined
    this.consecutiveRaf = false
    this.setFps(fps)
  }

  setFps(fps = 60) {
    const rate = Number.isFinite(fps) && fps > 0 ? fps : 60
    this.fps = rate
    this.frameMs = 1000 / rate
    this.maxSpacing = Math.max(33, Math.min(70, Math.round(this.frameMs) + 2))
    this.maxHold = Math.max(33, Math.min(70, Math.round(this.frameMs * 2)))
    this.maxStale = Math.max(50, Math.round(this.frameMs * 3))
  }

  resetTiming() {
    this.previousArrival = this.previousPTS = this.lastPaint = this.lastPTS = this.lastRaf = undefined
    this.consecutiveRaf = false
    this.jitter = 0
  }

  reset() {
    if (this.callback !== undefined) this.cancel(this.callback)
    this.callback = undefined
    for (const { frame } of this.frames) this.release(frame)
    this.frames.length = 0
    this.resetTiming()
  }

  push(frame, newest = frame.timestamp) {
    if (newest - frame.timestamp > 100000) {
      this.release(frame)
      return true
    }
    const arrival = this.now()
    const pts = frame.timestamp / 1000
    const sourceGap = pts - this.previousPTS
    const arrivalGap = arrival - this.previousArrival
    let coalesced = false
    // Sparse screen updates or encoder timestamp restarts should not inherit
    // a stale playout clock. Retain the last visible surface until this paints.
    if (this.previousPTS !== undefined && (sourceGap <= 0 || sourceGap > 100 || arrivalGap > 100)) {
      if (this.frames.length) coalesced = true
      this.reset()
    } else if (this.previousPTS !== undefined) {
      const variation = Math.min(50, Math.abs(arrivalGap - sourceGap))
      this.jitter = this.jitter * 0.8 + variation * 0.2
    }
    this.previousPTS = pts
    this.previousArrival = arrival
    if (this.frames.length >= 2) {
      this.release(this.frames.shift().frame)
      coalesced = true
    }
    this.frames.push({ frame, pts, arrival })
    this.schedule()
    return coalesced
  }

  schedule() {
    if (this.callback !== undefined || !this.frames.length) return
    this.callback = this.request((rafNow) => {
      this.callback = undefined
      this.tick(rafNow)
    })
  }

  tick(rafNow) {
    if (!this.frames.length) return
    if (this.consecutiveRaf && this.lastRaf !== undefined && Number.isFinite(rafNow)) {
      const dt = rafNow - this.lastRaf
      if (dt >= 4 && dt <= 35) {
        const weight = dt < this.vsyncMs ? 0.45 : 0.2
        this.vsyncMs = this.vsyncMs * (1 - weight) + dt * weight
      }
    }
    this.consecutiveRaf = false
    if (Number.isFinite(rafNow)) this.lastRaf = rafNow
    const wall = this.now()
    // A burst more than two display ticks behind is no longer useful.
    while (
      this.frames.length > 1 &&
      (wall - this.frames[0].arrival > this.maxStale ||
        this.frames.at(-1).pts - this.frames[0].pts > this.maxStale)
    ) {
      this.release(this.frames.shift().frame)
    }
    const head = this.frames[0]
    if (this.lastPaint !== undefined) {
      const spacing = Math.max(0, Math.min(this.maxSpacing, head.pts - this.lastPTS))
      // Smoothly absorb arrival jitter for early frames without a 0->16 ms cliff
      // and without delaying frames that are already on time or late.
      const cushion =
        this.jitter > 6 && this.frames.length === 1
          ? Math.min(this.vsyncMs, (this.jitter - 6) * 0.75)
          : 0
      const due = Math.min(head.arrival + this.maxHold, this.lastPaint + spacing + cushion)
      const snap = Math.max(2, this.vsyncMs * 0.45)
      if (wall + snap < due) {
        this.consecutiveRaf = true
        this.schedule()
        return
      }
    }
    this.frames.shift()
    this.lastPaint = wall
    this.lastPTS = head.pts
    try {
      this.paint(head.frame)
    } finally {
      this.release(head.frame)
      if (this.frames.length) {
        this.consecutiveRaf = true
        this.schedule()
      }
    }
  }
}

// A cold hardware decoder may still be opening its GPU device while
// packets arrive. Keep the short steady-state limit once output catches up.
// Extra room is bounded by source rate, wall time and compressed bytes.
export class DecodeQueue {
  constructor(fps, steady, burst = steady) {
    this.steady = steady
    this.burst = burst
    this.initial = Math.max(steady, fps)
    this.reset()
  }

  reset(bytes = 0) {
    this.until = performance.now() + 1000
    this.bytes = bytes
    this.first = true
    this.burstUntil = 0
  }

  output(depth) {
    if (!this.until) return
    if (depth <= this.steady / 2) {
      this.until = 0
    } else if (this.first) {
      // The first decoded frame can arrive with a substantial backlog.
      // Give it one bounded chance to drain, never a sliding deadline.
      const now = performance.now()
      this.until = now < this.until ? now + 700 : 0
      this.first = false
    }
  }

  full(depth, size) {
    if (this.until) {
      this.bytes += size
      if (this.bytes > 6 * 1024 * 1024 || performance.now() >= this.until) this.until = 0
      else return depth >= this.initial
    }
    // TCP may deliver several complete frames in a single display tick.
    // Allow a small burst only if we just saw an empty decoder. A draining
    // or continuously busy decoder cannot extend this grace period.
    if (this.burst > this.steady) {
      if (depth === 0) {
        this.burstUntil = performance.now() + 16
        this.bytes = 0
      }
      this.bytes += size
      if (depth >= this.steady && this.bytes <= 1024 * 1024 && performance.now() < this.burstUntil)
        return depth >= this.burst
    }
    return depth >= this.steady
  }
}

// Minimal ISO BMFF writer for the single AVC or HEVC track emitted by scrcpy.
// The phone encoder is configured with no B-frames. Samples arrive in decode
// order and DTS equals PTS. Never decode pixels or run another encoder here.
const raw = (...bytes) => Uint8Array.of(...bytes)
const zeros = (n) => new Uint8Array(n)
const u16 = (n) => raw(n >>> 8, n)
const u32 = (n) => raw(n >>> 24, n >>> 16, n >>> 8, n)
const text = (s) => new TextEncoder().encode(s)
function concat(...parts) {
  const result = zeros(parts.reduce((n, part) => n + part.length, 0))
  let offset = 0
  for (const part of parts) {
    result.set(part, offset)
    offset += part.length
  }
  return result
}
function box(type, ...parts) {
  const size = 8 + parts.reduce((n, part) => n + part.length, 0)
  return concat(u32(size), text(type), ...parts)
}
const full = (type, versionFlags, ...parts) => box(type, u32(versionFlags), ...parts)
const matrix = concat(u32(65536), zeros(12), u32(65536), zeros(12), u32(0x40000000))
const timeScale = 1000000

// Split both three- and four-byte Annex B start codes, keeping views into the packet.
function units(bytes) {
  const parts = []
  let start = -1
  let i = 2
  while ((i = bytes.indexOf(1, i)) !== -1) {
    if (!bytes[i - 1] && !bytes[i - 2]) {
      const end = i - (i > 2 && !bytes[i - 3] ? 3 : 2)
      if (start >= 0 && start < end) parts.push(bytes.subarray(start, end))
      start = i + 1
    }
    i++
  }
  if (start >= 0 && start < bytes.length) parts.push(bytes.subarray(start))
  if (!parts.length) throw Error(t('Missing video data'))
  return parts
}

// Remove emulation prevention only for reading the SPS. Send the original
// escaped VPS/SPS/PPS to the platform decoder, byte for byte.
function hevcConfiguration(parts) {
  const sets = [32, 33, 34].map((type) => parts.filter((n) => nalType(n) === type))
  if (
    sets.some(
      (group) =>
        !group.length ||
        group.length > 64 ||
        group.some((n) => n.length < 3 || n.length > 65535 || !(n[1] & 7) || n[0] & 128),
    )
  )
    throw Error(t('Missing or invalid H.265 VPS, SPS or PPS'))
  const sps = sets[1][0]
  const rbsp = zeros(sps.length - 2)
  let length = 0
  for (let i = 2; i < sps.length; i++) {
    if (i >= 4 && sps[i] === 3 && sps[i - 1] === 0 && sps[i - 2] === 0) continue
    rbsp[length++] = sps[i]
  }
  const layers = (rbsp[0] >> 1) & 7
  if (length < 14 || layers > 6) throw Error(t('Invalid H.265 SPS'))
  // general_profile_space through general_level_idc form a contiguous
  // 12-byte block. Only the codec string reverses the compatibility bits.
  const profile = rbsp.subarray(1, 13)
  const id = ['', 'A', 'B', 'C'][profile[0] >> 6] + (profile[0] & 31)
  let compatibility = 0
  for (let i = 0; i < 32; i++)
    compatibility = compatibility * 2 + ((profile[4 - (i >> 3)] >> (i & 7)) & 1)
  const hex = (n) => n.toString(16).toUpperCase()
  const constraints = Array.from(profile.subarray(5, 11))
  while (constraints.at(-1) === 0) constraints.pop()
  const codec = [
    'hvc1',
    id,
    hex(compatibility),
    (profile[0] & 32 ? 'H' : 'L') + profile[11],
    ...constraints.map((b) => hex(b).padStart(2, '0')),
  ].join('.')

  // Skip optional sub-layer profiles before the Exp-Golomb-coded SPS fields.
  let pos = 13 * 8
  function read(n) {
    if (pos + n > length * 8) throw Error(t('Truncated H.265 SPS'))
    let value = 0
    for (let i = 0; i < n; i++, pos++) value = value * 2 + ((rbsp[pos >> 3] >> (7 - (pos & 7))) & 1)
    return value
  }
  function ue() {
    let n = 0
    while (!read(1)) if (++n > 30) throw Error(t('Invalid H.265 SPS parameters'))
    return 2 ** n - 1 + read(n)
  }
  if (layers) {
    const flags = read(16)
    for (let i = 0; i < layers; i++) {
      if (flags & (0x8000 >> (2 * i))) pos += 88
      if (flags & (0x4000 >> (2 * i))) pos += 8
    }
  }
  ue() // sps_seq_parameter_set_id
  const chroma = ue()
  if (chroma === 3) read(1)
  const width = ue(),
    height = ue()
  if (read(1)) for (let i = 0; i < 4; i++) ue() // conformance_window
  const lumaDepth = ue(),
    chromaDepth = ue()
  if (
    !width ||
    !height ||
    width > 8192 ||
    height > 8192 ||
    chroma > 3 ||
    lumaDepth > 7 ||
    chromaDepth > 7
  )
    throw Error(t('H.265 SPS parameters out of range'))
  const temporal = ((layers + 1) << 3) | ((rbsp[0] & 1) << 2)
  return { type: 'hvc1', codec, profile, sets, chroma, lumaDepth, chromaDepth, temporal }
}
const nalType = (n) => (n[0] >> 1) & 63

export function configuration(bytes, format = 'h264') {
  const parts = units(bytes)
  if (format === 'h265') return hevcConfiguration(parts)
  if (format !== 'h264') throw Error(t('Unsupported video codec'))
  const sps = parts.find((n) => (n[0] & 31) === 7)
  const pps = parts.find((n) => (n[0] & 31) === 8)
  if (!sps || sps.length < 4 || !pps || sps.length > 65535 || pps.length > 65535)
    throw Error(t('Missing H.264 parameters'))
  const profile = sps.subarray(1, 4)
  const codec = 'avc1.' + Array.from(profile, (b) => b.toString(16).padStart(2, '0')).join('')
  return { type: 'avc1', codec, sps, pps, profile }
}

function decoderRecord({ type, sps, pps, profile, sets, chroma, lumaDepth, chromaDepth, temporal }) {
  if (type === 'hvc1') {
    // hvc1 stores complete parameter sets out of band, with 4-byte NAL lengths.
    const arrays = sets.map((group, i) =>
      concat(raw(0x80 | (32 + i)), u16(group.length), ...group.flatMap((n) => [u16(n.length), n])),
    )
    return box(
      'hvcC',
      raw(1),
      profile,
      u16(0xf000),
      raw(0xfc, 0xfc | chroma, 0xf8 | lumaDepth, 0xf8 | chromaDepth),
      u16(0),
      raw(temporal | 3, arrays.length),
      ...arrays,
    )
  }
  return box('avcC', raw(1), profile, raw(255, 225), u16(sps.length), sps, raw(1), u16(pps.length), pps)
}

export function initialization(config, width, height) {
  if (!(width > 0 && width <= 8192 && height > 0 && height <= 8192))
    throw Error(t('Missing video dimensions'))
  const sampleEntry = box(
    config.type,
    zeros(6),
    u16(1),
    zeros(16),
    u16(width),
    u16(height),
    u32(72 << 16),
    u32(72 << 16),
    u32(0),
    u16(1),
    zeros(32),
    u16(24),
    u16(65535),
    decoderRecord(config),
  )
  const stbl = box(
    'stbl',
    full('stsd', 0, u32(1), sampleEntry),
    full('stts', 0, u32(0)),
    full('stsc', 0, u32(0)),
    full('stsz', 0, zeros(8)),
    full('stco', 0, u32(0)),
  )
  const dinf = box('dinf', full('dref', 0, u32(1), full('url ', 1)))
  const minf = box('minf', full('vmhd', 1, zeros(8)), dinf, stbl)
  const mdhd = full('mdhd', 0, zeros(8), u32(timeScale), u32(0), u16(0x55c4), u16(0))
  const hdlr = full('hdlr', 0, u32(0), text('vide'), zeros(12), text('Video\0'))
  const tkhd = full('tkhd', 7, zeros(8), u32(1), zeros(24), matrix, u32(width << 16), u32(height << 16))
  const trak = box('trak', tkhd, box('mdia', mdhd, hdlr, minf))
  const mvhd = full(
    'mvhd',
    0,
    zeros(8),
    u32(timeScale),
    u32(0),
    u32(65536),
    u16(256),
    zeros(10),
    matrix,
    zeros(24),
    u32(2),
  )
  const mvex = box('mvex', full('trex', 0, u32(1), u32(1), zeros(12)))
  return concat(
    box('ftyp', text('iso6'), u32(1), text('iso6isom' + config.type + 'mp41')),
    box('moov', mvhd, trak, mvex),
  )
}

// One sample per fragment. The box layout, track and trun flags never change.
// Build the header once. Patch only the per-frame integers into the destination.
const fragmentHeaderTemplate = (() => {
  const mfhd = full('mfhd', 0, zeros(4))
  const tfhd = full('tfhd', 0x020000, u32(1))
  const tfdt = full('tfdt', 0x01000000, zeros(8))
  const trun = full('trun', 0x701, u32(1), zeros(16))
  const moof = box('moof', mfhd, box('traf', tfhd, tfdt, trun))
  const header = concat(moof, box('mdat'))
  const sequenceOffset = 8 + mfhd.length - 4
  const decodeTime = moof.length - trun.length - 8
  const sampleFields = moof.length - 12
  const mdatSizeOffset = moof.length
  new DataView(header.buffer).setUint32(sampleFields - 4, header.length)
  return { header, sequenceOffset, decodeTime, sampleFields, mdatSizeOffset }
})()

function prepareFragmentParts(bytes, type = 'avc1') {
  let parts = units(bytes)
  if (type === 'hvc1') {
    parts = parts.filter((n) => nalType(n) < 32 || nalType(n) > 34)
    if (!parts.length || parts.some((n) => n.length < 2)) throw Error(t('Missing H.265 frame'))
  }
  const size = parts.reduce((n, part) => n + 4 + part.length, 0)
  return { parts, size }
}

function writeFragmentAt(target, view, base, { parts, size }, key, sequence, dts, duration) {
  const { header, sequenceOffset, decodeTime, sampleFields, mdatSizeOffset } = fragmentHeaderTemplate
  target.set(header, base)
  view.setUint32(base + sequenceOffset, sequence)
  view.setUint32(base + decodeTime, Math.floor(dts / 2 ** 32))
  view.setUint32(base + decodeTime + 4, dts)
  view.setUint32(base + sampleFields, duration)
  view.setUint32(base + sampleFields + 4, size)
  view.setUint32(base + sampleFields + 8, key ? 0x02000000 : 0x01010000)
  view.setUint32(base + mdatSizeOffset, size + 8)
  let offset = base + header.length
  for (const part of parts) {
    view.setUint32(offset, part.length)
    target.set(part, offset + 4)
    offset += 4 + part.length
  }
  return offset
}

export function fragment(bytes, key, sequence, dts, duration, type = 'avc1') {
  const prepared = prepareFragmentParts(bytes, type)
  const sample = zeros(fragmentHeaderTemplate.header.length + prepared.size)
  writeFragmentAt(sample, new DataView(sample.buffer), 0, prepared, key, sequence, dts, duration)
  return sample
}

export const mediaSource = () => window.MediaSource || window.ManagedMediaSource

// Avoid frequent native decoder flushes on WebKit (iOS and macOS). Small
// bursts are absorbed by a bounded buffer and corrected with playback-rate
// changes first, resetting playback rate cleanly after any hard seek.
export class NativeLiveClock {
  constructor(fps, profile = false) {
    const appleMobile = profile === true || profile === 'appleMobile'
    const webkit = appleMobile || profile === 'webkit'
    this.lead = Math.max(appleMobile ? 0.1 : webkit ? 0.06 : 0.045, 1 / fps)
    this.hardLimit = Math.max(appleMobile ? 0.4 : webkit ? 0.22 : 0.15, this.lead * 3)
    this.cooldown = appleMobile ? 1000 : webkit ? 500 : 0
    this.lastSeek = -Infinity
  }

  advance(video, end, now = performance.now(), start = 0) {
    if (video.seeking) return
    if (start > 0 && video.currentTime + 0.05 < start) {
      this.lastSeek = now
      video.currentTime = Math.max(start, end - this.lead)
      if (video.playbackRate !== 1) video.playbackRate = 1
      return
    }
    const delay = end - video.currentTime
    if (delay > this.hardLimit && now - this.lastSeek >= this.cooldown) {
      this.lastSeek = now
      video.currentTime = Math.max(start, end - this.lead)
      if (video.playbackRate !== 1) video.playbackRate = 1
      return
    }
    const rate = delay > this.lead * 2 ? 1.1 : 1
    if (video.playbackRate !== rate) video.playbackRate = rate
  }
}

export function playVideo(video, config, width, height, fps, present, fail, profile = false) {
  const Source = mediaSource()
  const name = config.type === 'hvc1' ? 'H.265' : 'H.264'
  const mime = 'video/mp4; codecs="' + config.codec + '"'
  if (!Source?.isTypeSupported(mime))
    throw Error(t("This browser can't play this {0} stream directly", name))
  const appleMobile = profile === true || profile === 'appleMobile'
  const webkit = appleMobile || profile === 'webkit'
  const source = new Source()
  let init = initialization(config, width, height)
  const queue = []
  const maxPending = Math.max(3, Math.ceil(fps * (appleMobile ? 0.25 : webkit ? 0.16 : 0.12)))
  const pendingLimit = appleMobile ? 300000 : webkit ? 200000 : 150000
  const maxBatch = appleMobile ? 8 : 4
  const clock = new NativeLiveClock(fps, profile)
  let appended = 0
  let pendingBytes = 0
  let buffer,
    last,
    callback,
    closed = false,
    sequence = 0,
    dts = 0
  let pruneAt = 4
  let quotaRetries = 0
  let lastResume = -Infinity
  const url = URL.createObjectURL(source)
  const error = () => {
    if (!closed) fail(t("This browser can't play this {0} stream", name))
  }
  function append() {
    if (closed || !buffer || buffer.updating) return
    try {
      if (video.currentTime >= pruneAt && typeof buffer.remove === 'function') {
        pruneAt = video.currentTime + 2.5
        buffer.remove(0, Math.max(0, video.currentTime - 1.5))
        return
      }
      if (init) {
        const segment = init
        buffer.appendBuffer(segment)
        init = undefined
        quotaRetries = 0
      } else if (queue.length) {
        // Lazily serialize pending access units directly into one contiguous
        // buffer at append time. Dropped queue entries never pay box packing
        // or copy overhead, and bursts avoid intermediate concat copies.
        const headerLen = fragmentHeaderTemplate.header.length
        let count = 0
        let totalLength = 0
        let consumedEstimate = 0
        const prepared = []
        while (count < Math.min(maxBatch, queue.length)) {
          const item = queue[count]
          const parts = prepareFragmentParts(item.bytes, config.type)
          const fragLen = headerLen + parts.size
          if (count > 0 && totalLength + fragLen > 256 * 1024) break
          prepared.push({ item, parts })
          totalLength += fragLen
          consumedEstimate += item.estimate
          count++
        }
        const data = zeros(totalLength)
        const view = new DataView(data.buffer)
        let offset = 0
        let nextSequence = sequence
        for (const { item, parts } of prepared) {
          offset = writeFragmentAt(
            data,
            view,
            offset,
            parts,
            item.key,
            ++nextSequence,
            item.dts,
            item.duration,
          )
        }
        buffer.appendBuffer(data)
        sequence = nextSequence
        pendingBytes = Math.max(0, pendingBytes - consumedEstimate)
        appended = queue[count - 1].end
        if (count === 1) queue.shift()
        else queue.splice(0, count)
        quotaRetries = 0
      }
    } catch (err) {
      if (
        err?.name === 'QuotaExceededError' &&
        quotaRetries < 2 &&
        !buffer.updating &&
        typeof buffer.remove === 'function' &&
        video.buffered?.length
      ) {
        const rangeStart = video.buffered.start?.(0) ?? 0
        const removeEnd = Math.max(0, video.currentTime - 0.5)
        if (removeEnd > rangeStart + 0.05) {
          quotaRetries++
          pruneAt = video.currentTime + 2.5
          try {
            buffer.remove(0, removeEnd)
            return
          } catch {
            // Fall through to terminal error if eviction also fails.
          }
        }
      }
      error()
    }
  }
  function advance() {
    if (closed) return
    const ranges = video.buffered
    if (ranges.length && !video.seeking) {
      const lastIndex = ranges.length - 1
      const end = ranges.end(lastIndex)
      const start = typeof ranges.start === 'function' ? ranges.start(lastIndex) : 0
      const now = performance.now()
      clock.advance(video, end, now, start)
      if (video.paused && video.readyState >= 2 && now - lastResume >= 500) {
        lastResume = now
        video.play?.().catch(() => {})
      }
    }
    append()
  }
  source.onsourceopen = () => {
    if (closed || buffer) return
    try {
      buffer = source.addSourceBuffer(mime)
      buffer.onupdateend = advance
      buffer.onerror = error
      append()
    } catch {
      error()
    }
  }
  video.muted = true
  video.disableRemotePlayback = true
  video.onerror = error
  video.src = url
  const countFrames = presentedFrames(video)
  if (video.requestVideoFrameCallback) {
    const onFrame = (_, metadata) => {
      if (closed) return
      present(video.videoWidth, video.videoHeight, countFrames(metadata))
      callback = video.requestVideoFrameCallback(onFrame)
    }
    callback = video.requestVideoFrameCallback(onFrame)
  } else {
    video.ontimeupdate = video.onloadeddata = () => {
      if (closed || !video.videoWidth) return
      present(video.videoWidth, video.videoHeight, countFrames())
    }
  }
  video.play().catch(error)
  return {
    push(bytes, key, timestamp) {
      if (closed) return
      // Discard only samples that have not entered SourceBuffer. Resume at
      // a sync sample without leaving a timestamp hole or losing the init.
      if (
        queue.length >= maxPending ||
        pendingBytes > 2 * 1024 * 1024 ||
        dts - appended > pendingLimit
      ) {
        queue.length = 0
        pendingBytes = 0
        dts = appended
        last = undefined
        if (!key) return false
      }
      // A static phone may pause for seconds. Keep a contiguous media timeline
      // so that the next touch never has to wait out that gap.
      const elapsed = timestamp - last
      const duration = elapsed > 0 && elapsed < 100000 ? elapsed : Math.round(timeScale / fps)
      last = timestamp
      const startDts = dts
      dts += duration
      const estimate = bytes.byteLength + fragmentHeaderTemplate.header.length + 16
      pendingBytes += estimate
      queue.push({ bytes, key, dts: startDts, duration, end: dts, estimate })
      append()
      return true
    },
    close() {
      closed = true
      source.onsourceopen = null
      if (buffer) buffer.onupdateend = buffer.onerror = null
      if (callback !== undefined) video.cancelVideoFrameCallback(callback)
      video.onerror = video.ontimeupdate = video.onloadeddata = null
      video.pause()
      video.removeAttribute('src')
      video.load()
      URL.revokeObjectURL(url)
      queue.length = 0
    },
  }
}
