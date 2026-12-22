import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AccountNetworkError,
  AccountServiceError,
  WEB_CLIENT,
  type Me,
  type TokenSet,
} from '@shared/account-api'
import { CALLBACK_PATH, challengeOf, HostedAccount, type AccountEnv } from './account'

const ORIGIN = 'https://app.kettu.sh'
const SITE = 'https://www.kettu.sh'

const ME: Me = {
  account: { id: 'acct_1', email: 'ada@example.com', name: 'Ada', avatarUrl: '/api/v1/avatars/a' },
  subscription: 'none',
  plan: null,
  usage: null,
  points: null,
}

interface Shared {
  record: unknown
  /** The tabs' one lock, a chain of what holds it. */
  held: Promise<unknown>
  /** What each tab does when another one says the sign-in changed. */
  told?: Map<object, () => void>
}

/** The kept record, as every tab of the browser sees it. */
function recordOf(shared: Shared): AccountEnv['record'] {
  const put = async (value: unknown): Promise<void> => {
    shared.record = structuredClone(value)
  }
  return {
    get: async () => shared.record,
    put,
    replace: async (value) => {
      if (shared.record === undefined) return false
      await put(value)
      return true
    },
    remove: async () => {
      const kept = shared.record
      shared.record = undefined
      return kept
    },
  }
}

function tab(
  shared: Shared,
  api: AccountEnv['api'],
  at: string,
): { account: HostedAccount; session: Map<string, string>; assigned: string[] } {
  const session = new Map<string, string>()
  const assigned: string[] = []
  const url = new URL(at, ORIGIN)
  const env: AccountEnv = {
    api,
    record: recordOf(shared),
    session: {
      getItem: (key) => session.get(key) ?? null,
      setItem: (key, value) => void session.set(key, value),
      removeItem: (key) => void session.delete(key),
    },
    lock: (work) => {
      const run = shared.held.then(work, work)
      shared.held = run.catch(() => undefined)
      return run
    },
    page: {
      origin: ORIGIN,
      pathname: url.pathname,
      href: url.href,
      assign: (to) => assigned.push(to),
    },
    broadcast: () => {
      for (const [other, listener] of shared.told ?? []) if (other !== env) listener()
    },
    changed: (listener) => void shared.told?.set(env, listener),
  }
  const account = new HostedAccount({
    accountUrl: SITE,
    client: { name: 'Safari · iPhone', os: 'iPhone', version: '1.0.0' },
    locale: () => 'en',
    env,
  })
  return { account, session, assigned }
}

function tokens(n: number): TokenSet {
  return { accessToken: `a${n}`, refreshToken: `r${n}`, accessExpiresAt: Date.now() + 3_600_000 }
}

function api(overrides: Partial<AccountEnv['api']> = {}): AccountEnv['api'] {
  return {
    exchangeCode: vi.fn(async () => tokens(1)),
    refresh: vi.fn(async () => tokens(2)),
    revoke: vi.fn(async () => {}),
    me: vi.fn(async () => ME),
    ...overrides,
  }
}

const SIGNED_IN = {
  refreshToken: 'r1',
  profile: { id: 'acct_1', email: 'ada@example.com', name: 'Ada', avatarUrl: null },
  subscription: 'none',
  plan: null,
  usage: null,
}

describe('PKCE', () => {
  it('derives the S256 challenge of RFC 7636', async () => {
    expect(await challengeOf('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    )
  })
})

describe('HostedAccount sign-in', () => {
  it('sends the browser to the app sign-in page as kettu-web, with the challenge of what it keeps', async () => {
    const shared: Shared = { record: undefined, held: Promise.resolve() }
    const { account, session, assigned } = tab(shared, api(), '/pair')
    await account.load()
    await account.signIn('/pair#code')
    const url = new URL(assigned[0]!)
    expect(`${url.origin}${url.pathname}`).toBe(`${SITE}/signin/app/`)
    const pending = JSON.parse([...session.values()][0]!) as Record<string, string>
    expect(pending.back).toBe('/pair#code')
    expect(url.searchParams.get('client_id')).toBe(WEB_CLIENT)
    expect(url.searchParams.get('redirect_uri')).toBe(`${ORIGIN}${CALLBACK_PATH}`)
    expect(url.searchParams.get('state')).toBe(pending.state)
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('code_challenge')).toBe(await challengeOf(pending.verifier!))
    expect(JSON.parse(url.searchParams.get('client_info')!)).toMatchObject({ kind: 'web' })
  })

  it('never sends the browser back to another site', async () => {
    const shared: Shared = { record: undefined, held: Promise.resolve() }
    const { account, session } = tab(shared, api(), '/')
    await account.signIn('//evil.example/x')
    expect(JSON.parse([...session.values()][0]!).back).toBe('/')
  })

  it('takes the code only with the state it sent, and keeps the refresh token', async () => {
    const shared: Shared = { record: undefined, held: Promise.resolve() }
    const service = api()
    const first = tab(shared, service, '/')
    await first.account.signIn('/pair#code')
    const pending = JSON.parse([...first.session.values()][0]!) as Record<string, string>

    const forged = tab(shared, service, `${CALLBACK_PATH}?code=c1&state=other`)
    for (const [key, value] of first.session) forged.session.set(key, value)
    await forged.account.load()
    expect(service.exchangeCode).not.toHaveBeenCalled()
    expect(forged.account.status().state).toBe('signed-out')

    const back = tab(shared, service, `${CALLBACK_PATH}?code=c1&state=${pending.state}`)
    for (const [key, value] of first.session) back.session.set(key, value)
    expect(await back.account.load()).toBe('/pair#code')
    expect(service.exchangeCode).toHaveBeenCalledWith({
      code: 'c1',
      redirectUri: `${ORIGIN}${CALLBACK_PATH}`,
      verifier: pending.verifier,
      clientId: WEB_CLIENT,
    })
    expect(back.account.status()).toMatchObject({
      state: 'signed-in',
      account: { email: 'ada@example.com', avatar: `${SITE}/api/v1/avatars/a` },
    })
    expect(shared.record).toMatchObject({ refreshToken: 'r1' })
    // The code is spent with its state.
    expect(back.session.size).toBe(0)
  })

  it('reads a devices-full stop on the website as that failure', async () => {
    const shared: Shared = { record: undefined, held: Promise.resolve() }
    const first = tab(shared, api(), '/')
    await first.account.signIn('/')
    const pending = JSON.parse([...first.session.values()][0]!) as Record<string, string>
    const back = tab(shared, api(), `${CALLBACK_PATH}?error=device_limit&state=${pending.state}`)
    for (const [key, value] of first.session) back.session.set(key, value)
    await back.account.load()
    expect(back.account.status()).toMatchObject({
      state: 'signed-out',
      failure: 'device-limit',
      devicesUrl: `${SITE}/account/devices/`,
    })
  })
})

describe('HostedAccount refresh', () => {
  it('lets two tabs refresh in turn, never with the same refresh token twice', async () => {
    const shared: Shared = { record: structuredClone(SIGNED_IN), held: Promise.resolve() }
    const used = new Set<string>()
    let n = 1
    const refresh = vi.fn(async (_client: string, token: string) => {
      if (used.has(token))
        throw new AccountServiceError('invalid_grant', 'reused', 400, 'refresh_token_reused')
      used.add(token)
      // The answer takes a moment, so a tab that did not wait would read the old token meanwhile.
      await new Promise((resolve) => setTimeout(resolve, 5))
      return tokens(++n)
    })
    const one = tab(shared, api({ refresh }), '/')
    const two = tab(shared, api({ refresh }), '/')
    await Promise.all([one.account.load(), two.account.load()])
    const [a, b] = await Promise.all([one.account.accessToken(), two.account.accessToken()])
    expect([a, b].sort()).toEqual(['a2', 'a3'])
    expect(refresh.mock.calls.map(([, token]) => token)).toEqual(['r1', 'r2'])
    expect(shared.record).toMatchObject({ refreshToken: 'r3' })
    expect(one.account.status().state).toBe('signed-in')
    expect(two.account.status().state).toBe('signed-in')
  })

  it('signs out with the reason when the service ended the sign-in', async () => {
    const shared: Shared = { record: structuredClone(SIGNED_IN), held: Promise.resolve() }
    const refresh = vi.fn(async () => {
      throw new AccountServiceError('invalid_grant', 'ended', 400, 'signed_out_from_account_page')
    })
    const { account } = tab(shared, api({ refresh }), '/')
    await account.load()
    expect(await account.accessToken()).toBeNull()
    expect(account.status()).toMatchObject({ state: 'signed-out', reason: 'account-page' })
    expect(shared.record).toBeUndefined()
  })

  it('learns from a refused access token that the sign-in was ended, and why', async () => {
    const shared: Shared = { record: structuredClone(SIGNED_IN), held: Promise.resolve() }
    let refreshed = 0
    const service = api({
      me: vi.fn(async () => {
        throw new AccountServiceError('unauthorized', 'revoked', 401)
      }),
      refresh: vi.fn(async () => {
        if (refreshed++ === 0) return tokens(2)
        throw new AccountServiceError('invalid_grant', 'ended', 400, 'signed_out_from_account_page')
      }),
    })
    const { account } = tab(shared, service, '/')
    await account.load()
    expect(await account.check()).toMatchObject({ state: 'signed-out', reason: 'account-page' })
    expect(shared.record).toBeUndefined()
  })

  it('keeps the sign-in when the service cannot be reached', async () => {
    const shared: Shared = { record: structuredClone(SIGNED_IN), held: Promise.resolve() }
    const refresh = vi.fn(async () => {
      throw new Error('offline')
    })
    const { account } = tab(shared, api({ refresh }), '/')
    await account.load()
    expect(await account.accessToken()).toBeNull()
    expect(account.status().state).toBe('signed-in')
    expect(shared.record).toMatchObject({ refreshToken: 'r1' })
  })

  it('revokes the newest refresh token on sign-out', async () => {
    const shared: Shared = { record: structuredClone(SIGNED_IN), held: Promise.resolve() }
    const service = api()
    const one = tab(shared, service, '/')
    await one.account.load()
    // Another tab refreshed meanwhile.
    shared.record = { ...SIGNED_IN, refreshToken: 'r9' }
    await one.account.signOut()
    expect(service.revoke).toHaveBeenCalledWith(WEB_CLIENT, 'r9')
    expect(shared.record).toBeUndefined()
  })

  it('deduplicates concurrent refreshes in the same tab even without Web Locks', async () => {
    const shared: Shared = { record: structuredClone(SIGNED_IN), held: Promise.resolve() }
    const refresh = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      return tokens(2)
    })
    const url = new URL('/', ORIGIN)
    const account = new HostedAccount({
      accountUrl: SITE,
      client: { name: 'Safari', os: 'iPhone', version: '1.0.0' },
      locale: () => 'en',
      env: {
        api: api({ refresh }),
        record: recordOf(shared),
        session: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        // Simulate an environment without navigator.locks.
        lock: (work) => work(),
        page: { origin: ORIGIN, pathname: url.pathname, href: url.href, assign: () => {} },
        broadcast: () => {},
        changed: () => {},
      },
    })
    await account.load()
    const [a, b] = await Promise.all([account.accessToken(), account.accessToken()])
    expect(a).toBe('a2')
    expect(b).toBe('a2')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(shared.record).toMatchObject({ refreshToken: 'r2' })
  })

  it('persists the rotated refresh token to storage before serving concurrent callers', async () => {
    let putResolve!: () => void
    const putGate = new Promise<void>((resolve) => {
      putResolve = resolve
    })
    let putStarted = false
    const shared: Shared = { record: structuredClone(SIGNED_IN), held: Promise.resolve() }
    const refresh = vi.fn(async () => tokens(2))
    const url = new URL('/', ORIGIN)
    const account = new HostedAccount({
      accountUrl: SITE,
      client: { name: 'Safari', os: 'iPhone', version: '1.0.0' },
      locale: () => 'en',
      env: {
        api: api({ refresh }),
        record: {
          ...recordOf(shared),
          replace: async (value) => {
            putStarted = true
            await putGate
            return recordOf(shared).replace(value)
          },
        },
        session: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        lock: (work) => work(),
        page: { origin: ORIGIN, pathname: url.pathname, href: url.href, assign: () => {} },
        broadcast: () => {},
        changed: () => {},
      },
    })
    await account.load()

    const first = account.accessToken()
    await vi.waitFor(() => {
      expect(putStarted).toBe(true)
    })

    let secondResolved = false
    const second = account.accessToken().then((value) => {
      secondResolved = true
      return value
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(secondResolved).toBe(false)

    putResolve()
    const [a, b] = await Promise.all([first, second])
    expect(a).toBe('a2')
    expect(b).toBe('a2')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(shared.record).toMatchObject({ refreshToken: 'r2' })
  })

  it('retries transient timeouts promptly and preserves sign-in on 5xx errors', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)

    const shared: Shared = { record: structuredClone(SIGNED_IN), held: Promise.resolve() }
    let attempts = 0
    const refresh = vi.fn(async () => {
      attempts++
      if (attempts === 1) throw new AccountNetworkError('timeout')
      return tokens(2)
    })
    const { account } = tab(shared, api({ refresh }), '/')
    await account.load()

    const pending = account.accessToken()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await pending).toBe('a2')
    expect(attempts).toBe(2)
    expect(shared.record).toMatchObject({ refreshToken: 'r2' })

    // 5xx responses must never sign the user out.
    const serverErrorShared: Shared = {
      record: structuredClone(SIGNED_IN),
      held: Promise.resolve(),
    }
    const serverFail = vi.fn(async () => {
      throw new AccountServiceError('server_error', '503', 503)
    })
    const failing = tab(serverErrorShared, api({ refresh: serverFail }), '/')
    await failing.account.load()
    const failPending = failing.account.accessToken()
    await vi.advanceTimersByTimeAsync(17_000)
    expect(await failPending).toBeNull()
    expect(failing.account.status().state).toBe('signed-in')
    expect(serverErrorShared.record).toMatchObject({ refreshToken: 'r1' })
  })

  it('preserves a refresh token rotated by another tab while check() is reading /api/v1/me', async () => {
    const shared: Shared = { record: structuredClone(SIGNED_IN), held: Promise.resolve() }
    let resolveMe!: (me: Me) => void
    const meGate = new Promise<Me>((resolve) => {
      resolveMe = resolve
    })
    const service = api({
      refresh: vi.fn(async () => tokens(2)),
      me: vi.fn(async () => meGate),
    })
    const { account } = tab(shared, service, '/')
    await account.load()

    const checkPromise = account.check()
    await vi.waitFor(() => {
      expect(service.me).toHaveBeenCalledTimes(1)
    })

    // Another tab rotates the refresh token in storage while /api/v1/me is still in flight.
    shared.record = { ...SIGNED_IN, refreshToken: 'r9' }

    resolveMe({ ...ME, account: { ...ME.account, name: 'Ada Updated' } })
    await checkPromise

    expect(shared.record).toMatchObject({
      refreshToken: 'r9',
      profile: { name: 'Ada Updated' },
    })
  })

  it('retains rotated tokens in memory on storage write failure and flushes without clobbering newer tab tokens (#8095)', async () => {
    let now = 1_700_000_000_000
    let failPut = true
    const shared: Shared = { record: structuredClone(SIGNED_IN), held: Promise.resolve() }
    const sentTokens: string[] = []
    const used = new Set<string>()
    let n = 1
    const refresh = vi.fn(async (_client: string, token: string) => {
      sentTokens.push(token)
      if (used.has(token)) {
        throw new AccountServiceError('invalid_grant', 'reused', 400, 'refresh_token_reused')
      }
      used.add(token)
      n++
      return { accessToken: `a${n}`, refreshToken: `r${n}`, accessExpiresAt: now + 300_000 }
    })

    const url = new URL('/', ORIGIN)
    const account = new HostedAccount({
      accountUrl: SITE,
      client: { name: 'Safari', os: 'iPhone', version: '1.0.0' },
      locale: () => 'en',
      now: () => now,
      env: {
        api: api({ refresh }),
        record: {
          ...recordOf(shared),
          replace: async (value) => {
            if (failPut) throw new Error('QuotaExceededError')
            return recordOf(shared).replace(value)
          },
        },
        session: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        lock: (work) => {
          const run = shared.held.then(work, work)
          shared.held = run.catch(() => undefined)
          return run
        },
        page: { origin: ORIGIN, pathname: url.pathname, href: url.href, assign: () => {} },
        broadcast: () => {},
        changed: () => {},
      },
    })
    await account.load()

    // Initial rotation fails storage put: access token is still usable and r2 is retained in memory.
    expect(await account.accessToken()).toBe('a2')
    expect(shared.record).toMatchObject({ refreshToken: 'r1' })

    // Next refresh past expiry must send r2 (never reusing r1).
    now += 400_000
    expect(await account.accessToken()).toBe('a3')
    expect(sentTokens).toEqual(['r1', 'r2'])
    expect(shared.record).toMatchObject({ refreshToken: 'r1' })

    // Once storage recovers, a cached accessToken() call flushes r3 without re-refreshing.
    failPut = false
    expect(await account.accessToken()).toBe('a3')
    expect(sentTokens).toEqual(['r1', 'r2'])
    expect(shared.record).toMatchObject({ refreshToken: 'r3' })

    // If another tab writes a newer token r9 while a pending write waits, flushing adopts r9.
    failPut = true
    now += 400_000
    expect(await account.accessToken()).toBe('a4')
    shared.record = { ...structuredClone(SIGNED_IN), refreshToken: 'r9' }
    failPut = false
    expect(await account.accessToken()).toBe('a4')
    expect(shared.record).toMatchObject({ refreshToken: 'r9' })
    now += 400_000
    expect(await account.accessToken()).toBe('a5')
    expect(sentTokens).toEqual(['r1', 'r2', 'r3', 'r9'])
    expect(shared.record).toMatchObject({ refreshToken: 'r5' })
  })
})

describe('HostedAccount relayGroups hydration and persistence', () => {
  async function signInWithMe(shared: Shared, me: Me): Promise<HostedAccount> {
    const service = api({ me: vi.fn(async () => me) })
    const first = tab(shared, service, '/')
    await first.account.signIn('/')
    const pending = JSON.parse([...first.session.values()][0]!) as Record<string, string>
    const back = tab(shared, service, `${CALLBACK_PATH}?code=c1&state=${pending.state}`)
    for (const [key, value] of first.session) back.session.set(key, value)
    await back.account.load()
    return back.account
  }

  it('persists and exposes community and official/Pro relayGroups from /api/v1/me across reloads', async () => {
    // Free / community-only account
    const freeShared: Shared = { record: undefined, held: Promise.resolve() }
    const freeAccount = await signInWithMe(freeShared, { ...ME, relayGroups: ['community'] })
    expect(freeAccount.status()).toMatchObject({
      state: 'signed-in',
      relayGroups: ['community'],
    })
    expect(freeShared.record).toMatchObject({ relayGroups: ['community'] })

    // Reloading from IndexedDB keeps confirmed community-only entitlements.
    const freeReloaded = tab(freeShared, api(), '/')
    await freeReloaded.account.load()
    const freeStatus = freeReloaded.account.status()
    expect(freeStatus).toMatchObject({ state: 'signed-in', relayGroups: ['community'] })
    // Mutating the returned array must not affect internal state.
    if (freeStatus.state === 'signed-in') freeStatus.relayGroups?.push('official')
    expect(freeReloaded.account.status()).toMatchObject({ relayGroups: ['community'] })

    // Pro / Team account with official + community
    const proShared: Shared = { record: undefined, held: Promise.resolve() }
    const proAccount = await signInWithMe(proShared, {
      ...ME,
      subscription: 'active',
      relayGroups: ['official', 'community'],
    })
    expect(proAccount.status()).toMatchObject({
      state: 'signed-in',
      relayGroups: ['official', 'community'],
    })
    expect(proShared.record).toMatchObject({ relayGroups: ['official', 'community'] })

    // Official-only account
    const officialOnlyShared: Shared = { record: undefined, held: Promise.resolve() }
    const officialOnlyAccount = await signInWithMe(officialOnlyShared, {
      ...ME,
      subscription: 'active',
      relayGroups: ['official'],
    })
    expect(officialOnlyAccount.status()).toMatchObject({
      state: 'signed-in',
      relayGroups: ['official'],
    })
  })

  it('omits relayGroups when /api/v1/me omits it, returns empty [], or loads a legacy record', async () => {
    const missingShared: Shared = { record: undefined, held: Promise.resolve() }
    const missingAccount = await signInWithMe(missingShared, ME)
    const missingStatus = missingAccount.status()
    expect(missingStatus.state).toBe('signed-in')
    expect(missingStatus.state === 'signed-in' ? missingStatus.relayGroups : null).toBeUndefined()
    expect(missingShared.record).not.toHaveProperty('relayGroups')

    const emptyShared: Shared = { record: undefined, held: Promise.resolve() }
    const emptyAccount = await signInWithMe(emptyShared, { ...ME, relayGroups: [] })
    const emptyStatus = emptyAccount.status()
    expect(emptyStatus.state).toBe('signed-in')
    expect(emptyStatus.state === 'signed-in' ? emptyStatus.relayGroups : null).toBeUndefined()
    expect(emptyShared.record).not.toHaveProperty('relayGroups')

    // Legacy stored record without relayGroups or with malformed empty relayGroups stays unhydrated.
    const legacyShared: Shared = {
      record: { ...structuredClone(SIGNED_IN), relayGroups: [] },
      held: Promise.resolve(),
    }
    const legacy = tab(legacyShared, api(), '/')
    await legacy.account.load()
    const legacyStatus = legacy.account.status()
    expect(legacyStatus.state).toBe('signed-in')
    expect(legacyStatus.state === 'signed-in' ? legacyStatus.relayGroups : null).toBeUndefined()
  })

  it('updates relayGroups on check() upgrade/downgrade and preserves known groups when /me omits them', async () => {
    const shared: Shared = {
      record: { ...structuredClone(SIGNED_IN), relayGroups: ['community'] },
      held: Promise.resolve(),
    }
    let meReply: Me = {
      ...ME,
      subscription: 'active',
      relayGroups: ['official', 'community'],
    }
    const service = api({
      refresh: vi.fn(async () => tokens(2)),
      me: vi.fn(async () => meReply),
    })
    const { account } = tab(shared, service, '/')
    await account.load()
    expect(account.status()).toMatchObject({ relayGroups: ['community'] })

    // Upgrade from Free to Pro via check().
    await account.check()
    expect(account.status()).toMatchObject({ relayGroups: ['official', 'community'] })
    expect(shared.record).toMatchObject({ relayGroups: ['official', 'community'] })

    // Later /me omitting relayGroups preserves already-known Pro groups.
    meReply = { ...ME, subscription: 'active' }
    await account.check()
    expect(account.status()).toMatchObject({ relayGroups: ['official', 'community'] })

    // Downgrade back to Free updates stored and exposed groups.
    meReply = { ...ME, subscription: 'none', relayGroups: ['community'] }
    await account.check()
    expect(account.status()).toMatchObject({ relayGroups: ['community'] })
    expect(shared.record).toMatchObject({ relayGroups: ['community'] })
  })

  it('persists relay token relayGroups via updateRelayGroups without clobbering rotated refresh tokens', async () => {
    const shared: Shared = { record: structuredClone(SIGNED_IN), held: Promise.resolve() }
    const { account } = tab(shared, api(), '/')
    await account.load()

    const emitted: ReturnType<HostedAccount['status']>[] = []
    account.onChanged((status) => emitted.push(status))

    // Another tab rotated the refresh token before relayGroups arrived.
    shared.record = { ...structuredClone(SIGNED_IN), refreshToken: 'r9' }

    await account.updateRelayGroups(['official', 'community'])
    expect(account.status()).toMatchObject({
      state: 'signed-in',
      relayGroups: ['official', 'community'],
    })
    expect(shared.record).toMatchObject({
      refreshToken: 'r9',
      relayGroups: ['official', 'community'],
    })
    expect(emitted).toHaveLength(1)

    // Repeated identical update is a no-op (no duplicate emission).
    await account.updateRelayGroups(['official', 'community'])
    expect(emitted).toHaveLength(1)

    // Empty array is ignored and does not wipe known entitlements.
    await account.updateRelayGroups([])
    expect(account.status()).toMatchObject({ relayGroups: ['official', 'community'] })
    expect(emitted).toHaveLength(1)

    // Refresh token rotation keeps persisted relayGroups intact.
    expect(await account.accessToken()).toBe('a2')
    expect(shared.record).toMatchObject({
      refreshToken: 'r2',
      relayGroups: ['official', 'community'],
    })

    // Switching to another account in storage blocks stale updateRelayGroups writes.
    shared.record = {
      ...structuredClone(SIGNED_IN),
      profile: { id: 'acct_2', email: 'other@example.com', name: 'Other', avatarUrl: null },
      refreshToken: 'r-other',
    }
    await account.updateRelayGroups(['community'])
    expect(shared.record).not.toHaveProperty('relayGroups')
  })
})

describe('HostedAccount sign-out', () => {
  const SIGNED_OUT = { state: 'signed-out', reason: null, failure: null }

  function deferred<T>(): {
    promise: Promise<T>
    resolve(value: T): void
    reject(error: unknown): void
  } {
    let resolve!: (value: T) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<T>((yes, no) => {
      resolve = yes
      reject = no
    })
    return { promise, resolve, reject }
  }

  const refusal = (): AccountServiceError =>
    new AccountServiceError('invalid_grant', 'ended', 400, 'signed_out_from_account_page')

  function kept(): Shared {
    return { record: structuredClone(SIGNED_IN), held: Promise.resolve(), told: new Map() }
  }

  function revokedBy(service: AccountEnv['api']): string[] {
    return vi.mocked(service.revoke).mock.calls.map(([, token]) => token)
  }

  /** Comes back from the website signed in, on a page of its own. */
  async function signInAgain(
    shared: Shared,
    service: AccountEnv['api'],
    on?: HostedAccount,
  ): Promise<void> {
    const from = tab(shared, service, '/')
    await from.account.signIn('/')
    const pending = JSON.parse([...from.session.values()][0]!) as Record<string, string>
    const at = `${CALLBACK_PATH}?code=c1&state=${pending.state}`
    const back = tab(shared, service, at)
    for (const [key, value] of from.session) back.session.set(key, value)
    if (!on) return void (await back.account.load())
    // The same page's account, should one ever sign in without a new page.
    const env = (on as unknown as { env: AccountEnv }).env
    env.page = { ...env.page, pathname: CALLBACK_PATH, href: new URL(at, ORIGIN).href }
    env.session = {
      getItem: (key) => from.session.get(key) ?? null,
      setItem: () => {},
      removeItem: () => {},
    }
    await on.load()
  }

  it('is signed out before the service answers, and nothing asks with the revoked token (#9340)', async () => {
    const shared = kept()
    const revoke = deferred<void>()
    const service = api({
      revoke: vi.fn(() => revoke.promise),
      refresh: vi.fn(async () => {
        throw refusal()
      }),
    })
    const { account } = tab(shared, service, '/')
    await account.load()
    const emitted: unknown[] = []
    account.onChanged((status) => emitted.push(status))

    const signingOut = account.signOut()
    const late = Promise.all([account.check(), account.accessToken()])
    await vi.waitFor(() => expect(revokedBy(service)).toEqual(['r1']))
    expect(account.status()).toEqual(SIGNED_OUT)
    expect(shared.record).toBeUndefined()
    expect(account.leaving).toBe(true)

    revoke.resolve()
    expect(await signingOut).toEqual(SIGNED_OUT)
    expect(await late).toEqual([SIGNED_OUT, null])
    expect(account.leaving).toBe(false)
    expect(service.refresh).not.toHaveBeenCalled()
    expect(emitted).toEqual([SIGNED_OUT])
  })

  it.each([
    ['refused', false],
    ['successful', true],
  ])('drops a late %s refresh, revoking what it brought back (#9340)', async (_, succeeds) => {
    const shared = kept()
    const refresh = deferred<TokenSet>()
    const service = api({ refresh: vi.fn(() => refresh.promise) })
    const { account } = tab(shared, service, '/')
    await account.load()
    const requests = Promise.all([account.check(), account.accessToken()])
    await vi.waitFor(() => expect(service.refresh).toHaveBeenCalledTimes(1))

    const signingOut = account.signOut()
    expect(account.status()).toEqual(SIGNED_OUT)
    await vi.waitFor(() => expect(revokedBy(service)).toEqual(['r1']))
    if (succeeds) refresh.resolve(tokens(2))
    else refresh.reject(refusal())

    expect(await requests).toEqual([SIGNED_OUT, null])
    expect(await signingOut).toEqual(SIGNED_OUT)
    expect(shared.record).toBeUndefined()
    expect(revokedBy(service)).toEqual(succeeds ? ['r1', 'r2'] : ['r1'])
    expect(service.me).not.toHaveBeenCalled()
  })

  it.each([
    ['answered', false],
    ['refused', true],
  ])('drops an account check %s after signing out (#9340)', async (_, refused) => {
    const shared = kept()
    const me = deferred<Me>()
    const service = api({ me: vi.fn(() => me.promise) })
    const { account } = tab(shared, service, '/')
    await account.load()
    expect(await account.accessToken()).toBe('a2')
    const checking = account.check()
    await vi.waitFor(() => expect(service.me).toHaveBeenCalledTimes(1))
    await account.signOut()
    if (refused) me.reject(new AccountServiceError('account_disabled', 'disabled', 403))
    else me.resolve(ME)
    expect(await checking).toEqual(SIGNED_OUT)
    expect(account.status()).toEqual(SIGNED_OUT)
    expect(shared.record).toBeUndefined()
  })

  it('keeps a new sign-in apart from a refresh of the last one (#9340)', async () => {
    const shared = kept()
    const refresh = deferred<TokenSet>()
    const service = api({
      refresh: vi.fn(() => refresh.promise),
      exchangeCode: vi.fn(async () => tokens(7)),
    })
    const { account } = tab(shared, service, '/')
    await account.load()
    const old = account.accessToken()
    await vi.waitFor(() => expect(service.refresh).toHaveBeenCalledTimes(1))
    const signingOut = account.signOut()
    await signInAgain(shared, service, account)
    expect(await account.accessToken()).toBe('a7')

    refresh.resolve(tokens(2))
    expect(await old).toBeNull()
    expect((await signingOut).state).toBe('signed-in')
    expect(await account.accessToken()).toBe('a7')
    expect(shared.record).toMatchObject({ refreshToken: 'r7' })
    expect(revokedBy(service)).toEqual(['r1', 'r2'])
  })

  it.each([
    ['refused', false],
    ['successful', true],
  ])('signs out the other tabs too, over a late %s refresh there (#9340)', async (_, succeeds) => {
    const shared = kept()
    const refresh = deferred<TokenSet>()
    const service = api({ refresh: vi.fn(() => refresh.promise) })
    const one = tab(shared, api({ revoke: service.revoke }), '/')
    const two = tab(shared, service, '/')
    await Promise.all([one.account.load(), two.account.load()])
    const reload = vi.fn()
    two.account.onOtherTab(reload)
    const token = two.account.accessToken()
    await vi.waitFor(() => expect(service.refresh).toHaveBeenCalledTimes(1))

    expect(await one.account.signOut()).toEqual(SIGNED_OUT)
    await vi.waitFor(() => expect(two.account.status()).toEqual(SIGNED_OUT))
    if (succeeds) refresh.resolve(tokens(2))
    else refresh.reject(refusal())
    expect(await token).toBeNull()
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1))
    expect(two.account.status()).toEqual(SIGNED_OUT)
    expect(shared.record).toBeUndefined()
    expect(revokedBy(service)).toEqual(succeeds ? ['r1', 'r2'] : ['r1'])
  })

  it('leaves the sign-in another tab made since alone, without hearing of it (#9340)', async () => {
    for (const succeeds of [false, true]) {
      const shared = kept()
      delete shared.told
      const refresh = deferred<TokenSet>()
      const service = api({ refresh: vi.fn(() => refresh.promise) })
      const other = api({ exchangeCode: vi.fn(async () => tokens(7)) })
      const one = tab(shared, other, '/')
      const two = tab(shared, service, '/')
      await Promise.all([one.account.load(), two.account.load()])
      const token = two.account.accessToken()
      await vi.waitFor(() => expect(service.refresh).toHaveBeenCalledTimes(1))
      await one.account.signOut()
      await signInAgain(shared, other)

      if (succeeds) refresh.resolve(tokens(2))
      else refresh.reject(refusal())
      expect(await token).toBeNull()
      expect(two.account.status()).toMatchObject({ state: 'signed-in' })
      expect(shared.record).toMatchObject({ refreshToken: 'r7' })
      expect(revokedBy(service)).toEqual(succeeds ? ['r2'] : [])
    }
  })

  it('says why to every request waiting when the service ended the sign-in itself', async () => {
    const shared = kept()
    const refresh = vi.fn(async () => {
      throw refusal()
    })
    const service = api({ refresh })
    const { account } = tab(shared, service, '/')
    await account.load()
    const ended = { state: 'signed-out', reason: 'account-page', failure: null }
    expect(await Promise.all([account.check(), account.accessToken()])).toEqual([ended, null])
    // Signing out of what is over already keeps the reason.
    expect(await account.signOut()).toEqual(ended)
    expect(service.revoke).not.toHaveBeenCalled()
  })
})

afterEach(() => {
  vi.useRealTimers()
})
