import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import vectors from './relay-vectors.json'
import {
  MAX_LISTED_REGIONS,
  OVERSEAS_BACKUP_REGIONS,
  REGION_KEYS,
  RegionSerial,
  fastestRegions,
  hostRegionSpreadMs,
  hostRegions,
  isPin,
  localizedRegionName,
  parseRegionNames,
  parseRegionPayload,
  parseRelayOwn,
  parseRelayPrefer,
  parseRelayPreference,
  parseRelayRegions,
  rankRegions,
  regionGroupOf,
  regionKeys,
  regionOrigin,
  resolveOfficialRelaySelection,
  selectBulkRegions,
  serializeRelayPreference,
  sortOfficialRelayNodes,
  verifyRegionList,
  type ListedRegion,
  type RegionList,
} from './relay-regions'
import { PathTimes, RECENT_DROP_COOLDOWN_MS, REPEATED_FAILURE_COOLDOWN_MS } from './paths'
import { decodeRelayBytes } from './relay'
import { DeviceRegions, RegionSource, RegionTimes } from './region-source'
import { parseRelayRegionStatuses, parseRelayStatuses } from './relay-host'
import { RelayStats, localDay, reportBody } from './relay-report'
import { relayReport, relaySummary } from './status'

const { regions: v } = vectors
const KEYS = { ...REGION_KEYS, [v.key.id]: v.key.publicKey }
const MAIN = v.main

const EXPECTED_LIST: RegionList = {
  ...v.list,
  regions: v.list.regions.map((region) => ({
    ...region,
    state: region.state as ListedRegion['state'],
    penaltyMs: 0,
  })),
}

async function list(): Promise<RegionList> {
  return (await verifyRegionList(v.signed, MAIN, KEYS))!
}

describe('the signed region list', () => {
  it('ships the current and the next key, each an Ed25519 public key', () => {
    expect(Object.keys(REGION_KEYS)).toEqual(['r1', 'r2'])
    for (const key of Object.values(REGION_KEYS)) expect(decodeRelayBytes(key)?.length).toBe(32)
  })

  it('verifies a list signed with a key it knows, and reads it', async () => {
    expect(await verifyRegionList(v.signed, MAIN, KEYS)).toEqual(EXPECTED_LIST)
  })

  it('refuses a list from an unknown key, with a bad signature or a changed payload', async () => {
    // The test key is no built-in one.
    expect(await verifyRegionList(v.signed, MAIN)).toBeNull()
    for (const signed of Object.values(v.refused)) {
      expect(await verifyRegionList(signed, MAIN, KEYS)).toBeNull()
    }
    expect(await verifyRegionList({ ...v.signed, key: 'toString' }, MAIN, KEYS)).toBeNull()
    expect(await verifyRegionList({ ...v.signed, payload: 7 }, MAIN, KEYS)).toBeNull()
  })

  it('takes a region at an IP address only with a pin, over https with its port given', async () => {
    const kept = (await verifyRegionList(v.regionRules.signed, MAIN, KEYS))!
    expect(kept.regions.map((region) => region.id)).toEqual(v.regionRules.kept)
    expect(kept.stun).toEqual(v.regionRules.stun)
    const pin = v.list.regions[1]!.pin!
    expect(isPin(pin)).toBe(true)
    expect(regionOrigin('https://203.0.113.7:7443/', pin, MAIN)).toBe('https://203.0.113.7:7443')
    expect(regionOrigin('https://[2001:db8::7]:7443', pin, MAIN)).toBe('https://[2001:db8::7]:7443')
    expect(regionOrigin('https://203.0.113.7', pin, MAIN)).toBeNull()
    expect(regionOrigin('https://203.0.113.7:7443', null, MAIN)).toBeNull()
    expect(regionOrigin('https://hk.relay.kettu.sh:7443', pin, MAIN)).toBeNull()
    expect(regionOrigin('https://hk.relay.kettu.sh', null, MAIN)).toBe('https://hk.relay.kettu.sh')
    expect(regionOrigin('https://relay.example.com', null, MAIN)).toBeNull()
    // A development relay vouches for no domain region; a pinned one is still taken.
    expect(regionOrigin('https://203.0.113.7:7443', pin, 'http://localhost:8798')).not.toBeNull()
  })

  it('takes no lower serial than the newest it saw, and an equal one from another place', async () => {
    const serial = new RegionSerial()
    const lower = (await verifyRegionList(v.lowerSerial, MAIN, KEYS))!
    expect(serial.take((await list()).serial)).toBe(true)
    expect(serial.take(lower.serial)).toBe(false)
    expect(serial.take(42)).toBe(true)
    expect(serial.current).toBe(42)
  })

  it('adds development keys only as well-formed id=key pairs, and never for the project relay', () => {
    const local = 'http://relay.kettu.localhost:8798'
    const pair = `${v.key.id}=${v.key.publicKey}`
    expect(regionKeys(local, `${pair}, bad=AAAA, =x`)).toEqual({
      ...REGION_KEYS,
      t1: v.key.publicKey,
    })
    expect(regionKeys(local, undefined)).toEqual(REGION_KEYS)
    for (const main of [
      'https://relay.kettu.sh',
      'https://relay.kettu.sh/',
      'https://relay.kettu.sh.',
    ]) {
      expect(regionKeys(main, `r1=${v.key.publicKey}`)).toEqual(REGION_KEYS)
    }
  })
})

describe('the regions a host signs in to', () => {
  const region = (id: string, extra: Partial<ListedRegion> = {}): ListedRegion => ({
    id,
    name: id,
    country: null,
    url: `https://${id}.relay.kettu.sh`,
    pin: null,
    state: 'active',
    penaltyMs: 0,
    ...extra,
  })

  it('signs in to the main relay and up to two own regions, preferring domestic before fallback', async () => {
    const own = await list()
    expect(hostRegions({ main: MAIN, own, preferred: [] })).toEqual([
      { id: 'main', url: MAIN },
      {
        id: 'sh-1',
        url: 'https://203.0.113.7:7443',
        name: 'Shanghai',
        pin: v.list.regions[1]!.pin,
      },
      { id: 'hk-1', url: 'https://hk-1.relay.kettu.sh', name: 'Hong Kong' },
    ])
  })

  it("adds its devices' preferred regions, at most 8 in all, never a probe or a draining one", async () => {
    const own = await list()
    const preferred = [
      region('tyo-1'),
      region('hk-1', { url: 'https://hk-1.relay.kettu.sh' }),
      region('probe-1', { state: 'probe' }),
      region('gone'),
      ...['a', 'b', 'c', 'd', 'e', 'f'].map((id) => region(id)),
    ]
    const picked = hostRegions({
      main: MAIN,
      own,
      preferred,
      draining: new Set(['https://gone.relay.kettu.sh']),
    })
    expect(picked.map((r) => r.id)).toEqual(['main', 'sh-1', 'hk-1', 'tyo-1', 'a', 'b', 'c', 'd'])
  })

  it('picks 2 low-penalty domestic regions plus 1 cross-country backup and spreads by hostId', () => {
    expect(OVERSEAS_BACKUP_REGIONS).toBe(1)
    expect(hostRegionSpreadMs('', 'sh-1')).toBe(0)
    const spreadA = hostRegionSpreadMs('host-alpha', 'sh-1')
    expect(spreadA).toBeGreaterThanOrEqual(0)
    expect(spreadA).toBeLessThanOrEqual(15)
    expect(hostRegionSpreadMs('host-alpha', 'sh-1')).toBe(spreadA)

    const own: RegionList = {
      serial: 1,
      issuedAt: 1000,
      place: { country: 'CN', asn: 4134 },
      regions: [
        region('main', { url: MAIN }),
        region('sh-hot', { country: 'CN', penaltyMs: 400 }),
        region('gz-1', { country: 'CN', penaltyMs: 0 }),
        region('bj-1', { country: 'CN', penaltyMs: 0 }),
        region('hk-busy', { country: 'HK', penaltyMs: 150 }),
        region('jp-1', { country: 'JP', penaltyMs: 0 }),
        region('sg-1', { country: 'SG', penaltyMs: 0 }),
      ],
      stun: [],
    }
    const rtts: Record<string, number> = {
      'sh-hot': 15,
      'gz-1': 30,
      'bj-1': 40,
      'hk-busy': 45,
      'jp-1': 70,
      'sg-1': 90,
    }
    const picked = hostRegions({
      main: MAIN,
      own,
      preferred: [region('us-1', { country: 'US' })],
      hostRtt: (r) => rtts[r.id] ?? null,
    })
    // Skips overloaded sh-hot (penaltyMs=400), picks 2 domestic (gz-1, bj-1), prefers zero-penalty
    // cross-country backup jp-1 ahead of hk-busy (penaltyMs=150), then appends preferred us-1.
    expect(picked.map((r) => r.id)).toEqual(['main', 'gz-1', 'bj-1', 'jp-1', 'us-1'])

    // Distinct hostIds spread across equal-RTT domestic peers deterministically.
    const equalOwn: RegionList = {
      serial: 1,
      issuedAt: 1000,
      place: { country: 'CN', asn: 4134 },
      regions: [
        region('main', { url: MAIN }),
        region('cn-1', { country: 'CN' }),
        region('cn-2', { country: 'CN' }),
        region('cn-3', { country: 'CN' }),
        region('cn-4', { country: 'CN' }),
        region('jp-1', { country: 'JP' }),
      ],
      stun: [],
    }
    const firstPicks = new Set<string>()
    for (let i = 0; i < 30; i++) {
      const plan = hostRegions({
        main: MAIN,
        own: equalOwn,
        preferred: [],
        hostRtt: () => 25,
        hostId: `host-${i}`,
      })
      firstPicks.add(plan[1]!.id)
      expect(plan.map((r) => r.id)).toContain('jp-1')
      expect(plan).toHaveLength(4)
    }
    expect(firstPicks.size).toBeGreaterThan(1)
  })

  it('skips penalized domestic regions in the domestic-first pass so clean global nodes win', () => {
    const own: RegionList = {
      serial: 1,
      issuedAt: 1000,
      place: { country: 'CN', asn: 4134 },
      regions: [
        region('main', { url: MAIN }),
        region('cn-big', { country: 'CN', penaltyMs: 0 }),
        region('cn-small', { country: 'CN', penaltyMs: 90 }),
        region('cn-hot', { country: 'CN', penaltyMs: 400 }),
        region('hk-big', { country: 'HK', penaltyMs: 0 }),
        region('sg-big', { country: 'SG', penaltyMs: 0 }),
      ],
      stun: [],
    }
    const rtts: Record<string, number> = {
      'cn-big': 35,
      'cn-small': 25,
      'cn-hot': 15,
      'hk-big': 60,
      'sg-big': 90,
    }
    const picked = hostRegions({
      main: MAIN,
      own,
      preferred: [],
      hostRtt: (r) => rtts[r.id] ?? null,
    })
    // Domestic-first pass takes only clean cn-big (penaltyMs=0); general score pass then picks
    // clean hk-big ahead of penalized cn-small/cn-hot, plus sg-big as cross-country backup.
    expect(picked.map((r) => r.id)).toEqual(['main', 'cn-big', 'hk-big', 'sg-big'])

    // When only penalized domestic regions exist (no clean alternatives), they still serve as fallback.
    const penalizedOnly: RegionList = {
      serial: 1,
      issuedAt: 1000,
      place: { country: 'CN', asn: 4134 },
      regions: [
        region('hz-2', { country: 'CN', group: 'official', penaltyMs: 0 }),
        region('hz-1', { country: 'CN', group: 'official', penaltyMs: 90 }),
      ],
      stun: [],
    }
    const officialPicked = hostRegions({
      main: MAIN,
      own: penalizedOnly,
      preferred: [],
      group: 'official',
      hostRtt: (r) => (r.id === 'hz-1' ? 20 : 30),
    })
    expect(officialPicked.map((r) => r.id)).toEqual(['hz-2', 'hz-1'])
  })

  it('passes over a draining region of its own list for the next one', async () => {
    const own = await list()
    const picked = hostRegions({
      main: MAIN,
      own,
      preferred: [],
      draining: new Set(['https://hk-1.relay.kettu.sh']),
    })
    expect(picked.map((r) => r.id)).toEqual(['main', 'sh-1'])
  })

  it('ranks automatic own-list picks by measured hostRtt ascending when proxy GeoIP order is skewed', () => {
    const own: RegionList = {
      serial: 1,
      issuedAt: 1000,
      place: { country: 'US', asn: null },
      regions: [
        region('main', { url: MAIN }),
        region('la-1'),
        region('hk-1'),
        region('sh-1'),
        region('gz-1'),
        region('probe-1', { state: 'probe' }),
      ],
      stun: [],
    }
    const rtts: Record<string, number | null> = {
      'la-1': 220,
      'hk-1': 180,
      'sh-1': 36,
      'gz-1': 28,
      'probe-1': 5,
    }
    const picked = hostRegions({
      main: MAIN,
      own,
      preferred: [],
      hostRtt: (r) => rtts[r.id] ?? null,
    })
    expect(picked.map((r) => r.id)).toEqual(['main', 'gz-1', 'sh-1'])

    // Known RTTs rank ahead of unmeasured ones; ties preserve list order.
    const partial: Record<string, number | null> = { 'gz-1': 40 }
    expect(
      hostRegions({
        main: MAIN,
        own,
        preferred: [],
        hostRtt: (r) => partial[r.id] ?? null,
      }).map((r) => r.id),
    ).toEqual(['main', 'gz-1', 'la-1'])
  })

  it('ignores legacy host selected regions so automatic planning never blocks device preferences', () => {
    const own: RegionList = {
      serial: 1,
      issuedAt: 1000,
      place: { country: 'CN', asn: 4134 },
      regions: [
        region('main', { url: MAIN }),
        region('bj-1'),
        region('sh-1'),
        region('gz-1'),
        region('hk-1'),
        region('probe-1', { state: 'probe' }),
        ...['r1', 'r2', 'r3', 'r4', 'r5', 'r6'].map((id) => region(id)),
      ],
      stun: [],
    }
    // Even when legacy `selected` is passed, planning stays purely automatic: main + fastest
    // OWN_REGIONS + device preferred regions up to MAX_REGIONS.
    const picked = hostRegions({
      main: MAIN,
      own,
      preferred: [region('gz-1'), region('bj-1')],
      draining: new Set(['https://bj-1.relay.kettu.sh']),
      hostRtt: (r) => (r.id === 'hk-1' ? 10 : r.id === 'sh-1' ? 20 : 90),
      selected: ['r1', 'r2'],
    })
    expect(picked.map((r) => r.id)).toEqual(['main', 'hk-1', 'sh-1', 'gz-1'])

    // Caps total regions at MAX_REGIONS (8 including main).
    const capped = hostRegions({
      main: MAIN,
      own,
      preferred: ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'gz-1'].map((id) => region(id)),
      hostRtt: (r) => (r.id === 'hk-1' ? 10 : r.id === 'sh-1' ? 20 : 90),
    })
    expect(capped.map((r) => r.id)).toEqual(['main', 'hk-1', 'sh-1', 'r1', 'r2', 'r3', 'r4', 'r5'])
  })
})

describe('RegionSource fallback fetching', () => {
  it('falls back to cached regional nodes with verified pins and rejects forged fallback lists', async () => {
    const SH = 'https://203.0.113.7:7443'
    const HK = 'https://hk-1.relay.kettu.sh'
    const PIN = v.list.regions[1]!.pin!
    const requests: { url: string; etag: string | null; pin?: string }[] = []
    let changed = 0
    const source = new RegionSource({
      main: MAIN,
      keys: KEYS,
      fallbackUrls: () => [{ url: HK }, { url: SH, pin: PIN }],
      fetchList: async (url, etag, pin) => {
        requests.push({ url, etag, pin })
        if (url.startsWith(MAIN)) throw new Error('main blocked')
        if (url.startsWith(HK)) {
          // Return an invalid signature from the first fallback: must be rejected.
          return { status: 200, etag: null, body: v.refused.badSignature }
        }
        return { status: 200, etag: '"42"', body: v.signed }
      },
      changed: () => {
        changed++
      },
      log: () => {},
    })
    source.start()
    await source.refresh()
    source.stop()

    expect(requests).toEqual([
      { url: `${MAIN}/v1/regions`, etag: null, pin: undefined },
      { url: `${HK}/v1/regions`, etag: null, pin: undefined },
      { url: `${SH}/v1/regions`, etag: null, pin: PIN },
    ])
    expect(source.list).toEqual(EXPECTED_LIST)
    expect(changed).toBe(1)
  })
})

describe('RelayPreference parsing and serialization', () => {
  it('parses and serializes automatic, official, and own relay preferences', () => {
    expect(parseRelayPreference('auto')).toEqual({ kind: 'automatic' })
    expect(parseRelayPreference('')).toEqual({ kind: 'automatic' })
    expect(parseRelayPreference(null)).toEqual({ kind: 'automatic' })
    expect(parseRelayPreference(42)).toEqual({ kind: 'automatic' })

    expect(parseRelayPreference('official:gz-1')).toEqual({ kind: 'official', id: 'gz-1' })
    expect(parseRelayPreference('official:main')).toEqual({ kind: 'official', id: 'main' })
    expect(parseRelayPreference('official:BAD_ID')).toEqual({ kind: 'automatic' })
    expect(parseRelayPreference('official:')).toEqual({ kind: 'automatic' })

    expect(parseRelayPreference('own:https://relay.example.com')).toEqual({
      kind: 'own',
      origin: 'https://relay.example.com',
    })
    expect(parseRelayPreference('own:https://relay.example.com:8443/')).toEqual({
      kind: 'own',
      origin: 'https://relay.example.com:8443',
    })
    expect(parseRelayPreference('own:https://relay.example.com/extra')).toEqual({
      kind: 'automatic',
    })
    expect(parseRelayPreference('own:https://user:pass@relay.example.com')).toEqual({
      kind: 'automatic',
    })
    expect(parseRelayPreference('own:ftp://relay.example.com')).toEqual({ kind: 'automatic' })
    expect(parseRelayPreference('unknown:gz-1')).toEqual({ kind: 'automatic' })

    expect(serializeRelayPreference({ kind: 'automatic' })).toBe('auto')
    expect(serializeRelayPreference({ kind: 'official', id: 'sh-1' })).toBe('official:sh-1')
    expect(serializeRelayPreference({ kind: 'official', id: 'INVALID' })).toBe('auto')
    expect(serializeRelayPreference({ kind: 'own', origin: 'https://relay.example.com/' })).toBe(
      'own:https://relay.example.com',
    )
    expect(serializeRelayPreference({ kind: 'own', origin: 'not a url' })).toBe('auto')
  })
})

describe('the channel messages for regions', () => {
  const { channel } = vectors

  it('reads each side’s message and refuses the rest', () => {
    for (const value of channel.regions.valid) expect(parseRelayRegions(value)).toEqual(value)
    for (const value of channel.regions.invalid) expect(parseRelayRegions(value)).toBeNull()
    for (const value of channel.prefer.valid) expect(parseRelayPrefer(value)).toEqual(value)
    for (const value of channel.prefer.invalid) expect(parseRelayPrefer(value)).toBeNull()
  })

  it("ranks a host's regions by both legs, those with an unknown leg last", async () => {
    const own = await list()
    const message = parseRelayRegions(channel.regions.valid[0])!
    const legs = message.regions.map(({ id, rtt }) => {
      const listed = own.regions.find((r) => r.id === id)!
      return { id, url: listed.url, ...(listed.pin ? { pin: listed.pin } : {}), hostRtt: rtt }
    })
    const device = channel.regions.ranked.device as Record<string, number>
    const ranked = rankRegions(legs, (r) => device[r.url] ?? null)
    expect(ranked.map((r) => r.id)).toEqual(channel.regions.ranked.order)
    expect(ranked.map((r) => r.rtt)).toEqual(channel.regions.ranked.rtt)
    expect(ranked[2]!.pin).toBe(v.list.regions[1]!.pin)
  })

  it('prefers the two best active regions by effectiveRtt + penaltyMs and excludes repeated-failure cooldown', async () => {
    const own = await list()
    const rtts: Record<string, number> = { 'tyo-2': 1, 'sh-1': 5, 'hk-1': 20, main: 30 }
    const rtt = (r: ListedRegion): number | null => rtts[r.id] ?? null
    expect(fastestRegions(own, rtt, { pinned: true })).toEqual(['sh-1', 'hk-1'])
    expect(fastestRegions(own, rtt, { pinned: false })).toEqual(['hk-1', 'main'])

    // Server penaltyMs pushes a low-RTT overloaded region below a clean slightly slower one.
    const withPenalty: RegionList = {
      ...own,
      regions: own.regions.map((r) => (r.id === 'sh-1' ? { ...r, penaltyMs: 150 } : r)),
    }
    expect(fastestRegions(withPenalty, rtt, { pinned: true })).toEqual(['hk-1', 'main'])

    // Regions in repeated-failure cooldown are excluded unless all measured active regions are cooling down.
    expect(
      fastestRegions(own, rtt, {
        pinned: true,
        isCoolingDown: (r) => r.id === 'sh-1',
      }),
    ).toEqual(['hk-1', 'main'])
    expect(
      fastestRegions(own, rtt, {
        pinned: true,
        isCoolingDown: () => true,
      }),
    ).toEqual(['sh-1', 'hk-1'])
  })

  it('parses optional penaltyMs (0..60_000), defaults omitted to 0, and rejects invalid values', () => {
    const parsed = parseRegionPayload(
      {
        v: 1,
        serial: 1,
        issuedAt: 1000,
        place: { country: 'CN', asn: 4134 },
        regions: [
          {
            id: 'ok-default',
            name: 'Default',
            url: 'https://default.relay.kettu.sh',
            state: 'active',
          },
          {
            id: 'ok-zero',
            name: 'Zero',
            url: 'https://zero.relay.kettu.sh',
            state: 'active',
            penaltyMs: 0,
          },
          {
            id: 'ok-loaded',
            name: 'Loaded',
            url: 'https://loaded.relay.kettu.sh',
            state: 'active',
            penaltyMs: 150,
          },
          {
            id: 'ok-max',
            name: 'Max',
            url: 'https://max.relay.kettu.sh',
            state: 'active',
            penaltyMs: 60_000,
          },
          {
            id: 'bad-neg',
            name: 'Neg',
            url: 'https://neg.relay.kettu.sh',
            state: 'active',
            penaltyMs: -1,
          },
          {
            id: 'bad-over',
            name: 'Over',
            url: 'https://over.relay.kettu.sh',
            state: 'active',
            penaltyMs: 60_001,
          },
          {
            id: 'bad-float',
            name: 'Float',
            url: 'https://float.relay.kettu.sh',
            state: 'active',
            penaltyMs: 12.5,
          },
          {
            id: 'bad-str',
            name: 'Str',
            url: 'https://str.relay.kettu.sh',
            state: 'active',
            penaltyMs: '150',
          },
        ],
        stun: [],
      },
      MAIN,
    )
    expect(parsed?.regions.map((r) => [r.id, r.penaltyMs])).toEqual([
      ['ok-default', 0],
      ['ok-zero', 0],
      ['ok-loaded', 150],
      ['ok-max', 60_000],
    ])
  })

  it('ranks regions by composite stability score (effectiveRtt + penaltyMs + failurePenalty)', () => {
    const legs = [
      { id: 'hot', url: 'https://hot.relay.kettu.sh', hostRtt: 15, penaltyMs: 150 },
      { id: 'overseas', url: 'https://os.relay.kettu.sh', hostRtt: 70, penaltyMs: 0 },
      { id: 'failing', url: 'https://fail.relay.kettu.sh', hostRtt: 10, penaltyMs: 0 },
    ]
    const device: Record<string, number> = {
      'https://hot.relay.kettu.sh': 20, // total 35 => 12.25 + 150 = 162.25
      'https://os.relay.kettu.sh': 70, // total 140 => 49.0
      'https://fail.relay.kettu.sh': 10, // total 20 => 7.0 + 120 = 127.0
    }
    const ranked = rankRegions(legs, (r) => device[r.url] ?? null, {
      failures: (r) => (r.id === 'failing' ? 1 : 0),
    })
    expect(ranked.map((r) => [r.id, r.rtt, r.penaltyMs])).toEqual([
      ['overseas', 140, 0],
      ['failing', 20, 0],
      ['hot', 35, 150],
    ])
  })
})

describe('the daily round trip report', () => {
  const { report } = vectors
  const at = (day: string, hour = 12): number => {
    const [y, m, d] = day.split('-').map(Number) as [number, number, number]
    return new Date(y, m - 1, d, hour).getTime()
  }

  it('reports the median and the 90th percentile by nearest rank, null for a region never timed', () => {
    const stats = {
      day: report.body.day,
      regions: {
        'hk-1': { rtts: report.rtts, connects: 12, failures: 1 },
        'sh-1': { rtts: [], connects: 0, failures: 3 },
      },
      p2p: { attempts: 0, opened: 0 },
    }
    expect(reportBody(stats, 'desktop')).toEqual(report.body)
  })

  it('is due once the day is over, once a local day, and only for the day before', () => {
    let now = at('2026-11-14')
    let saved: unknown = null
    const stats = new RelayStats({ save: (state) => (saved = state), now: () => now })
    for (const rtt of report.rtts) stats.sample('hk-1', rtt)
    for (let i = 0; i < 12; i++) stats.connected('hk-1', true)
    stats.connected('hk-1', false)
    for (let i = 0; i < 3; i++) stats.connected('sh-1', false)
    expect(stats.due('desktop')).toBeNull()

    now = at('2026-11-15', 9)
    expect(stats.due('desktop')).toEqual(report.body)
    stats.sent(report.body.day)
    expect(stats.due('desktop')).toBeNull()
    expect(saved).not.toBeNull()

    // A day counted, then nothing until two days later: that day is no longer the day before.
    stats.sample('hk-1', 40)
    now = at('2026-11-17')
    expect(stats.due('desktop')).toBeNull()
    expect(localDay(now)).toBe('2026-11-17')
  })

  it('counts no region whose id is not one', () => {
    const now = at('2026-11-14')
    const stats = new RelayStats({ save: () => {}, now: () => now })
    stats.sample('Not An Id', 40)
    stats.sample('hk-1', 40)
    const later = new RelayStats({
      state: {
        current: null,
        pending: { day: '2026-11-13', regions: {}, p2p: { attempts: 0, opened: 0 } },
        sentOn: null,
      },
      save: () => {},
      now: () => now,
    })
    expect(later.due('daemon')).toBeNull()
  })
})

describe('parseRelayStatuses', () => {
  it('保留合法的区域名称并拒绝包含控制字符的名称', () => {
    expect(
      parseRelayStatuses([
        { id: 'main', url: MAIN, connection: { state: 'connected' } },
        {
          id: 'sh-1',
          url: 'https://203.0.113.7:7443',
          name: 'Shanghai',
          names: { en: 'Shanghai', 'zh-CN': '上海' },
          connection: { state: 'connected' },
        },
      ]),
    ).toEqual([
      { id: 'main', url: MAIN, connection: { state: 'connected' } },
      {
        id: 'sh-1',
        url: 'https://203.0.113.7:7443',
        name: 'Shanghai',
        names: { en: 'Shanghai', 'zh-CN': '上海' },
        connection: { state: 'connected' },
      },
    ])
    expect(
      parseRelayStatuses([
        {
          id: 'sh-1',
          url: 'https://203.0.113.7:7443',
          name: 'bad\nname',
          connection: { state: 'connected' },
        },
      ]),
    ).toBeNull()
    expect(
      parseRelayStatuses([
        {
          id: 'sh-1',
          url: 'https://203.0.113.7:7443',
          name: 'Shanghai',
          names: { bad_locale: '上海' },
          connection: { state: 'connected' },
        },
      ]),
    ).toBeNull()
  })

  it('preserves optional measured rtt and parses standby RelayRegionStatus lists', () => {
    expect(
      parseRelayStatuses([{ id: 'main', url: MAIN, connection: { state: 'connected' }, rtt: 42 }]),
    ).toEqual([{ id: 'main', url: MAIN, connection: { state: 'connected' }, rtt: 42 }])
    expect(
      parseRelayStatuses([{ id: 'main', url: MAIN, connection: { state: 'connected' }, rtt: -1 }]),
    ).toBeNull()

    const available = [
      { id: 'main', url: MAIN, connection: { state: 'connected' as const }, rtt: 180 },
      {
        id: 'gz-1',
        url: 'https://gz-1.relay.kettu.sh',
        name: 'Guangzhou',
        names: { en: 'Guangzhou', 'zh-CN': '广州' },
        connection: { state: 'standby' as const },
        rtt: 28,
      },
    ]
    expect(parseRelayRegionStatuses(available)).toEqual(available)
    expect(
      parseRelayRegionStatuses([
        {
          id: 'gz-1',
          url: 'https://gz-1.relay.kettu.sh',
          connection: { state: 'standby' },
          rtt: 'bad',
        },
      ]),
    ).toBeNull()

    const report = relayReport({
      official: true,
      ownEnabled: false,
      cloud: true,
      signedIn: true,
      relays: [{ id: 'main', url: MAIN, connection: { state: 'connected' }, rtt: 180 }],
      available,
      own: null,
      ownStatus: null,
      keyEnd: null,
    })
    expect(report).toEqual({
      state: 'on',
      relays: [{ id: 'main', url: MAIN, connection: { state: 'connected' }, rtt: 180 }],
      available,
    })

    // 官方中继未连接且存在账号/代理刷新阻断时透传 authProblem，并使摘要呈 failed 而非静默装绿 (#4587)
    const blocked = relayReport({
      official: true,
      ownEnabled: false,
      cloud: true,
      signedIn: true,
      relays: [],
      authProblem: 'socks-proxy-auth',
      own: null,
      ownStatus: null,
      keyEnd: null,
    })
    expect(blocked).toEqual({
      state: 'on',
      relays: [],
      authProblem: 'socks-proxy-auth',
    })
    expect(relaySummary(blocked)).toBe('failed')

    // 一旦已有官方中继成功连接，authProblem 不再遮盖在线态
    const connected = relayReport({
      official: true,
      ownEnabled: false,
      cloud: true,
      signedIn: true,
      relays: [{ id: 'main', url: MAIN, connection: { state: 'connected' }, rtt: 40 }],
      authProblem: 'socks-proxy-auth',
      own: null,
      ownStatus: null,
      keyEnd: null,
    })
    expect(connected).toEqual({
      state: 'on',
      relays: [{ id: 'main', url: MAIN, connection: { state: 'connected' }, rtt: 40 }],
    })
    expect(relaySummary(connected)).toBe('connected')
  })
})

describe('多语言区域名称解析与回退', () => {
  it('解析可选 names 字段并拒绝非法语言标签或控制字符', () => {
    const parsed = parseRegionPayload(
      {
        v: 1,
        serial: 1,
        issuedAt: 1000,
        place: { country: 'CN', asn: 4134 },
        regions: [
          {
            id: 'sh-1',
            name: 'Shanghai',
            names: { en: 'Shanghai', 'zh-CN': '上海' },
            url: 'https://203.0.113.7:7443',
            pin: v.list.regions[1]!.pin,
            state: 'active',
          },
          {
            id: 'bad-1',
            name: 'Bad',
            names: { invalid_key: '无效' },
            url: 'https://hk-1.relay.kettu.sh',
            state: 'active',
          },
        ],
        stun: [],
      },
      MAIN,
    )
    expect(parsed?.regions.map((r) => ({ id: r.id, name: r.name, names: r.names }))).toEqual([
      { id: 'sh-1', name: 'Shanghai', names: { en: 'Shanghai', 'zh-CN': '上海' } },
    ])
    expect(parseRegionNames(undefined)).toBeUndefined()
    expect(parseRegionNames({ 'zh-CN': '上海\n非法' })).toBeNull()
  })

  it('按界面语言标签匹配最合适的区域名称并在缺失时回退默认名称', () => {
    const names = { en: 'Shanghai', 'zh-CN': '上海' }
    expect(localizedRegionName('Shanghai', names, 'zh-CN')).toBe('上海')
    expect(localizedRegionName('Shanghai', names, 'zh-Hans-CN')).toBe('上海')
    expect(localizedRegionName('Shanghai', names, 'zh-TW')).toBe('上海')
    expect(localizedRegionName('Shanghai', names, 'en-US')).toBe('Shanghai')
    expect(localizedRegionName('Shanghai', names, 'ja-JP')).toBe('Shanghai')
    expect(localizedRegionName('Shanghai', undefined, 'zh-CN')).toBe('Shanghai')
  })
})

describe('DeviceRegions relay preference', () => {
  const HK = 'https://hk-1.relay.kettu.sh'
  const SH = 'https://203.0.113.7:7443'

  async function setupDeviceRegions(options: {
    pinned: boolean
    rtts?: Record<string, number>
  }): Promise<DeviceRegions> {
    let clock = 1_000
    const source = new RegionSource({
      main: MAIN,
      keys: KEYS,
      saved: { signed: v.signed, etag: null, serial: v.list.serial },
      fetchList: async () => ({ status: 304, etag: null, body: null }),
      changed: () => {},
      log: () => {},
      now: () => clock,
    })
    await source.load()
    const rtts = options.rtts ?? {}
    const times = new RegionTimes({
      ping: async (region) => {
        const ms = rtts[region.url]
        if (ms === undefined) throw new Error('unreachable')
        clock += ms
      },
      concurrency: 1,
      changed: () => {},
      now: () => clock,
    })
    const devices = new DeviceRegions({
      source,
      times,
      pinned: options.pinned,
      now: () => clock,
    })
    await times.measure(devices.ownRegions(), true)
    await devices.received('host-1', {
      type: 'relay.regions',
      list: v.signed,
      regions: [
        { id: 'main', rtt: 150 },
        { id: 'hk-1', rtt: 10 },
        { id: 'sh-1', rtt: 40 },
      ],
    })
    return devices
  }

  it('moves the preferred official region to index 0 while keeping drained handling sane', async () => {
    const devices = await setupDeviceRegions({
      pinned: true,
      rtts: { [MAIN]: 100, [HK]: 10, [SH]: 40 },
    })

    // Automatic ranks by total RTT: hk-1 (20), sh-1 (80), main (250).
    expect(devices.getPreference()).toEqual({ kind: 'automatic' })
    expect(devices.ranked('host-1')?.map((r) => r.id)).toEqual(['hk-1', 'sh-1', 'main'])

    // Selecting sh-1 moves sh-1 ahead of the faster hk-1.
    expect(devices.setPreference({ kind: 'official', id: 'sh-1' })).toBe(true)
    expect(devices.setPreference({ kind: 'official', id: 'sh-1' })).toBe(false)
    expect(devices.ranked('host-1')?.map((r) => r.id)).toEqual(['sh-1', 'hk-1', 'main'])

    // Selecting main moves the main URL first.
    expect(devices.setPreference({ kind: 'official', id: 'main' })).toBe(true)
    expect(devices.ranked('host-1')?.map((r) => r.id)).toEqual(['main', 'hk-1', 'sh-1'])

    // Own preference keeps standard RTT ranking for official regions.
    expect(devices.setPreference({ kind: 'own', origin: 'https://own.example.com' })).toBe(true)
    expect(devices.ranked('host-1')?.map((r) => r.id)).toEqual(['hk-1', 'sh-1', 'main'])

    // A draining preferred region still sorts behind healthy regions.
    expect(devices.setPreference({ kind: 'official', id: 'sh-1' })).toBe(true)
    devices.drain(SH)
    expect(devices.ranked('host-1')?.map((r) => r.id)).toEqual(['hk-1', 'main', 'sh-1'])
  })

  it('places a preferred active region first in relay.prefer and omits pinned regions in browsers', async () => {
    const desktop = await setupDeviceRegions({
      pinned: true,
      rtts: { [MAIN]: 100, [HK]: 10, [SH]: 80 },
    })
    expect(desktop.prefer()?.regions).toEqual(['hk-1', 'sh-1'])

    desktop.setPreference({ kind: 'official', id: 'sh-1' })
    expect(desktop.prefer()?.regions).toEqual(['sh-1', 'hk-1'])

    // Selecting main leaves relay.prefer on the fastest regional picks.
    desktop.setPreference({ kind: 'official', id: 'main' })
    expect(desktop.prefer()?.regions).toEqual(['hk-1', 'sh-1'])

    // Unmeasured preferred region is still announced first so hosts sign in to it.
    const unmeasured = await setupDeviceRegions({ pinned: true, rtts: {} })
    expect(unmeasured.prefer()).toBeNull()
    unmeasured.setPreference({ kind: 'official', id: 'sh-1' })
    expect(unmeasured.prefer()?.regions).toEqual(['sh-1'])

    // In browsers (pinned=false), a pinned IP-only region is never announced in relay.prefer.
    const browser = await setupDeviceRegions({
      pinned: false,
      rtts: { [MAIN]: 100, [HK]: 10 },
    })
    browser.setPreference({ kind: 'official', id: 'sh-1' })
    expect(browser.prefer()?.regions).toEqual(['hk-1', 'main'])
  })

  it('deprioritizes cooling-down regions in ranked() and excludes repeatedly failing nodes from prefer()', async () => {
    let clock = 10_000
    const source = new RegionSource({
      main: MAIN,
      keys: KEYS,
      saved: { signed: v.signed, etag: null, serial: v.list.serial },
      fetchList: async () => ({ status: 304, etag: null, body: null }),
      changed: () => {},
      log: () => {},
      now: () => clock,
    })
    await source.load()
    const rtts: Record<string, number> = { [MAIN]: 100, [HK]: 10, [SH]: 40 }
    const times = new RegionTimes({
      ping: async (region) => {
        clock += rtts[region.url] ?? 100
      },
      concurrency: 1,
      changed: () => {},
      now: () => clock,
    })
    const pathTimes = new PathTimes(() => clock)
    const devices = new DeviceRegions({
      source,
      times,
      pinned: true,
      pathTimes,
      now: () => clock,
    })
    await times.measure(devices.ownRegions(), true)
    await devices.received('host-1', {
      type: 'relay.regions',
      list: v.signed,
      regions: [
        { id: 'main', rtt: 100 },
        { id: 'hk-1', rtt: 10 },
        { id: 'sh-1', rtt: 40 },
      ],
    })

    expect(devices.ranked('host-1')?.map((r) => r.id)).toEqual(['hk-1', 'sh-1', 'main'])
    expect(devices.prefer()?.regions).toEqual(['hk-1', 'sh-1'])

    // Single failure on hk-1 puts it behind healthy nodes during 90s drop cooldown,
    // while prefer() only excludes regions in repeated-failure cooldown.
    devices.recordFailure(HK)
    expect(devices.ranked('host-1')?.map((r) => r.id)).toEqual(['sh-1', 'main', 'hk-1'])
    expect(devices.prefer()?.regions).toEqual(['hk-1', 'sh-1'])

    // Draining sh-1 stays behind cooling-down hk-1 (tier 2 > tier 1 > tier 0).
    devices.drain(SH)
    expect(devices.ranked('host-1')?.map((r) => r.id)).toEqual(['main', 'hk-1', 'sh-1'])

    // Second failure on hk-1 within 10m enters 15m repeated-failure cooldown and drops hk-1 from prefer().
    clock += RECENT_DROP_COOLDOWN_MS + 1_000
    devices.recordFailure(HK)
    expect(devices.prefer()?.regions).toEqual(['sh-1', 'main'])

    // After 15m repeated-failure cooldown expires, hk-1 recovers in prefer().
    clock += REPEATED_FAILURE_COOLDOWN_MS
    expect(devices.prefer()?.regions).toEqual(['hk-1', 'sh-1'])
  })

  it('resolves verified official bare-IP regions from host-forwarded relay.regions and prefers newer serials', async () => {
    const GZ = 'https://203.0.113.8:7443'
    const PIN = v.list.regions[1]!.pin!
    const t1Key = createPrivateKey({
      key: Buffer.concat([
        Buffer.from('302e020100300506032b657004220420', 'hex'),
        Buffer.from(v.key.seed, 'base64url'),
      ]),
      format: 'der',
      type: 'pkcs8',
    })
    const makeSigned = (
      serial: number,
      regions: {
        id: string
        name: string
        names?: Record<string, string>
        url: string
        pin?: string
        state: 'active' | 'probe'
      }[],
    ) => {
      const payload = Buffer.from(
        JSON.stringify({
          v: 1,
          serial,
          issuedAt: 1763300000000,
          place: { country: 'US', asn: 13335 },
          regions,
          stun: [],
        }),
      ).toString('base64url')
      const signature = sign(null, Buffer.from(`${v.context}${payload}`), t1Key).toString(
        'base64url',
      )
      return { key: 't1', payload, signature }
    }

    const overseasList = makeSigned(50, [
      { id: 'main', name: 'Global', url: MAIN, state: 'active' },
      { id: 'hk-1', name: 'Hong Kong', url: HK, state: 'active' },
    ])
    const hostList = makeSigned(50, [
      { id: 'main', name: 'Global', url: MAIN, state: 'active' },
      {
        id: 'gz-1',
        name: 'Guangzhou',
        names: { en: 'Guangzhou', 'zh-CN': '广州' },
        url: GZ,
        pin: PIN,
        state: 'active',
      },
    ])
    let nextFetch = makeSigned(51, [
      { id: 'main', name: 'Global', url: MAIN, state: 'active' },
      {
        id: 'gz-1',
        name: 'Guangzhou Telecom',
        names: { en: 'Guangzhou Telecom', 'zh-CN': '广州电信' },
        url: GZ,
        pin: PIN,
        state: 'active',
      },
    ])

    const source = new RegionSource({
      main: MAIN,
      keys: KEYS,
      saved: { signed: overseasList, etag: null, serial: 50 },
      fetchList: async () => ({ status: 200, etag: '"51"', body: nextFetch }),
      changed: () => {},
      log: () => {},
    })
    await source.load()
    const times = new RegionTimes({
      ping: async () => {},
      changed: () => {},
    })
    const devices = new DeviceRegions({ source, times, pinned: true })

    // Local overseas list omits GZ initially.
    expect(source.regionByUrl(GZ)).toBeNull()
    expect(devices.regionByUrl(GZ)).toBeNull()

    // Invalid forwarded signature must be rejected and never pollute regionByUrl.
    await devices.received('host-1', {
      type: 'relay.regions',
      list: v.refused.badSignature,
      regions: [{ id: 'gz-1', rtt: 20 }],
    })
    expect(source.regionByUrl(GZ)).toBeNull()

    // Verified host-forwarded list makes GZ resolvable even while source.list omits it.
    await devices.received('host-1', {
      type: 'relay.regions',
      list: hostList,
      regions: [{ id: 'gz-1', rtt: 20 }],
    })
    expect(source.regionByUrl(GZ)).toMatchObject({
      id: 'gz-1',
      name: 'Guangzhou',
      names: { en: 'Guangzhou', 'zh-CN': '广州' },
    })
    expect(devices.regionByUrl(GZ)?.name).toBe('Guangzhou')

    // Refreshing local list with a newer serial updates metadata to the latest name.
    source.start()
    await source.refresh()
    expect(source.regionByUrl(GZ)).toMatchObject({
      id: 'gz-1',
      name: 'Guangzhou Telecom',
      names: { en: 'Guangzhou Telecom', 'zh-CN': '广州电信' },
    })

    // Switching back to an overseas truncated list (higher serial without GZ) preserves known metadata.
    nextFetch = makeSigned(52, [
      { id: 'main', name: 'Global', url: MAIN, state: 'active' },
      { id: 'hk-1', name: 'Hong Kong', url: HK, state: 'active' },
    ])
    await source.refresh()
    source.stop()
    expect(source.list?.regions.some((r) => r.url === GZ)).toBe(false)
    expect(source.regionByUrl(GZ)).toMatchObject({
      id: 'gz-1',
      name: 'Guangzhou Telecom',
      names: { en: 'Guangzhou Telecom', 'zh-CN': '广州电信' },
    })
  })
})

describe('bulk-tagged relay region parsing and selection', () => {
  const region = (id: string, extra: Partial<ListedRegion> = {}): ListedRegion => ({
    id,
    name: id,
    country: null,
    url: `https://${id}.relay.kettu.sh`,
    pin: null,
    state: 'active',
    penaltyMs: 0,
    ...extra,
  })

  it('parses optional bulk flag while keeping false/absent omitted and rejecting non-boolean', () => {
    const parsed = parseRegionPayload(
      {
        v: 1,
        serial: 10,
        issuedAt: 1000,
        place: { country: 'US', asn: null },
        regions: [
          {
            id: 'bulk-1',
            name: 'Bulk 1',
            url: 'https://bulk-1.relay.kettu.sh',
            state: 'active',
            bulk: true,
          },
          {
            id: 'std-1',
            name: 'Std 1',
            url: 'https://std-1.relay.kettu.sh',
            state: 'active',
            bulk: false,
          },
          { id: 'std-2', name: 'Std 2', url: 'https://std-2.relay.kettu.sh', state: 'active' },
          {
            id: 'bad-1',
            name: 'Bad 1',
            url: 'https://bad-1.relay.kettu.sh',
            state: 'active',
            bulk: 'yes',
          },
          {
            id: 'bad-2',
            name: 'Bad 2',
            url: 'https://bad-2.relay.kettu.sh',
            state: 'active',
            bulk: 1,
          },
        ],
        stun: [],
      },
      MAIN,
    )
    expect(parsed?.regions).toEqual([
      {
        id: 'bulk-1',
        name: 'Bulk 1',
        country: null,
        url: 'https://bulk-1.relay.kettu.sh',
        pin: null,
        state: 'active',
        bulk: true,
        penaltyMs: 0,
      },
      {
        id: 'std-1',
        name: 'Std 1',
        country: null,
        url: 'https://std-1.relay.kettu.sh',
        pin: null,
        state: 'active',
        penaltyMs: 0,
      },
      {
        id: 'std-2',
        name: 'Std 2',
        country: null,
        url: 'https://std-2.relay.kettu.sh',
        pin: null,
        state: 'active',
        penaltyMs: 0,
      },
    ])
    expect('bulk' in parsed!.regions[1]!).toBe(false)
    expect('bulk' in parsed!.regions[2]!).toBe(false)
  })

  it('prioritizes active bulk regions by preference and RTT, and signals fallback when none exist', () => {
    const pin = v.list.regions[1]!.pin!
    const regions: ListedRegion[] = [
      region('fast-std'),
      region('probe-bulk', { state: 'probe', bulk: true }),
      region('bulk-slow', { bulk: true }),
      region('bulk-fast', { bulk: true }),
      region('bulk-pinned', { url: 'https://203.0.113.9:7443', pin, bulk: true }),
    ]
    const rtts = new Map<string, number>([
      ['fast-std', 5],
      ['bulk-slow', 80],
      ['bulk-fast', 25],
      ['bulk-pinned', 10],
    ])

    const selected = selectBulkRegions(regions, null, {
      rtt: (r) => rtts.get(r.id) ?? null,
    })
    expect(selected.fallbackRateLimited).toBe(false)
    expect(selected.regions.map((r) => r.id)).toEqual(['bulk-pinned', 'bulk-fast', 'bulk-slow'])

    const unpinned = selectBulkRegions(regions, ['bulk-slow'], {
      rtt: (r) => rtts.get(r.id) ?? null,
      pinned: false,
    })
    expect(unpinned.fallbackRateLimited).toBe(false)
    expect(unpinned.regions.map((r) => r.id)).toEqual(['bulk-slow', 'bulk-fast'])

    // 当全部 bulk 节点都排空时，回落至健康常规 active 节点并标记限速。
    const allBulkDraining = selectBulkRegions(regions, null, {
      rtt: (r) => rtts.get(r.id) ?? null,
      draining: new Set([
        'https://bulk-slow.relay.kettu.sh',
        'https://bulk-fast.relay.kettu.sh',
        'https://203.0.113.9:7443',
      ]),
    })
    expect(allBulkDraining.fallbackRateLimited).toBe(true)
    expect(allBulkDraining.regions[0]!.id).toBe('fast-std')

    // 当列表内没有 bulk 节点时，回落至常规 active 节点并标记限速。
    const regularOnly = selectBulkRegions([region('a'), region('b')], null, {
      rtt: (r) => (r.id === 'b' ? 15 : 40),
    })
    expect(regularOnly.fallbackRateLimited).toBe(true)
    expect(regularOnly.regions.map((r) => r.id)).toEqual(['b', 'a'])
  })

  it('supports preferBulk option on rankRegions without changing default ranking', () => {
    const legs = [
      { id: 'std', url: 'https://std.relay.kettu.sh', hostRtt: 10 },
      { id: 'bulk-b', url: 'https://bulk-b.relay.kettu.sh', hostRtt: 50, bulk: true },
      { id: 'bulk-a', url: 'https://bulk-a.relay.kettu.sh', hostRtt: 20, bulk: true },
    ]
    const defaultOrder = rankRegions(legs, () => 10)
    expect(defaultOrder.map((r) => r.id)).toEqual(['std', 'bulk-a', 'bulk-b'])
    expect(defaultOrder[1]!.bulk).toBe(true)

    const bulkOrder = rankRegions(legs, () => 10, { preferBulk: true })
    expect(bulkOrder.map((r) => r.id)).toEqual(['bulk-a', 'bulk-b', 'std'])
  })

  it('ranks data lane regions in DeviceRegions with drain failover and fallback signal', async () => {
    const t1Key = createPrivateKey({
      key: Buffer.concat([
        Buffer.from('302e020100300506032b657004220420', 'hex'),
        Buffer.from(v.key.seed, 'base64url'),
      ]),
      format: 'der',
      type: 'pkcs8',
    })
    const makeSigned = (serial: number, regions: unknown[]) => {
      const payload = Buffer.from(
        JSON.stringify({
          v: 1,
          serial,
          issuedAt: 1763300000000,
          place: { country: 'US', asn: 13335 },
          regions,
          stun: [],
        }),
      ).toString('base64url')
      const signature = sign(null, Buffer.from(`${v.context}${payload}`), t1Key).toString(
        'base64url',
      )
      return { key: 't1', payload, signature }
    }

    const signed = makeSigned(60, [
      { id: 'main', name: 'Global', url: MAIN, state: 'active' },
      { id: 'hk-1', name: 'Hong Kong', url: 'https://hk-1.relay.kettu.sh', state: 'active' },
      {
        id: 'sg-bulk',
        name: 'Singapore Bulk',
        url: 'https://sg-bulk.relay.kettu.sh',
        state: 'active',
        bulk: true,
      },
    ])
    let now = 1000
    const source = new RegionSource({
      main: MAIN,
      keys: KEYS,
      saved: { signed, etag: null, serial: 60 },
      fetchList: async () => ({ status: 304, etag: null, body: null }),
      changed: () => {},
      log: () => {},
      now: () => now,
    })
    await source.load()
    const times = new RegionTimes({
      ping: async () => {},
      changed: () => {},
      now: () => now,
    })
    const devices = new DeviceRegions({ source, times, pinned: true, now: () => now })

    await devices.received('host-bulk', {
      type: 'relay.regions',
      list: signed,
      regions: [
        { id: 'hk-1', rtt: 10 },
        { id: 'sg-bulk', rtt: 40 },
      ],
    })
    const first = devices.rankedForData('host-bulk')
    expect(first?.fallbackRateLimited).toBe(false)
    expect(first?.regions.map((r) => r.id)).toEqual(['sg-bulk'])

    // 标记唯一的 bulk 节点排空后，自动回落至常规节点并标记限速。
    devices.drain('https://sg-bulk.relay.kettu.sh')
    const afterDrain = devices.rankedForData('host-bulk')
    expect(afterDrain?.fallbackRateLimited).toBe(true)
    expect(afterDrain?.regions[0]!.id).toBe('hk-1')

    // 排空窗口过期后自动恢复优先使用 bulk 节点。
    now += 3 * 60_000
    const recovered = devices.rankedForData('host-bulk')
    expect(recovered?.fallbackRateLimited).toBe(false)
    expect(recovered?.regions.map((r) => r.id)).toEqual(['sg-bulk'])
  })
})

describe('official relay node sorting and unavailable preference fallback', () => {
  it('sorts official nodes by inUse first, measured RTT ascending, unmeasured last, then original order', () => {
    const input = [
      { id: 'main', rtt: 155, inUse: false },
      { id: 'us-1', rtt: null, inUse: false },
      { id: 'us-2', rtt: 148, inUse: false },
      { id: 'sh-1', rtt: 16, inUse: true },
      { id: 'gz-2', rtt: 16, inUse: false },
      { id: 'bj-2', rtt: 16, inUse: false },
      { id: 'hz-1', rtt: 0, inUse: false },
      { id: 'cd-1', rtt: -5, inUse: false },
      { id: 'us-3', rtt: Number.NaN, inUse: false },
      { id: 'hk-1', rtt: 42, inUse: true },
      { id: 'jp-1', rtt: null, inUse: true },
    ]
    const snapshot = input.map((node) => ({ ...node }))

    const sorted = sortOfficialRelayNodes(input)

    // 不修改入参数组。
    expect(input).toEqual(snapshot)
    // 使用中优先（含使用中内部按 RTT 升序、未测置后），其次非使用中按 RTT 升序（0 ms 有效、非法/null 置后），同 RTT 保持原序。
    expect(sorted.map((node) => node.id)).toEqual([
      'sh-1',
      'hk-1',
      'jp-1',
      'hz-1',
      'gz-2',
      'bj-2',
      'us-2',
      'main',
      'us-1',
      'cd-1',
      'us-3',
    ])
  })

  it('falls back to auto when persisted relayPreference is missing from current list while preserving preference', () => {
    const proxyList = [
      { id: 'main', url: MAIN, rtt: 155, inUse: false },
      { id: 'us-1', url: 'https://us-1.relay.kettu.sh', rtt: 145, inUse: false },
      { id: 'sh-1', url: 'https://sh-1.relay.kettu.sh', rtt: 16, inUse: true },
      { id: 'hz-1', url: 'https://hz-1.relay.kettu.sh', rtt: 22, inUse: false },
    ]

    // 切入海外代理后，原保存的 official:gz-1 不在当前清单：统一回退高亮自动并给出缺失 ID，同时保留原偏好。
    const fallback = resolveOfficialRelaySelection(proxyList, 'official:gz-1')
    expect(fallback.mode).toBe('auto')
    expect(fallback.activePreference).toBe('auto')
    expect(fallback.persistedPreference).toBe('official:gz-1')
    expect(fallback.unavailablePreferenceId).toBe('gz-1')
    expect(fallback.activeNode?.id).toBe('sh-1')
    expect(fallback.orderedNodes.map((node) => node.id)).toEqual(['sh-1', 'hz-1', 'us-1', 'main'])

    // 切回直连后清单重新包含 gz-1：利用保留的 persistedPreference 自动恢复为手动固定态。
    const directList = [
      ...proxyList,
      { id: 'gz-1', url: 'https://gz-1.relay.kettu.sh', rtt: 19, inUse: false },
    ]
    const restored = resolveOfficialRelaySelection(directList, fallback.persistedPreference)
    expect(restored.mode).toBe('manual')
    expect(restored.activePreference).toBe('official:gz-1')
    expect(restored.persistedPreference).toBe('official:gz-1')
    expect(restored.unavailablePreferenceId).toBeNull()
    expect(restored.activeNode?.id).toBe('gz-1')
    expect(restored.orderedNodes.map((node) => node.id)).toEqual([
      'sh-1',
      'gz-1',
      'hz-1',
      'us-1',
      'main',
    ])

    // 遗留自建中继偏好静默回退自动，不误报节点失效。
    const legacyOwn = resolveOfficialRelaySelection(proxyList, 'own:https://own.example.com')
    expect(legacyOwn.mode).toBe('auto')
    expect(legacyOwn.activePreference).toBe('auto')
    expect(legacyOwn.persistedPreference).toBe('auto')
    expect(legacyOwn.unavailablePreferenceId).toBeNull()
  })

  it('awaits in-flight RegionTimes measurements instead of resolving early without RTTs', async () => {
    const SH = 'https://sh-1.relay.kettu.sh'
    let now = 1_000
    let pingCount = 0
    let releasePing!: () => void
    const pingStarted = new Promise<void>((resolve) => {
      releasePing = resolve
    })
    let unblock!: () => void
    const gate = new Promise<void>((resolve) => {
      unblock = resolve
    })

    const times = new RegionTimes({
      ping: async () => {
        pingCount++
        if (pingCount === 1) {
          releasePing()
          await gate
        } else {
          now += 24
        }
      },
      changed: () => {},
      now: () => now,
    })

    const first = times.measure([{ id: 'sh-1', url: SH }], true)
    await pingStarted

    // 在首批测速进行中发起第二次测速，不重复发包且必须等到首批写入 RTT 后才完成。
    let secondSettled = false
    const second = times.measure([{ id: 'sh-1', url: SH }], true).then(() => {
      secondSettled = true
    })
    await Promise.resolve()
    expect(secondSettled).toBe(false)

    unblock()
    await Promise.all([first, second])
    expect(secondSettled).toBe(true)
    expect(pingCount).toBe(2)
    expect(times.rtt({ url: SH })).toBe(24)
  })
})

describe('relay region groups, 48-region list capacity, and multi-relay relay.own (#5930)', () => {
  it('supports up to 48 regions with official/community group parsing and legacy defaults', () => {
    expect(MAX_LISTED_REGIONS).toBe(48)
    const rawRegions = Array.from({ length: 48 }, (_, i) => ({
      id: i === 0 ? 'main' : `r-${i}`,
      name: `Region ${i}`,
      url: i === 0 ? MAIN : `https://r-${i}.relay.kettu.sh`,
      state: 'active',
      ...(i > 0 && i <= 20
        ? { group: 'official' }
        : i > 20 && i <= 40
          ? { group: 'community' }
          : {}),
    }))
    const parsed = parseRegionPayload(
      {
        v: 1,
        serial: 100,
        issuedAt: 1_700_000_000,
        place: { country: 'SG', asn: null },
        regions: rawRegions,
        stun: [],
      },
      MAIN,
    )!
    expect(parsed.regions).toHaveLength(48)
    expect(parsed.regions[0]!.group).toBeUndefined()
    expect(regionGroupOf(parsed.regions[0]!)).toBe('main')
    expect(parsed.regions[1]!.group).toBe('official')
    expect(regionGroupOf(parsed.regions[1]!)).toBe('official')
    expect(parsed.regions[25]!.group).toBe('community')
    expect(regionGroupOf(parsed.regions[25]!)).toBe('community')
    // Ungrouped legacy non-main region defaults to 'community' via regionGroupOf.
    expect(parsed.regions[45]!.group).toBeUndefined()
    expect(regionGroupOf(parsed.regions[45]!)).toBe('community')
  })

  it('filters hostRegions cleanly by official vs community group and includeMain', () => {
    const mk = (id: string, extra: Partial<ListedRegion> = {}): ListedRegion => ({
      id,
      name: id,
      country: 'SG',
      url: `https://${id}.relay.kettu.sh`,
      pin: null,
      state: 'active',
      penaltyMs: 0,
      ...extra,
    })
    const own: RegionList = {
      serial: 10,
      issuedAt: 1000,
      place: { country: 'SG', asn: null },
      regions: [
        mk('main', { url: MAIN }),
        mk('off-1', { group: 'official' }),
        mk('off-2', { group: 'official' }),
        mk('comm-1', { group: 'community' }),
        mk('legacy-comm'),
      ],
      stun: [],
    }
    const officialPlan = hostRegions({
      main: MAIN,
      own,
      preferred: [mk('comm-1', { group: 'community' })],
      group: 'official',
      includeMain: false,
    })
    expect(officialPlan.map((r) => r.id)).toEqual(['off-1', 'off-2'])
    expect(officialPlan.every((r) => r.group === 'official')).toBe(true)

    const communityPlan = hostRegions({
      main: MAIN,
      own,
      preferred: [mk('off-1', { group: 'official' })],
      group: 'community',
      includeMain: true,
    })
    expect(communityPlan.map((r) => r.id)).toEqual(['main', 'comm-1', 'legacy-comm'])
  })

  it('retains at least one active non-draining domain official node when fastest official nodes are pinned (#11361)', () => {
    const pin = v.list.regions[1]!.pin!
    const mk = (id: string, extra: Partial<ListedRegion> = {}): ListedRegion => ({
      id,
      name: id,
      country: 'CN',
      url: `https://${id}.relay.kettu.sh`,
      pin: null,
      state: 'active',
      group: 'official',
      penaltyMs: 0,
      ...extra,
    })
    const own: RegionList = {
      serial: 20,
      issuedAt: 2000,
      place: { country: 'CN', asn: 4134 },
      regions: [
        mk('main', { url: MAIN, group: undefined }),
        mk('sh-ip', { url: 'https://203.0.113.1:7443', pin, country: 'CN' }),
        mk('gz-ip', { url: 'https://203.0.113.2:7443', pin, country: 'CN' }),
        mk('hk-ip', { url: 'https://203.0.113.3:7443', pin, country: 'HK' }),
        mk('probe-dom', { state: 'probe', country: 'CN' }),
        mk('hz-dom', { country: 'CN' }),
        mk('jp-dom', { country: 'JP' }),
        mk('comm-dom', { group: 'community', country: 'CN' }),
        mk('untrusted', { url: 'https://evil.example.com', country: 'CN' }),
      ],
      stun: [],
    }
    const rtts: Record<string, number> = {
      'sh-ip': 10,
      'gz-ip': 12,
      'hk-ip': 18,
      'probe-dom': 5,
      'hz-dom': 40,
      'jp-dom': 70,
      'comm-dom': 8,
      untrusted: 25,
    }

    const plan = hostRegions({
      main: MAIN,
      own,
      preferred: [],
      hostRtt: (r) => rtts[r.id] ?? null,
      group: 'official',
      includeMain: false,
    })
    expect(plan.map((r) => r.id)).toEqual(['sh-ip', 'gz-ip', 'hk-ip', 'hz-dom'])
    expect(plan.some((r) => r.id === 'main' || r.id === 'comm-dom' || r.id === 'untrusted')).toBe(
      false,
    )

    // Draining the fallback domain official node switches to the next active domain official node.
    const drainedPlan = hostRegions({
      main: MAIN,
      own,
      preferred: [],
      draining: new Set(['https://hz-dom.relay.kettu.sh']),
      hostRtt: (r) => rtts[r.id] ?? null,
      group: 'official',
      includeMain: false,
    })
    expect(drainedPlan.map((r) => r.id)).toEqual(['sh-ip', 'gz-ip', 'hk-ip', 'jp-dom'])

    // Even when preferred fills MAX_REGIONS with pinned nodes, one domain official node is kept.
    const pinnedPreferred = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map((id, i) =>
      mk(id, { url: `https://203.0.113.${10 + i}:7443`, pin, country: 'US' }),
    )
    const cappedPlan = hostRegions({
      main: MAIN,
      own,
      preferred: pinnedPreferred,
      hostRtt: (r) => rtts[r.id] ?? null,
      group: 'official',
      includeMain: false,
    })
    expect(cappedPlan).toHaveLength(8)
    expect(cappedPlan.some((r) => r.id === 'hz-dom' && !r.pin)).toBe(true)

    // When no active non-draining domain official node exists, pinned official nodes stay intact
    // without pulling in main or community nodes.
    const allDomDraining = hostRegions({
      main: MAIN,
      own,
      preferred: [],
      draining: new Set(['https://hz-dom.relay.kettu.sh', 'https://jp-dom.relay.kettu.sh']),
      hostRtt: (r) => rtts[r.id] ?? null,
      group: 'official',
      includeMain: false,
    })
    expect(allDomDraining.map((r) => r.id)).toEqual(['sh-ip', 'gz-ip', 'hk-ip'])
  })

  it('parses extended relay.own messages with owns[], groups[], and policy', () => {
    const parsed = parseRelayOwn(
      {
        type: 'relay.own',
        own: { url: 'https://a.example.com', rtt: 12 },
        owns: [
          { id: 'home', name: 'Home', url: 'https://a.example.com', rtt: 12, connected: true },
          { id: 'lab', url: 'https://b.example.com', rtt: null, connected: false },
        ],
        groups: ['official', 'community'],
        policy: {
          mode: 'priority',
          order: [
            'own:https://a.example.com',
            'official',
            'own:https://b.example.com',
            'community',
          ],
        },
      },
      MAIN,
    )
    expect(parsed).toEqual({
      type: 'relay.own',
      own: { url: 'https://a.example.com', rtt: 12 },
      owns: [
        { id: 'home', name: 'Home', url: 'https://a.example.com', rtt: 12, connected: true },
        { id: 'lab', url: 'https://b.example.com', rtt: null, connected: false },
      ],
      groups: ['official', 'community'],
      policy: {
        mode: 'priority',
        order: ['own:https://a.example.com', 'official', 'own:https://b.example.com', 'community'],
      },
    })
  })
})

describe('RegionSource.verifyDetailed', () => {
  function makeSignedRegionList(
    privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
    keyId: string,
    serial: number,
    mainOrigin: string,
  ) {
    const body = {
      v: 1,
      serial,
      issuedAt: 1_770_000_000 + serial,
      place: { country: 'US', asn: 64512 },
      regions: [
        { id: 'main', name: 'Main', country: 'US', url: mainOrigin, state: 'active' },
        {
          id: 'hk-1',
          name: 'Hong Kong',
          country: 'HK',
          url: 'https://hk-1.relay.example.test',
          state: 'active',
        },
      ],
    }
    const payload = Buffer.from(JSON.stringify(body)).toString('base64url')
    const signature = sign(null, Buffer.from(`kettu-regions/1\n${payload}`), privateKey).toString(
      'base64url',
    )
    return { key: keyId, payload, signature }
  }

  it('distinguishes stale serials from invalid signatures while keeping verify() null', async () => {
    const mainOrigin = 'https://relay.example.test'
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const rawPub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)
    const keys = { k1: rawPub.toString('base64url') }
    const source = new RegionSource({
      main: mainOrigin,
      keys,
      fetchList: async () => ({ status: 304, etag: null, body: null }),
      changed: () => {},
      log: () => {},
    })

    const newer = makeSignedRegionList(privateKey, 'k1', 12, mainOrigin)
    const stale = makeSignedRegionList(privateKey, 'k1', 10, mainOrigin)
    const badSig = { ...newer, signature: 'A'.repeat(86) }

    const ok = await source.verifyDetailed(newer)
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.list.serial).toBe(12)

    expect(await source.verifyDetailed(stale)).toEqual({
      ok: false,
      reason: 'stale',
      serial: 10,
      current: 12,
    })
    expect(await source.verify(stale)).toBeNull()

    expect(await source.verifyDetailed(badSig)).toEqual({
      ok: false,
      reason: 'invalid',
    })
    expect(await source.verify(badSig)).toBeNull()
  })
})
