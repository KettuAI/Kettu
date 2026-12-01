import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AccountApi,
  AccountNetworkError,
  AccountServiceError,
  DESKTOP_CLIENT,
  REFRESH_RETRY_DELAYS_MS,
  REFRESH_RETRY_WINDOW_MS,
  REFRESH_TIMEOUT_MS,
  isRevokedRefreshError,
  isTransientRefreshError,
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
})
