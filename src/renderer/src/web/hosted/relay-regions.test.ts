// HostedRelay client-side relay preference: localStorage persistence, endpoint ordering with
// token isolation for own relays, relay.own handling (filtering pinned IP-only relays), speed
// testing, snapshot generation, and change notifications.

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostLink, LinkState } from '@shared/remote/link'
import { decodeRelayBytes, encodeRelayBytes, importRelayKey } from '@shared/remote/relay'
import { REGIONS_CHANNEL_FEATURE, REGION_KEYS } from '@shared/remote/relay-regions'
import vectors from '@shared/remote/relay-vectors.json'
import { HostedAccount, type AccountEnv } from './account'
import { HostedRelay, RELAY_PREFERENCE_STORAGE_KEY } from './relay-regions'

const MAIN = vectors.regions.main
const HK = 'https://hk-1.relay.kettu.sh'
const SH_PINNED = 'https://203.0.113.7:7443'
const OWN_DOMAIN = 'https://own.example.com'
const OWN_IP = 'https://203.0.113.9:8443'
const PIN = vectors.regions.list.regions[1]!.pin!
const KEYS = { ...REGION_KEYS, [vectors.regions.key.id]: vectors.regions.key.publicKey }

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial))
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value)
    },
  }
}

function fakeLink() {
  let state: LinkState = { kind: 'connecting' }
  const messageListeners = new Set<(message: Record<string, unknown>) => void>()
  const stateListeners = new Set<(state: LinkState) => void>()
  const sent: Record<string, unknown>[] = []
  const link = {
    get state() {
      return state
    },
    onMessage: (listener: (message: Record<string, unknown>) => void) => {
      messageListeners.add(listener)
      return () => messageListeners.delete(listener)
    },
    onState: (listener: (s: LinkState) => void) => {
      stateListeners.add(listener)
      listener(state)
      return () => stateListeners.delete(listener)
    },
    send: (message: Record<string, unknown>) => {
      sent.push(message)
    },
  } as unknown as HostLink
  return {
    link,
    sent,
    connect: () => {
      state = {
        kind: 'connected',
        welcome: {
          type: 'welcome',
          protocol: 3,
          role: 'owner',
          host: { name: 'Studio', platform: 'darwin', version: '1.0.0' },
          device: { id: 'dev-1', name: 'Browser' },
          addresses: [],
          terminal: false,
          features: [REGIONS_CHANNEL_FEATURE],
        },
      }
      for (const listener of stateListeners) listener(state)
    },
    emit: (message: Record<string, unknown>) => {
      for (const listener of messageListeners) listener(message)
    },
  }
}

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
  vi.restoreAllMocks()
})

function mockNetwork(
  options: {
    pingDelays?: Record<string, number>
    features?: string[]
    relayToken?: string
    relayTokenGroups?: unknown
    signedRegions?: unknown
  } = {},
) {
  const pinged: string[] = []
  let regionFetches = 0
  const pingDelays = options.pingDelays ?? {}
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    const { origin, pathname } = new URL(url)
    if (pathname === '/v1') {
      return new Response(
        JSON.stringify({
          relay: 'kettu',
          protocol: 1,
          regions: [],
          features: options.features ?? ['regions', 'relay-tokens'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (pathname === '/v1/regions') {
      regionFetches++
      return new Response(JSON.stringify(options.signedRegions ?? vectors.regions.signed), {
        status: 200,
        headers: { 'content-type': 'application/json', etag: '"42"' },
      })
    }
    if (pathname === '/v1/ping') {
      pinged.push(origin)
      const delay = pingDelays[origin] ?? 0
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
      return new Response(null, { status: 204 })
    }
    if (pathname === '/api/v1/relay/token') {
      return new Response(
        JSON.stringify({
          token: options.relayToken ?? 'relay-token',
          expiresAt: Date.now() + 3_600_000,
          ...(options.relayTokenGroups !== undefined
            ? { relayGroups: options.relayTokenGroups }
            : {}),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(null, { status: 404 })
  }) as unknown as typeof fetch
  return { pinged, getRegionFetches: () => regionFetches }
}

describe('HostedRelay preference persistence, routing, and relay.own handling', () => {
  const fakeAccount = {
    accessToken: async () => 'account-access-token',
  } as unknown as HostedAccount

  it('loads and persists RelayPreference safely in storage and handles storage errors', () => {
    const storage = memoryStorage({ [RELAY_PREFERENCE_STORAGE_KEY]: 'official:hk-1' })
    const relay = new HostedRelay(fakeAccount, MAIN, 'https://account.test', KEYS, storage)
    expect(relay.preference()).toEqual({ kind: 'official', id: 'hk-1' })

    let notifications = 0
    relay.onChanged(() => notifications++)
    relay.setPreference('own:https://own.example.com/')
    expect(relay.preference()).toEqual({ kind: 'own', origin: OWN_DOMAIN })
    expect(storage.data.get(RELAY_PREFERENCE_STORAGE_KEY)).toBe(`own:${OWN_DOMAIN}`)
    expect(notifications).toBe(1)

    // Throwing storage never breaks initialization or updates.
    const brokenStorage = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('quota')
      },
    }
    const safe = new HostedRelay(fakeAccount, MAIN, 'https://account.test', KEYS, brokenStorage)
    expect(safe.preference()).toEqual({ kind: 'automatic' })
    expect(() => safe.setPreference('official:main')).not.toThrow()
    expect(safe.preference()).toEqual({ kind: 'official', id: 'main' })
  })

  it('filters pinned IP-only own relays, supports domain own relays with token: null, and orders endpoints by preference', async () => {
    const { pinged, getRegionFetches } = mockNetwork()
    const storage = memoryStorage()
    const relay = new HostedRelay(fakeAccount, MAIN, 'https://account.test', KEYS, storage)

    // Fetch relay token and signed region list.
    expect(await relay.token()).toBe('relay-token')
    await relay.refreshSpeeds()
    expect(relay.source.list).not.toBeNull()

    const { link, sent, connect, emit } = fakeLink()
    relay.attach(link, { id: 'host-1', urls: [MAIN, HK] })
    connect()

    // Host announces its active official regions (pinned SH is dropped in browser).
    emit({
      type: 'relay.regions',
      list: vectors.regions.signed,
      regions: [
        { id: 'main', rtt: 150 },
        { id: 'hk-1', rtt: 20 },
        { id: 'sh-1', rtt: 5 },
      ],
    })
    await expect
      .poll(() => relay.devices.ranked('host-1')?.map((r) => r.id))
      .toEqual(['hk-1', 'main'])

    // Pinned IP-only own relay is ignored by browser.
    emit({
      type: 'relay.own',
      own: { url: OWN_IP, pin: PIN, rtt: 5 },
    })
    expect(relay.snapshot(HK).own).toEqual([])

    // Standard HTTPS domain own relay is accepted and probed without token.
    emit({
      type: 'relay.own',
      own: { url: OWN_DOMAIN, rtt: 5 },
    })
    await expect.poll(() => pinged.includes(OWN_DOMAIN)).toBe(true)

    // Snapshot sorts in-use official regions first, then measured RTT ascending, and filters pinned nodes.
    const snap = relay.snapshot(HK)
    expect(snap.preference).toBe('auto')
    expect(snap.official.map((n) => ({ id: n.id, inUse: n.inUse }))).toEqual([
      { id: 'hk-1', inUse: true },
      { id: 'main', inUse: false },
    ])
    expect(snap.official.some((n) => n.url === SH_PINNED)).toBe(false)
    expect(snap.own).toEqual([{ origin: OWN_DOMAIN, rtt: expect.any(Number), inUse: false }])

    // Manual own preference places own relay first with token: null (credential isolation).
    relay.setPreference(`own:${OWN_DOMAIN}`)
    expect(relay.endpoints('host-1', [MAIN, HK])).toEqual([
      { url: OWN_DOMAIN, token: null },
      { url: HK },
      { url: MAIN },
    ])
    expect(relay.preferredRouteKey('host-1', [MAIN, HK])).toBe(`relay ${OWN_DOMAIN}`)

    // Manual official:main places MAIN first ahead of HK and keeps own as fallback.
    relay.setPreference('official:main')
    expect(relay.endpoints('host-1', [MAIN, HK])).toEqual([
      { url: MAIN },
      { url: HK },
      { url: OWN_DOMAIN, token: null },
    ])
    expect(relay.preferredRouteKey('host-1', [MAIN, HK])).toBe(`relay ${MAIN}`)

    // Manual official:hk-1 pushes updated relay.prefer immediately to connected links.
    const sentBefore = sent.length
    relay.setPreference('official:hk-1')
    expect(sent.length).toBeGreaterThan(sentBefore)
    expect(sent.at(-1)).toMatchObject({
      type: 'relay.prefer',
      regions: ['hk-1', 'main'],
    })

    // refreshSpeeds 即使已有本地清单也会先强制刷新 /v1/regions，再重测官方与自建节点。
    pinged.length = 0
    const fetchesBefore = getRegionFetches()
    await relay.refreshSpeeds()
    expect(getRegionFetches()).toBeGreaterThan(fetchesBefore)
    expect(pinged).toContain(MAIN)
    expect(pinged).toContain(HK)
    expect(pinged).toContain(OWN_DOMAIN)
    expect(pinged).not.toContain(SH_PINNED)

    // Clearing own relay via relay.own removes it from snapshot and endpoints.
    emit({ type: 'relay.own', own: null })
    expect(relay.snapshot(HK).own).toEqual([])

    // Repeated failures on HK deprioritize HK in endpoints() and steer relay.prefer away from HK.
    relay.setPreference('auto')
    expect(relay.endpoints('host-1', [MAIN, HK]).map((e) => e.url)).toEqual([HK, MAIN])
    const sentBeforeFail = sent.length
    relay.failed(HK)
    expect(relay.endpoints('host-1', [MAIN, HK]).map((e) => e.url)).toEqual([MAIN, HK])
    relay.failed(HK)
    expect(sent.length).toBeGreaterThan(sentBeforeFail)
    expect(sent.at(-1)).toMatchObject({
      type: 'relay.prefer',
      regions: ['main'],
    })
  })

  it('supports multi-relay owns, policy priority ordering, and token: null isolation', async () => {
    const OWN_TWO = 'https://own-2.example.com'
    const { pinged } = mockNetwork()
    const storage = memoryStorage()
    const relay = new HostedRelay(fakeAccount, MAIN, 'https://account.test', KEYS, storage)

    expect(await relay.token()).toBe('relay-token')
    await relay.refreshSpeeds()

    const { link, connect, emit } = fakeLink()
    relay.attach(link, { id: 'host-2', urls: [MAIN, HK] })
    connect()

    emit({
      type: 'relay.regions',
      list: vectors.regions.signed,
      regions: [
        { id: 'main', rtt: 150 },
        { id: 'hk-1', rtt: 20 },
      ],
    })
    await expect
      .poll(() => relay.devices.ranked('host-2')?.map((r) => r.id))
      .toEqual(['hk-1', 'main'])

    emit({
      type: 'relay.own',
      own: { url: OWN_DOMAIN, rtt: 30 },
      owns: [
        { id: 'home', name: 'Home VPS', url: OWN_DOMAIN, rtt: 30 },
        { id: 'ip-only', url: OWN_IP, pin: PIN, rtt: 5 },
        { id: 'backup', name: 'Backup VPS', url: OWN_TWO, rtt: 50 },
      ],
      groups: ['community'],
      policy: { mode: 'priority', order: [`own:${OWN_TWO}`, 'community', `own:${OWN_DOMAIN}`] },
    })
    await expect.poll(() => pinged.includes(OWN_TWO)).toBe(true)

    const snap = relay.snapshot(OWN_TWO)
    expect(snap.own).toEqual([
      { id: 'home', name: 'Home VPS', origin: OWN_DOMAIN, rtt: expect.any(Number), inUse: false },
      { id: 'backup', name: 'Backup VPS', origin: OWN_TWO, rtt: expect.any(Number), inUse: true },
    ])

    // Priority policy puts OWN_TWO first, then community cloud regions, then OWN_DOMAIN — all own endpoints keep token: null.
    expect(relay.endpoints('host-2', [MAIN, HK])).toEqual([
      { url: OWN_TWO, token: null },
      { url: HK },
      { url: MAIN },
      { url: OWN_DOMAIN, token: null },
    ])
  })

  it('falls back to verified domain-based active official regions on cold start when ranked is empty', async () => {
    const OFFICIAL_DOMAIN = 'https://sg-official.relay.kettu.sh'
    const OFFICIAL_IP = 'https://203.0.113.8:7443'
    const key = await importRelayKey(decodeRelayBytes(vectors.regions.key.seed)!)
    const payload = encodeRelayBytes(
      new TextEncoder().encode(
        JSON.stringify({
          v: 1,
          serial: vectors.regions.list.serial + 1,
          issuedAt: 1763300000000,
          place: { country: 'SG', asn: 13335 },
          regions: [
            {
              id: 'sg-off',
              name: 'Singapore Official',
              url: OFFICIAL_DOMAIN,
              group: 'official',
              state: 'active',
            },
            {
              id: 'sh-off-ip',
              name: 'Shanghai Official IP',
              url: OFFICIAL_IP,
              pin: PIN,
              group: 'official',
              state: 'active',
            },
            {
              id: 'hk-1',
              name: 'Hong Kong',
              url: HK,
              group: 'community',
              state: 'active',
            },
            {
              id: 'main',
              name: 'Global',
              url: MAIN,
              state: 'active',
            },
          ],
          stun: [],
        }),
      ),
    )
    const sig = encodeRelayBytes(
      await key.sign(new TextEncoder().encode(`${vectors.regions.context}${payload}`)),
    )
    const signedRegions = { key: vectors.regions.key.id, payload, signature: sig }

    mockNetwork({ signedRegions })
    const relay = new HostedRelay(fakeAccount, MAIN, 'https://account.test', KEYS, memoryStorage())
    expect(await relay.token()).toBe('relay-token')
    await relay.refreshSpeeds()
    expect(relay.source.list).not.toBeNull()

    // Official-only host on cold start (no relay.regions received yet, named has only MAIN or empty):
    // must pick verified domain-based official region, exclude pinned bare-IP, and exclude community/MAIN.
    const offLink = fakeLink()
    relay.attach(offLink.link, {
      id: 'host-official-cold',
      urls: [],
      groups: ['official'],
      policy: { mode: 'priority', order: ['official'] },
    })
    expect(relay.devices.ranked('host-official-cold')).toBeNull()
    expect(relay.endpoints('host-official-cold', [MAIN])).toEqual([{ url: OFFICIAL_DOMAIN }])
    expect(relay.endpoints('host-official-cold', [])).toEqual([{ url: OFFICIAL_DOMAIN }])

    // Hybrid official + community host on cold start includes domain official first (priority) then community + MAIN.
    const hybridLink = fakeLink()
    relay.attach(hybridLink.link, {
      id: 'host-hybrid-cold',
      urls: [MAIN],
      groups: ['official', 'community'],
      policy: { mode: 'priority', order: ['official', 'community'] },
    })
    expect(relay.endpoints('host-hybrid-cold', [MAIN])).toEqual([
      { url: OFFICIAL_DOMAIN },
      { url: HK },
      { url: MAIN },
    ])
  })

  it('scores named non-main relays with measured RTT instead of leaving them unmeasured on cold start', async () => {
    const C1 = 'https://c1.o.relay.kettu.sh:24443'
    const C2 = 'https://c2.o.relay.kettu.sh:24443'
    const C3 = 'https://c3.o.relay.kettu.sh:24443'
    const NAMED = 'https://hz-2.cn.relay.kettu.sh:24443'
    const key = await importRelayKey(decodeRelayBytes(vectors.regions.key.seed)!)
    const payload = encodeRelayBytes(
      new TextEncoder().encode(
        JSON.stringify({
          v: 1,
          serial: 3,
          issuedAt: Date.now(),
          place: { country: 'CN', asn: 4134 },
          regions: [
            { id: 'c1', name: 'C1', url: C1, group: 'community', state: 'active' },
            { id: 'c2', name: 'C2', url: C2, group: 'community', state: 'active' },
            { id: 'c3', name: 'C3', url: C3, group: 'community', state: 'active' },
            { id: 'hz-2', name: 'HZ2', url: NAMED, group: 'community', state: 'active' },
            { id: 'main', name: 'Global', url: MAIN, state: 'active' },
          ],
          stun: [],
        }),
      ),
    )
    const sig = encodeRelayBytes(
      await key.sign(new TextEncoder().encode(`${vectors.regions.context}${payload}`)),
    )
    const signedRegions = { key: vectors.regions.key.id, payload, signature: sig }

    mockNetwork({
      signedRegions,
      pingDelays: { [C1]: 30, [C2]: 40, [C3]: 50, [NAMED]: 0 },
    })
    const relay = new HostedRelay(fakeAccount, MAIN, 'https://account.test', KEYS, memoryStorage())
    expect(await relay.token()).toBe('relay-token')
    await relay.refreshSpeeds()
    // Simulate a fast named relay whose RTT was measured directly even if cold-start community cap skipped it.
    vi.spyOn(relay.times, 'rtt').mockImplementation((region) => {
      if (region.url === NAMED) return 5
      if (region.url === C1) return 80
      if (region.url === C2) return 90
      if (region.url === C3) return 100
      return null
    })

    const endpoints = relay.endpoints('host-named-fast', [NAMED, MAIN]).map((e) => e.url)
    expect(endpoints[0]).toBe(NAMED)
  })

  it('propagates relayGroups from /api/v1/relay/token response and kr1 g claim back to HostedAccount', async () => {
    const kr1ProPayload = encodeRelayBytes(
      new TextEncoder().encode(
        JSON.stringify({ k: 'k1', a: 'acct_1', g: ['official', 'community'] }),
      ),
    )
    const kr1ProToken = `kr1.${kr1ProPayload}.sig`

    let storedRecord: unknown = {
      refreshToken: 'r1',
      profile: { id: 'acct_1', email: 'pro@example.com', name: 'Pro', avatarUrl: null },
      subscription: 'active',
      plan: null,
      usage: null,
    }
    const env: AccountEnv = {
      api: {
        exchangeCode: vi.fn(),
        refresh: vi.fn(async () => ({
          accessToken: 'access-1',
          refreshToken: 'r2',
          accessExpiresAt: Date.now() + 3_600_000,
        })),
        revoke: vi.fn(async () => {}),
        me: vi.fn(),
      },
      record: {
        get: async () => storedRecord,
        put: async (value) => {
          storedRecord = structuredClone(value)
        },
        replace: async (value) => {
          storedRecord = structuredClone(value)
          return true
        },
        remove: async () => {
          storedRecord = undefined
        },
      },
      session: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      lock: (work) => work(),
      page: {
        origin: 'https://app.kettu.sh',
        pathname: '/',
        href: 'https://app.kettu.sh/',
        assign: () => {},
      },
      broadcast: () => {},
      changed: () => {},
    }
    const account = new HostedAccount({
      accountUrl: 'https://account.test',
      client: { name: 'Safari', os: 'iPhone', version: '1.0.0' },
      locale: () => 'en',
      env,
    })
    await account.load()
    const before = account.status()
    expect(before.state === 'signed-in' ? before.relayGroups : null).toBeUndefined()

    const emitted: ReturnType<HostedAccount['status']>[] = []
    account.onChanged((status) => emitted.push(status))

    mockNetwork({ relayToken: kr1ProToken, relayTokenGroups: [] })
    const relay = new HostedRelay(account, MAIN, 'https://account.test', KEYS, memoryStorage())
    expect(await relay.token()).toBe(kr1ProToken)
    expect(account.status()).toMatchObject({
      state: 'signed-in',
      relayGroups: ['official', 'community'],
    })
    expect(emitted.at(-1)).toMatchObject({
      state: 'signed-in',
      relayGroups: ['official', 'community'],
    })

    // Also propagates explicit response body relayGroups for non-kr1 tokens.
    const updateRelayGroups = vi.fn(async () => {})
    const freeAccount = {
      accountId: 'acct_free',
      accessToken: async () => 'access-free',
      updateRelayGroups,
    } as unknown as HostedAccount
    mockNetwork({ relayToken: 'opaque-token', relayTokenGroups: ['community'] })
    const freeRelay = new HostedRelay(
      freeAccount,
      MAIN,
      'https://account.test',
      KEYS,
      memoryStorage(),
    )
    expect(await freeRelay.token()).toBe('opaque-token')
    expect(updateRelayGroups).toHaveBeenCalledWith(['community'])

    // Discards token and skips propagation if account signed out while relayToken() was in flight.
    let activeAccountId: string | null = 'acct_race'
    const racedUpdate = vi.fn(async () => {})
    const racedAccount = {
      get accountId() {
        return activeAccountId
      },
      accessToken: async () => 'access-race',
      updateRelayGroups: racedUpdate,
    } as unknown as HostedAccount
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const { pathname } = new URL(String(input))
      if (pathname === '/v1') {
        return new Response(
          JSON.stringify({
            relay: 'kettu',
            protocol: 1,
            regions: [],
            features: ['regions', 'relay-tokens'],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (pathname === '/api/v1/relay/token') {
        activeAccountId = null
        return new Response(
          JSON.stringify({
            token: kr1ProToken,
            expiresAt: Date.now() + 3_600_000,
            relayGroups: ['official', 'community'],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(null, { status: 404 })
    }) as unknown as typeof fetch
    const racedRelay = new HostedRelay(
      racedAccount,
      MAIN,
      'https://account.test',
      KEYS,
      memoryStorage(),
    )
    expect(await racedRelay.token()).toBeNull()
    expect(racedUpdate).not.toHaveBeenCalled()
  })

  it('loads signed regions on demand via ensureRegions() and scopes initial pairing endpoints to v5 groups respecting entitlement (#11361)', async () => {
    const OFFICIAL_DOMAIN = 'https://sg-official.relay.kettu.sh'
    const REMOTE_OFFICIAL = 'https://hz-2.cn.relay.kettu.sh:24443'
    const OFFICIAL_IP = 'https://203.0.113.8:7443'
    const key = await importRelayKey(decodeRelayBytes(vectors.regions.key.seed)!)
    const payload = encodeRelayBytes(
      new TextEncoder().encode(
        JSON.stringify({
          v: 1,
          serial: vectors.regions.list.serial + 2,
          issuedAt: 1763300000000,
          place: { country: 'SG', asn: 13335 },
          regions: [
            {
              id: 'sg-off',
              name: 'Singapore Official',
              url: OFFICIAL_DOMAIN,
              group: 'official',
              state: 'active',
            },
            {
              id: 'sh-off-ip',
              name: 'Shanghai Official IP',
              url: OFFICIAL_IP,
              pin: PIN,
              group: 'official',
              state: 'active',
            },
            { id: 'hk-1', name: 'Hong Kong', url: HK, group: 'community', state: 'active' },
            { id: 'main', name: 'Global', url: MAIN, state: 'active' },
          ],
          stun: [],
        }),
      ),
    )
    const sig = encodeRelayBytes(
      await key.sign(new TextEncoder().encode(`${vectors.regions.context}${payload}`)),
    )
    const signedRegions = { key: vectors.regions.key.id, payload, signature: sig }

    const kr1ProPayload = encodeRelayBytes(
      new TextEncoder().encode(
        JSON.stringify({ k: 'k1', a: 'acct_pro', g: ['official', 'community'] }),
      ),
    )
    const kr1ProToken = `kr1.${kr1ProPayload}.sig`
    mockNetwork({ signedRegions, relayToken: kr1ProToken })

    const proAccount = {
      accountId: 'acct_pro',
      accessToken: async () => 'access-pro',
      status: () => ({ state: 'signed-in', relayGroups: ['official', 'community'] }),
    } as unknown as HostedAccount
    const proRelay = new HostedRelay(
      proAccount,
      MAIN,
      'https://account.test',
      KEYS,
      memoryStorage(),
    )
    expect(proRelay.source.list).toBeNull()
    expect(await proRelay.token()).toBe(kr1ProToken)
    expect(proRelay.entitledGroups()).toEqual(['official', 'community'])

    // ensureRegions loads the verified signed list on demand when not yet loaded.
    const loaded = await proRelay.ensureRegions()
    expect(loaded?.some((r) => r.url === OFFICIAL_DOMAIN)).toBe(true)

    // Before attach(), pairingRegions applies v5 official-only groups: excludes main/community,
    // keeps verified domain official nodes and trusted cross-region named official URLs, and
    // rejects untrusted external URLs.
    const officialPairing = proRelay.pairingRegions({ groups: ['official'] })
    expect(
      officialPairing.endpoints('unattached-host', [
        REMOTE_OFFICIAL,
        HK,
        MAIN,
        'https://evil.example.com',
      ]),
    ).toEqual([{ url: OFFICIAL_DOMAIN }, { url: REMOTE_OFFICIAL }])
    expect(officialPairing.endpoints('unattached-host', [MAIN])).toEqual([{ url: OFFICIAL_DOMAIN }])
    // Does not mutate attached host state for subsequent un-scoped queries.
    expect(proRelay.endpoints('unattached-host', [MAIN]).map((e) => e.url)).toContain(MAIN)

    // Confirmed community-only Free account never dials official nodes even for v5 official groups.
    const kr1FreePayload = encodeRelayBytes(
      new TextEncoder().encode(JSON.stringify({ k: 'k1', a: 'acct_free', g: ['community'] })),
    )
    const kr1FreeToken = `kr1.${kr1FreePayload}.sig`
    mockNetwork({ signedRegions, relayToken: kr1FreeToken })
    const freeAccount = {
      accountId: 'acct_free',
      accessToken: async () => 'access-free',
      status: () => ({ state: 'signed-in', relayGroups: ['community'] }),
    } as unknown as HostedAccount
    const freeRelay = new HostedRelay(
      freeAccount,
      MAIN,
      'https://account.test',
      KEYS,
      memoryStorage(),
    )
    expect(await freeRelay.token()).toBe(kr1FreeToken)
    await freeRelay.ensureRegions()
    expect(freeRelay.entitledGroups()).toEqual(['community'])
    expect(
      freeRelay
        .pairingRegions({ groups: ['official'] })
        .endpoints('unattached-host', [REMOTE_OFFICIAL, MAIN]),
    ).toEqual([])
  })

  it('deduplicates concurrent token() exchanges and honors 429 retryAfter backoff', async () => {
    let exchangeCalls = 0
    let respond429 = false
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = new URL(String(input))
        if (url.pathname === '/v1') {
          return new Response(
            JSON.stringify({
              relay: 'kettu',
              protocol: 1,
              regions: [],
              features: ['regions', 'relay-tokens'],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url.pathname === '/api/v1/relay/token') {
          exchangeCalls++
          if (respond429) {
            return new Response(
              JSON.stringify({ error: 'rate_limited', message: 'slow down', retryAfter: 120 }),
              {
                status: 429,
                headers: { 'content-type': 'application/json', 'retry-after': '120' },
              },
            )
          }
          await new Promise((r) => setTimeout(r, 10))
          return new Response(
            JSON.stringify({
              token: 'relay-dedup',
              expiresAt: Date.now() + 12 * 3_600_000,
              expiresIn: 43_200,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response(null, { status: 404 })
      }),
    )

    const relay = new HostedRelay(fakeAccount, MAIN, 'https://account.test', KEYS, memoryStorage())
    const [t1, t2, t3] = await Promise.all([relay.token(), relay.token(), relay.token()])
    expect([t1, t2, t3]).toEqual(['relay-dedup', 'relay-dedup', 'relay-dedup'])
    expect(exchangeCalls).toBe(1)

    // A fresh instance receiving 429 backs off instead of hammering /api/v1/relay/token.
    respond429 = true
    const limited = new HostedRelay(
      fakeAccount,
      MAIN,
      'https://account.test',
      KEYS,
      memoryStorage(),
    )
    expect(await limited.token()).toBe('account-access-token')
    expect(exchangeCalls).toBe(2)
    expect(await limited.token()).toBe('account-access-token')
    expect(exchangeCalls).toBe(2)
  })
})
