// A transport over a WebSocket to a host's direct port, as the web client opens one: each binary
// message is one Noise message. It takes a standard WebSocket, a browser's or Node.js's, and
// imports no Node.js module, since browsers run it.

import { MAX_NOISE_MESSAGE } from './noise'
import type { Transport } from './transport'

/** How often drained() looks at what the socket holds, since no event says it has sent it. */
const DRAIN_POLL_MS = 20

/**
 * The transport over `socket` once it opens; rejects when it closes or fails before. On a relay's
 * socket, `relayed`, text is the relay's own, as its `pong`, and passed over rather than an end.
 */
export function webSocketTransport(socket: WebSocket, relayed = false): Promise<Transport> {
  socket.binaryType = 'arraybuffer'
  let ending = false
  let closed = false
  let paused = false
  let listener: ((message: Uint8Array) => void) | null = null
  const waiting: Uint8Array[] = []
  let waitingHead = 0
  const closeListeners: (() => void)[] = []
  let draining: Promise<void> | null = null
  let resolveDrain: (() => void) | null = null
  let drainTimer: ReturnType<typeof setTimeout> | null = null

  const clearWaiting = (): void => {
    waiting.length = 0
    waitingHead = 0
  }
  const stopDrain = (): void => {
    if (drainTimer !== null) {
      clearTimeout(drainTimer)
      drainTimer = null
    }
    const resolve = resolveDrain
    resolveDrain = null
    draining = null
    resolve?.()
  }
  const deliver = (): void => {
    while (!ending && !closed && !paused && listener && waitingHead < waiting.length) {
      const next = waiting[waitingHead++]!
      if (waitingHead === waiting.length) clearWaiting()
      else if (waitingHead >= 64 && waitingHead * 2 >= waiting.length) {
        waiting.splice(0, waitingHead)
        waitingHead = 0
      }
      listener(next)
    }
  }
  const onSocketMessage = (event: MessageEvent): void => {
    if (ending || closed) return
    const data: unknown = event.data
    if (relayed && typeof data === 'string') return
    // The channel carries binary messages only, none longer than a Noise message.
    if (!(data instanceof ArrayBuffer) || data.byteLength > MAX_NOISE_MESSAGE) return end()
    waiting.push(new Uint8Array(data))
    deliver()
  }
  const onSocketClose = (): void => {
    finish()
  }
  const finish = (): void => {
    if (closed) return
    ending = true
    closed = true
    listener = null
    clearWaiting()
    socket.removeEventListener('message', onSocketMessage)
    socket.removeEventListener('close', onSocketClose)
    stopDrain()
    for (const notify of closeListeners.splice(0)) notify()
  }
  const end = (): void => {
    if (ending || closed) return
    ending = true
    listener = null
    clearWaiting()
    socket.removeEventListener('message', onSocketMessage)
    socket.removeEventListener('close', onSocketClose)
    try {
      socket.close(1000)
    } catch {
      // Already closing or closed.
    }
    finish()
  }

  socket.addEventListener('message', onSocketMessage)
  socket.addEventListener('close', onSocketClose)

  const transport: Transport = {
    send: (message) => {
      if (message.length > MAX_NOISE_MESSAGE) throw new RangeError('Noise message is too long')
      // A Noise message never lives in a SharedArrayBuffer, which the DOM's types allow for.
      if (!ending && !closed && socket.readyState === socket.OPEN) {
        socket.send(message as Uint8Array<ArrayBuffer>)
      }
    },
    onMessage: (next) => {
      if (ending || closed) return
      listener = next
      deliver()
    },
    onClose: (next) => {
      if (closed) queueMicrotask(next)
      else closeListeners.push(next)
    },
    close: end,
    // A browser reads on regardless, so the messages wait here.
    pause: () => {
      paused = true
    },
    resume: () => {
      if (!paused) return
      paused = false
      deliver()
    },
    buffered: () => (closed ? 0 : socket.bufferedAmount),
    drained: () => {
      if (closed || socket.bufferedAmount === 0) return Promise.resolve()
      if (!draining) {
        draining = new Promise<void>((resolve) => {
          resolveDrain = resolve
          const check = (): void => {
            drainTimer = null
            if (closed || socket.bufferedAmount === 0) stopDrain()
            else drainTimer = setTimeout(check, DRAIN_POLL_MS)
          }
          drainTimer = setTimeout(check, DRAIN_POLL_MS)
        })
      }
      return draining
    },
  }

  return new Promise((resolve, reject) => {
    if (socket.readyState === socket.OPEN) return resolve(transport)
    if (socket.readyState !== socket.CONNECTING) {
      finish()
      return reject(new Error('The WebSocket is closed'))
    }
    const opened = (): void => {
      socket.removeEventListener('error', failed)
      socket.removeEventListener('close', failed)
      resolve(transport)
    }
    const failed = (): void => {
      socket.removeEventListener('open', opened)
      socket.removeEventListener('error', failed)
      socket.removeEventListener('close', failed)
      finish()
      reject(new Error('The WebSocket closed before it opened'))
    }
    socket.addEventListener('open', opened)
    socket.addEventListener('error', failed)
    socket.addEventListener('close', failed)
  })
}
