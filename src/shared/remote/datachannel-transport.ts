// A WebRTC DataChannel wrapped as a Noise transport: binary frames, ordered delivery,
// pause/resume buffering, and SCTP bufferedAmount backpressure visibility.
// Runs in both browsers and Node.js (`node-datachannel/polyfill`) with zero Node.js imports.

import type { Transport } from './transport'

/** Low-water threshold for SCTP drain notifications (64 KiB). */
const DRAIN_LOW_WATER_BYTES = 64 * 1024

/** Fallback drain poll interval when a polyfill omits `onbufferedamountlow`. */
const DRAIN_POLL_MS = 16

/** The subset of `RTCDataChannel` used by both browsers and `node-datachannel/polyfill`. */
export interface DataChannelLike {
  readonly label?: string
  binaryType: string
  readonly readyState: string
  readonly bufferedAmount: number
  bufferedAmountLowThreshold: number
  onopen: ((event: unknown) => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onclose: ((event: unknown) => void) | null
  onerror: ((event: unknown) => void) | null
  onbufferedamountlow: ((event: unknown) => void) | null
  send(data: Uint8Array): void
  close(): void
}

export interface DataChannelTransportOptions {
  /** Called once when this transport closes (used to release a shared RTCPeerConnection). */
  onClose?: () => void
  /** Optional custom low-water threshold in bytes (defaults to 64 KiB). */
  lowWaterBytes?: number
}

function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }
  return null
}

/** Wraps an open ordered binary `RTCDataChannel` as a `Transport`. */
export function dataChannelTransport(
  channel: DataChannelLike,
  options: DataChannelTransportOptions = {},
): Transport {
  const lowWater = options.lowWaterBytes ?? DRAIN_LOW_WATER_BYTES
  channel.binaryType = 'arraybuffer'
  try {
    channel.bufferedAmountLowThreshold = lowWater
  } catch {
    // Some minimal mocks or older polyfills treat bufferedAmountLowThreshold as read-only.
  }

  let onMessage: ((message: Uint8Array) => void) | null = null
  const onClose = new Set<() => void>()
  const queued: Uint8Array[] = []
  let paused = false
  let closed = channel.readyState === 'closed' || channel.readyState === 'closing'
  let draining: Promise<void> | null = null
  let resolveDrain: (() => void) | null = null
  let drainPoll: ReturnType<typeof setInterval> | null = null

  const stopDrain = (): void => {
    if (drainPoll !== null) {
      clearInterval(drainPoll)
      drainPoll = null
    }
    const resolve = resolveDrain
    resolveDrain = null
    draining = null
    resolve?.()
  }

  const end = (): void => {
    if (closed) return
    closed = true
    queued.length = 0
    channel.onmessage = null
    channel.onclose = null
    channel.onerror = null
    channel.onbufferedamountlow = null
    stopDrain()
    try {
      options.onClose?.()
    } catch {
      // Ignore release callback errors during teardown.
    }
    for (const listener of [...onClose]) listener()
    onClose.clear()
  }

  const deliver = (bytes: Uint8Array): void => {
    if (closed) return
    if (paused || !onMessage) {
      queued.push(bytes)
      return
    }
    onMessage(bytes)
  }

  const flush = (): void => {
    while (!paused && !closed && onMessage && queued.length > 0) {
      onMessage(queued.shift()!)
    }
  }

  channel.onmessage = (event) => {
    const bytes = toBytes(event.data)
    if (bytes) deliver(bytes)
  }
  channel.onclose = () => end()
  channel.onerror = () => end()
  channel.onbufferedamountlow = () => {
    if ((channel.bufferedAmount || 0) <= lowWater) stopDrain()
  }

  return {
    send(message: Uint8Array): void {
      if (closed || channel.readyState !== 'open') return
      try {
        channel.send(message)
      } catch {
        end()
      }
    },
    buffered(): number {
      if (closed) return 0
      const amount = channel.bufferedAmount
      return typeof amount === 'number' && Number.isFinite(amount) && amount > 0 ? amount : 0
    },
    drained(): Promise<void> {
      if (closed || (channel.bufferedAmount || 0) <= lowWater) return Promise.resolve()
      if (!draining) {
        draining = new Promise<void>((resolve) => {
          resolveDrain = resolve
          drainPoll = setInterval(() => {
            if (closed || (channel.bufferedAmount || 0) <= lowWater) stopDrain()
          }, DRAIN_POLL_MS)
        })
      }
      return draining
    },
    pause(): void {
      paused = true
    },
    resume(): void {
      if (!paused) return
      paused = false
      flush()
    },
    onMessage(listener: (message: Uint8Array) => void): void {
      onMessage = listener
      flush()
    },
    onClose(listener: () => void): void {
      if (closed) {
        listener()
        return
      }
      onClose.add(listener)
    },
    close(): void {
      if (closed) return
      try {
        channel.close()
      } catch {
        // Ignore close errors on an already closing channel.
      }
      end()
    },
  }
}
