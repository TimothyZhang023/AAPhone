import test from 'node:test'
import { hevcFixture } from './hevc-fixture.mjs'
import { formatBandwidth, targetMbps, streamSummary } from '../remote/display.mjs'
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
test('manual bandwidth targets stay fixed across size and FPS changes', () => {
  for (const [size, base] of [
    [0, 16],
    [1920, 12],
    [1600, 9],
    [1080, 6],
    [720, 3],
  ]) {
    for (const fps of [15, 30, 60]) {
      assert.equal(targetMbps(size, fps), base * (fps === 60 ? 1.5 : 1))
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
