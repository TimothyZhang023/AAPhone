// Use the negotiated receiver's own counters. The sender still uses RTCP
// if getStats is unavailable. Send only a rare congestion hint, never pixels.
function watchLoss(receiver, socket) {
  let last,
    timer,
    stopped = false,
    sent = -Infinity
  async function poll() {
    try {
      const reports = await receiver.getStats()
      if (stopped) return
      for (const sample of reports.values()) {
        if (sample.type !== 'inbound-rtp' || sample.kind === 'audio') continue
        const old = last
        last = sample
        if (!old || old.ssrc !== sample.ssrc) continue
        const ms = sample.timestamp - old.timestamp
        const lost = sample.packetsLost - old.packetsLost
        const received = sample.packetsReceived - old.packetsReceived
        const kbps = Math.round(((sample.bytesReceived - old.bytesReceived) * 8) / ms)
        if (
          ms >= 100 &&
          ms < 600 &&
          lost >= 8 &&
          lost > received / 8 &&
          kbps > 0 &&
          kbps <= 100000 &&
          sample.timestamp - sent >= 1000 &&
          socket.readyState === WebSocket.OPEN
        ) {
          socket.send('rtc-loss:' + kbps)
          sent = sample.timestamp
        }
      }
    } catch {
      return
    }
    if (!stopped) timer = setTimeout(poll, 160)
  }
  void poll()
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}

export function offersHevc() {
  try {
    if (typeof RTCPeerConnection !== 'function') return false
    return !!globalThis.RTCRtpReceiver?.getCapabilities?.('video')?.codecs.some((c) => {
      const profile = /(?:^|;)\s*profile-id=(\d+)/i.exec(c.sdpFmtpLine || '')
      return c.mimeType.toLowerCase() === 'video/h265' && (!profile || profile[1] === '1')
    })
  } catch {
    return false
  }
}

// Receive-only. The only signalling connection is the site's authenticated
// WebSocket. No microphone, camera, external ICE service or TURN account.
export function receiveRtc(video, socket, { hevc, automatic, present, fail }) {
  const pc = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' })
  let closed = false,
    answered = false
  let callback, disconnected, incoming, stopWatching
  const error = (reason) => {
    if (!closed) fail(reason)
  }
  function shown() {
    if (!closed && video.videoWidth && video.videoHeight) present(video.videoWidth, video.videoHeight)
  }
  function frame() {
    if (closed) return
    shown()
    callback = video.requestVideoFrameCallback(frame)
  }
  pc.ontrack = ({ track, receiver }) => {
    if (closed || track.kind !== 'video') return
    // A target is a hint to the jitter buffer. Older Safari versions may
    // not expose it, even when their H.264 receiver works.
    try {
      if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = 0
    } catch {
      // Keep the browser's buffer policy.
    }
    incoming = track
    if (automatic && receiver.getStats) stopWatching = watchLoss(receiver, socket)
    video.muted = true
    video.playsInline = true
    // A hidden video may never receive a presentation callback on iOS.
    // loadeddata also covers a static first frame before animation starts.
    video.hidden = false
    video.onloadeddata = shown
    video.srcObject = new MediaStream([track])
    if (typeof video.requestVideoFrameCallback === 'function')
      callback = video.requestVideoFrameCallback(frame)
    else video.ontimeupdate = video.onresize = shown
    track.onended = () => error('WebRTC 视频轨已停止')
    video.play().catch(() => error('浏览器无法播放 WebRTC 视频'))
  }
  pc.oniceconnectionstatechange = () => {
    clearTimeout(disconnected)
    if (pc.iceConnectionState === 'failed') error('WebRTC 无法建立局域网 UDP 连接')
    if (pc.iceConnectionState === 'disconnected')
      disconnected = setTimeout(() => error('WebRTC 连接中断'), 4000)
  }
  async function offer() {
    pc.addTransceiver('video', { direction: 'recvonly' })
    const description = await pc.createOffer()
    if (closed) return
    const expected = hevc ? / H265\/90000/i : / H264\/90000/i
    if (!expected.test(description.sdp))
      return error('此浏览器未提供 WebRTC ' + (hevc ? 'H.265' : 'H.264') + ' 解码')
    await pc.setLocalDescription(description)
    if (!closed && socket.readyState === WebSocket.OPEN) socket.send(description.sdp)
  }
  socket.onopen = () => void offer().catch(() => error('此浏览器无法启动 WebRTC'))
  return {
    answer(sdp) {
      if (closed || answered) return
      answered = true
      pc.setRemoteDescription({ type: 'answer', sdp }).catch(() => error('WebRTC 协商失败'))
    },
    close() {
      if (closed) return
      closed = true
      stopWatching?.()
      clearTimeout(disconnected)
      socket.onopen = pc.ontrack = pc.oniceconnectionstatechange = null
      if (callback !== undefined) video.cancelVideoFrameCallback(callback)
      video.onloadeddata = video.ontimeupdate = video.onresize = null
      if (incoming) {
        incoming.onended = null
        incoming.stop()
      }
      video.pause()
      video.srcObject = null
      video.hidden = true
      pc.close()
    },
  }
}
