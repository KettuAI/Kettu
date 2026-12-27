import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProxySettings } from '@shared/settings'
import type { Logger } from '../log'
import { detectUnsupportedSocksProxyAuth } from '../proxy'
import type { IdentityCipher } from '../remote-identity'
import { Account, DEFAULT_FLUSH_TIMEOUT_MS, NotSignedIn } from './index'
import { AccountApi, REFRESH_TIMEOUT_MS, type AccountFetch } from './service'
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

    await vi.waitFor(
      () => {
        expect(refreshTokensSent).toHaveLength(1)
      },
      { timeout: 10_000 },
    )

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
    await vi.waitFor(
      () => {
        expect(writeStarted).toBe(true)
      },
      { timeout: 10_000 },
    )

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

    const firstStarted = deferred<void>()
    const attemptTimes: number[] = []
    const fetchMock = vi.fn<AccountFetch>(async (url, init) => {
      expect(new URL(url).pathname).toBe('/api/oauth/token')
      const params = new URLSearchParams(String(init.body))
      expect(params.get('refresh_token')).toBe('refresh-1')
      attemptTimes.push(Date.now())
      if (attemptTimes.length === 1) {
        firstStarted.resolve()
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

    await firstStarted.promise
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
    const attemptGates = [deferred<void>(), deferred<void>(), deferred<void>(), deferred<void>()]
    const fetchMock = vi.fn<AccountFetch>(async () => {
      attemptGates[fetchMock.mock.calls.length - 1]?.resolve()
      if (offline) throw new TypeError('fetch failed: ENETUNREACH')
      return json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 })
    })

    const account = await loadAccount(fetchMock, { now: () => Date.now() })

    // First round exhausts 1 initial + 3 retries (0s, 2s, 7s, 17s).
    const first = account.currentToken()
    await attemptGates[0]!.promise
    await vi.advanceTimersByTimeAsync(2_000)
    await attemptGates[1]!.promise
    await vi.advanceTimersByTimeAsync(5_000)
    await attemptGates[2]!.promise
    await vi.advanceTimersByTimeAsync(10_000)
    await attemptGates[3]!.promise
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
    let meRequested = false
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
        meRequested = true
        return meGate.promise
      }
      return new Response(null, { status: 200 })
    })

    const account = await loadAccount(fetchMock)
    // Start check() which refreshes to access-2 / refresh-2 and then waits on /api/v1/me.
    const checkPromise = account.check()
    await vi.waitFor(
      () => {
        expect(refreshCount).toBe(1)
        expect(meRequested).toBe(true)
      },
      { timeout: 10_000 },
    )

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
    await vi.waitFor(
      () => {
        expect(account.status()).toMatchObject({
          state: 'signed-in',
          refreshProblem: 'proxy',
        })
      },
      { timeout: 10_000 },
    )

    // 3. 切回正常代理后，onProxyChanged 立即跳过冷却并重刷成功，清除 refreshProblem。
    proxyBroken = null
    account.onProxyChanged()
    await vi.waitFor(
      () => {
        const current = account.status()
        expect(current.state).toBe('signed-in')
        if (current.state === 'signed-in') {
          expect(current.refreshProblem).toBeUndefined()
        }
      },
      { timeout: 10_000 },
    )
    expect((await account.currentToken())?.token).toBe('access-recovered')
  })

  it('关闭全局代理（mode=off）时忽略环境变量带账密 SOCKS，不劫持断网/超时/5xx 账号刷新归因 (#7690)', async () => {
    const envWithSocksCreds: NodeJS.ProcessEnv = {
      ALL_PROXY: 'socks5://user:pass@127.0.0.1:1080',
      HTTPS_PROXY: 'socks5h://user:pass@127.0.0.1:1081',
    }
    let proxy: ProxySettings = { mode: 'off' }
    let failureMode: 'offline' | 'timeout' | 'http-503' | 'proxy-error' = 'offline'

    const fetchMock = vi.fn<AccountFetch>(async () => {
      if (failureMode === 'offline') {
        throw new Error('net::ERR_INTERNET_DISCONNECTED')
      }
      if (failureMode === 'timeout') {
        throw Object.assign(new Error('The operation was aborted due to timeout'), {
          name: 'TimeoutError',
        })
      }
      if (failureMode === 'http-503') {
        return json({ error: 'temporarily_unavailable' }, 503)
      }
      throw new Error('net::ERR_PROXY_CONNECTION_FAILED')
    })

    const account = await loadAccount(fetchMock, {
      refreshRetryDelaysMs: [],
      refreshCooldownMs: [10_000],
      proxyWarning: () =>
        detectUnsupportedSocksProxyAuth(proxy, envWithSocksCreds, 'linux')
          ? 'socks-proxy-auth'
          : null,
    })

    // 1. proxy.mode === 'off' 下遇到断网、超时、503，均不得被环境变量 SOCKS 劫持为 socks-proxy-auth。
    for (const mode of ['offline', 'timeout', 'http-503'] as const) {
      failureMode = mode
      now += 20_000
      expect(await account.currentToken()).toBeNull()
      const current = account.status()
      expect(current.state).toBe('signed-in')
      if (current.state === 'signed-in') {
        expect(current.refreshProblem).toBeUndefined()
      }
    }

    // 2. proxy.mode === 'off' 下若底层确实报出代理连接错误，归因为 proxy 而非 socks-proxy-auth。
    failureMode = 'proxy-error'
    now += 20_000
    expect(await account.currentToken()).toBeNull()
    expect(account.status()).toMatchObject({
      state: 'signed-in',
      refreshProblem: 'proxy',
    })

    // 3. 切回 environment 模式（跟随环境变量）时，仍正常检测并归因为 socks-proxy-auth。
    proxy = { mode: 'environment' }
    failureMode = 'offline'
    account.onProxyChanged()
    await vi.waitFor(
      () => {
        expect(account.status()).toMatchObject({
          state: 'signed-in',
          refreshProblem: 'socks-proxy-auth',
        })
      },
      { timeout: 10_000 },
    )

    // 4. 从 environment 切为 off 后再遇普通断网，旧的 socks-proxy-auth 故障会被清除。
    proxy = { mode: 'off' }
    failureMode = 'offline'
    account.onProxyChanged()
    await vi.waitFor(
      () => {
        const current = account.status()
        expect(current.state).toBe('signed-in')
        if (current.state === 'signed-in') {
          expect(current.refreshProblem).toBeUndefined()
        }
      },
      { timeout: 10_000 },
    )

    // 5. custom 模式配置带账密 SOCKS 代理时，仍正常报告 socks-proxy-auth。
    proxy = { mode: 'custom', url: 'socks5://user:pass@127.0.0.1:1080', noProxy: '' }
    failureMode = 'offline'
    account.onProxyChanged()
    await vi.waitFor(
      () => {
        expect(account.status()).toMatchObject({
          state: 'signed-in',
          refreshProblem: 'socks-proxy-auth',
        })
      },
      { timeout: 10_000 },
    )
  })

  it('re-reads a refresh token rotated on disk before refreshing or retrying after a timeout (#6041)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)

    const sentTokens: string[] = []
    const firstAttempt = deferred<void>()
    const fetchMock = vi.fn<AccountFetch>(async (url, init) => {
      expect(new URL(url).pathname).toBe('/api/oauth/token')
      const refreshToken = new URLSearchParams(String(init.body)).get('refresh_token') ?? ''
      sentTokens.push(refreshToken)
      if (sentTokens.length === 1) {
        firstAttempt.resolve()
        throw Object.assign(new Error('The operation was aborted due to timeout'), {
          name: 'TimeoutError',
        })
      }
      return json({ access_token: 'access-3', refresh_token: 'refresh-3', expires_in: 3600 })
    })

    const account = await loadAccount(fetchMock, { now: () => Date.now() })
    const pending = account.currentToken()
    await firstAttempt.promise

    // While waiting in the 2s retry backoff, another local process rotated refresh-1 -> refresh-2
    // on disk; the retry must pick up refresh-2 instead of reusing refresh-1.
    await seedStored('refresh-2')
    await vi.advanceTimersByTimeAsync(2_000)

    const result = await pending
    expect(result?.token).toBe('access-3')
    expect(sentTokens).toEqual(['refresh-1', 'refresh-2'])
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-3')
  })

  it('serializes concurrent refreshes across two Account instances sharing the same file without reusing a token (#6041)', async () => {
    const used = new Set<string>()
    let seq = 1
    const firstGate = deferred<void>()
    const firstStarted = deferred<void>()

    const fetchMock = vi.fn<AccountFetch>(async (url, init) => {
      expect(new URL(url).pathname).toBe('/api/oauth/token')
      const token = new URLSearchParams(String(init.body)).get('refresh_token') ?? ''
      if (used.has(token)) {
        return json(
          {
            error: 'invalid_grant',
            error_description:
              'A refresh token was used twice, so this client was signed out to protect the account.',
            reason: 'refresh_token_reused',
          },
          400,
        )
      }
      used.add(token)
      if (token === 'refresh-1') {
        firstStarted.resolve()
        await firstGate.promise
      }
      seq++
      return json({
        access_token: `access-${seq}`,
        refresh_token: `refresh-${seq}`,
        expires_in: 3600,
      })
    })

    const accountA = await loadAccount(fetchMock)
    const accountB = await loadAccount(fetchMock)

    const pA = accountA.currentToken()
    await firstStarted.promise
    const pB = accountB.currentToken()

    firstGate.resolve()
    const [resA, resB] = await Promise.all([pA, pB])

    expect(resA?.token).toBe('access-2')
    expect(resB?.token).toBe('access-3')
    expect([...used]).toEqual(['refresh-1', 'refresh-2'])
    expect(accountA.status().state).toBe('signed-in')
    expect(accountB.status().state).toBe('signed-in')
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-3')
  })

  it('aborts stale retry backoff across a wall-clock jump without re-sending the timed-out token (#6041)', async () => {
    vi.useFakeTimers()
    let wallNow = 1_700_000_000_000
    vi.setSystemTime(wallNow)

    const firstAttempt = deferred<void>()
    let calls = 0
    const fetchMock = vi.fn<AccountFetch>(async () => {
      calls++
      if (calls === 1) {
        firstAttempt.resolve()
        throw Object.assign(new Error('The operation was aborted due to timeout'), {
          name: 'TimeoutError',
        })
      }
      return json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 })
    })

    const account = await loadAccount(fetchMock, { now: () => wallNow })
    const pending = account.currentToken()
    await firstAttempt.promise
    await Promise.resolve()

    // Simulate macOS sleeping 257s during the 2s backoff and notifying onResume() on wake.
    wallNow += 257_000
    account.onResume(257_000)

    expect(await pending).toBeNull()
    expect(calls).toBe(1)
    expect(account.status().state).toBe('signed-in')
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-1')
  })

  it('joins an active forced refresh instead of returning the refused access token to concurrent callers (#6041)', async () => {
    const secondRefreshGate = deferred<Response>()
    let refreshCalls = 0
    const fetchMock = vi.fn<AccountFetch>(async (url) => {
      if (new URL(url).pathname === '/api/oauth/token') {
        refreshCalls++
        if (refreshCalls === 1) {
          return json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 })
        }
        return secondRefreshGate.promise
      }
      return new Response(null, { status: 200 })
    })

    const account = await loadAccount(fetchMock)
    expect((await account.currentToken())?.token).toBe('access-2')
    expect(refreshCalls).toBe(1)

    // Caller 1 reports access-2 refused, starting a forced refresh.
    const forced = account.currentToken('access-2')
    await vi.waitFor(
      () => {
        expect(refreshCalls).toBe(2)
      },
      { timeout: 10_000 },
    )

    // Caller 2 arrives while the forced refresh is still in flight; it must share the refresh
    // instead of receiving the refused access-2 token.
    let concurrentSettled = false
    const concurrent = account.currentToken().then((value) => {
      concurrentSettled = true
      return value
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(concurrentSettled).toBe(false)

    secondRefreshGate.resolve(
      json({ access_token: 'access-3', refresh_token: 'refresh-3', expires_in: 3600 }),
    )
    const [r1, r2] = await Promise.all([forced, concurrent])
    expect(r1?.token).toBe('access-3')
    expect(r2?.token).toBe('access-3')
    expect(refreshCalls).toBe(2)
  })

  it('keeps saved credentials intact and surfaces keychain refreshProblem on transient decryption failure', async () => {
    let locked = true
    const flakyCipher: IdentityCipher = {
      available: async () => true,
      encrypt: async (text) => Buffer.from(`enc:${text}`, 'utf8'),
      decrypt: async (encrypted) => {
        if (locked) throw new Error('Keychain is locked')
        const decoded = encrypted.toString('utf8')
        if (!decoded.startsWith('enc:')) throw new Error('Invalid ciphertext')
        return { result: decoded.slice(4), shouldReEncrypt: false }
      },
      plainText: () => false,
    }

    await writeAccount(file, {
      profile: { id: 'acct-1', email: 'me@example.com', name: 'Me', avatarUrl: null },
      subscription: 'active',
      token: Buffer.from('enc:refresh-1', 'utf8').toString('base64'),
      encrypted: true,
      plainText: false,
    })

    const fetchMock = vi.fn<AccountFetch>(async (url) => {
      if (new URL(url).pathname === '/api/oauth/token') {
        return json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 43_200 })
      }
      return json({
        account: { id: 'acct-1', email: 'me@example.com', name: 'Me', avatarUrl: null },
        subscription: { status: 'active' },
      })
    })

    const account = await loadAccount(fetchMock, { cipher: flakyCipher })

    // 1. Keychain locked: must NOT delete account.json or flip to signed-out.
    expect(await account.currentToken()).toBeNull()
    expect(account.status()).toMatchObject({
      state: 'signed-in',
      refreshProblem: 'keychain',
    })
    expect(await readAccount(file, () => {})).not.toBeNull()

    // 2. Once keychain unlocks, refresh recovers cleanly and clears refreshProblem.
    locked = false
    const recovered = await account.currentToken()
    expect(recovered?.token).toBe('access-2')
    const status = account.status()
    expect(status.state).toBe('signed-in')
    if (status.state === 'signed-in') {
      expect(status.refreshProblem).toBeUndefined()
    }
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not delete saved credentials when /api/v1/me returns 401 invalid_token', async () => {
    let refreshCalls = 0
    const fetchMock = vi.fn<AccountFetch>(async (url) => {
      const path = new URL(url).pathname
      if (path === '/api/oauth/token') {
        refreshCalls++
        return json({
          access_token: `access-${refreshCalls + 1}`,
          refresh_token: `refresh-${refreshCalls + 1}`,
          expires_in: 43_200,
        })
      }
      return json({ error: 'invalid_token', message: 'Access token rejected' }, 401)
    })

    const account = await loadAccount(fetchMock)
    const status = await account.check()

    expect(status.state).toBe('signed-in')
    expect(await readAccount(file, () => {})).not.toBeNull()
    expect(refreshCalls).toBe(2)
  })

  it('retains the rotated token pair in memory on write failure and never reuses the consumed token past the grace window (#8095)', async () => {
    let writeAttempts = 0
    let failWrites = true
    const sentTokens: string[] = []
    const usedTokens = new Set<string>()
    let seq = 1

    const fetchMock = vi.fn<AccountFetch>(async (url, init) => {
      expect(new URL(url).pathname).toBe('/api/oauth/token')
      const token = new URLSearchParams(String(init.body)).get('refresh_token') ?? ''
      sentTokens.push(token)
      if (usedTokens.has(token)) {
        return json(
          {
            error: 'invalid_grant',
            error_description:
              'A refresh token was used twice, so this client was signed out to protect the account.',
            reason: 'refresh_token_reused',
          },
          400,
        )
      }
      usedTokens.add(token)
      seq++
      return json({
        access_token: `access-${seq}`,
        refresh_token: `refresh-${seq}`,
        expires_in: 300,
      })
    })

    const account = await loadAccount(fetchMock, {
      refreshCooldownMs: [],
      persistRetryDelaysMs: [0, 0],
      pendingPersistRetryDelaysMs: [],
      writeAccount: async (path, stored) => {
        writeAttempts++
        if (failWrites) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
        await writeAccount(path, stored)
      },
    })

    // First refresh rotates refresh-1 -> refresh-2 on the server, then fails all 3 local writes.
    // The rotated token pair must stay active in memory so API calls succeed and refresh-1 is
    // never sent again.
    const first = await account.currentToken()
    expect(first?.token).toBe('access-2')
    expect(writeAttempts).toBe(3)
    expect(account.status().state).toBe('signed-in')
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-1')

    // Advance past both the 120s server reuse grace window and access-2 expiry while writes are
    // still failing, then trigger a second refresh: it must send refresh-2 (not refresh-1).
    now += 400_000
    const second = await account.currentToken()
    expect(second?.token).toBe('access-3')
    expect(sentTokens).toEqual(['refresh-1', 'refresh-2'])
    expect(account.status().state).toBe('signed-in')
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-1')

    // Once disk writes recover, a cached currentToken() call flushes refresh-3 to account.json
    // without issuing an extra refresh request.
    failWrites = false
    const third = await account.currentToken()
    expect(third?.token).toBe('access-3')
    expect(sentTokens).toEqual(['refresh-1', 'refresh-2'])
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-3')

    // Advance past access-3 expiry and verify subsequent rotation continues smoothly from refresh-3.
    now += 400_000
    const fourth = await account.currentToken()
    expect(fourth?.token).toBe('access-4')
    expect(sentTokens).toEqual(['refresh-1', 'refresh-2', 'refresh-3'])
    expect(account.status().state).toBe('signed-in')
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-4')
  })

  it('retries flushing an unpersisted rotated token in the background and on shutdown flush() (#8095)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)

    let failWrites = true
    let writeAttempts = 0
    const firstBackgroundRetry = deferred<void>()
    const secondBackgroundWriteDone = deferred<void>()
    const usedTokens = new Set<string>()
    let seq = 1
    const fetchMock = vi.fn<AccountFetch>(async (url, init) => {
      expect(new URL(url).pathname).toBe('/api/oauth/token')
      const token = new URLSearchParams(String(init.body)).get('refresh_token') ?? ''
      if (usedTokens.has(token)) {
        return json({ error: 'invalid_grant', reason: 'refresh_token_reused' }, 400)
      }
      usedTokens.add(token)
      seq++
      return json({
        access_token: `access-${seq}`,
        refresh_token: `refresh-${seq}`,
        expires_in: 43_200,
      })
    })

    // 1. Background retry timer flushes refresh-2 once transient write errors clear.
    const apiWithFakeClock = new AccountApi('https://www.kettu.sh', fetchMock, () => Date.now())
    const account = await loadAccount(fetchMock, {
      api: apiWithFakeClock,
      now: () => Date.now(),
      persistRetryDelaysMs: [0, 0],
      pendingPersistRetryDelaysMs: [1_000, 5_000],
      writeAccount: async (path, stored) => {
        writeAttempts++
        if (failWrites) {
          if (writeAttempts === 4) firstBackgroundRetry.resolve()
          throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
        }
        await writeAccount(path, stored)
        if (stored.token === 'refresh-2') secondBackgroundWriteDone.resolve()
      },
    })

    expect((await account.currentToken())?.token).toBe('access-2')
    expect(writeAttempts).toBe(3)
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-1')

    // First background retry at +1s still fails and schedules the next retry at +5s.
    vi.advanceTimersByTime(1_000)
    await firstBackgroundRetry.promise
    // Wait until the failed background flush releases the lock and schedules the +5s timer.
    while (vi.getTimerCount() === 0) {
      await readAccount(file, () => {})
    }
    expect(vi.getTimerCount()).toBe(1)
    expect(writeAttempts).toBe(4)
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-1')

    // Second retry at +5s succeeds after writes recover, without issuing another refresh request.
    failWrites = false
    vi.advanceTimersByTime(5_000)
    await secondBackgroundWriteDone.promise
    expect(writeAttempts).toBe(5)
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-2')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // 2. Shutdown stop() + flush() persists a pending rotated token so restart past 120s stays signed in.
    failWrites = true
    vi.advanceTimersByTime(44_000_000)
    expect((await account.currentToken())?.token).toBe('access-3')
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-2')

    failWrites = false
    account.stop()
    await account.flush(5_000)
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-3')

    // Simulate restarting the app after the 120s reuse grace window.
    vi.advanceTimersByTime(200_000)
    const restarted = await loadAccount(fetchMock, {
      api: apiWithFakeClock,
      now: () => Date.now(),
    })
    expect((await restarted.currentToken())?.token).toBe('access-4')
    expect(restarted.status().state).toBe('signed-in')
    expect([...usedTokens]).toEqual(['refresh-1', 'refresh-2', 'refresh-3'])
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-4')
  })

  it('respects cross-process disk updates, external sign-outs, and reload() while a rotated token is pending (#8095)', async () => {
    let failWrites = true
    const sentTokens: string[] = []
    let seq = 1
    const fetchMock = vi.fn<AccountFetch>(async (url, init) => {
      expect(new URL(url).pathname).toBe('/api/oauth/token')
      const token = new URLSearchParams(String(init.body)).get('refresh_token') ?? ''
      sentTokens.push(token)
      seq++
      return json({
        access_token: `access-${seq}`,
        refresh_token: `refresh-${seq}`,
        expires_in: 300,
      })
    })

    // 1. reload() must not revert to pre-rotation refresh-1 when disk still holds refresh-1.
    const account = await loadAccount(fetchMock, {
      persistRetryDelaysMs: [0],
      pendingPersistRetryDelaysMs: [],
      writeAccount: async (path, stored) => {
        if (failWrites) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
        await writeAccount(path, stored)
      },
    })
    expect((await account.currentToken())?.token).toBe('access-2')
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-1')

    await account.reload()
    expect(account.status().state).toBe('signed-in')
    expect((await account.currentToken())?.token).toBe('access-2')
    expect(sentTokens).toEqual(['refresh-1'])

    // 2. Another process writes a newer token (refresh-9) for the same account while writes were
    // failing: flushing must NOT overwrite refresh-9 with older refresh-2, and the next refresh
    // must use refresh-9.
    await seedStored('refresh-9')
    failWrites = false
    expect((await account.currentToken())?.token).toBe('access-2')
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-9')

    now += 400_000
    expect((await account.currentToken())?.token).toBe('access-3')
    expect(sentTokens).toEqual(['refresh-1', 'refresh-9'])
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-3')

    // 3. Another process signs out (deletes account.json) while a rotated token is pending:
    // flush() must NOT resurrect the removed file.
    failWrites = true
    now += 400_000
    expect((await account.currentToken())?.token).toBe('access-4')
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-3')

    await rm(file, { force: true })
    failWrites = false
    await account.flush(5_000)
    expect(await readAccount(file, () => {})).toBeNull()

    // 4. Another process signs in as a different account while a rotated token is pending:
    // flush() must NOT clobber the other account on disk.
    await seedStored('refresh-10')
    failWrites = true
    const accountOther = await loadAccount(fetchMock, {
      persistRetryDelaysMs: [0],
      pendingPersistRetryDelaysMs: [],
      writeAccount: async (path, stored) => {
        if (failWrites) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
        await writeAccount(path, stored)
      },
    })
    expect((await accountOther.currentToken())?.token).toBe('access-5')
    await writeAccount(file, {
      profile: { id: 'acct-2', email: 'other@example.com', name: 'Other', avatarUrl: null },
      subscription: 'active',
      token: 'refresh-other',
      encrypted: false,
      plainText: true,
    })
    failWrites = false
    await accountOther.flush(5_000)
    const onDisk = await readAccount(file, () => {})
    expect(onDisk?.profile.id).toBe('acct-2')
    expect(onDisk?.token).toBe('refresh-other')
  })

  it('retains an unsealed rotated token on transient encryption failure and revokes/flushes it once cipher recovers (#8095)', async () => {
    let failEncrypt = true
    const sentTokens: string[] = []
    const revokedTokens: string[] = []
    let seq = 1

    const flakyCipher: IdentityCipher = {
      available: async () => true,
      encrypt: async (text) => {
        if (failEncrypt) throw new Error('Keychain locked')
        return Buffer.from(`enc:${text}`, 'utf8')
      },
      decrypt: async (encrypted) => {
        const decoded = encrypted.toString('utf8')
        if (!decoded.startsWith('enc:')) throw new Error('Invalid ciphertext')
        return { result: decoded.slice(4), shouldReEncrypt: false }
      },
      plainText: () => false,
    }

    await writeAccount(file, {
      profile: { id: 'acct-1', email: 'me@example.com', name: 'Me', avatarUrl: null },
      subscription: 'active',
      token: Buffer.from('enc:refresh-1', 'utf8').toString('base64'),
      encrypted: true,
      plainText: false,
    })

    const fetchMock = vi.fn<AccountFetch>(async (url, init) => {
      const path = new URL(url).pathname
      const params = new URLSearchParams(String(init.body))
      if (path === '/api/oauth/token') {
        sentTokens.push(params.get('refresh_token') ?? '')
        seq++
        return json({
          access_token: `access-${seq}`,
          refresh_token: `refresh-${seq}`,
          expires_in: 300,
        })
      }
      if (path === '/api/oauth/revoke') {
        revokedTokens.push(params.get('token') ?? '')
        return new Response(null, { status: 200 })
      }
      return new Response(null, { status: 200 })
    })

    const account = await loadAccount(fetchMock, {
      cipher: flakyCipher,
      persistRetryDelaysMs: [0],
      pendingPersistRetryDelaysMs: [],
    })

    // First refresh rotates refresh-1 -> refresh-2, but encrypt() fails: must retain refresh-2 in
    // memory without downgrading account.json to plaintext.
    expect((await account.currentToken())?.token).toBe('access-2')
    const diskAfterFail = await readAccount(file, () => {})
    expect(diskAfterFail?.encrypted).toBe(true)
    expect(diskAfterFail?.token).toBe(Buffer.from('enc:refresh-1', 'utf8').toString('base64'))

    // Next refresh while encrypt is still failing must send refresh-2, not refresh-1.
    now += 400_000
    expect((await account.currentToken())?.token).toBe('access-3')
    expect(sentTokens).toEqual(['refresh-1', 'refresh-2'])

    // Once encryption recovers, flush() seals and writes encrypted refresh-3 to disk.
    failEncrypt = false
    await account.flush(5_000)
    const diskAfterFlush = await readAccount(file, () => {})
    expect(diskAfterFlush?.encrypted).toBe(true)
    expect(diskAfterFlush?.token).toBe(Buffer.from('enc:refresh-3', 'utf8').toString('base64'))

    // If encryption fails again on a later rotation and user signs out, signOut() revokes the
    // newest unsealed rotated token (refresh-4), not the older on-disk refresh-3.
    failEncrypt = true
    now += 400_000
    expect((await account.currentToken())?.token).toBe('access-4')
    await account.signOut()
    expect(revokedTokens).toEqual(['refresh-4'])
  })

  it('waits for an in-flight refresh and disk write in flush() even after stop()', async () => {
    const refreshGate = deferred<Response>()
    const refreshStarted = deferred<void>()
    const fetchMock = vi.fn<AccountFetch>(async (url) => {
      if (new URL(url).pathname === '/api/oauth/token') {
        refreshStarted.resolve()
        return refreshGate.promise
      }
      return new Response(null, { status: 200 })
    })

    const account = await loadAccount(fetchMock)
    const pendingRefresh = account.currentToken()
    await refreshStarted.promise

    account.stop()
    let flushed = false
    const flushPromise = account.flush(5_000).then(() => {
      flushed = true
    })
    await Promise.resolve()
    expect(flushed).toBe(false)

    refreshGate.resolve(
      json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 43_200 }),
    )
    await flushPromise
    await pendingRefresh
    expect(flushed).toBe(true)
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-2')
  })

  it('waits past 3s in default flush() for an in-flight refresh and persists the rotated token before relaunch (#8137)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)

    const usedTokens = new Set<string>()
    let seq = 1
    let delayFirstResponse = true
    const firstRefreshStarted = deferred<void>()
    const firstRefreshGate = deferred<Response>()

    const fetchMock = vi.fn<AccountFetch>(async (url, init) => {
      expect(new URL(url).pathname).toBe('/api/oauth/token')
      const token = new URLSearchParams(String(init.body)).get('refresh_token') ?? ''
      if (usedTokens.has(token)) {
        return json({ error: 'invalid_grant', reason: 'refresh_token_reused' }, 400)
      }
      // Server records rotation immediately, even if the proxy delays the HTTP response.
      usedTokens.add(token)
      seq++
      const response = json({
        access_token: `access-${seq}`,
        refresh_token: `refresh-${seq}`,
        expires_in: 43_200,
      })
      if (delayFirstResponse) {
        delayFirstResponse = false
        firstRefreshStarted.resolve()
        // Deliver the response 8s later (well past the 3s local flush bound, within 30s refresh timeout).
        setTimeout(() => firstRefreshGate.resolve(response), 8_000)
        return firstRefreshGate.promise
      }
      return response
    })

    const api = new AccountApi('https://www.kettu.sh', fetchMock, () => Date.now())
    let writeAttempts = 0
    const account = await loadAccount(fetchMock, {
      api,
      now: () => Date.now(),
      persistRetryDelaysMs: [0],
      pendingPersistRetryDelaysMs: [],
      writeAccount: async (path, stored) => {
        writeAttempts++
        // Fail the in-refresh write retries once so flush() also proves it drains pendingPersist.
        if (writeAttempts <= 2) {
          throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
        }
        await writeAccount(path, stored)
      },
    })

    const pendingRefresh = account.currentToken()
    await firstRefreshStarted.promise

    // User quits 1s into the slow refresh exchange.
    await vi.advanceTimersByTimeAsync(1_000)
    account.stop()
    let flushed = false
    const flushPromise = account.flush().then(() => {
      flushed = true
    })

    // Passing the old 3s shutdown timeout must NOT abandon the active refresh.
    await vi.advanceTimersByTimeAsync(DEFAULT_FLUSH_TIMEOUT_MS + 1_000)
    expect(flushed).toBe(false)
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-1')

    // At 8s total (3s more), the response arrives and flush() persists refresh-2 before resolving.
    await vi.advanceTimersByTimeAsync(3_000)
    await flushPromise
    expect((await pendingRefresh)?.token).toBe('access-2')
    expect(flushed).toBe(true)
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-2')

    // Relaunching after the server's 120s reuse grace window presents refresh-2 and stays signed in.
    await vi.advanceTimersByTimeAsync(200_000)
    const restarted = await loadAccount(fetchMock, {
      api,
      now: () => Date.now(),
    })
    expect((await restarted.currentToken())?.token).toBe('access-3')
    expect(restarted.status().state).toBe('signed-in')
    expect([...usedTokens]).toEqual(['refresh-1', 'refresh-2'])
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-3')
  })

  it('resolves idle shutdown flush() immediately without waiting and refuses new refreshes after stop() (#8137)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)

    const fetchMock = vi.fn<AccountFetch>(async () => {
      throw new Error('Unexpected network call during idle shutdown')
    })

    const account = await loadAccount(fetchMock, {
      api: new AccountApi('https://www.kettu.sh', fetchMock, () => Date.now()),
      now: () => Date.now(),
    })

    account.stop()
    await account.flush()

    expect(Date.now()).toBe(1_700_000_000_000)
    expect(vi.getTimerCount()).toBe(0)
    expect(await account.currentToken()).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(account.status().state).toBe('signed-in')
  })

  it('keeps the short default flush() bound for stuck persistence when no refresh is in flight (#8137)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)

    let hangWrites = false
    const writeGate = deferred<void>()
    const writeStarted = deferred<void>()
    const fetchMock = vi.fn<AccountFetch>(async () =>
      json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 43_200 }),
    )

    const account = await loadAccount(fetchMock, {
      api: new AccountApi('https://www.kettu.sh', fetchMock, () => Date.now()),
      now: () => Date.now(),
      persistRetryDelaysMs: [0],
      pendingPersistRetryDelaysMs: [],
      writeAccount: async (path, stored) => {
        if (hangWrites) {
          writeStarted.resolve()
          await writeGate.promise
          return
        }
        if (stored.token === 'refresh-2') {
          throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
        }
        await writeAccount(path, stored)
      },
    })

    // Finish the refresh first with a failed write so pendingPersist exists while no refresh runs.
    expect((await account.currentToken())?.token).toBe('access-2')
    hangWrites = true

    account.stop()
    let flushed = false
    const flushPromise = account.flush().then(() => {
      flushed = true
    })
    await writeStarted.promise

    await vi.advanceTimersByTimeAsync(DEFAULT_FLUSH_TIMEOUT_MS - 1)
    expect(flushed).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await flushPromise
    expect(flushed).toBe(true)

    // Release the hung write cleanly before afterEach removes the temp directory.
    writeGate.resolve()
    await account.flush(0)
  })

  it('bounds a hanging in-flight refresh in default flush() to its remaining refresh timeout plus persist margin (#8137)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)

    const refreshStarted = deferred<void>()
    const refreshGate = deferred<Response>()
    const fetchMock = vi.fn<AccountFetch>(async (url) => {
      expect(new URL(url).pathname).toBe('/api/oauth/token')
      refreshStarted.resolve()
      return refreshGate.promise
    })

    const account = await loadAccount(fetchMock, {
      api: new AccountApi('https://www.kettu.sh', fetchMock, () => Date.now()),
      now: () => Date.now(),
    })

    const pendingRefresh = account.currentToken()
    await refreshStarted.promise

    // 5s elapse before shutdown; remaining refresh budget is (30s - 5s) + 3s persist margin = 28s.
    await vi.advanceTimersByTimeAsync(5_000)
    account.stop()
    let flushed = false
    const flushPromise = account.flush().then(() => {
      flushed = true
    })

    const expectedBudgetMs = REFRESH_TIMEOUT_MS - 5_000 + DEFAULT_FLUSH_TIMEOUT_MS
    await vi.advanceTimersByTimeAsync(expectedBudgetMs - 1)
    expect(flushed).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await flushPromise
    expect(flushed).toBe(true)

    // Cleanly reject the still-pending mock fetch before afterEach tears down the temp folder.
    refreshGate.reject(new Error('test cleanup'))
    expect(await pendingRefresh).toBeNull()
  })

  it('computes default flush() remaining budget from the active retry attempt rather than the first failed attempt (#8137)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)

    let attempts = 0
    const firstAttemptStarted = deferred<void>()
    const secondAttemptStarted = deferred<void>()
    const secondAttemptGate = deferred<Response>()
    const fetchMock = vi.fn<AccountFetch>(async (url) => {
      expect(new URL(url).pathname).toBe('/api/oauth/token')
      attempts++
      if (attempts === 1) {
        firstAttemptStarted.resolve()
        return new Promise<Response>((resolve) => {
          setTimeout(() => resolve(json({ error: 'temporarily_unavailable' }, 503)), 10_000)
        })
      }
      secondAttemptStarted.resolve()
      return secondAttemptGate.promise
    })

    const account = await loadAccount(fetchMock, {
      api: new AccountApi('https://www.kettu.sh', fetchMock, () => Date.now()),
      now: () => Date.now(),
      refreshRetryDelaysMs: [2_000],
    })

    const pendingRefresh = account.currentToken()
    await firstAttemptStarted.promise
    // Attempt 1 fails at 10s; backoff waits 2s; attempt 2 starts at 12s.
    await vi.advanceTimersByTimeAsync(10_000)
    await vi.advanceTimersByTimeAsync(2_000)
    await secondAttemptStarted.promise

    // Quit at 15s (3s into attempt 2): budget must cover attempt 2's full 30s timeout (until 42s + 3s).
    await vi.advanceTimersByTimeAsync(3_000)
    account.stop()
    let flushed = false
    const flushPromise = account.flush().then(() => {
      flushed = true
    })

    // At 35s total (20s into attempt 2, past 33s from attempt 1), flush() must still be waiting.
    await vi.advanceTimersByTimeAsync(20_000)
    expect(flushed).toBe(false)

    secondAttemptGate.resolve(
      json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 43_200 }),
    )
    await flushPromise
    expect((await pendingRefresh)?.token).toBe('access-2')
    expect(flushed).toBe(true)
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-2')
  })

  it('does not dispatch a new HTTP refresh when stop() arrives before the network request starts (#8137)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)

    const decryptStarted = deferred<void>()
    const decryptGate = deferred<string>()
    const slowCipher: IdentityCipher = {
      available: async () => true,
      encrypt: async (text) => Buffer.from(text, 'utf8'),
      decrypt: async () => {
        decryptStarted.resolve()
        return { result: await decryptGate.promise, shouldReEncrypt: false }
      },
      plainText: () => false,
    }
    await writeAccount(file, {
      profile: { id: 'acct-1', email: 'me@example.com', name: 'Me', avatarUrl: null },
      subscription: 'active',
      token: Buffer.from('refresh-1', 'utf8').toString('base64'),
      encrypted: true,
      plainText: false,
    })

    const fetchMock = vi.fn<AccountFetch>(async () => {
      throw new Error('Refresh HTTP call must not start after stop()')
    })

    const account = await loadAccount(fetchMock, {
      api: new AccountApi('https://www.kettu.sh', fetchMock, () => Date.now()),
      cipher: slowCipher,
      now: () => Date.now(),
    })

    const pendingRefresh = account.currentToken()
    await decryptStarted.promise

    // Stop while decrypting the local token, before /api/oauth/token is ever sent.
    account.stop()
    let flushed = false
    const flushPromise = account.flush().then(() => {
      flushed = true
    })

    // Since no HTTP refresh started, a hung decrypt still honors the short 3s default bound.
    await vi.advanceTimersByTimeAsync(DEFAULT_FLUSH_TIMEOUT_MS - 1)
    expect(flushed).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await flushPromise
    expect(flushed).toBe(true)

    // Once decrypt eventually resolves, refresh aborts cleanly without sending an HTTP request.
    decryptGate.resolve('refresh-1')
    expect(await pendingRefresh).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(account.status().state).toBe('signed-in')
  })

  it('persists and restores the last passive sign-out reason across restarts and clears it on sign-in or manual sign-out', async () => {
    const reasonChanges: Array<string | null> = []
    const fetchMock = vi.fn<AccountFetch>(async () =>
      json(
        {
          error: 'invalid_grant',
          error_description: 'Used twice.',
          reason: 'refresh_token_reused',
        },
        400,
      ),
    )

    const account = await loadAccount(fetchMock, {
      onSignedOutReasonChanged: (reason) => reasonChanges.push(reason),
    })

    expect(await account.currentToken()).toBeNull()
    expect(account.status()).toMatchObject({ state: 'signed-out', reason: 'reused' })
    expect(reasonChanges).toEqual(['reused'])

    // Simulate restarting the app with the persisted reason and no account.json on disk.
    const restarted = await Account.load({
      file,
      api: new AccountApi('https://www.kettu.sh', fetchMock, () => now),
      cipher: plainCipher,
      clientInfo: async () => ({
        kind: 'desktop',
        name: 'MacBook',
        os: 'macOS',
        arch: 'arm64',
        version: '0.1.0',
      }),
      locale: () => 'en',
      openBrowser: async () => {},
      bringToFront: () => {},
      avatar: async () => null,
      failureText: () => 'Sign-in failed',
      cloud: () => true,
      changed: () => {},
      log: silent,
      now: () => now,
      initialSignedOutReason: 'reused',
      onSignedOutReasonChanged: (reason) => reasonChanges.push(reason),
    })

    expect(restarted.status()).toMatchObject({ state: 'signed-out', reason: 'reused' })

    // Reloading a fresh sign-in clears the persisted sign-out reason.
    await seedStored('refresh-new')
    await restarted.reload()
    expect(restarted.status().state).toBe('signed-in')
    expect(reasonChanges).toEqual(['reused', null])
  })

  /** Signs in to a second account, `acct-2`, through a loopback that already has its code. */
  const secondSignIn = () => {
    const done = deferred<void>()
    const overrides: Partial<Parameters<typeof Account.load>[0]> = {
      bringToFront: () => done.resolve(),
      listenLoopback: async () => ({
        redirectUri: 'http://127.0.0.1:1/callback',
        result: Promise.resolve({ kind: 'code' as const, code: 'code-b' }),
        listening: false,
        closed: Promise.resolve(),
        answer: () => {},
        close: () => {},
      }),
    }
    const signIn = async (account: Account): Promise<void> => {
      await account.signIn()
      await done.promise
      expect(account.signedIn()?.id).toBe('acct-2')
    }
    return { overrides, signIn }
  }

  const meOf = (id: string, name: string): Response =>
    json({
      account: { id, email: `${id}@example.com`, name, avatarUrl: null },
      subscription: { status: 'active' },
    })

  it('signs out at once and drops a profile read that comes back meanwhile (#9009)', async () => {
    const me = deferred<Response>()
    const meSent = deferred<void>()
    const revoke = deferred<Response>()
    const revokeSent = deferred<void>()
    const account = await loadAccount(async (url) => {
      switch (new URL(url).pathname) {
        case '/api/oauth/token':
          return json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 })
        case '/api/v1/me':
          meSent.resolve()
          return me.promise
        case '/api/oauth/revoke':
          revokeSent.resolve()
          return revoke.promise
        default:
          return new Response(null, { status: 200 })
      }
    })

    const checking = account.check()
    await meSent.promise
    const signingOut = account.signOut()
    await revokeSent.promise
    me.resolve(meOf('acct-1', 'Renamed'))
    expect((await checking).state).toBe('signed-out')

    revoke.resolve(new Response(null, { status: 200 }))
    expect((await signingOut).state).toBe('signed-out')
    expect(await readAccount(file, () => {})).toBeNull()
  })

  it('keeps an account signed in while the sign-out of the previous one was still out (#9009)', async () => {
    const me = deferred<Response>()
    const meSent = deferred<void>()
    const revoke = deferred<Response>()
    const revokeSent = deferred<void>()
    const { overrides, signIn } = secondSignIn()
    const account = await loadAccount(async (url, init) => {
      switch (new URL(url).pathname) {
        case '/api/oauth/token':
          return String(init.body).includes('code-b')
            ? json({ access_token: 'access-b', refresh_token: 'refresh-b', expires_in: 3600 })
            : json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 })
        case '/api/v1/me':
          if (new Headers(init.headers).get('authorization') === 'Bearer access-b') {
            return meOf('acct-2', 'Second')
          }
          meSent.resolve()
          return me.promise
        case '/api/oauth/revoke':
          revokeSent.resolve()
          return revoke.promise
        default:
          return new Response(null, { status: 200 })
      }
    }, overrides)

    const checking = account.check()
    await meSent.promise
    const signingOut = account.signOut()
    await revokeSent.promise
    me.resolve(json({ error: 'account_disabled' }, 403))
    expect((await checking).state).toBe('signed-out')
    await signIn(account)

    revoke.resolve(new Response(null, { status: 200 }))
    expect(await signingOut).toMatchObject({ state: 'signed-in', account: { id: 'acct-2' } })
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-b')
  })

  it.each([
    ['success', () => meOf('acct-1', 'Late')],
    ['account_disabled', () => json({ error: 'account_disabled' }, 403)],
    ['proxy failure', () => new Error('net::ERR_PROXY_CONNECTION_FAILED')],
  ])('drops a late %s of the previous account check (#9010)', async (_name, late) => {
    const me = deferred<Response>()
    const meSent = deferred<void>()
    const { overrides, signIn } = secondSignIn()
    const account = await loadAccount(async (url, init) => {
      switch (new URL(url).pathname) {
        case '/api/oauth/token':
          return String(init.body).includes('code-b')
            ? json({ access_token: 'access-b', refresh_token: 'refresh-b', expires_in: 3600 })
            : json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 })
        case '/api/v1/me':
          if (new Headers(init.headers).get('authorization') === 'Bearer access-b') {
            return meOf('acct-2', 'Second')
          }
          meSent.resolve()
          return me.promise
        default:
          return new Response(null, { status: 200 })
      }
    }, overrides)

    const checking = account.check()
    await meSent.promise
    expect((await account.signOut()).state).toBe('signed-out')
    await signIn(account)
    const before = account.status()

    const answer = late()
    if (answer instanceof Error) me.reject(answer)
    else me.resolve(answer)
    expect(await checking).toEqual(before)
    expect(account.status()).toEqual(before)
    expect(before).not.toHaveProperty('refreshProblem')
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-b')
  })

  it('drops a late refresh refusal of the previous account in every caller (#9010)', async () => {
    const me = deferred<Response>()
    const meSent = deferred<void>()
    const refresh = deferred<Response>()
    const refreshSent = deferred<void>()
    let refreshes = 0
    const { overrides, signIn } = secondSignIn()
    const account = await loadAccount(async (url, init) => {
      switch (new URL(url).pathname) {
        case '/api/oauth/token':
          if (String(init.body).includes('code-b')) {
            return json({ access_token: 'access-b', refresh_token: 'refresh-b', expires_in: 3600 })
          }
          if (++refreshes === 1) {
            return json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 })
          }
          refreshSent.resolve()
          return refresh.promise
        case '/api/v1/me':
          if (new Headers(init.headers).get('authorization') === 'Bearer access-b') {
            return meOf('acct-2', 'Second')
          }
          meSent.resolve()
          return me.promise
        default:
          return new Response(null, { status: 200 })
      }
    }, overrides)

    // The check ends the first sign-in while a refresh of its token is still out.
    const checking = account.check()
    await meSent.promise
    const token = account.currentToken('access-2')
    await refreshSent.promise
    const clients = account.clients().catch((error: unknown) => error)
    const report = account.submitReport({} as Parameters<Account['submitReport']>[0])
    me.resolve(json({ error: 'account_disabled' }, 403))
    expect((await checking).state).toBe('signed-out')
    await signIn(account)
    // The new account's own request does not wait for that refresh.
    const joined = account.currentToken()
    const before = account.status()

    expect((await joined)?.token).toBe('access-b')
    refresh.resolve(json({ error: 'invalid_grant' }, 400))
    expect(await token).toBeNull()
    expect(await clients).toBeInstanceOf(Error)
    expect((await report).ok).toBe(false)
    expect(account.status()).toEqual(before)
    expect((await account.currentToken())?.token).toBe('access-b')
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-b')
  })

  const revokedGrant = (): Response =>
    json({ error: 'invalid_grant', reason: 'signed_out_from_account_page' }, 400)

  it('shows only signed out when the revocation makes requests still out fail (#9102)', async () => {
    const refresh = deferred<Response>()
    const refreshSent = deferred<void>()
    const revoke = deferred<Response>()
    const revoked: (string | null)[] = []
    const reasons: unknown[] = []
    const account = await loadAccount(
      async (url, init) => {
        switch (new URL(url).pathname) {
          case '/api/oauth/token':
            refreshSent.resolve()
            return refresh.promise
          case '/api/oauth/revoke':
            revoked.push(new URLSearchParams(String(init.body)).get('token'))
            return revoke.promise
          default:
            return new Response(null, { status: 200 })
        }
      },
      { onSignedOutReasonChanged: (reason) => reasons.push(reason) },
    )

    const requests = [account.check(), account.currentToken(), account.clients()].map((request) =>
      request.catch((error: unknown) => error),
    )
    await refreshSent.promise
    const signingOut = account.signOut()
    const signedOut = { state: 'signed-out', reason: null, failure: null }
    expect(account.status()).toEqual(signedOut)
    await vi.waitFor(() => expect(revoked).toEqual(['refresh-1']))

    refresh.resolve(revokedGrant())
    const [checked, token, clients] = await Promise.all(requests)
    expect(checked).toEqual(signedOut)
    expect(token).toBeNull()
    expect(clients).toBeInstanceOf(NotSignedIn)
    expect(await account.currentToken()).toBeNull()

    revoke.resolve(new Response(null, { status: 200 }))
    expect(await signingOut).toEqual(signedOut)
    expect(statuses).toEqual([signedOut])
    expect(reasons).toEqual([null])
    expect(await readAccount(file, () => {})).toBeNull()
  })

  it('is signed out, on disk too, while the revocation never answers (#9102)', async () => {
    const warnings: string[] = []
    const revoke = deferred<Response>()
    const revokeSent = deferred<void>()
    const account = await loadAccount(
      async (url) => {
        if (new URL(url).pathname !== '/api/oauth/revoke') throw new Error(`unexpected ${url}`)
        revokeSent.resolve()
        return revoke.promise
      },
      { log: { ...silent, warn: (message: string) => void warnings.push(message) } },
    )

    const signingOut = account.signOut()
    await revokeSent.promise
    await account.flush()
    expect(await readAccount(file, () => {})).toBeNull()
    await account.reload()
    expect(account.status()).toEqual({ state: 'signed-out', reason: null, failure: null })

    revoke.reject(new TypeError('fetch failed'))
    expect((await signingOut).state).toBe('signed-out')
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('could not sign out at the account service')
    expect(warnings[0]).not.toContain('refresh-1')
  })

  it.each([
    ['refused', revokedGrant],
    [
      'successful',
      () => json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }),
    ],
  ])('keeps a new sign-in from a late %s refresh of the last one (#9102)', async (kind, late) => {
    const refresh = deferred<Response>()
    const refreshSent = deferred<void>()
    const revoke = deferred<Response>()
    const revoked: (string | null)[] = []
    const { overrides, signIn } = secondSignIn()
    const account = await loadAccount(async (url, init) => {
      switch (new URL(url).pathname) {
        case '/api/oauth/token':
          if (String(init.body).includes('code-b')) {
            return json({ access_token: 'access-b', refresh_token: 'refresh-b', expires_in: 3600 })
          }
          refreshSent.resolve()
          return refresh.promise
        case '/api/v1/me':
          return meOf('acct-2', 'Second')
        case '/api/oauth/revoke':
          revoked.push(new URLSearchParams(String(init.body)).get('token'))
          return revoke.promise
        default:
          return new Response(null, { status: 200 })
      }
    }, overrides)

    const call = vi.fn(async (token: string) => token)
    const request = account.withAccessToken(call, () => false).catch((error: unknown) => error)
    await refreshSent.promise
    const signingOut = account.signOut()
    await signIn(account)
    expect((await account.currentToken())?.token).toBe('access-b')
    const before = account.status()

    refresh.resolve(late())
    expect(await request).toBeInstanceOf(NotSignedIn)
    expect(call).not.toHaveBeenCalled()
    revoke.resolve(new Response(null, { status: 200 }))
    expect(await signingOut).toEqual(before)
    expect(account.status()).toEqual(before)
    expect((await account.currentToken())?.token).toBe('access-b')
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-b')
    // The token that refresh brought back is of an ended sign-in, so it is ended too.
    expect(revoked).toEqual(kind === 'successful' ? ['refresh-1', 'refresh-2'] : ['refresh-1'])
  })

  it('waits past 35s for a live cross-process refresh lock and reloads rotated credentials after release (#12287)', async () => {
    const lockPath = `${file}.refresh.lock`
    const otherPid = process.pid + 40_000
    await mkdir(join(dir, 'remote'), { recursive: true })
    await writeFile(
      lockPath,
      JSON.stringify({
        pid: otherPid,
        owner: 'daemon-process',
        createdAt: now,
        updatedAt: now,
      }),
      'utf8',
    )

    const tokensSent: string[] = []
    const fetchMock = vi.fn<AccountFetch>(async (url, init) => {
      if (new URL(url).pathname === '/api/oauth/token') {
        const params = new URLSearchParams(String(init.body))
        tokensSent.push(params.get('refresh_token') ?? '')
        return json({ access_token: 'access-3', refresh_token: 'refresh-3', expires_in: 3600 })
      }
      return new Response(null, { status: 200 })
    })

    const account = await loadAccount(fetchMock, {
      api: new AccountApi('https://www.kettu.sh', fetchMock, () => now),
      now: () => now,
      refreshLock: {
        retryMs: 10,
        isPidRunning: (pid) => pid === otherPid,
      },
    })

    const pending = account.currentToken()
    await new Promise((resolve) => setTimeout(resolve, 30))

    // Past the old 35s timeout: desktop must still be waiting and must not spend refresh-1.
    now += 45_000
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(tokensSent).toEqual([])

    // The other process finishes rotating refresh-1 -> refresh-2 on disk and releases the lock.
    await seedStored('refresh-2')
    await rm(lockPath, { force: true })

    const token = await pending
    expect(token?.token).toBe('access-3')
    expect(tokensSent).toEqual(['refresh-2'])
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-3')
  })

  it('fails closed without double-spending or signing out when a live cross-process lock times out (#12287)', async () => {
    const lockPath = `${file}.refresh.lock`
    const otherPid = process.pid + 40_001
    await mkdir(join(dir, 'remote'), { recursive: true })
    await writeFile(
      lockPath,
      JSON.stringify({
        pid: otherPid,
        owner: 'slow-daemon',
        createdAt: now,
        updatedAt: now,
      }),
      'utf8',
    )

    const fetchMock = vi.fn<AccountFetch>(async () => {
      throw new Error('Refresh HTTP call must never run without acquiring the refresh lock')
    })

    const account = await loadAccount(fetchMock, {
      api: new AccountApi('https://www.kettu.sh', fetchMock, () => now),
      now: () => now,
      refreshLock: {
        waitMs: 5_000,
        retryMs: 10,
        isPidRunning: (pid) => pid === otherPid,
      },
    })

    const pending = account.currentToken()
    await new Promise((resolve) => setTimeout(resolve, 30))
    now += 6_000

    expect(await pending).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(account.status().state).toBe('signed-in')
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-1')
  })
})
