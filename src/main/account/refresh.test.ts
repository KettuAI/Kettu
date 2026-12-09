import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../log'
import type { IdentityCipher } from '../remote-identity'
import { Account, NotSignedIn } from './index'
import { AccountApi, type AccountFetch } from './service'
import { accountFile, readAccount, writeAccount, type StoredAccount } from './store'

let writeHook: ((path: string, stored: StoredAccount) => Promise<void>) | null = null

vi.mock('./store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./store')>()
  return {
    ...actual,
    writeAccount: async (path: string, stored: StoredAccount) => {
      if (writeHook) await writeHook(path, stored)
      return actual.writeAccount(path, stored)
    },
  }
})

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} }

const plainCipher: IdentityCipher = {
  available: async () => false,
  encrypt: async (text) => Buffer.from(text),
  decrypt: async (encrypted) => ({ result: encrypted.toString(), shouldReEncrypt: false }),
  plainText: () => true,
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('Account refresh locking, retry, persistence, and error handling', () => {
  let dir: string
  let file: string
  let now: number
  let statuses: ReturnType<Account['status']>[]
  let accounts: Account[]

  const seedStored = async (refreshToken = 'refresh-1'): Promise<void> => {
    await writeAccount(file, {
      profile: { id: 'acct-1', email: 'me@example.com', name: 'Me', avatarUrl: null },
      subscription: 'active',
      token: refreshToken,
      encrypted: false,
      plainText: true,
    })
  }

  const loadAccount = async (
    fetchMock: AccountFetch,
    overrides: Partial<Parameters<typeof Account.load>[0]> = {},
  ): Promise<Account> => {
    const account = await Account.load({
      file,
      api: new AccountApi('https://www.kettu.sh', fetchMock, () => now),
      cipher: plainCipher,
      clientInfo: async () => ({
        kind: 'desktop',
        name: 'Test',
        os: 'test',
        arch: 'x64',
        version: '1.0.0',
      }),
      locale: () => 'en',
      openBrowser: async () => {},
      bringToFront: () => {},
      avatar: async () => null,
      failureText: () => 'Failed',
      cloud: () => true,
      changed: (status) => {
        statuses.push(status)
      },
      log: silent,
      now: () => now,
      ...overrides,
    })
    accounts.push(account)
    return account
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kettu-refresh-'))
    file = accountFile(dir)
    now = 1_700_000_000_000
    statuses = []
    accounts = []
    await seedStored('refresh-1')
  })

  afterEach(async () => {
    writeHook = null
    vi.useRealTimers()
    for (const account of accounts) account.stop()
    await rm(dir, { recursive: true, force: true })
  })

  it('deduplicates concurrent refresh callers across check, relayToken, currentToken, clients, and withAccessToken', async () => {
    const refreshGate = deferred<Response>()
    const refreshTokensSent: string[] = []

    const fetchMock = vi.fn<AccountFetch>(async (url, init) => {
      const path = new URL(url).pathname
      if (path === '/api/oauth/token') {
        const params = new URLSearchParams(String(init.body))
        expect(params.get('grant_type')).toBe('refresh_token')
        refreshTokensSent.push(params.get('refresh_token') ?? '')
        return refreshGate.promise
      }
      if (path === '/api/v1/me') {
        return json({
          account: { id: 'acct-1', email: 'me@example.com', name: 'Me', avatarUrl: null },
          subscription: { status: 'active' },
        })
      }
      if (path === '/api/v1/relay/token') {
        return json({ token: 'relay-tok-1', expiresAt: now + 3_600_000 })
      }
      if (path === '/api/v1/me/clients') {
        return json({ clients: [] })
      }
      return new Response(null, { status: 200 })
    })

    const account = await loadAccount(fetchMock)

    const pCheck = account.check()
    const pCurrent = account.currentToken()
    const pRelay = account.relayToken()
    const pClients = account.clients()
    const pCustom = account.withAccessToken(
      async (token) => `ok:${token}`,
      () => false,
    )

    await vi.waitFor(() => {
      expect(refreshTokensSent).toHaveLength(1)
    })

    refreshGate.resolve(
      json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }),
    )

    const [checked, current, relay, clients, custom] = await Promise.all([
      pCheck,
      pCurrent,
      pRelay,
      pClients,
      pCustom,
    ])

    expect(refreshTokensSent).toEqual(['refresh-1'])
    expect(checked.state).toBe('signed-in')
    expect(current?.token).toBe('access-2')
    expect(relay.token).toBe('relay-tok-1')
    expect(clients).toEqual([])
    expect(custom).toBe('ok:access-2')
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-2')
  })

  it('persists the rotated refresh token to disk before releasing the single-flight lock or serving other callers', async () => {
    const writeGate = deferred<void>()
    let writeStarted = false
    writeHook = async (_path, stored) => {
      if (stored.token === 'refresh-2') {
        writeStarted = true
        await writeGate.promise
      }
    }

    let refreshCalls = 0
    const fetchMock = vi.fn<AccountFetch>(async (url) => {
      if (new URL(url).pathname === '/api/oauth/token') {
        refreshCalls++
        return json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 })
      }
      return new Response(null, { status: 200 })
    })

    const account = await loadAccount(fetchMock)
    const first = account.currentToken()
    await vi.waitFor(() => {
      expect(writeStarted).toBe(true)
    })

    // While writeAccount is still persisting the rotated refresh token to disk, neither the
    // first caller nor a second concurrent caller may resolve or read the new access token yet,
    // and the disk file still holds the previous token until persistence finishes.
    let secondSettled = false
    const second = account.currentToken().then((value) => {
      secondSettled = true
      return value
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(secondSettled).toBe(false)
    expect(refreshCalls).toBe(1)
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-1')

    writeGate.resolve()
    const [r1, r2] = await Promise.all([first, second])
    expect(r1?.token).toBe('access-2')
    expect(r2?.token).toBe('access-2')
    expect(refreshCalls).toBe(1)
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-2')
  })

  it('preserves saved credentials on timeout, AbortError, DNS/proxy failure, and 5xx responses', async () => {
    const transientFailures: Array<() => Promise<Response>> = [
      async () => {
        throw Object.assign(new Error('The operation was aborted due to timeout'), {
          name: 'TimeoutError',
        })
      },
      async () => {
        throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
      },
      async () => {
        throw new TypeError('fetch failed: ENOTFOUND www.kettu.sh')
      },
      async () => json({ error: 'server_error', error_description: 'upstream down' }, 502),
      async () => new Response('Bad Gateway', { status: 503 }),
      async () => new Response('Gateway Timeout', { status: 504 }),
    ]

    for (const fail of transientFailures) {
      await seedStored('refresh-1')
      statuses = []
      const fetchMock = vi.fn<AccountFetch>(async () => fail())
      const account = await loadAccount(fetchMock, {
        refreshRetryDelaysMs: [],
        refreshCooldownMs: [],
      })

      expect(await account.currentToken()).toBeNull()
      expect(account.status().state).toBe('signed-in')
      expect(statuses).toEqual([])
      expect((await readAccount(file, () => {}))?.token).toBe('refresh-1')

      await expect(
        account.withAccessToken(
          async () => 'never',
          () => false,
        ),
      ).rejects.toThrow()
      expect(account.status().state).toBe('signed-in')
      expect((await readAccount(file, () => {}))?.token).toBe('refresh-1')
    }
  })

  it('signs out cleanly and clears saved credentials on explicit invalid_grant and account_disabled', async () => {
    const fetchMock = vi.fn<AccountFetch>(async () =>
      json(
        {
          error: 'invalid_grant',
          error_description: 'This computer was signed out from the account page.',
          reason: 'signed_out_from_account_page',
        },
        400,
      ),
    )

    const account = await loadAccount(fetchMock)
    expect(await account.currentToken()).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(account.status()).toMatchObject({ state: 'signed-out', reason: 'account-page' })
    expect(statuses.at(-1)).toMatchObject({ state: 'signed-out', reason: 'account-page' })
    expect(await readAccount(file, () => {})).toBeNull()

    await expect(
      account.withAccessToken(
        async () => 'never',
        () => false,
      ),
    ).rejects.toBeInstanceOf(NotSignedIn)

    // Also verify account_disabled signs out immediately with reason 'disabled'.
    await seedStored('refresh-1')
    const disabledFetch = vi.fn<AccountFetch>(async () =>
      json({ error: 'account_disabled', error_description: 'Account disabled.' }, 403),
    )
    const disabledAccount = await loadAccount(disabledFetch)
    expect(await disabledAccount.currentToken()).toBeNull()
    expect(disabledFetch).toHaveBeenCalledTimes(1)
    expect(disabledAccount.status()).toMatchObject({ state: 'signed-out', reason: 'disabled' })
    expect(await readAccount(file, () => {})).toBeNull()
  })

  it('recovers via prompt in-window retry after an initial refresh timeout without losing sign-in', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)

    const attemptTimes: number[] = []
    const fetchMock = vi.fn<AccountFetch>(async (url, init) => {
      expect(new URL(url).pathname).toBe('/api/oauth/token')
      const params = new URLSearchParams(String(init.body))
      expect(params.get('refresh_token')).toBe('refresh-1')
      attemptTimes.push(Date.now())
      if (attemptTimes.length === 1) {
        // First request times out after 30s (server already rotated within its 120s grace window).
        await new Promise((resolve) => setTimeout(resolve, 30_000))
        throw Object.assign(new Error('The operation was aborted due to timeout'), {
          name: 'TimeoutError',
        })
      }
      // Second attempt arrives 2s later (at 32s, well inside 120s grace window) and receives the
      // rotated token idempotently.
      return json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 })
    })

    const account = await loadAccount(fetchMock, { now: () => Date.now() })
    const promise = account.currentToken()

    await vi.advanceTimersByTimeAsync(30_000)
    await vi.advanceTimersByTimeAsync(2_000)

    const token = await promise
    expect(token?.token).toBe('access-2')
    expect(attemptTimes.map((t) => t - 1_700_000_000_000)).toEqual([0, 32_000])
    expect(account.status().state).toBe('signed-in')
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-2')
  })

  it('prevents tight offline retry storms via cooldown and recovers once network returns', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)

    let offline = true
    const fetchMock = vi.fn<AccountFetch>(async () => {
      if (offline) throw new TypeError('fetch failed: ENETUNREACH')
      return json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 })
    })

    const account = await loadAccount(fetchMock, { now: () => Date.now() })

    // First round exhausts 1 initial + 3 retries (0s, 2s, 7s, 17s).
    const first = account.currentToken()
    await vi.advanceTimersByTimeAsync(17_000)
    expect(await first).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(account.status().state).toBe('signed-in')
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-1')

    // Subsequent calls during the 15s cooldown do not hammer the network.
    expect(await account.currentToken()).toBeNull()
    expect(await account.currentToken()).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(4)

    // After cooldown expires and connectivity returns, refresh succeeds and persists the new token.
    offline = false
    await vi.advanceTimersByTimeAsync(15_000)
    const recovered = await account.currentToken()
    expect(recovered?.token).toBe('access-2')
    expect(fetchMock).toHaveBeenCalledTimes(5)
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-2')
  })

  it('cancels retry backoff immediately on signOut without sending another refresh request', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)

    const paths: string[] = []
    const firstAttempt = deferred<void>()
    const fetchMock = vi.fn<AccountFetch>(async (url) => {
      const path = new URL(url).pathname
      paths.push(path)
      if (path === '/api/oauth/token') {
        firstAttempt.resolve()
        throw new TypeError('fetch failed')
      }
      return new Response(null, { status: 200 })
    })

    const account = await loadAccount(fetchMock, { now: () => Date.now() })
    const refreshing = account.currentToken()
    await firstAttempt.promise
    await Promise.resolve()

    // While waiting in the 2s backoff before retry #2, signOut aborts the backoff immediately.
    const signedOut = await account.signOut()
    expect(signedOut.state).toBe('signed-out')
    expect(await refreshing).toBeNull()
    expect(paths).toEqual(['/api/oauth/token', '/api/oauth/revoke'])
    expect(await readAccount(file, () => {})).toBeNull()
  })

  it('does not overwrite a newly rotated refresh token when a profile update persists concurrently', async () => {
    const meGate = deferred<Response>()
    let refreshCount = 0

    const fetchMock = vi.fn<AccountFetch>(async (url) => {
      const path = new URL(url).pathname
      if (path === '/api/oauth/token') {
        refreshCount++
        return json({
          access_token: `access-${refreshCount + 1}`,
          refresh_token: `refresh-${refreshCount + 1}`,
          expires_in: 3600,
        })
      }
      if (path === '/api/v1/me') {
        return meGate.promise
      }
      return new Response(null, { status: 200 })
    })

    const account = await loadAccount(fetchMock)
    // Start check() which refreshes to access-2 / refresh-2 and then waits on /api/v1/me.
    const checkPromise = account.check()
    await vi.waitFor(() => {
      expect(refreshCount).toBe(1)
    })

    // Expire access-2 and force another refresh to refresh-3 while /api/v1/me is still in flight.
    now += 3_700_000
    expect((await account.currentToken())?.token).toBe('access-3')
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-3')

    // Now /api/v1/me resolves with a changed name, triggering update() to write account.json.
    meGate.resolve(
      json({
        account: { id: 'acct-1', email: 'me@example.com', name: 'Updated Name', avatarUrl: null },
        subscription: { status: 'active' },
      }),
    )
    await checkPromise

    const persisted = await readAccount(file, () => {})
    expect(persisted?.profile.name).toBe('Updated Name')
    expect(persisted?.token).toBe('refresh-3')
  })

  it('forces a token refresh in currentToken(refused) only when refused matches the cached access token', async () => {
    let refreshCount = 0
    const fetchMock = vi.fn<AccountFetch>(async (url) => {
      if (new URL(url).pathname === '/api/oauth/token') {
        refreshCount++
        return json({
          access_token: `access-${refreshCount + 1}`,
          refresh_token: `refresh-${refreshCount + 1}`,
          expires_in: 3600,
        })
      }
      return new Response(null, { status: 200 })
    })

    const account = await loadAccount(fetchMock)
    expect((await account.currentToken())?.token).toBe('access-2')
    expect(refreshCount).toBe(1)

    // Unrelated refused value still returns the valid cached token without refreshing.
    expect((await account.currentToken('access-1'))?.token).toBe('access-2')
    expect(refreshCount).toBe(1)

    // Matching refused value forces an immediate refresh even before local expiry.
    expect((await account.currentToken('access-2'))?.token).toBe('access-3')
    expect(refreshCount).toBe(2)
  })

  it('向界面透出带账密 SOCKS/代理刷新故障，并在代理切换修复后立即清零冷却恢复 (#4587)', async () => {
    let proxyBroken: 'socks-proxy-auth' | 'proxy' | null = 'socks-proxy-auth'
    const fetchMock = vi.fn<AccountFetch>(async (url) => {
      if (proxyBroken === 'socks-proxy-auth') {
        throw new Error('net::ERR_SOCKS_CONNECTION_FAILED')
      }
      if (proxyBroken === 'proxy') {
        throw new Error('net::ERR_PROXY_CONNECTION_FAILED')
      }
      const path = new URL(url).pathname
      if (path === '/api/oauth/token') {
        return json({
          access_token: 'access-recovered',
          refresh_token: 'refresh-recovered',
          expires_in: 3600,
        })
      }
      return json({
        account: { id: 'acct-1', email: 'me@example.com', name: 'Me', avatarUrl: null },
        subscription: { status: 'active' },
      })
    })

    const account = await loadAccount(fetchMock, {
      refreshRetryDelaysMs: [],
      refreshCooldownMs: [60_000],
      proxyWarning: () => (proxyBroken === 'socks-proxy-auth' ? 'socks-proxy-auth' : null),
    })

    // 1. 带账密 SOCKS5 代理导致刷新失败：保留账号并向界面透出 socks-proxy-auth 故障。
    expect(await account.currentToken()).toBeNull()
    expect(account.status()).toMatchObject({
      state: 'signed-in',
      refreshProblem: 'socks-proxy-auth',
    })
    expect(statuses.at(-1)).toMatchObject({
      state: 'signed-in',
      refreshProblem: 'socks-proxy-auth',
    })

    // 2. 普通代理连接失败（无 SOCKS 账密告警）透出 proxy 故障。
    proxyBroken = 'proxy'
    account.onProxyChanged()
    await vi.waitFor(() => {
      expect(account.status()).toMatchObject({
        state: 'signed-in',
        refreshProblem: 'proxy',
      })
    })

    // 3. 切回正常代理后，onProxyChanged 立即跳过冷却并重刷成功，清除 refreshProblem。
    proxyBroken = null
    account.onProxyChanged()
    await vi.waitFor(() => {
      const current = account.status()
      expect(current.state).toBe('signed-in')
      if (current.state === 'signed-in') {
        expect(current.refreshProblem).toBeUndefined()
      }
    })
    expect((await account.currentToken())?.token).toBe('access-recovered')
  })
})
