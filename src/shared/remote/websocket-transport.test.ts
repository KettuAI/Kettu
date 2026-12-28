import { afterEach, describe, expect, it, vi } from 'vitest'
import { Channel } from './channel'
import { hello, HostLink, type LinkState } from './link'
import { generateKeyPair, Handshake } from './noise'
import type { Welcome } from './protocol'
import { DRAIN_POLL_MS, webSocketTransport } from './websocket-transport'

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

interface FakeSocketOptions {
  /** Whether `close()` leaves the socket stuck in CLOSING without emitting `'close'`. */
  halfDead?: boolean
  /** Whether `close()` throws synchronously. */
  throwOnClose?: boolean
  /** Whether `close()` dispatches `'close'` synchronously inside `close()`. */
  syncClose?: boolean
  /** Initial `bufferedAmount`. */
  bufferedAmount?: number
  /** Callback when `send()` is invoked. */
  onSend?: (data: Uint8Array) => void
}

function makeFakeWebSocket(options: FakeSocketOptions = {}) {
  const listeners = new Map<string, Set<(event: unknown) => void>>()
  let readyState = 1 // OPEN
  let bufferedAmount = options.bufferedAmount ?? 0
  let closeCalls = 0

  const dispatch = (type: string, event: unknown = { type }): void => {
    const set = listeners.get(type)
    if (!set) return
    for (const fn of [...set]) fn(event)
  }

  const socket = {
    CONNECTING: 0 as const,
    OPEN: 1 as const,
    CLOSING: 2 as const,
    CLOSED: 3 as const,
    binaryType: 'blob' as 'arraybuffer' | 'blob',
    protocol: '',
    url: 'ws://127.0.0.1:0/channel',
    get readyState() {
      return readyState
    },
    get bufferedAmount() {
      return bufferedAmount
    },
    addEventListener(type: string, listener: (event: unknown) => void) {
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(listener)
    },
    removeEventListener(type: string, listener: (event: unknown) => void) {
      listeners.get(type)?.delete(listener)
    },
    send(data: Uint8Array) {
      options.onSend?.(new Uint8Array(data))
    },
    close() {
      closeCalls++
      if (options.throwOnClose) throw new Error('close failed')
      if (options.syncClose) {
        readyState = 3
        dispatch('close')
        return
      }
      readyState = 2 // CLOSING
      if (!options.halfDead) {
        queueMicrotask(() => {
          if (readyState === 3) return
          readyState = 3
          dispatch('close')
        })
      }
    },
  }

  return {
    socket: socket as unknown as WebSocket,
    dispatch,
    closeCalls: () => closeCalls,
    setBufferedAmount: (bytes: number) => {
      bufferedAmount = bytes
    },
    emitRemoteClose: () => {
      readyState = 3
      dispatch('close')
    },
    emitMessage: (data: unknown) => {
      dispatch('message', { type: 'message', data })
    },
  }
}

function makeWelcome(protocol = 3): Welcome {
  return {
    type: 'welcome',
    protocol,
    host: { name: 'Remote', platform: 'linux', version: '1.0.0-test' },
    features: [],
    role: 'owner',
    device: { id: 'a'.repeat(32), name: 'Browser' },
    terminal: false,
    addresses: [],
  }
}

describe('webSocketTransport local close teardown (#11914)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('notifies onClose once, settles drained(), and stops polling when peer never finishes close', async () => {
    vi.useFakeTimers()
    const fake = makeFakeWebSocket({ halfDead: true, bufferedAmount: 512 * 1024 })
    const transport = await webSocketTransport(fake.socket)

    let closeCount = 0
    let secondCloseCount = 0
    transport.onClose(() => closeCount++)
    transport.onClose(() => secondCloseCount++)

    // Queue a message while paused to verify close() drops buffered incoming frames.
    const received: Uint8Array[] = []
    transport.pause()
    transport.onMessage((msg) => received.push(msg))
    fake.emitMessage(new Uint8Array([1, 2, 3]).buffer)

    let drainedSettled = false
    const drained = transport.drained().then(() => {
      drainedSettled = true
    })
    expect(vi.getTimerCount()).toBe(1)

    transport.close()
    await drained

    expect(fake.closeCalls()).toBe(1)
    expect(closeCount).toBe(1)
    expect(secondCloseCount).toBe(1)
    expect(drainedSettled).toBe(true)
    expect(transport.buffered()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)

    // Resuming after close must not deliver cleared frames.
    transport.resume()
    expect(received).toEqual([])

    // Repeated close() and a later socket close event must not notify again.
    transport.close()
    fake.emitRemoteClose()
    await Promise.resolve()
    expect(closeCount).toBe(1)
    expect(secondCloseCount).toBe(1)

    // Listeners registered after local close still hear it once via microtask.
    let lateCloseCount = 0
    transport.onClose(() => lateCloseCount++)
    await Promise.resolve()
    expect(lateCloseCount).toBe(1)
  })

  it('notifies onClose only once when remote closes first or close() fires synchronously', async () => {
    const remoteFirst = makeFakeWebSocket({ halfDead: true })
    const t1 = await webSocketTransport(remoteFirst.socket)
    let count1 = 0
    t1.onClose(() => count1++)
    remoteFirst.emitRemoteClose()
    t1.close()
    expect(count1).toBe(1)
    expect(remoteFirst.closeCalls()).toBe(0)

    const syncSocket = makeFakeWebSocket({ syncClose: true })
    const t2 = await webSocketTransport(syncSocket.socket)
    let count2 = 0
    t2.onClose(() => count2++)
    t2.close()
    expect(count2).toBe(1)
    expect(syncSocket.closeCalls()).toBe(1)

    const throwingSocket = makeFakeWebSocket({ throwOnClose: true, halfDead: true })
    const t3 = await webSocketTransport(throwingSocket.socket)
    let count3 = 0
    t3.onClose(() => count3++)
    t3.close()
    expect(count3).toBe(1)
  })

  it('finishes immediately on invalid non-binary frame even if peer never acknowledges close', async () => {
    vi.useFakeTimers()
    const fake = makeFakeWebSocket({ halfDead: true, bufferedAmount: 1024 })
    const transport = await webSocketTransport(fake.socket, false)

    let closeCount = 0
    transport.onClose(() => closeCount++)
    const drained = transport.drained()

    fake.emitMessage('unexpected text frame')
    await drained

    expect(closeCount).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
    fake.emitRemoteClose()
    expect(closeCount).toBe(1)
  })

  it('resolves drained() when bufferedAmount drops to zero and clears its timer', async () => {
    vi.useFakeTimers()
    const fake = makeFakeWebSocket({ bufferedAmount: 1024 })
    const transport = await webSocketTransport(fake.socket)

    let settled = false
    const drained = transport.drained().then(() => {
      settled = true
    })
    expect(vi.getTimerCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(20)
    expect(settled).toBe(false)

    fake.setBufferedAmount(0)
    await vi.advanceTimersByTimeAsync(20)
    await drained
    expect(settled).toBe(true)
    expect(vi.getTimerCount()).toBe(0)

    transport.close()
  })

  it('wakes drained(lowWater) promptly at DRAIN_POLL_MS once bufferedAmount drops to threshold (#11247)', async () => {
    vi.useFakeTimers()
    expect(DRAIN_POLL_MS).toBeLessThanOrEqual(5)
    const fake = makeFakeWebSocket({ bufferedAmount: 2 * 1024 * 1024 })
    const transport = await webSocketTransport(fake.socket)

    let lowSettled = false
    let zeroSettled = false
    const lowDrain = transport.drained(512 * 1024).then(() => {
      lowSettled = true
    })
    const zeroDrain = transport.drained().then(() => {
      zeroSettled = true
    })
    expect(vi.getTimerCount()).toBe(1)

    // Dropping to the low watermark wakes lowDrain immediately without waiting for zero.
    fake.setBufferedAmount(512 * 1024)
    await vi.advanceTimersByTimeAsync(DRAIN_POLL_MS)
    await lowDrain
    expect(lowSettled).toBe(true)
    expect(zeroSettled).toBe(false)
    expect(vi.getTimerCount()).toBe(1)

    // Dropping to zero wakes zeroDrain and clears the timer.
    fake.setBufferedAmount(0)
    await vi.advanceTimersByTimeAsync(DRAIN_POLL_MS)
    await zeroDrain
    expect(zeroSettled).toBe(true)
    expect(vi.getTimerCount()).toBe(0)

    transport.close()
  })

  it('lets HostLink recover from welcome timeout on a half-dead WebSocket', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const hostKey = await generateKeyPair()
    const key = await generateKeyPair()
    let attempt = 0
    let firstHelloArrived!: () => void
    const gotFirstHello = new Promise<void>((resolve) => {
      firstHelloArrived = resolve
    })
    let connectedResolve!: () => void
    const connected = new Promise<void>((resolve) => {
      connectedResolve = resolve
    })

    const dial = async () => {
      const current = ++attempt
      const handshake = await Handshake.create({
        role: 'responder',
        pattern: 'IK',
        staticKey: hostKey,
        accept: () => true,
      })
      let responderChannel: Channel | null = null
      const fake = makeFakeWebSocket({
        halfDead: current === 1,
        onSend: (frame) => {
          if (!responderChannel) {
            void (async () => {
              await handshake.readMessage(frame)
              const reply = await handshake.writeMessage()
              responderChannel = new Channel(await handshake.split(), {
                write: (out) => fake.emitMessage(out.slice().buffer),
                message: (msg) => {
                  if (msg.kind !== 'json' || (msg.value as { type?: string }).type !== 'hello') {
                    return
                  }
                  if (current === 1) {
                    // Attempt 1 completes handshake then goes silent (never welcomes, never closes).
                    firstHelloArrived()
                    return
                  }
                  void responderChannel?.send({ kind: 'json', value: makeWelcome(2) })
                },
                end: () => {},
              })
              fake.emitMessage(reply.slice().buffer)
            })()
            return
          }
          void responderChannel.receive(frame)
        },
      })
      return webSocketTransport(fake.socket)
    }

    const link = new HostLink({
      dial,
      hostKey: hostKey.publicKey,
      key,
      hello: hello({ kind: 'web', version: '1.0.0-test', platform: 'linux' }),
      retryDelay: () => 50,
    })
    link.onState((state) => {
      if (state.kind === 'connected') connectedResolve()
    })

    link.start()
    await gotFirstHello
    expect(attempt).toBe(1)
    expect(link.state.kind).toBe('connecting')

    // Advance past WELCOME_TIMEOUT_MS (15s) and retry delay (50ms).
    await vi.advanceTimersByTimeAsync(15_100)
    await connected
    expect(link.state.kind).toBe('connected')
    expect(attempt).toBe(2)

    link.stop()
  })

  it('does not double-end HostLink when keepalive silent() closes a WebSocket transport', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const hostKey = await generateKeyPair()
    const key = await generateKeyPair()
    let attempt = 0
    let connectedResolve!: () => void
    const connected = new Promise<void>((resolve) => {
      connectedResolve = resolve
    })

    const dial = async () => {
      const current = ++attempt
      const handshake = await Handshake.create({
        role: 'responder',
        pattern: 'IK',
        staticKey: hostKey,
        accept: () => true,
      })
      let responderChannel: Channel | null = null
      const fake = makeFakeWebSocket({
        halfDead: current === 1,
        onSend: (frame) => {
          if (!responderChannel) {
            void (async () => {
              await handshake.readMessage(frame)
              const reply = await handshake.writeMessage()
              responderChannel = new Channel(await handshake.split(), {
                write: (out) => fake.emitMessage(out.slice().buffer),
                message: (msg) => {
                  if (msg.kind === 'json' && (msg.value as { type?: string }).type === 'hello') {
                    void responderChannel?.send({
                      kind: 'json',
                      value: { ...makeWelcome(3), resume: `tok-${current}` },
                    })
                  }
                  // Attempt 1 never answers pings so keepalive silent() fires.
                },
                end: () => {},
              })
              fake.emitMessage(reply.slice().buffer)
            })()
            return
          }
          void responderChannel.receive(frame)
        },
      })
      return webSocketTransport(fake.socket)
    }

    const states: LinkState['kind'][] = []
    const routeFailed: string[] = []
    const link = new HostLink({
      dial,
      hostKey: hostKey.publicKey,
      key,
      hello: hello({ kind: 'web', version: '1.0.0-test', platform: 'linux' }),
      keepalive: { quietMs: 50, answerMs: 50, waitingQuietMs: 50, waitingAnswerMs: 50 },
      retryDelay: () => 500,
      onRouteFailed: (route) => routeFailed.push(route.key),
    })
    link.onState((state) => {
      states.push(state.kind)
      if (state.kind === 'connected') connectedResolve()
    })

    link.start()
    await connected

    // Trigger quietMs + answerMs so keepalive silent() fires, then flush microtasks.
    await vi.advanceTimersByTimeAsync(120)
    await tick()

    expect(link.state.kind).toBe('reconnecting')
    expect(routeFailed).toEqual(['host'])
    expect(states).toEqual(['connecting', 'connected', 'reconnecting'])

    link.stop()
  })
})
