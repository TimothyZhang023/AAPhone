import test from 'node:test'
import { openStream } from '../remote/stream.mjs'
import { AdaptiveFramePacer } from '../remote/worker-decoder.mjs'
import { hevcFixture } from './hevc-fixture.mjs'
import {
  presentedFrames,
  displayedFrames,
  formatBandwidth,
  targetMbps,
  streamSummary,
  linkStats,
} from '../remote/display.mjs'
import assert from 'node:assert/strict'
import {
  AnimationFramePacer,
  clearDecoderConfigCache,
  configuration,
  DecodeQueue,
  FramePacer,
  NativeLiveClock,
  initialization,
  fragment,
  platformProfile,
  playVideo,
  resolveDecoderConfig,
  videoChunk,
  videoTimestamp,
} from '../remote/mse.mjs'

test('adaptive Worker display pacing preserves burst order but bounds stale frames and idle latency', () => {
  let now = 0,
    next = 0
  const callbacks = new Map(),
    drawn = [],
    released = []
  const pacer = new AdaptiveFramePacer(
    (frame) => drawn.push([frame.timestamp, now]),
    (frame) => released.push(frame.timestamp),
    {
      now: () => now,
      request: (cb) => {
        const id = next++
        callbacks.set(id, cb)
        return id
      },
      cancel: (id) => callbacks.delete(id),
    },
  )
  const push = (pts, at) => {
    now = at
    pacer.push({ timestamp: pts })
  }
  const tick = (at) => {
    now = at
    const current = [...callbacks.values()]
    callbacks.clear()
    current.forEach((cb) => cb(now))
  }
  push(0, 0)
  tick(0)
  // A brief burst has two useful frames; paint on separate vsyncs.
  push(16667, 15)
  push(33334, 16)
  tick(17)
  tick(34)
  assert.deepEqual(drawn, [
    [0, 0],
    [16667, 17],
    [33334, 34],
  ])
  // A queue of three drops the oldest decoded picture, never a dependency.
  push(50001, 47)
  push(66668, 48)
  push(83335, 49)
  assert(released.includes(50001))
  tick(51)
  tick(68)
  tick(85)
  assert.equal(drawn.at(-1)[0], 83335)
  // No stale-clock delay after an idle gap.
  push(999999, 1000)
  tick(1001)
  assert.deepEqual(drawn.at(-1), [999999, 1001])
  push(1016666, 1015)
  pacer.reset()
  assert(released.includes(1016666))
  assert.equal(callbacks.size, 0)
})

test('early decoded pictures share one deadline and regular and idle frames paint immediately', (t) => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const advance = (ms) => {
    now += ms
    t.mock.timers.tick(ms)
  }
  const drawn = [],
    released = []
  const pacer = new FramePacer((frame) => drawn.push([frame.timestamp, now]), 16)
  const push = (pts, newest = pts) =>
    pacer.push({ timestamp: pts, close: () => released.push(pts) }, newest)
  assert.equal(push(0, 16667), false)
  advance(17)
  assert.equal(push(16667, 33334), false)
  advance(1)
  assert.equal(push(33334), false)
  advance(5)
  assert.equal(push(50001), true)
  advance(9)
  assert.deepEqual(drawn, [
    [0, 0],
    [16667, 17],
  ])
  advance(1)
  assert.deepEqual(drawn.at(-1), [50001, 33])
  advance(500)
  assert.equal(push(533333), false)
  assert.deepEqual(drawn.at(-1), [533333, 533])
  assert.equal(push(550000, 660000), true)
  push(660000)
  pacer.reset()
  advance(17)
  assert.equal(drawn.length, 4)
  assert.deepEqual(released, [0, 16667, 33334, 50001, 533333, 550000, 660000])
  push(0)
  assert.deepEqual(drawn.at(-1), [0, 550])
})

test('mobile frame pacing paints only the newest decoded picture on each display tick', () => {
  let next = 0
  const scheduled = new Map()
  const drawn = []
  const released = []
  const pacer = new AnimationFramePacer(
    (frame) => drawn.push(frame.timestamp),
    (cb) => {
      const id = next++
      scheduled.set(id, cb)
      return id
    },
    (id) => scheduled.delete(id),
  )
  const push = (timestamp, newest = timestamp) =>
    pacer.push({ timestamp, close: () => released.push(timestamp) }, newest)
  const tick = () => {
    const callbacks = [...scheduled.values()]
    scheduled.clear()
    callbacks.forEach((cb) => cb())
  }
  assert.equal(push(0), false)
  assert.equal(push(16667), true)
  assert.equal(scheduled.size, 1)
  tick()
  assert.deepEqual(drawn, [16667])
  assert.deepEqual(released, [0, 16667])
  assert.equal(push(20000, 130001), true)
  assert.equal(push(150000), false)
  pacer.reset()
  tick()
  assert.deepEqual(drawn, [16667])
  assert.deepEqual(released, [0, 16667, 20000, 150000])
})

test('decoder startup grace ends on catch-up and respects time, byte and frame bounds', (t) => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const queue = new DecodeQueue(60, 8)
  assert.equal(queue.full(8, 4096), false)
  queue.output(19)
  assert.equal(queue.full(59, 4096), false)
  assert.equal(queue.full(60, 4096), true)
  queue.output(4)
  assert.equal(queue.full(8, 1), true)
  assert.equal(queue.full(7, 1), false)
  queue.reset()
  assert.equal(queue.full(8, 6 * 1024 * 1024), false)
  assert.equal(queue.full(8, 1), true)
  queue.reset()
  now += 1000
  assert.equal(queue.full(8, 10), true)
  queue.reset()
  now += 900
  queue.output(39)
  now += 600
  assert.equal(queue.full(21, 4096), false)
  queue.output(18)
  now += 100
  assert.equal(queue.full(8, 4096), true)
  queue.reset()
  now += 1100
  queue.output(18)
  assert.equal(queue.full(8, 4096), true)
})

test('a single compressed burst may drain without restarting a healthy decoder', (t) => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const queue = new DecodeQueue(60, 5, 8)
  queue.output(0)
  for (let depth = 0; depth < 8; depth++) assert.equal(queue.full(depth, 48000), false)
  assert.equal(queue.full(8, 1), true)
  now += 16
  assert.equal(queue.full(5, 1), true)
  queue.output(2)
  assert.equal(queue.full(2, 1000), false)
  assert.equal(queue.full(5, 1), true)
  assert.equal(queue.full(0, 1024 * 1024), false)
  assert.equal(queue.full(5, 1), true)
  assert.equal(queue.full(0, 1000), false)
  assert.equal(queue.full(5, 1), false)
  queue.reset()
  queue.output(0)
  assert.equal(queue.full(5, 1), true)
})

test('video timing drops only the flag bits and transfers the original delta buffer', () => {
  const bytes = new Uint8Array(15)
  const header = new DataView(bytes.buffer)
  header.setUint32(0, 0xe0000042)
  header.setUint32(4, 0xfedcba98)
  const timestamp = videoTimestamp(header)
  assert.equal(timestamp, 0x42fedcba98)
  const config = Uint8Array.of(10, 11)
  const payload = bytes.subarray(12)
  payload.set([1, 2, 3])
  const key = videoChunk(config, payload, true, timestamp)
  assert.deepEqual([...key.data], [10, 11, 1, 2, 3])
  assert.equal(key.transfer[0], key.data.buffer)
  const delta = videoChunk(config, payload, false, timestamp)
  assert.equal(delta.data, payload)
  assert.equal(delta.transfer[0], bytes.buffer)
})

test('the video meter uses received bytes and elapsed time, including idle intervals', () => {
  assert.equal(formatBandwidth(0, 1000), '0 kbps')
  assert.equal(formatBandwidth(40, 1000), '<1 kbps')
  assert.equal(formatBandwidth(62500, 1000), '500 kbps')
  assert.equal(formatBandwidth(125000, 1000), '1.0 Mbps')
  assert.equal(formatBandwidth(3000000, 1000), '24.0 Mbps')
  assert.equal(formatBandwidth(3000000, 1600), '15.0 Mbps')
})

test('native FPS accounts for skipped callbacks without counting decoder drops or old sessions', () => {
  const count = presentedFrames({})
  const fps = (...values) => values.map((presentedFrames) => count({ presentedFrames }))
  assert.deepEqual(fps(780, 781, 785, 785, 786, 1, 3), [1, 1, 4, 0, 1, 1, 2])
  const quality = { totalVideoFrames: 12, droppedVideoFrames: 2 }
  const legacy = presentedFrames({ getVideoPlaybackQuality: () => quality })
  assert.equal(legacy(), 10)
  quality.totalVideoFrames += 15
  quality.droppedVideoFrames += 3
  assert.equal(legacy(), 12)
  assert.equal(legacy(), 0)
  const first = presentedFrames({})
  assert.equal(first(), 1)
  assert.equal(first({ presentedFrames: 1 }), 0)
  assert.equal(first({ presentedFrames: 4 }), 3)
})

test('playback quality excludes actual drops and falls back if live counters are absent', () => {
  const quality = (totalVideoFrames, droppedVideoFrames) => ({ totalVideoFrames, droppedVideoFrames })
  const previous = quality(125, 4)
  assert.equal(displayedFrames(previous, quality(185, 7), 60), 57)
  assert.equal(displayedFrames(previous, quality(135, 14), 10), 0)
  assert.equal(displayedFrames(previous, quality(3, 0), 2), 2)
  assert.equal(displayedFrames(previous, previous, 30), 30)
  assert.equal(displayedFrames(undefined, previous, 5), 5)
  assert.equal(displayedFrames(previous, undefined, 0), 0)
})

test('direct and screenshot timings expire and never leak into the next connection', () => {
  const [path, protocol, delay, details] = Array.from({ length: 4 }, () => ({}))
  const hud = linkStats(path, protocol, delay, details)
  assert.equal(details.hidden, true)
  hud.route('Direct')
  assert.equal(protocol.textContent, 'TCP')
  assert.equal(delay.textContent, '— ms')
  hud.timing(49)
  hud.timing(-1)
  hud.timing(NaN)
  hud.render(performance.now())
  assert.equal(delay.textContent, '49 ms')
  assert.match(details.textContent, /WebSocket/)
  hud.render(performance.now() + 4100)
  assert.equal(delay.textContent, '— ms')
  hud.timing(0)
  hud.render(performance.now())
  assert.equal(delay.textContent, '<1 ms')
  hud.route('Screenshot')
  assert.equal(delay.textContent, '— ms')
  hud.timing(175)
  hud.route('Screenshot')
  hud.render(performance.now())
  assert.match(details.textContent, /Screenshot request took 175 ms/)
  hud.reset()
  assert.equal(details.hidden, true)
  assert.equal(protocol.textContent, '')
  hud.route('JPEG')
  assert.equal(delay.textContent, '— ms')
  assert.equal(path.textContent, 'JPEG')
})

// Synthetic NALs only. The payloads need not be decodable for a container test.
const params = Uint8Array.of(0, 0, 0, 1, 0x67, 0x64, 0, 0x2a, 0x12, 0, 0, 1, 0x68, 0x33)
function children(bytes, start = 0) {
  const b = Buffer.from(bytes)
  const result = {}
  while (start < b.length) {
    const length = b.readUInt32BE(start)
    assert(length >= 8 && length + start <= b.length, 'Invalid box boundary')
    const name = b.toString('ascii', start + 4, start + 8)
    result[name] = b.subarray(start + 8, start + length)
    start += length
  }
  assert.equal(start, b.length)
  return result
}
test('AVC initialization preserves SPS, PPS, codec and display size', () => {
  const c = configuration(params)
  assert.equal(c.codec, 'avc1.64002a')
  assert.throws(() => configuration(params.slice(0, 9)))
  assert.throws(() => configuration(Uint8Array.of(1, 2, 3)))
  assert.throws(() => initialization(c, 0, 720))
  for (const [w, h] of [
    [1080, 2400],
    [2400, 1080],
  ]) {
    const { ftyp, moov } = children(initialization(c, w, h))
    assert(ftyp && moov)
    const { trak, mvex } = children(moov)
    assert(children(mvex).trex)
    const { tkhd, mdia } = children(trak)
    assert.equal(tkhd.readUInt32BE(76), w * 65536)
    assert.equal(tkhd.readUInt32BE(80), h * 65536)
    const { stbl } = children(children(mdia).minf)
    const { avc1 } = children(children(stbl).stsd, 8)
    assert.equal(avc1.readUInt16BE(24), w)
    assert.equal(avc1.readUInt16BE(26), h)
    const { avcC } = children(avc1, 78)
    assert.deepEqual(
      [...avcC],
      [1, ...c.profile, 255, 225, 0, c.sps.length, ...c.sps, 1, 0, c.pps.length, ...c.pps],
    )
  }
})
test('AVC fragments keep encoded bytes and track timing beyond a 32-bit timestamp', () => {
  const nal = Uint8Array.of(0, 0, 1, 6, 5, 0, 0, 3, 1, 0, 0, 0, 1, 0x65, 0x21, 0xab)
  const dts = 2 ** 32 + 390000
  for (const key of [true, false]) {
    const piece = fragment(nal, key, 43, dts, 16667)
    const { moof, mdat } = children(piece)
    const { mfhd, traf } = children(moof)
    assert.equal(mfhd.readUInt32BE(4), 43)
    const { trun, tfdt } = children(traf)
    assert.equal(tfdt.readBigUInt64BE(4), BigInt(dts))
    assert.equal(trun.readUInt32BE(8), piece.byteLength - mdat.byteLength)
    assert.equal(trun.readUInt32BE(12), 16667)
    assert.equal(trun.readUInt32BE(16), mdat.byteLength)
    assert.equal(!!(trun.readUInt32BE(20) & 0x10000), !key)
    assert.deepEqual([...mdat], [0, 0, 0, 6, 6, 5, 0, 0, 3, 1, 0, 0, 0, 3, 0x65, 0x21, 0xab])
  }
})

test('HEVC SPS, Main10 and temporal layers produce complete hvc1 sample entries', () => {
  for (const main10 of [false, true]) {
    const { csd, vps, sps, pps, profile } = hevcFixture({ main10 })
    const c = configuration(csd, 'h265')
    assert.equal(c.codec, main10 ? 'hvc1.2.6.H153.B0' : 'hvc1.1.6.L153.B0')
    const { ftyp, moov } = children(initialization(c, 1072, 2400))
    assert(ftyp.includes('hvc1'))
    const { mdia } = children(children(moov).trak)
    const { stbl } = children(children(mdia).minf)
    const { hvc1 } = children(children(stbl).stsd, 8)
    assert.equal(hvc1.readUInt16BE(24), 1072)
    assert.equal(hvc1.readUInt16BE(26), 2400)
    const { hvcC } = children(hvc1, 78)
    const depth = main10 ? 0xfa : 0xf8
    assert.deepEqual(
      [...hvcC],
      [
        1,
        ...profile,
        0xf0,
        0,
        0xfc,
        0xfd,
        depth,
        depth,
        0,
        0,
        main10 ? 23 : 15,
        3,
        ...[vps, sps, pps].flatMap((n, i) => [0xa0 + i, 0, 1, 0, n.length, ...n]),
      ],
    )
  }
})

test('hvc1 fragments carry encoded samples unchanged without duplicate parameter sets', () => {
  const { csd, frame } = hevcFixture()
  const { mdat } = children(fragment(Uint8Array.of(...csd, ...frame), true, 1, 0, 16667, 'hvc1'))
  assert.deepEqual([...mdat], [0, 0, 0, 3, 0x26, 1, 0x80])
  assert.throws(() => fragment(csd, true, 1, 0, 16667, 'hvc1'))
  for (const invalid of [
    csd.slice(8),
    csd.slice(0, -7),
    params,
    hevcFixture({ width: 0 }).csd,
    hevcFixture({ height: 8193 }).csd,
  ]) {
    assert.throws(() => configuration(invalid, 'h265'))
  }
  assert.throws(() => configuration(csd, 'h264'))
  assert.throws(() => configuration(params, 'vp9'))
})
test('automatic targets start at 4 Mbps or higher while explicit targets stay fixed', () => {
  for (const [size, base] of [
    [0, 16],
    [1920, 12],
    [1600, 9],
    [1080, 6],
    [720, 3],
  ]) {
    for (const fps of [15, 30, 60]) {
      assert.equal(targetMbps(size, fps), Math.max(4, base * (fps === 60 ? 1.5 : 1)))
      assert.equal(targetMbps(size, fps, 2), 2)
      assert.equal(targetMbps(size, fps, 8), 8)
    }
  }
  assert.equal(streamSummary('h265', 1072, 2400, 0, 60, 8), 'H.265 · 1072 × 2400 · target 8 Mbps')
})

test('iOS native clock absorbs short bursts and throttles hard seeks', () => {
  const clock = new NativeLiveClock(60, true)
  const video = { currentTime: 0, playbackRate: 1, seeking: false }
  clock.advance(video, 0.22, 0)
  assert.equal(video.currentTime, 0)
  assert.equal(video.playbackRate, 1.1)
  clock.advance(video, 0.5, 100)
  assert.equal(video.currentTime, 0.4)
  clock.advance(video, 1, 300)
  assert.equal(video.currentTime, 0.4)
  clock.advance(video, 1, 1200)
  assert.equal(video.currentTime, 0.9)
  clock.advance(video, 0.95, 1300)
  assert.equal(video.playbackRate, 1)
})

test('stalled MediaSource discards unappended predictions and resumes on a contiguous keyframe', () => {
  const original = globalThis.window
  let openSource
  const appended = []
  const buffer = {
    updating: false,
    appendBuffer(data) {
      appended.push(data)
      this.updating = true
    },
    complete() {
      this.updating = false
      this.onupdateend()
    },
  }
  class MediaSource extends Blob {
    static isTypeSupported() {
      return true
    }
    constructor() {
      super()
      openSource = () => this.onsourceopen()
    }
    addSourceBuffer() {
      return buffer
    }
  }
  const video = {
    currentTime: 0,
    buffered: { length: 0 },
    play: async () => {},
    pause() {},
    removeAttribute() {},
    load() {},
  }
  globalThis.window = { MediaSource }
  let player
  try {
    player = playVideo(video, configuration(params), 480, 1080, 60, () => {}, assert.fail)
    const idr = Uint8Array.of(0, 0, 1, 0x65, 0x24)
    const delta = Uint8Array.of(0, 0, 1, 0x41, 0x22)
    player.push(idr, true, 0)
    openSource()
    buffer.complete()
    assert.equal(appended.length, 2)
    for (let i = 1; i <= 8; i++) assert.equal(player.push(delta, false, i * 16667), true)
    assert.equal(player.push(delta, false, 9 * 16667), false)
    assert.equal(player.push(idr, true, 1_000_000), true)
    buffer.complete()
    assert.equal(appended.length, 3)
    const { moof, mdat } = children(appended[2])
    assert.equal(children(children(moof).traf).tfdt.readBigUInt64BE(4), 16667n)
    assert.equal(mdat[4], 0x65)
    // The next updateend can commit several complete fragments. Preserve
    // all of their sample boundaries, order and contiguous decode times.
    for (let i = 1; i <= 5; i++) player.push(delta, false, 1_000_000 + i * 16667)
    buffer.complete()
    const parts = Buffer.from(appended[3])
    let offset = 0
    for (let i = 0; i < 4; i++) {
      const boxEnd = offset + parts.readUInt32BE(offset)
      const end = boxEnd + parts.readUInt32BE(boxEnd)
      const sample = children(parts.subarray(offset, end))
      assert.equal(children(children(sample.moof).traf).tfdt.readBigUInt64BE(4), BigInt((i + 2) * 16667))
      assert.equal(sample.mdat[4], 0x41)
      offset = end
    }
    assert.equal(offset, parts.length)
    buffer.complete()
    assert.equal(appended.length, 5)
    video.buffered = { length: 1, end: () => 0.6 }
    buffer.complete()
    assert(Math.abs(video.currentTime - 0.555) < 0.001)
    assert.equal(appended.length, 5)
  } finally {
    player?.close()
    if (original === undefined) delete globalThis.window
    else globalThis.window = original
  }
})

test('JPEG decoding drops queued frames on close and only paints the latest waiting frame', async (t) => {
  const sockets = [],
    drawn = [],
    released = [],
    pending = []
  const callbacks = {
    rate: { received() {} },
    draw: (image) => drawn.push(image.id),
    unavailable: assert.fail,
    reconnect: assert.fail,
  }
  const options = { jpeg: true, fps: 60, size: 0 }
  class Socket {
    static OPEN = 1
    readyState = Socket.OPEN
    acks = []
    send(data) {
      this.acks.push(data)
    }
    constructor() {
      sockets.push(this)
    }
    close() {
      this.closed = true
    }
    receive(size) {
      this.onmessage({ data: new ArrayBuffer(size) })
    }
  }
  t.mock.property(globalThis, 'WebSocket', Socket)
  globalThis.location = { host: 'remote.invalid' }
  // Give each synthetic packet a distinct length so the selected frame is observable.
  let paint
  globalThis.requestAnimationFrame = (f) => {
    paint = f
    return 0
  }
  globalThis.cancelAnimationFrame = () => {
    paint = undefined
  }
  globalThis.createImageBitmap = (blob) =>
    new Promise((resolve) => {
      const id = blob.size
      pending.push(() => resolve({ id, close: () => released.push(id) }))
    })
  t.after(() => {
    delete globalThis.location
    delete globalThis.createImageBitmap
    delete globalThis.requestAnimationFrame
    delete globalThis.cancelAnimationFrame
  })

  const old = openStream(options, callbacks)
  t.after(() => old.close())
  sockets[0].receive(20)
  sockets[0].receive(21)
  old.close()
  assert.equal(sockets[0].closed, true)
  assert.equal(sockets[0].onmessage, null)
  const active = openStream(options, callbacks)
  t.after(() => active.close())
  sockets[1].receive(30)
  sockets[1].receive(31)
  sockets[1].receive(32)
  pending[0]()
  await Promise.resolve()
  assert.deepEqual(drawn, [])
  assert.deepEqual(released, [20])
  assert.equal(pending.length, 2)
  pending[1]()
  await Promise.resolve()
  sockets[1].receive(33)
  assert.equal(pending.length, 2)
  assert.deepEqual(sockets[1].acks, [])
  paint()
  assert.deepEqual(sockets[1].acks, ['paint:1'])
  pending[2]()
  await Promise.resolve()
  assert.equal(pending.length, 3)
  assert.deepEqual(drawn, [30, 33])
  assert.deepEqual(released, [20, 30, 33])
  paint()
  assert.deepEqual(sockets[1].acks, ['paint:1', 'paint:4'])
  sockets[1].receive(34)
  pending[3]()
  await Promise.resolve()
  sockets[1].receive(35)
  active.close()
  assert.equal(paint, undefined)
  assert.equal(pending.length, 4)
  assert.deepEqual(sockets[1].acks, ['paint:1', 'paint:4'])
})

test('AdaptiveFramePacer adapts to 120Hz vsync cadence, absorbs drift and avoids jitter cliffs', () => {
  let now = 0,
    next = 0
  const callbacks = new Map(),
    drawn = []
  const pacer = new AdaptiveFramePacer(
    (frame) => drawn.push([frame.timestamp, now]),
    () => {},
    {
      fps: 60,
      now: () => now,
      request: (cb) => {
        const id = next++
        callbacks.set(id, cb)
        return id
      },
      cancel: (id) => callbacks.delete(id),
    },
  )
  const tick = (at) => {
    now = at
    const current = [...callbacks.values()]
    callbacks.clear()
    current.forEach((cb) => cb(now))
  }
  // Teach 120Hz (8.33ms) display cadence over a few ticks.
  pacer.push({ timestamp: 0 })
  tick(0)
  pacer.push({ timestamp: 16667 })
  tick(8.33)
  assert.equal(drawn.length, 1)
  tick(16.67)
  assert.equal(drawn.length, 2)
  pacer.push({ timestamp: 33334 })
  tick(25)
  assert.equal(drawn.length, 2)
  tick(33.33)
  assert.equal(drawn.length, 3)
  assert(pacer.vsyncMs < 12, 'expected learned vsync interval near 8.33 ms')
  // A slight arrival jitter (~7ms) must not delay a frame that is already due.
  now = 57
  pacer.push({ timestamp: 50001 })
  tick(58)
  assert.equal(drawn.at(-1)[0], 50001)
  pacer.reset()
})

test('FramePacer aligns bursts and startup merges to requestAnimationFrame when available', () => {
  let now = 0,
    next = 0
  const callbacks = new Map(),
    drawn = [],
    released = []
  const pacer = new FramePacer((frame) => drawn.push([frame.timestamp, now]), 16, true, 60, {
    now: () => now,
    request: (cb) => {
      const id = next++
      callbacks.set(id, cb)
      return id
    },
    cancel: (id) => callbacks.delete(id),
  })
  const push = (pts) => pacer.push({ timestamp: pts, close: () => released.push(pts) }, pts)
  const tick = (at) => {
    now = at
    const current = [...callbacks.values()]
    callbacks.clear()
    current.forEach((cb) => cb(now))
  }
  assert.equal(push(0), false)
  assert.equal(push(16667), true)
  assert.equal(drawn.length, 0)
  tick(16)
  assert.deepEqual(drawn, [[16667, 16]])
  now = 18
  assert.equal(push(33334), false)
  assert.equal(push(50001), true)
  tick(32)
  assert.deepEqual(drawn, [
    [16667, 16],
    [50001, 32],
  ])
  pacer.reset()
  assert.deepEqual(released, [0, 16667, 33334, 50001])
})

test('NativeLiveClock resets playbackRate after seeks, skips buffer gaps and cools down on WebKit', () => {
  const webkitClock = new NativeLiveClock(60, 'webkit')
  const video = { currentTime: 0, playbackRate: 1.1, seeking: false }
  webkitClock.advance(video, 0.5, 0, 0)
  assert.equal(video.currentTime, 0.44)
  assert.equal(video.playbackRate, 1)
  // Desktop WebKit throttles hard seeks for 500 ms to avoid VideoToolbox flushes.
  webkitClock.advance(video, 0.9, 200, 0)
  assert.equal(video.currentTime, 0.44)
  assert.equal(video.playbackRate, 1.1)
  webkitClock.advance(video, 0.9, 550, 0)
  assert(Math.abs(video.currentTime - 0.84) < 1e-9)
  assert.equal(video.playbackRate, 1)
  // A leading discontinuity gap jumps straight into the buffered range.
  video.currentTime = 0.2
  webkitClock.advance(video, 1.5, 600, 1.2)
  assert(Math.abs(video.currentTime - 1.44) < 1e-9)
  assert.equal(video.playbackRate, 1)
})

test('playVideo recovers from QuotaExceededError by pruning buffered history and retrying', () => {
  const original = globalThis.window
  let openSource
  const removed = []
  const appended = []
  let failOnce = true
  const buffer = {
    updating: false,
    remove(start, end) {
      removed.push([start, end])
      this.updating = true
    },
    appendBuffer(data) {
      if (failOnce && appended.length >= 1) {
        failOnce = false
        const err = new Error('quota')
        err.name = 'QuotaExceededError'
        throw err
      }
      appended.push(data)
      this.updating = true
    },
    complete() {
      this.updating = false
      this.onupdateend()
    },
  }
  class MediaSource extends Blob {
    static isTypeSupported() {
      return true
    }
    constructor() {
      super()
      openSource = () => this.onsourceopen()
    }
    addSourceBuffer() {
      return buffer
    }
  }
  const video = {
    currentTime: 3,
    buffered: { length: 1, start: () => 0, end: () => 3.05 },
    play: async () => {},
    pause() {},
    removeAttribute() {},
    load() {},
  }
  globalThis.window = { MediaSource }
  let player
  try {
    player = playVideo(video, configuration(params), 480, 1080, 60, () => {}, assert.fail, 'webkit')
    const idr = Uint8Array.of(0, 0, 1, 0x65, 0x24)
    player.push(idr, true, 0)
    openSource()
    buffer.complete()
    assert.deepEqual(removed, [[0, 2.5]])
    assert.equal(appended.length, 1)
    buffer.complete()
    assert.equal(appended.length, 2)
  } finally {
    player?.close()
    if (original === undefined) delete globalThis.window
    else globalThis.window = original
  }
})

test('platformProfile identifies WebKit, Apple mobile, Chromium, Firefox and Android accurately', () => {
  assert.deepEqual(
    platformProfile({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
      platform: 'MacIntel',
      maxTouchPoints: 0,
    }),
    { appleMobile: false, webkit: true, mobile: false },
  )
  assert.deepEqual(
    platformProfile({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
      platform: 'MacIntel',
      maxTouchPoints: 5,
    }),
    { appleMobile: true, webkit: true, mobile: true },
  )
  assert.deepEqual(
    platformProfile({
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0',
      platform: 'Win32',
      maxTouchPoints: 0,
    }),
    { appleMobile: false, webkit: false, mobile: false },
  )
  assert.deepEqual(
    platformProfile({
      userAgent:
        'Mozilla/5.0 (Linux; Android 15; Pixel) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
      platform: 'Linux armv8l',
      maxTouchPoints: 5,
    }),
    { appleMobile: false, webkit: false, mobile: true },
  )
})

test('resolveDecoderConfig caches VideoDecoder.isConfigSupported and falls back across acceleration tiers', async (t) => {
  clearDecoderConfigCache()
  const calls = []
  const original = globalThis.VideoDecoder
  globalThis.VideoDecoder = class {
    static async isConfigSupported(cfg) {
      calls.push(cfg.hardwareAcceleration)
      return { supported: cfg.hardwareAcceleration === 'no-preference' }
    }
  }
  t.after(() => {
    clearDecoderConfigCache()
    if (original === undefined) delete globalThis.VideoDecoder
    else globalThis.VideoDecoder = original
  })
  const base = { codec: 'avc1.640029', codedWidth: 1080, codedHeight: 2400, optimizeForLatency: true }
  const first = await resolveDecoderConfig(base, 'prefer-hardware')
  assert.equal(first.supported, true)
  assert.equal(first.hardwareAcceleration, 'no-preference')
  assert.deepEqual(calls, ['prefer-hardware', 'no-preference'])
  const second = await resolveDecoderConfig(base, 'prefer-hardware')
  assert.equal(second.hardwareAcceleration, 'no-preference')
  assert.equal(calls.length, 2)
})
