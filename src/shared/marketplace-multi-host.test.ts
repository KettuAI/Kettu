import { describe, expect, it } from 'vitest'
import {
  aggregateMarketplaceHostStatus,
  aggregateMultiHostAttention,
  isMultiHostMarketplace,
  resolveMarketplaceTargetHosts,
  summarizeBatchInstallResults,
  type MarketplaceRemoteHostInput,
} from './marketplace-multi-host'

const REMOTE_ONLINE: MarketplaceRemoteHostInput = {
  id: 'friendMac',
  name: 'friendMac',
  platform: 'darwin',
  connection: { state: 'online', peer: true, terminal: true },
  lastOnlineAt: 1000,
}

const REMOTE_OFFLINE: MarketplaceRemoteHostInput = {
  id: 'devBox',
  name: 'dev-box',
  platform: 'linux',
  connection: { state: 'offline' },
  lastOnlineAt: 500,
}

const REMOTE_CONNECTING: MarketplaceRemoteHostInput = {
  id: 'studio',
  name: 'Mac Studio',
  platform: 'darwin',
  connection: { state: 'connecting' },
  lastOnlineAt: 900,
}

const REMOTE_ONLINE_2: MarketplaceRemoteHostInput = {
  id: 'winPC',
  name: 'Workstation',
  platform: 'win32',
  connection: { state: 'online', peer: true, terminal: true },
  lastOnlineAt: 2000,
}

describe('isMultiHostMarketplace', () => {
  it('returns true only when unpinned and multiple hosts are visible', () => {
    expect(isMultiHostMarketplace(undefined, [null, 'friendMac'])).toBe(true)
    expect(isMultiHostMarketplace(undefined, [null, 'friendMac', 'devBox'])).toBe(true)
    expect(isMultiHostMarketplace(undefined, [null])).toBe(false)
    expect(isMultiHostMarketplace(undefined, ['friendMac'])).toBe(false)
    expect(isMultiHostMarketplace(null, [null, 'friendMac'])).toBe(false)
    expect(isMultiHostMarketplace('friendMac', [null, 'friendMac'])).toBe(false)
  })
})

describe('resolveMarketplaceTargetHosts', () => {
  it('places this computer first and resolves online/connecting/away states', () => {
    const hosts = resolveMarketplaceTargetHosts({
      visibleHostIds: ['friendMac', null, 'devBox', 'studio', 'missing', 'friendMac'],
      localHost: { name: 'My Mac', platform: 'darwin' },
      otherHosts: [REMOTE_ONLINE, REMOTE_OFFLINE, REMOTE_CONNECTING],
    })

    expect(hosts).toEqual([
      {
        id: null,
        name: 'My Mac',
        platform: 'darwin',
        remote: false,
        online: true,
        connecting: false,
        away: false,
        lastOnlineAt: null,
      },
      {
        id: 'friendMac',
        name: 'friendMac',
        platform: 'darwin',
        remote: true,
        online: true,
        connecting: false,
        away: false,
        lastOnlineAt: 1000,
      },
      {
        id: 'devBox',
        name: 'dev-box',
        platform: 'linux',
        remote: true,
        online: false,
        connecting: false,
        away: true,
        lastOnlineAt: 500,
      },
      {
        id: 'studio',
        name: 'Mac Studio',
        platform: 'darwin',
        remote: true,
        online: false,
        connecting: true,
        away: false,
        lastOnlineAt: 900,
      },
    ])
  })

  it('omits local host when narrowed to a single remote host', () => {
    const hosts = resolveMarketplaceTargetHosts({
      visibleHostIds: ['friendMac'],
      localHost: { name: 'My Mac', platform: 'darwin' },
      otherHosts: [REMOTE_ONLINE, REMOTE_OFFLINE],
    })

    expect(hosts).toHaveLength(1)
    expect(hosts[0]?.id).toBe('friendMac')
    expect(hosts[0]?.remote).toBe(true)
  })
})

describe('aggregateMarketplaceHostStatus', () => {
  const threeHosts = resolveMarketplaceTargetHosts({
    visibleHostIds: [null, 'friendMac', 'devBox'],
    localHost: { name: 'My Mac', platform: 'darwin' },
    otherHosts: [REMOTE_ONLINE, REMOTE_OFFLINE],
  })

  const threeOnlineHosts = resolveMarketplaceTargetHosts({
    visibleHostIds: [null, 'friendMac', 'winPC', 'devBox'],
    localHost: { name: 'My Mac', platform: 'darwin' },
    otherHosts: [REMOTE_ONLINE, REMOTE_ONLINE_2, REMOTE_OFFLINE],
  })

  it('reports none when installed on zero online hosts and enables batch install for >= 2 online hosts', () => {
    const installed = new Set<string | null>(['devBox'])
    const summary = aggregateMarketplaceHostStatus(threeHosts, (id) => installed.has(id))

    expect(summary).toEqual({
      state: 'none',
      onlineCount: 2,
      installedOnlineCount: 0,
      remainingOnlineHostIds: [null, 'friendMac'],
      installedHostIds: ['devBox'],
      canInstallAllOnline: true,
    })
  })

  it('reports partial when installed on a subset of online hosts', () => {
    const installed = new Set<string | null>([null])
    const summary = aggregateMarketplaceHostStatus(threeHosts, (id) => installed.has(id))

    expect(summary).toEqual({
      state: 'partial',
      onlineCount: 2,
      installedOnlineCount: 1,
      remainingOnlineHostIds: ['friendMac'],
      installedHostIds: [null],
      canInstallAllOnline: false,
    })
  })

  it('offers install on all online computers when >= 2 remaining online hosts exist in partial state', () => {
    const installed = new Set<string | null>([null])
    const summary = aggregateMarketplaceHostStatus(threeOnlineHosts, (id) => installed.has(id))

    expect(summary).toEqual({
      state: 'partial',
      onlineCount: 3,
      installedOnlineCount: 1,
      remainingOnlineHostIds: ['friendMac', 'winPC'],
      installedHostIds: [null],
      canInstallAllOnline: true,
    })
  })

  it('reports all when installed on every online host even if an offline host lacks it', () => {
    const installed = new Set<string | null>([null, 'friendMac'])
    const summary = aggregateMarketplaceHostStatus(threeHosts, (id) => installed.has(id))

    expect(summary).toEqual({
      state: 'all',
      onlineCount: 2,
      installedOnlineCount: 2,
      remainingOnlineHostIds: [],
      installedHostIds: [null, 'friendMac'],
      canInstallAllOnline: false,
    })
  })

  it('excludes non-installable hosts from remainingOnlineHostIds', () => {
    const summary = aggregateMarketplaceHostStatus(
      threeHosts,
      () => false,
      (id) => id !== 'friendMac',
    )

    expect(summary.remainingOnlineHostIds).toEqual([null])
    expect(summary.canInstallAllOnline).toBe(false)
  })

  it('handles zero online hosts safely', () => {
    const offlineOnly = resolveMarketplaceTargetHosts({
      visibleHostIds: ['devBox'],
      localHost: { name: 'My Mac', platform: 'darwin' },
      otherHosts: [REMOTE_OFFLINE],
    })
    const summary = aggregateMarketplaceHostStatus(offlineOnly, () => false)

    expect(summary).toEqual({
      state: 'none',
      onlineCount: 0,
      installedOnlineCount: 0,
      remainingOnlineHostIds: [],
      installedHostIds: [],
      canInstallAllOnline: false,
    })
  })
})

describe('summarizeBatchInstallResults', () => {
  it('classifies full success, partial failure, and full failure', () => {
    const allOk = summarizeBatchInstallResults([
      { hostId: null, hostName: 'My Mac', ok: true },
      { hostId: 'friendMac', hostName: 'friendMac', ok: true },
    ])
    expect(allOk.allSucceeded).toBe(true)
    expect(allOk.allFailed).toBe(false)
    expect(allOk.succeeded).toHaveLength(2)
    expect(allOk.failed).toHaveLength(0)

    const partial = summarizeBatchInstallResults([
      { hostId: null, hostName: 'My Mac', ok: true },
      { hostId: 'friendMac', hostName: 'friendMac', ok: false, error: 'timeout' },
    ])
    expect(partial.allSucceeded).toBe(false)
    expect(partial.allFailed).toBe(false)
    expect(partial.succeeded.map((r) => r.hostName)).toEqual(['My Mac'])
    expect(partial.failed.map((r) => r.hostName)).toEqual(['friendMac'])

    const allFail = summarizeBatchInstallResults([
      { hostId: 'friendMac', hostName: 'friendMac', ok: false, error: 'offline' },
    ])
    expect(allFail.allSucceeded).toBe(false)
    expect(allFail.allFailed).toBe(true)
  })
})

describe('aggregateMultiHostAttention', () => {
  it('sums attention and update counts across hosts', () => {
    expect(
      aggregateMultiHostAttention([
        { needsAttention: 1, updatesCount: 2 },
        { needsAttention: 0, updatesCount: 3 },
        { needsAttention: 2, updatesCount: 0 },
      ]),
    ).toEqual({ needsAttention: 3, updatesCount: 5 })
  })
})
