// Minimal ISO BMFF writer for the single AVC track emitted by scrcpy.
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
  if (!parts.length) throw Error('缺少 H.264 数据')
  return parts
}

export function configuration(bytes) {
  const parts = units(bytes)
  const sps = parts.find((n) => (n[0] & 31) === 7)
  const pps = parts.find((n) => (n[0] & 31) === 8)
  if (!sps || sps.length < 4 || !pps || sps.length > 65535 || pps.length > 65535)
    throw Error('缺少 H.264 参数')
  const profile = sps.subarray(1, 4)
  const codec = 'avc1.' + Array.from(profile, (b) => b.toString(16).padStart(2, '0')).join('')
  return { codec, sps, pps, profile }
}

export function initialization({ sps, pps, profile }, width, height) {
  if (!(width > 0 && width <= 8192 && height > 0 && height <= 8192)) throw Error('缺少画面尺寸')
  const avcC = box(
    'avcC',
    raw(1),
    profile,
    raw(255, 225),
    u16(sps.length),
    sps,
    raw(1),
    u16(pps.length),
    pps,
  )
  const avc1 = box(
    'avc1',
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
    avcC,
  )
  const stbl = box(
    'stbl',
    full('stsd', 0, u32(1), avc1),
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
    box('ftyp', text('iso6'), u32(1), text('iso6isomavc1mp41')),
    box('moov', mvhd, trak, mvex),
  )
}

export function fragment(bytes, key, sequence, dts, duration) {
  const parts = units(bytes)
  const size = parts.reduce((n, part) => n + 4 + part.length, 0)
  const trun = full(
    'trun',
    0x701,
    u32(1),
    u32(0),
    u32(duration),
    u32(size),
    u32(key ? 0x02000000 : 0x01010000),
  )
  const tfdt = full('tfdt', 0x01000000, u32(Math.floor(dts / 2 ** 32)), u32(dts))
  const moof = box(
    'moof',
    full('mfhd', 0, u32(sequence)),
    box('traf', full('tfhd', 0x020000, u32(1)), tfdt, trun),
  )
  // trun is the final box. Its data_offset points beyond the mdat header.
  new DataView(moof.buffer).setUint32(moof.length - trun.length + 16, moof.length + 8)
  const sample = zeros(moof.length + 8 + size)
  sample.set(moof)
  sample.set(u32(size + 8), moof.length)
  sample.set(text('mdat'), moof.length + 4)
  const view = new DataView(sample.buffer)
  let offset = moof.length + 8
  for (const part of parts) {
    view.setUint32(offset, part.length)
    sample.set(part, offset + 4)
    offset += 4 + part.length
  }
  return sample
}

export const mediaSource = () => window.MediaSource || window.ManagedMediaSource

export function playAvc(video, config, width, height, fps, present, fail) {
  const Source = mediaSource()
  const mime = 'video/mp4; codecs="' + config.codec + '"'
  if (!Source?.isTypeSupported(mime)) throw Error('浏览器无法直接播放这路 H.264')
  const source = new Source()
  const queue = [initialization(config, width, height)]
  let buffer,
    last,
    callback,
    closed = false,
    sequence = 0,
    dts = 0
  let pruneAt = 12
  const url = URL.createObjectURL(source)
  const error = () => {
    if (!closed) fail('浏览器无法播放这路 H.264')
  }
  function append() {
    if (closed || !buffer || buffer.updating) return
    try {
      if (video.currentTime >= pruneAt) {
        pruneAt = video.currentTime + 6
        buffer.remove(0, video.currentTime - 6)
        return
      }
      if (queue.length) buffer.appendBuffer(queue.shift())
    } catch {
      error()
    }
  }
  function advance() {
    if (closed) return
    const ranges = video.buffered
    if (ranges.length && !video.seeking) {
      const end = ranges.end(ranges.length - 1)
      const delay = end - video.currentTime
      // Skip stale output after a slow network burst. Keep only a short lead.
      if (delay > 0.24) video.currentTime = end - 0.06
      const rate = delay > 0.12 ? 1.08 : 1
      if (video.playbackRate !== rate) video.playbackRate = rate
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
  if (video.requestVideoFrameCallback) {
    const onFrame = () => {
      if (closed) return
      present(video.videoWidth, video.videoHeight)
      callback = video.requestVideoFrameCallback(onFrame)
    }
    callback = video.requestVideoFrameCallback(onFrame)
  } else {
    let shown = 0
    video.ontimeupdate = video.onloadeddata = () => {
      if (closed || !video.videoWidth) return
      const stats = video.getVideoPlaybackQuality?.()
      const count = stats ? stats.totalVideoFrames - stats.droppedVideoFrames : shown + 1
      while (shown < count) {
        present(video.videoWidth, video.videoHeight)
        shown++
      }
    }
  }
  video.play().catch(error)
  return {
    push(bytes, key, timestamp) {
      if (closed) return
      if (queue.length > 60) throw Error('浏览器播放积压，请降低帧率或画质')
      // A static phone may pause for seconds. Keep a contiguous media timeline
      // so that the next touch never has to wait out that gap.
      const elapsed = timestamp - last
      const duration = elapsed > 0 && elapsed < 100000 ? elapsed : Math.round(timeScale / fps)
      last = timestamp
      queue.push(fragment(bytes, key, ++sequence, dts, duration))
      dts += duration
      append()
    },
    close() {
      closed = true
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
