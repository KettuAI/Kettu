import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Channel } from './channel'
import { generateKeyPair, Handshake } from './noise'
import { hello, HostLink, type LinkState, type Opened } from './link'
import type { Welcome } from './protocol'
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
