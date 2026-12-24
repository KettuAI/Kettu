import { createHash } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import net, { type AddressInfo, type Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'
import { encodeRelayBytes } from '@shared/remote/relay'
import type { ProxySettings } from '@shared/settings'
import { RemoteNetwork, type RemoteNetworkOptions } from './network'
import { selfSigned } from './testing/self-signed'

const credentials = selfSigned()
const PIN = encodeRelayBytes(createHash('sha256').update(credentials.spki).digest())
const OTHER_PIN = encodeRelayBytes(createHash('sha256').update('another key').digest())
/** Addresses for documentation: nothing here may reach them but through `dial` or the proxy. */
const RELAY = 'https://203.0.113.5'
const PASSWORD = 'proxy-secret'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

async function listen(server: net.Server): Promise<number> {
  const sockets = new Set<Socket>()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
  })
  cleanups.push(() => {
    for (const socket of sockets) socket.destroy()
    server.close()
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return (server.address() as AddressInfo).port
}

/** A relay with a self-signed certificate that echoes what its WebSockets get. */
async function relay(): Promise<{ port: number; requests: string[] }> {
  const requests: string[] = []
  const server = https.createServer(credentials, (request, response) => {
    requests.push(request.url!)
    response.end('{"ok":true}')
  })
  const sockets = new WebSocketServer({ server })
  sockets.on('connection', (socket, request) => {
    requests.push(request.url!)
    socket.on('message', (data) => socket.send(String(data)))
  })
  return { port: await listen(server), requests }
}

/** An http proxy whose tunnels all lead to `port`, and which answers plain requests itself. */
async function httpProxy(port: number): Promise<{ url: string; asked: string[]; auth: unknown[] }> {
  const asked: string[] = []
  const auth: unknown[] = []
  const server = http.createServer((request, response) => {
    asked.push(request.url!)
    response.end('proxied')
  })
  server.on('connect', (request, socket: Socket) => {
    asked.push(request.url!)
    auth.push(request.headers['proxy-authorization'])
    const upstream = net.connect(port, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection established\r\n\r\n')
      socket.pipe(upstream).pipe(socket)
    })
    upstream.on('error', () => socket.destroy())
    socket.on('close', () => upstream.destroy())
  })
  return { url: `http://user:${PASSWORD}@127.0.0.1:${await listen(server)}`, asked, auth }
}

/** A SOCKS5 proxy without a sign-in whose tunnels all lead to `port`. */
async function socksProxy(port: number): Promise<{ url: string; asked: number }> {
  const proxy = { url: '', asked: 0 }
  const server = net.createServer((socket) => {
    socket.once('data', () => {
      socket.write(Buffer.from([5, 0]))
      socket.once('data', () => {
        proxy.asked++
        const upstream = net.connect(port, '127.0.0.1', () => {
          socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
          socket.pipe(upstream).pipe(socket)
        })
        upstream.on('error', () => socket.destroy())
        socket.on('close', () => upstream.destroy())
      })
    })
  })
  proxy.url = `socks5://127.0.0.1:${await listen(server)}`
  return proxy
}

const custom = (url: string, noProxy = ''): ProxySettings => ({ mode: 'custom', url, noProxy })

function network(options: Partial<RemoteNetworkOptions> = {}) {
  const logs: string[] = []
  const made = new RemoteNetwork({
    platform: 'linux',
    readEnv: async () => ({}),
    askSystemProxy: (callId) => made.systemProxyResult(callId, null),
    log: (_level, message) => logs.push(message),
    ...options,
  })
  cleanups.push(() => made.setProxy({ mode: 'off' }))
  return { network: made, logs }
}

/** A socket that connects to nothing. */
const connecting = (): Socket => Object.assign(new net.Socket(), { connecting: true })

/** Dials of a network where the relays cannot be reached directly. */
function blocked() {
  const dials = { count: 0 }
  const dial = (): Socket => {
    dials.count++
    const socket = connecting()
    setImmediate(() => socket.destroy(new Error('connect ECONNREFUSED')))
    return socket
  }
  return { dials, dial }
}

const ping = (from: RemoteNetwork, pin: string | undefined = PIN, own = false) =>
  from.request(`${RELAY}/v1/ping`, { ...(pin ? { pin } : {}), own, timeoutMs: 5000 })

describe('the remote host’s way to the Kettu relays', () => {
  it('goes direct while that works, with a proxy set', async () => {
    const { port } = await relay()
    const proxy = await httpProxy(port)
    const { network: at } = network({ dial: () => net.connect(port, '127.0.0.1') })
    at.setProxy(custom(proxy.url))
    expect((await ping(at)).text).toBe('{"ok":true}')
    expect(proxy.asked).toEqual([])
  })

  it('takes the proxy when the relay cannot be reached, and remembers it', async () => {
    const { port, requests } = await relay()
    const proxy = await httpProxy(port)
    const { dials, dial } = blocked()
    const { network: at, logs } = network({ dial })
    at.setProxy(custom(proxy.url))

    expect((await ping(at)).status).toBe(200)
    expect(proxy.asked).toEqual(['203.0.113.5:443'])
    expect(proxy.auth).toEqual([`Basic ${Buffer.from(`user:${PASSWORD}`).toString('base64')}`])
    expect(dials.count).toBe(1)

    const socket = at.openSocket(`${RELAY.replace('https', 'wss')}/v1/connect/x`, PIN)
    const echoed = await new Promise((resolve) => {
      socket.addEventListener('open', () => socket.send('hello'))
      socket.addEventListener('message', (event) => resolve(String(event.data)))
    })
    expect(echoed).toBe('hello')
    expect(requests).toEqual(['/v1/ping', '/v1/connect/x'])
    expect(dials.count).toBe(1)
    expect(logs.join()).not.toContain(PASSWORD)

    // The next network may reach the relay itself.
    at.forgetRoutes()
    const again = at.openSocket(`${RELAY.replace('https', 'wss')}/v1/connect/y`, PIN)
    await new Promise((resolve) => again.addEventListener('open', resolve))
    expect(dials.count).toBe(2)
  })

  it('takes the proxy beside a direct connection that hangs', async () => {
    const { port } = await relay()
    const proxy = await socksProxy(port)
    const hanging = connecting()
    const { network: at } = network({ dial: () => hanging, headStartMs: 20 })
    at.setProxy(custom(proxy.url))
    expect((await ping(at)).status).toBe(200)
    expect(proxy.asked).toBe(1)
    expect(hanging.destroyed).toBe(true)
  })

  it('checks the certificate in the tunnel as on a direct connection', async () => {
    const { port, requests } = await relay()
    const proxy = await httpProxy(port)
    const { network: at } = network({ dial: blocked().dial })
    at.setProxy(custom(proxy.url))

    await expect(ping(at, OTHER_PIN)).rejects.toThrow('did not show the pinned certificate')
    const socket = at.openSocket(`${RELAY.replace('https', 'wss')}/v1/connect/x`, OTHER_PIN)
    const code = await new Promise((resolve) =>
      socket.addEventListener('close', (event) => resolve(event.code)),
    )
    expect(code).toBe(1006)
    // Without a pin the certificate has to be one the system trusts.
    await expect(at.request(`${RELAY}/v1/ping`, { timeoutMs: 5000 })).rejects.toThrow(
      /self.signed/i,
    )
    expect(proxy.asked).toHaveLength(3)
    expect(requests).toEqual([])
  })

  it('never takes a relay the owner runs through the proxy', async () => {
    const { port } = await relay()
    const proxy = await httpProxy(port)
    const { dials, dial } = blocked()
    const { network: at } = network({ dial })
    at.setProxy(custom(proxy.url))
    const own = `127.0.0.1:${port}`
    const answer = await at.request(`https://${own}/v1`, { pin: PIN, own: true, timeoutMs: 5000 })
    expect(answer.status).toBe(200)
    const socket = at.openSocket(`wss://${own}/v1/hosts/x`, PIN, true)
    await new Promise((resolve) => socket.addEventListener('open', resolve))
    socket.close()
    expect([proxy.asked.length, dials.count]).toEqual([0, 0])
  })

  it('follows a changed setting at once, and ends what went through the old proxy', async () => {
    const { port } = await relay()
    const proxy = await httpProxy(port)
    const { network: at } = network({ dial: blocked().dial })
    at.setProxy(custom(proxy.url))
    const socket = at.openSocket(`${RELAY.replace('https', 'wss')}/v1/connect/x`, PIN)
    await new Promise((resolve) => socket.addEventListener('open', resolve))
    const closed = new Promise((resolve) => socket.addEventListener('close', resolve))

    expect(at.setProxy(custom(proxy.url))).toBe(false)
    expect(at.setProxy({ mode: 'off' })).toBe(true)
    await closed
    await expect(ping(at)).rejects.toThrow('ECONNREFUSED')
    expect(proxy.asked).toHaveLength(1)
  })

  it('names no sign-in of the proxy when neither way works', async () => {
    const server = http.createServer()
    server.on('connect', (_request, socket) => {
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
    })
    const port = await listen(server)
    const { network: at } = network({ dial: blocked().dial })
    at.setProxy(custom(`http://user:${PASSWORD}@127.0.0.1:${port}`))
    const error = await ping(at).then(
      () => null,
      (reason: Error) => reason,
    )
    expect(error?.message).toBe('connect ECONNREFUSED; through the proxy: The proxy answered 407')
  })

  it('takes the environment’s proxy, else the system’s, and neither when set to none', async () => {
    const { port } = await relay()
    const [variable, system] = [await httpProxy(port), await httpProxy(port)]
    let env: Record<string, string> = { HTTPS_PROXY: variable.url }
    const make = () =>
      network({
        dial: blocked().dial,
        readEnv: async () => env,
        askSystemProxy: (callId) => {
          queueMicrotask(() =>
            made.systemProxyResult(callId, `PROXY ${new URL(system.url).host}; DIRECT`),
          )
        },
      }).network
    let made = make()
    made.setProxy({ mode: 'environment' })
    await ping(made)
    expect([variable.asked.length, system.asked.length]).toEqual([1, 0])

    env = {}
    made = make()
    made.setProxy({ mode: 'environment' })
    await ping(made)
    expect([variable.asked.length, system.asked.length]).toEqual([1, 1])

    made.setProxy({ mode: 'off' })
    await expect(ping(made)).rejects.toThrow('ECONNREFUSED')
  })
})

describe('the remote host’s pushes', () => {
  it('take the proxy as set', async () => {
    const proxy = await httpProxy(0)
    const { network: at } = network()
    at.setProxy(custom(proxy.url))
    const answer = await at.fetch('http://push.example/v1/push', { method: 'POST', body: '{}' })
    expect(await answer.text()).toBe('proxied')
    expect(proxy.asked).toHaveLength(1)
    expect(proxy.asked[0]).toContain('push.example')
  })
})
