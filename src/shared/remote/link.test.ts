import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Channel } from './channel'
import type { DeviceChannel } from './device-channel'
import { generateKeyPair, Handshake } from './noise'
import type { DataChannelLike } from './datachannel-transport'
import { dialWebSocket, hello, HostLink, type LinkRoute, type LinkState, type Opened } from './link'
import {
  isP2pMessage,
  P2P_DATA_FEATURE,
  P2P_DATA_LABEL,
  P2P_FEATURE,
  P2P_LABEL,
  parseP2p,
  PeerAnswers,
  type PeerSystem,
  type RtcConfig,
  type RtcIceCandidateInit,
  type RtcPeerConnection,
  type RtcSessionDescription,
} from './p2p'
import { STANDBY_FEATURE, type Welcome } from './protocol'
import type { Transport } from './transport'

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

function makeWelcome(): Welcome {
  return {
    type: 'welcome',
    protocol: 2,
    host: { name: 'Remote', platform: 'linux', version: '1.0.0-test' },
    features: [],
    role: 'owner',
    device: { id: 'a'.repeat(32), name: 'Browser' },
    terminal: false,
    addresses: [],
  }
}

describe('HostLink stop lifecycle (#5987)', () => {
  it('closes and rejects a late Noise handshake completion after stop()', async () => {
    const hostKey = await generateKeyPair()
    const deviceKey = await generateKeyPair()
    const responderHandshake = await Handshake.create({
      role: 'responder',
      pattern: 'IK',
      staticKey: hostKey,
      accept: () => true,
    })

    let handshakeMsg1Arrived!: () => void
    const gotMsg1 = new Promise<void>((resolve) => {
      handshakeMsg1Arrived = resolve
    })
    let releaseHandshakeReply!: () => void
    const handshakeGate = new Promise<void>((resolve) => {
      releaseHandshakeReply = resolve
    })

    let transportCloseCalls = 0
    let deviceOnMessage: ((data: Uint8Array) => void) | null = null
    let deviceOnClose: (() => void) | null = null
    let responderChannel: Channel | null = null
    const hostReceivedMessages: unknown[] = []

    // Deliberately defer the Noise responder reply and keep the gate releasable even after close,
    // verifying HostLink does not accept a late handshake or welcome after stop().
    const deviceTransport: Transport = {
      send(frame) {
        if (!responderChannel) {
          void (async () => {
            await responderHandshake.readMessage(frame)
            const reply = await responderHandshake.writeMessage()
            const ciphers = await responderHandshake.split()
            responderChannel = new Channel(ciphers, {
              write: (out) => deviceOnMessage?.(out),
              message: (msg) => {
                if (msg.kind === 'json') {
                  hostReceivedMessages.push(msg.value)
                  if ((msg.value as { type?: string })?.type === 'hello') {
                    void responderChannel?.send({ kind: 'json', value: makeWelcome() })
                  }
                }
              },
              end: () => {},
            })
            handshakeMsg1Arrived()
            await handshakeGate
            // Deliver the late handshake response even though stop() already ran.
            deviceOnMessage?.(reply)
          })()
          return
        }
        void responderChannel.receive(frame)
      },
      onMessage(listener) {
        deviceOnMessage = listener
      },
      onClose(listener) {
        deviceOnClose = listener
      },
      close() {
        transportCloseCalls++
        // Do not fire onClose here so we test the worst-case transport whose handshake resolves late.
      },
      buffered: () => 0,
      drained: async () => {},
      pause: () => {},
      resume: () => {},
    }

    const states: LinkState['kind'][] = []
    const routes: (string | null)[] = []
    const link = new HostLink({
      dial: async () => deviceTransport,
      hostKey: hostKey.publicKey,
      key: deviceKey,
      hello: hello({ kind: 'web', version: '1.0.0-test', platform: 'linux' }),
      onRoute: (route) => routes.push(route?.key ?? null),
    })
    link.onState((state) => states.push(state.kind))

    link.start()
    await gotMsg1
    expect(link.state.kind).toBe('connecting')

    link.stop()
    const closesRightAfterStop = transportCloseCalls
    expect(closesRightAfterStop).toBeGreaterThanOrEqual(1)

    releaseHandshakeReply()

    // The late handshake must be closed immediately, never sending hello or establishing a session.
    await expect.poll(() => transportCloseCalls).toBeGreaterThan(closesRightAfterStop)
    await tick()
    expect(hostReceivedMessages).toEqual([])
    expect(link.state.kind).toBe('connecting')
    expect(link.currentRoute).toBeNull()
    expect(states).toEqual(['connecting'])
    expect(routes).toEqual([])
    expect(deviceOnClose).toBeTruthy()
  })

  it('closes and rejects a late welcome arriving after stop() during awaitWelcome', async () => {
    const hostKey = await generateKeyPair()
    const deviceKey = await generateKeyPair()
    const responderHandshake = await Handshake.create({
      role: 'responder',
      pattern: 'IK',
      staticKey: hostKey,
      accept: () => true,
    })

    let helloArrived!: () => void
    const gotHello = new Promise<void>((resolve) => {
      helloArrived = resolve
    })
    let transportCloseCalls = 0
    let deviceOnMessage: ((data: Uint8Array) => void) | null = null
    let responderChannel: Channel | null = null

    const deviceTransport: Transport = {
      send(frame) {
        if (!responderChannel) {
          void (async () => {
            await responderHandshake.readMessage(frame)
            const reply = await responderHandshake.writeMessage()
            const ciphers = await responderHandshake.split()
            responderChannel = new Channel(ciphers, {
              write: (out) => deviceOnMessage?.(out),
              message: (msg) => {
                if (msg.kind === 'json' && (msg.value as { type?: string })?.type === 'hello') {
                  helloArrived()
                }
              },
              end: () => {},
            })
            deviceOnMessage?.(reply)
          })()
          return
        }
        void responderChannel.receive(frame)
      },
      onMessage(listener) {
        deviceOnMessage = listener
      },
      onClose() {},
      close() {
        transportCloseCalls++
      },
      buffered: () => 0,
      drained: async () => {},
      pause: () => {},
      resume: () => {},
    }

    const link = new HostLink({
      dial: async () => deviceTransport,
      hostKey: hostKey.publicKey,
      key: deviceKey,
      hello: hello({ kind: 'web', version: '1.0.0-test', platform: 'linux' }),
    })

    link.start()
    await gotHello
    expect(link.state.kind).toBe('connecting')

    link.stop()
    expect(transportCloseCalls).toBeGreaterThanOrEqual(1)

    // Deliver a late welcome after stop().
    await responderChannel!.send({ kind: 'json', value: makeWelcome() })
    await tick()
    await tick()

    expect(link.state.kind).toBe('connecting')
    expect(link.currentRoute).toBeNull()
  })

  it('disposes an adopted channel if stop() is called before start()', async () => {
    const hostKey = await generateKeyPair()
    const deviceKey = await generateKeyPair()
    let channelClosed = 0
    const opened: Opened = {
      channel: {
        handshakeHash: new Uint8Array(32),
        handshakeMs: 1,
        onMessage: () => {},
        onBytes: () => {},
        closed: new Promise<void>(() => {}),
        send: async () => {},
        sendBytes: async () => {},
        buffered: () => 0,
        drained: async () => {},
        close: () => {
          channelClosed++
        },
      },
      transport: {
        send: () => {},
        onMessage: () => {},
        onClose: () => {},
        close: () => {},
        buffered: () => 0,
        drained: async () => {},
        pause: () => {},
        resume: () => {},
      },
    }

    const link = new HostLink({
      dial: async () => {
        throw new Error('Should not dial')
      },
      hostKey: hostKey.publicKey,
      key: deviceKey,
      hello: hello({ kind: 'web', version: '1.0.0-test', platform: 'linux' }),
      adopt: { opened, welcome: makeWelcome(), later: [] },
    })

    link.stop()
    link.start()
    await tick()

    expect(channelClosed).toBe(1)
    expect(link.state.kind).toBe('connecting')
    expect(link.currentRoute).toBeNull()
  })
})

describe('HostLink typing in a terminal while the host is away', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] }))
  afterEach(() => void vi.useRealTimers())

  /** A host that keeps its session through drops and reads `read` requests of it. */
  async function connected() {
    const hostKey = await generateKeyPair()
    const key = await generateKeyPair()
    let requests: { method: string; params: unknown }[] = []
    let read = 0
    let drop = (): void => {}
    let open: Promise<void> = Promise.resolve()
    const dial = async (): Promise<Transport> => {
      await open
      const handshake = await Handshake.create({
        role: 'responder',
        pattern: 'IK',
        staticKey: hostKey,
        accept: () => true,
      })
      let toDevice: (data: Uint8Array) => void = () => {}
      let closed: () => void = () => {}
      let channel: Channel | null = null
      drop = () => closed()
      return {
        send(frame) {
          if (channel) return void channel.receive(frame)
          void (async () => {
            await handshake.readMessage(frame)
            const reply = await handshake.writeMessage()
            channel = new Channel(await handshake.split(), {
              write: (out) => toDevice(out),
              message: (message) => {
                if (message.kind !== 'json') return
                const value = message.value as {
                  type: string
                  resume?: unknown
                } & (typeof requests)[0]
                if (value.type === 'request') requests.push(value)
                if (value.type !== 'hello') return
                const resumed = value.resume ? { resumed: { request: read } } : {}
                const welcome = { ...makeWelcome(), resume: 'token', ...resumed }
                void channel?.send({ kind: 'json', value: welcome })
              },
              end: () => {},
            })
            toDevice(reply)
          })()
        },
        onMessage: (listener) => void (toDevice = listener),
        onClose: (listener) => void (closed = listener),
        close: () => {},
        buffered: () => 0,
        drained: async () => {},
        pause: () => {},
        resume: () => {},
      }
    }
    const link = new HostLink({
      dial,
      hostKey: hostKey.publicKey,
      key,
      hello: hello({ kind: 'web', version: '1.0.0-test', platform: 'linux' }),
      retryDelay: () => 0,
    })
    link.start()
    await expect.poll(() => link.state.kind).toBe('connected')
    const type = (data: string) => {
      const answer = link.request('terminals.input', { id: 't1', data })
      answer.catch(() => {})
      return answer
    }
    return {
      link,
      type,
      typed: () => requests.map(({ params }) => (params as { data: string }).data),
      /** The connection goes, the host having read `count` requests; returns what lets it back. */
      away: async (count: number) => {
        read = count
        requests = []
        let back = (): void => {}
        open = new Promise((resolve) => (back = resolve))
        drop()
        await expect.poll(() => link.state.kind).toBe('reconnecting')
        return async () => {
          back()
          await expect.poll(() => link.state.kind).toBe('connected')
          // Goes last, so all that went before it is there.
          void link.request('terminals.input', { id: 'end', data: 'end' }).catch(() => {})
        }
      },
    }
  }

  it('sends it after a short drop', async () => {
    const { link, type, typed, away } = await connected()
    const back = await away(0)
    void type('ls\r')
    vi.advanceTimersByTime(1_000)
    await back()
    await expect.poll(typed).toEqual(['ls\r', 'end'])
    link.stop()
  })

  it('never sends it late, whether it had gone unread or not at all', async () => {
    const { link, type, typed, away } = await connected()
    const unread = type('echo ')
    await expect.poll(typed).toEqual(['echo '])
    const back = await away(0)
    const waiting = type('old\r')
    vi.advanceTimersByTime(3_000)
    void type('rm notes\r')
    await back()
    await expect.poll(typed).toEqual(['end'])
    await expect(unread).rejects.toMatchObject({ code: 'unavailable' })
    await expect(waiting).rejects.toMatchObject({ code: 'unavailable' })
    link.stop()
  })
})

function makeFakeOpened(options?: {
  onSend?: (value: unknown, controls: { close: () => void }) => Promise<void> | void
  buffered?: () => number
  drained?: () => Promise<void>
}): {
  opened: Opened
  sent: unknown[]
  sentBytes: { stream: number; data: Uint8Array }[]
  deliver: (value: unknown) => void
  deliverBytes: (stream: number, data: Uint8Array) => void
  close: () => void
  closedCount: () => number
} {
  const sent: unknown[] = []
  const sentBytes: { stream: number; data: Uint8Array }[] = []
  let onMessage: ((value: unknown) => void) | null = null
  let onBytes: ((stream: number, data: Uint8Array) => void) | null = null
  let resolveClosed!: () => void
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve
  })
  let closes = 0
  const close = (): void => {
    closes++
    resolveClosed()
  }
  const channel: DeviceChannel = {
    handshakeHash: new Uint8Array(32),
    handshakeMs: 1,
    onMessage: (listener) => {
      onMessage = listener
    },
    onBytes: (listener) => {
      onBytes = listener
    },
    closed,
    send: async (value) => {
      sent.push(value)
      await options?.onSend?.(value, { close })
    },
    sendBytes: async (stream, data) => {
      sentBytes.push({ stream, data: data.slice() })
    },
    buffered: () => options?.buffered?.() ?? 0,
    drained: () => options?.drained?.() ?? Promise.resolve(),
    close,
  }
  const transport: Transport = {
    send: () => {},
    onMessage: () => {},
    onClose: () => {},
    close,
    buffered: () => options?.buffered?.() ?? 0,
    drained: () => options?.drained?.() ?? Promise.resolve(),
    pause: () => {},
    resume: () => {},
  }
  return {
    opened: { channel, transport },
    sent,
    sentBytes,
    deliver: (value) => onMessage?.(value),
    deliverBytes: (stream, data) => onBytes?.(stream, data),
    close,
    closedCount: () => closes,
  }
}

describe('HostLink stop settles pending work and cleans up (#11852)', () => {
  it('immediately rejects in-flight requests, downloads, uploads, and post-stop requests', async () => {
    const hostKey = await generateKeyPair()
    const key = await generateKeyPair()
    let uploadStarted!: () => void
    const gotUpload = new Promise<void>((resolve) => {
      uploadStarted = resolve
    })
    let drainBlocked = true
    const fake = makeFakeOpened({
      buffered: () => (drainBlocked ? 4 * 1024 * 1024 : 0),
      drained: () => {
        uploadStarted()
        // Never resolves on its own, proving stop() does not hang on a blocked upload drain.
        return new Promise<void>(() => {})
      },
    })

    const link = new HostLink({
      dial: async () => {
        throw new Error('Should not dial')
      },
      hostKey: hostKey.publicKey,
      key,
      hello: hello({ kind: 'web', version: '1.0.0-test', platform: 'linux' }),
      adopt: { opened: fake.opened, welcome: makeWelcome(), later: [] },
    })

    const states: LinkState[] = []
    const events: unknown[] = []
    link.onState((state) => states.push(state))
    link.onHostEvent((event) => events.push(event))
    link.start()
    expect(link.state.kind).toBe('connected')

    const acInFlight = new AbortController()
    const removeInFlightSpy = vi.spyOn(acInFlight.signal, 'removeEventListener')
    const inFlight = link.request('agents.install', { agentId: 'codex' }, acInFlight.signal)

    const acDownload = new AbortController()
    const removeDownloadSpy = vi.spyOn(acDownload.signal, 'removeEventListener')
    const download = link.request('files.read', { path: 'a.bin' }, acDownload.signal)

    const acUpload = new AbortController()
    const removeUploadSpy = vi.spyOn(acUpload.signal, 'removeEventListener')
    const upload = link.request(
      'files.write',
      { bytes: new Uint8Array(128).fill(7) },
      acUpload.signal,
    )

    // Let non-binary requests send and start the upload past HIGH_WATER.
    await expect.poll(() => fake.sent.length).toBeGreaterThanOrEqual(3)
    await gotUpload

    // Deliver the response header for `download` with a pending byte stream (never finished).
    const downloadReq = fake.sent.find(
      (msg) => (msg as { method?: string }).method === 'files.read',
    ) as { id: number }
    fake.deliver({
      type: 'response',
      id: downloadReq.id,
      result: { bytes: { $stream: 2, size: 100 } },
    })
    fake.deliverBytes(2, new Uint8Array([1, 2, 3]))

    drainBlocked = false
    link.stop()
    // Repeated stop() is idempotent.
    link.stop()

    await expect(inFlight).rejects.toMatchObject({
      name: 'PortRequestError',
      code: 'host_restarted',
    })
    await expect(download).rejects.toMatchObject({
      name: 'PortRequestError',
      code: 'host_restarted',
    })
    await expect(upload).rejects.toMatchObject({ name: 'PortRequestError', code: 'host_restarted' })

    // Requests after stop() fail immediately.
    await expect(link.request('sessions.list', {})).rejects.toMatchObject({
      name: 'PortRequestError',
      code: 'host_restarted',
    })

    // AbortSignal listeners were detached on stop().
    expect(removeInFlightSpy).toHaveBeenCalledWith('abort', expect.any(Function))
    expect(removeDownloadSpy).toHaveBeenCalledWith('abort', expect.any(Function))
    expect(removeUploadSpy).toHaveBeenCalledWith('abort', expect.any(Function))

    // Listeners were cleared and stop() does not emit a host-mandated `stopped` state.
    expect(states.map((s) => s.kind)).toEqual(['connecting', 'connected'])
    fake.deliver({ type: 'event', event: { type: 'session.updated' } })
    expect(events).toEqual([])
  })

  it('rejects queued requests and held terminal input on stop() while connecting', async () => {
    const hostKey = await generateKeyPair()
    const key = await generateKeyPair()
    const link = new HostLink({
      dial: () => new Promise<Transport>(() => {}),
      hostKey: hostKey.publicKey,
      key,
      hello: hello({ kind: 'web', version: '1.0.0-test', platform: 'linux' }),
    })
    link.start()
    expect(link.state.kind).toBe('connecting')

    const acQueued = new AbortController()
    const removeQueuedSpy = vi.spyOn(acQueued.signal, 'removeEventListener')
    const queued = link.request('sessions.list', {}, acQueued.signal)
    const heldInput = link.request('terminals.input', { id: 't1', data: 'ls\r' })

    link.stop()

    await expect(queued).rejects.toMatchObject({ name: 'PortRequestError', code: 'host_restarted' })
    await expect(heldInput).rejects.toMatchObject({
      name: 'PortRequestError',
      code: 'host_restarted',
    })
    expect(removeQueuedSpy).toHaveBeenCalledWith('abort', expect.any(Function))
  })
})

describe('HostLink welcomed() backlog replay ordering and deduplication (#11851)', () => {
  it('sends backlogged requests FIFO before connected listener requests and never duplicates them', async () => {
    const hostKey = await generateKeyPair()
    const key = await generateKeyPair()
    const fake = makeFakeOpened()
    const link = new HostLink({
      dial: async () => {
        throw new Error('Should not dial')
      },
      hostKey: hostKey.publicKey,
      key,
      hello: hello({ kind: 'web', version: '1.0.0-test', platform: 'linux' }),
      adopt: { opened: fake.opened, welcome: makeWelcome(), later: [] },
    })

    // Queue a request with nested params before the link connects.
    const queued = link.request('sessions.rename', { sessionId: 's1', title: 'Renamed' })

    // Synchronous request from an onState('connected') listener (like webApi hostInfo / bootstrap).
    let fromListener: Promise<unknown> | null = null
    link.onState((state) => {
      if (state.kind === 'connected') {
        fromListener = link.request('sessions.list', undefined)
      }
    })

    link.start()
    await tick()

    const requests = fake.sent.filter(
      (msg): msg is { type: 'request'; id: number; method: string } =>
        (msg as { type?: string }).type === 'request',
    )
    expect(requests.map((r) => [r.id, r.method])).toEqual([
      [1, 'sessions.rename'],
      [2, 'sessions.list'],
    ])

    fake.deliver({ type: 'response', id: 1, result: { ok: true } })
    fake.deliver({ type: 'response', id: 2, result: ['s1'] })
    await expect(queued).resolves.toEqual({ ok: true })
    await expect(fromListener!).resolves.toEqual(['s1'])
    link.stop()
  })

  it('keeps already-read requests intact on resume and replays only unread + queued before listener calls', async () => {
    const hostKey = await generateKeyPair()
    const key = await generateKeyPair()
    let readCount = 0
    let drop = (): void => {}
    let gate: Promise<void> = Promise.resolve()
    let wireRequests: { id: number; method: string }[] = []
    let activeChannel: Channel | null = null

    const dial = async (): Promise<Transport> => {
      await gate
      const handshake = await Handshake.create({
        role: 'responder',
        pattern: 'IK',
        staticKey: hostKey,
        accept: () => true,
      })
      let toDevice: (data: Uint8Array) => void = () => {}
      let closed: () => void = () => {}
      let channel: Channel | null = null
      drop = () => closed()
      return {
        send(frame) {
          if (channel) return void channel.receive(frame)
          void (async () => {
            await handshake.readMessage(frame)
            const reply = await handshake.writeMessage()
            channel = new Channel(await handshake.split(), {
              write: (out) => toDevice(out),
              message: (msg) => {
                if (msg.kind !== 'json') return
                const value = msg.value as {
                  type?: string
                  id?: number
                  method?: string
                  resume?: unknown
                }
                if (value.type === 'hello') {
                  activeChannel = channel
                  const resumed = value.resume ? { resumed: { request: readCount } } : {}
                  void channel?.send({
                    kind: 'json',
                    value: { ...makeWelcome(), resume: 'tok-1', ...resumed },
                  })
                  return
                }
                if (value.type === 'request' && typeof value.id === 'number' && value.method) {
                  wireRequests.push({ id: value.id, method: value.method })
                }
              },
              end: () => {},
            })
            toDevice(reply)
          })()
        },
        onMessage: (listener) => void (toDevice = listener),
        onClose: (listener) => void (closed = listener),
        close: () => {},
        buffered: () => 0,
        drained: async () => {},
        pause: () => {},
        resume: () => {},
      }
    }

    const link = new HostLink({
      dial,
      hostKey: hostKey.publicKey,
      key,
      hello: hello({ kind: 'web', version: '1.0.0-test', platform: 'linux' }),
      retryDelay: () => 0,
    })
    link.start()
    await expect.poll(() => link.state.kind).toBe('connected')

    const r1 = link.request('first.read', { n: 1 })
    const r2 = link.request('second.unread', { n: 2 })
    await expect.poll(() => wireRequests.length).toBe(2)

    // Drop after the host read id=1 only.
    readCount = 1
    wireRequests = []
    let releaseReconnect!: () => void
    gate = new Promise<void>((resolve) => {
      releaseReconnect = resolve
    })
    drop()
    await expect.poll(() => link.state.kind).toBe('reconnecting')

    const r3 = link.request('third.queued', { n: 3 })
    let fromConnected: Promise<unknown> | null = null
    link.onState((state) => {
      if (state.kind === 'connected') {
        fromConnected = link.request('fourth.listener', undefined)
      }
    })

    releaseReconnect()
    await expect.poll(() => link.state.kind).toBe('connected')
    await expect.poll(() => wireRequests.length).toBe(3)

    // id=1 was already read (not resent); unread r2 and queued r3 go before listener r4, once each.
    expect(wireRequests).toEqual([
      { id: 3, method: 'second.unread' },
      { id: 4, method: 'third.queued' },
      { id: 5, method: 'fourth.listener' },
    ])

    await activeChannel!.send({ kind: 'json', value: { type: 'response', id: 1, result: 'r1' } })
    await activeChannel!.send({ kind: 'json', value: { type: 'response', id: 3, result: 'r2' } })
    await activeChannel!.send({ kind: 'json', value: { type: 'response', id: 4, result: 'r3' } })
    await activeChannel!.send({ kind: 'json', value: { type: 'response', id: 5, result: 'r4' } })

    await expect(r1).resolves.toBe('r1')
    await expect(r2).resolves.toBe('r2')
    await expect(r3).resolves.toBe('r3')
    await expect(fromConnected!).resolves.toBe('r4')
    link.stop()
  })

  it('preserves unsent backlogged requests for the next connection if the link drops mid-replay', async () => {
    const hostKey = await generateKeyPair()
    const key = await generateKeyPair()
    let uploadDrainGate!: () => void
    const dropSession1 = { fn: (): void => {} }
    let attempt = 0
    const session2Requests: { id: number; method: string }[] = []
    let session2Channel: Channel | null = null

    const dial = async (): Promise<Transport> => {
      const currentAttempt = ++attempt
      const handshake = await Handshake.create({
        role: 'responder',
        pattern: 'IK',
        staticKey: hostKey,
        accept: () => true,
      })
      let toDevice: (data: Uint8Array) => void = () => {}
      let closed: () => void = () => {}
      let channel: Channel | null = null
      if (currentAttempt === 1) dropSession1.fn = () => closed()
      return {
        send(frame) {
          if (channel) return void channel.receive(frame)
          void (async () => {
            await handshake.readMessage(frame)
            const reply = await handshake.writeMessage()
            channel = new Channel(await handshake.split(), {
              write: (out) => toDevice(out),
              message: (msg) => {
                if (msg.kind !== 'json') return
                const value = msg.value as { type?: string; id?: number; method?: string }
                if (value.type === 'hello') {
                  if (currentAttempt === 2) session2Channel = channel
                  void channel?.send({
                    kind: 'json',
                    value: { ...makeWelcome(), resume: `tok-${currentAttempt}` },
                  })
                  return
                }
                if (value.type === 'request' && typeof value.id === 'number' && value.method) {
                  if (currentAttempt === 2) {
                    session2Requests.push({ id: value.id, method: value.method })
                  }
                }
              },
              end: () => {},
            })
            toDevice(reply)
          })()
        },
        onMessage: (listener) => void (toDevice = listener),
        onClose: (listener) => void (closed = listener),
        close: () => {},
        buffered: () => (currentAttempt === 1 ? 4 * 1024 * 1024 : 0),
        drained: () =>
          currentAttempt === 1
            ? new Promise<void>((resolve) => {
                uploadDrainGate = resolve
                // Drop session 1 while the first backlogged upload is still in progress.
                queueMicrotask(() => dropSession1.fn())
              })
            : Promise.resolve(),
        pause: () => {},
        resume: () => {},
      }
    }

    const link = new HostLink({
      dial,
      hostKey: hostKey.publicKey,
      key,
      hello: hello({ kind: 'web', version: '1.0.0-test', platform: 'linux' }),
      retryDelay: () => 0,
    })

    // Queue an upload-bearing request before connecting: on session 1 it drops before getting an id.
    const uploadReq = link.request('files.write', { bytes: new Uint8Array(64).fill(9) })
    link.start()

    await expect.poll(() => attempt).toBe(2)
    await expect.poll(() => session2Requests.length).toBe(1)
    expect(session2Requests).toEqual([{ id: 1, method: 'files.write' }])

    await session2Channel!.send({
      kind: 'json',
      value: { type: 'response', id: 1, result: { written: true } },
    })
    await expect(uploadReq).resolves.toEqual({ written: true })
    uploadDrainGate?.()
    link.stop()
  })
})

describe('HostLink route move/promote non-resumed session notification (#11843)', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] }))
  afterEach(() => void vi.useRealTimers())

  async function setupMoveHarness(options: {
    fastUpInitially?: boolean
    fastMode: 'no-resume' | 'resumed' | 'drop-before-welcome'
    promoteMode?: 'no-resume' | 'resumed'
  }) {
    const hostKey = await generateKeyPair()
    const key = await generateKeyPair()
    let fastUp = options.fastUpInitially ?? false
    const fastRequests: { id: number; method: string }[] = []
    let fastChannel: Channel | null = null
    let slowChannel: Channel | null = null

    const makeRoute = (kind: 'slow' | 'fast'): LinkRoute => ({
      key: `relay ${kind}`,
      relay: true,
      dial: async () => {
        if (kind === 'fast' && !fastUp) throw new Error('Route unavailable')
        const handshake = await Handshake.create({
          role: 'responder',
          pattern: 'IK',
          staticKey: hostKey,
          accept: () => true,
        })
        let toDevice: (data: Uint8Array) => void = () => {}
        let closed: () => void = () => {}
        let channel: Channel | null = null
        return {
          send(frame) {
            if (channel) return void channel.receive(frame)
            void (async () => {
              await handshake.readMessage(frame)
              const reply = await handshake.writeMessage()
              channel = new Channel(await handshake.split(), {
                write: (out) => toDevice(out),
                message: (msg) => {
                  if (msg.kind !== 'json') return
                  const value = msg.value as {
                    type?: string
                    id?: number
                    method?: string
                    resume?: unknown
                  }
                  if (kind === 'slow') {
                    slowChannel = channel
                    if (value.type === 'hello') {
                      void channel?.send({
                        kind: 'json',
                        value: { ...makeWelcome(), resume: 'tok-slow' },
                      })
                    } else if (value.type === 'standby.promote') {
                      const resumed =
                        options.promoteMode === 'resumed' ? { resumed: { request: 0 } } : {}
                      void channel?.send({
                        kind: 'json',
                        value: { ...makeWelcome(), resume: 'tok-promoted', ...resumed },
                      })
                    }
                    return
                  }
                  fastChannel = channel
                  if (value.type === 'hello') {
                    if (options.fastMode === 'drop-before-welcome') {
                      closed()
                      return
                    }
                    const resumed =
                      options.fastMode === 'resumed' && value.resume
                        ? { resumed: { request: 0 } }
                        : {}
                    void channel?.send({
                      kind: 'json',
                      value: { ...makeWelcome(), resume: 'tok-fast', ...resumed },
                    })
                    return
                  }
                  if (value.type === 'request' && typeof value.id === 'number' && value.method) {
                    fastRequests.push({ id: value.id, method: value.method })
                  }
                },
                end: () => {},
              })
              // Advance fake Date so slow route has 250ms handshake and fast route has 10ms.
              vi.advanceTimersByTime(kind === 'slow' ? 250 : 10)
              toDevice(reply)
            })()
          },
          onMessage: (listener) => void (toDevice = listener),
          onClose: (listener) => void (closed = listener),
          close: () => {},
          buffered: () => 0,
          drained: async () => {},
          pause: () => {},
          resume: () => {},
        }
      },
    })

    const states: LinkState[] = []
    const routes: (string | null)[] = []
    const link = new HostLink({
      dial: makeRoute('slow').dial,
      routes: () => [makeRoute('slow'), makeRoute('fast')],
      hostKey: hostKey.publicKey,
      key,
      hello: hello({ kind: 'web', version: '1.0.0-test', platform: 'linux' }),
      onRoute: (route) => routes.push(route?.key ?? null),
      retryDelay: () => 0,
    })
    link.onState((state) => states.push(state))
    link.start()
    await expect.poll(() => link.state.kind).toBe('connected')
    expect(link.currentRoute?.key).toBe('relay slow')

    return {
      link,
      states,
      routes,
      fastRequests,
      enableFast: () => {
        fastUp = true
      },
      fastChannel: () => fastChannel,
      slowChannel: () => slowChannel,
    }
  }

  it('reports reconnecting(kept=false) before connected when move() receives a fresh non-resumed session', async () => {
    const harness = await setupMoveHarness({ fastMode: 'no-resume' })
    const oldInFlight = harness.link.request('sessions.list', {})
    oldInFlight.catch(() => {})
    await tick()

    harness.states.length = 0
    harness.enableFast()
    harness.link.wake()

    await expect.poll(() => harness.link.currentRoute?.key).toBe('relay fast')
    await expect(oldInFlight).rejects.toMatchObject({ code: 'host_restarted' })
    expect(
      harness.states.map((s) => (s.kind === 'reconnecting' ? `reconnecting:${s.kept}` : s.kind)),
    ).toEqual(['reconnecting:false', 'connected'])
    harness.link.stop()
  })

  it('does not emit reconnecting(kept=false) when move() successfully resumes the session', async () => {
    const harness = await setupMoveHarness({ fastMode: 'resumed' })
    harness.states.length = 0
    harness.enableFast()
    harness.link.wake()

    await expect.poll(() => harness.link.currentRoute?.key).toBe('relay fast')
    expect(harness.states.map((s) => s.kind)).toEqual(['connected'])
    harness.link.stop()
  })

  it('reports reconnecting(kept=false) before connected when fallback promote() receives a non-resumed session', async () => {
    const harness = await setupMoveHarness({
      fastMode: 'drop-before-welcome',
      promoteMode: 'no-resume',
    })
    harness.states.length = 0
    harness.enableFast()
    harness.link.wake()

    await expect.poll(() => harness.states.length).toBeGreaterThanOrEqual(2)
    expect(harness.link.currentRoute?.key).toBe('relay slow')
    expect(
      harness.states.map((s) => (s.kind === 'reconnecting' ? `reconnecting:${s.kept}` : s.kind)),
    ).toEqual(['reconnecting:false', 'connected'])
    harness.link.stop()
  })
})

describe('HostLink onMessage listener isolation (#11916)', () => {
  async function connectRealChannel() {
    const hostKey = await generateKeyPair()
    const key = await generateKeyPair()
    let responderChannel: Channel | null = null
    let toDevice: ((frame: Uint8Array) => void) | null = null
    let deviceOnClose: (() => void) | null = null
    let transportClosed = 0

    const dial = async (): Promise<Transport> => {
      const handshake = await Handshake.create({
        role: 'responder',
        pattern: 'IK',
        staticKey: hostKey,
        accept: () => true,
      })
      return {
        send(frame) {
          if (responderChannel) return void responderChannel.receive(frame)
          void (async () => {
            await handshake.readMessage(frame)
            const reply = await handshake.writeMessage()
            responderChannel = new Channel(await handshake.split(), {
              write: (out) => toDevice?.(out),
              message: (msg) => {
                if (msg.kind !== 'json') return
                const value = msg.value as { type?: string; id?: number; method?: string }
                if (value.type === 'hello') {
                  void responderChannel?.send({ kind: 'json', value: makeWelcome() })
                } else if (value.type === 'request' && typeof value.id === 'number') {
                  void responderChannel?.send({
                    kind: 'json',
                    value: { type: 'response', id: value.id, result: { ok: value.method } },
                  })
                }
              },
              end: () => {},
            })
            toDevice?.(reply)
          })()
        },
        onMessage: (listener) => {
          toDevice = listener
        },
        onClose: (listener) => {
          deviceOnClose = listener
        },
        close: () => {
          transportClosed++
          deviceOnClose?.()
        },
        buffered: () => 0,
        drained: async () => {},
        pause: () => {},
        resume: () => {},
      }
    }

    const link = new HostLink({
      dial,
      hostKey: hostKey.publicKey,
      key,
      hello: hello({ kind: 'web', version: '1.0.0-test', platform: 'linux' }),
      retryDelay: () => 60_000,
    })
    link.start()
    await expect.poll(() => link.state.kind).toBe('connected')

    return {
      link,
      sendFromHost: (value: unknown) => responderChannel!.send({ kind: 'json', value }),
      injectRawFrame: (frame: Uint8Array) => toDevice?.(frame),
      transportClosed: () => transportClosed,
    }
  }

  it('catches throwing onMessage listeners without closing the channel or logging message payloads', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { link, sendFromHost, transportClosed } = await connectRealChannel()
    try {
      const boom = new Error('storage quota exceeded')
      const receivedBySecond: Record<string, unknown>[] = []

      link.onMessage(() => {
        throw boom
      })
      link.onMessage((message) => {
        receivedBySecond.push(message)
      })

      await sendFromHost({ type: 'renamed', name: 'Private-Payload-Marker' })
      await sendFromHost({ type: 'renamed', name: 'Second-Message' })

      await expect.poll(() => receivedBySecond.length).toBe(2)
      expect(receivedBySecond).toEqual([
        { type: 'renamed', name: 'Private-Payload-Marker' },
        { type: 'renamed', name: 'Second-Message' },
      ])
      expect(link.state.kind).toBe('connected')
      expect(transportClosed()).toBe(0)

      // Subsequent RPC requests over the same channel still succeed.
      await expect(link.request('sessions.list', {})).resolves.toEqual({ ok: 'sessions.list' })

      expect(errorSpy).toHaveBeenCalledTimes(2)
      for (const args of errorSpy.mock.calls) {
        expect(args).toContain(boom)
        const serialized = args
          .map((arg) => (arg instanceof Error ? arg.message : String(arg)))
          .join(' ')
        expect(serialized).not.toContain('Private-Payload-Marker')
        expect(serialized).not.toContain('Second-Message')
      }
    } finally {
      link.stop()
      errorSpy.mockRestore()
    }
  })

  it('still closes the channel on protocol errors', async () => {
    const { link, injectRawFrame, transportClosed } = await connectRealChannel()
    try {
      // Send a corrupted Noise transport frame that fails AEAD decryption.
      injectRawFrame(new Uint8Array(64).fill(0xaa))

      await expect.poll(() => link.state.kind).toBe('reconnecting')
      expect(transportClosed()).toBeGreaterThanOrEqual(1)
    } finally {
      link.stop()
    }
  })
})

describe('dialWebSocket and HostLink bounded dial timeouts and stale connect superseding (#12361)', () => {
  function makeHungWebSocket() {
    const listeners = new Map<string, Set<() => void>>()
    let closeCalls = 0
    const socket = {
      CONNECTING: 0,
      OPEN: 1,
      CLOSING: 2,
      CLOSED: 3,
      readyState: 0,
      binaryType: 'arraybuffer' as const,
      bufferedAmount: 0,
      protocol: '',
      url: 'wss://hung.test/channel',
      addEventListener: (type: string, fn: () => void) => {
        let set = listeners.get(type)
        if (!set) {
          set = new Set()
          listeners.set(type, set)
        }
        set.add(fn)
      },
      removeEventListener: (type: string, fn: () => void) => {
        listeners.get(type)?.delete(fn)
      },
      send: () => {},
      close: () => {
        closeCalls++
        // Intentionally do not fire 'close' to test the worst-case hung socket.
      },
    } as unknown as WebSocket
    return {
      socket,
      closeCalls: () => closeCalls,
      fireOpen: () => {
        ;(socket as { readyState: number }).readyState = 1
        for (const fn of [...(listeners.get('open') ?? [])]) fn()
      },
    }
  }

  async function makeWorkingTransport(hostKey: Awaited<ReturnType<typeof generateKeyPair>>) {
    const handshake = await Handshake.create({
      role: 'responder',
      pattern: 'IK',
      staticKey: hostKey,
      accept: () => true,
    })
    let toDevice: ((frame: Uint8Array) => void) | null = null
    let onClose: (() => void) | null = null
    let channel: Channel | null = null
    return {
      send(frame: Uint8Array) {
        if (channel) return void channel.receive(frame)
        void (async () => {
          await handshake.readMessage(frame)
          const reply = await handshake.writeMessage()
          channel = new Channel(await handshake.split(), {
            write: (out) => toDevice?.(out),
            message: (msg) => {
              if (msg.kind === 'json' && (msg.value as { type?: string }).type === 'hello') {
                void channel?.send({
                  kind: 'json',
                  value: { ...makeWelcome(), resume: 'tok-ok' },
                })
              }
            },
            end: () => {},
          })
          toDevice?.(reply)
        })()
      },
      onMessage: (listener: (frame: Uint8Array) => void) => {
        toDevice = listener
      },
      onClose: (listener: () => void) => {
        onClose = listener
      },
      close: () => {
        onClose?.()
      },
      buffered: () => 0,
      drained: async () => {},
      pause: () => {},
      resume: () => {},
    } satisfies Transport
  }

  it('times out dialWebSocket on a hung socket, closes the socket, and closes late opens', async () => {
    vi.useFakeTimers()
    try {
      const hung = makeHungWebSocket()
      const dial = dialWebSocket('wss://hung.test/channel', undefined, {
        timeoutMs: 250,
        openSocket: () => hung.socket,
      })

      const attempt = dial()
      const expectation = expect(attempt).rejects.toThrow(/timed out/i)
      await vi.advanceTimersByTimeAsync(250)
      await expectation
      expect(hung.closeCalls()).toBe(1)

      // A late open after timeout must immediately close the socket again rather than leaking.
      hung.fireOpen()
      await Promise.resolve()
      expect(hung.closeCalls()).toBe(2)

      // Aborting via call-time AbortSignal closes the socket immediately with AbortError.
      const hung2 = makeHungWebSocket()
      const dial2 = dialWebSocket('wss://hung.test/channel', undefined, {
        timeoutMs: 10_000,
        openSocket: () => hung2.socket,
      })
      const ac = new AbortController()
      const attempt2 = dial2(ac.signal)
      ac.abort()
      await expect(attempt2).rejects.toMatchObject({ name: 'AbortError' })
      expect(hung2.closeCalls()).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('times out a hung dial in HostLink.race(), retries with backoff, and closes late transports', async () => {
    const hostKey = await generateKeyPair()
    const key = await generateKeyPair()
    let dials = 0
    let resolveLate!: (transport: Transport) => void
    let lateClosed = 0
    const lateTransport: Transport = {
      send: () => {},
      onMessage: () => {},
      onClose: () => {},
      close: () => {
        lateClosed++
      },
      buffered: () => 0,
      drained: async () => {},
      pause: () => {},
      resume: () => {},
    }

    const link = new HostLink({
      dial: () => {
        dials++
        if (dials === 1) {
          return new Promise<Transport>((resolve) => {
            resolveLate = resolve
          })
        }
        return makeWorkingTransport(hostKey)
      },
      hostKey: hostKey.publicKey,
      key,
      hello: hello({ kind: 'web', version: '1.0.0-test', platform: 'linux' }),
      // Short for the dial that hangs alone: the next one's handshake takes real time.
      get dialTimeoutMs() {
        return dials === 0 ? 40 : 10_000
      },
      retryDelay: () => 10,
    })

    link.start()
    await expect.poll(() => link.state.kind, { timeout: 5_000 }).toBe('connected')
    expect(dials).toBe(2)

    // Resolving the timed-out first dial late must close its transport immediately.
    resolveLate(lateTransport)
    await tick()
    expect(lateClosed).toBe(1)
    link.stop()
  })

  it('allows wake() and recheckRoutes() to supersede stale connecting attempts without thrashing fresh ones', async () => {
    const hostKey = await generateKeyPair()
    const key = await generateKeyPair()
    let dials = 0
    const abortedSignals: boolean[] = []

    const makeLink = () =>
      new HostLink({
        dial: (signal) => {
          const idx = ++dials
          if (idx === 1) {
            signal?.addEventListener('abort', () => abortedSignals.push(true), { once: true })
            return new Promise<Transport>(() => {})
          }
          return makeWorkingTransport(hostKey)
        },
        hostKey: hostKey.publicKey,
        key,
        hello: hello({ kind: 'web', version: '1.0.0-test', platform: 'linux' }),
        dialTimeoutMs: 60_000,
        staleConnectMs: 30,
        retryDelay: () => 60_000,
      })

    // 1. wake() ignores a fresh attempt (< staleConnectMs) and supersedes once stale.
    const link1 = makeLink()
    link1.start()
    expect(dials).toBe(1)
    link1.wake()
    expect(dials).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 45))
    link1.wake()
    await expect.poll(() => link1.state.kind, { timeout: 5_000 }).toBe('connected')
    expect(dials).toBe(2)
    expect(abortedSignals).toEqual([true])
    link1.stop()

    // 2. recheckRoutes() supersedes a stale connecting attempt as well.
    dials = 0
    abortedSignals.length = 0
    const link2 = makeLink()
    link2.start()
    expect(dials).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 45))
    link2.recheckRoutes()
    await expect.poll(() => link2.state.kind, { timeout: 5_000 }).toBe('connected')
    expect(dials).toBe(2)
    expect(abortedSignals).toEqual([true])
    link2.stop()
  })

  it('times out a hung dial in HostLink.probe() so comparing clears and drained() can still move routes', async () => {
    const hostKey = await generateKeyPair()
    const key = await generateKeyPair()
    let altMode: 'hung' | 'working' = 'hung'
    let altDials = 0
    let altAborted = 0
    let resolveLateProbe!: (transport: Transport) => void
    let lateProbeClosed = 0
    const lateProbeTransport: Transport = {
      send: () => {},
      onMessage: () => {},
      onClose: () => {},
      close: () => {
        lateProbeClosed++
      },
      buffered: () => 0,
      drained: async () => {},
      pause: () => {},
      resume: () => {},
    }

    const primaryRoute: LinkRoute = {
      key: 'relay primary',
      relay: true,
      dial: () => makeWorkingTransport(hostKey),
    }
    const altRoute: LinkRoute = {
      key: 'relay alt',
      relay: true,
      dial: (signal) => {
        altDials++
        if (altMode === 'hung') {
          signal?.addEventListener('abort', () => altAborted++, { once: true })
          return new Promise<Transport>((resolve) => {
            resolveLateProbe = resolve
          })
        }
        return makeWorkingTransport(hostKey)
      },
    }

    let routes: LinkRoute[] = [primaryRoute]
    const link = new HostLink({
      dial: primaryRoute.dial,
      routes: () => routes,
      hostKey: hostKey.publicKey,
      key,
      hello: hello({ kind: 'web', version: '1.0.0-test', platform: 'linux' }),
      // Short for the dial that hangs alone: the working one's handshake takes real time.
      get probeTimeoutMs() {
        return altMode === 'hung' ? 40 : 10_000
      },
      retryDelay: () => 60_000,
    })

    link.start()
    await expect.poll(() => link.state.kind, { timeout: 5_000 }).toBe('connected')
    expect(link.currentRoute?.key).toBe('relay primary')

    // Start a route comparison where altRoute hangs in dial(); probe() must time out cleanly.
    routes = [primaryRoute, altRoute]
    link.recheckRoutes()
    await expect.poll(() => altDials, { timeout: 5_000 }).toBe(1)
    await expect.poll(() => altAborted, { timeout: 5_000 }).toBe(1)

    // Late resolution of the timed-out probe closes its transport immediately.
    resolveLateProbe(lateProbeTransport)
    await tick()
    expect(lateProbeClosed).toBe(1)

    // Because comparing cleared, a subsequent drained() call runs a new comparison and moves to altRoute.
    altMode = 'working'
    let left = false
    link.drained('relay primary', () => {
      left = true
    })
    await expect.poll(() => link.currentRoute?.key, { timeout: 5_000 }).toBe('relay alt')
    expect(left).toBe(false)
    expect(altDials).toBe(2)
    link.stop()
  })
})

describe('HostLink background Control Lane P2P upgrade and single-PC dual-channel reuse', () => {
  const TEST_SDP = [
    'v=0',
    'o=- 1 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    'a=mid:0',
  ].join('\r\n')

  class LinkedFakeChannel implements DataChannelLike {
    binaryType = 'arraybuffer'
    readyState = 'connecting'
    bufferedAmount = 0
    bufferedAmountLowThreshold = 0
    onopen: ((event: unknown) => void) | null = null
    onmessage: ((event: { data: unknown }) => void) | null = null
    onclose: ((event: unknown) => void) | null = null
    onerror: ((event: unknown) => void) | null = null
    onbufferedamountlow: ((event: unknown) => void) | null = null
    peer: LinkedFakeChannel | null = null
    closed = false

    constructor(readonly label: string) {}

    open(): void {
      if (this.closed) return
      this.readyState = 'open'
      this.onopen?.(null)
    }

    send(data: Uint8Array): void {
      if (this.closed || !this.peer || this.peer.closed) return
      const copy = data.slice()
      queueMicrotask(() => {
        if (!this.peer?.closed) this.peer?.onmessage?.({ data: copy })
      })
    }

    close(): void {
      if (this.closed) return
      this.closed = true
      this.readyState = 'closed'
      this.onclose?.(null)
      const other = this.peer
      if (other && !other.closed) {
        queueMicrotask(() => other.close())
      }
    }
  }

  class LinkedFakePc implements RtcPeerConnection {
    connectionState = 'new'
    iceConnectionState = 'new'
    localDescription: RtcSessionDescription | null = null
    onicecandidate: ((event: { candidate: RtcIceCandidateInit | null }) => void) | null = null
    ondatachannel: ((event: { channel: DataChannelLike }) => void) | null = null
    onconnectionstatechange: ((event: unknown) => void) | null = null
    oniceconnectionstatechange: ((event: unknown) => void) | null = null
    remotePeer: LinkedFakePc | null = null
    readonly pendingChannels: LinkedFakeChannel[] = []
    closed = false

    constructor(readonly config: RtcConfig) {}

    createDataChannel(label: string): DataChannelLike {
      const ch = new LinkedFakeChannel(label)
      if (this.remotePeer && this.connectionState === 'connected') {
        const remote = new LinkedFakeChannel(label)
        ch.peer = remote
        remote.peer = ch
        const peer = this.remotePeer
        queueMicrotask(() => {
          peer.ondatachannel?.({ channel: remote })
          ch.open()
          remote.open()
        })
      } else {
        this.pendingChannels.push(ch)
      }
      return ch
    }

    async createOffer(): Promise<RtcSessionDescription> {
      return { type: 'offer', sdp: TEST_SDP }
    }

    async createAnswer(): Promise<RtcSessionDescription> {
      return { type: 'answer', sdp: TEST_SDP }
    }

    async setLocalDescription(desc?: RtcSessionDescription): Promise<void> {
      this.localDescription = desc ?? { type: 'offer', sdp: TEST_SDP }
    }

    async setRemoteDescription(): Promise<void> {}

    async addIceCandidate(): Promise<void> {}

    connectWith(other: LinkedFakePc): void {
      this.remotePeer = other
      other.remotePeer = this
      this.connectionState = 'connected'
      other.connectionState = 'connected'
      this.onconnectionstatechange?.(null)
      other.onconnectionstatechange?.(null)
      for (const ch of this.pendingChannels.splice(0)) {
        const remote = new LinkedFakeChannel(ch.label)
        ch.peer = remote
        remote.peer = ch
        other.ondatachannel?.({ channel: remote })
        ch.open()
        remote.open()
      }
    }

    close(): void {
      if (this.closed) return
      this.closed = true
      this.connectionState = 'closed'
    }
  }

  it('upgrades a relay Control Lane to P2P via resumeToken without losing RPCs and reuses one PC for Data Lane', async () => {
    const hostKey = await generateKeyPair()
    const deviceKey = await generateKeyPair()
    const devicePeers: LinkedFakePc[] = []
    const hostPeers: LinkedFakePc[] = []

    const tryPairPeers = (): void => {
      const d = devicePeers.find((p) => !p.remotePeer && !p.closed)
      const h = hostPeers.find((p) => !p.remotePeer && !p.closed)
      if (d && h) queueMicrotask(() => d.connectWith(h))
    }

    const deviceSys: PeerSystem = {
      stun: () => [],
      create: (cfg) => {
        const pc = new LinkedFakePc(cfg)
        devicePeers.push(pc)
        tryPairPeers()
        return pc
      },
    }
    const hostSys: PeerSystem = {
      stun: () => [],
      create: (cfg) => {
        const pc = new LinkedFakePc(cfg)
        hostPeers.push(pc)
        tryPairPeers()
        return pc
      },
    }

    let activeHostChannel: Channel | null = null
    let lastRequestRead = 0
    const acceptedLabels: string[] = []
    const acceptedDataTransports: Transport[] = []

    const hostAnswers = new PeerAnswers({
      system: hostSys,
      send: (msg) => {
        void activeHostChannel?.send({ kind: 'json', value: msg })
      },
      accept: (transport, label) => {
        acceptedLabels.push(label)
        if (label === P2P_LABEL) {
          attachHostResponder(transport)
        } else {
          acceptedDataTransports.push(transport)
        }
      },
    })

    const attachHostResponder = (transport: Transport): void => {
      void (async () => {
        const handshake = await Handshake.create({
          role: 'responder',
          pattern: 'IK',
          staticKey: hostKey,
          accept: () => true,
        })
        let channel: Channel | null = null
        transport.onMessage((frame) => {
          if (channel) return void channel.receive(frame)
          void (async () => {
            await handshake.readMessage(frame)
            const reply = await handshake.writeMessage()
            channel = new Channel(await handshake.split(), {
              write: (out) => transport.send(out),
              message: (msg) => {
                if (msg.kind !== 'json') return
                const val = msg.value as Record<string, unknown>
                if (val.type === 'hello') {
                  activeHostChannel = channel
                  const resumed = val.resume ? { request: lastRequestRead } : undefined
                  void channel?.send({
                    kind: 'json',
                    value: {
                      ...makeWelcome(),
                      protocol: 3,
                      features: [P2P_FEATURE, P2P_DATA_FEATURE],
                      resume: 'tok-p2p-resume',
                      ...(resumed ? { resumed } : {}),
                    },
                  })
                  return
                }
                if (isP2pMessage(val)) {
                  const sig = parseP2p(val)
                  if (sig) hostAnswers.signal(sig)
                  return
                }
                if (val.type === 'request' && typeof val.id === 'number') {
                  lastRequestRead = val.id
                  void channel?.send({
                    kind: 'json',
                    value: {
                      type: 'response',
                      id: val.id,
                      result: { echoed: val.method, onP2p: acceptedLabels.includes(P2P_LABEL) },
                    },
                  })
                }
              },
              end: () => {},
            })
            transport.send(reply)
          })()
        })
      })()
    }

    const makeRelayTransport = (): Promise<Transport> => {
      let deviceIn: ((data: Uint8Array) => void) | null = null
      let hostIn: ((data: Uint8Array) => void) | null = null
      const hostSide: Transport = {
        send: (f) => queueMicrotask(() => deviceIn?.(f)),
        onMessage: (l) => {
          hostIn = l
        },
        onClose: () => {},
        close: () => {},
        buffered: () => 0,
        drained: async () => {},
        pause: () => {},
        resume: () => {},
      }
      const deviceSide: Transport = {
        send: (f) => queueMicrotask(() => hostIn?.(f)),
        onMessage: (l) => {
          deviceIn = l
        },
        onClose: () => {},
        close: () => {},
        buffered: () => 0,
        drained: async () => {},
        pause: () => {},
        resume: () => {},
      }
      attachHostResponder(hostSide)
      return Promise.resolve(deviceSide)
    }

    const routeHistory: (string | null)[] = []
    const punches: boolean[] = []
    const relayRoute: LinkRoute = {
      key: 'relay https://relay.example.test',
      relay: true,
      dial: () => makeRelayTransport(),
    }

    const link = new HostLink({
      dial: relayRoute.dial,
      routes: () => [relayRoute],
      hostKey: hostKey.publicKey,
      key: deviceKey,
      hello: hello({ kind: 'web', version: '1.0.0-test', platform: 'linux' }),
      peers: deviceSys,
      compareAfterMs: 30,
      punched: (opened) => punches.push(opened),
      onRoute: (r) => routeHistory.push(r?.key ?? null),
    })

    link.start()
    // Connects on relay first, then automatically upgrades Control Lane in the background to P2P!
    await expect.poll(() => link.currentRoute?.key, { timeout: 5_000 }).toBe('p2p')
    expect(routeHistory).toEqual([relayRoute.key, 'p2p'])
    expect(devicePeers).toHaveLength(1)
    expect(punches).toEqual([true])

    // Control Lane RPC works over the upgraded P2P session.
    const rpcRes = await link.request('host.ping', {})
    expect(rpcRes).toEqual({ echoed: 'host.ping', onP2p: true })

    // Data Lane (`kettu-data`) reuses the EXACT same single RTCPeerConnection with 0 extra ICE offers!
    const dataTransport = await link.openP2pDataTransport()
    await expect.poll(() => acceptedLabels).toEqual([P2P_LABEL, P2P_DATA_LABEL])
    expect(devicePeers).toHaveLength(1)
    expect(hostPeers).toHaveLength(1)
    expect(punches).toEqual([true])

    const gotBytes = new Promise<Uint8Array>((resolve) => {
      acceptedDataTransports[0]!.onMessage((b) => resolve(b))
    })
    dataTransport.send(Uint8Array.of(1, 2, 3, 4))
    expect(Array.from(await gotBytes)).toEqual([1, 2, 3, 4])

    dataTransport.close()
    link.stop()
    hostAnswers.close()
  })

  it('sends standby:keep on relay->P2P upgrade and immediately promotes warm relay standby if P2P drops', async () => {
    const hostKey = await generateKeyPair()
    const deviceKey = await generateKeyPair()
    const devicePeers: LinkedFakePc[] = []
    const hostPeers: LinkedFakePc[] = []
    const tryPairPeers = (): void => {
      const d = devicePeers.find((p) => !p.remotePeer && !p.closed)
      const h = hostPeers.find((p) => !p.remotePeer && !p.closed)
      if (d && h) queueMicrotask(() => d.connectWith(h))
    }
    const deviceSys: PeerSystem = {
      stun: () => [],
      create: (cfg) => {
        const pc = new LinkedFakePc(cfg)
        devicePeers.push(pc)
        tryPairPeers()
        return pc
      },
    }
    const hostSys: PeerSystem = {
      stun: () => [],
      create: (cfg) => {
        const pc = new LinkedFakePc(cfg)
        hostPeers.push(pc)
        tryPairPeers()
        return pc
      },
    }

    let relayHostChannel: Channel | null = null
    let activeP2pDeviceTransport: Transport | null = null
    let p2pHelloStandby: unknown = undefined
    let standbyPromotes = 0
    let relayDials = 0
    let relayClosed = 0

    const hostAnswers = new PeerAnswers({
      system: hostSys,
      send: (msg) => void relayHostChannel?.send({ kind: 'json', value: msg }),
      accept: (transport, label) => {
        if (label === P2P_LABEL) attachResponder(transport, 'p2p')
      },
    })

    const attachResponder = (transport: Transport, kind: 'relay' | 'p2p'): void => {
      void (async () => {
        const handshake = await Handshake.create({
          role: 'responder',
          pattern: 'IK',
          staticKey: hostKey,
          accept: () => true,
        })
        let channel: Channel | null = null
        transport.onMessage((frame) => {
          if (channel) return void channel.receive(frame)
          void (async () => {
            await handshake.readMessage(frame)
            const reply = await handshake.writeMessage()
            channel = new Channel(await handshake.split(), {
              write: (out) => transport.send(out),
              message: (msg) => {
                if (msg.kind !== 'json') return
                const val = msg.value as Record<string, unknown>
                if (val.type === 'hello') {
                  if (kind === 'relay') relayHostChannel = channel
                  else p2pHelloStandby = val.standby
                  void channel?.send({
                    kind: 'json',
                    value: {
                      ...makeWelcome(),
                      protocol: 3,
                      features: [P2P_FEATURE, P2P_DATA_FEATURE, STANDBY_FEATURE],
                      resume: `tok-${kind}`,
                      ...(val.resume ? { resumed: { request: 0 } } : {}),
                    },
                  })
                  return
                }
                if (val.type === 'standby.promote') {
                  standbyPromotes++
                  void channel?.send({
                    kind: 'json',
                    value: {
                      ...makeWelcome(),
                      protocol: 3,
                      features: [P2P_FEATURE, P2P_DATA_FEATURE, STANDBY_FEATURE],
                      resume: 'tok-promoted',
                      resumed: { request: 0 },
                    },
                  })
                  return
                }
                if (isP2pMessage(val)) {
                  const sig = parseP2p(val)
                  if (sig) hostAnswers.signal(sig)
                }
              },
              end: () => {},
            })
            transport.send(reply)
          })()
        })
      })()
    }

    const relayRoute: LinkRoute = {
      key: 'relay https://relay.standby.test',
      relay: true,
      dial: () => {
        relayDials++
        let deviceIn: ((data: Uint8Array) => void) | null = null
        let hostIn: ((data: Uint8Array) => void) | null = null
        const hostSide: Transport = {
          send: (f) => queueMicrotask(() => deviceIn?.(f)),
          onMessage: (l) => void (hostIn = l),
          onClose: () => {},
          close: () => {},
          buffered: () => 0,
          drained: async () => {},
          pause: () => {},
          resume: () => {},
        }
        const deviceSide: Transport = {
          send: (f) => queueMicrotask(() => hostIn?.(f)),
          onMessage: (l) => void (deviceIn = l),
          onClose: () => {},
          close: () => {
            relayClosed++
          },
          buffered: () => 0,
          drained: async () => {},
          pause: () => {},
          resume: () => {},
        }
        attachResponder(hostSide, 'relay')
        return Promise.resolve(deviceSide)
      },
    }

    const origOpen = deviceSys.create.bind(deviceSys)
    deviceSys.create = (cfg) => {
      const pc = origOpen(cfg) as LinkedFakePc
      const origCreateDc = pc.createDataChannel.bind(pc)
      pc.createDataChannel = (label) => {
        const dc = origCreateDc(label) as LinkedFakeChannel
        if (label === P2P_LABEL) {
          activeP2pDeviceTransport = {
            send: () => {},
            onMessage: () => {},
            onClose: () => {},
            close: () => dc.close(),
            buffered: () => 0,
            drained: async () => {},
            pause: () => {},
            resume: () => {},
          }
        }
        return dc
      }
      return pc
    }

    const link = new HostLink({
      dial: relayRoute.dial,
      routes: () => [relayRoute],
      hostKey: hostKey.publicKey,
      key: deviceKey,
      hello: hello({ kind: 'web', version: '1.0.0-test', platform: 'linux' }),
      peers: deviceSys,
      compareAfterMs: 25,
    })

    link.start()
    await expect.poll(() => link.currentRoute?.key, { timeout: 5_000 }).toBe('p2p')
    expect(p2pHelloStandby).toBe('keep')
    expect(relayDials).toBe(1)
    expect(relayClosed).toBe(0)

    // Drop the upgraded P2P channel: HostLink must promote the warm standby relay without redialing!
    activeP2pDeviceTransport!.close()
    await expect.poll(() => link.currentRoute?.key, { timeout: 5_000 }).toBe(relayRoute.key)
    expect(standbyPromotes).toBe(1)
    expect(relayDials).toBe(1)

    // Trigger another P2P upgrade so warm standby is populated again, then verify stop() closes it!
    link.retryP2p()
    await expect.poll(() => link.currentRoute?.key, { timeout: 5_000 }).toBe('p2p')
    expect(relayClosed).toBe(0)

    link.stop()
    expect(relayClosed).toBeGreaterThanOrEqual(1)
    hostAnswers.close()
  })
})
