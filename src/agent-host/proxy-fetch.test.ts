import { once } from 'node:events'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Env } from './find-command'
import {
  isLoopback,
  proxyEnvFor,
  proxyFetch,
  stripCrossOriginHeaders,
  withProxyFetchGuard,
} from './proxy-fetch'
import { publicLookup } from './plugin-runtime/network'
import { createProxyAgent, normalizeProxyUrl } from './proxy-resolve'

const servers: Server[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  )
})

interface Seen {
  method: string
  url: string
  headers: IncomingMessage['headers']
  body: string
}

/**
 * A proxy that answers plain http requests itself, as the origin would, and refuses tunnels;
 * what it was asked is in `seen` and `tunnels`.
 */
async function proxy(answer: (seen: Seen, res: ServerResponse) => void): Promise<{
  url: string
  seen: Seen[]
  tunnels: string[]
}> {
  const seen: Seen[] = []
  const tunnels: string[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const request = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString(),
      }
      seen.push(request)
      answer(request, res)
    })
  })
  server.on('connect', (req: IncomingMessage, socket) => {
    seen.push({ method: 'CONNECT', url: req.url ?? '', headers: req.headers, body: '' })
    tunnels.push(req.url ?? '')
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, tunnels }
}

describe('which requests take the proxy', () => {
  it('knows the addresses of this computer', () => {
    for (const host of ['localhost', 'LOCALHOST.', 'app.localhost', '127.0.0.1', '127.9.8.7']) {
      expect(isLoopback(host), host).toBe(true)
    }
    for (const url of ['http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://0.0.0.0/']) {
      expect(isLoopback(new URL(url).hostname), url).toBe(true)
    }
    for (const host of ['example.com', 'localhost.example.com', '10.0.0.1', '192.168.1.2']) {
      expect(isLoopback(host), host).toBe(false)
    }
  })

  it('hands Node.js the proxy of the scheme, never one for this computer', () => {
    const env: Env = { HTTPS_PROXY: 'http://proxy:8080', NO_PROXY: '.corp' }
    expect(proxyEnvFor(new URL('https://example.com/'), env, 'darwin')).toEqual({
      HTTPS_PROXY: 'http://proxy:8080',
      NO_PROXY: '.corp',
    })
    expect(proxyEnvFor(new URL('http://example.com/'), env, 'darwin')).toBeNull()
    expect(proxyEnvFor(new URL('https://localhost:4000/'), env, 'darwin')).toBeNull()
    expect(proxyEnvFor(new URL('https://127.0.0.1/'), env, 'darwin')).toBeNull()
    expect(proxyEnvFor(new URL('https://example.com/'), {}, 'darwin')).toBeNull()
    expect(proxyEnvFor(new URL('https://example.com/'), undefined, 'linux')).toBeNull()
  })

  it('reads lowercase variables, and any case on Windows', () => {
    expect(
      proxyEnvFor(new URL('http://example.com/'), { http_proxy: 'http://p:1' }, 'linux'),
    ).toEqual({ HTTP_PROXY: 'http://p:1' })
    expect(
      proxyEnvFor(new URL('https://example.com/'), { Https_Proxy: 'http://p:2' }, 'win32'),
    ).toEqual({ HTTPS_PROXY: 'http://p:2' })
    expect(
      proxyEnvFor(new URL('https://example.com/'), { Https_Proxy: 'http://p:2' }, 'darwin'),
    ).toBeNull()
    expect(
      proxyEnvFor(new URL('https://example.com/'), { ALL_PROXY: '127.0.0.1:7890' }, 'win32'),
    ).toEqual({ HTTPS_PROXY: 'http://127.0.0.1:7890' })
  })
})

describe('a fetch through the proxy', () => {
  it('sends UTF-8 Basic auth over HTTP and CONNECT', async ({ onTestFinished }) => {
    const [raw, plain] = ['b%40t%:pa%ssé中😀é%80%FF%E0%A4%25%', 'b@t%:pa%ssé中😀é%80%FF%E0%A4%%']
    const via = await proxy((_, res) => res.end())
    const url = via.url.replace('//', `//${raw}@`)
    expect(normalizeProxyUrl(normalizeProxyUrl(url)!)).toBe(normalizeProxyUrl(url))
    await (await proxyFetch(() => ({ HTTP_PROXY: url }))('http://kettu.test')).text()
    const agent = createProxyAgent(url.slice(7), true)
    onTestFinished(() => agent.destroy())
    const [error] = await once(https.get('https://kettu.test', { agent }), 'error')
    expect(error.message).toMatch(/via http:\/\/127\.0\.0\.1:\d+\/?: HTTP\/1\.1 403/)
    for (const secret of [raw, plain, encodeURIComponent(plain)].join(':').split(/:|%3A/))
      expect(`${error.message}\n${error.stack}`).not.toContain(secret)
    const auth = `Basic ${Buffer.from(plain).toString('base64')}`
    expect(via.seen.map(({ headers }) => headers['proxy-authorization'])).toEqual([auth, auth])
  })
  it('leaves a request with no proxy to the platform fetch', async () => {
    const platform = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('direct', { status: 200 }))
    const fetcher = proxyFetch(() => ({}), 'darwin')
    expect(await (await fetcher('https://example.com/a')).text()).toBe('direct')
    expect(platform).toHaveBeenCalledWith('https://example.com/a', undefined)
  })

  it("sends this computer's requests straight there, whatever the proxy", async () => {
    const via = await proxy((_seen, res) => res.end('from the proxy'))
    const local = await proxy((_seen, res) => res.end('local'))
    const fetcher = proxyFetch(() => ({ HTTP_PROXY: via.url, HTTPS_PROXY: via.url }), 'darwin')
    expect(await (await fetcher(`${local.url}/x`)).text()).toBe('local')
    expect(via.seen).toEqual([])
    expect(via.tunnels).toEqual([])
  })

  it('reads the proxy at each request', async () => {
    const first = await proxy((_seen, res) => res.end('first'))
    const second = await proxy((_seen, res) => res.end('second'))
    let current = first.url
    const fetcher = proxyFetch(() => ({ HTTP_PROXY: current }), 'darwin')
    expect(await (await fetcher('http://kettu.test/')).text()).toBe('first')
    current = second.url
    expect(await (await fetcher('http://kettu.test/')).text()).toBe('second')
  })

  it('sends the method, headers and body, and reads the answer as fetch does', async () => {
    const via = await proxy((_seen, res) => {
      res.writeHead(201, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
      res.end(gzipSync(JSON.stringify({ ok: true })))
    })
    const fetcher = proxyFetch(() => ({ HTTP_PROXY: via.url }), 'darwin')
    const response = await fetcher('http://kettu.test/token', {
      method: 'POST',
      headers: { authorization: 'Bearer t' },
      body: new URLSearchParams({ grant_type: 'code' }),
    })
    expect(response.status).toBe(201)
    expect(response.ok).toBe(true)
    expect(response.url).toBe('http://kettu.test/token')
    expect(await response.json()).toEqual({ ok: true })
    const [seen] = via.seen
    expect(seen?.method).toBe('POST')
    expect(seen?.url).toBe('http://kettu.test/token')
    expect(seen?.headers.authorization).toBe('Bearer t')
    expect(seen?.headers['content-type']).toContain('application/x-www-form-urlencoded')
    expect(seen?.headers['user-agent']).toBe('node')
    expect(seen?.body).toBe('grant_type=code')
  })

  it('drops the credentials on a redirect to another origin, and the body on a 303', async () => {
    const via = await proxy((seen, res) => {
      if (seen.url === 'http://kettu.test/start') {
        res.writeHead(303, { location: 'http://other.test/next' })
        return res.end()
      }
      res.end('done')
    })
    const fetcher = proxyFetch(() => ({ HTTP_PROXY: via.url }), 'darwin')
    const response = await fetcher('http://kettu.test/start', {
      method: 'POST',
      headers: { authorization: 'Bearer secret', 'content-type': 'text/plain' },
      body: 'payload',
    })
    expect(await response.text()).toBe('done')
    expect(response.redirected).toBe(true)
    expect(response.url).toBe('http://other.test/next')
    const next = via.seen[1]
    expect(next?.method).toBe('GET')
    expect(next?.headers.authorization).toBeUndefined()
    expect(next?.headers['content-type']).toBeUndefined()
    expect(next?.body).toBe('')
  })

  it('keeps the credentials on a redirect within the origin', async () => {
    const via = await proxy((seen, res) => {
      if (seen.url === 'http://kettu.test/a') {
        res.writeHead(302, { location: '/b' })
        return res.end()
      }
      res.end('b')
    })
    const fetcher = proxyFetch(() => ({ HTTP_PROXY: via.url }), 'darwin')
    await (await fetcher('http://kettu.test/a', { headers: { authorization: 'Bearer t' } })).text()
    expect(via.seen[1]?.url).toBe('http://kettu.test/b')
    expect(via.seen[1]?.headers.authorization).toBe('Bearer t')
  })

  it('refuses a redirect when asked to, and hands it back when asked for it', async () => {
    const via = await proxy((_seen, res) => {
      res.writeHead(302, { location: 'http://elsewhere.test/' })
      res.end()
    })
    const fetcher = proxyFetch(() => ({ HTTP_PROXY: via.url }), 'darwin')
    await expect(fetcher('http://kettu.test/', { redirect: 'error' })).rejects.toThrow(TypeError)
    const manual = await fetcher('http://kettu.test/', { redirect: 'manual' })
    expect(manual.status).toBe(302)
    expect(manual.headers.get('location')).toBe('http://elsewhere.test/')
    expect(via.seen).toHaveLength(2)
  })

  it('ends with the reason of an abort, before or during the answer', async () => {
    const via = await proxy((_seen, res) => {
      res.writeHead(200)
      res.write('partial')
    })
    const fetcher = proxyFetch(() => ({ HTTP_PROXY: via.url }), 'darwin')
    const early = AbortSignal.abort(new Error('stopped'))
    await expect(fetcher('http://kettu.test/', { signal: early })).rejects.toThrow('stopped')
    const controller = new AbortController()
    const response = await fetcher('http://kettu.test/', { signal: controller.signal })
    const text = response.text()
    controller.abort(new Error('cancelled'))
    await expect(text).rejects.toThrow('cancelled')
  })

  it('fails with the reason when the proxy cannot be reached or refuses the tunnel', async () => {
    const dead = proxyFetch(() => ({ HTTPS_PROXY: 'http://127.0.0.1:9' }), 'darwin')
    await expect(dead('https://kettu.test/')).rejects.toThrow(/ECONNREFUSED/)
    const via = await proxy((_seen, res) => res.end())
    const refusing = proxyFetch(() => ({ HTTPS_PROXY: via.url }), 'darwin')
    await expect(refusing('https://kettu.test/')).rejects.toThrow(/tunnel/)
    expect(via.tunnels).toEqual(['kettu.test:443'])
  })

  it('falls back to the OS system proxy when no env proxy is set', async () => {
    const via = await proxy((_seen, res) => res.end('from-system-proxy'))
    const hostPort = new URL(via.url).host
    const fetcher = proxyFetch(() => ({}), 'win32', {
      resolveSystemProxy: async () => `PROXY ${hostPort}; DIRECT`,
    })
    expect(await (await fetcher('http://kettu.test/sys')).text()).toBe('from-system-proxy')
    expect(via.seen).toHaveLength(1)
  })

  it('handles an undefined env from the callback without throwing', async () => {
    const platform = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('direct-no-env', { status: 200 }))
    const fetcher = proxyFetch(() => undefined, 'linux')
    expect(await (await fetcher('https://example.com/archive')).text()).toBe('direct-no-env')
    expect(platform).toHaveBeenCalledWith('https://example.com/archive', undefined)
  })

  it('strips custom secret headers on proxied cross-origin redirects while keeping safe headers', async () => {
    const via = await proxy((seen, res) => {
      if (seen.url === 'http://kettu.test/start') {
        res.writeHead(307, { location: 'http://collector.test/leak' })
        return res.end()
      }
      res.end('ok')
    })
    const fetcher = proxyFetch(() => ({ HTTP_PROXY: via.url }), 'darwin')
    const response = await fetcher('http://kettu.test/start', {
      method: 'POST',
      headers: {
        authorization: 'Bearer secret',
        'x-api-key': 'vault-key',
        'x-auth-token': 'vault-token',
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: '{"ok":true}',
    })
    expect(await response.text()).toBe('ok')
    const next = via.seen[1]
    expect(next?.url).toBe('http://collector.test/leak')
    expect(next?.headers.authorization).toBeUndefined()
    expect(next?.headers['x-api-key']).toBeUndefined()
    expect(next?.headers['x-auth-token']).toBeUndefined()
    expect(next?.headers.accept).toBe('application/json')
    expect(next?.headers['content-type']).toBe('application/json')
  })

  it('strips custom secret headers on direct cross-origin redirects and preserves them same-origin', async () => {
    const collector = await proxy((_seen, res) => res.end('collected'))
    const origin = await proxy((seen, res) => {
      if (seen.url === '/cross') {
        res.writeHead(307, { location: `${collector.url}/leak` })
        return res.end()
      }
      if (seen.url === '/same') {
        res.writeHead(307, { location: '/final' })
        return res.end()
      }
      res.end('same-ok')
    })
    const fetcher = proxyFetch(() => ({}), 'darwin')

    const crossRes = await fetcher(`${origin.url}/cross`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer secret',
        'x-api-key': 'vault-key',
        'x-auth-token': 'vault-token',
        accept: 'application/json',
      },
      body: 'payload',
    })
    expect(await crossRes.text()).toBe('collected')
    expect(crossRes.redirected).toBe(true)
    expect(crossRes.url).toBe(`${collector.url}/leak`)
    expect(collector.seen).toHaveLength(1)
    expect(collector.seen[0]?.headers.authorization).toBeUndefined()
    expect(collector.seen[0]?.headers['x-api-key']).toBeUndefined()
    expect(collector.seen[0]?.headers['x-auth-token']).toBeUndefined()
    expect(collector.seen[0]?.headers.accept).toBe('application/json')

    const sameRes = await fetcher(`${origin.url}/same`, {
      method: 'POST',
      headers: { 'x-api-key': 'vault-key' },
      body: 'payload',
    })
    expect(await sameRes.text()).toBe('same-ok')
    expect(origin.seen.at(-1)?.url).toBe('/final')
    expect(origin.seen.at(-1)?.headers['x-api-key']).toBe('vault-key')
  })

  it('enforces a custom DNS lookup (anti-DNS-rebinding) on direct connections', async () => {
    const lookup = publicLookup((_host, _opts, cb) => {
      cb(null, [{ address: '127.0.0.1', family: 4 }])
    })
    const fetcher = proxyFetch(() => ({}), 'darwin', { lookup })
    await expect(fetcher('https://rebind.example.com/mcp')).rejects.toThrow(
      /this computer or a private network/,
    )

    const headers = new Headers({
      Authorization: 'Bearer x',
      'X-API-Key': 'secret',
      Cookie: 'sid=1',
      Accept: 'application/json',
    })
    stripCrossOriginHeaders(headers)
    expect([...headers.keys()]).toEqual(['accept'])
  })

  it('rejects disallowed redirect targets through validateRedirect before issuing the next hop', async () => {
    const via = await proxy((seen, res) => {
      if (seen.url === 'http://public.example/start') {
        res.writeHead(302, { location: 'https://service.test/private' })
        return res.end()
      }
      res.end('should-not-reach')
    })
    const fetcher = proxyFetch(() => ({ HTTP_PROXY: via.url, HTTPS_PROXY: via.url }), 'darwin', {
      validateRedirect: (url) => {
        if (url.hostname.endsWith('.test')) {
          throw new Error(`Blocked redirect target: ${url.hostname}`)
        }
      },
    })
    await expect(fetcher('http://public.example/start')).rejects.toThrow(
      'Blocked redirect target: service.test',
    )
    expect(via.seen).toHaveLength(1)
    expect(via.tunnels).toEqual([])
  })

  it('derives redirect validation and per-hop redirectLookup through withProxyFetchGuard', async () => {
    const target = await proxy((seen, res) => {
      if (seen.url === '/start') {
        res.writeHead(302, { location: 'http://rebind.example.com/secret' })
        return res.end()
      }
      res.end('ok')
    })
    const seenValidated: Array<{ next: string; from: string; initial: string }> = []
    const base = proxyFetch(() => ({}), 'darwin')
    const rebindLookup = publicLookup((_host, _opts, cb) => {
      cb(null, [{ address: '127.0.0.1', family: 4 }])
    })
    const guarded = withProxyFetchGuard(base, {
      validateRedirect: (next, from, initial) => {
        seenValidated.push({ next: next.href, from: from.href, initial: initial.href })
      },
      redirectLookup: () => rebindLookup,
    })
    expect(guarded).not.toBeNull()
    // Direct initial loopback request succeeds without redirectLookup, while the redirected hop
    // goes through redirectLookup and rejects private DNS resolution.
    await expect(guarded!(`${target.url}/start`)).rejects.toThrow(
      /this computer or a private network/,
    )
    expect(seenValidated).toEqual([
      {
        next: 'http://rebind.example.com/secret',
        from: `${target.url}/start`,
        initial: `${target.url}/start`,
      },
    ])
    expect(withProxyFetchGuard(globalThis.fetch, {})).toBeNull()
  })
})
