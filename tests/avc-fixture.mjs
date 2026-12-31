// Encode a synthetic color sweep locally. Both the desktop IPC and remote
// WebSocket tests replay these scrcpy records through the real MSE player.
export async function avcFixture(page) {
  return page.evaluate(async () => {
    const { VideoEncoder, VideoFrame, OffscreenCanvas, MediaSource } = globalThis
    const config = {
      codec: 'avc1.42001f',
      width: 128,
      height: 256,
      framerate: 30,
      bitrate: 160000,
      latencyMode: 'realtime',
      avc: { format: 'annexb' },
    }
    if (!VideoEncoder || !MediaSource || !(await VideoEncoder.isConfigSupported(config)).supported)
      return null
    const packets = []
    const { width, height } = config
    const send = (flags, data = new Uint8Array(), timestamp = 0) => {
      const raw = new Uint8Array(12 + data.length)
      const view = new DataView(raw.buffer)
      view.setBigUint64(0, BigInt(timestamp))
      raw[0] = flags
      if (flags === 0x80) {
        view.setUint32(4, width)
        view.setUint32(8, height)
      }
      raw.set(data, 12)
      if (!(flags & 0x80)) view.setUint32(8, data.length)
      packets.push([...raw])
    }
    const canvas = new OffscreenCanvas(width, height)
    const context = canvas.getContext('2d')
    let failed
    const encoder = new VideoEncoder({
      output(chunk) {
        const data = new Uint8Array(chunk.byteLength)
        chunk.copyTo(data)
        // scrcpy sends the parameter sets separately. Including the first IDR
        // in the config would prepend an extra picture to every keyframe.
        let start = 0
        if (chunk.type === 'key') {
          const idr = data.findIndex(
            (b, i) => (b & 31) === 5 && data[i - 1] === 1 && data[i - 2] === 0 && data[i - 3] === 0,
          )
          if (idr < 0) throw new Error('Missing Annex B IDR in H.264 fixture')
          start = idr - (data[idr - 4] === 0 ? 4 : 3)
          if (chunk.timestamp === 0) send(0x40, data.subarray(0, start))
        }
        send(chunk.type === 'key' ? 0x20 : 0, data.subarray(start), chunk.timestamp)
      },
      error(e) {
        failed = e
      },
    })
    encoder.configure(config)
    send(0x80)
    for (let i = 0; i < 12; i++) {
      context.fillStyle = 'rgb(30,160,' + i * 12 + ')'
      context.fillRect(0, 0, width, height)
      const frame = new VideoFrame(canvas, { timestamp: i * 33333 })
      encoder.encode(frame, { keyFrame: i % 4 === 0 })
      frame.close()
    }
    await encoder.flush()
    encoder.close()
    if (failed) throw failed
    return packets
  })
}
