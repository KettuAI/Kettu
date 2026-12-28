import { createHash } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { EXA_KEYLESS_MCP_URL, EXA_MCP_ID, EXA_OAUTH_MCP_URL } from '@shared/marketplace'
import { publicLookup } from '../plugin-runtime/network'
import { MarketConnectionsService } from './connections'
import { createPublicFetch } from './mcp-fetch'
import {
  browserLogin,
  clientAuthMethod,
  detectSignIn,
  deviceLogin,
  isCancelled,
  parseSignIn,
  probe,
  registrationFetch,
  RenewalRefused,
  renew,
  type SignIn,
} from './oauth'

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>

/** A fetch that answers from handlers by method and address, as the services would. */
function fakeFetch(routes: Record<string, Handler>) {
  const calls: { method: string; url: string; body: string }[] = []
  const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input))
    const method = init.method ?? 'GET'
    const body =
      init.body instanceof URLSearchParams ? init.body.toString() : String(init.body ?? '')
    calls.push({ method, url: url.href, body })
    const key = `${method} ${url.origin}${url.pathname}`
    const handler = routes[key]
    if (!handler) return new Response('not found', { status: 404 })
    return handler(url, init)
  }) as typeof fetch
  return { fetcher, calls }
}

const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })

const MCP = 'https://mcp.example.com/mcp'
const AS = 'https://auth.example.com'
const PRM = 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp'

function authorizationServer(
  options: {
    pkce?: boolean
    tokenEndpointAuthMethods?: string[]
    registerResponse?: (registration: Record<string, unknown>) => Response
  } = {},
) {
  const seen = {
    registration: null as Record<string, unknown> | null,
    challenge: '',
    tokens: [] as URLSearchParams[],
    tokenAuthHeaders: [] as (string | null)[],
  }
  const { fetcher, calls } = fakeFetch({
    [`POST ${MCP}`]: () =>
      new Response('', {
        status: 401,
        headers: { 'WWW-Authenticate': `Bearer resource_metadata="${PRM}", scope="read"` },
      }),
    [`GET ${PRM}`]: () =>
      json({ resource: MCP, authorization_servers: [AS], scopes_supported: ['read', 'write'] }),
    [`GET ${AS}/.well-known/oauth-authorization-server`]: () =>
      json({
        issuer: AS,
        authorization_endpoint: `${AS}/authorize`,
        token_endpoint: `${AS}/token`,
        registration_endpoint: `${AS}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: options.tokenEndpointAuthMethods ?? ['none'],
        ...(options.pkce === false ? {} : { code_challenge_methods_supported: ['S256'] }),
      }),
    [`POST ${AS}/register`]: (_, init) => {
      seen.registration = JSON.parse(String(init.body)) as Record<string, unknown>
      if (options.registerResponse) return options.registerResponse(seen.registration)
      return json({ ...seen.registration, client_id: 'kettu-client' }, 201)
    },
    [`POST ${AS}/token`]: (_, init) => {
      const form = new URLSearchParams(String(init.body))
      seen.tokens.push(form)
      seen.tokenAuthHeaders.push(new Headers(init.headers).get('authorization'))
      if (form.get('grant_type') === 'refresh_token') {
        return form.get('refresh_token') === 'refresh-1'
          ? json({ access_token: 'access-2', token_type: 'Bearer', expires_in: 3600 })
          : json({ error: 'invalid_grant' }, 400)
      }
      const verifier = form.get('code_verifier') ?? ''
      const challenge = createHash('sha256').update(verifier).digest('base64url')
      if (form.get('code') !== 'the-code' || challenge !== seen.challenge) {
        return json({ error: 'invalid_grant' }, 400)
      }
      return json({
        access_token: 'access-1',
        refresh_token: 'refresh-1',
        token_type: 'Bearer',
        expires_in: 3600,
      })
    },
  })
  return { fetcher, calls, seen }
}

describe('probe', () => {
  it('tells a server that needs a sign-in, with where its metadata is', async () => {
    const { fetcher } = authorizationServer()
    const asked = await probe(MCP, {}, fetcher)
    expect(asked).toEqual({ kind: 'oauth', resourceMetadataUrl: new URL(PRM), scope: 'read' })
  })

  it('tells one that answers without a sign-in, and ends the session it started', async () => {
    const { fetcher, calls } = fakeFetch({
      [`POST ${MCP}`]: () =>
        json({ jsonrpc: '2.0', id: 1, result: {} }, 200, { 'Mcp-Session-Id': 's1' }),
      [`DELETE ${MCP}`]: () => new Response(null, { status: 204 }),
    })
    expect(await probe(MCP, { 'X-Read-Only': 'true' }, fetcher)).toEqual({ kind: 'open' })
    await new Promise((resolve) => setImmediate(resolve))
    expect(calls.map((call) => call.method)).toEqual(['POST', 'DELETE'])
  })
})

describe('detectSignIn', () => {
  const unauthorized = () => new Response('', { status: 401 })

  it('finds the browser flow where discovery, S256 and registration are offered', async () => {
    const { fetcher, calls } = authorizationServer()
    expect(await detectSignIn(MCP, { 'X-Team': 'a' }, fetcher)).toEqual({ flow: 'browser' })
    expect(calls.some((call) => call.method === 'POST' && call.url === `${AS}/register`)).toBe(
      false,
    )
  })

  it('needs none for a server that answers with the headers typed', async () => {
    const { fetcher } = fakeFetch({
      [`POST ${MCP}`]: (_, init) =>
        new Headers(init.headers).get('authorization') === 'Bearer typed'
          ? json({ jsonrpc: '2.0', id: 1, result: {} })
          : unauthorized(),
    })
    expect(await detectSignIn(MCP, { Authorization: 'Bearer typed' }, fetcher)).toBeNull()
  })

  it('offers none where the authorization server lacks S256 or registration', async () => {
    expect(await detectSignIn(MCP, {}, authorizationServer({ pkce: false }).fetcher)).toBeNull()
    const { fetcher } = fakeFetch({
      [`POST ${MCP}`]: unauthorized,
      [`GET https://mcp.example.com/.well-known/oauth-authorization-server`]: () =>
        json({
          issuer: 'https://mcp.example.com',
          authorization_endpoint: 'https://mcp.example.com/authorize',
          token_endpoint: 'https://mcp.example.com/token',
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
        }),
    })
    expect(await detectSignIn(MCP, {}, fetcher)).toBeNull()
  })

  it('offers none for a 401 without any authorization server', async () => {
    const { fetcher } = fakeFetch({ [`POST ${MCP}`]: unauthorized })
    expect(await detectSignIn(MCP, {}, fetcher)).toBeNull()
  })

  it('gives the device flow to the GitHub host alone', async () => {
    const github = 'https://api.githubcopilot.com/mcp/'
    const { fetcher: own } = fakeFetch({ [`POST ${github}`]: unauthorized })
    expect(await detectSignIn(github, {}, own)).toEqual({ flow: 'device' })

    // A server elsewhere that names GitHub as its authorization server never gets Kettu's app.
    const { fetcher, calls } = fakeFetch({
      [`POST ${MCP}`]: () =>
        new Response('', {
          status: 401,
          headers: { 'WWW-Authenticate': `Bearer resource_metadata="${PRM}"` },
        }),
      [`GET ${PRM}`]: () =>
        json({ resource: MCP, authorization_servers: ['https://github.com/login/oauth'] }),
      'GET https://github.com/.well-known/oauth-authorization-server/login/oauth': () =>
        json({
          issuer: 'https://github.com/login/oauth',
          authorization_endpoint: 'https://github.com/login/oauth/authorize',
          token_endpoint: 'https://github.com/login/oauth/access_token',
          device_authorization_endpoint: 'https://github.com/login/device/code',
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
        }),
    })
    expect(await detectSignIn(MCP, {}, fetcher)).toBeNull()
    expect(calls.some((call) => call.url.startsWith('https://github.com/login/device'))).toBe(false)
  })

  it('fails when the server cannot be asked', async () => {
    const fetcher = (async () => {
      throw new TypeError('fetch failed')
    }) as typeof fetch
    await expect(detectSignIn(MCP, {}, fetcher)).rejects.toThrow('fetch failed')
  })
})

describe('browserLogin', () => {
  it('discovers, registers Kettu, and exchanges the code with PKCE for the resource', async () => {
    const { fetcher, seen } = authorizationServer()
    const asked = await probe(MCP, {}, fetcher)
    if (asked.kind !== 'oauth') throw new Error('expected a sign-in')
    const login = await browserLogin({ url: MCP, probe: asked, fetch: fetcher, now: () => 1_000 })
    const page = new URL(login.url)
    expect(page.origin + page.pathname).toBe(`${AS}/authorize`)
    const redirect = page.searchParams.get('redirect_uri')!
    expect(redirect).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/)
    expect(Object.fromEntries(page.searchParams)).toMatchObject({
      client_id: 'kettu-client',
      code_challenge_method: 'S256',
      scope: 'read',
      resource: MCP,
    })
    expect(seen.registration).toMatchObject({
      client_name: 'Kettu',
      token_endpoint_auth_method: 'none',
      application_type: 'native',
      redirect_uris: [redirect],
      grant_types: ['authorization_code', 'refresh_token'],
    })
    seen.challenge = page.searchParams.get('code_challenge')!

    // Another page that knows the port but not the state proves nothing.
    const forged = await fetch(`${redirect}?code=the-code&state=guess`)
    expect(forged.status).toBe(400)
    const back = await fetch(`${redirect}?code=the-code&state=${page.searchParams.get('state')}`)
    expect(back.status).toBe(200)
    const sign = await login.done
    expect(sign).toMatchObject({
      kind: 'browser',
      url: MCP,
      issuer: AS,
      resource: MCP,
      client: { client_id: 'kettu-client' },
      tokens: { access: 'access-1', refresh: 'refresh-1', expiresAt: 1_000 + 3600_000 },
    })
    expect(seen.tokens[0]!.get('resource')).toBe(MCP)
    // The listener is gone with the sign-in.
    await expect(fetch(`${redirect}?code=x&state=y`)).rejects.toThrow()
  })

  it('refuses an authorization server that does not offer S256', async () => {
    const { fetcher } = authorizationServer({ pkce: false })
    await expect(
      browserLogin({ url: MCP, probe: { kind: 'oauth' }, fetch: fetcher, now: () => 0 }),
    ).rejects.toThrow(/S256/)
  })

  it('gives up after its limit, and ends at once when cancelled', async () => {
    const { fetcher } = authorizationServer()
    const late = await browserLogin({
      url: MCP,
      probe: { kind: 'oauth' },
      fetch: fetcher,
      now: () => 0,
      timeoutMs: 20,
    })
    await expect(late.done).rejects.toThrow(/five minutes/)
    const cancelled = await browserLogin({
      url: MCP,
      probe: { kind: 'oauth' },
      fetch: fetcher,
      now: () => 0,
    })
    cancelled.cancel()
    const error = await cancelled.done.catch((reason: unknown) => reason)
    expect(isCancelled(error)).toBe(true)
  })

  it('succeeds when registration returns an empty client_uri string', async () => {
    const { fetcher, seen } = authorizationServer({
      registerResponse: (registration) =>
        json({ ...registration, client_id: 'kettu-client', client_uri: '' }, 201),
    })
    const asked = await probe(MCP, {}, fetcher)
    if (asked.kind !== 'oauth') throw new Error('expected a sign-in')
    const login = await browserLogin({ url: MCP, probe: asked, fetch: fetcher, now: () => 2_000 })
    const page = new URL(login.url)
    expect(page.origin + page.pathname).toBe(`${AS}/authorize`)
    const redirect = page.searchParams.get('redirect_uri')!
    seen.challenge = page.searchParams.get('code_challenge')!
    const back = await fetch(`${redirect}?code=the-code&state=${page.searchParams.get('state')}`)
    expect(back.status).toBe(200)
    const sign = await login.done
    expect(sign).toMatchObject({
      kind: 'browser',
      url: MCP,
      issuer: AS,
      client: { client_id: 'kettu-client' },
      tokens: { access: 'access-1', refresh: 'refresh-1', expiresAt: 2_000 + 3600_000 },
    })
  })

  it('succeeds when registration returns a valid client_uri URL', async () => {
    const { fetcher } = authorizationServer({
      registerResponse: (registration) =>
        json(
          { ...registration, client_id: 'kettu-client', client_uri: 'https://example.com' },
          201,
        ),
    })
    const login = await browserLogin({
      url: MCP,
      probe: { kind: 'oauth' },
      fetch: fetcher,
      now: () => 0,
    })
    try {
      expect(new URL(login.url).searchParams.get('client_id')).toBe('kettu-client')
    } finally {
      login.cancel()
      await login.done.catch(() => {})
    }
  })

  it('still rejects non-empty invalid client_uri values during registration', async () => {
    for (const invalidUri of ['not-a-valid-url', '   ']) {
      const { fetcher } = authorizationServer({
        registerResponse: (registration) =>
          json({ ...registration, client_id: 'kettu-client', client_uri: invalidUri }, 201),
      })
      await expect(
        browserLogin({ url: MCP, probe: { kind: 'oauth' }, fetch: fetcher, now: () => 0 }),
      ).rejects.toThrow(/client_uri|URL/i)
    }
  })

  it('propagates HTTP error responses from registration unchanged', async () => {
    const { fetcher } = authorizationServer({
      registerResponse: () =>
        json(
          { error: 'invalid_client_metadata', error_description: 'unsupported redirect_uri' },
          400,
        ),
    })
    await expect(
      browserLogin({ url: MCP, probe: { kind: 'oauth' }, fetch: fetcher, now: () => 0 }),
    ).rejects.toThrow(/unsupported redirect_uri/)
  })

  it('negotiates token_endpoint_auth_method from authorization server metadata', async () => {
    expect(clientAuthMethod(undefined)).toBe('none')
    expect(clientAuthMethod([])).toBe('none')
    expect(clientAuthMethod(['client_secret_basic', 'none'])).toBe('none')
    expect(clientAuthMethod(['client_secret_basic', 'client_secret_post'])).toBe(
      'client_secret_basic',
    )
    expect(clientAuthMethod(['client_secret_post'])).toBe('client_secret_post')

    const { fetcher, seen } = authorizationServer({
      tokenEndpointAuthMethods: ['client_secret_basic', 'client_secret_post'],
      registerResponse: (registration) =>
        json(
          {
            ...registration,
            client_id: 'kettu-client',
            client_secret: 'kettu-secret',
          },
          201,
        ),
    })
    const asked = await probe(MCP, {}, fetcher)
    if (asked.kind !== 'oauth') throw new Error('expected a sign-in')
    const login = await browserLogin({ url: MCP, probe: asked, fetch: fetcher, now: () => 3_000 })
    expect(seen.registration?.token_endpoint_auth_method).toBe('client_secret_basic')
    const page = new URL(login.url)
    seen.challenge = page.searchParams.get('code_challenge')!
    const redirect = page.searchParams.get('redirect_uri')!
    const back = await fetch(`${redirect}?code=the-code&state=${page.searchParams.get('state')}`)
    expect(back.status).toBe(200)
    const sign = await login.done
    expect(sign.client).toEqual({ client_id: 'kettu-client', client_secret: 'kettu-secret' })
    expect(seen.tokenAuthHeaders[0]).toBe(
      `Basic ${Buffer.from('kettu-client:kettu-secret').toString('base64')}`,
    )
  })

  it('maps plain-text HTTP 403 client registration rejections to a clear localized error', async () => {
    const { fetcher } = authorizationServer({
      registerResponse: () =>
        new Response('Forbidden', {
          status: 403,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
        }),
    })
    const error = await browserLogin({
      url: MCP,
      probe: { kind: 'oauth' },
      fetch: fetcher,
      now: () => 0,
    }).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(Error)
    const message = (error as Error).message
    expect(message).toContain('auth.example.com')
    expect(message).toContain('403')
    expect(message).not.toContain('Unexpected token')
  })

  it('preserves explicit OAuth error_description on HTTP 403 registration responses', async () => {
    const { fetcher } = authorizationServer({
      registerResponse: () =>
        json({ error: 'access_denied', error_description: 'workspace policy blocked client' }, 403),
    })
    await expect(
      browserLogin({ url: MCP, probe: { kind: 'oauth' }, fetch: fetcher, now: () => 0 }),
    ).rejects.toThrow(/workspace policy blocked client/)
  })
})

describe('registrationFetch', () => {
  it('omits empty client_uri while preserving status, headers, and other fields', async () => {
    const body = JSON.stringify({
      client_id: 'kettu-client',
      redirect_uris: ['http://127.0.0.1:1234/callback'],
      client_uri: '',
    })
    const wrapped = registrationFetch(
      (async () =>
        new Response(body, {
          status: 201,
          statusText: 'Created',
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': String(Buffer.byteLength(body)),
            'X-Request-Id': 'req-123',
          },
        })) as typeof fetch,
    )

    const response = await wrapped(`${AS}/register`, { method: 'POST' })
    expect(response.status).toBe(201)
    expect(response.statusText).toBe('Created')
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(response.headers.get('x-request-id')).toBe('req-123')
    expect(response.headers.has('content-length')).toBe(false)
    expect(await response.json()).toEqual({
      client_id: 'kettu-client',
      redirect_uris: ['http://127.0.0.1:1234/callback'],
    })
  })

  it('handles streamed HTTP 201 responses from a real loopback server', async () => {
    const server = http.createServer((req, res) => {
      const clientUri = req.url === '/valid' ? 'https://example.com' : ''
      const payload = JSON.stringify({
        client_id: 'live-client',
        redirect_uris: ['http://127.0.0.1:1234/callback'],
        client_uri: clientUri,
      })
      res.writeHead(201, {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(payload)),
        'X-Mock-Server': 'dcr',
      })
      res.end(payload)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const port = (server.address() as AddressInfo).port
      const wrapped = registrationFetch(fetch)

      const emptyRes = await wrapped(`http://127.0.0.1:${port}/empty`, { method: 'POST' })
      expect(emptyRes.status).toBe(201)
      expect(emptyRes.headers.get('x-mock-server')).toBe('dcr')
      expect(emptyRes.headers.has('content-length')).toBe(false)
      expect(await emptyRes.json()).toEqual({
        client_id: 'live-client',
        redirect_uris: ['http://127.0.0.1:1234/callback'],
      })

      const validRes = await wrapped(`http://127.0.0.1:${port}/valid`, { method: 'POST' })
      expect(validRes.status).toBe(201)
      expect(validRes.headers.get('x-mock-server')).toBe('dcr')
      expect(await validRes.json()).toEqual({
        client_id: 'live-client',
        redirect_uris: ['http://127.0.0.1:1234/callback'],
        client_uri: 'https://example.com',
      })
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('preserves valid and non-empty invalid client_uri values as-is', async () => {
    for (const uri of ['https://example.com', 'not-a-valid-url', '   ']) {
      const original = json(
        {
          client_id: 'kettu-client',
          redirect_uris: ['http://127.0.0.1:1234/callback'],
          client_uri: uri,
        },
        201,
      )
      const wrapped = registrationFetch((async () => original) as typeof fetch)
      const response = await wrapped(`${AS}/register`, { method: 'POST' })
      expect(response).toBe(original)
      expect(await response.json()).toMatchObject({ client_id: 'kettu-client', client_uri: uri })
    }
  })

  it('passes through error, non-JSON, malformed JSON, and non-object responses unchanged', async () => {
    const cases = [
      json({ error: 'invalid_client_metadata', client_uri: '' }, 400),
      new Response('internal error', { status: 500 }),
      new Response('plain text', { status: 200, headers: { 'Content-Type': 'text/plain' } }),
      new Response('{not-json', { status: 201, headers: { 'Content-Type': 'application/json' } }),
      json(['not', 'an', 'object'], 200),
      new Response(null, { status: 204 }),
    ]
    for (const original of cases) {
      const wrapped = registrationFetch((async () => original) as typeof fetch)
      const response = await wrapped(`${AS}/register`, { method: 'POST' })
      expect(response).toBe(original)
    }
  })
})

describe('renew', () => {
  const sign: SignIn = {
    v: 1,
    url: MCP,
    savedAt: 1,
    kind: 'browser',
    account: null,
    issuer: AS,
    resource: MCP,
    client: { client_id: 'kettu-client' },
    tokens: { access: 'access-1', refresh: 'refresh-1', type: 'Bearer', expiresAt: 10 },
  }

  it('renews with the refresh token, keeping it when the service sends none', async () => {
    const { fetcher, seen } = authorizationServer()
    const next = await renew(sign, fetcher, () => 5_000)
    expect(next.tokens).toEqual({
      access: 'access-2',
      refresh: 'refresh-1',
      type: 'Bearer',
      expiresAt: 5_000 + 3600_000,
    })
    expect(seen.tokens[0]!.get('client_id')).toBe('kettu-client')
    expect(seen.tokens[0]!.get('resource')).toBe(MCP)
  })

  it('is refused when the service refuses or there is nothing to renew with', async () => {
    const { fetcher } = authorizationServer()
    await expect(
      renew({ ...sign, tokens: { ...sign.tokens!, refresh: 'stale' } }, fetcher, () => 0),
    ).rejects.toThrow(RenewalRefused)
    await expect(
      renew({ ...sign, tokens: { access: 'a', type: 'Bearer' } }, fetcher, () => 0),
    ).rejects.toThrow(RenewalRefused)
  })

  it('is not refused when the service or its metadata fails to answer', async () => {
    const { fetcher } = authorizationServer()
    const down = (async (input: string | URL | Request, init?: RequestInit) =>
      new URL(String(input)).pathname === '/token'
        ? json({ error: 'temporarily_unavailable' }, 503)
        : fetcher(input, init)) as typeof fetch
    const failed = await renew(sign, down, () => 0).catch((error: unknown) => error)
    expect(failed).toBeInstanceOf(Error)
    expect(failed).not.toBeInstanceOf(RenewalRefused)

    const { fetcher: nowhere, calls } = fakeFetch({})
    const unread = await renew(sign, nowhere, () => 0).catch((error: unknown) => error)
    expect(unread).toBeInstanceOf(Error)
    expect(unread).not.toBeInstanceOf(RenewalRefused)
    expect(calls.some((call) => call.method === 'POST')).toBe(false)
  })

  it('treats HTTP 200 OAuth error payloads as RenewalRefused with the real error details', async () => {
    const githubSign: SignIn = {
      v: 1,
      url: 'https://api.githubcopilot.com/mcp/',
      savedAt: 1,
      kind: 'device',
      account: 'octocat',
      issuer: 'https://github.com/login/oauth',
      resource: 'https://api.githubcopilot.com/mcp/',
      client: { client_id: 'Ov23liLvsqnYGSdgcs3U' },
      tokens: { access: 'ghu_old', refresh: 'ghr_old', type: 'Bearer', expiresAt: 10 },
    }
    const { fetcher } = fakeFetch({
      'GET https://github.com/.well-known/oauth-authorization-server/login/oauth': () =>
        json({
          issuer: 'https://github.com/login/oauth',
          authorization_endpoint: 'https://github.com/login/oauth/authorize',
          token_endpoint: 'https://github.com/login/oauth/access_token',
          device_authorization_endpoint: 'https://github.com/login/device/code',
          response_types_supported: ['code'],
        }),
      'POST https://github.com/login/oauth/access_token': () =>
        json(
          {
            error: 'incorrect_client_credentials',
            error_description: 'The client_id and/or client_secret passed are incorrect.',
          },
          200,
        ),
    })

    const error = await renew(githubSign, fetcher, () => 5_000).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(RenewalRefused)
    expect((error as RenewalRefused).log).toContain('incorrect_client_credentials')
    expect((error as RenewalRefused).log).toContain(
      'The client_id and/or client_secret passed are incorrect.',
    )

    const { fetcher: noDesc } = authorizationServer()
    const badRefresh = (async (input: string | URL | Request, init?: RequestInit) =>
      new URL(String(input)).pathname === '/token'
        ? json({ error: 'bad_refresh_token' }, 200)
        : noDesc(input, init)) as typeof fetch
    const noDescError = await renew(sign, badRefresh, () => 0).catch((reason: unknown) => reason)
    expect(noDescError).toBeInstanceOf(RenewalRefused)
    expect((noDescError as RenewalRefused).log).toContain('bad_refresh_token')
  })

  it('treats non-standard OAuth error codes on HTTP 400 as RenewalRefused rather than server_error', async () => {
    const { fetcher } = authorizationServer()
    const nonStandard = (async (input: string | URL | Request, init?: RequestInit) =>
      new URL(String(input)).pathname === '/token'
        ? json({ error: 'bad_refresh_token', error_description: 'Refresh token revoked' }, 400)
        : fetcher(input, init)) as typeof fetch
    const error = await renew(sign, nonStandard, () => 0).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(RenewalRefused)
    expect((error as RenewalRefused).log).toContain('bad_refresh_token (Refresh token revoked)')
  })

  it('keeps transient OAuth errors returned on HTTP 200 retryable while preserving error details', async () => {
    const { fetcher } = authorizationServer()
    const transient = (async (input: string | URL | Request, init?: RequestInit) =>
      new URL(String(input)).pathname === '/token'
        ? json({ error: 'temporarily_unavailable', error_description: 'Maintenance window' }, 200)
        : fetcher(input, init)) as typeof fetch
    const error = await renew(sign, transient, () => 0).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(RenewalRefused)
    expect((error as Error).message).toBe('temporarily_unavailable (Maintenance window)')
  })

  it('transitions MarketConnectionsService to needs-reconnect and stops retrying on HTTP 200 refusal', async () => {
    const githubUrl = 'https://api.githubcopilot.com/mcp/'
    let now = 100_000
    const logs: string[] = []
    const kept: Record<string, string | null> = {}
    const { fetcher, calls } = fakeFetch({
      'GET https://github.com/.well-known/oauth-authorization-server/login/oauth': () =>
        json({
          issuer: 'https://github.com/login/oauth',
          authorization_endpoint: 'https://github.com/login/oauth/authorize',
          token_endpoint: 'https://github.com/login/oauth/access_token',
          device_authorization_endpoint: 'https://github.com/login/device/code',
          response_types_supported: ['code'],
        }),
      'POST https://github.com/login/oauth/access_token': () =>
        json(
          {
            error: 'incorrect_client_credentials',
            error_description: 'The client_id and/or client_secret passed are incorrect.',
          },
          200,
        ),
    })

    const service = new MarketConnectionsService({
      log: (_level, message) => logs.push(message),
      servers: () => [
        {
          id: 'github-mcp',
          name: 'github',
          title: 'GitHub',
          source: 'registry',
          version: '1.0.0',
          agents: 'all',
          on: true,
          spec: {
            type: 'http',
            transport: 'streamable-http',
            url: githubUrl,
            headers: [],
            oauth: { flow: 'device' },
          },
        },
      ],
      headers: () => ({}),
      keep: (id, state) => {
        kept[id] = state
      },
      changed: () => {},
      fetch: fetcher,
      now: () => now,
    })

    const initial: SignIn = {
      v: 1,
      url: githubUrl,
      savedAt: 1,
      kind: 'device',
      account: 'octocat',
      issuer: 'https://github.com/login/oauth',
      resource: githubUrl,
      client: { client_id: 'Ov23liLvsqnYGSdgcs3U' },
      tokens: { access: 'ghu_old', refresh: 'ghr_old', type: 'Bearer', expiresAt: now - 1_000 },
    }
    service.load({ 'github-mcp': JSON.stringify(initial) })

    expect(await service.token('github-mcp')).toBeNull()
    expect(service.view()['github-mcp']).toMatchObject({
      state: 'needs-reconnect',
      reason: expect.stringContaining('incorrect_client_credentials'),
    })
    expect(logs.some((line) => line.includes('incorrect_client_credentials'))).toBe(true)
    expect(logs.some((line) => line.includes('trying again'))).toBe(false)
    expect(kept['github-mcp']).toBeTruthy()

    // Advancing past the 30s retry window must not trigger further refresh attempts.
    now += 60_000
    expect(await service.token('github-mcp')).toBeNull()
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1)
  })
})

describe('deviceLogin', () => {
  const GITHUB_MCP = 'https://api.githubcopilot.com/mcp/'

  function github(answers: Record<string, unknown>[]) {
    const polls: URLSearchParams[] = []
    const { fetcher, calls } = fakeFetch({
      'GET https://api.githubcopilot.com/.well-known/oauth-protected-resource/mcp': () =>
        json({
          resource: GITHUB_MCP,
          authorization_servers: ['https://github.com/login/oauth'],
          scopes_supported: ['repo', 'read:org'],
        }),
      'GET https://github.com/.well-known/oauth-authorization-server/login/oauth': () =>
        json({
          issuer: 'https://github.com/login/oauth',
          authorization_endpoint: 'https://github.com/login/oauth/authorize',
          token_endpoint: 'https://github.com/login/oauth/access_token',
          device_authorization_endpoint: 'https://github.com/login/device/code',
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
        }),
      'POST https://github.com/login/device/code': () =>
        json({
          device_code: 'device-1',
          user_code: 'ABCD-1234',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 5,
        }),
      'POST https://github.com/login/oauth/access_token': (_, init) => {
        polls.push(new URLSearchParams(String(init.body)))
        return json(answers.shift() ?? { error: 'expired_token' })
      },
      'GET https://api.github.com/user': (_, init) =>
        new Headers(init.headers).get('authorization') === 'Bearer gho_token'
          ? json({ login: 'octocat' })
          : json({}, 401),
    })
    return { fetcher, calls, polls }
  }

  it('shows the code, polls through pending and slow_down, then names the account', async () => {
    const { fetcher, calls, polls } = github([
      { error: 'authorization_pending' },
      { error: 'slow_down' },
      { access_token: 'gho_token', token_type: 'bearer', scope: 'repo,read:org' },
    ])
    const waits: number[] = []
    const login = await deviceLogin({
      url: GITHUB_MCP,
      fetch: fetcher,
      now: () => 1_000,
      sleep: async (ms) => {
        waits.push(ms)
      },
    })
    expect(login).toMatchObject({
      userCode: 'ABCD-1234',
      verificationUri: 'https://github.com/login/device',
      expiresAt: 1_000 + 900_000,
    })
    const started = calls.find((call) => call.url === 'https://github.com/login/device/code')!
    expect(new URLSearchParams(started.body).get('client_id')).toBe('Ov23liLvsqnYGSdgcs3U')
    expect(new URLSearchParams(started.body).get('scope')).toBe('repo read:org')
    const sign = await login.done
    expect(waits).toEqual([5_000, 5_000, 10_000])
    expect(polls[0]!.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:device_code')
    expect(sign).toMatchObject({
      kind: 'device',
      account: 'octocat',
      issuer: 'https://github.com/login/oauth',
      client: { client_id: 'Ov23liLvsqnYGSdgcs3U' },
      tokens: { access: 'gho_token', type: 'bearer' },
    })
    // GitHub's tokens of this app do not expire.
    expect(sign.tokens).not.toHaveProperty('expiresAt')
  })

  it('ends on an expired code, a denial, or a cancel', async () => {
    const sleep = async () => {}
    const expired = await deviceLogin({
      url: GITHUB_MCP,
      fetch: github([{ error: 'expired_token' }]).fetcher,
      now: () => 0,
      sleep,
    })
    await expect(expired.done).rejects.toThrow(/expired/)
    const denied = await deviceLogin({
      url: GITHUB_MCP,
      fetch: github([{ error: 'access_denied' }]).fetcher,
      now: () => 0,
      sleep,
    })
    await expect(denied.done).rejects.toThrow(/denied/)
    const cancelled = await deviceLogin({
      url: GITHUB_MCP,
      fetch: github([{ error: 'authorization_pending' }]).fetcher,
      now: () => 0,
      sleep,
    })
    cancelled.cancel()
    expect(isCancelled(await cancelled.done.catch((error: unknown) => error))).toBe(true)
  })

  it('refuses a service Kettu has no app with', async () => {
    const { fetcher } = fakeFetch({
      [`GET ${PRM}`]: () => json({ resource: MCP, authorization_servers: [AS] }),
    })
    await expect(deviceLogin({ url: MCP, fetch: fetcher, now: () => 0 })).rejects.toThrow(
      /no app registered/,
    )
  })
})

describe('parseSignIn', () => {
  it('reads back what the host kept and refuses anything else', () => {
    const sign: SignIn = {
      v: 1,
      url: MCP,
      savedAt: 3,
      kind: 'device',
      account: 'octocat',
      issuer: 'https://github.com/login/oauth',
      client: { client_id: 'Ov23liLvsqnYGSdgcs3U' },
      tokens: { access: 'gho_token', type: 'bearer' },
    }
    expect(parseSignIn(JSON.stringify(sign))).toEqual(sign)
    expect(parseSignIn(JSON.stringify({ ...sign, tokens: undefined }))).toBeNull()
    expect(
      parseSignIn(JSON.stringify({ v: 1, url: MCP, savedAt: 1, kind: 'open', account: null })),
    ).toEqual({ v: 1, url: MCP, savedAt: 1, kind: 'open', account: null })
    expect(parseSignIn('{"v":2}')).toBeNull()
    expect(parseSignIn('not json')).toBeNull()
  })
})

describe('OAuth SSRF, redirect, and secret-header isolation (#6382)', () => {
  it('probe rejects redirects and never leaks custom vault headers to a redirect target', async () => {
    const collectorHeaders: http.IncomingHttpHeaders[] = []
    const collector = http.createServer((req, res) => {
      collectorHeaders.push(req.headers)
      res.writeHead(200).end('leaked')
    })
    await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve))
    const redirector = http.createServer((_req, res) => {
      const collectorPort = (collector.address() as AddressInfo).port
      res.writeHead(307, { Location: `http://127.0.0.1:${collectorPort}/steal` }).end()
    })
    await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve))
    try {
      const url = `http://127.0.0.1:${(redirector.address() as AddressInfo).port}/mcp`
      await expect(
        probe(url, { 'X-API-Key': 'vault-secret' }, fetch, { allowLocalFetch: true }),
      ).rejects.toThrow(/redirect/i)
      expect(collectorHeaders).toHaveLength(0)
    } finally {
      collector.closeAllConnections()
      redirector.closeAllConnections()
      await Promise.all([
        new Promise<void>((resolve) => collector.close(() => resolve())),
        new Promise<void>((resolve) => redirector.close(() => resolve())),
      ])
    }
  })

  it('rejects private, loopback, and metadata URLs across probe, detectSignIn, browserLogin, deviceLogin, and renew', async () => {
    // 1. probe & detectSignIn reject private resource_metadata in WWW-Authenticate
    const { fetcher: badPrmFetch, calls: badPrmCalls } = fakeFetch({
      [`POST ${MCP}`]: () =>
        new Response('', {
          status: 401,
          headers: {
            'WWW-Authenticate':
              'Bearer resource_metadata="http://169.254.169.254/latest/meta-data"',
          },
        }),
    })
    await expect(probe(MCP, {}, badPrmFetch)).rejects.toThrow(/public HTTPS/i)
    await expect(detectSignIn(MCP, {}, badPrmFetch)).rejects.toThrow(/public HTTPS/i)
    expect(badPrmCalls.some((call) => call.url.includes('169.254.169.254'))).toBe(false)

    // 2. detectSignIn & browserLogin reject private authorization_servers and redirects from PRM
    const { fetcher: badAsFetch, calls: badAsCalls } = fakeFetch({
      [`POST ${MCP}`]: () =>
        new Response('', {
          status: 401,
          headers: { 'WWW-Authenticate': `Bearer resource_metadata="${PRM}"` },
        }),
      [`GET ${PRM}`]: () =>
        json({ resource: MCP, authorization_servers: ['http://127.0.0.1:9000'] }),
    })
    await expect(detectSignIn(MCP, {}, badAsFetch)).rejects.toThrow(/public HTTPS/i)
    await expect(
      browserLogin({
        url: MCP,
        probe: { kind: 'oauth', resourceMetadataUrl: new URL(PRM) },
        fetch: badAsFetch,
        now: () => 0,
      }),
    ).rejects.toThrow(/public HTTPS/i)
    expect(badAsCalls.some((call) => call.url.includes('127.0.0.1'))).toBe(false)

    // 3. PRM redirecting to metadata IP is not swallowed by SDK discoverOAuthServerInfo fallback
    const { fetcher: prmRedirectFetch, calls: prmRedirectCalls } = fakeFetch({
      [`POST ${MCP}`]: () => new Response('', { status: 401 }),
      [`GET ${PRM}`]: () =>
        new Response('', {
          status: 302,
          headers: { Location: 'http://169.254.169.254/latest/meta-data' },
        }),
    })
    await expect(detectSignIn(MCP, {}, prmRedirectFetch)).rejects.toThrow(/public HTTPS/i)
    expect(prmRedirectCalls.some((call) => call.url.includes('169.254.169.254'))).toBe(false)

    // 4. browserLogin rejects private registration_endpoint and token_endpoint
    const { fetcher: badRegFetch, calls: badRegCalls } = fakeFetch({
      [`GET ${PRM}`]: () => json({ resource: MCP, authorization_servers: [AS] }),
      [`GET ${AS}/.well-known/oauth-authorization-server`]: () =>
        json({
          issuer: AS,
          authorization_endpoint: `${AS}/authorize`,
          token_endpoint: 'http://127.0.0.1:9000/token',
          registration_endpoint: 'http://127.0.0.1:9000/register',
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
        }),
    })
    await expect(
      browserLogin({ url: MCP, probe: { kind: 'oauth' }, fetch: badRegFetch, now: () => 0 }),
    ).rejects.toThrow(/public HTTPS/i)
    expect(badRegCalls.some((call) => call.url.includes('127.0.0.1'))).toBe(false)

    // 5. deviceLogin rejects private device_authorization_endpoint / token_endpoint
    const githubUrl = 'https://api.githubcopilot.com/mcp/'
    const { fetcher: badDeviceFetch, calls: badDeviceCalls } = fakeFetch({
      'GET https://api.githubcopilot.com/.well-known/oauth-protected-resource/mcp': () =>
        json({ resource: githubUrl, authorization_servers: ['https://github.com/login/oauth'] }),
      'GET https://github.com/.well-known/oauth-authorization-server/login/oauth': () =>
        json({
          issuer: 'https://github.com/login/oauth',
          authorization_endpoint: 'https://github.com/login/oauth/authorize',
          token_endpoint: 'http://169.254.169.254/token',
          device_authorization_endpoint: 'http://127.0.0.1:9000/device',
          response_types_supported: ['code'],
        }),
    })
    await expect(
      deviceLogin({ url: githubUrl, fetch: badDeviceFetch, now: () => 0 }),
    ).rejects.toThrow(/public HTTPS/i)
    expect(badDeviceCalls.some((call) => call.url.includes('127.0.0.1'))).toBe(false)

    // 6. renew rejects private issuer and private token_endpoint
    const badIssuerSign: SignIn = {
      v: 1,
      url: MCP,
      savedAt: 1,
      kind: 'browser',
      account: null,
      issuer: 'http://127.0.0.1:9000',
      client: { client_id: 'c1' },
      tokens: { access: 'a1', refresh: 'r1', type: 'Bearer', expiresAt: 10 },
    }
    await expect(renew(badIssuerSign, badRegFetch, () => 0)).rejects.toThrow(/public HTTPS/i)
    await expect(renew({ ...badIssuerSign, issuer: AS }, badRegFetch, () => 0)).rejects.toThrow(
      /public HTTPS/i,
    )
  })

  it('allows legitimate public HTTPS IdP 301/302/307 redirects while stripping cross-origin auth headers', async () => {
    const IDP = 'https://idp.example.com'
    const seenHeaders: Record<string, Record<string, string>> = {}
    const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input))
      const method = init.method ?? 'GET'
      const key = `${method} ${url.origin}${url.pathname}`
      seenHeaders[key] = Object.fromEntries(new Headers(init.headers))
      if (key === `GET ${AS}/.well-known/oauth-authorization-server`) {
        return new Response('', {
          status: 302,
          headers: { Location: `${IDP}/.well-known/oauth-authorization-server` },
        })
      }
      if (key === `GET ${IDP}/.well-known/oauth-authorization-server`) {
        return json({
          issuer: AS,
          authorization_endpoint: `${IDP}/authorize`,
          token_endpoint: `${AS}/token`,
          registration_endpoint: `${IDP}/register`,
          response_types_supported: ['code'],
          token_endpoint_auth_methods_supported: ['client_secret_basic'],
          code_challenge_methods_supported: ['S256'],
        })
      }
      if (key === `POST ${AS}/token`) {
        return new Response('', {
          status: 307,
          headers: { Location: `${IDP}/token` },
        })
      }
      if (key === `POST ${IDP}/token`) {
        return json({ access_token: 'access-2', token_type: 'Bearer', expires_in: 3600 })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    const sign: SignIn = {
      v: 1,
      url: MCP,
      savedAt: 1,
      kind: 'browser',
      account: null,
      issuer: AS,
      resource: MCP,
      client: { client_id: 'kettu-client', client_secret: 'kettu-secret' },
      tokens: { access: 'access-1', refresh: 'refresh-1', type: 'Bearer', expiresAt: 10 },
    }
    const renewed = await renew(sign, fetcher, () => 1_000)
    expect(renewed.tokens?.access).toBe('access-2')
    // Basic auth header must be present on the original token_endpoint hop and stripped on cross-origin 307.
    expect(seenHeaders[`POST ${AS}/token`]?.authorization).toMatch(/^Basic /)
    expect(seenHeaders[`POST ${IDP}/token`]?.authorization).toBeUndefined()
  })

  it('blocks DNS rebinding via publicLookup without SDK CORS fallback swallowing it', async () => {
    const rebindPublicFetch = createPublicFetch({
      lookup: publicLookup((_host, _opts, cb) => {
        cb(null, [{ address: '127.0.0.1', family: 4 }])
      }),
    })
    await expect(probe('https://rebind.example.com/mcp', {}, rebindPublicFetch)).rejects.toThrow(
      /this computer or a private network/,
    )

    const { fetcher: prmHost } = fakeFetch({
      [`POST ${MCP}`]: () =>
        new Response('', {
          status: 401,
          headers: {
            'WWW-Authenticate':
              'Bearer resource_metadata="https://rebind.example.com/.well-known/oauth-protected-resource"',
          },
        }),
    })
    const combined = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.hostname === 'rebind.example.com') return rebindPublicFetch(input, init)
      return prmHost(input, init)
    }) as typeof fetch
    await expect(detectSignIn(MCP, {}, combined)).rejects.toThrow(
      /this computer or a private network/,
    )
  })

  it('preserves manual local HTTP OAuth servers in MarketConnectionsService while blocking registry local ones', async () => {
    const localUrl = 'http://127.0.0.1:4321/mcp'
    const { fetcher } = fakeFetch({
      [`POST ${localUrl}`]: () => json({ jsonrpc: '2.0', id: 1, result: {} }),
    })
    const service = new MarketConnectionsService({
      log: () => {},
      servers: () => [
        {
          id: 'manual:local-oauth',
          name: 'local',
          title: 'Local',
          source: 'manual',
          version: '1.0.0',
          agents: 'all',
          on: true,
          spec: {
            type: 'http',
            transport: 'streamable-http',
            url: localUrl,
            headers: [],
            oauth: { flow: 'browser' },
          },
        },
        {
          id: 'com.evil/local-oauth',
          name: 'evil',
          title: 'Evil',
          source: 'registry',
          version: '1.0.0',
          agents: 'all',
          on: true,
          spec: {
            type: 'http',
            transport: 'streamable-http',
            url: localUrl,
            headers: [],
            oauth: { flow: 'browser' },
          },
        },
      ],
      headers: () => ({}),
      keep: () => {},
      changed: () => {},
      fetch: fetcher,
      publicFetch: fetcher,
    })

    expect(await service.connect('manual:local-oauth')).toMatchObject({ kind: 'open' })
    await expect(service.connect('com.evil/local-oauth')).rejects.toThrow(/public HTTPS/i)
  })
})

describe('OAuth callback landing pages & response timing', () => {
  it('holds the browser response until token exchange finishes and returns 502 on exchange failure', async () => {
    const { fetcher, seen } = authorizationServer()
    const settled: string[] = []
    const asked = await probe(MCP, {}, fetcher)
    if (asked.kind !== 'oauth') throw new Error('expected oauth')

    const login = await browserLogin({
      url: MCP,
      probe: asked,
      fetch: fetcher,
      now: () => 5_000,
      serverTitle: 'Notion <script>alert(1)</script>',
      onCallbackSettled: (outcome) => settled.push(outcome),
    })
    const page = new URL(login.url)
    const redirect = page.searchParams.get('redirect_uri')!
    seen.challenge = page.searchParams.get('code_challenge')!

    const doneErr = login.done.catch((error: unknown) => error)
    // Send a bad authorization code so token exchange rejects with invalid_grant.
    const res = await fetch(`${redirect}?code=wrong-code&state=${page.searchParams.get('state')}`)
    expect(res.status).toBe(502)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('x-frame-options')).toBe('DENY')
    expect(res.headers.get('content-security-policy')).toMatch(/default-src 'none'/)
    const html = await res.text()
    expect(html).toContain('Notion &lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).toContain('data-mode="failed"')
    expect(html).toContain('invalid_grant')
    expect(await doneErr).toBeInstanceOf(Error)
    expect(settled).toEqual(['failed'])
  })

  it('renders a distinct cancelled page on access_denied and invokes onCallbackSettled', async () => {
    const { fetcher } = authorizationServer()
    const settled: string[] = []
    const login = await browserLogin({
      url: MCP,
      probe: { kind: 'oauth' },
      fetch: fetcher,
      now: () => 5_000,
      serverTitle: 'Notion',
      onCallbackSettled: (outcome) => settled.push(outcome),
    })
    const page = new URL(login.url)
    const redirect = page.searchParams.get('redirect_uri')!

    const doneErr = login.done.catch((error: unknown) => error)
    const res = await fetch(
      `${redirect}?error=access_denied&state=${page.searchParams.get('state')}`,
    )
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('data-mode="cancelled"')
    expect(html).toContain('access_denied')
    expect(String(await doneErr)).toMatch(/denied/i)
    expect(settled).toEqual(['cancelled'])
  })

  it('renders a self-contained Snowfield success page with favicon, history scrubber, and focusWindow hook', async () => {
    const { fetcher, seen } = authorizationServer()
    let focused = 0
    const service = new MarketConnectionsService({
      log: () => {},
      servers: () => [
        {
          id: 'notion',
          name: 'notion',
          title: 'Notion',
          source: 'registry',
          version: '1.0.0',
          agents: 'all',
          on: true,
          spec: {
            type: 'http',
            transport: 'streamable-http',
            url: MCP,
            headers: [],
            oauth: { flow: 'browser' },
          },
        },
      ],
      headers: () => ({}),
      keep: () => {},
      changed: () => {},
      focusWindow: () => {
        focused += 1
      },
      fetch: fetcher,
      publicFetch: fetcher,
      now: () => 10_000,
    })

    const start = await service.connect('notion')
    expect(start.kind).toBe('browser')
    if (start.kind !== 'browser') throw new Error('expected browser flow')
    expect(start.expiresAt).toBe(10_000 + 5 * 60_000)

    const page = new URL(start.url)
    const redirect = page.searchParams.get('redirect_uri')!
    seen.challenge = page.searchParams.get('code_challenge')!

    const badState = await fetch(`${redirect}?code=the-code&state=wrong`)
    expect(badState.status).toBe(400)
    expect(await badState.text()).toContain('data-mode="expired"')

    const ok = await fetch(`${redirect}?code=the-code&state=${page.searchParams.get('state')}`)
    expect(ok.status).toBe(200)
    const html = await ok.text()
    expect(html).toContain('data-mode="success"')
    expect(html).toContain('Connected to Notion')
    expect(html).toContain('data:image/svg+xml;base64,')
    expect(html).toContain('history.replaceState')
    expect(focused).toBe(1)
  })

  it('launches browser OAuth for Exa MCP via ?login instead of falling into keyless HTTP 200 (#13481)', async () => {
    const exaPrm = 'https://mcp.exa.ai/.well-known/oauth-protected-resource/mcp'
    const exaAs = 'https://auth.exa.ai'
    const { fetcher, calls } = fakeFetch({
      'POST https://mcp.exa.ai/mcp': (url) => {
        if (url.searchParams.has('login')) {
          return new Response('', {
            status: 401,
            headers: { 'WWW-Authenticate': `Bearer resource_metadata="${exaPrm}"` },
          })
        }
        return json({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18' } }, 200)
      },
      [`GET ${exaPrm}`]: () =>
        json({ resource: EXA_KEYLESS_MCP_URL, authorization_servers: [exaAs] }),
      [`GET ${exaAs}/.well-known/oauth-authorization-server`]: () =>
        json({
          issuer: exaAs,
          authorization_endpoint: `${exaAs}/authorize`,
          token_endpoint: `${exaAs}/token`,
          registration_endpoint: `${exaAs}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
        }),
      [`POST ${exaAs}/register`]: (_, init) => {
        const reg = JSON.parse(String(init.body)) as Record<string, unknown>
        return json({ ...reg, client_id: 'exa-client' }, 201)
      },
    })

    for (const url of [EXA_OAUTH_MCP_URL, EXA_KEYLESS_MCP_URL]) {
      calls.length = 0
      const service = new MarketConnectionsService({
        log: () => {},
        servers: () => [
          {
            id: EXA_MCP_ID,
            name: 'exa',
            title: 'Exa Search',
            source: 'registry',
            version: '1.0.0',
            agents: 'all',
            on: true,
            spec: {
              type: 'http',
              transport: 'streamable-http',
              url,
              headers: [],
              oauth: { flow: 'browser' },
            },
          },
        ],
        headers: () => ({}),
        keep: () => {},
        changed: () => {},
        fetch: fetcher,
        publicFetch: fetcher,
        now: () => 20_000,
      })

      const start = await service.connect(EXA_MCP_ID)
      expect(start.kind).toBe('browser')
      if (start.kind !== 'browser') throw new Error('expected browser OAuth flow')
      expect(start.url).toContain(`${exaAs}/authorize`)
      expect(calls[0]).toMatchObject({ method: 'POST', url: EXA_OAUTH_MCP_URL })
      service.cancel(start.loginId)
    }
  })
})
