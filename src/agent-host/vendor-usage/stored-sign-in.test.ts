import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { holdingLimit, selectActiveModelLimit, summarizeAgentPlanLimits } from '@shared/plan-limits'
import {
  parseCodebuddyBillingTime,
  parseCodebuddyPackageExpiries,
  readCodebuddyUsage,
  resolveCodebuddyOrigin,
} from './codebuddy'
import { readClineUsage } from './cline'
import { codebuddyCredentialFile, codebuddyLogoutMarkerFile } from '../codebuddy/credentials'
import { parseCursorAbout, parseDpapiEnvelope, readCursorUsage, type CursorPlace } from './cursor'
import { decodePowerShellSecretResponse } from './cursor-windows'
import { parseKiroUsage, readKiroUsage } from './kiro'
import { storedSignInReader } from './readers'
import {
  askVendor,
  readerOpen,
  RenewalDueError,
  UsageReadError,
  type SignInPlace,
} from './stored-sign-in'

const SECRET = 'sk-stored-secret-123'

function place(fetch: typeof globalThis.fetch): SignInPlace {
  return { env: {}, home: '/nowhere', platform: 'linux', now: 1_000, fetch }
}

function reply(body: string, status = 200): typeof globalThis.fetch {
  return vi.fn(async () => new Response(body, { status })) as unknown as typeof globalThis.fetch
}

describe('askVendor', () => {
  it('refuses an origin that is not listed before sending anything', async () => {
    const fetch = reply('{}')
    for (const url of ['https://evil.example/usage', 'http://api.vendor.test/usage', 'not a url']) {
      await expect(
        askVendor(
          {
            vendor: 'Vendor',
            origins: ['https://api.vendor.test'],
            url,
            headers: { authorization: `Bearer ${SECRET}` },
          },
          place(fetch),
        ),
      ).rejects.toThrow(UsageReadError)
    }
    expect(fetch).not.toHaveBeenCalled()
  })

  it('sends the credential only to the listed endpoint, with redirects refused', async () => {
    const fetch = reply('{"ok":true}')
    const body = await askVendor(
      {
        vendor: 'Vendor',
        origins: ['https://api.vendor.test'],
        url: 'https://api.vendor.test/usage',
        headers: { authorization: `Bearer ${SECRET}` },
      },
      place(fetch),
    )
    expect(body).toEqual({ ok: true })
    const [url, init] = vi.mocked(fetch).mock.calls[0]!
    expect(url).toBe('https://api.vendor.test/usage')
    expect(init?.redirect).toBe('error')
  })

  it('never puts the answer or the credential into its errors', async () => {
    const echoed = `{"error":"bad token ${SECRET}"}`
    for (const fetch of [
      reply(echoed, 401),
      reply(echoed, 500),
      reply(`not json ${SECRET}`),
      vi.fn(async () => {
        throw new TypeError(`fetch failed for ${SECRET}`)
      }) as unknown as typeof globalThis.fetch,
    ]) {
      const error = await askVendor(
        {
          vendor: 'Vendor',
          origins: ['https://api.vendor.test'],
          url: 'https://api.vendor.test/usage',
          headers: { authorization: `Bearer ${SECRET}` },
        },
        place(fetch),
      ).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(UsageReadError)
      expect(String((error as Error).message)).not.toContain(SECRET)
      expect(JSON.stringify(error)).not.toContain(SECRET)
    }
  })

  it('refuses an answer larger than the bound', async () => {
    const fetch = reply(JSON.stringify({ padding: 'x'.repeat(70 * 1024) }))
    await expect(
      askVendor(
        {
          vendor: 'Vendor',
          origins: ['https://api.vendor.test'],
          url: 'https://api.vendor.test/usage',
          headers: {},
        },
        place(fetch),
      ),
    ).rejects.toThrow("Vendor's usage reply could not be read")
  })
})

describe('readerOpen', () => {
  it('opens on the checked version and later ones', () => {
    const reader = { version: '2.6.2', read: vi.fn() }
    expect(readerOpen(reader, '2.6.2')).toBe(true)
    expect(readerOpen(reader, '2.6.3')).toBe(true)
    expect(readerOpen(reader, '3.0.0')).toBe(true)
    expect(readerOpen(reader, '2.6.1')).toBe(false)
    expect(readerOpen(reader, '2.6.2-beta.1')).toBe(false)
    expect(readerOpen(reader, null)).toBe(false)
    const devin = { version: '3000.11.228', read: vi.fn() }
    expect(readerOpen(devin, '3000.12.1')).toBe(true)
    expect(readerOpen(devin, '3000.11.200')).toBe(false)
  })

  it('opens Cursor reader for same-day and newer builds regardless of commit hash (#8402)', () => {
    const cursor = storedSignInReader('cursor')
    expect(cursor).not.toBeNull()
    expect(readerOpen(cursor!, '2026.10.22-27dcf5f')).toBe(true)
    expect(readerOpen(cursor!, '2026.10.22-1f9e8d7')).toBe(true)
    expect(readerOpen(cursor!, '2026.10.22-9999999')).toBe(true)
    expect(readerOpen(cursor!, '2026.10.22-0000000')).toBe(true)
    expect(readerOpen(cursor!, '2026.10.22-aaaaaaa')).toBe(true)
    expect(readerOpen(cursor!, '2026.10.22')).toBe(true)
    expect(readerOpen(cursor!, '2026.10.23-0000000')).toBe(true)
    expect(readerOpen(cursor!, '2026.10.21-fffffff')).toBe(false)
    expect(readerOpen(cursor!, null)).toBe(false)
  })
})

describe('Cursor Enterprise usage with the CLI sign-in', () => {
  const api = 'https://api2.cursor.sh/aiserver.v1.DashboardService/'
  const web = 'https://cursor.com/api/usage-summary'
  const jwt = (sub: unknown) =>
    `e30.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.sig`
  const token = jwt('auth0|user_test')
  const period = { billingCycleEnd: '1792925602350' }
  const overall = { enabled: true, used: 4945, limit: 80000 }
  const summary = {
    membershipType: 'enterprise',
    billingCycleEnd: '2026-11-01T00:00:00Z',
    individualUsage: { overall },
  }

  function read(
    options: {
      secret?: string
      renewedToken?: string
      period?: object
      plan?: object
      summary?: object
      status?: number | 'offline'
    } = {},
  ) {
    let secret = options.secret ?? token
    const renew = vi.fn(async () => {
      secret = options.renewedToken ?? secret
    })
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      if (url === api + 'GetPlanInfo') return Response.json(options.plan ?? {})
      if (url === api + 'GetCurrentPeriodUsage') {
        const auth = new Headers(init?.headers).get('authorization')
        if (options.renewedToken && auth !== `Bearer ${options.renewedToken}`) {
          return new Response(null, { status: 401 })
        }
        return Response.json(options.period ?? period)
      }
      if (url === web) {
        if (options.status === 'offline') throw new TypeError('fetch failed')
        if (options.status === 302)
          return Response.redirect('https://www.cursor.com/api/usage-summary')
        return Response.json(options.summary ?? summary, { status: options.status ?? 200 })
      }
      throw new Error('Unexpected endpoint')
    })
    const usage = readCursorUsage({
      ...place(fetch),
      platform: 'darwin',
      keychain: async () => ({ secret }),
      renew,
    })
    return { usage, fetch, renew }
  }

  it('reads the member allowance in USD and sends the session cookie only to the website', async () => {
    const { usage, fetch } = read()
    await expect(usage).resolves.toMatchObject({
      tier: 'Enterprise',
      limits: [
        {
          window: 'monthly',
          usedPercent: 6.18125,
          amount: { used: 49.45, total: 800, unit: 'USD' },
          resetsAt: Date.parse(summary.billingCycleEnd),
        },
      ],
    })
    expect(fetch).toHaveBeenCalledTimes(3)
    for (const [url, init] of fetch.mock.calls) {
      const headers = new Headers(init?.headers)
      expect(init?.redirect).toBe('error')
      if (url === web) {
        expect(headers.get('authorization')).toBeNull()
        expect(headers.get('cookie')).toBe(`WorkosCursorSessionToken=user_test%3A%3A${token}`)
      } else {
        expect(headers.get('cookie')).toBeNull()
        expect(headers.get('authorization')).toBe(`Bearer ${token}`)
      }
    }
  })

  it('accepts zero usage and falls back to the period end', async () => {
    const { usage } = read({
      summary: {
        ...summary,
        billingCycleEnd: undefined,
        individualUsage: { overall: { ...overall, used: 0 } },
      },
    })
    expect((await usage).limits[0]).toMatchObject({
      usedPercent: 0,
      resetsAt: Number(period.billingCycleEnd),
    })
  })

  it('uses only the renewed SAML session for an Enterprise web lookup after an API 401', async () => {
    const renewedToken = jwt('samlp|org|user_123')
    const { usage, fetch, renew } = read({
      renewedToken,
      plan: { planInfo: { planName: 'Enterprise' } },
    })
    expect((await usage).tier).toBe('Enterprise')
    expect(renew).toHaveBeenCalledTimes(1)
    const requests = fetch.mock.calls.filter(([url]) => url === web)
    expect(requests).toHaveLength(1)
    expect(new Headers(requests[0]?.[1]?.headers).get('cookie')).toBe(
      `WorkosCursorSessionToken=user_123%3A%3A${renewedToken}`,
    )
  })

  it('requires Enterprise membership when the API does not identify the plan', async () => {
    const { usage } = read({ plan: {}, summary: { ...summary, membershipType: 'pro' } })
    await expect(usage).rejects.toThrow('Cursor sent no plan usage')
  })

  it('ignores disabled or invalid member allowances', async () => {
    for (const invalid of [
      { enabled: false },
      { limit: 0 },
      { used: -1 },
      { used: '0' },
      { limit: null },
    ]) {
      const { usage } = read({
        summary: { ...summary, individualUsage: { overall: { ...overall, ...invalid } } },
      })
      await expect(usage).rejects.toThrow('Cursor sent no plan usage')
    }
  })

  const exhausted = { ...overall, used: overall.limit }
  const team = { enabled: true, limit: 500, used: 200 }

  it('does not substitute a team spending cap for a disabled member allowance', async () => {
    const individualUsage = { overall: { enabled: false, used: 0, limit: null, remaining: null } }
    const { usage } = read({
      summary: { ...summary, individualUsage, teamUsage: { onDemand: team } },
    })
    await expect(usage).rejects.toThrow('Cursor sent no plan usage')
  })

  it('keeps the tighter API cap when the website omits the team budget', async () => {
    const spendLimitUsage = {
      pooledLimit: '50000',
      pooledRemaining: '30000',
      individualLimit: 10000,
      individualRemaining: 5000,
    }
    for (const teamUsage of [undefined, {}]) {
      const { usage } = read({ period: { spendLimitUsage }, summary: { ...summary, teamUsage } })
      expect((await usage).extraUsageLeft).toBe(5000)
    }
  })

  it('uses a member-only website budget and respects a tighter API cap', async () => {
    const individualUsage = {
      overall: exhausted,
      onDemand: { enabled: true, limit: 500, used: 200 },
    }
    const data = { ...summary, individualUsage }
    expect((await read({ summary: data }).usage).extraUsageLeft).toBe(300)
    const spendLimitUsage = { pooledLimit: '500', pooledRemaining: '100' }
    const { usage } = read({ period: { spendLimitUsage }, summary: data })
    expect((await usage).extraUsageLeft).toBe(100)
  })

  it('does not infer unlimited spending when all budget sources are omitted', async () => {
    expect(await read().usage).not.toHaveProperty('extraUsageLeft')
  })

  it.each([null, {}, { ...team, remaining: '0' }])(
    'keeps an unreadable team budget (%j) distinct from an omitted budget',
    async (onDemand) => {
      const data = { ...summary, teamUsage: { onDemand } }
      const spend = (individualRemaining: number) =>
        read({
          period: { spendLimitUsage: { individualLimit: 500, individualRemaining } },
          summary: data,
        }).usage
      expect(await spend(400)).not.toHaveProperty('extraUsageLeft')
      expect((await spend(0)).extraUsageLeft).toBe(0)
    },
  )

  it.each([
    [undefined, 300],
    [null, undefined],
    ['invalid', undefined],
    [{}, undefined],
    [{ limit: null }, undefined],
    [{ limit: 500, used: 100 }, undefined],
    [{ enabled: 'true', limit: null, remaining: 125 }, undefined],
    [{ ...team, remaining: '0' }, undefined],
    [{ ...team, used: 'bad', remaining: 125 }, undefined],
    [{ enabled: true, limit: null, used: -1 }, undefined],
    [{ enabled: false }, 0],
    [{ enabled: true, limit: null, remaining: 125 }, 125],
    [{ enabled: true, limit: null, remaining: 0 }, 0],
    [{ limit: null, remaining: 0 }, 0],
    [{ enabled: false, limit: null, used: 0, remaining: null }, 0],
  ] as const)(
    'distinguishes missing, unknown and disabled member spending (%j)',
    async (onDemand, left) => {
      const individualUsage = { overall, onDemand }
      const teamUsage = { onDemand: team }
      const { usage } = read({ summary: { ...summary, individualUsage, teamUsage } })
      expect((await usage).extraUsageLeft).toBe(left)
    },
  )

  it.each([
    [{ individualLimit: 500, individualUsed: 500 }, 0],
    [{ individualLimit: 500, individualUsed: 375 }, 125],
    [{ pooledLimit: '500', pooledUsed: '600' }, 0],
    [{ pooledLimit: '500', pooledUsed: '400' }, 100],
    [{ individualLimit: 500, individualUsed: 0, individualRemaining: 0 }, 0],
    [{ individualLimit: 500, individualUsed: -1 }, undefined],
    [{ individualLimit: 500, individualUsed: 100, individualRemaining: 'bad' }, undefined],
    [{ individualLimit: 500, individualUsed: 'bad', individualRemaining: 125 }, undefined],
    [{ individualLimit: 'bad', individualRemaining: 125 }, undefined],
    [{ pooledLimit: '500', pooledUsed: '100', pooledRemaining: 'bad' }, undefined],
    [{ pooledLimit: '500', pooledUsed: -1, pooledRemaining: '125' }, undefined],
    [{ pooledLimit: -1, pooledRemaining: '125' }, undefined],
    [{ pooledLimit: '500', pooledRemaining: '0x10' }, undefined],
    [{ individualLimit: 0, pooledLimit: '0', pooledRemaining: '0' }, 300],
    ['bad', undefined],
    [{ pooledLimit: '500', pooledUsed: '400', pooledRemaining: null }, 100],
    [{ pooledLimit: '500', pooledUsed: 'bad', pooledRemaining: '0' }, 0],
    [{ individualLimit: 'bad', pooledLimit: '500', pooledUsed: 500 }, 0],
  ] as const)('combines API spending with the team budget (%j)', async (spendLimitUsage, left) => {
    const { usage } = read({
      period: { spendLimitUsage },
      summary: { ...summary, teamUsage: { onDemand: team } },
    })
    expect((await usage).extraUsageLeft).toBe(left)
  })

  it.each([200, undefined])('clamps a negative website balance with used = %s', async (used) => {
    const teamUsage = { onDemand: { ...team, used, remaining: -1 } }
    expect((await read({ summary: { ...summary, teamUsage } }).usage).extraUsageLeft).toBe(0)
  })

  it.each([
    [team, 300],
    [{ ...team, limit: 200 }, 0],
    [{ enabled: true, limit: null }, Infinity],
    [{ enabled: true, limit: null, remaining: null }, Infinity],
    [{ enabled: true, limit: null, remaining: 125 }, 125],
    [{ enabled: true, limit: null, remaining: 0 }, 0],
    [{ enabled: true, limit: null, remaining: '0' }, undefined],
    [{ enabled: 'true', limit: null }, undefined],
    [{ limit: null, remaining: 0 }, 0],
  ] as const)('checks the team on-demand budget (%j)', async (onDemand, left) => {
    const { usage } = read({
      summary: {
        ...summary,
        individualUsage: { overall: exhausted },
        teamUsage: { onDemand },
      },
    })
    const result = await usage
    expect(result.limits[0]).toMatchObject({ state: 'reached', usedPercent: 100 })
    expect(result.extraUsageLeft).toBe(left)
  })

  it.each([0, 125, 400])(
    'respects a member cap of %i cents remaining from either endpoint',
    async (remaining) => {
      const teamUsage = { onDemand: team }
      const spendLimitUsage = { individualLimit: 500, individualRemaining: remaining }
      const individualUsage = { overall: exhausted }
      const onDemand = { enabled: true, limit: 500, used: 500 - remaining }
      for (const options of [
        {
          period: { ...period, spendLimitUsage },
          summary: { ...summary, individualUsage, teamUsage },
        },
        { summary: { ...summary, individualUsage: { ...individualUsage, onDemand }, teamUsage } },
      ]) {
        const result = await read(options).usage
        expect(result.extraUsageLeft).toBe(Math.min(remaining, 300))
      }
    },
  )

  it('does not try a web session with a malformed token or missing or unsafe subject', async () => {
    for (const secret of ['e30.bm90LWpzb24.sig', jwt(null), jwt('auth0|'), jwt('a;b')]) {
      const { usage, fetch } = read({ secret })
      await expect(usage).rejects.toThrow('Cursor sent no plan usage')
      expect(fetch).toHaveBeenCalledTimes(2)
    }
  })

  it('checks both the member and the shared pool even for an unlimited team', async () => {
    const teamUsage = { onDemand: { enabled: true, limit: null } }
    const individualUsage = {
      overall: exhausted,
      onDemand: { enabled: true, limit: 500, remaining: 100 },
    }
    const data = { ...summary, individualUsage, teamUsage }
    for (const [spendLimitUsage, left] of [
      [{ individualLimit: 200, individualRemaining: 0 }, 0],
      [{ pooledLimit: '900', pooledRemaining: '80' }, 80],
      [{ pooledLimit: '900', pooledRemaining: '700' }, 100],
    ] as const) {
      const result = await read({ period: { spendLimitUsage }, summary: data }).usage
      expect(result.extraUsageLeft).toBe(left)
    }
  })

  it('omits unknown budgets and distinguishes them from disabled spending', async () => {
    const teamUsage = { onDemand: team }
    const missing = await read({
      period: { spendLimitUsage: { individualLimit: 100 } },
      summary: { ...summary, teamUsage },
    }).usage
    expect(missing).not.toHaveProperty('extraUsageLeft')
    const disabled = await read({
      summary: { ...summary, teamUsage: { onDemand: { enabled: false } } },
    }).usage
    expect(disabled.extraUsageLeft).toBe(0)
  })

  it.each(['Free', 'Pro'])(
    'keeps %s usage on the API when planUsage is present',
    async (planName) => {
      const { usage, fetch } = read({
        period: { planUsage: { totalPercentUsed: 25 } },
        plan: { planInfo: { planName } },
      })
      expect((await usage).limits[0]?.usedPercent).toBe(25)
      expect(fetch).toHaveBeenCalledTimes(2)
    },
  )

  it.each(['Free', 'Pro', 'Pro Plus'])(
    'does not send a %s token to the website even without pools',
    async (planName) => {
      const { usage, fetch } = read({ plan: { planInfo: { planName } } })
      await expect(usage).rejects.toThrow('Cursor sent no plan usage')
      expect(fetch).toHaveBeenCalledTimes(2)
    },
  )

  it.each([302, 401, 403, 500, 'offline'] as const)(
    'does not renew or reject a valid CLI sign-in on website failure (%s)',
    async (status) => {
      const echo = { error: `WorkosCursorSessionToken=user_test%3A%3A${token}` }
      const { usage, fetch, renew } = read({ status, summary: echo })
      const error = await usage.catch((cause: unknown) => cause)
      expect(error).toBeInstanceOf(UsageReadError)
      expect(error).toMatchObject({ message: 'Cursor sent no plan usage' })
      const details = String(error) + JSON.stringify(error)
      expect(details).not.toContain(token)
      expect(details).not.toContain('WorkosCursorSessionToken')
      expect(fetch).toHaveBeenCalledTimes(3)
      expect(fetch).toHaveBeenCalledWith(web, expect.objectContaining({ redirect: 'error' }))
      expect(renew).not.toHaveBeenCalled()
    },
  )
})

describe('Cursor Windows DPAPI and OS secret-store credentials', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      await rm(dir, { recursive: true, force: true })
    }
  })

  async function makeWindowsCursorDir(): Promise<{
    home: string
    appData: string
    cursorDir: string
  }> {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-cursor-dpapi-'))
    tempDirs.push(root)
    const home = path.join(root, 'home')
    const appData = path.join(root, 'roaming')
    const cursorDir = path.join(appData, 'Cursor')
    await mkdir(cursorDir, { recursive: true })
    return { home, appData, cursorDir }
  }

  function cursorDashboardFetch(expectedToken: string, planName = 'Pro'): typeof globalThis.fetch {
    return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const headers = new Headers(init?.headers)
      if (headers.get('authorization') !== `Bearer ${expectedToken}`) {
        return new Response('{"code":"unauthenticated"}', { status: 401 })
      }
      if (url.endsWith('/GetCurrentPeriodUsage')) {
        return new Response(
          JSON.stringify({
            billingCycleEnd: '2026-12-31T00:00:00.000Z',
            planUsage: { totalPercentUsed: 25, autoPercentUsed: 10, apiPercentUsed: 15 },
          }),
          { status: 200 },
        )
      }
      if (url.endsWith('/GetPlanInfo')) {
        return new Response(
          JSON.stringify({
            planInfo: { planName, includedUsagePeriod: 'monthly' },
          }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 404 })
    }) as unknown as typeof globalThis.fetch
  }

  function winPlace(home: string, overrides: Partial<CursorPlace> = {}): CursorPlace {
    return {
      env: {},
      home,
      platform: 'win32',
      now: 10_000,
      ...overrides,
    }
  }

  it('reads Windows Cursor accessToken from auth.dpapi when auth.json points to os-secret-store', async () => {
    const { home, appData, cursorDir } = await makeWindowsCursorDir()
    const blob = Buffer.from('dpapi-protected-bytes').toString('base64')
    await writeFile(
      path.join(cursorDir, 'auth.json'),
      JSON.stringify({ storedIn: 'os-secret-store' }),
    )
    await writeFile(path.join(cursorDir, 'auth.dpapi'), JSON.stringify({ version: 1, dpapi: blob }))

    const dpapiUnprotect = vi.fn(async (rawBlob: string) => {
      expect(rawBlob).toBe(blob)
      return JSON.stringify({ accessToken: '  dpapi-access-token  ', refreshToken: 'refresh-tok' })
    })
    const windowsCredential = vi.fn(async () => ({ missing: true as const }))
    const fetch = cursorDashboardFetch('dpapi-access-token')

    const usage = await readCursorUsage(
      winPlace(home, {
        env: { APPDATA: appData },
        fetch,
        dpapiUnprotect,
        windowsCredential,
      }),
    )

    expect(dpapiUnprotect).toHaveBeenCalledTimes(1)
    expect(windowsCredential).not.toHaveBeenCalled()
    expect(usage.tier).toBe('Pro')
    expect(usage.limits.find((limit) => limit.window === 'monthly')?.usedPercent).toBe(25)
  })

  it('reads auth.dpapi from <home>/AppData/Roaming/Cursor when APPDATA is unset and auth.json is absent', async () => {
    const { home } = await makeWindowsCursorDir()
    const defaultCursorDir = path.join(home, 'AppData', 'Roaming', 'Cursor')
    const blob = Buffer.from('dpapi-fallback-home').toString('base64')
    await mkdir(defaultCursorDir, { recursive: true })
    await writeFile(
      path.join(defaultCursorDir, 'auth.dpapi'),
      JSON.stringify({ version: 1, dpapi: blob }),
    )

    const dpapiUnprotect = vi.fn(async () => JSON.stringify({ accessToken: 'home-dpapi-token' }))
    const usage = await readCursorUsage(
      winPlace(home, {
        fetch: cursorDashboardFetch('home-dpapi-token', 'Pro Plus'),
        dpapiUnprotect,
      }),
    )

    expect(dpapiUnprotect).toHaveBeenCalledWith(blob)
    expect(usage.tier).toBe('Pro Plus')
  })

  it('reads plaintext accessToken from auth.json directly without invoking DPAPI', async () => {
    const { home, appData, cursorDir } = await makeWindowsCursorDir()
    await writeFile(
      path.join(cursorDir, 'auth.json'),
      JSON.stringify({ accessToken: 'plain-file-token' }),
    )
    await writeFile(
      path.join(cursorDir, 'auth.dpapi'),
      JSON.stringify({ version: 1, dpapi: Buffer.from('ignored').toString('base64') }),
    )

    const dpapiUnprotect = vi.fn(async () => {
      throw new Error('should not decrypt when plaintext auth.json has a token')
    })
    const usage = await readCursorUsage(
      winPlace(home, {
        env: { appdata: appData },
        fetch: cursorDashboardFetch('plain-file-token'),
        dpapiUnprotect,
      }),
    )

    expect(dpapiUnprotect).not.toHaveBeenCalled()
    expect(usage.tier).toBe('Pro')
  })

  it('respects signedOut:true in auth.json and ignores stale auth.dpapi or Credential Manager', async () => {
    const { home, appData, cursorDir } = await makeWindowsCursorDir()
    await writeFile(path.join(cursorDir, 'auth.json'), JSON.stringify({ signedOut: true }))
    await writeFile(
      path.join(cursorDir, 'auth.dpapi'),
      JSON.stringify({ version: 1, dpapi: Buffer.from('stale').toString('base64') }),
    )

    const dpapiUnprotect = vi.fn(async () => JSON.stringify({ accessToken: 'stale-token' }))
    const windowsCredential = vi.fn(async () => ({
      secret: JSON.stringify({ accessToken: 'stale-vault-token' }),
    }))

    await expect(
      readCursorUsage(
        winPlace(home, {
          env: { APPDATA: appData },
          fetch: cursorDashboardFetch('stale-token'),
          dpapiUnprotect,
          windowsCredential,
        }),
      ),
    ).rejects.toThrow(UsageReadError)

    expect(dpapiUnprotect).not.toHaveBeenCalled()
    expect(windowsCredential).not.toHaveBeenCalled()
  })

  it('does not invoke DPAPI or Credential Manager when neither auth.json nor auth.dpapi exists', async () => {
    const { home, appData } = await makeWindowsCursorDir()
    const dpapiUnprotect = vi.fn(async () => '')
    const windowsCredential = vi.fn(async () => ({ missing: true as const }))

    await expect(
      readCursorUsage(
        winPlace(home, {
          env: { APPDATA: appData },
          fetch: cursorDashboardFetch('unused'),
          dpapiUnprotect,
          windowsCredential,
        }),
      ),
    ).rejects.toThrow(UsageReadError)

    expect(dpapiUnprotect).not.toHaveBeenCalled()
    expect(windowsCredential).not.toHaveBeenCalled()
  })

  it('skips Windows OS secret stores when AGENT_CLI_CREDENTIAL_STORE is file or memory', async () => {
    const { home, appData, cursorDir } = await makeWindowsCursorDir()
    await writeFile(
      path.join(cursorDir, 'auth.json'),
      JSON.stringify({ storedIn: 'os-secret-store' }),
    )
    await writeFile(
      path.join(cursorDir, 'auth.dpapi'),
      JSON.stringify({ version: 1, dpapi: Buffer.from('dpapi').toString('base64') }),
    )

    for (const store of ['file', 'memory']) {
      const dpapiUnprotect = vi.fn(async () => JSON.stringify({ accessToken: 'secret-tok' }))
      const windowsCredential = vi.fn(async () => ({
        secret: JSON.stringify({ accessToken: 'secret-tok' }),
      }))

      await expect(
        readCursorUsage(
          winPlace(home, {
            env: { APPDATA: appData, AGENT_CLI_CREDENTIAL_STORE: store },
            fetch: cursorDashboardFetch('secret-tok'),
            dpapiUnprotect,
            windowsCredential,
          }),
        ),
      ).rejects.toThrow(UsageReadError)

      expect(dpapiUnprotect).not.toHaveBeenCalled()
      expect(windowsCredential).not.toHaveBeenCalled()
    }
  })

  it('reads Windows Credential Manager when CURSOR_CLI_WINDOWS_CREDENTIAL_MANAGER=1', async () => {
    const { home, appData, cursorDir } = await makeWindowsCursorDir()
    await writeFile(
      path.join(cursorDir, 'auth.json'),
      JSON.stringify({ storedIn: 'os-secret-store' }),
    )
    await writeFile(
      path.join(cursorDir, 'auth.dpapi'),
      JSON.stringify({ version: 1, dpapi: Buffer.from('unused').toString('base64') }),
    )

    const dpapiUnprotect = vi.fn(async () => JSON.stringify({ accessToken: 'wrong-store-token' }))
    const windowsCredential = vi.fn(async (resource: string, user: string) => {
      expect(resource).toBe('cursor-credentials')
      expect(user).toBe('cursor-user')
      return { secret: JSON.stringify({ accessToken: 'vault-token' }) }
    })

    const usage = await readCursorUsage(
      winPlace(home, {
        env: { APPDATA: appData, CURSOR_CLI_WINDOWS_CREDENTIAL_MANAGER: '1' },
        fetch: cursorDashboardFetch('vault-token', 'Enterprise'),
        dpapiUnprotect,
        windowsCredential,
      }),
    )

    expect(dpapiUnprotect).not.toHaveBeenCalled()
    expect(windowsCredential).toHaveBeenCalledTimes(1)
    expect(usage.tier).toBe('Enterprise')
  })

  it('falls back to Windows Credential Manager when auth.json says os-secret-store and auth.dpapi is absent', async () => {
    const { home, appData, cursorDir } = await makeWindowsCursorDir()
    await writeFile(
      path.join(cursorDir, 'auth.json'),
      JSON.stringify({ storedIn: 'os-secret-store' }),
    )

    const windowsCredential = vi.fn(async () => ({
      secret: JSON.stringify({ accessToken: 'fallback-vault-token' }),
    }))
    const usage = await readCursorUsage(
      winPlace(home, {
        env: { APPDATA: appData },
        fetch: cursorDashboardFetch('fallback-vault-token'),
        windowsCredential,
      }),
    )
    expect(usage.tier).toBe('Pro')
    expect(windowsCredential).toHaveBeenCalledWith('cursor-credentials', 'cursor-user')

    // If the opportunistic PasswordVault fallback fails while auth.dpapi is absent, treat as signed out.
    const failingVault = vi.fn(async () => {
      throw new Error(`PasswordVault failed for ${SECRET}`)
    })
    const err = await readCursorUsage(
      winPlace(home, {
        env: { APPDATA: appData },
        fetch: cursorDashboardFetch('unused'),
        windowsCredential: failingVault,
      }),
    ).catch((caught: unknown) => caught)
    expect(err).toBeInstanceOf(UsageReadError)
    expect(String((err as Error).message)).not.toContain(SECRET)
  })

  it('re-reads a renewed token migrated from auth.json to auth.dpapi after a 401 response', async () => {
    const { home, appData, cursorDir } = await makeWindowsCursorDir()
    const authPath = path.join(cursorDir, 'auth.json')
    const dpapiPath = path.join(cursorDir, 'auth.dpapi')
    await writeFile(authPath, JSON.stringify({ accessToken: 'expired-file-token' }))

    const freshBlob = Buffer.from('fresh-dpapi-blob').toString('base64')
    const dpapiUnprotect = vi.fn(async (rawBlob: string) => {
      expect(rawBlob).toBe(freshBlob)
      return JSON.stringify({ accessToken: 'fresh-dpapi-token' })
    })
    const renew = vi.fn(async () => {
      await writeFile(authPath, JSON.stringify({ storedIn: 'os-secret-store' }))
      await writeFile(dpapiPath, JSON.stringify({ version: 1, dpapi: freshBlob }))
    })

    const usage = await readCursorUsage(
      winPlace(home, {
        env: { APPDATA: appData },
        fetch: cursorDashboardFetch('fresh-dpapi-token'),
        dpapiUnprotect,
        renew,
      }),
    )

    expect(renew).toHaveBeenCalledTimes(1)
    expect(dpapiUnprotect).toHaveBeenCalledTimes(1)
    expect(usage.tier).toBe('Pro')
  })

  it('never leaks DPAPI blobs or decrypted secrets on corrupt files, decryption errors, or invalid payloads', async () => {
    const { home, appData, cursorDir } = await makeWindowsCursorDir()
    const dpapiPath = path.join(cursorDir, 'auth.dpapi')
    await writeFile(
      path.join(cursorDir, 'auth.json'),
      JSON.stringify({ storedIn: 'os-secret-store' }),
    )

    const validBlob = Buffer.from(`encrypted-${SECRET}`).toString('base64')
    const cases: { file: string; unprotect: (blob: string) => Promise<string> }[] = [
      {
        file: `not json ${SECRET}`,
        unprotect: async () => '',
      },
      {
        file: JSON.stringify({ version: 2, dpapi: validBlob }),
        unprotect: async () => '',
      },
      {
        file: JSON.stringify({ version: 1, dpapi: `not-base64!${SECRET}` }),
        unprotect: async () => '',
      },
      {
        file: JSON.stringify({ version: 1, dpapi: validBlob }),
        unprotect: async () => {
          throw new Error(`CryptographicException for ${SECRET}`)
        },
      },
      {
        file: JSON.stringify({ version: 1, dpapi: validBlob }),
        unprotect: async () => `unparseable decrypted payload ${SECRET}`,
      },
      {
        file: JSON.stringify({ version: 1, dpapi: validBlob }),
        unprotect: async () => JSON.stringify([SECRET]),
      },
    ]

    for (const testCase of cases) {
      await writeFile(dpapiPath, testCase.file)
      const caught = await readCursorUsage(
        winPlace(home, {
          env: { APPDATA: appData },
          fetch: cursorDashboardFetch('unused'),
          dpapiUnprotect: testCase.unprotect,
        }),
      ).catch((error: unknown) => error)

      expect(caught).toBeInstanceOf(UsageReadError)
      expect(String((caught as Error).message)).not.toContain(SECRET)
      expect(String((caught as Error).message)).not.toContain(validBlob)
      expect(JSON.stringify(caught)).not.toContain(SECRET)
    }
  })

  it('surfaces noApiKeyUsage when auth.dpapi holds no accessToken and CURSOR_API_KEY is set', async () => {
    const { home, appData, cursorDir } = await makeWindowsCursorDir()
    await writeFile(
      path.join(cursorDir, 'auth.json'),
      JSON.stringify({ storedIn: 'os-secret-store' }),
    )
    await writeFile(
      path.join(cursorDir, 'auth.dpapi'),
      JSON.stringify({ version: 1, dpapi: Buffer.from('apikey-only').toString('base64') }),
    )

    const caught = await readCursorUsage(
      winPlace(home, {
        env: { APPDATA: appData, CURSOR_API_KEY: 'key_abc' },
        fetch: cursorDashboardFetch('unused'),
        dpapiUnprotect: async () => JSON.stringify({ apiKey: 'key_abc' }),
      }),
    ).catch((error: unknown) => error)

    expect(caught).toBeInstanceOf(UsageReadError)
    expect((caught as Error).message).toContain('API key')
  })

  it('never attempts Windows DPAPI decryption on macOS', async () => {
    const { home } = await makeWindowsCursorDir()
    const macDir = path.join(home, '.cursor')
    await mkdir(macDir, { recursive: true })
    await writeFile(path.join(macDir, 'auth.json'), JSON.stringify({ storedIn: 'os-secret-store' }))
    await writeFile(
      path.join(macDir, 'auth.dpapi'),
      JSON.stringify({ version: 1, dpapi: Buffer.from('mac').toString('base64') }),
    )

    const dpapiUnprotect = vi.fn(async () => JSON.stringify({ accessToken: 'should-not-run' }))
    await expect(
      readCursorUsage({
        env: {},
        home,
        platform: 'darwin',
        now: 10_000,
        fetch: cursorDashboardFetch('unused'),
        keychain: async () => ({ missing: true }),
        dpapiUnprotect,
      }),
    ).rejects.toThrow(UsageReadError)

    expect(dpapiUnprotect).not.toHaveBeenCalled()
  })
})

describe('parseDpapiEnvelope and decodePowerShellSecretResponse', () => {
  it('parses a valid version 1 DPAPI envelope including BOM and whitespace', () => {
    const blob = Buffer.from('hello-dpapi').toString('base64')
    expect(parseDpapiEnvelope(`\uFEFF{"version":1,"dpapi":" ${blob} "}`)).toBe(blob)
  })

  it('rejects malformed envelopes without echoing input', () => {
    for (const bad of [
      'not-json',
      '{}',
      '{"version":2,"dpapi":"YWJj"}',
      '{"version":1,"dpapi":""}',
      '{"version":1,"dpapi":"abc"}',
      '{"version":1,"dpapi":"not!base64!"}',
    ]) {
      expect(() => parseDpapiEnvelope(bad)).toThrow(UsageReadError)
    }
  })

  it('decodes UTF-8 base64 payloads, empty payloads, and MISSING markers', () => {
    const payload = JSON.stringify({ accessToken: 'tok-中文-🔑' })
    const encoded = Buffer.from(payload, 'utf8').toString('base64')
    expect(decodePowerShellSecretResponse(`\uFEFFOK:${encoded}\r\n`)).toEqual({ secret: payload })
    expect(decodePowerShellSecretResponse('OK:')).toEqual({ secret: '' })
    expect(decodePowerShellSecretResponse('MISSING\r\n', { allowMissing: true })).toEqual({
      missing: true,
    })
    expect(() => decodePowerShellSecretResponse('MISSING')).toThrow(UsageReadError)
    expect(() => decodePowerShellSecretResponse('ERR:something')).toThrow(UsageReadError)
    expect(() => decodePowerShellSecretResponse('OK:not!base64!')).toThrow(UsageReadError)
    expect(() => decodePowerShellSecretResponse('OK:abc')).toThrow(UsageReadError)
  })
})

describe('parseCursorAbout', () => {
  it('parses standard JSON, BOM/ANSI-prefixed JSON, and warning-prefixed JSON', () => {
    expect(
      parseCursorAbout({
        code: 0,
        stdout: JSON.stringify({ userEmail: 'dev@example.com', subscriptionTier: 'Pro' }),
        stderr: '',
      }),
    ).toEqual({
      state: 'authenticated',
      account: { kind: 'account', label: 'Pro', email: 'dev@example.com' },
    })

    expect(
      parseCursorAbout({
        code: 0,
        stdout:
          '\uFEFF\x1b[33mWarning: {shim notice}\x1b[0m\r\n' +
          JSON.stringify({
            cliVersion: '2026.12.15',
            userEmail: 'win@example.com',
            subscriptionTier: 'Pro',
          }),
        stderr: '',
      }),
    ).toEqual({
      state: 'authenticated',
      account: { kind: 'account', label: 'Pro', email: 'win@example.com' },
    })
  })

  it('keeps authenticated state when subscriptionTier is present even if userEmail is null', () => {
    expect(
      parseCursorAbout({
        code: 0,
        stdout: JSON.stringify({ userEmail: null, subscriptionTier: 'Pro' }),
        stderr: '',
      }),
    ).toEqual({
      state: 'authenticated',
      account: { kind: 'account', label: 'Pro', email: null },
    })
  })

  it('detects signed-out state from null userEmail or auth-required messages, and returns null on unknown errors', () => {
    expect(
      parseCursorAbout({
        code: 0,
        stdout: JSON.stringify({ userEmail: null, subscriptionTier: null }),
        stderr: '',
      }),
    ).toEqual({ state: 'unauthenticated', account: null })

    expect(
      parseCursorAbout({
        code: 1,
        stdout: '',
        stderr: 'Authentication required. Run cursor-agent login.',
      }),
    ).toEqual({ state: 'unauthenticated', account: null })

    expect(
      parseCursorAbout({
        code: 1,
        stdout: JSON.stringify({ status: 'error', message: 'Failed to get about info: timeout' }),
        stderr: '',
      }),
    ).toBeNull()
  })
})

describe('Codebuddy Code stored sign-in usage reader (#7735)', () => {
  const tempDirs: string[] = []
  const NOW = Date.UTC(2026, 11, 20, 8, 0, 0) // 2026-12-20 16:00:00 UTC+8

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      await rm(dir, { recursive: true, force: true })
    }
  })

  async function writeCodebuddyCreds(
    payload: unknown,
    options?: { logoutMarker?: boolean; platform?: 'darwin' | 'linux' | 'win32' },
  ): Promise<{ home: string; platform: 'darwin' | 'linux' | 'win32'; authFile: string }> {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-codebuddy-usage-'))
    tempDirs.push(home)
    const platform = options?.platform ?? 'linux'
    const authFile = codebuddyCredentialFile({}, home, platform)
    await mkdir(path.dirname(authFile), { recursive: true })
    await writeFile(
      authFile,
      typeof payload === 'string' ? payload : JSON.stringify(payload),
      'utf8',
    )
    if (options?.logoutMarker) {
      await writeFile(codebuddyLogoutMarkerFile(authFile), 'logout-marker', 'utf8')
    }
    return { home, platform, authFile }
  }

  it('validates Codebuddy origins strictly and parses Beijing-time and epoch billing timestamps', () => {
    expect(resolveCodebuddyOrigin('www.codebuddy.cn')).toBe('https://www.codebuddy.cn')
    expect(resolveCodebuddyOrigin('WWW.CODEBUDDY.AI.')).toBe('https://www.codebuddy.ai')
    expect(resolveCodebuddyOrigin('copilot.tencent.com')).toBe('https://copilot.tencent.com')
    expect(resolveCodebuddyOrigin('sub.codebuddy.ai')).toBe('https://sub.codebuddy.ai')
    expect(resolveCodebuddyOrigin('evil-codebuddy.ai')).toBeNull()
    expect(resolveCodebuddyOrigin('codebuddy.ai:8443')).toBeNull()
    expect(resolveCodebuddyOrigin('https://www.codebuddy.ai')).toBeNull()
    expect(resolveCodebuddyOrigin('')).toBeNull()
    expect(resolveCodebuddyOrigin(null)).toBeNull()

    // 2026-12-31 23:59:59 UTC+8 == 2026-12-31T15:59:59Z
    expect(parseCodebuddyBillingTime('2026-12-31 23:59:59')).toBe(
      Date.UTC(2026, 11, 31, 15, 59, 59),
    )
    expect(parseCodebuddyBillingTime('2026-02-31 23:59:59')).toBeNull()
    expect(parseCodebuddyBillingTime(1_798_732_799)).toBe(1_798_732_799_000)
    expect(parseCodebuddyBillingTime(1_798_732_799_000)).toBe(1_798_732_799_000)
    expect(parseCodebuddyBillingTime('1798732799000')).toBe(1_798_732_799_000)
    expect(parseCodebuddyBillingTime('2026-12-31T15:59:59Z')).toBe(
      Date.UTC(2026, 11, 31, 15, 59, 59),
    )
    expect(parseCodebuddyBillingTime(0)).toBeNull()
    expect(parseCodebuddyBillingTime('')).toBeNull()
  })

  it('reads personal plan credits and earliest non-slice package expiry date across free and paid packages', async () => {
    const { home, platform } = await writeCodebuddyCreds({
      auth: {
        accessToken: SECRET,
        domain: 'www.codebuddy.ai',
        expiresAt: NOW + 3_600_000,
      },
      account: {
        uid: 'u-100',
        nickname: 'Alice',
      },
    })

    const calls: { url: string; headers: Headers; body: unknown }[] = []
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const headers = new Headers(init?.headers)
      const body = init?.body ? JSON.parse(String(init.body)) : null
      calls.push({ url, headers, body })

      if (url === 'https://www.codebuddy.ai/billing/meter/get-user-resource-summary') {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              SubscriptionPackageName: 'Pro',
              IsPaidUser: true,
              Packages: [
                {
                  PackageCode: 'TCACA_code_002_AkiJS3ZHF5',
                  CycleTotalCapacity: '1000',
                  CycleRemainCapacity: '650.5',
                  CycleUsedCapacity: '349.5',
                },
                {
                  PackageCode: 'TCACA_code_006_DbXS0lrypC',
                  CycleTotalCapacity: '200',
                  CycleRemainCapacity: '100',
                  CycleUsedCapacity: '100',
                },
              ],
            },
          }),
          { status: 200 },
        )
      }
      if (url === 'https://www.codebuddy.ai/billing/meter/get-user-resource-free-packages') {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              Accounts: [
                // Daily slice resource must be excluded from expiry tracking.
                {
                  ResourceId: 'slice-1',
                  CapacityType: 4,
                  SlicePeriodUsageDetails: [{ used: 1 }],
                  CapacitySizePrecise: '50',
                  CapacityRemainPrecise: '40',
                  ExpiredTime: '2026-12-20 23:59:59',
                },
                // Gift package expiring later.
                {
                  ResourceId: 'gift-1',
                  CapacitySizePrecise: '200',
                  CapacityRemainPrecise: '100',
                  DeductionEndTime: '2027-01-15 23:59:59',
                },
                // Placeholder far-future expiry treated as never expiring.
                {
                  ResourceId: 'forever-1',
                  CapacitySizePrecise: '10',
                  CapacityRemainPrecise: '10',
                  ExpiredTime: '2049-12-31 23:59:59',
                },
              ],
            },
          }),
          { status: 200 },
        )
      }
      if (url === 'https://www.codebuddy.ai/billing/meter/get-user-resource-paid-packages') {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              Accounts: [
                // Duplicate of gift-1 must be deduped by ResourceId.
                {
                  ResourceId: 'gift-1',
                  CapacitySizePrecise: '200',
                  CapacityRemainPrecise: '100',
                  DeductionEndTime: '2026-12-22 23:59:59',
                },
                // Monthly subscription: resource expires in 2035, but current cycle ends Dec 31.
                {
                  ResourceId: 'pro-1',
                  CycleCapacityRemainPrecise: '650.5',
                  ExpiredTime: '2035-12-31 23:59:59',
                  CycleEndTime: '2026-12-31 23:59:59',
                },
              ],
            },
          }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 404 })
    }) as unknown as typeof globalThis.fetch

    const usage = await readCodebuddyUsage({ env: {}, home, platform, now: NOW, fetch })
    const expectedExpiry = Date.UTC(2026, 11, 31, 15, 59, 59)

    expect(calls.map((c) => c.url)).toEqual([
      'https://www.codebuddy.ai/billing/meter/get-user-resource-summary',
      'https://www.codebuddy.ai/billing/meter/get-user-resource-free-packages',
      'https://www.codebuddy.ai/billing/meter/get-user-resource-paid-packages',
    ])
    for (const call of calls) {
      expect(call.headers.get('authorization')).toBe(`Bearer ${SECRET}`)
      expect(call.headers.get('x-user-id')).toBe('u-100')
      expect(call.headers.get('x-domain')).toBe('www.codebuddy.ai')
      expect(call.headers.get('x-product')).toBe('SaaS')
    }
    expect(usage).toEqual({
      accountId: expect.stringMatching(/^[0-9a-f]{64}$/),
      tier: 'Codebuddy Pro',
      limits: [
        {
          window: 'monthly',
          label: 'Monthly',
          usedPercent: (449.5 / 1200) * 100,
          resetsAt: expectedExpiry,
          state: 'ok',
          observedAt: NOW,
          amount: { used: 449.5, total: 1200, unit: 'credits' },
        },
      ],
      balances: [
        {
          label: 'Balance',
          amount: 750.5,
          currency: 'credits',
          expiresAt: expectedExpiry,
        },
      ],
    })
  })

  it('degrades gracefully to summary credits when package detail lookup fails', async () => {
    const { home, platform } = await writeCodebuddyCreds({
      auth: { accessToken: SECRET, domain: 'www.codebuddy.cn' },
      account: { uid: 42 },
    })

    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith('/get-user-resource-summary')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              SubscriptionPackageName: '体验版',
              IsPaidUser: false,
              Packages: [
                {
                  PackageCode: 'TCACA_code_008_cfWoLwvjU4',
                  CycleTotalCapacity: 100,
                  CycleRemainCapacity: 60,
                  CycleUsedCapacity: 40,
                },
              ],
            },
          }),
          { status: 200 },
        )
      }
      return new Response('{"code":500}', { status: 500 })
    }) as unknown as typeof globalThis.fetch

    const usage = await readCodebuddyUsage({ env: {}, home, platform, now: NOW, fetch })
    expect(usage).toEqual({
      accountId: expect.stringMatching(/^[0-9a-f]{64}$/),
      tier: 'Codebuddy 体验版',
      limits: [
        {
          window: 'monthly',
          label: 'Monthly',
          usedPercent: 40,
          resetsAt: null,
          state: 'ok',
          observedAt: NOW,
          amount: { used: 40, total: 100, unit: 'credits' },
        },
      ],
      balances: [{ label: 'Balance', amount: 60, currency: 'credits' }],
    })
  })

  it('reads enterprise finite quota with cycleEndTime expiry and unlimited enterprise plans', async () => {
    const { home, platform } = await writeCodebuddyCreds({
      auth: { accessToken: SECRET, domain: 'copilot.tencent.com' },
      account: { uid: 'ent-user', enterpriseId: 'ent-99' },
    })

    const finiteFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const headers = new Headers(init?.headers)
      expect(url).toBe('https://copilot.tencent.com/v2/billing/meter/get-enterprise-user-usage')
      expect(headers.get('x-enterprise-id')).toBe('ent-99')
      expect(headers.get('x-tenant-id')).toBe('ent-99')
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            limit_num: '500',
            used_num: '125',
            cycleEndTime: '2026-12-31 23:59:59',
          },
        }),
        { status: 200 },
      )
    }) as unknown as typeof globalThis.fetch

    const expectedExpiry = Date.UTC(2026, 11, 31, 15, 59, 59)
    const finiteUsage = await readCodebuddyUsage({
      env: {},
      home,
      platform,
      now: NOW,
      fetch: finiteFetch,
    })
    expect(finiteUsage).toEqual({
      accountId: expect.stringMatching(/^[0-9a-f]{64}$/),
      limits: [
        {
          window: 'monthly',
          label: 'Monthly',
          usedPercent: 25,
          resetsAt: expectedExpiry,
          state: 'ok',
          observedAt: NOW,
          amount: { used: 125, total: 500, unit: 'credits' },
        },
      ],
      balances: [{ label: 'Balance', amount: 375, currency: 'credits', expiresAt: expectedExpiry }],
    })

    const unlimitedFetch = reply(JSON.stringify({ code: 0, data: { limitNum: -1, credit: 42 } }))
    const unlimitedUsage = await readCodebuddyUsage({
      env: {},
      home,
      platform,
      now: NOW,
      fetch: unlimitedFetch,
    })
    expect(unlimitedUsage).toEqual({
      accountId: expect.stringMatching(/^[0-9a-f]{64}$/),
      limits: [
        {
          window: 'unlimited',
          label: 'Unlimited',
          usedPercent: 0,
          resetsAt: null,
          state: 'ok',
          observedAt: NOW,
        },
      ],
      balances: [],
    })
  })

  it('enforces logout marker, domain allowlist, expiry, encryption, and API-key isolation without leaking secrets', async () => {
    const fetch = reply('{}')

    // 1. Logout marker present -> treated as signed out without reading or sending token.
    const loggedOut = await writeCodebuddyCreds(
      { auth: { accessToken: SECRET, domain: 'www.codebuddy.ai' }, account: { uid: 'u1' } },
      { logoutMarker: true },
    )
    await expect(
      readCodebuddyUsage({
        env: {},
        home: loggedOut.home,
        platform: loggedOut.platform,
        now: NOW,
        fetch,
      }),
    ).rejects.toThrow(/not signed in/i)

    // 2. Untrusted domain -> refused before any network request.
    const badDomain = await writeCodebuddyCreds({
      auth: { accessToken: SECRET, domain: 'evil.example.com' },
      account: { uid: 'u1' },
    })
    await expect(
      readCodebuddyUsage({
        env: {},
        home: badDomain.home,
        platform: badDomain.platform,
        now: NOW,
        fetch,
      }),
    ).rejects.toThrow(UsageReadError)

    // 3. Expired access token -> refused without refreshing or sending token.
    const expired = await writeCodebuddyCreds({
      auth: {
        accessToken: SECRET,
        domain: 'www.codebuddy.ai',
        lastRefreshTime: NOW - 7_200_000,
        expiresIn: 3600,
      },
      account: { uid: 'u1' },
    })
    await expect(
      readCodebuddyUsage({
        env: {},
        home: expired.home,
        platform: expired.platform,
        now: NOW,
        fetch,
      }),
    ).rejects.toThrow(/expired/i)

    // 4. Encrypted WorkBuddy envelope -> storedUnreadable without crashing.
    const encrypted = await writeCodebuddyCreds({
      auth: { accessToken: { $wbEncrypted: 'ciphertext' }, domain: 'www.codebuddy.ai' },
      account: { uid: 'u1' },
    })
    await expect(
      readCodebuddyUsage({
        env: {},
        home: encrypted.home,
        platform: encrypted.platform,
        now: NOW,
        fetch,
      }),
    ).rejects.toThrow(/could not be read/i)

    // 5. Key-only / in-memory env overrides -> refused before touching global auth file.
    for (const env of [
      { CODEBUDDY_CREDENTIALS_IN_MEMORY: '1' },
      { CODEBUDDY_API_KEY: 'cb-key' },
      { CODEBUDDY_AUTH_TOKEN: 'cb-tok' },
    ]) {
      await expect(
        readCodebuddyUsage({
          env,
          home: loggedOut.home,
          platform: loggedOut.platform,
          now: NOW,
          fetch,
        }),
      ).rejects.toThrow(/API key/i)
    }

    expect(fetch).not.toHaveBeenCalled()

    // 6. Business error never leaks the access token or echoed response text.
    const valid = await writeCodebuddyCreds({
      auth: { accessToken: SECRET, domain: 'www.codebuddy.ai' },
      account: { uid: 'u1' },
    })
    const err = await readCodebuddyUsage({
      env: {},
      home: valid.home,
      platform: valid.platform,
      now: NOW,
      fetch: reply(JSON.stringify({ code: 40001, msg: `invalid ${SECRET}` })),
    }).catch((caught: unknown) => caught)
    expect(err).toBeInstanceOf(UsageReadError)
    expect(String((err as Error).message)).not.toContain(SECRET)

    // 7. parseCodebuddyPackageExpiries rejects non-zero envelope codes cleanly.
    expect(parseCodebuddyPackageExpiries([{ code: 1, msg: 'err' }], NOW)).toBeNull()
  })
})

// Every case uses a made-up sign-in in a temporary home.
describe('a short-lived token past its time', () => {
  const NOW = Date.UTC(2026, 11, 24)
  const dirs: string[] = []
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  const harnesses = {
    Cline: {
      read: readClineUsage,
      file: (home: string) => path.join(home, '.cline', 'data', 'settings', 'providers.json'),
      stored: (auth: Record<string, unknown>) => ({ providers: { cline: { settings: { auth } } } }),
    },
    Codebuddy: {
      read: readCodebuddyUsage,
      file: (home: string) => codebuddyCredentialFile({}, home, 'linux'),
      stored: (auth: Record<string, unknown>) => ({
        auth: { domain: 'www.codebuddy.ai', ...auth },
        account: { uid: 'u1' },
      }),
    },
  }

  async function failure(
    name: keyof typeof harnesses,
    auth: Record<string, unknown>,
    fetch: typeof globalThis.fetch,
  ): Promise<{ error: unknown; kept: boolean }> {
    const { read, file, stored } = harnesses[name]
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-renewal-'))
    dirs.push(home)
    const text = JSON.stringify(stored({ accessToken: SECRET, ...auth }))
    await mkdir(path.dirname(file(home)), { recursive: true })
    await writeFile(file(home), text)
    const error = await read({ env: {}, home, platform: 'linux', now: NOW, fetch }).catch(
      (caught: unknown) => caught,
    )
    return { error, kept: (await readFile(file(home), 'utf8')) === text }
  }

  describe.each(['Cline', 'Codebuddy'] as const)('of %s', (name) => {
    const refreshToken = 'fake-refresh'

    it('waits for the next run, without asking the vendor or touching the sign-in', async () => {
      const fetch = reply('{}')
      const { error, kept } = await failure(name, { refreshToken, expiresAt: NOW - 1 }, fetch)
      expect(error).toBeInstanceOf(RenewalDueError)
      expect(fetch).not.toHaveBeenCalled()
      expect(kept).toBe(true)
    })

    it.each([
      ['no refresh token is left', { expiresAt: NOW - 1 }],
      ['the vendor refuses one still in its time', { refreshToken, expiresAt: NOW + 60_000 }],
    ])('has expired when %s', async (_case, auth) => {
      const { error } = await failure(name, auth, reply('{}', 401))
      expect(error).toBeInstanceOf(UsageReadError)
      expect(error).not.toBeInstanceOf(RenewalDueError)
      expect((error as Error).message).toMatch(/sign-in has expired/)
    })
  })

  it('has expired when the refresh token of Codebuddy ran out too', async () => {
    const auth = { refreshToken: 'fake', expiresAt: NOW - 2, refreshExpiresAt: NOW - 1 }
    const { error } = await failure('Codebuddy', auth, reply('{}'))
    expect(error).not.toBeInstanceOf(RenewalDueError)
    expect((error as Error).message).toMatch(/sign-in has expired/)
  })
})

describe('Kiro CLI credits', () => {
  const NOW = Date.UTC(2026, 11, 20)
  const RESET = Date.UTC(2027, 0, 1)
  const ENDS = Date.UTC(2027, 1, 1)
  const dirs: string[] = []
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  const answer = (credits: Record<string, unknown> = {}, root: Record<string, unknown> = {}) => ({
    nextDateReset: RESET / 1000,
    subscriptionInfo: { subscriptionTitle: 'KIRO PRO' },
    usageBreakdownList: [
      {
        resourceType: 'CREDIT',
        currentUsage: 12,
        currentUsageWithPrecision: 12.5,
        usageLimit: 1000,
        usageLimitWithPrecision: 1000,
        ...credits,
      },
    ],
    ...root,
  })
  const bonus = {
    displayName: 'Welcome bonus',
    status: 'ACTIVE',
    currentUsage: 100,
    usageLimit: 500,
    expiresAt: ENDS / 1000,
  }

  it('reads the plan, the credits and active bonus credits as a resource_pack without duplicating them in balances', () => {
    expect(parseKiroUsage(answer({ bonuses: [bonus] }), NOW)).toMatchObject({
      tier: 'KIRO PRO',
      limits: [
        {
          window: 'monthly',
          amount: { used: 12.5, total: 1000, unit: 'credits' },
          resetsAt: RESET,
        },
        {
          window: 'resource_pack',
          label: 'Resource pack',
          amount: { used: 100, total: 500, unit: 'credits' },
          resetsAt: ENDS,
          state: 'ok',
        },
      ],
      balances: [{ label: 'Balance', amount: 987.5, currency: 'credits' }],
    })
  })

  it('keeps Kiro active via resource_pack when monthly credits reach 0%, aggregates active bonuses, and ignores expired or depleted bonuses (#11739)', () => {
    const LATER = Date.UTC(2027, 2, 1)
    const EXPIRED = Date.UTC(2026, 11, 1)

    // 1. Monthly exhausted + active bonus -> extraUsage on monthly + active resource_pack; not treated as exhausted.
    const covered = parseKiroUsage(
      answer({
        currentUsage: 1000,
        currentUsageWithPrecision: 1000,
        bonuses: [
          {
            displayName: 'Kiro bonus',
            status: 'ACTIVE',
            currentUsageWithPrecision: 546.18,
            usageLimitWithPrecision: 10000,
            expiresAt: LATER / 1000,
          },
          {
            displayName: 'Earlier bonus',
            status: 'ACTIVE',
            currentUsageWithPrecision: 100,
            usageLimitWithPrecision: 500,
            expiresAt: ENDS / 1000,
          },
          {
            displayName: 'Expired bonus',
            status: 'ACTIVE',
            currentUsageWithPrecision: 10,
            usageLimitWithPrecision: 500,
            expiresAt: EXPIRED / 1000,
          },
          {
            displayName: 'Inactive bonus',
            status: 'EXHAUSTED',
            currentUsageWithPrecision: 0,
            usageLimitWithPrecision: 500,
            expiresAt: LATER / 1000,
          },
          {
            displayName: 'Depleted bonus',
            status: 'ACTIVE',
            currentUsageWithPrecision: 300,
            usageLimitWithPrecision: 300,
            expiresAt: ENDS / 1000,
          },
        ],
      }),
      NOW,
    )
    expect(covered?.limits).toMatchObject([
      {
        window: 'monthly',
        state: 'reached',
        extraUsage: true,
        amount: { used: 1000, total: 1000, unit: 'credits' },
      },
      {
        window: 'resource_pack',
        label: 'Resource pack',
        state: 'ok',
        resetsAt: ENDS,
        amount: { used: 646.18, total: 10500, unit: 'credits' },
      },
    ])
    expect(covered?.balances).toEqual([{ label: 'Balance', amount: 0, currency: 'credits' }])
    expect(holdingLimit(covered!.limits, undefined, NOW)).toBeNull()
    expect(
      summarizeAgentPlanLimits(covered!.limits, { harnessId: 'kiro', now: NOW }).primary?.window,
    ).toBe('resource_pack')
    expect(selectActiveModelLimit(covered!.limits, NOW)?.window).toBe('resource_pack')

    // 2. Monthly exhausted + only expired/depleted bonuses -> no resource_pack, no extraUsage, still exhausted.
    const exhausted = parseKiroUsage(
      answer({
        currentUsage: 1000,
        currentUsageWithPrecision: 1000,
        bonuses: [
          {
            displayName: 'Expired',
            status: 'ACTIVE',
            currentUsageWithPrecision: 0,
            usageLimitWithPrecision: 500,
            expiresAt: EXPIRED / 1000,
          },
          {
            displayName: 'Spent',
            status: 'ACTIVE',
            currentUsageWithPrecision: 500,
            usageLimitWithPrecision: 500,
            expiresAt: LATER / 1000,
          },
        ],
      }),
      NOW,
    )
    expect(exhausted?.limits).toHaveLength(1)
    expect(exhausted?.limits[0]).toMatchObject({ window: 'monthly', state: 'reached' })
    expect(exhausted?.limits[0]?.extraUsage).toBeUndefined()
    expect(holdingLimit(exhausted!.limits, undefined, NOW)).toMatchObject({
      limit: { window: 'monthly' },
      reached: true,
    })
  })

  it('reads a reply without bonuses, and tells when paid overage is on', () => {
    expect(parseKiroUsage(answer(), NOW)?.balances).toEqual([
      { label: 'Balance', amount: 987.5, currency: 'credits' },
    ])
    const paid = parseKiroUsage(
      answer(
        { currentUsageWithPrecision: 1010, overageCharges: 0.4, currency: 'USD' },
        { overageConfiguration: { overageStatus: 'ENABLED' } },
      ),
      NOW,
    )
    expect(paid?.limits).toMatchObject([{ state: 'reached', extraUsage: true }])
    expect(paid?.balances).toEqual([
      { label: 'Balance', amount: 0, currency: 'credits' },
      { label: 'Paid overage on', amount: 0.4, currency: 'USD' },
    ])
  })

  it('leaves out what it does not know', () => {
    const plain = parseKiroUsage(answer({ bonuses: [bonus] }), NOW)
    const more = answer({ bonuses: [{ ...bonus, tint: { a: 1 } }], tint: [1] }, { tint: 'x' })
    more.usageBreakdownList.unshift({ resourceType: 'TINT', currentUsage: 3 } as never)
    expect(parseKiroUsage(more, NOW)).toEqual(plain)
    expect(parseKiroUsage({ tint: 1 }, NOW)).toBeNull()
  })

  /** A CLI database of the test's own with this social sign-in; none without one. */
  async function kiroPlace(
    token: Record<string, unknown> | null,
    fetch: typeof globalThis.fetch,
  ): Promise<SignInPlace> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-kiro-usage-'))
    dirs.push(dir)
    const file = path.join(dir, 'data.sqlite3')
    const db = new DatabaseSync(file)
    db.exec('CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT)')
    if (token) {
      db.prepare('INSERT INTO auth_kv VALUES (?, ?)').run(
        'kirocli:social:token',
        JSON.stringify(token),
      )
    }
    db.close()
    return { env: { KIRO_TEST_DB_PATH: file }, home: dir, platform: 'linux', now: NOW, fetch }
  }
  const signIn = {
    access_token: SECRET,
    refresh_token: 'never-sent',
    expires_at: '2026-12-21T00:00:00Z',
    region: 'us-east-1',
  }

  it("sends the token only to AWS in the sign-in's region", async () => {
    const profile_arn = 'arn:aws:codewhisperer:eu-central-1:123456789012:profile/ABC'
    for (const [token, host] of [
      [signIn, 'q.us-east-1.amazonaws.com'],
      [{ ...signIn, profile_arn }, 'q.eu-central-1.amazonaws.com'],
    ] as const) {
      const fetch = reply(JSON.stringify(answer()))
      const usage = await readKiroUsage(await kiroPlace(token, fetch))
      expect(usage.tier).toBe('KIRO PRO')
      expect(fetch).toHaveBeenCalledTimes(1)
      const [url, init] = vi.mocked(fetch).mock.calls[0]!
      expect(url).toBe(`https://${host}/`)
      expect(init?.redirect).toBe('error')
      expect(JSON.stringify(init)).not.toContain('never-sent')
    }
    const fetch = reply('{}')
    const elsewhere = { ...signIn, region: 'evil.example/#' }
    await expect(readKiroUsage(await kiroPlace(elsewhere, fetch))).rejects.toThrow(UsageReadError)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('waits for Kiro CLI to renew when only access_token expired and refresh_token is valid', async () => {
    const unsent = reply('{}')
    const place = await kiroPlace({ ...signIn, expires_at: '2026-12-19T00:00:00Z' }, unsent)
    const dbFile = place.env.KIRO_TEST_DB_PATH!
    const beforeBytes = await readFile(dbFile)
    const error = await readKiroUsage(place).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RenewalDueError)
    expect(unsent).not.toHaveBeenCalled()
    expect((await readFile(dbFile)).equals(beforeBytes)).toBe(true)
  })

  it('asks for Kiro CLI to be run when the sign-in is missing, long-lived token expired or refused', async () => {
    const unsent = reply('{}')
    const noRefresh = {
      access_token: SECRET,
      expires_at: '2026-12-19T00:00:00Z',
      region: 'us-east-1',
    }
    const expiredRefresh = {
      ...signIn,
      expires_at: '2026-12-19T00:00:00Z',
      refresh_expires_at: '2026-12-19T12:00:00Z',
    }
    for (const token of [null, noRefresh, expiredRefresh]) {
      const error = await readKiroUsage(await kiroPlace(token, unsent)).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(UsageReadError)
      expect(error).not.toBeInstanceOf(RenewalDueError)
      expect((error as Error).message).toMatch(/Run Kiro CLI once/)
    }
    expect(unsent).not.toHaveBeenCalled()
    const refused = reply(`{"message":"${SECRET}"}`, 403)
    const error = await readKiroUsage(await kiroPlace(signIn, refused)).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(UsageReadError)
    expect(error).not.toBeInstanceOf(RenewalDueError)
    expect((error as Error).message).toMatch(/Run Kiro CLI once/)
    expect((error as Error).message).not.toContain(SECRET)
  })
})
