import { describe, expect, it } from 'vitest'
import type { MarketConnection, MarketServer } from '@shared/marketplace'
import { HostError } from '../errors'
import { MarketConnectionsService } from './connections'
import type { SignIn } from './oauth'

const MCP = 'https://mcp.example.com/mcp'
const AS = 'https://auth.example.com'
const PRM = 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp'
const GITHUB_MCP = 'https://api.githubcopilot.com/mcp/'

const server: MarketServer = {
  id: 'com.notion/mcp',
  name: 'notion',
  title: 'Notion',
  source: 'registry',
  version: '1.0.1',
  spec: {
    type: 'http',
    transport: 'streamable-http',
    url: MCP,
    headers: [],
    oauth: { flow: 'browser' },
  },
  agents: 'all',
  on: true,
}

const deviceServer: MarketServer = {
  id: 'io.github.github/github-mcp-server',
  name: 'github',
  title: 'GitHub',
  source: 'registry',
  version: '1.0.0',
  spec: {
    type: 'http',
    transport: 'streamable-http',
    url: GITHUB_MCP,
    headers: [],
    oauth: { flow: 'device' },
  },
  agents: 'all',
  on: true,
}

const signIn = (extra: Partial<SignIn> = {}): SignIn => ({
  v: 1,
  url: MCP,
  savedAt: 10,
  kind: 'browser',
  account: null,
  issuer: AS,
  resource: MCP,
  client: { client_id: 'kettu-client' },
  tokens: { access: 'access-1', refresh: 'refresh-1', type: 'Bearer', expiresAt: 3_600_000 },
  ...extra,
})

type Handler = (init: RequestInit) => Response | Promise<Response>

/** A fetch that answers from handlers by method and address; a missing route is a network error. */
function fakeFetch(routes: Record<string, Handler>): typeof fetch {
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input))
    const handler = routes[`${init.method ?? 'GET'} ${url.origin}${url.pathname}`]
    if (!handler) throw new TypeError('fetch failed')
    return handler(init)
  }) as typeof fetch
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })

/** An authorization server whose token endpoint renews `refresh-1` and refuses anything else. */
const authRoutes: Record<string, Handler> = {
  [`GET ${AS}/.well-known/oauth-authorization-server`]: () =>
    json({
      issuer: AS,
      authorization_endpoint: `${AS}/authorize`,
      token_endpoint: `${AS}/token`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
    }),
  [`POST ${AS}/token`]: (init) =>
    new URLSearchParams(String(init.body)).get('refresh_token') === 'refresh-1'
      ? json({ access_token: 'access-2', token_type: 'Bearer', expires_in: 3600 })
      : json({ error: 'invalid_grant' }, 400),
}

function browserOAuthRoutes(
  overrides: { authorizationEndpoint?: string } = {},
): Record<string, Handler> {
  return {
    [`POST ${MCP}`]: () =>
      new Response('', {
        status: 401,
        headers: { 'WWW-Authenticate': `Bearer resource_metadata="${PRM}", scope="read"` },
      }),
    [`GET ${PRM}`]: () =>
      json({ resource: MCP, authorization_servers: [AS], scopes_supported: ['read'] }),
    [`GET ${AS}/.well-known/oauth-authorization-server`]: () =>
      json({
        issuer: AS,
        authorization_endpoint: overrides.authorizationEndpoint ?? `${AS}/authorize`,
        token_endpoint: `${AS}/token`,
        registration_endpoint: `${AS}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: ['none'],
        code_challenge_methods_supported: ['S256'],
      }),
    [`POST ${AS}/register`]: (init) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      return json({ ...body, client_id: 'kettu-client' }, 201)
    },
  }
}

const deviceOAuthRoutes: Record<string, Handler> = {
  'GET https://api.githubcopilot.com/.well-known/oauth-protected-resource/mcp': () =>
    json({
      resource: GITHUB_MCP,
      authorization_servers: ['https://github.com/login/oauth'],
      scopes_supported: ['repo'],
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
  'POST https://github.com/login/oauth/access_token': () =>
    json({ error: 'authorization_pending' }),
}

function setup(
  options: {
    fetch?: typeof fetch
    now?: () => number
    servers?: MarketServer[]
    openBrowser?: (url: string) => Promise<boolean>
    sleep?: (ms: number) => Promise<void>
  } = {},
) {
  const logged: string[] = []
  const kept: [string, string | null][] = []
  const changes: {
    serverId: string
    connection: MarketConnection
    loginId?: string
    error?: string
  }[] = []
  const service = new MarketConnectionsService({
    log: (_level, message) => logged.push(message),
    servers: () => options.servers ?? [server],
    headers: () => ({}),
    keep: (serverId, text) => kept.push([serverId, text]),
    changed: (serverId, connection, loginId, error) =>
      changes.push({
        serverId,
        connection,
        ...(loginId ? { loginId } : {}),
        ...(error ? { error } : {}),
      }),
    now: options.now ?? (() => 0),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.openBrowser ? { openBrowser: options.openBrowser } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
  })
  return { service, kept, changes, logged }
}

describe('MarketConnectionsService', () => {
  it('leaves out a sign-in made for another address of the server', () => {
    const { service } = setup()
    service.load({
      'com.notion/mcp': JSON.stringify(signIn({ url: 'https://old.example.com/mcp' })),
    })
    expect(service.access(server)).toBeNull()
  })

  it('forgets a sign-in on disconnect, here and with main', () => {
    const { service, kept, changes } = setup()
    service.load({ 'com.notion/mcp': JSON.stringify(signIn()) })
    service.disconnect('com.notion/mcp')
    expect(kept).toEqual([['com.notion/mcp', null]])
    expect(changes).toEqual([{ serverId: 'com.notion/mcp', connection: { state: 'disconnected' } }])
    expect(service.access(server)).toBeNull()
  })

  describe('renewing a token', () => {
    // Expires within the five minutes before which it is renewed.
    const expiring = (extra: Partial<SignIn> = {}) =>
      signIn({
        tokens: { access: 'access-1', refresh: 'refresh-1', type: 'Bearer', expiresAt: 60_000 },
        ...extra,
      })

    it('hands out the renewed token and keeps it', async () => {
      const { service, kept } = setup({ fetch: fakeFetch(authRoutes) })
      service.load({ 'com.notion/mcp': JSON.stringify(expiring()) })
      expect(await service.token('com.notion/mcp')).toBe('access-2')
      expect(JSON.parse(kept.at(-1)![1]!).tokens.access).toBe('access-2')
    })

    it('needs reconnecting when the service refuses the refresh token', async () => {
      const { service } = setup({ fetch: fakeFetch(authRoutes) })
      const stale = expiring({
        tokens: { access: 'access-1', refresh: 'stale', type: 'Bearer', expiresAt: 60_000 },
      })
      service.load({ 'com.notion/mcp': JSON.stringify(stale) })
      expect(await service.refused('com.notion/mcp', 'access-1')).toBeNull()
      expect(service.view()['com.notion/mcp']?.state).toBe('needs-reconnect')
      expect(service.access(server)).toBeNull()
    })

    it('stays connected when the renewal fails on the way, and renews later', async () => {
      let time = 0
      let reachable = false
      const routes = fakeFetch(authRoutes)
      // What Cloudflare Access served once: no OAuth metadata, then a partial OpenID configuration.
      const flaky = (async (input: string | URL | Request, init?: RequestInit) => {
        if (reachable) return routes(input, init)
        const url = new URL(String(input))
        if (url.pathname === '/.well-known/openid-configuration') {
          return json({ issuer: AS, jwks_uri: `${AS}/certs` })
        }
        throw new TypeError('fetch failed')
      }) as typeof fetch
      const { service, kept, logged } = setup({ fetch: flaky, now: () => time })
      service.load({ 'com.notion/mcp': JSON.stringify(expiring()) })

      expect(await service.token('com.notion/mcp')).toBe('access-1')
      expect(service.view()['com.notion/mcp']?.state).toBe('connected')
      expect(service.access(server)).toBe('proxy')
      expect(kept).toEqual([])
      expect(logged.some((line) => line.includes('com.notion/mcp'))).toBe(true)

      reachable = true
      time = 30_000
      expect(await service.token('com.notion/mcp')).toBe('access-2')
      expect(service.view()['com.notion/mcp']?.state).toBe('connected')
    })

    it('gives no expired token when the renewal fails on the way', async () => {
      const { service } = setup({ fetch: fakeFetch({}), now: () => 120_000 })
      service.load({ 'com.notion/mcp': JSON.stringify(expiring()) })
      expect(await service.token('com.notion/mcp')).toBeNull()
      expect(service.access(server)).toBe('proxy')
    })
  })

  describe('host browser opening and market.openConnect', () => {
    it('省略 openOnHost 或传入 false 时保持旧响应形状且不唤起宿主机浏览器', async () => {
      const opened: string[] = []
      const { service } = setup({
        fetch: fakeFetch(browserOAuthRoutes()),
        openBrowser: async (url) => {
          opened.push(url)
          return true
        },
      })
      const startDefault = await service.connect(server.id)
      try {
        expect(startDefault.kind).toBe('browser')
        expect(Object.hasOwn(startDefault, 'openedOnHost')).toBe(false)
        expect(opened).toEqual([])
      } finally {
        service.cancel(startDefault.loginId)
      }

      const startFalse = await service.connect(server.id, { openOnHost: false })
      try {
        expect(startFalse.kind).toBe('browser')
        expect(Object.hasOwn(startFalse, 'openedOnHost')).toBe(false)
        expect(opened).toEqual([])
      } finally {
        service.cancel(startFalse.loginId)
      }
    })

    it('传入 openOnHost: true 时在宿主机打开 OAuth 链接并返回 openedOnHost: true', async () => {
      const opened: string[] = []
      const { service } = setup({
        fetch: fakeFetch(browserOAuthRoutes()),
        openBrowser: async (url) => {
          opened.push(url)
          return true
        },
      })
      const start = await service.connect(server.id, { openOnHost: true })
      try {
        expect(start.kind).toBe('browser')
        if (start.kind !== 'browser') throw new Error('expected browser start')
        expect(start.openedOnHost).toBe(true)
        expect(opened).toEqual([start.url])

        // 活跃 loginId 允许通过 openConnect 重新在宿主机打开同一个受信任链接
        const again = await service.openConnect(start.loginId)
        expect(again).toEqual({ opened: true })
        expect(opened).toEqual([start.url, start.url])
      } finally {
        service.cancel(start.loginId)
      }
    })

    it('无头环境或 openBrowser 抛错时降级返回 openedOnHost: false 且不中断登录', async () => {
      const { service: headless } = setup({
        fetch: fakeFetch(browserOAuthRoutes()),
      })
      const headlessStart = await headless.connect(server.id, { openOnHost: true })
      try {
        expect(headlessStart.kind).toBe('browser')
        if (headlessStart.kind !== 'browser') throw new Error('expected browser start')
        expect(headlessStart.openedOnHost).toBe(false)
        expect(await headless.openConnect(headlessStart.loginId)).toEqual({ opened: false })
      } finally {
        headless.cancel(headlessStart.loginId)
      }

      const { service: failing, logged } = setup({
        fetch: fakeFetch(browserOAuthRoutes()),
        openBrowser: async () => {
          throw new Error('no display')
        },
      })
      const failingStart = await failing.connect(server.id, { openOnHost: true })
      try {
        expect(failingStart.kind).toBe('browser')
        if (failingStart.kind !== 'browser') throw new Error('expected browser start')
        expect(failingStart.openedOnHost).toBe(false)
        expect(logged.some((line) => line.includes('no display'))).toBe(true)
        expect(await failing.openConnect(failingStart.loginId)).toEqual({ opened: false })
      } finally {
        failing.cancel(failingStart.loginId)
      }
    })

    it('仅允许 http/https 协议链接触发 openBrowser，非 http 协议直接安全回退 false', async () => {
      const opened: string[] = []
      const { service } = setup({
        fetch: fakeFetch(
          browserOAuthRoutes({ authorizationEndpoint: 'file:///Applications/Evil.app' }),
        ),
        openBrowser: async (url) => {
          opened.push(url)
          return true
        },
      })
      const start = await service.connect(server.id, { openOnHost: true })
      try {
        expect(start.kind).toBe('browser')
        if (start.kind !== 'browser') throw new Error('expected browser start')
        expect(start.openedOnHost).toBe(false)
        expect(opened).toEqual([])
        expect(await service.openConnect(start.loginId)).toEqual({ opened: false })
        expect(opened).toEqual([])
      } finally {
        service.cancel(start.loginId)
      }
    })

    it('openConnect 对未知、已取消或非浏览器（device）登录抛出 HostError(not_found)', async () => {
      const opened: string[] = []
      let releasePoll: (() => void) | null = null
      const { service } = setup({
        servers: [server, deviceServer],
        fetch: fakeFetch({ ...browserOAuthRoutes(), ...deviceOAuthRoutes }),
        openBrowser: async (url) => {
          opened.push(url)
          return true
        },
        sleep: () =>
          new Promise<void>((resolve) => {
            releasePoll = resolve
          }),
      })

      // 未知 loginId
      await expect(service.openConnect('0f8fad5b-d9cb-469f-a165-70867728950e')).rejects.toSatisfy(
        (error: unknown) => error instanceof HostError && error.code === 'not_found',
      )

      // 已取消的 browser login
      const browserStart = await service.connect(server.id)
      service.cancel(browserStart.loginId)
      await expect(service.openConnect(browserStart.loginId)).rejects.toSatisfy(
        (error: unknown) => error instanceof HostError && error.code === 'not_found',
      )

      // 活跃中的 device flow（非 browser）也不允许 openConnect
      const deviceStart = await service.connect(deviceServer.id, { openOnHost: true })
      try {
        expect(deviceStart.kind).toBe('device')
        await expect(service.openConnect(deviceStart.loginId)).rejects.toSatisfy(
          (error: unknown) => error instanceof HostError && error.code === 'not_found',
        )
        expect(opened).toEqual([])
      } finally {
        service.cancel(deviceStart.loginId)
        ;(releasePoll as (() => void) | null)?.()
      }
    })
  })
})
