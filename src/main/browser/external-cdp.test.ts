import { once } from 'node:events'
import type { ClientRequest } from 'node:http'
import { createServer, type Socket } from 'node:net'
import { setImmediate } from 'node:timers/promises'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type WebSocket from 'ws'
import { CHROME_APPROVAL_URL, chromeOwnsSocket } from './autoconnect-port'
import { ExternalCdpClient } from './external-cdp'

vi.mock('./autoconnect-port', async (original) => ({
  ...(await original<typeof import('./autoconnect-port')>()),
  chromeOwnsSocket: vi.fn(),
}))

// Keep the real ws handshake but direct it to an ephemeral loopback port, never desktop Chrome.
let localUrl: string
let request: ClientRequest
let alreadyConnected: boolean
vi.mock('ws', async (original) => {
  const ws = await original<typeof import('ws')>()
  return {
    ...ws,
    default: class extends ws.default {
      constructor(url: string, options: WebSocket.ClientOptions) {
        const finish = options.finishRequest
        super(url === CHROME_APPROVAL_URL ? localUrl : url, {
          ...options,
          finishRequest: (req, client) => {
            request = req
            if (!finish) return req.end()
            if (!alreadyConnected) return finish(req, client)
            req.once('socket', (tcp) => tcp.once('connect', () => finish(req, client)))
          },
        })
      }
    },
  }
})

const verify = vi.mocked(chromeOwnsSocket)
let received: Promise<number>
let accepted: Promise<{ socket: Socket; port: number }>
beforeEach(async () => {
  alreadyConnected = false
  const opened = Promise.withResolvers<{ socket: Socket; port: number }>()
  const closed = Promise.withResolvers<number>()
  accepted = opened.promise
  received = closed.promise
  verify.mockReset()
  // Wait for accept and close separately: the client can see connect before the server accepts.
  const server = createServer((socket) => {
    opened.resolve({ socket, port: socket.remotePort! })
    let bytes = 0
    socket.once('close', () => closed.resolve(bytes))
    socket.on('data', (data) => {
      bytes += data.length
      // A 403 proves the upgrade reached this peer without needing a full CDP server.
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n')
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing test server')
  localUrl = `ws://127.0.0.1:${address.port}/devtools/browser`
  return async () => {
    void accepted.then(({ socket }) => socket.destroy())
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it.each([false, true])(
  'rejects before sending any upgrade bytes (already connected: %s)',
  async (attached) => {
    alreadyConnected = attached
    verify.mockResolvedValue(false)
    const client = new ExternalCdpClient({ wsUrl: CHROME_APPROVAL_URL, connectTimeoutMs: 1500 })
    await expect(client.connect()).rejects.toThrow(/verify/i)
    expect(verify.mock.calls[0]?.[0]).toBe((await accepted).port)
    expect(await received).toBe(0)
  },
)

it('sends the upgrade only after verifying the peer', async () => {
  const check = Promise.withResolvers<boolean>()
  verify.mockReturnValue(check.promise)
  const client = new ExternalCdpClient({ wsUrl: CHROME_APPROVAL_URL })
  const result = client.connect()
  await accepted
  expect(request.writableEnded).toBe(false)
  check.resolve(true)
  await expect(result).rejects.toThrow(/403/)
  expect(verify).toHaveBeenCalledOnce()
  expect(await received).toBeGreaterThan(0)
})

it('uses the ordinary handshake for a GUID from a port file', async () => {
  const client = new ExternalCdpClient({ wsUrl: localUrl + '/fixture-id' })
  await expect(client.connect()).rejects.toThrow(/403/)
  expect(verify).not.toHaveBeenCalled()
  expect(await received).toBeGreaterThan(0)
})

it('fails closed when verification throws', async () => {
  verify.mockRejectedValue(new Error('probe failed'))
  const client = new ExternalCdpClient({ wsUrl: CHROME_APPROVAL_URL, connectTimeoutMs: 1500 })
  await expect(client.connect()).rejects.toThrow(/verify/i)
  expect(await received).toBe(0)
})

it.each(['timeout', 'reset', 'close'])('ignores late verification after a %s', async (failure) => {
  const check = Promise.withResolvers<boolean>()
  const started = Promise.withResolvers<void>()
  verify.mockImplementation(() => {
    started.resolve()
    return check.promise
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const client = new ExternalCdpClient({ wsUrl: CHROME_APPROVAL_URL, connectTimeoutMs: 1000 })
  const result = expect(client.connect()).rejects.toThrow(
    failure === 'timeout' ? /timed out/i : /closed|connect/i,
  )
  await started.promise
  const end = vi.spyOn(request, 'end')
  if (failure === 'timeout') vi.advanceTimersByTime(1000)
  else if (failure === 'reset') (await accepted).socket.destroy()
  else client.close()
  await result
  check.resolve(true)
  await setImmediate()
  expect(end).not.toHaveBeenCalled()
  expect(await received).toBe(0)
})
