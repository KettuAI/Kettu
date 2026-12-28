import { EventEmitter } from 'node:events'
import net from 'node:net'
import { describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { DotsClient } from './client'
import type { LiveSocket } from './live'
import type { CodexSignIn } from './sign-in'

const ORIGIN = 'https://dots.example'

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function fakeSocket(): LiveSocket & { terminated: boolean; emitter: EventEmitter } {
  const emitter = new EventEmitter()
  const socket = {
    terminated: false,
    emitter,
    on: emitter.on.bind(emitter),
    send: vi.fn(),
    terminate: vi.fn(() => {
      socket.terminated = true
    }),
  }
  return socket as unknown as LiveSocket & { terminated: boolean; emitter: EventEmitter }
}

function createHarness(
  options: {
    holdRoom?: boolean
    failFirstRoom?: boolean
    socketFactory?: (url: string) => Promise<LiveSocket>
  } = {},
) {
  const roomGate = options.holdRoom ? deferred<void>() : null
  let roomAttempts = 0
  let liveTicketCalls = 0
  let closedSignIn = false
  const sockets: Array<LiveSocket & { terminated: boolean; emitter: EventEmitter }> = []

  const signIn = {
    credentials: vi.fn(async () => ({
      token: 'fake-token',
      accountId: 'acc-1',
      origin: ORIGIN,
    })),
    account: vi.fn(async () => ({ id: 'acc-1', name: null, email: null })),
    forget: vi.fn(),
    close: vi.fn(() => {
      closedSignIn = true
    }),
  } as unknown as CodexSignIn

  const fetch = vi.fn(async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    )
    if (url.pathname === '/backend-api/tbo') {
      roomAttempts++
      if (roomGate) await roomGate.promise
      if (options.failFirstRoom && roomAttempts === 1) {
        return jsonResponse({ error: 'temporary' }, 503)
      }
      return jsonResponse({
        items: [{ id: 'dot-1', is_primary: true, messaging_room_id: 'room-1' }],
      })
    }
    if (url.pathname === '/backend-api/me') {
      return jsonResponse({ id: 'user-1' })
    }
    if (url.pathname === '/backend-api/messaging/rooms/room-1') {
      return jsonResponse({
        id: 'room-1',
        aeon_id: 'dot-1',
        members: [{ account_user_id: 'dot-user-1', aeon_id: 'dot-1' }],
      })
    }
    if (url.pathname === '/backend-api/celsius/ws/user') {
      liveTicketCalls++
      return jsonResponse({ websocket_url: 'wss://dots.example/ws?ticket=1' })
    }
    throw new Error(`Unexpected fetch: ${url.pathname}`)
  }) as unknown as typeof globalThis.fetch

  const socket = vi.fn(async (url: string) => {
    if (options.socketFactory) return options.socketFactory(url)
    const s = fakeSocket()
    sockets.push(s)
    return s
  })

  const client = new DotsClient({ signIn, fetch, socket, origin: ORIGIN })
  return {
    client,
    roomGate,
    sockets,
    socket,
    liveTicketCalls: () => liveTicketCalls,
    closedSignIn: () => closedSignIn,
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 20))

describe('DotsClient.watch lifecycle races', () => {
  it('does not instantiate DotLive when watch(false) runs before findRoom resolves', async () => {
    const h = createHarness({ holdRoom: true })
    h.client.watch(true)
    h.client.watch(false)

    h.roomGate!.resolve()
    await flush()

    expect(h.liveTicketCalls()).toBe(0)
    expect(h.sockets).toHaveLength(0)
    h.client.close()
  })

  it('does not instantiate DotLive when close() runs before findRoom resolves or when watch(true) follows close()', async () => {
    const h = createHarness({ holdRoom: true })
    h.client.watch(true)
    h.client.close()
    h.client.watch(true)

    h.roomGate!.resolve()
    await flush()

    expect(h.closedSignIn()).toBe(true)
    expect(h.liveTicketCalls()).toBe(0)
    expect(h.sockets).toHaveLength(0)
  })

  it('creates only one DotLive on watch(true) -> watch(false) -> watch(true) while findRoom is in flight', async () => {
    const h = createHarness({ holdRoom: true })
    h.client.watch(true)
    h.client.watch(false)
    h.client.watch(true)

    h.roomGate!.resolve()
    await vi.waitFor(() => expect(h.sockets).toHaveLength(1))
    await flush()

    expect(h.liveTicketCalls()).toBe(1)
    expect(h.sockets).toHaveLength(1)

    h.client.close()
    expect(h.sockets[0]!.terminated).toBe(true)
  })

  it('allows watch(true) to retry after a transient findRoom failure', async () => {
    const h = createHarness({ failFirstRoom: true })
    h.client.watch(true)
    await flush()
    expect(h.sockets).toHaveLength(0)

    h.client.watch(true)
    await vi.waitFor(() => expect(h.sockets).toHaveLength(1))

    h.client.watch(false)
    expect(h.sockets[0]!.terminated).toBe(true)
    h.client.close()
  })

  it('absorbs error events from a connecting real ws.WebSocket returned after watch(false) without crashing (#12391)', async () => {
    const serverConns = new Set<net.Socket>()
    const server = net.createServer((conn) => {
      serverConns.add(conn)
      conn.on('close', () => serverConns.delete(conn))
      conn.on('error', () => {})
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as net.AddressInfo

    const socketStarted = deferred<void>()
    const socketGate = deferred<void>()
    let createdSocket: WebSocket | null = null
    const uncaught: unknown[] = []
    const onUncaught = (error: unknown) => {
      uncaught.push(error)
    }
    process.on('uncaughtException', onUncaught)

    try {
      const h = createHarness({
        socketFactory: async () => {
          socketStarted.resolve()
          await socketGate.promise
          // Mirrors HostExternalBots: real ws.WebSocket in CONNECTING state with no error listener.
          createdSocket = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
            followRedirects: false,
            handshakeTimeout: 15_000,
          })
          return createdSocket
        },
      })

      h.client.watch(true)
      await socketStarted.promise

      // Unsubscribe while the async socket factory is still awaiting proxy resolution.
      h.client.watch(false)
      socketGate.resolve()

      await vi.waitFor(() => expect(createdSocket).not.toBeNull())
      await new Promise<void>((resolve) => {
        if (createdSocket!.readyState === WebSocket.CLOSED) return resolve()
        createdSocket!.once('close', () => resolve())
      })
      await flush()

      expect(uncaught).toEqual([])
      expect(h.liveTicketCalls()).toBe(1)
      h.client.close()
    } finally {
      process.off('uncaughtException', onUncaught)
      for (const conn of serverConns) conn.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('ignores late open, message, error, and close events emitted after unsubscribe without throwing or reconnecting (#12391)', async () => {
    const h = createHarness()
    h.client.watch(true)
    await vi.waitFor(() => expect(h.sockets).toHaveLength(1))
    const oldSocket = h.sockets[0]!

    h.client.watch(false)
    expect(oldSocket.terminated).toBe(true)

    expect(() => {
      oldSocket.emitter.emit('error', new Error('late socket error'))
      oldSocket.emitter.emit('open')
      oldSocket.emitter.emit(
        'message',
        JSON.stringify([
          { id: 2, reply: { type: 'subscribe', topic_id: 'calpico-room-live:room-1' } },
        ]),
      )
      oldSocket.emitter.emit('close', 1006, Buffer.alloc(0))
    }).not.toThrow()

    await flush()
    expect(oldSocket.send).not.toHaveBeenCalled()
    expect(h.liveTicketCalls()).toBe(1)
    h.client.close()
  })
})
