import test from 'node:test'
import { hevcFixture } from './hevc-fixture.mjs'
import { selectedRtt } from '../remote/rtc.mjs'
import {
  presentedFrames,
  displayedFrames,
  formatBandwidth,
  targetMbps,
  streamSummary,
  linkStats,
  packetLoss,
} from '../remote/display.mjs'
import assert from 'node:assert/strict'
import { configuration, initialization, fragment, playVideo } from '../remote/mse.mjs'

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

test('video loss uses recent RTP deltas and ignores idle, unavailable and restarted counters', () => {
  const a = { id: 'in', ssrc: 4, packetsReceived: 2000, packetsLost: 90, timestamp: 30 }
  const b = { ...a, packetsReceived: 2095, packetsLost: 95, timestamp: 1030 }
  assert.equal(packetLoss(a, b), 5)
  assert.equal(packetLoss(a, { ...b, packetsLost: 89 }), 0)
  assert.equal(packetLoss(a, { ...b, packetsReceived: 2000 }), 100)
  assert.equal(packetLoss(undefined, b), undefined)
  for (const change of [
    { ssrc: 7 },
    { id: 'new' },
    { timestamp: 20 },
    { packetsLost: undefined },
    { packetsLost: null },
    { packetsReceived: 5 },
    { packetsReceived: 2000, packetsLost: 90 },
  ])
    assert.equal(packetLoss(a, { ...b, ...change }), undefined)
})

test('ICE RTT follows the selected pair and never guesses between nominated routes', () => {
  const pair = {
    type: 'candidate-pair',
    state: 'succeeded',
    nominated: true,
    currentRoundTripTime: 0.06,
  }
  const reports = new Map([['one', pair]])
  assert.equal(selectedRtt(reports), 0.06)
  reports.set('two', { ...pair, currentRoundTripTime: 0.1 })
  assert.equal(selectedRtt(reports), undefined)
  reports.set('transport', { type: 'transport', selectedCandidatePairId: 'two' })
  assert.equal(selectedRtt(reports, 'transport'), 0.1)
  reports.get('two').state = 'failed'
  assert.equal(selectedRtt(reports), undefined)
})

test('the live link indicator distinguishes ICE, control RTT, idle loss and direct fallback', () => {
  const [path, transport, delay, loss, details] = Array.from({ length: 5 }, () => ({}))
  const hud = linkStats(path, transport, delay, loss, details)
  hud.route('WebRTC')
  assert.equal(transport.textContent, '…')
  hud.route('WebRTC', 'tcp')
  hud.timing(49)
  hud.render(performance.now())
  assert.equal(delay.textContent, '49 ms')
  assert.match(details.textContent, /控制/)
  const a = { id: 'r', ssrc: 1, packetsReceived: 89, packetsLost: 1, timestamp: 1000 }
  hud.receiver(a, 0.079)
  hud.render(performance.now())
  assert.equal(delay.textContent, '79 ms')
  assert.equal(loss.textContent, '丢包 —')
  hud.receiver({ ...a, packetsReceived: 188, packetsLost: 2, timestamp: 2000 })
  hud.render(performance.now())
  assert.equal(loss.textContent, '丢包 1%')
  hud.render(performance.now())
  assert.equal(loss.textContent, '丢包 —')
  hud.route('WebRTC', 'udp')
  assert.equal(transport.textContent, 'UDP')
  assert.equal(delay.textContent, '49 ms')
  hud.reset()
  hud.route('直传', 'tcp')
  assert.equal(delay.textContent, '— ms')
  hud.timing(0)
  hud.render(performance.now())
  assert.equal(delay.textContent, '<1 ms')
  assert.equal(loss.textContent, '丢包 —')
  hud.render(performance.now() + 4100)
  assert.equal(delay.textContent, '— ms')
  assert.equal(path.textContent, '直传')
  assert.equal(transport.textContent, 'TCP')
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
  assert.equal(streamSummary('h265', 1072, 2400, 0, 60, 8), 'H.265 · 1072 × 2400 · 目标 8 Mbps')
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
    video.buffered = { length: 1, end: () => 0.6 }
    buffer.complete()
    assert(Math.abs(video.currentTime - 0.555) < 0.001)
    assert.equal(appended.length, 3)
  } finally {
    player?.close()
    if (original === undefined) delete globalThis.window
    else globalThis.window = original
  }
})
