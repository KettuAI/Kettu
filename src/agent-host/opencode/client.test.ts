import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { ProgramOptions, ProgramRun } from '../adapter-install'
import { TextRing } from '../ring'
import { OpenCodeClient, type OpenCodeClientOptions } from './client'
import { ServerError } from './server'

function run(stdout = '', code: number | null = 0, stderr = ''): ProgramRun {
  const output = new TextRing(4096)
  output.push(stderr)
  return { code, signal: null, timedOut: false, aborted: false, output, stdout }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function list(data: unknown[]): string {
  return JSON.stringify({ location: { directory: '/tmp' }, data })
}

interface Routes {
  integrations: unknown[]
  native?: ProgramRun
  credentials?: unknown[]
  import?: ProgramRun
}

function runner(routes: Routes): {
  run: (options: ProgramOptions) => Promise<ProgramRun>
  calls: ProgramOptions[]
} {
  const calls: ProgramOptions[] = []
  return {
    calls,
    run: async (options) => {
      const [command, method, path] = options.args
      calls.push(options)
      if (command === 'api' && method === 'get' && path === '/api/integration') {
        return run(list(routes.integrations))
      }
      if (command === 'api' && method === 'get' && path === '/api/experimental/usage/limits') {
        return routes.native ?? run('', 1, 'HTTP 404 Not Found\n')
      }
      if (command === 'api' && method === 'get' && path === '/api/credential') {
        if (!routes.credentials) return run('', 1, 'HTTP 500\n')
        return run(JSON.stringify({ data: routes.credentials }))
      }
      if (command === 'auth' && method === 'import') {
        return routes.import ?? run('', 0, 'Imported 1 credential\n')
      }
      if (command === 'api' && method === 'delete') return run()
      if (command === 'api' && method === 'post' && path?.endsWith('/activate')) {
        return run()
      }
      throw new Error(`unexpected ${options.args.join(' ')}`)
    },
  }
}

type FetchRoute = (url: string, init: RequestInit) => Response | Promise<Response>

function fetcher(routes: Record<string, FetchRoute>): {
  fetch: typeof globalThis.fetch
  calls: { url: string; init: RequestInit }[]
} {
  const calls: { url: string; init: RequestInit }[] = []
  const fetch = vi.fn(async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init: init ?? {} })
    for (const [prefix, answer] of Object.entries(routes)) {
      if (url.startsWith(prefix)) return await answer(url, init ?? {})
    }
    throw new TypeError(`no route for ${url}`)
  }) as unknown as typeof globalThis.fetch
  return { fetch, calls }
}

const OAUTH = { id: 'device', type: 'oauth', label: 'OpenCode Console account' }
const KEY = { type: 'key' }
const ENV = (name: string): unknown => ({ type: 'env', names: [name] })

const OPENCODE = {
  id: 'opencode',
  name: 'OpenCode Console',
  methods: [OAUTH],
  connections: [{ type: 'credential', id: 'cred_oc', label: 'Personal', method: 'oauth' }],
}
const OPENCODE_GO = {
  id: 'opencode-go',
  name: 'OpenCode Go',
  methods: [KEY, ENV('OPENCODE_API_KEY')],
  connections: [{ type: 'env', name: 'OPENCODE_API_KEY' }],
}
const DEEPSEEK = {
  id: 'deepseek',
  name: 'DeepSeek',
  methods: [KEY, ENV('DEEPSEEK_API_KEY')],
  connections: [{ type: 'env', name: 'DEEPSEEK_API_KEY' }],
}
const OPENROUTER = {
  id: 'openrouter',
  name: 'OpenRouter',
  methods: [KEY],
  connections: [{ type: 'credential', id: 'cred_or', label: 'Work', method: 'key' }],
}

const cli = { program: 'opencode', env: {}, platform: 'win32', now: () => 100 } as const

function privateServer() {
  const request = vi.fn()
  const stop = vi.fn()
  const startServer = vi.fn(async () => ({
    api: { request, events: vi.fn() },
    version: '2.6.7',
    exited: new Promise<void>(() => {}),
    stop,
  }))
  return { startServer, request, stop }
}

describe('OpenCodeClient.providers', () => {
  it('reads providers, limits and credentials on the running server without starting a CLI', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ data: [OPENCODE] })
      .mockRejectedValueOnce(new ServerError(404, null, 'missing'))
      .mockResolvedValueOnce({ data: [] })
    const runProgram = vi.fn()
    const startServer = vi.fn()
    const providers = await new OpenCodeClient({
      ...cli,
      api: { request },
      runProgram,
      startServer,
    }).providers()
    expect(startServer).not.toHaveBeenCalled()
    expect(providers).toMatchObject([
      {
        id: 'opencode',
        accounts: [{ id: 'cred_oc', label: 'Personal', method: 'oauth', needsAuth: false }],
        usage: { state: 'unsupported', observedAt: 100 },
      },
    ])
    expect(request.mock.calls).toEqual([
      ['GET', '/api/integration', undefined, expect.any(AbortSignal)],
      ['GET', '/api/experimental/usage/limits', undefined, expect.any(AbortSignal)],
      ['GET', '/api/credential', undefined, expect.any(AbortSignal)],
    ])
    expect(runProgram).not.toHaveBeenCalled()
  })

  it('uses native limits from the private server without reading credentials', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ data: [OPENCODE] })
      .mockResolvedValueOnce({
        data: {
          workspace: { id: 'ws_1' },
          go: { rolling: { percent: 15, resetsAt: '2026-11-03T12:00:00Z' } },
        },
      })
    const runProgram = vi.fn()
    const providers = await new OpenCodeClient({ ...cli, api: { request }, runProgram }).providers()
    expect(providers[0]?.usage).toMatchObject({
      state: 'ready',
      limits: [{ window: 'rolling', usedPercent: 15 }],
      observedAt: 100,
    })
    expect(request).toHaveBeenCalledTimes(2)
    expect(runProgram).not.toHaveBeenCalled()
  })

  it.each([new ServerError(500, null, 'failed'), new TypeError('offline')])(
    'reports failed usage without reading credentials or retrying a live server on %s',
    async (error) => {
      const request = vi
        .fn()
        .mockResolvedValueOnce({ data: [OPENCODE] })
        .mockRejectedValueOnce(error)
      const runProgram = vi.fn()
      const providers = await new OpenCodeClient({
        ...cli,
        api: { request },
        runProgram,
      }).providers()
      expect(providers[0]?.usage).toMatchObject({ state: 'error', observedAt: 100 })
      expect(request).toHaveBeenCalledTimes(2)
      expect(runProgram).not.toHaveBeenCalled()
    },
  )

  it.each([false, true])('retries a read after exit (delayed: %s)', async (delayed) => {
    const routes = runner({ integrations: [{ id: 'anthropic', connections: [] }] })
    const request = vi.fn()
    const options: OpenCodeClientOptions = { ...cli, api: { request }, runProgram: routes.run }
    const client = new OpenCodeClient(options)
    request.mockImplementationOnce(async () => {
      const exit = () => {
        options.api = undefined
      }
      if (delayed) setImmediate(exit)
      else exit()
      throw new TypeError('closed')
    })
    await expect(client.providers()).resolves.toMatchObject([{ id: 'anthropic', accounts: [] }])
    expect(routes.calls.map((call) => call.args)).toEqual([
      ['api', 'get', '/api/integration', '--standalone'],
    ])
  })

  it('returns null when a read is cancelled while waiting for the server to exit', async () => {
    const cancel = new AbortController()
    const request = vi.fn().mockRejectedValue(new TypeError('socket closed'))
    const runProgram = vi.fn()
    const options: OpenCodeClientOptions = {
      ...cli,
      api: { request },
      signal: cancel.signal,
      runProgram,
    }
    const read = new OpenCodeClient(options).session('ses_test')
    await Promise.resolve()
    options.api = undefined
    cancel.abort()
    await expect(read).resolves.toBeNull()
    expect(request).toHaveBeenCalledOnce()
    expect(runProgram).not.toHaveBeenCalled()
  })

  it('cancels an account request on quit without starting a fallback CLI', async () => {
    const { startServer, request, stop } = privateServer()
    const quit = new AbortController()
    const runProgram = vi.fn()
    request.mockImplementation(async (_method, _path, _body, signal: AbortSignal) => {
      quit.abort()
      signal.throwIfAborted()
      return { data: [{ id: 'anthropic' }] }
    })
    const client = new OpenCodeClient({ ...cli, startServer, runProgram, signal: quit.signal })
    await expect(client.providers()).rejects.toThrow()
    expect(stop).toHaveBeenCalledOnce()
    expect(runProgram).not.toHaveBeenCalled()
  })

  it('stops a server that finishes starting during quit without using it', async () => {
    const { startServer, request, stop } = privateServer()
    const quit = new AbortController()
    const runProgram = vi.fn()
    const client = new OpenCodeClient({ ...cli, startServer, runProgram, signal: quit.signal })
    const pending = client.providers()
    quit.abort(new Error('quitting'))
    await expect(pending).rejects.toThrow('quitting')
    expect(request).not.toHaveBeenCalled()
    expect(runProgram).not.toHaveBeenCalled()
    expect(stop).toHaveBeenCalledOnce()
  })

  it('releases the temporary server before external usage requests and cancels them at quit', async () => {
    const { startServer, request, stop } = privateServer()
    request
      .mockResolvedValueOnce({ data: [DEEPSEEK, { ...OPENCODE_GO, id: 'opencode' }] })
      .mockResolvedValueOnce({ data: null })
    const quit = new AbortController()
    const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      if (fetch.mock.calls.length === 2) quit.abort()
      init?.signal?.throwIfAborted()
      return json({})
    })
    const client = new OpenCodeClient({
      ...cli,
      env: { DEEPSEEK_API_KEY: 'test', OPENCODE_API_KEY: 'test' },
      fetch,
      startServer,
      signal: quit.signal,
    })
    await client.providers()
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch.mock.calls.every(([, init]) => init?.signal?.aborted)).toBe(true)
    expect(stop).toHaveBeenCalledBefore(fetch)
    expect(stop).toHaveBeenCalledOnce()
  })

  it('waits for cold integrations and batches a refresh on one short-lived server', async () => {
    const { startServer, request, stop } = privateServer()
    request
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({ data: [OPENCODE] })
      .mockRejectedValueOnce(new ServerError(404, null, 'missing'))
      .mockResolvedValueOnce({ data: [] })
    const runProgram = vi.fn()
    const providers = await new OpenCodeClient({ ...cli, startServer, runProgram }).providers()
    expect(providers).toMatchObject([{ id: 'opencode', accounts: [{ id: 'cred_oc' }] }])
    expect(request.mock.calls.map(([, path]) => path)).toEqual([
      '/api/integration',
      '/api/integration',
      '/api/experimental/usage/limits',
      '/api/credential',
    ])
    expect(startServer).toHaveBeenCalledOnce()
    expect(stop).toHaveBeenCalledOnce()
    expect(runProgram).not.toHaveBeenCalled()
  })

  it('keeps CLI requests standalone when a private server cannot start', async () => {
    const routes = runner({ integrations: [OPENROUTER] })
    const startServer = vi.fn().mockRejectedValue(new Error('unsupported'))
    const onStartError = vi.fn()
    const client = new OpenCodeClient({ ...cli, startServer, runProgram: routes.run, onStartError })
    await expect(client.providers()).resolves.toMatchObject([{ id: 'openrouter' }])
    expect(startServer).toHaveBeenCalledOnce()
    expect(onStartError.mock.calls).toEqual([[]])
    expect(routes.calls.every((call) => call.args.at(-1) === '--standalone')).toBe(true)
  })

  it('skips startup diagnostics and fallback when the account request was cancelled', async () => {
    const quit = new AbortController()
    const onStartError = vi.fn()
    const runProgram = vi.fn()
    const startServer = async () => {
      quit.abort()
      throw new Error('cancelled')
    }
    const client = new OpenCodeClient({
      ...cli,
      startServer,
      runProgram,
      onStartError,
      signal: quit.signal,
    })
    await expect(client.providers()).rejects.toThrow()
    expect(onStartError).not.toHaveBeenCalled()
    expect(runProgram).not.toHaveBeenCalled()
  })

  it('does not treat a cold standalone fallback as a signed-out account', async () => {
    const routes = runner({ integrations: [] })
    const startServer = vi.fn().mockRejectedValue(new Error('unavailable'))
    const client = new OpenCodeClient({ ...cli, startServer, runProgram: routes.run })
    await expect(client.providers()).rejects.toThrow('OpenCode could not list its providers.')
    expect(routes.calls).toHaveLength(1)
  })

  it('lists integrations with their methods and safe connections', async () => {
    const routes = runner({
      integrations: [
        OPENCODE,
        OPENCODE_GO,
        DEEPSEEK,
        {
          id: 'unknown',
          name: 'Unknown',
          methods: [ENV('UNKNOWN_KEY')],
          connections: [
            {
              type: 'env',
              name: 'UNKNOWN_KEY',
              status: { status: 'needs_auth', message: 'Sign in again' },
            },
          ],
        },
        { id: 'moonshotai', name: 'Moonshot AI', methods: [KEY], connections: [] },
      ],
      native: run(
        JSON.stringify({
          location: { directory: '/tmp' },
          data: {
            workspace: { id: 'ws_1' },
            go: {
              rolling: { percent: 15, resetsAt: '2026-11-03T12:00:00Z' },
            },
          },
        }),
      ),
    })
    const { fetch } = fetcher({
      'https://opencode.ai/zen/go/v1/usage': () =>
        json({
          usage: {
            rolling: { status: 'ok', percent: 10, resetsAt: '2026-11-03T12:00:00Z' },
            weekly: { status: 'ok', percent: 20, resetsAt: '2026-11-10T00:00:00Z' },
            monthly: { status: 'ok', percent: 30, resetsAt: '2026-12-01T00:00:00Z' },
          },
        }),
      'https://api.deepseek.com/user/balance': () =>
        json({ balance_infos: [{ currency: 'CNY', total_balance: 9.5 }] }),
    })
    const client = new OpenCodeClient({
      program: '/bin/opencode',
      env: { OPENCODE_API_KEY: 'go-secret', DEEPSEEK_API_KEY: 'deep-secret' },
      platform: 'darwin',
      runProgram: routes.run,
      fetch,
      now: () => 100,
    })
    const providers = await client.providers()
    expect(providers.map((provider) => provider.id)).toEqual([
      'opencode',
      'opencode-go',
      'deepseek',
      'unknown',
      'moonshotai',
    ])
    for (const provider of providers) expect(provider.loginCommand).toBe('')
    expect(providers[0]).toMatchObject({
      name: 'OpenCode Console',
      methods: [{ type: 'oauth', label: 'OpenCode Console account' }],
      accounts: [{ id: 'cred_oc', label: 'Personal', method: 'oauth', needsAuth: false }],
      usage: {
        state: 'ready',
        limits: [expect.objectContaining({ window: 'rolling', usedPercent: 15 })],
        observedAt: 100,
        error: null,
      },
    })
    // The workspace only as a hash, the same wherever its usage is read, and only when it is named.
    expect(providers[0]?.usage?.workspace).toBe(
      createHash('sha256').update('opencode\0ws_1').digest('hex'),
    )
    expect(JSON.stringify(providers)).not.toContain('ws_1')
    expect(providers[1]?.usage).not.toHaveProperty('workspace')
    expect(providers[1]?.methods).toEqual([
      { type: 'key', label: 'API key' },
      { type: 'env', label: 'OPENCODE_API_KEY' },
    ])
    expect(providers[1]?.accounts).toEqual([
      { id: null, label: 'OPENCODE_API_KEY', method: 'env', needsAuth: false },
    ])
    expect(providers[1]?.usage).toMatchObject({ state: 'ready', observedAt: 100 })
    expect(providers[2]?.usage).toEqual({
      state: 'ready',
      limits: [],
      balances: [{ label: 'Balance', amount: 9.5, currency: 'CNY' }],
      observedAt: 100,
      error: null,
    })
    expect(providers[3]?.accounts[0]?.needsAuth).toBe(true)
    expect(providers[3]?.usage).toEqual({
      state: 'unsupported',
      limits: [],
      balances: [],
      observedAt: 100,
      error: null,
    })
    expect(providers[4]?.usage).toBeNull()
    expect(JSON.stringify(providers)).not.toContain('go-secret')
    expect(JSON.stringify(providers)).not.toContain('deep-secret')
    expect(routes.calls.map((call) => call.args)).toContainEqual([
      'api',
      'get',
      '/api/integration',
      '--standalone',
    ])
    expect(routes.calls.map((call) => call.args)).toContainEqual([
      'api',
      'get',
      '/api/experimental/usage/limits',
      '--standalone',
    ])
    expect(routes.calls.map((call) => call.args)).not.toContainEqual([
      'api',
      'get',
      '/api/credential',
      '--standalone',
    ])
  })

  it('reads the active credential only when a provider endpoint needs it', async () => {
    const routes = runner({
      integrations: [OPENROUTER],
      credentials: [
        {
          id: 'cred_old',
          integrationID: 'openrouter',
          label: 'Old',
          active: false,
          value: { type: 'key', key: 'sk-old-secret' },
        },
        {
          id: 'cred_or',
          integrationID: 'openrouter',
          label: 'Work',
          active: true,
          value: { type: 'key', key: 'sk-active-secret' },
        },
      ],
    })
    const { fetch, calls } = fetcher({
      'https://openrouter.ai/api/v1/credits': () =>
        json({ data: { total_credits: 5, total_usage: 1 } }),
    })
    const client = new OpenCodeClient({
      program: '/bin/opencode',
      env: {},
      platform: 'darwin',
      runProgram: routes.run,
      fetch,
      now: () => 1,
    })
    const providers = await client.providers()
    expect(providers[0]?.usage).toMatchObject({
      state: 'ready',
      balances: [{ label: 'Balance', amount: 4, currency: 'USD' }],
    })
    expect(providers[0]?.accounts[0]).toEqual({
      id: 'cred_or',
      label: 'Work',
      method: 'key',
      needsAuth: false,
      active: true,
    })
    expect(calls[0]?.init.headers).toMatchObject({ authorization: 'Bearer sk-active-secret' })
    expect(routes.calls.map((call) => call.args)).toContainEqual([
      'api',
      'get',
      '/api/credential',
      '--standalone',
    ])
    expect(JSON.stringify(providers)).not.toContain('sk-active-secret')
    expect(JSON.stringify(providers)).not.toContain('sk-old-secret')
  })

  it('reads no credential list when every connection is an environment variable', async () => {
    const routes = runner({ integrations: [DEEPSEEK] })
    const { fetch } = fetcher({
      'https://api.deepseek.com/user/balance': () =>
        json({ balance_infos: [{ currency: 'USD', total_balance: 1 }] }),
    })
    await new OpenCodeClient({
      program: '/bin/opencode',
      env: { DEEPSEEK_API_KEY: 'secret' },
      platform: 'darwin',
      runProgram: routes.run,
      fetch,
    }).providers()
    expect(routes.calls.map((call) => call.args)).not.toContainEqual([
      'api',
      'get',
      '/api/credential',
      '--standalone',
    ])
  })

  it('never sends a custom Console credential to the official Go endpoint', async () => {
    const routes = runner({
      integrations: [OPENCODE],
      credentials: [
        {
          id: 'cred_oc',
          integrationID: 'opencode',
          label: 'Custom',
          active: true,
          value: {
            type: 'key',
            key: 'sk-custom',
            metadata: { server: 'https://custom.example/console', orgID: 'org_1' },
          },
        },
      ],
    })
    const { fetch, calls } = fetcher({})
    const providers = await new OpenCodeClient({
      program: '/bin/opencode',
      env: {},
      platform: 'darwin',
      runProgram: routes.run,
      fetch,
      now: () => 82,
    }).providers()
    expect(providers[0]?.usage).toMatchObject({ state: 'unsupported' })
    expect(calls).toHaveLength(0)
  })

  it('falls back to the Go usage endpoint with an API key alone when native usage returns null', async () => {
    const routes = runner({
      integrations: [
        {
          id: 'opencode',
          name: 'OpenCode',
          methods: [OAUTH, KEY],
          connections: [{ type: 'credential', id: 'cred_key', label: 'API key', method: 'key' }],
        },
      ],
      native: run(JSON.stringify({ location: { directory: '/tmp' }, data: null })),
      credentials: [
        {
          id: 'cred_key',
          integrationID: 'opencode',
          label: 'API key',
          active: true,
          value: { type: 'key', key: 'sk-go-only' },
        },
      ],
    })
    const { fetch, calls } = fetcher({
      'https://opencode.ai/zen/go/v1/usage': () =>
        json({
          usage: {
            rolling: { status: 'ok', percent: 25, resetsAt: '2026-11-03T12:00:00Z' },
            weekly: { status: 'ok', percent: 40, resetsAt: '2026-11-10T00:00:00Z' },
          },
        }),
    })
    const providers = await new OpenCodeClient({
      program: '/bin/opencode',
      env: {},
      platform: 'darwin',
      runProgram: routes.run,
      fetch,
      now: () => 200,
    }).providers()
    expect(providers[0]?.usage).toMatchObject({
      state: 'ready',
      observedAt: 200,
      limits: [
        expect.objectContaining({ window: 'rolling', usedPercent: 25 }),
        expect.objectContaining({ window: 'weekly', usedPercent: 40 }),
      ],
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('https://opencode.ai/zen/go/v1/usage')
    const headers = calls[0]?.init.headers as Record<string, string>
    expect(headers).toMatchObject({
      authorization: 'Bearer sk-go-only',
      'user-agent': expect.stringMatching(/^opencode\//),
    })
    expect(headers['x-opencode-org-id']).toBeUndefined()
    expect(JSON.stringify(providers)).not.toContain('sk-go-only')
  })

  it('falls back to the Go usage endpoint with an env API key when native usage returns null', async () => {
    const routes = runner({
      integrations: [
        {
          id: 'opencode',
          name: 'OpenCode',
          methods: [ENV('OPENCODE_API_KEY')],
          connections: [{ type: 'env', name: 'OPENCODE_API_KEY' }],
        },
      ],
      native: run(JSON.stringify({ location: { directory: '/tmp' }, data: null })),
    })
    const { fetch, calls } = fetcher({
      'https://opencode.ai/zen/go/v1/usage': () =>
        json({
          usage: {
            rolling: { status: 'ok', percent: 12, resetsAt: '2026-11-03T12:00:00Z' },
          },
        }),
    })
    const providers = await new OpenCodeClient({
      program: '/bin/opencode',
      env: { OPENCODE_API_KEY: 'sk-env-go' },
      platform: 'darwin',
      runProgram: routes.run,
      fetch,
      now: () => 205,
    }).providers()
    expect(providers[0]?.usage).toMatchObject({
      state: 'ready',
      observedAt: 205,
      limits: [expect.objectContaining({ window: 'rolling', usedPercent: 12 })],
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.init.headers).toMatchObject({
      authorization: 'Bearer sk-env-go',
      'user-agent': expect.stringMatching(/^opencode\//),
    })
    expect(routes.calls.map((call) => call.args)).not.toContainEqual([
      'api',
      'get',
      '/api/credential',
      '--standalone',
    ])
  })

  it('treats a 403 from the Go fallback endpoint as unsupported rather than an error', async () => {
    const routes = runner({
      integrations: [
        {
          id: 'opencode',
          name: 'OpenCode',
          methods: [KEY],
          connections: [{ type: 'credential', id: 'cred_key', label: 'API key', method: 'key' }],
        },
      ],
      native: run(JSON.stringify({ location: { directory: '/tmp' }, data: null })),
      credentials: [
        {
          id: 'cred_key',
          integrationID: 'opencode',
          label: 'API key',
          active: true,
          value: { type: 'key', key: 'sk-non-go' },
        },
      ],
    })
    const { fetch } = fetcher({
      'https://opencode.ai/zen/go/v1/usage': () => new Response('Forbidden', { status: 403 }),
    })
    const providers = await new OpenCodeClient({
      program: '/bin/opencode',
      env: {},
      platform: 'darwin',
      runProgram: routes.run,
      fetch,
      now: () => 210,
    }).providers()
    expect(providers[0]?.usage).toEqual({
      state: 'unsupported',
      limits: [],
      balances: [],
      observedAt: 210,
      error: null,
    })
  })

  it('sends x-opencode-org-id when falling back with official Console OAuth credentials', async () => {
    const routes = runner({
      integrations: [OPENCODE],
      native: run(JSON.stringify({ location: { directory: '/tmp' }, data: null })),
      credentials: [
        {
          id: 'cred_oc',
          integrationID: 'opencode',
          label: 'Personal',
          active: true,
          value: {
            type: 'oauth',
            access: 'oauth-token',
            metadata: { server: 'https://opencode.ai', orgID: 'org_42' },
          },
        },
      ],
    })
    const { fetch, calls } = fetcher({
      'https://opencode.ai/zen/go/v1/usage': () =>
        json({
          usage: {
            rolling: { status: 'ok', percent: 55, resetsAt: '2026-11-03T12:00:00Z' },
          },
        }),
    })
    const providers = await new OpenCodeClient({
      program: '/bin/opencode',
      env: {},
      platform: 'darwin',
      runProgram: routes.run,
      fetch,
      now: () => 220,
    }).providers()
    expect(providers[0]?.usage).toMatchObject({
      state: 'ready',
      limits: [expect.objectContaining({ window: 'rolling', usedPercent: 55 })],
    })
    expect(calls[0]?.init.headers).toMatchObject({
      authorization: 'Bearer oauth-token',
      'x-opencode-org-id': 'org_42',
    })
  })

  it('reports the provider list failing, with nothing from the tool in the message', async () => {
    const runProgram = async (): Promise<ProgramRun> =>
      run('', 1, 'boom at /Users/someone/.config/opencode\n')
    const client = new OpenCodeClient({
      program: '/bin/opencode',
      env: {},
      platform: 'darwin',
      runProgram,
    })
    await expect(client.providers()).rejects.toThrow('OpenCode could not list its providers.')
  })

  it('keeps custom providers without a display name and parses BOM/CRLF stdout on Windows', async () => {
    const payload =
      '\uFEFF' +
      JSON.stringify({
        location: { directory: 'C:\\work' },
        data: [
          {
            id: 'custom-provider',
            methods: [KEY],
            connections: [{ type: 'credential', id: 'cred_custom', label: 'API', method: 'key' }],
          },
        ],
      }) +
      '\r\n'
    const runProgram = async (options: ProgramOptions): Promise<ProgramRun> => {
      const [, , route] = options.args
      if (route === '/api/integration') return run(payload)
      if (route === '/api/experimental/usage/limits') return run('', 1, 'HTTP 404 Not Found\r\n')
      throw new Error(`unexpected ${options.args.join(' ')}`)
    }
    const client = new OpenCodeClient({
      program: 'C:\\Users\\developer\\AppData\\Roaming\\npm\\opencode.cmd',
      env: {},
      platform: 'win32',
      runProgram,
    })
    const providers = await client.providers()
    expect(providers).toEqual([
      expect.objectContaining({
        id: 'custom-provider',
        name: 'custom-provider',
        accounts: [{ id: 'cred_custom', label: 'API', method: 'key', needsAuth: false }],
      }),
    ])
  })

  it('hides Kettu-managed kettu_* integrations injected via OPENCODE_CONFIG_CONTENT', async () => {
    const payload = JSON.stringify({
      location: { directory: '/work' },
      data: [
        {
          id: 'anthropic',
          name: 'Anthropic',
          methods: [KEY],
          connections: [{ type: 'credential', id: 'cred_ant', label: 'API', method: 'key' }],
        },
        {
          id: 'kettu_deepseek',
          name: 'DeepSeek',
          methods: [KEY],
          connections: [],
        },
      ],
    })
    const client = new OpenCodeClient({
      program: '/usr/local/bin/opencode',
      env: {},
      platform: 'darwin',
      runProgram: async (options) => {
        const [, , route] = options.args
        if (route === '/api/integration') return run(payload)
        if (route === '/api/experimental/usage/limits') return run('', 1, 'HTTP 404 Not Found')
        throw new Error(`unexpected ${options.args.join(' ')}`)
      },
    })
    const providers = await client.providers()
    expect(providers.map((p) => p.id)).toEqual(['anthropic'])
  })
})

describe('OpenCodeClient.action', () => {
  const ANTHROPIC = {
    id: 'anthropic',
    name: 'Anthropic',
    methods: [KEY, ENV('ANTHROPIC_API_KEY')],
    connections: [
      { type: 'credential', id: 'cred_a', label: 'Personal', method: 'key' },
      { type: 'credential', id: 'cred_b', label: 'Work', method: 'key' },
    ],
  }

  it('refuses a credential from another provider before acting', async () => {
    const routes = runner({ integrations: [ANTHROPIC] })
    const client = new OpenCodeClient({
      program: '/bin/opencode',
      env: {},
      platform: 'darwin',
      runProgram: routes.run,
    })
    await expect(
      client.action({ providerId: 'anthropic', action: 'logout', credentialId: 'cred_other' }),
    ).rejects.toThrow('The credential does not belong to this provider.')
    expect(routes.calls.map((call) => call.args)).toEqual([
      ['api', 'get', '/api/integration', '--standalone'],
    ])
  })

  it.each([
    ['logout', 'DELETE', '/api/credential/cred_a'],
    ['activate', 'POST', '/api/credential/cred_a/activate'],
  ] as const)(
    'uses the same isolated route for validation and %s',
    async (action, method, path) => {
      const input = { providerId: 'anthropic', action, credentialId: 'cred_a' }
      const routes = runner({ integrations: [ANTHROPIC] })
      const request = vi.fn().mockResolvedValueOnce({ data: [ANTHROPIC] })
      await new OpenCodeClient({ ...cli, api: { request }, runProgram: routes.run }).action(input)
      expect(request.mock.calls).toEqual([
        ['GET', '/api/integration', undefined, expect.any(AbortSignal)],
        [method, path, undefined, expect.any(AbortSignal)],
      ])
      expect(routes.calls).toEqual([])
      await new OpenCodeClient({ ...cli, runProgram: routes.run }).action(input)
      expect(routes.calls.map((call) => call.args)).toEqual([
        ['api', 'get', '/api/integration', '--standalone'],
        ['api', method.toLowerCase(), path, '--standalone'],
      ])
    },
  )

  it('never repeats a write after losing the response from the private server', async () => {
    const runProgram = vi.fn()
    const request = vi.fn().mockResolvedValueOnce({ data: [ANTHROPIC] })
    const options: OpenCodeClientOptions = { ...cli, api: { request }, runProgram }
    request.mockImplementationOnce(async () => {
      options.api = undefined
      throw new TypeError('closed')
    })
    await expect(
      new OpenCodeClient(options).action({
        providerId: 'anthropic',
        action: 'logout',
        credentialId: 'cred_a',
      }),
    ).rejects.toThrow()
    expect(request).toHaveBeenCalledTimes(2)
    expect(runProgram).not.toHaveBeenCalled()
  })

  it('releases its temporary server even when activation fails', async () => {
    const { startServer, request, stop } = privateServer()
    request
      .mockResolvedValueOnce({ data: [ANTHROPIC] })
      .mockRejectedValueOnce(new ServerError(500, null, 'failed'))
    const runProgram = vi.fn()
    const client = new OpenCodeClient({ ...cli, startServer, runProgram })
    await expect(
      client.action({
        providerId: 'anthropic',
        action: 'activate',
        credentialId: 'cred_a',
      }),
    ).rejects.toThrow()
    expect(request.mock.calls[1]?.slice(0, 2)).toEqual(['POST', '/api/credential/cred_a/activate'])
    expect(stop).toHaveBeenCalledOnce()
    expect(runProgram).not.toHaveBeenCalled()
  })

  it('never repeats a key import or activation after losing the activation response', async () => {
    const routes = runner({ integrations: [ANTHROPIC] })
    const request = vi.fn().mockResolvedValueOnce({ data: [ANTHROPIC] })
    const options: OpenCodeClientOptions = { ...cli, api: { request }, runProgram: routes.run }
    request.mockImplementationOnce(async () => {
      options.api = undefined
      throw new TypeError('closed')
    })
    await expect(
      new OpenCodeClient(options).action({
        providerId: 'anthropic',
        action: 'set-key',
        key: 'test-key',
      }),
    ).rejects.toThrow()
    expect(request).toHaveBeenCalledTimes(2)
    expect(request.mock.calls[1]?.[0]).toBe('POST')
    expect(routes.calls.map((call) => call.args)).toEqual([['auth', 'import', '--standalone']])
  })

  it('imports a key on stdin and activates it through the running server', async () => {
    const routes = runner({ integrations: [ANTHROPIC] })
    const request = vi.fn().mockResolvedValueOnce({ data: [ANTHROPIC] })
    await new OpenCodeClient({ ...cli, api: { request }, runProgram: routes.run }).action({
      providerId: 'anthropic',
      action: 'set-key',
      key: 'test-key',
    })
    expect(routes.calls.map((call) => call.args)).toEqual([['auth', 'import', '--standalone']])
    const [entry] = JSON.parse(routes.calls[0]!.input!) as { id: string; value: { key: string } }[]
    expect(entry!.value.key).toBe('test-key')
    expect(request.mock.calls[1]).toEqual([
      'POST',
      `/api/credential/${entry!.id}/activate`,
      undefined,
      expect.any(AbortSignal),
    ])
  })

  it('saves a key through stdin and never in the arguments', async () => {
    const routes = runner({ integrations: [ANTHROPIC] })
    await new OpenCodeClient({
      program: '/bin/opencode',
      env: {},
      platform: 'darwin',
      runProgram: routes.run,
    }).action({ providerId: 'anthropic', action: 'set-key', key: 'sk-new-secret' })
    const imported = routes.calls.find((call) => call.args[0] === 'auth')
    expect(imported).toBeDefined()
    expect(imported?.args).toEqual(['auth', 'import', '--standalone'])
    expect(imported?.input).toEqual(expect.any(String))
    expect(imported?.args.join(' ')).not.toContain('sk-new-secret')
    for (const call of routes.calls) {
      expect(call.args.join(' ')).not.toContain('sk-new-secret')
    }
    const entries = JSON.parse(imported!.input!) as unknown[]
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      integrationID: 'anthropic',
      label: 'Anthropic',
      active: true,
      value: { type: 'key', key: 'sk-new-secret' },
    })
    const id = (entries[0] as { id: string }).id
    expect(id).toMatch(/^cred_[0-9a-f]+$/)
    expect(routes.calls.map((call) => call.args)).toContainEqual([
      'api',
      'post',
      `/api/credential/${id}/activate`,
      '--standalone',
    ])
  })

  it('does not put the key in an error when the tool refuses it', async () => {
    const routes = runner({
      integrations: [ANTHROPIC],
      import: run('', 1, 'invalid key sk-new-secret\n'),
    })
    const client = new OpenCodeClient({
      program: '/bin/opencode',
      env: {},
      platform: 'darwin',
      runProgram: routes.run,
    })
    const failure = await client
      .action({ providerId: 'anthropic', action: 'set-key', key: 'sk-new-secret' })
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toBe('OpenCode could not save the key.')
    expect((failure as Error).message).not.toContain('sk-new-secret')
  })
})

describe('OpenCodeClient.message', () => {
  it('reads a message of a forked session, whose id ends in a copy number, and no path', async () => {
    const paths: string[] = []
    const client = new OpenCodeClient({
      program: '/bin/opencode',
      env: {},
      platform: 'darwin',
      runProgram: async (options) => {
        paths.push(options.args[2] ?? '')
        return run(JSON.stringify({ data: { id: 'msg_1f4cca296002HjLI6zKqIJOfL8_4' } }))
      },
    })
    expect(await client.message('ses_a', 'msg_1f4cca296002HjLI6zKqIJOfL8_4')).toEqual({
      id: 'msg_1f4cca296002HjLI6zKqIJOfL8_4',
    })
    expect(await client.message('ses_a', 'msg_a_4/../x')).toBeNull()
    expect(paths).toEqual(['/api/session/ses_a/message/msg_1f4cca296002HjLI6zKqIJOfL8_4'])
  })
})
