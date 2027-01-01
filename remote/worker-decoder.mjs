import { AdaptiveFramePacer, supportsOffscreenCanvas } from './mse.mjs'

export { AdaptiveFramePacer }

// The worker owns compressed dependencies and, when supported, both VSync
// pacing and presentation:
//   Tier 1: OffscreenCanvas in Worker (zero VideoFrame cross-thread transfer, DPR-capped)
//   Tier 2: Transferable VideoFrame -> main-thread AdaptiveFramePacer (universal fallback)
// Note: WebKit's VideoTrackGenerator freezes <video> on sparse/jumping scrcpy
// timestamps after idle gaps, so presentation stays on OffscreenCanvas / canvas.
export class WorkerDecoder {
  constructor({
    codec,
    width,
    height,
    fps,
    config,
    hardwareAcceleration = 'prefer-hardware',
    surfaceHost,
    surfaceBefore,
    maxEdge = 0,
    paint,
    onPresented,
    onMode,
    onSample,
    resync,
    fail,
  }) {
    this.pendingCount = 0
    this.pendingBytes = 0
    this.maxPending = Math.max(16, fps)
    this.mode = 'transfer'
    this.hardwareAcceleration = hardwareAcceleration
    this.onPresented = onPresented
    this.onMode = onMode
    this.onSample = onSample
    this.fail = fail
    this.surface = undefined
    this.surfaceShown = false

    let offscreen
    if (surfaceHost && supportsOffscreenCanvas()) {
      try {
        const canvas = document.createElement('canvas')
        canvas.className = 'offscreen-display'
        canvas.setAttribute('aria-hidden', 'true')
        canvas.hidden = true
        if (surfaceBefore && surfaceBefore.parentNode === surfaceHost) {
          surfaceHost.insertBefore(canvas, surfaceBefore)
        } else {
          surfaceHost.appendChild(canvas)
        }
        offscreen = canvas.transferControlToOffscreen()
        this.surface = canvas
      } catch {
        this.surface?.remove()
        this.surface = undefined
        offscreen = undefined
      }
    }

    this.worker = new Worker(new URL('./decoder-worker.mjs', import.meta.url), { type: 'module' })
    this.worker.onerror = () => this.handleFail()
    this.worker.onmessageerror = () => this.handleFail()
    this.pacer = new AdaptiveFramePacer(
      (frame) => {
        try {
          paint?.(frame)
        } catch {
          this.handleFail()
        }
      },
      (frame) => {
        frame.close()
        if (this.state !== 'closed') this.worker.postMessage({ type: 'painted' })
      },
      { fps },
    )
    this.worker.onmessage = ({ data }) => {
      if (this.state === 'closed') {
        data.frame?.close?.()
        return
      }
      if (data.type === 'consumed') {
        this.ackConsumed(data.count ?? 1, data.size ?? 0)
      } else if (data.type === 'resync') {
        resync?.()
      } else if (data.type === 'error') {
        this.handleFail()
      } else if (data.type === 'mode') {
        this.mode = data.mode
        this.hardwareAcceleration = data.hardwareAcceleration || this.hardwareAcceleration
        // Expose the OffscreenCanvas before the first frame paints so WebKit
        // commits frame 0 instead of dropping commits to a display:none canvas.
        if (this.surface) {
          this.surfaceShown = this.mode === 'offscreen'
          this.surface.hidden = !this.surfaceShown
        }
        this.onMode?.(this.mode, this.hardwareAcceleration)
      } else if (data.type === 'painted') {
        this.ackConsumed(data.consumedCount ?? 0, data.consumedBytes ?? 0)
        if (this.mode === 'offscreen' && this.surface && !this.surfaceShown) {
          this.surfaceShown = true
          this.surface.hidden = false
        }
        this.onPresented?.({
          width: data.width,
          height: data.height,
          timestamp: data.timestamp,
          frames: 1,
          mode: this.mode,
          decoded: data.decoded ?? 0,
          coalesced: data.coalesced ?? 0,
        })
      } else if (data.type === 'sample') {
        this.onSample?.(new ImageData(new Uint8ClampedArray(data.data), data.width, data.height))
      } else if (data.type === 'frame') {
        this.ackConsumed(data.consumedCount ?? 0, data.consumedBytes ?? 0)
        const coalesced = (data.coalesced ?? 0) + (this.pacer.push(data.frame) ? 1 : 0)
        if (data.decoded || coalesced) {
          this.onPresented?.({
            width: data.frame.displayWidth,
            height: data.frame.displayHeight,
            timestamp: data.frame.timestamp,
            frames: 0,
            mode: 'transfer',
            decoded: data.decoded ?? 0,
            coalesced,
          })
        }
      }
    }
    const init = {
      type: 'configure',
      codec,
      width,
      height,
      fps,
      config,
      hardwareAcceleration,
      maxEdge,
    }
    if (offscreen) {
      init.canvas = offscreen
      this.worker.postMessage(init, [offscreen])
    } else {
      this.worker.postMessage(init)
    }
  }

  ackConsumed(count, size) {
    this.pendingCount = Math.max(0, this.pendingCount - count)
    this.pendingBytes = Math.max(0, this.pendingBytes - size)
  }

  handleFail() {
    if (this.state === 'closed') return
    this.fail?.()
  }

  reconfigure({ codec, width, height, fps, config, hardwareAcceleration }) {
    if (this.state === 'closed') return
    this.maxPending = Math.max(16, fps)
    this.pacer.setFps(fps)
    this.worker.postMessage({
      type: 'reconfigure',
      codec,
      width,
      height,
      fps,
      config,
      hardwareAcceleration,
    })
  }

  setViewport(maxEdge) {
    if (this.state === 'closed') return
    this.worker.postMessage({ type: 'viewport', maxEdge: Number.isFinite(maxEdge) ? maxEdge : 0 })
  }

  requestSample() {
    if (this.state === 'closed' || this.mode !== 'offscreen') return false
    this.worker.postMessage({ type: 'sample' })
    return true
  }

  push(bytes, key, timestamp) {
    if (
      this.state === 'closed' ||
      this.pendingCount >= this.maxPending ||
      this.pendingBytes + bytes.byteLength > 6 * 1024 * 1024
    )
      return false
    this.pendingCount++
    this.pendingBytes += bytes.byteLength
    this.worker.postMessage({ type: 'chunk', bytes, key, timestamp }, [bytes.buffer])
    return true
  }

  close() {
    if (this.state === 'closed') return
    this.state = 'closed'
    this.pacer.reset()
    this.surface?.remove()
    this.surface = undefined
    this.surfaceShown = false
    this.worker.onmessage = this.worker.onerror = this.worker.onmessageerror = null
    this.worker.terminate()
  }
}
