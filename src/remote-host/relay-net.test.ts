import { X509Certificate, createHash, generateKeyPairSync, sign } from 'node:crypto'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import tls from 'node:tls'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { encodeRelayBytes } from '@shared/remote/relay'
import {
  PinMismatch,
  certificatePin,
  createPinnedRelayFetch,
  openRelaySocket,
  relayRequest,
} from './relay-net'

// A self-signed P-256 certificate, made here so the test holds no key: DER by hand.
function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts)
  const length =
    body.length < 0x80
      ? Buffer.from([body.length])
      : body.length < 0x100
        ? Buffer.from([0x81, body.length])
        : Buffer.from([0x82, body.length >> 8, body.length & 0xff])
  return Buffer.concat([Buffer.from([tag]), length, body])
}

function selfSigned(): { key: string; cert: string; spki: Buffer } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  const ecdsaSha256 = der(0x30, der(0x06, Buffer.from('2a8648ce3d040302', 'hex')))
  const name = der(
    0x30,
    der(0x31, der(0x30, der(0x06, Buffer.from('550403', 'hex')), der(0x0c, Buffer.from('relay')))),
  )
  const validity = der(
    0x30,
    der(0x17, Buffer.from('250101000000Z')),
    der(0x17, Buffer.from('350101000000Z')),
  )
  const tbs = der(
    0x30,
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([1])),
    ecdsaSha256,
    name,
    validity,
    name,
    spki,
  )
  const signature = sign('sha256', tbs, privateKey)
  const certificate = der(0x30, tbs, ecdsaSha256, der(0x03, Buffer.from([0]), signature))
  const pem = `-----BEGIN CERTIFICATE-----\n${certificate.toString('base64').replace(/(.{64})/g, '$1\n')}\n-----END CERTIFICATE-----\n`
  return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, cert: pem, spki }
}

interface Server {
  port: number
  /** Every byte the server decrypted, from any connection. */
  received: Buffer[]
}

const servers: tls.Server[] = []
const sockets = new Set<tls.TLSSocket>()

afterEach(async () => {
  // The pinned agent keeps its connections open between requests.
  for (const socket of sockets) socket.destroy()
  sockets.clear()
  await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))))
})

/** A TLS server that answers any HTTP request with 204 and keeps the connection. */
async function server(credentials: { key: string; cert: string }): Promise<Server> {
  const received: Buffer[] = []
  const s = tls.createServer(credentials, (socket) => {
    sockets.add(socket)
    let text = ''
    socket.on('data', (data: Buffer) => {
      received.push(data)
      text += data.toString('latin1')
      while (text.includes('\r\n\r\n')) {
        text = text.slice(text.indexOf('\r\n\r\n') + 4)
        socket.write('HTTP/1.1 204 No Content\r\nConnection: keep-alive\r\n\r\n')
      }
    })
    socket.on('error', () => {})
  })
  servers.push(s)
  await new Promise<void>((done) => s.listen(0, '127.0.0.1', done))
  return { port: (s.address() as AddressInfo).port, received }
}

describe('a relay at an IP address, reached by its pin', () => {
  const credentials = selfSigned()
  const pin = encodeRelayBytes(createHash('sha256').update(credentials.spki).digest())

  it('pins the SHA-256 of the certificate’s SubjectPublicKeyInfo', () => {
    expect(certificatePin(new X509Certificate(credentials.cert))).toBe(pin)
  })

  it('takes a self-signed certificate whose key is the pinned one', async () => {
    const s = await server(credentials)
    const url = `https://127.0.0.1:${s.port}/v1/ping`
    const first = await relayRequest(url, { pin, timeoutMs: 5000 })
    const second = await relayRequest(url, { pin, timeoutMs: 5000 })
    expect([first.status, second.status]).toEqual([204, 204])
  })

  it('sends nothing to a server whose key is not the pinned one', async () => {
    const s = await server(credentials)
    const other = encodeRelayBytes(createHash('sha256').update('another key').digest())
    const answer = relayRequest(`https://127.0.0.1:${s.port}/v1/hosts`, {
      pin: other,
      headers: { authorization: 'Bearer relay-token' },
      timeoutMs: 5000,
    })
    await expect(answer).rejects.toBeInstanceOf(PinMismatch)

    const socket = openRelaySocket(`wss://127.0.0.1:${s.port}/v1/hosts/x`, other)
    const closed = await new Promise<number>((done) =>
      socket.addEventListener('close', (event) => done((event as CloseEvent).code)),
    )
    expect(closed).toBe(1006)
    // Give a stray write every chance to arrive.
    await new Promise((done) => setTimeout(done, 100))
    expect(Buffer.concat(s.received).length).toBe(0)
  })

  it('refuses a self-signed certificate without a pin, as any https URL does', async () => {
    const s = await server(credentials)
    await expect(
      relayRequest(`https://127.0.0.1:${s.port}/v1/ping`, { timeoutMs: 5000 }),
    ).rejects.toThrow()
    expect(Buffer.concat(s.received).length).toBe(0)
  })

  it('rejects pre-aborted signals in createPinnedRelayFetch without opening a request or emitting unhandled errors', async () => {
    const requestSpy = vi.spyOn(https, 'request')
    try {
      const pinnedFetch = createPinnedRelayFetch(pin)

      const defaultController = new AbortController()
      defaultController.abort()
      await expect(
        pinnedFetch('https://relay.invalid/v1/sync/status', {
          signal: defaultController.signal,
        }),
      ).rejects.toBe(defaultController.signal.reason)

      const customReason = new Error('sync cancelled before start')
      const customController = new AbortController()
      customController.abort(customReason)
      await expect(
        pinnedFetch('https://relay.invalid/v1/sync/status', {
          signal: customController.signal,
        }),
      ).rejects.toBe(customReason)

      const reasonlessSignal = {
        aborted: true,
        reason: undefined,
      } as unknown as AbortSignal
      await expect(
        pinnedFetch('https://relay.invalid/v1/sync/status', {
          signal: reasonlessSignal,
        }),
      ).rejects.toMatchObject({ name: 'AbortError' })

      expect(requestSpy).not.toHaveBeenCalled()
    } finally {
      requestSpy.mockRestore()
    }
  })

  it('aborts in-flight createPinnedRelayFetch requests cleanly and cleans up the abort listener', async () => {
    const silentServer = tls.createServer(credentials, (socket) => {
      sockets.add(socket)
      socket.on('error', () => {})
    })
    servers.push(silentServer)
    await new Promise<void>((done) => silentServer.listen(0, '127.0.0.1', done))
    const port = (silentServer.address() as AddressInfo).port

    const pinnedFetch = createPinnedRelayFetch(pin)
    const controller = new AbortController()
    const removeListenerSpy = vi.spyOn(controller.signal, 'removeEventListener')
    const abortReason = new Error('aborted while waiting for relay')

    const pending = pinnedFetch(`https://127.0.0.1:${port}/v1/sync/status`, {
      signal: controller.signal,
    })
    await new Promise((done) => setTimeout(done, 50))
    controller.abort(abortReason)

    await expect(pending).rejects.toBe(abortReason)
    expect(removeListenerSpy).toHaveBeenCalledWith('abort', expect.any(Function))
  })

  it('supports pinned HTTPS success, pin mismatch rejection, and unpinned native fetch fallback', async () => {
    expect(createPinnedRelayFetch(null)).toBe(fetch)

    const s = await server(credentials)
    const pinnedFetch = createPinnedRelayFetch(pin)
    const okRes = await pinnedFetch(`https://127.0.0.1:${s.port}/v1/sync/status`, {
      method: 'POST',
      body: new Uint8Array([1, 2, 3]),
    })
    expect(okRes.status).toBe(204)

    const wrongPin = encodeRelayBytes(createHash('sha256').update('wrong-pin').digest())
    const wrongFetch = createPinnedRelayFetch(wrongPin)
    await expect(wrongFetch(`https://127.0.0.1:${s.port}/v1/sync/status`)).rejects.toBeInstanceOf(
      PinMismatch,
    )
  })

  it('rejects oversized pinned relay responses by Content-Length and while streaming chunks (#12428)', async () => {
    const chunkedServer = https.createServer(credentials, (req, res) => {
      if (req.url === '/exact') {
        const body = Buffer.alloc(1024, 0x61)
        res.writeHead(200, { 'content-length': String(body.byteLength) })
        res.end(body)
        return
      }
      if (req.url === '/oversized-header') {
        res.writeHead(200, { 'content-length': '2048' })
        res.write(Buffer.alloc(2048, 0x62))
        res.end()
        return
      }
      if (req.url === '/oversized-stream') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        const chunk = Buffer.alloc(512, 0x63)
        let sent = 0
        const pushNext = () => {
          if (res.destroyed || sent >= 8) {
            res.end()
            return
          }
          sent++
          res.write(chunk)
          setTimeout(pushNext, 5)
        }
        pushNext()
        return
      }
      res.writeHead(404)
      res.end()
    })
    chunkedServer.on('secureConnection', (socket) => {
      sockets.add(socket)
      socket.on('error', () => {})
    })
    servers.push(chunkedServer)
    await new Promise<void>((done) => chunkedServer.listen(0, '127.0.0.1', done))
    const port = (chunkedServer.address() as AddressInfo).port

    const pinnedFetch = createPinnedRelayFetch(pin, { maxResponseBytes: 1024, timeoutMs: 5_000 })

    // Exact cap succeeds.
    const exactRes = await pinnedFetch(`https://127.0.0.1:${port}/exact`)
    expect(exactRes.status).toBe(200)
    expect((await exactRes.arrayBuffer()).byteLength).toBe(1024)

    // Oversized Content-Length rejects immediately.
    await expect(pinnedFetch(`https://127.0.0.1:${port}/oversized-header`)).rejects.toThrow(
      /exceeded 1024 bytes/i,
    )

    // Oversized chunked stream without Content-Length rejects once cumulative bytes cross the cap.
    await expect(pinnedFetch(`https://127.0.0.1:${port}/oversized-stream`)).rejects.toThrow(
      /exceeded 1024 bytes/i,
    )
  })

  it('times out silent and slow-dripping pinned relay responses even without a caller AbortSignal (#12428)', async () => {
    const timers: ReturnType<typeof setInterval>[] = []
    const slowServer = https.createServer(credentials, (req, res) => {
      if (req.url === '/silent') {
        // Accept TLS and request headers, never send a response.
        return
      }
      if (req.url === '/drip') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.write('x')
        const interval = setInterval(() => {
          if (res.destroyed) {
            clearInterval(interval)
            return
          }
          res.write('x')
        }, 25)
        timers.push(interval)
        res.on('close', () => clearInterval(interval))
      }
    })
    slowServer.on('secureConnection', (socket) => {
      sockets.add(socket)
      socket.on('error', () => {})
    })
    servers.push(slowServer)
    await new Promise<void>((done) => slowServer.listen(0, '127.0.0.1', done))
    const port = (slowServer.address() as AddressInfo).port

    try {
      const pinnedFetch = createPinnedRelayFetch(pin, { timeoutMs: 120 })

      await expect(pinnedFetch(`https://127.0.0.1:${port}/silent`)).rejects.toMatchObject({
        name: 'TimeoutError',
      })

      const controller = new AbortController()
      const removeListenerSpy = vi.spyOn(controller.signal, 'removeEventListener')
      await expect(
        pinnedFetch(`https://127.0.0.1:${port}/drip`, { signal: controller.signal }),
      ).rejects.toMatchObject({
        name: 'TimeoutError',
      })
      expect(removeListenerSpy).toHaveBeenCalledWith('abort', expect.any(Function))
    } finally {
      for (const t of timers) clearInterval(t)
    }
  })
})
