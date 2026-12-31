import { presentedFrames } from './display.mjs'
import { t } from './i18n.mjs'

// Only the selected ICE pair describes the media route. A browser may
// also expose succeeded pairs it is not currently using.
export function selectedRtt(reports, transportId) {
  let selected = reports.get?.(transportId)?.selectedCandidatePairId
  let nominated
  for (const item of reports.values()) {
    if (item.type === 'transport' && !selected) selected = item.selectedCandidatePairId
    if (item.type === 'candidate-pair' && item.state === 'succeeded' && item.nominated) {
      if (nominated) nominated = null
      else if (nominated === undefined) nominated = item
    }
  }
  const pair = selected ? reports.get?.(selected) : nominated
  if (pair?.state === 'succeeded') return pair.currentRoundTripTime
}

// Use the negotiated receiver's own counters. The sender still uses RTCP
// if getStats is unavailable. Only TCP needs periodic delivery feedback:
// retransmission can hide a growing queue from RTP loss reports.
function watchReceiver(receiver, pc, socket, automatic, measure, tcp, stats) {
  let last,
    timer,
    stopped = false,
    lastUpdate = -Infinity,
    fullReport = -Infinity,
    sent = -Infinity
  async function poll() {
    let full = false
    try {
      // Reuse a regular poll for ICE. Some Safari receivers only include
      // the candidate pair in peer statistics, not receiver statistics.
      full = !!pc.getStats && performance.now() - fullReport >= 1000
      if (full) fullReport = performance.now()
      let reports
      if (full && receiver !== pc) {
        try {
          reports = await pc.getStats()
        } catch {
          // Missing ICE telemetry must not interrupt TCP delivery feedback.
          if (stopped) return
          full = false
        }
      }
      reports ??= await receiver.getStats()
      if (stopped) return
      let video = false
      for (const sample of reports.values()) {
        if (sample.type !== 'inbound-rtp' || sample.kind === 'audio') continue
        stats(sample, full || receiver === pc ? selectedRtt(reports, sample.transportId) : undefined)
        if (!Number.isSafeInteger(sample.bytesReceived) || sample.bytesReceived < 0) continue
        video = true
        const old = last
        last = sample
        const same = old && old.ssrc === sample.ssrc
        const bytes = sample.bytesReceived - (same ? old.bytesReceived : 0)
        if (bytes > 0) lastUpdate = performance.now()
        measure(Math.max(0, bytes))
        if (socket.readyState !== WebSocket.OPEN) continue
        if (tcp()) {
          if (bytes > 0) socket.send('rtc-rx:' + sample.bytesReceived)
          continue
        }
        if (!automatic || !same) continue
        const ms = sample.timestamp - old.timestamp
        const lost = sample.packetsLost - old.packetsLost
        const received = sample.packetsReceived - old.packetsReceived
        const kbps = Math.round((bytes * 8) / ms)
        if (
          ms >= 100 &&
          ms < 600 &&
          received + lost >= 32 &&
          lost >= 8 &&
          lost > received / 8 &&
          kbps > 0 &&
          kbps <= 100000 &&
          sample.timestamp - sent >= 1000
        ) {
          socket.send('rtc-loss:' + kbps)
          sent = sample.timestamp
        }
      }
      if (!video && last) {
        measure()
        stats()
      }
    } catch {
      if (stopped) return
      // Some receivers expose getStats but implement it only on the peer.
      if (!full && pc.getStats) receiver = pc
      measure()
      stats()
    }
    // A paused encoder produces no new packets. Reduce stats polling too.
    const quiet = performance.now() - lastUpdate > 500
    if (!stopped) timer = setTimeout(poll, quiet ? 250 : tcp() ? 46 : automatic ? 160 : 250)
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

// Only report current session's reflexive UDP candidate addresses and ports.
// Never retain or display ICE credentials or raw SDP.
export function reflexiveCandidates(sdp) {
  return [
    ...new Set(
      (sdp || '').split(/\r?\n/).flatMap((line) => {
        const fields = line.trim().split(/\s+/)
        if (
          !fields[0]?.startsWith('a=candidate:') ||
          fields[2]?.toLowerCase() !== 'udp' ||
          fields[6] !== 'typ' ||
          fields[7] !== 'srflx' ||
          !/^[0-9a-f:.]+$/i.test(fields[4] || '') ||
          !/^\d{1,5}$/.test(fields[5] || '')
        )
          return []
        return [fields[4] + ':' + fields[5]]
      }),
    ),
  ].slice(0, 4)
}

// Receive-only. Signalling uses the authenticated WebSocket. Only explicit
// public UDP mode uses the selected domestic STUN services; no TURN or media capture.
export function receiveRtc(
  video,
  socket,
  {
    hevc,
    automatic,
    publicUdp = false,
    present,
    fail,
    unreachable,
    received,
    stats,
    diagnostic = () => {},
  },
) {
  const pc = new RTCPeerConnection({
    iceServers: publicUdp
      ? [
          {
            urls: [
              'stun:stun.chat.bilibili.com:3478',
              'stun:stun.douyucdn.cn:18000',
              'stun:stun.hitv.com:3478',
              'stun:stun.miwifi.com:3478',
            ],
          },
        ]
      : [],
    bundlePolicy: 'max-bundle',
  })
  const note = (line) => {
    if (publicUdp) diagnostic(line)
  }
  note('Browser: PeerConnection created')
  if (publicUdp)
    pc.onicecandidateerror = (event) =>
      note('Browser STUN error: ' + event.errorCode + ' ' + (event.url || ''))
  let statsTimer
  async function iceCounters() {
    if (closed || !pc.getStats) return
    try {
      const reports = await pc.getStats()
      if (closed) return
      const pairs = [...reports.values()].filter((r) => r.type === 'candidate-pair')
      const sum = (key) => pairs.reduce((n, pair) => n + (Number.isFinite(pair[key]) ? pair[key] : 0), 0)
      note(
        'Browser ICE counters: pairs=' +
          pairs.length +
          ' req-tx=' +
          sum('requestsSent') +
          ' req-rx=' +
          sum('requestsReceived') +
          ' resp-tx=' +
          sum('responsesSent') +
          ' resp-rx=' +
          sum('responsesReceived'),
      )
    } catch {
      /* unsupported stats */
    }
    if (!closed && ['new', 'checking'].includes(pc.iceConnectionState))
      statsTimer = setTimeout(iceCounters, 700)
  }
  let firstShown = false
  let closed = false,
    answered = false,
    tcp = false
  let callback, disconnected, checking, incoming, stopWatching, firstFrame, finishGather
  const error = (reason) => {
    if (!closed) fail(reason)
  }
  const countFrames = presentedFrames(video)
  function shown(metadata) {
    if (!closed && video.videoWidth && video.videoHeight) {
      if (!firstShown) {
        firstShown = true
        note('Video: first frame received')
      }
      clearTimeout(checking)
      clearTimeout(firstFrame)
      video.onloadeddata = null
      present(video.videoWidth, video.videoHeight, countFrames(metadata))
    }
  }
  function frame(_, metadata) {
    if (closed) return
    shown(metadata)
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
    const source = receiver.getStats ? receiver : pc
    if (source.getStats)
      stopWatching = watchReceiver(source, pc, socket, automatic, received, () => tcp, stats)
    video.muted = true
    video.playsInline = true
    // A hidden video may never receive a presentation callback on iOS.
    // loadeddata also covers a static first frame before animation starts.
    video.hidden = false
    video.srcObject = new MediaStream([track])
    if (typeof video.requestVideoFrameCallback === 'function') {
      // Avoid double-counting the initial frame in FPS. Keep loadeddata as
      // a fallback if the compositor never schedules that first callback.
      video.onloadeddata = () => {
        firstFrame = setTimeout(shown, 100)
      }
      callback = video.requestVideoFrameCallback(frame)
    } else video.onloadeddata = video.ontimeupdate = video.onresize = shown
    track.onended = () => error(t('WebRTC video track stopped'))
    video.play().catch(() => error(t('Browser cannot play WebRTC video')))
  }
  pc.oniceconnectionstatechange = () => {
    if (closed) return
    clearTimeout(disconnected)
    note('Browser ICE: ' + pc.iceConnectionState)
    if (['connected', 'completed'].includes(pc.iceConnectionState)) clearTimeout(checking)
    if (pc.iceConnectionState === 'failed') unreachable()
    if (pc.iceConnectionState === 'disconnected')
      disconnected = setTimeout(() => error(t('WebRTC connection interrupted')), 4000)
  }
  async function offer() {
    pc.addTransceiver('video', { direction: 'recvonly' })
    const description = await pc.createOffer()
    if (closed) return
    const expected = hevc ? / H265\/90000/i : / H264\/90000/i
    if (!expected.test(description.sdp))
      return error(t('WebRTC codec unavailable') + ' ' + (hevc ? 'H.265' : 'H.264'))
    await pc.setLocalDescription(description)
    if (publicUdp && pc.iceGatheringState !== 'complete') {
      await new Promise((resolve) => {
        const completed = () => {
          if (pc.iceGatheringState === 'complete') finishGather?.()
        }
        const timer = setTimeout(() => finishGather?.(), 2800)
        finishGather = () => {
          clearTimeout(timer)
          pc.removeEventListener('icegatheringstatechange', completed)
          finishGather = undefined
          resolve()
        }
        pc.addEventListener('icegatheringstatechange', completed)
        completed()
      })
    }
    if (closed || socket.readyState !== WebSocket.OPEN) return
    const sdp = publicUdp ? pc.localDescription?.sdp : description.sdp
    if (publicUdp) {
      const candidates = reflexiveCandidates(sdp)
      note('Browser STUN (' + pc.iceGatheringState + '): ' + (candidates.join(', ') || 'none'))
      if (!candidates.length) return unreachable(t('No browser UDP STUN candidate'))
      note('SDP: offer sent')
    }
    if (!sdp) return unreachable()
    socket.send(sdp)
  }
  socket.onopen = () => {
    note('WSS: connected')
    void offer().catch(() => error(t('Browser cannot start WebRTC')))
  }
  return {
    transport(path) {
      tcp = path === 'tcp'
    },
    answer(sdp) {
      if (closed || answered) return
      answered = true
      note('Server STUN: ' + (reflexiveCandidates(sdp).join(', ') || 'none'))
      note('SDP: answer received')
      if (publicUdp) statsTimer = setTimeout(iceCounters, 500)
      // Bound the connectivity check only. Low frame rates after a successful
      // handshake, including a completely still phone, are not a timeout.
      checking = setTimeout(
        () => {
          if (!closed && ['new', 'checking'].includes(pc.iceConnectionState)) {
            note('Browser ICE: timed out (' + pc.iceConnectionState + ')')
            unreachable()
          }
        },
        publicUdp ? 6500 : 4800,
      )
      pc.setRemoteDescription({ type: 'answer', sdp }).catch(() => error(t('WebRTC negotiation failed')))
    },
    close() {
      if (closed) return
      closed = true
      stopWatching?.()
      clearTimeout(statsTimer)
      finishGather?.()
      clearTimeout(disconnected)
      clearTimeout(checking)
      clearTimeout(firstFrame)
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
