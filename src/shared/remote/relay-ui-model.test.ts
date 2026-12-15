import { describe, expect, it } from 'vitest'
import type { ClientRelayNodes, HostStatus } from './hosts'
import {
  buildHostRelayChain,
  buildRelayChainEntries,
  buildRoutePreview,
  classifyHostActiveRoute,
  groupClientCloudRelays,
  hostHasMultiRelay,
  hostRelayRouteFromSlot,
  hostRemoteDesktopPath,
  isHostOnCommunityRelay,
  isOfficialRelayEntitled,
  moveRelaySlotByDelta,
  moveRelaySlotByIndex,
  moveRelaySlotToTop,
  multiRelayDisableWarning,
  parseHostRelayRouteUi,
} from './relay-ui-model'

const MAIN = 'https://relay.kettu.sh'
const PRO_HK = 'https://hk-pro.relay.kettu.sh'
const COMM_SG = 'https://sg-comm.relay.kettu.sh'
const OWN_A = 'https://relay-a.example.com'
const OWN_B = 'https://relay-b.example.com'

const NODES: ClientRelayNodes = {
  preference: 'auto',
  official: [
    { id: 'hk-pro', url: PRO_HK, name: 'Hong Kong', group: 'official', rtt: 18, inUse: true },
    { id: 'sg-comm', url: COMM_SG, name: 'Singapore', group: 'community', rtt: 45, inUse: false },
    { id: 'main', url: MAIN, rtt: 140, inUse: false },
  ],
  own: [
    { id: 'home', name: 'Home VPS', origin: OWN_A, rtt: 12, inUse: false },
    { id: 'office', name: 'Office', origin: OWN_B, rtt: 28, inUse: false },
  ],
}

describe('relay-ui-model: host chain & route preview', () => {
  it('ranks enabled slots in priority mode and omits ranks in auto mode', () => {
    const ownRelays = [
      { id: 'home', name: 'Home VPS', url: OWN_A, pin: null, enabled: true },
      { id: 'office', name: 'Office', url: OWN_B, pin: 'pin123', enabled: false },
    ]
    const priorityEntries = buildRelayChainEntries({
      relayOrder: ['own:home', 'official', 'community', 'own:office'],
      relayMode: 'priority',
      officialRelay: true,
      communityRelay: true,
      ownRelays,
      cloudOff: false,
      signedIn: true,
      accountRelayGroups: ['official', 'community'],
      relayReport: {
        state: 'on',
        relays: [
          {
            id: 'hk-pro',
            url: PRO_HK,
            group: 'official',
            connection: { state: 'connected' },
            rtt: 22,
          },
          {
            id: 'sg-comm',
            url: COMM_SG,
            group: 'community',
            connection: { state: 'connected' },
            rtt: 48,
          },
        ],
        ownRelays: [
          {
            id: 'home',
            name: 'Home VPS',
            url: OWN_A,
            enabled: true,
            pinned: false,
            version: '0.2.0',
            rtt: 15,
            web: true,
            keyEnd: 'abcd',
            connection: { state: 'connected' },
          },
        ],
      },
    })

    expect(
      priorityEntries.map((e) => ({ slot: e.slot, enabled: e.enabled, rank: e.rank })),
    ).toEqual([
      { slot: 'own:home', enabled: true, rank: 1 },
      { slot: 'official', enabled: true, rank: 2 },
      { slot: 'community', enabled: true, rank: 3 },
      { slot: 'own:office', enabled: false, rank: null },
    ])

    const preview = buildRoutePreview(priorityEntries, 'priority')
    expect(preview.normal.map((s) => s.slot)).toEqual(['own:home', 'official', 'community'])
    expect(preview.remoteDesktop.map((s) => s.slot)).toEqual(['own:home', 'official'])
    expect(preview.skippedCommunityForRd).toBe(true)

    const autoEntries = buildRelayChainEntries({
      relayOrder: ['community', 'official', 'own:home'],
      relayMode: 'auto',
      officialRelay: true,
      communityRelay: true,
      ownRelays,
      cloudOff: false,
      signedIn: true,
      accountRelayGroups: ['official', 'community'],
      relayReport: {
        state: 'on',
        relays: [
          {
            id: 'hk-pro',
            url: PRO_HK,
            group: 'official',
            connection: { state: 'connected' },
            rtt: 10,
          },
          {
            id: 'sg-comm',
            url: COMM_SG,
            group: 'community',
            connection: { state: 'connected' },
            rtt: 60,
          },
        ],
        ownRelays: [
          {
            id: 'home',
            url: OWN_A,
            enabled: true,
            pinned: false,
            version: '0.2.0',
            rtt: 25,
            web: false,
            keyEnd: 'abcd',
            connection: { state: 'connected' },
          },
        ],
      },
    })
    expect(autoEntries.every((e) => e.rank === null)).toBe(true)
    const autoPreview = buildRoutePreview(autoEntries, 'auto')
    expect(autoPreview.normal.map((s) => s.slot)).toEqual(['official', 'own:home', 'community'])
    expect(autoPreview.remoteDesktop.map((s) => s.slot)).toEqual(['official', 'own:home'])
  })

  it('locks official relay for Free accounts and locks both cloud pools in Local mode', () => {
    const freeEntries = buildRelayChainEntries({
      relayOrder: ['official', 'community'],
      relayMode: 'priority',
      officialRelay: true,
      communityRelay: true,
      ownRelays: [],
      cloudOff: false,
      signedIn: true,
      accountRelayGroups: ['community'],
    })
    expect(freeEntries[0]?.lockedReason).toBe('pro_required')
    expect(freeEntries[0]?.enabled).toBe(false)
    expect(freeEntries[1]?.lockedReason).toBeNull()
    expect(freeEntries[1]?.enabled).toBe(true)
    expect(freeEntries[1]?.rank).toBe(1)

    const localEntries = buildRelayChainEntries({
      relayOrder: ['official', 'community', 'own:home'],
      relayMode: 'priority',
      officialRelay: true,
      communityRelay: true,
      ownRelays: [{ id: 'home', name: 'Home', url: OWN_A, pin: null, enabled: true }],
      cloudOff: true,
      signedIn: false,
    })
    expect(localEntries[0]?.lockedReason).toBe('local')
    expect(localEntries[1]?.lockedReason).toBe('local')
    expect(localEntries[2]?.lockedReason).toBeNull()
    expect(localEntries[2]?.rank).toBe(1)
  })

  it('does not falsely lock official relay while accountRelayGroups is unhydrated, empty, or null', () => {
    expect(isOfficialRelayEntitled(undefined)).toBe(true)
    expect(isOfficialRelayEntitled(null)).toBe(true)
    expect(isOfficialRelayEntitled([])).toBe(true)
    expect(isOfficialRelayEntitled(['official'])).toBe(true)
    expect(isOfficialRelayEntitled(['official', 'community'])).toBe(true)
    expect(isOfficialRelayEntitled(['community'])).toBe(false)

    for (const accountRelayGroups of [undefined, null, []] as const) {
      const entries = buildRelayChainEntries({
        relayOrder: ['official', 'community'],
        relayMode: 'priority',
        officialRelay: true,
        communityRelay: true,
        ownRelays: [],
        cloudOff: false,
        signedIn: true,
        accountRelayGroups,
      })
      expect(entries[0]?.lockedReason).toBeNull()
      expect(entries[0]?.enabled).toBe(true)
      expect(entries[0]?.rank).toBe(1)
    }

    // Signed-out state still locks both cloud pools even when accountRelayGroups is omitted.
    const signedOutEntries = buildRelayChainEntries({
      relayOrder: ['official', 'community'],
      relayMode: 'priority',
      officialRelay: true,
      communityRelay: true,
      ownRelays: [],
      cloudOff: false,
      signedIn: false,
      accountRelayGroups: undefined,
    })
    expect(signedOutEntries[0]?.lockedReason).toBe('signed_out')
    expect(signedOutEntries[1]?.lockedReason).toBe('signed_out')

    // An already-active official relay connection stays unlocked even if stale groups say community.
    const activeOfficialEntries = buildRelayChainEntries({
      relayOrder: ['official', 'community'],
      relayMode: 'priority',
      officialRelay: true,
      communityRelay: true,
      ownRelays: [],
      cloudOff: false,
      signedIn: true,
      accountRelayGroups: ['community'],
      relayReport: {
        state: 'on',
        relays: [
          {
            id: 'hk-pro',
            url: PRO_HK,
            group: 'official',
            connection: { state: 'connected' },
            rtt: 18,
          },
        ],
      },
    })
    expect(activeOfficialEntries[0]?.lockedReason).toBeNull()
    expect(activeOfficialEntries[0]?.enabled).toBe(true)
  })

  it('reorders slots safely by index, delta, and move-to-top', () => {
    const order = ['official', 'community', 'own:a', 'own:b']
    expect(moveRelaySlotByIndex(order, 2, 0)).toEqual(['own:a', 'official', 'community', 'own:b'])
    expect(moveRelaySlotByDelta(order, 'official', -1)).toBeNull()
    expect(moveRelaySlotByDelta(order, 'own:b', 1)).toBeNull()
    expect(moveRelaySlotByDelta(order, 'own:a', -1)).toEqual([
      'official',
      'own:a',
      'community',
      'own:b',
    ])
    expect(moveRelaySlotToTop(order, 'own:b')).toEqual(['own:b', 'official', 'community', 'own:a'])
    expect(moveRelaySlotToTop(order, 'official')).toBeNull()
  })

  it('computes multi-relay disable warnings accurately', () => {
    const devices = [
      { id: 'd1', name: 'iPhone' },
      { id: 'd2', name: 'iPad' },
    ]
    // Disabling one of two enabled relays when all devices online -> no warning.
    expect(
      multiRelayDisableWarning({
        targetSlot: 'community',
        enabledSlots: ['official', 'community'],
        devices,
        onlineIds: ['d1', 'd2'],
      }),
    ).toBeNull()

    // Disabling one of two enabled relays when one device is offline -> partial warning.
    expect(
      multiRelayDisableWarning({
        targetSlot: 'own:home',
        enabledSlots: ['own:home', 'community'],
        devices,
        onlineIds: ['d1'],
      }),
    ).toEqual({
      targetSlot: 'own:home',
      targetKind: 'own',
      action: 'disable',
      leavesNone: false,
      affectedCount: 1,
      offlineNames: ['iPad'],
    })

    // Disabling the last enabled relay when all devices online -> leavesNone warning.
    expect(
      multiRelayDisableWarning({
        targetSlot: 'community',
        enabledSlots: ['community'],
        devices,
        onlineIds: ['d1', 'd2'],
      }),
    ).toEqual({
      targetSlot: 'community',
      targetKind: 'community',
      action: 'disable',
      leavesNone: true,
      affectedCount: 2,
      offlineNames: [],
    })
  })
})

describe('relay-ui-model: host detail, route classification, RD path & cloud tier grouping', () => {
  const baseHost = (overrides: Partial<HostStatus> = {}): HostStatus =>
    ({
      id: 'h1',
      name: 'Work Mac',
      platform: 'darwin',
      version: '0.2.0',
      deviceName: 'Laptop',
      addedAt: 1,
      lastOnlineAt: 1,
      addresses: [],
      connection: { state: 'online', relay: PRO_HK, region: 'Hong Kong' },
      relay: {
        id: 'aeiscmkbkfqxdamrugy4dupb6e',
        urls: [MAIN, PRO_HK, COMM_SG],
        owns: [{ id: 'home', name: 'Home VPS', url: OWN_A }],
        groups: ['official', 'community'],
        policy: { mode: 'priority', order: [`own:${OWN_A}`, 'official', 'community'] },
      },
      ...overrides,
    }) as HostStatus

  it('builds synced host relay chain, detects failover, and filters community out of RD path', () => {
    const host = baseHost()
    const chain = buildHostRelayChain(host, NODES, MAIN)
    expect(chain.map((c) => ({ slot: c.slot, active: c.active, rank: c.rank }))).toEqual([
      { slot: `own:${OWN_A}`, active: false, rank: 1 },
      { slot: 'official', active: true, rank: 2 },
      { slot: 'community', active: false, rank: 3 },
    ])
    expect(hostHasMultiRelay(host, NODES, MAIN)).toBe(true)

    const route = classifyHostActiveRoute(host, NODES, MAIN)
    expect(route.kind).toBe('official')
    expect(route.isFailover).toBe(true)
    expect(route.primarySlot?.slot).toBe(`own:${OWN_A}`)
    expect(isHostOnCommunityRelay(host, NODES, MAIN)).toBe(false)

    const rdPath = hostRemoteDesktopPath(host, NODES, MAIN)
    expect(rdPath.relayFallbacks.map((r) => r.slot)).toEqual([`own:${OWN_A}`, 'official'])
    expect(rdPath.skipsCommunity).toBe(true)
    expect(rdPath.directOrP2pOnly).toBe(false)
  })

  it('flags community/main relay for RD while allowing paid official and own relays', () => {
    const communityHost = baseHost({
      connection: { state: 'online', relay: COMM_SG, region: 'Singapore' },
      relay: {
        id: 'aeiscmkbkfqxdamrugy4dupb6e',
        urls: [MAIN, COMM_SG],
        groups: ['community'],
        policy: { mode: 'priority', order: ['community'] },
      },
    })
    expect(isHostOnCommunityRelay(communityHost, NODES, MAIN)).toBe(true)
    const rd = hostRemoteDesktopPath(communityHost, NODES, MAIN)
    expect(rd.directOrP2pOnly).toBe(true)
    expect(rd.skipsCommunity).toBe(true)

    const ownHost = baseHost({
      connection: { state: 'online', relay: OWN_A, own: true },
    })
    const ownRoute = classifyHostActiveRoute(ownHost, NODES, MAIN)
    expect(ownRoute.kind).toBe('own')
    expect(ownRoute.ownName).toBe('Home VPS')
    expect(ownRoute.isFailover).toBe(false)
    expect(isHostOnCommunityRelay(ownHost, NODES, MAIN)).toBe(false)
  })

  it('maps follow / auto / prefer:* and legacy own/official host preferences cleanly', () => {
    const chain = buildHostRelayChain(baseHost(), NODES, MAIN)
    expect(parseHostRelayRouteUi(undefined, chain)).toEqual({ mode: 'follow', preferredSlot: null })
    expect(parseHostRelayRouteUi('follow', chain)).toEqual({ mode: 'follow', preferredSlot: null })
    expect(parseHostRelayRouteUi('auto', chain)).toEqual({ mode: 'auto', preferredSlot: null })
    expect(parseHostRelayRouteUi('prefer:official', chain)).toEqual({
      mode: 'prefer',
      preferredSlot: 'official',
    })
    expect(parseHostRelayRouteUi('prefer:community', chain)).toEqual({
      mode: 'prefer',
      preferredSlot: 'community',
    })
    expect(parseHostRelayRouteUi(`prefer:own:${OWN_A}`, chain)).toEqual({
      mode: 'prefer',
      preferredSlot: `own:${OWN_A}`,
    })
    expect(parseHostRelayRouteUi('own', chain)).toEqual({
      mode: 'prefer',
      preferredSlot: `own:${OWN_A}`,
    })
    expect(parseHostRelayRouteUi('official', chain)).toEqual({
      mode: 'prefer',
      preferredSlot: 'official',
    })

    expect(hostRelayRouteFromSlot('official')).toBe('prefer:official')
    expect(hostRelayRouteFromSlot('community')).toBe('prefer:community')
    expect(hostRelayRouteFromSlot(`own:${OWN_A}`)).toBe(`prefer:own:${OWN_A}`)
  })

  it('groups client cloud relay regions into Official (Pro) vs Community (+ main fallback)', () => {
    const grouped = groupClientCloudRelays(NODES.official)
    expect(grouped.official.map((n) => n.id)).toEqual(['hk-pro'])
    expect(grouped.community.map((n) => n.id)).toEqual(['sg-comm', 'main'])
  })
})
