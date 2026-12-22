import { strict as assert } from 'node:assert'
import test from 'node:test'
import { audioCodecs, audioQueue, pcmBuffer } from '../remote/audio.mjs'

test('choose only browser-supported sound codecs and fall back to PCM without a decoder', async () => {
  assert.deepEqual(await audioCodecs(), ['raw'])
  const decoder = (match) => ({
    async isConfigSupported({ codec, sampleRate, numberOfChannels }) {
      assert.equal(sampleRate, 48000)
      assert.equal(numberOfChannels, 2)
      if (match && codec !== match) throw Error()
      return { supported: true }
    },
  })
  assert.deepEqual(await audioCodecs(decoder()), ['opus', 'aac', 'raw'])
  assert.deepEqual(await audioCodecs(decoder('mp4a.40.2')), ['aac', 'raw'])
})

test('PCM16LE preserves stereo signs, frame count and buffer offsets', () => {
  const context = {
    createBuffer(channels, frames, sampleRate) {
      assert.deepEqual([channels, frames, sampleRate], [2, 2, 48000])
      const data = [new Float32Array(frames), new Float32Array(frames)]
      return { getChannelData: (i) => data[i] }
    },
  }
  const packet = new Uint8Array([0, 1, 0, 128, 255, 127, 0, 64, 0, 192, 37])
  const buffer = pcmBuffer(context, packet.subarray(2, 10))
  assert.deepEqual([...buffer.getChannelData(0)], [-1, 0.5])
  assert.deepEqual([...buffer.getChannelData(1)], [32767 / 32768, -0.5])
  assert.throws(() => pcmBuffer(context, packet))
  assert.throws(() => pcmBuffer(context, new Uint8Array()))
})

test('audio skips late bursts, bounds its queue and plays past a static video frame', () => {
  const events = []
  const context = {
    currentTime: 1,
    createBufferSource() {
      const src = {
        connect() {},
        disconnect() {},
        start(at) {
          this.at = at
          events.push(this)
        },
        stop() {
          this.stopped = true
        },
      }
      return src
    },
  }
  const queue = audioQueue(context)
  queue.video(1e6)
  const buffer = { duration: 0.02 }
  queue.play(buffer, 800000)
  assert.equal(events.length, 0)
  queue.play(buffer, 1080000)
  queue.play(buffer, 1100000)
  assert.equal(events[0].at, 1.08)
  assert.equal(events[1].at, 1.1)
  context.currentTime = 2
  queue.play(buffer, 1e6)
  assert.equal(events[2].at, 2.046)
  for (let i = 0; i < 140; i++) queue.play(buffer, 2e6 + i * 20000)
  assert(events.slice(0, -10).every((e) => e.stopped))
  assert(events.at(-1).at <= 2.18)
  queue.clear()
  assert(events.every((e) => e.stopped))
  // A persistent A/V timestamp offset must not suppress audio forever.
  queue.video(2e6)
  assert.equal(queue.play(buffer, 1.8e6), false)
  context.currentTime = 2.14
  queue.video(2.14e6)
  assert.equal(queue.play(buffer, 1.94e6), true)
  assert(events.at(-1).at >= context.currentTime)
  queue.clear()
})
