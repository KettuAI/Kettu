import { afterEach, describe, expect, it, vi } from 'vitest'
import { encodeRelayBytes } from './remote/relay'
import {
  AccountApi,
  AccountNetworkError,
  AccountServiceError,
  DESKTOP_CLIENT,
  REFRESH_RETRY_DELAYS_MS,
  REFRESH_RETRY_WINDOW_MS,
  REFRESH_TIMEOUT_MS,
  clientInfo,
  isRevokedRefreshError,
  isTransientRefreshError,
  normalizeDeviceId,
  retryRefresh,
  type AccountFetch,
} from './account-api'

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

describe('AccountApi refresh timeout and error classification', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('uses a generous refresh timeout (>= 30s) for refresh_token grants and default timeout for other calls', async () => {
    const timeouts: number[] = []
    const origTimeout = AbortSignal.timeout.bind(AbortSignal)
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      timeouts.push(ms)
      return origTimeout(ms)
    })

    const fetchMock = vi.fn<AccountFetch>(async (url) => {
      const path = new URL(url).pathname
      if (path === '/api/oauth/token') {
        return json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 })
      }
      return json({
        account: { id: 'acct-1', email: 'me@example.com', name: null, avatarUrl: null },
        subscription: { status: 'active' },
      })
    })

    const api = new AccountApi('https://www.kettu.sh', fetchMock)
    expect(REFRESH_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000)

    await api.refresh(DESKTOP_CLIENT, 'refresh-1')
    await api.me('access-2')

    expect(timeouts).toEqual([REFRESH_TIMEOUT_MS, 15_000])
  })

  it('throws AccountNetworkError when the response body times out or drops mid-stream', async () => {
    const fetchMock = vi.fn<AccountFetch>(async () => {
      const response = new Response('', { status: 200 })
      vi.spyOn(response, 'text').mockRejectedValue(
        Object.assign(new Error('The operation was aborted due to timeout'), {
          name: 'TimeoutError',
        }),
      )
      return response
    })

    const api = new AccountApi('https://www.kettu.sh', fetchMock)
    await expect(api.refresh(DESKTOP_CLIENT, 'refresh-1')).rejects.toBeInstanceOf(
      AccountNetworkError,
    )
  })

  it('classifies network, timeout, 408, and 5xx errors as transient and never as revocation', () => {
    const network = new AccountNetworkError('Could not reach https://www.kettu.sh: timeout')
    const badGateway = new AccountServiceError('server_error', '/api/oauth/token answered 502', 502)
    const unavailable = new AccountServiceError('temporarily_unavailable', 'overloaded', 503)
    const gatewayTimeout = new AccountServiceError('server_error', 'timeout', 504)
    const requestTimeout = new AccountServiceError('server_error', 'timeout', 408)
    const fiveHundredWithOddCode = new AccountServiceError('invalid_grant', 'proxy bug', 500)
    const rateLimited = new AccountServiceError('rate_limited', 'slow down', 429)
    const invalidGrant = new AccountServiceError(
      'invalid_grant',
      'revoked',
      400,
      'signed_out_from_account_page',
    )
    const disabled = new AccountServiceError('account_disabled', 'disabled', 403)

    for (const transient of [
      network,
      badGateway,
      unavailable,
      gatewayTimeout,
      requestTimeout,
      fiveHundredWithOddCode,
    ]) {
      expect(isTransientRefreshError(transient)).toBe(true)
      expect(isRevokedRefreshError(transient)).toBe(false)
    }

    expect(isTransientRefreshError(rateLimited)).toBe(false)
    expect(isRevokedRefreshError(rateLimited)).toBe(false)

    expect(isTransientRefreshError(invalidGrant)).toBe(false)
    expect(isRevokedRefreshError(invalidGrant)).toBe(true)

    expect(isTransientRefreshError(disabled)).toBe(false)
    expect(isRevokedRefreshError(disabled)).toBe(true)
  })

  it('retries transient refresh errors with short in-window backoff until success', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)

    const attempts: number[] = []
    const attempt = vi.fn(async () => {
      attempts.push(Date.now())
      if (attempts.length <= 2) {
        throw new AccountNetworkError('timeout')
      }
      return 'rotated-access'
    })

    const promise = retryRefresh(attempt)
    await vi.advanceTimersByTimeAsync(2_000)
    await vi.advanceTimersByTimeAsync(5_000)

    await expect(promise).resolves.toBe('rotated-access')
    expect(attempts).toEqual([0, 2_000, 7_000])
    expect(REFRESH_RETRY_DELAYS_MS).toEqual([2_000, 5_000, 10_000])
  })

  it('stops retrying when the next retry would exceed the server grace window budget', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)

    const attempts: number[] = []
    const attempt = vi.fn(async () => {
      attempts.push(Date.now())
      // Simulate each request taking a full 30s timeout before failing.
      await new Promise((resolve) => setTimeout(resolve, REFRESH_TIMEOUT_MS))
      throw new AccountNetworkError('timeout')
    })

    const promise = retryRefresh(attempt)
    const handled = expect(promise).rejects.toBeInstanceOf(AccountNetworkError)

    await vi.advanceTimersByTimeAsync(REFRESH_RETRY_WINDOW_MS + REFRESH_TIMEOUT_MS)
    await handled

    // Attempts at 0s (fails 30s), 32s (fails 62s), 67s (fails 97s).
    // Next retry at 107s would exceed the 100s budget inside the 120s grace window.
    expect(attempts).toEqual([0, 32_000, 67_000])
  })

  it('does not retry explicit invalid_grant errors', async () => {
    const attempt = vi.fn(async () => {
      throw new AccountServiceError('invalid_grant', 'revoked', 400, 'signed_out_from_account_page')
    })

    await expect(retryRefresh(attempt)).rejects.toBeInstanceOf(AccountServiceError)
    expect(attempt).toHaveBeenCalledTimes(1)
  })

  it('cancels retry backoff immediately when the abort signal fires', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)

    const abort = new AbortController()
    const attempt = vi.fn(async () => {
      throw new AccountNetworkError('offline')
    })

    const promise = retryRefresh(attempt, { signal: abort.signal })
    const handled = expect(promise).rejects.toBeInstanceOf(AccountNetworkError)

    await Promise.resolve()
    abort.abort()
    await handled

    expect(attempt).toHaveBeenCalledTimes(1)
  })

  it('aborts retry after sleep when a wall-clock jump pushes elapsed time past the server grace window', async () => {
    let wallNow = 1_700_000_000_000
    let attempts = 0
    const attempt = vi.fn(async () => {
      attempts++
      throw new AccountNetworkError('The operation was aborted due to timeout')
    })

    const sleep = vi.fn(async (ms: number) => {
      // Simulate the machine sleeping 257s during a 2s retry backoff before waking up.
      wallNow += ms + 257_000
    })

    await expect(
      retryRefresh(attempt, {
        now: () => wallNow,
        sleep,
      }),
    ).rejects.toBeInstanceOf(AccountNetworkError)

    expect(attempts).toBe(1)
    expect(sleep).toHaveBeenCalledTimes(1)
  })
})

describe('AccountApi client metadata and installation deviceId', () => {
  it('preserves valid device_id in clientInfo and drops malformed values', () => {
    const valid = 'install-uuid-0123456789abcdef'
    expect(normalizeDeviceId(valid)).toBe(valid)
    expect(normalizeDeviceId('short')).toBeNull()
    expect(normalizeDeviceId('has spaces 0123456789')).toBeNull()

    expect(
      clientInfo({
        kind: 'desktop',
        name: 'MacBook-Pro.local',
        os: 'macOS 27.0.0',
        arch: 'arm64',
        version: '0.1.39',
        device_id: valid,
      }),
    ).toMatchObject({ device_id: valid })

    expect(
      clientInfo({
        kind: 'desktop',
        name: 'MacBook-Pro.local',
        os: 'macOS 27.0.0',
        arch: 'arm64',
        version: '0.1.39',
        device_id: 'bad',
      }),
    ).not.toHaveProperty('device_id')
  })

  it('parses client version from GET /api/v1/me/clients and sends metadata fields in PATCH /api/v1/me/clients/current', async () => {
    const sent: unknown[] = []
    const fetchMock = vi.fn<AccountFetch>(async (url, init) => {
      const path = new URL(url).pathname
      if (path === '/api/v1/me/clients' && init.method === 'GET') {
        return new Response(
          JSON.stringify({
            clients: [
              {
                id: 'fam-1',
                kind: 'desktop',
                name: 'MacBook-Pro.local',
                os: 'macOS 27.0.0',
                version: '0.1.35',
                lastUsedAt: '2026-12-01T00:56:00.000Z',
                current: true,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (path === '/api/v1/me/clients/current' && init.method === 'PATCH') {
        sent.push(JSON.parse(String(init.body)))
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(null, { status: 404 })
    })

    const api = new AccountApi('https://www.kettu.sh', fetchMock)
    const listed = await api.clients('access-1')
    expect(listed).toEqual([
      {
        id: 'fam-1',
        kind: 'desktop',
        name: 'MacBook-Pro.local',
        os: 'macOS 27.0.0',
        version: '0.1.35',
        lastUsedAt: Date.parse('2026-12-01T00:56:00.000Z'),
        current: true,
      },
    ])

    await api.updateCurrentClient('access-1', {
      name: 'MacBook-Pro.local',
      version: '0.1.39',
      os: 'macOS 27.0.0',
      arch: 'arm64',
      deviceId: 'install-uuid-0123456789abcdef',
    })
    expect(sent).toEqual([
      {
        name: 'MacBook-Pro.local',
        version: '0.1.39',
        os: 'macOS 27.0.0',
        arch: 'arm64',
        deviceId: 'install-uuid-0123456789abcdef',
      },
    ])
  })

  it('parses plan.maxDevices = null as unlimited devices', async () => {
    const fetchMock = vi.fn<AccountFetch>(async () => {
      return new Response(
        JSON.stringify({
          account: { id: 'u1', email: 'ada@example.com', name: 'Ada', avatarUrl: null },
          subscription: { status: 'none' },
          plan: { id: 'free', name: 'Free', maxDevices: null, storageBytes: 1073741824 },
          usage: { devices: 7, storageBytes: 1024 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const api = new AccountApi('https://www.kettu.sh', fetchMock)
    const me = await api.me('access-1')
    expect(me.plan).toEqual({
      id: 'free',
      name: 'Free',
      maxDevices: null,
      storageBytes: 1073741824,
    })
    expect(me.usage).toEqual({ devices: 7, storageBytes: 1024 })
  })

  it('parses relayGroups from /api/v1/me and /api/v1/relay/token without turning empty arrays into known entitlements', async () => {
    const kr1ProPayload = encodeRelayBytes(
      new TextEncoder().encode(JSON.stringify({ k: 'k1', a: 'u1', g: ['official', 'community'] })),
    )
    const kr1ProToken = `kr1.${kr1ProPayload}.sig`

    let meBody: Record<string, unknown> = {
      account: { id: 'u1', email: 'pro@example.com', name: 'Pro', avatarUrl: null },
      subscription: { status: 'active' },
      relayGroups: ['official', 'community'],
    }
    let tokenBody: Record<string, unknown> = {
      token: kr1ProToken,
      expiresAt: 1_900_000_000_000,
    }
    const fetchMock = vi.fn<AccountFetch>(async (url) => {
      const path = new URL(url).pathname
      if (path === '/api/v1/me') return json(meBody)
      if (path === '/api/v1/relay/token') return json(tokenBody)
      return new Response(null, { status: 404 })
    })
    const api = new AccountApi('https://www.kettu.sh', fetchMock)

    expect((await api.me('a1')).relayGroups).toEqual(['official', 'community'])

    meBody = { ...meBody, relayGroups: undefined, relay_groups: ['community'] }
    expect((await api.me('a1')).relayGroups).toEqual(['community'])

    meBody = { ...meBody, relayGroups: [], relay_groups: undefined }
    expect((await api.me('a1')).relayGroups).toBeUndefined()

    meBody = { ...meBody, relayGroups: ['unknown_tier'] }
    expect((await api.me('a1')).relayGroups).toBeUndefined()

    meBody = {
      account: { id: 'u1', email: 'pro@example.com', name: 'Pro', avatarUrl: null },
      subscription: { status: 'active' },
    }
    expect((await api.me('a1')).relayGroups).toBeUndefined()

    // /api/v1/relay/token falls back to the kr1 `g` claim when body relayGroups is omitted or empty.
    expect((await api.relayToken('a1')).relayGroups).toEqual(['official', 'community'])

    tokenBody = { token: kr1ProToken, expiresAt: 1_900_000_000_000, relayGroups: [] }
    expect((await api.relayToken('a1')).relayGroups).toEqual(['official', 'community'])

    tokenBody = { token: kr1ProToken, expiresAt: 1_900_000_000_000, relayGroups: ['bogus'] }
    expect((await api.relayToken('a1')).relayGroups).toEqual(['official', 'community'])

    tokenBody = { token: 'opaque-token', expiresAt: 1_900_000_000_000, relayGroups: [] }
    expect((await api.relayToken('a1')).relayGroups).toBeUndefined()

    tokenBody = { token: 'opaque-token', expiresAt: 1_900_000_000_000, relay_groups: ['community'] }
    expect((await api.relayToken('a1')).relayGroups).toEqual(['community'])
  })

  it('parses /api/v1/beta/status and submits /api/v1/beta/vote payloads', async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = []
    const sampleStatus = {
      version: '0.1.78',
      isActiveBeta: true,
      gateStatus: 'testing',
      minActiveMinutes: 10,
      summary: {
        approves: 4,
        blocks: 1,
        totalVoters: 5,
        approvalRate: 0.8,
        minVoters: 5,
        minApprovalRate: 0.8,
        gateMet: true,
      },
      rewards: {
        approveAccuratePoints: 2,
        blockAccuratePoints: 3,
        wrongConsolationPoints: 0,
        settleObserveHours: 24,
      },
      myVote: null,
    }
    const votedStatus = {
      ...sampleStatus,
      myVote: {
        verdict: 'block',
        reason: 'Window flickers',
        reportId: 'KR-7F3K2Q',
        activeMinutes: 12,
        updatedAt: '2026-12-16T03:00:00Z',
        settlementStatus: 'pending',
        settledPoints: null,
      },
    }
    const fetchMock = vi.fn<AccountFetch>(async (url, init) => {
      const headers = new Headers(init.headers)
      const parsedBody = typeof init.body === 'string' ? JSON.parse(init.body) : null
      calls.push({
        url,
        method: init.method ?? 'GET',
        auth: headers.get('authorization'),
        body: parsedBody,
      })
      const parsedUrl = new URL(url)
      if (parsedUrl.pathname === '/api/v1/beta/status') return json(sampleStatus)
      if (parsedUrl.pathname === '/api/v1/beta/vote') return json(votedStatus)
      return new Response(null, { status: 404 })
    })

    const api = new AccountApi('https://www.kettu.sh', fetchMock)
    const status = await api.betaStatus('tok-1', '0.1.78')
    expect(status).toEqual(sampleStatus)
    expect(calls[0]).toEqual({
      url: 'https://www.kettu.sh/api/v1/beta/status?version=0.1.78',
      method: 'GET',
      auth: 'Bearer tok-1',
      body: null,
    })

    const voted = await api.betaVote('tok-1', {
      version: '0.1.78',
      verdict: 'block',
      os: 'darwin',
      arch: 'arm64',
      activeMinutes: 12.8,
      reason: 'Window flickers',
      reportId: 'KR-7F3K2Q',
    })
    expect(voted).toEqual(votedStatus)
    expect(calls[1]).toEqual({
      url: 'https://www.kettu.sh/api/v1/beta/vote',
      method: 'POST',
      auth: 'Bearer tok-1',
      body: {
        version: '0.1.78',
        verdict: 'block',
        os: 'darwin',
        arch: 'arm64',
        activeMinutes: 12,
        reason: 'Window flickers',
        reportId: 'KR-7F3K2Q',
      },
    })

    const badFetch = vi.fn<AccountFetch>(async () => json({ version: '0.1.78' }))
    const badApi = new AccountApi('https://www.kettu.sh', badFetch)
    await expect(badApi.betaStatus('tok-1', '0.1.78')).rejects.toBeInstanceOf(AccountServiceError)
  })

  it('normalizes relayToken expiry to local clock via expiresIn or Date header and parses retryAfter on 429', async () => {
    const serverNow = Date.UTC(2026, 11, 28, 12, 0, 0)
    const skewedLocalNow = serverNow + 15 * 3_600_000 // +15h ahead of real time
    const twelveHoursMs = 12 * 3_600_000

    let mode: 'expiresIn' | 'dateHeader' | 'rateLimitBody' | 'rateLimitHeader' = 'expiresIn'
    const fetchMock = vi.fn<AccountFetch>(async () => {
      if (mode === 'expiresIn') {
        return json({
          token: 'kr1.a.b',
          expiresAt: serverNow + twelveHoursMs,
          expiresIn: 43_200,
        })
      }
      if (mode === 'dateHeader') {
        return new Response(
          JSON.stringify({ token: 'kr1.c.d', expiresAt: serverNow + twelveHoursMs }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              date: new Date(serverNow).toUTCString(),
            },
          },
        )
      }
      if (mode === 'rateLimitBody') {
        return new Response(
          JSON.stringify({ error: 'rate_limited', message: 'Too many requests', retryAfter: 1800 }),
          {
            status: 429,
            headers: { 'content-type': 'application/json', 'retry-after': '1800' },
          },
        )
      }
      return new Response('Too Many Requests', {
        status: 429,
        headers: { 'retry-after': '120' },
      })
    })

    const api = new AccountApi('https://www.kettu.sh', fetchMock, () => skewedLocalNow)

    const viaExpiresIn = await api.relayToken('a1')
    expect(viaExpiresIn.expiresAt).toBe(skewedLocalNow + twelveHoursMs)

    mode = 'dateHeader'
    const viaDate = await api.relayToken('a1')
    expect(viaDate.expiresAt).toBe(skewedLocalNow + twelveHoursMs)

    mode = 'rateLimitBody'
    const bodyErr = await api.relayToken('a1').catch((e) => e)
    expect(bodyErr).toBeInstanceOf(AccountServiceError)
    expect((bodyErr as AccountServiceError).status).toBe(429)
    expect((bodyErr as AccountServiceError).retryAfter).toBe(1800)

    mode = 'rateLimitHeader'
    const headerErr = await api.relayToken('a1').catch((e) => e)
    expect(headerErr).toBeInstanceOf(AccountServiceError)
    expect((headerErr as AccountServiceError).status).toBe(429)
    expect((headerErr as AccountServiceError).retryAfter).toBe(120)
  })
})
