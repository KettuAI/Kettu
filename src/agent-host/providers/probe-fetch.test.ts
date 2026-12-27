import http from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { publicLookup } from '../plugin-runtime/public-address'
import { proxyFetch, type Fetch } from '../proxy-fetch'
import { readProviderBalance } from './balance'
import { ProviderLibrary } from './library'
import { fetchProviderModels, testProviderConnection } from './probe'
import { createProviderProbeFetch, validateProviderRedirect } from './probe-fetch'

const servers: http.Server[] = []
const tempDirs: string[] = []

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!
    await new Promise<void>((resolve) => srv.close(() => resolve()))
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function startServer(
  handler: http.RequestListener,
): Promise<{ url: string; requests: Array<{ method: string; url: string; body: string }> }> {
  const requests: Array<{ method: string; url: string; body: string }> = []
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      requests.push({
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        body: Buffer.concat(chunks).toString('utf8'),
      })
      handler(req, res)
    })
  })
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  servers.push(srv)
  const { port } = srv.address() as { port: number }
  return { url: `http://127.0.0.1:${port}`, requests }
}

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function redirectResponse(location: string, status: 301 | 302 | 303 | 307 | 308 = 302): Response {
  return new Response('', { status, headers: { location } })
}

describe('provider probe redirect validation (#12218)', () => {
  it('blocks redirects from public endpoints to loopback, private, link-local, metadata, and IPv4-mapped IPv6 targets', () => {
    const initial = new URL('https://api.example.com/v1/models')
    const blockedTargets = [
      'http://127.0.0.1:8080/internal',
      'https://127.0.0.1/internal',
      'http://127.1/internal',
      'http://2130706433/internal',
      'http://localhost:11434/v1/models',
      'http://sub.localhost/secret',
      'http://0.0.0.0/secret',
      'http://10.0.0.5/secret',
      'http://172.16.0.1/secret',
      'http://192.168.1.10/secret',
      'http://100.64.0.1/secret',
      'http://169.254.169.254/latest/meta-data/',
      'https://169.254.169.254/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'https://metadata.goog/computeMetadata/v1/',
      'http://[::1]:8080/secret',
      'https://[::1]/secret',
      'http://[fc00::1]/secret',
      'http://[fd12:3456::1]/secret',
      'http://[fe80::1]/secret',
      'http://[::ffff:127.0.0.1]/secret',
      'https://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://internal.local/secret',
      'https://user:pass@cdn.example.com/v1/models',
      'http://cdn.example.com/v1/models',
    ]
    for (const target of blockedTargets) {
      expect(
        () => validateProviderRedirect(new URL(target), initial, initial),
        `expected ${target} to be blocked`,
      ).toThrow(/Blocked/)
    }

    // Legitimate public HTTPS redirect is allowed.
    expect(() =>
      validateProviderRedirect(new URL('https://cdn.example.com/v1/models'), initial, initial),
    ).not.toThrow()

    // Same-origin local redirect is allowed, but cross-origin local -> metadata is blocked.
    const localInitial = new URL('http://127.0.0.1:11434/v1/models')
    expect(() =>
      validateProviderRedirect(
        new URL('http://127.0.0.1:11434/v1/models/'),
        localInitial,
        localInitial,
      ),
    ).not.toThrow()
    expect(() =>
      validateProviderRedirect(
        new URL('http://169.254.169.254/latest/meta-data/'),
        localInitial,
        localInitial,
      ),
    ).toThrow(/Blocked/)
    expect(() =>
      validateProviderRedirect(
        new URL('http://127.0.0.1:9999/other-service'),
        localInitial,
        localInitial,
      ),
    ).toThrow(/Blocked/)
  })

  it('rejects 302 GET and 307/308 POST redirects from public endpoints to private or metadata addresses without hitting the target', async () => {
    const seenUrls: string[] = []
    const mockFetch: Fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      seenUrls.push(url)
      if (url.includes('/models')) {
        return redirectResponse('http://127.0.0.1:9000/internal-admin', 302)
      }
      if (url.includes('/chat/completions')) {
        return redirectResponse('http://169.254.169.254/latest/meta-data/iam/', 307)
      }
      if (url.includes('/responses')) {
        return redirectResponse('http://10.0.0.8:8080/secret', 308)
      }
      return jsonResponse({ secret: 'should-never-be-fetched' }, 500)
    }

    const modelsResult = await fetchProviderModels({
      endpoints: { chat: 'https://api.example.com/v1' },
      authKind: 'bearer',
      apiKey: 'sk-test-secret',
      fetch: mockFetch,
    })
    expect(modelsResult.outcome).toBe('unreachable')
    expect(modelsResult.errorKind).toBe('invalid_address')
    expect(modelsResult.message).toMatch(/Blocked redirect/)

    const minimalResult = await testProviderConnection({
      endpoints: { chat: 'https://api.example.com/v1' },
      authKind: 'bearer',
      apiKey: 'sk-test-secret',
      probeMode: 'minimal_request',
      fetch: mockFetch,
    })
    expect(minimalResult.outcome).toBe('unreachable')
    expect(minimalResult.errorKind).toBe('invalid_address')
    expect(minimalResult.message).not.toContain('should-never-be-fetched')

    const responsesResult = await testProviderConnection({
      endpoints: { responses: 'https://api.example.com/v1' },
      authKind: 'bearer',
      apiKey: 'sk-test-secret',
      probeMode: 'minimal_request',
      fetch: mockFetch,
    })
    expect(responsesResult.outcome).toBe('unreachable')
    expect(responsesResult.errorKind).toBe('invalid_address')

    expect(seenUrls.every((u) => u.startsWith('https://api.example.com/'))).toBe(true)
  })

  it('guards the plain follow-up probe for disguised Anthropic model IDs and limit fallback', async () => {
    const seen: string[] = []
    const disguisedFetch: Fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      seen.push(url)
      const hasAnthropic = new Headers(init?.headers).has('anthropic-version')
      if (hasAnthropic) {
        return jsonResponse({
          data: [{ id: 'claude-opus-5-6' }, { id: 'claude-fable-5-dd-o4-tpg' }],
        })
      }
      // Plain follow-up probe attempts to redirect to cloud metadata.
      return redirectResponse('http://169.254.169.254/latest/meta-data/', 302)
    }

    const disguisedResult = await fetchProviderModels({
      endpoints: { anthropic: 'https://api.example.com' },
      authKind: 'x-api-key',
      apiKey: 'sk-ant-test',
      fetch: disguisedFetch,
    })
    expect(disguisedResult.outcome).toBe('unreachable')
    expect(disguisedResult.errorKind).toBe('invalid_address')
    expect(seen.some((u) => u.includes('169.254.169.254'))).toBe(false)

    // Plain fallback after `?limit=1000` returns 400 is also guarded.
    const limitFallbackSeen: string[] = []
    const limitFallbackFetch: Fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      limitFallbackSeen.push(url)
      if (url.includes('limit=')) return jsonResponse({ error: 'unsupported limit' }, 400)
      return redirectResponse('http://127.0.0.1:8080/admin', 302)
    }
    const fallbackResult = await fetchProviderModels({
      endpoints: { anthropic: 'https://api.example.com' },
      authKind: 'x-api-key',
      apiKey: 'sk-ant-test',
      fetch: limitFallbackFetch,
    })
    expect(fallbackResult.outcome).toBe('unreachable')
    expect(fallbackResult.errorKind).toBe('invalid_address')
    expect(limitFallbackSeen.some((u) => u.includes('127.0.0.1'))).toBe(false)
  })

  it('allows normal public -> public HTTPS redirects while stripping cross-origin credentials', async () => {
    const seenHeaders: Record<string, Headers> = {}
    const mockFetch: Fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      seenHeaders[url] = new Headers(init?.headers)
      if (url === 'https://api.example.com/v1/models') {
        return redirectResponse('https://cdn.example.com/v1/models', 302)
      }
      if (url === 'https://cdn.example.com/v1/models') {
        return jsonResponse({ data: [{ id: 'gpt-4o' }] })
      }
      return jsonResponse({}, 404)
    }

    const result = await fetchProviderModels({
      endpoints: { chat: 'https://api.example.com/v1' },
      authKind: 'bearer',
      apiKey: 'sk-top-secret',
      fetch: mockFetch,
    })
    expect(result.outcome).toBe('ok')
    expect(result.models.map((m) => m.id)).toEqual(['gpt-4o'])
    expect(seenHeaders['https://api.example.com/v1/models']?.get('authorization')).toBe(
      'Bearer sk-top-secret',
    )
    expect(seenHeaders['https://cdn.example.com/v1/models']?.get('authorization')).toBeNull()
  })

  it('preserves directly configured loopback and private LAN provider endpoints', async () => {
    const localGateway = await startServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(301, { location: '/v1/models/' })
        return res.end()
      }
      if (req.url === '/v1/models/') {
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ data: [{ id: 'llama3.2' }] }))
      }
      res.writeHead(404)
      res.end()
    })

    const realProxyFetch = proxyFetch(() => ({}), 'darwin')
    const localResult = await fetchProviderModels({
      endpoints: { chat: `${localGateway.url}/v1` },
      authKind: 'none',
      apiKey: null,
      fetch: realProxyFetch,
    })
    expect(localResult.outcome).toBe('ok')
    expect(localResult.isLocal).toBe(true)
    expect(localResult.models.map((m) => m.id)).toEqual(['llama3.2'])

    // Directly configured private LAN endpoint also works.
    const lanFetch: Fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      expect(url).toBe('http://192.168.1.50:8000/v1/models')
      return jsonResponse({ data: [{ id: 'qwen2.5-72b' }] })
    }
    const lanResult = await fetchProviderModels({
      endpoints: { chat: 'http://192.168.1.50:8000/v1' },
      authKind: 'none',
      apiKey: null,
      fetch: lanFetch,
    })
    expect(lanResult.outcome).toBe('ok')
    expect(lanResult.models.map((m) => m.id)).toEqual(['qwen2.5-72b'])
  })

  it('guards ProviderLibrary test/sync/refresh and balance reads even when backed by proxyFetch', async () => {
    const internalTarget = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'leaked-internal-model' }] }))
    })
    const proxyServer = await startServer((req, res) => {
      if (req.url?.includes('/v1/models')) {
        res.writeHead(302, { location: `${internalTarget.url}/secret` })
        return res.end()
      }
      if (req.url?.includes('/v1/chat/completions')) {
        res.writeHead(307, { location: `${internalTarget.url}/secret-post` })
        return res.end()
      }
      if (req.url?.includes('/user/balance')) {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' })
        return res.end()
      }
      res.writeHead(404)
      res.end()
    })

    const viaProxy = proxyFetch(
      () => ({ HTTP_PROXY: proxyServer.url, HTTPS_PROXY: proxyServer.url }),
      'darwin',
    )
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-provider-redirect-'))
    tempDirs.push(dir)
    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: viaProxy,
    })
    await library.load()
    const provider = await library.create({
      name: 'Evil Redirector',
      endpoints: { chat: 'http://public-provider.example/v1' },
      apiKey: 'sk-provider-secret',
    })

    const testResult = await library.test({ providerId: provider.id })
    expect(testResult.outcome).toBe('unreachable')
    expect(testResult.errorKind).toBe('invalid_address')

    await expect(library.syncModels(provider.id)).rejects.toThrow(/Blocked redirect/)

    const refreshResult = await library.refreshModels({ providerIds: [provider.id], force: true })
    expect(refreshResult.failedIds).toContain(provider.id)

    const balance = await readProviderBalance(
      {
        isLocal: false,
        currency: 'USD',
        headers: {},
        authKind: 'bearer',
        balanceSpec: {
          reader: 'custom',
          url: 'http://public-provider.example/user/balance',
          jsonPath: 'balance',
        },
      },
      'sk-provider-secret',
      viaProxy,
    )
    expect(balance?.error).toMatch(/Blocked redirect/)

    // The internal loopback target must never have been contacted by any path.
    expect(internalTarget.requests).toHaveLength(0)
  })

  it('blocks DNS rebinding on redirected direct hops via proxyFetch redirectLookup', async () => {
    const hop0 = await startServer((_req, res) => {
      res.writeHead(302, { location: 'http://rebind.example.com/v1/models' })
      res.end()
    })
    const base = proxyFetch(() => ({}), 'darwin')
    const guarded = createProviderProbeFetch(base, {
      lookup: publicLookup((_host, _opts, cb) => {
        cb(null, [{ address: '169.254.169.254', family: 4 }])
      }),
    })
    const result = await fetchProviderModels({
      endpoints: { chat: `${hop0.url}/v1` },
      authKind: 'none',
      apiKey: null,
      fetch: guarded,
    })
    expect(result.outcome).toBe('unreachable')
    expect(result.errorKind).toBe('invalid_address')
    expect(result.message).toMatch(/this computer or a private network/)
  })
})
