// Pure UI view-model helpers for multi-relay combinations, priority/auto route previews,
// host-detail route classification, Remote Desktop data-path summaries, and cloud relay tiers.
// Imports nothing of React, DOM, or i18n so desktop, web, and unit tests share one source of truth.

import type { OwnRelayConfig } from '../settings'
import { normalizeRelayOrder } from '../settings'
import type { PairedDevice } from './device'
import type {
  ClientRelayNodes,
  ClientRelayOfficialNode,
  ClientRelayOwnNode,
  HostRelayRoute,
  HostStatus,
} from './hosts'
import { isLocalHost } from './address'
import {
  hostOwnRelays,
  officialRelayUrls,
  relayOrigin,
  RELAY_URL,
  type RelayGroup,
  type RelayRoutingMode,
} from './relay'
import type { RelayConnection, RelayRegionStatus, RelayStatus } from './relay-host'
import { regionGroupOf } from './relay-regions'
import type { OwnRelayReport, RelayReport } from './status'

export type RelaySlotKind = 'official' | 'community' | 'own'

export type RelayLockedReason = 'local' | 'signed_out' | 'pro_required'

/** A single sortable entry in Settings › Remote access › Relay combination & failover. */
export interface RelayChainEntry {
  slot: string
  kind: RelaySlotKind
  id: string
  /** Custom user alias for a self-hosted relay, or null. */
  name: string | null
  /** Normalized URL for a self-hosted relay, or null for cloud pools. */
  url: string | null
  /** Raw persisted switch value in settings. */
  settingEnabled: boolean
  /** Effective enabled state after local-mode / sign-in / plan locks. */
  enabled: boolean
  /** Why the entry cannot be enabled right now, or null when usable. */
  lockedReason: RelayLockedReason | null
  /** 1-based rank among enabled entries in `'priority'` mode; null in `'auto'` mode or when off. */
  rank: number | null
  /** True for paid official and self-hosted relays; false for the community sponsored pool. */
  supportsRemoteDesktop: boolean
  connected: boolean
  connecting: boolean
  failed: boolean
  /** Lowest measured RTT across connected/available nodes for this slot, or null. */
  bestRtt: number | null
  /** Number of connected regions (for official/community pools). */
  connectedRegionCount: number
  /** Active/listed region nodes belonging to this cloud pool. */
  regions: RelayRegionStatus[]
  /** Live statuses of active connections in this cloud pool. */
  activeRelays: RelayStatus[]
  /** Persisted config when `kind === 'own'`. */
  ownConfig?: OwnRelayConfig
  /** Live report when `kind === 'own'`. */
  ownReport?: OwnRelayReport | null
}

/** Extracts `host[:port]` from a relay URL for concise display. */
export function relayHostLabel(url: string): string {
  return URL.parse(url)?.host ?? url
}

function minRtt(values: readonly (number | null | undefined)[]): number | null {
  let best: number | null = null
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      if (best === null || value < best) best = value
    }
  }
  return best
}

function connectionFailed(connection: RelayConnection | undefined): boolean {
  return (
    connection?.state === 'retrying' ||
    connection?.state === 'refused' ||
    connection?.state === 'conflict'
  )
}

function partitionCloudRegions(relay: RelayReport | undefined): {
  officialActive: RelayStatus[]
  communityActive: RelayStatus[]
  officialAvailable: RelayRegionStatus[]
  communityAvailable: RelayRegionStatus[]
} {
  if (!relay || relay.state !== 'on') {
    return {
      officialActive: [],
      communityActive: [],
      officialAvailable: [],
      communityAvailable: [],
    }
  }
  const officialActive =
    relay.officialRelays ?? relay.relays.filter((entry) => regionGroupOf(entry) === 'official')
  const communityActive =
    relay.communityRelays ?? relay.relays.filter((entry) => regionGroupOf(entry) !== 'official')

  const available =
    relay.available && relay.available.length > 0
      ? relay.available
      : relay.relays.map((entry) => ({ ...entry, rtt: entry.rtt ?? null }))

  const officialAvailable = available.filter((entry) => regionGroupOf(entry) === 'official')
  const communityAvailable = available.filter((entry) => regionGroupOf(entry) !== 'official')

  return { officialActive, communityActive, officialAvailable, communityAvailable }
}

/**
 * Whether an account's known cloud relay entitlements permit the Official (Pro) relay pool.
 * Unknown or unhydrated states (`undefined`, `null`, or empty `[]`) do not falsely downgrade
 * signed-in accounts before `/api/v1/me` or a relay token reports their groups.
 */
export function isOfficialRelayEntitled(
  accountRelayGroups?: readonly RelayGroup[] | null,
): boolean {
  if (!accountRelayGroups || accountRelayGroups.length === 0) return true
  return accountRelayGroups.includes('official')
}

/** Builds ordered view-model entries for the unified multi-relay settings card. */
export function buildRelayChainEntries(input: {
  relayOrder: readonly string[]
  relayMode: RelayRoutingMode
  officialRelay: boolean
  communityRelay: boolean
  ownRelays: readonly OwnRelayConfig[]
  relayReport?: RelayReport
  cloudOff: boolean
  signedIn: boolean
  /** Account relay pool entitlements when signed in; omitted for remote hosts where unknown. */
  accountRelayGroups?: readonly RelayGroup[] | null
  /** Optional fallback key tail for single legacy own relay report. */
  legacyKeyEnd?: string | null
}): RelayChainEntry[] {
  const {
    relayMode,
    officialRelay,
    communityRelay,
    ownRelays,
    relayReport,
    cloudOff,
    signedIn,
    accountRelayGroups,
  } = input
  const order = normalizeRelayOrder(input.relayOrder, ownRelays)
  const ownById = new Map(ownRelays.map((entry) => [entry.id, entry]))
  const reportsById = new Map<string, OwnRelayReport>()
  const reportsByUrl = new Map<string, OwnRelayReport>()
  for (const report of relayReport?.ownRelays ?? []) {
    if (report.id) reportsById.set(report.id, report)
    reportsByUrl.set(report.url, report)
  }
  if (relayReport?.own && !reportsByUrl.has(relayReport.own.url)) {
    reportsByUrl.set(relayReport.own.url, relayReport.own)
  }

  const { officialActive, communityActive, officialAvailable, communityAvailable } =
    partitionCloudRegions(relayReport)

  const officialEntitled =
    !cloudOff &&
    signedIn &&
    (officialActive.length > 0 || isOfficialRelayEntitled(accountRelayGroups))

  const officialLock: RelayLockedReason | null = cloudOff
    ? 'local'
    : !signedIn
      ? 'signed_out'
      : !officialEntitled
        ? 'pro_required'
        : null

  const communityLock: RelayLockedReason | null = cloudOff
    ? 'local'
    : !signedIn
      ? 'signed_out'
      : null

  const rawEntries: RelayChainEntry[] = []

  for (const slot of order) {
    if (slot === 'official') {
      const enabled = officialLock === null && officialRelay
      const connectedNodes = officialActive.filter((r) => r.connection.state === 'connected')
      const connected = enabled && connectedNodes.length > 0
      const connecting =
        enabled && !connected && officialActive.some((r) => r.connection.state === 'connecting')
      const failed =
        enabled &&
        !connected &&
        !connecting &&
        (officialActive.some((r) => connectionFailed(r.connection)) ||
          (relayReport?.state === 'on' && Boolean(relayReport.authProblem)))
      const bestRtt = minRtt([
        ...connectedNodes.map((r) => r.rtt),
        ...officialAvailable.map((r) => r.rtt),
      ])
      rawEntries.push({
        slot,
        kind: 'official',
        id: 'official',
        name: null,
        url: null,
        settingEnabled: officialRelay,
        enabled,
        lockedReason: officialLock,
        rank: null,
        supportsRemoteDesktop: true,
        connected,
        connecting,
        failed,
        bestRtt,
        connectedRegionCount: connectedNodes.length,
        regions: officialAvailable,
        activeRelays: officialActive,
      })
      continue
    }

    if (slot === 'community') {
      const enabled = communityLock === null && communityRelay
      const connectedNodes = communityActive.filter((r) => r.connection.state === 'connected')
      const connected = enabled && connectedNodes.length > 0
      const connecting =
        enabled && !connected && communityActive.some((r) => r.connection.state === 'connecting')
      const failed =
        enabled &&
        !connected &&
        !connecting &&
        (communityActive.some((r) => connectionFailed(r.connection)) ||
          (relayReport?.state === 'on' && Boolean(relayReport.authProblem)))
      const bestRtt = minRtt([
        ...connectedNodes.map((r) => r.rtt),
        ...communityAvailable.map((r) => r.rtt),
      ])
      rawEntries.push({
        slot,
        kind: 'community',
        id: 'community',
        name: null,
        url: null,
        settingEnabled: communityRelay,
        enabled,
        lockedReason: communityLock,
        rank: null,
        supportsRemoteDesktop: false,
        connected,
        connecting,
        failed,
        bestRtt,
        connectedRegionCount: connectedNodes.length,
        regions: communityAvailable,
        activeRelays: communityActive,
      })
      continue
    }

    if (slot.startsWith('own:')) {
      const id = slot.slice('own:'.length)
      const config = ownById.get(id)
      if (!config) continue
      const report = reportsById.get(id) ?? reportsByUrl.get(config.url) ?? null
      const conn = report?.connection
      const enabled = config.enabled
      const connected =
        enabled && (conn ? conn.state === 'connected' : Boolean(report && report.rtt !== null))
      const connecting =
        enabled &&
        !connected &&
        (conn ? conn.state === 'connecting' : Boolean(report && report.rtt === null))
      const failed = enabled && !connected && !connecting && (!report || connectionFailed(conn))
      rawEntries.push({
        slot,
        kind: 'own',
        id: config.id,
        name: config.name,
        url: config.url,
        settingEnabled: config.enabled,
        enabled,
        lockedReason: null,
        rank: null,
        supportsRemoteDesktop: true,
        connected,
        connecting,
        failed,
        bestRtt: report?.rtt ?? null,
        connectedRegionCount: connected ? 1 : 0,
        regions: [],
        activeRelays: [],
        ownConfig: config,
        ownReport: report,
      })
    }
  }

  let nextRank = 1
  for (const entry of rawEntries) {
    if (relayMode === 'priority' && entry.enabled) {
      entry.rank = nextRank++
    }
  }
  return rawEntries
}

export interface RoutePreviewStep {
  slot: string
  kind: RelaySlotKind
  id: string
  name: string | null
  url: string | null
  bestRtt: number | null
  rank: number | null
}

export interface RoutePreview {
  mode: RelayRoutingMode
  normal: RoutePreviewStep[]
  remoteDesktop: RoutePreviewStep[]
  skippedCommunityForRd: boolean
}

/** Computes effective route preview chains for normal sessions and Remote Desktop. */
export function buildRoutePreview(
  entries: readonly RelayChainEntry[],
  mode: RelayRoutingMode,
): RoutePreview {
  const enabled = entries.filter((entry) => entry.enabled)
  const ordered =
    mode === 'auto'
      ? [...enabled].sort((a, b) => {
          if (a.bestRtt !== null && b.bestRtt !== null && a.bestRtt !== b.bestRtt) {
            return a.bestRtt - b.bestRtt
          }
          if (a.bestRtt !== null && b.bestRtt === null) return -1
          if (a.bestRtt === null && b.bestRtt !== null) return 1
          return 0
        })
      : enabled

  const toStep = (entry: RelayChainEntry): RoutePreviewStep => ({
    slot: entry.slot,
    kind: entry.kind,
    id: entry.id,
    name: entry.name,
    url: entry.url,
    bestRtt: entry.bestRtt,
    rank: entry.rank,
  })

  const normal = ordered.map(toStep)
  const remoteDesktop = ordered.filter((entry) => entry.supportsRemoteDesktop).map(toStep)
  const skippedCommunityForRd = enabled.some((entry) => entry.kind === 'community')

  return { mode, normal, remoteDesktop, skippedCommunityForRd }
}

/** Moves an item in `order` from `from` index to `to` index, returning a new array or null if unchanged. */
export function moveRelaySlotByIndex(
  order: readonly string[],
  from: number,
  to: number,
): string[] | null {
  if (from === to || from < 0 || to < 0 || from >= order.length || to >= order.length) return null
  const next = [...order]
  const [moved] = next.splice(from, 1)
  if (!moved) return null
  next.splice(to, 0, moved)
  return next
}

/** Moves `slot` up (`-1`) or down (`+1`) by one position in `order`, or returns null at boundary. */
export function moveRelaySlotByDelta(
  order: readonly string[],
  slot: string,
  delta: -1 | 1,
): string[] | null {
  const index = order.indexOf(slot)
  if (index < 0) return null
  return moveRelaySlotByIndex(order, index, index + delta)
}

/** Moves `slot` to index 0 of `order`, or returns null if already first or missing. */
export function moveRelaySlotToTop(order: readonly string[], slot: string): string[] | null {
  const index = order.indexOf(slot)
  if (index <= 0) return null
  return moveRelaySlotByIndex(order, index, 0)
}

/** Warning context shown before turning off or removing a host relay slot when devices exist. */
export interface MultiRelayDisableWarning {
  targetSlot: string
  targetKind: RelaySlotKind
  action: 'disable' | 'remove'
  leavesNone: boolean
  affectedCount: number
  offlineNames: string[]
}

/**
 * Computes whether turning off or removing a relay slot requires an offline-device / last-relay
 * confirmation dialog.
 */
export function multiRelayDisableWarning(input: {
  targetSlot: string
  action?: 'disable' | 'remove'
  enabledSlots: readonly string[]
  devices: readonly Pick<PairedDevice, 'id' | 'name'>[]
  onlineIds: readonly string[]
}): MultiRelayDisableWarning | null {
  const { targetSlot, enabledSlots, devices, onlineIds } = input
  const action = input.action ?? 'disable'
  const wasEnabled = enabledSlots.includes(targetSlot)
  if (!wasEnabled) return null
  const targetKind: RelaySlotKind =
    targetSlot === 'official' ? 'official' : targetSlot === 'community' ? 'community' : 'own'
  const remaining = enabledSlots.filter((slot) => slot !== targetSlot)
  const leavesNone = remaining.length === 0
  const online = new Set(onlineIds)
  const offline = devices.filter((device) => !online.has(device.id))
  if (leavesNone && devices.length > 0) {
    return {
      targetSlot,
      targetKind,
      action,
      leavesNone: true,
      affectedCount: devices.length,
      offlineNames: offline.map((device) => device.name),
    }
  }
  if (!leavesNone && offline.length > 0) {
    return {
      targetSlot,
      targetKind,
      action,
      leavesNone: false,
      affectedCount: offline.length,
      offlineNames: offline.map((device) => device.name),
    }
  }
  return null
}

/** One entry in a paired host's advertised relay chain (displayed on Host Detail). */
export interface HostRelayChainItem {
  slot: string
  kind: RelaySlotKind
  /** Normalized origin for `kind === 'own'`. */
  origin?: string
  /** Optional friendly name advertised by the host or matched locally. */
  name?: string
  pinned?: boolean
  rtt: number | null
  active: boolean
  /** 1-based rank when host advertises priority mode; null in auto mode. */
  rank: number | null
  supportsRemoteDesktop: boolean
}

function normalizeRelayUrlForMatch(url: string): string {
  const trimmed = url.trim()
  const httpUrl = trimmed.replace(/^ws(s?):\/\//i, 'http$1://')
  return relayOrigin(httpUrl) ?? trimmed.replace(/\/+$/, '').toLowerCase()
}

function normalizedRelayOrigin(url: string): string {
  const trimmed = url.trim()
  const httpUrl = trimmed.replace(/^ws(s?):\/\//i, 'http$1://')
  return relayOrigin(httpUrl) ?? trimmed
}

function findOfficialRelayNode(
  relayUrl: string,
  relayNodes?: ClientRelayNodes | null,
): ClientRelayOfficialNode | null {
  if (!relayNodes || relayNodes.official.length === 0) return null
  const exact = relayNodes.official.find((node) => node.url === relayUrl)
  if (exact) return exact
  const normalized = normalizeRelayUrlForMatch(relayUrl)
  return (
    relayNodes.official.find((node) => normalizeRelayUrlForMatch(node.url) === normalized) ?? null
  )
}

function findOwnRelayNode(
  origin: string,
  relayNodes?: ClientRelayNodes | null,
): ClientRelayOwnNode | null {
  if (!relayNodes || relayNodes.own.length === 0) return null
  const exact = relayNodes.own.find((node) => node.origin === origin)
  if (exact) return exact
  const normalized = normalizeRelayUrlForMatch(origin)
  return (
    relayNodes.own.find((node) => normalizeRelayUrlForMatch(node.origin) === normalized) ?? null
  )
}

function resolveCloudRelayTier(
  relayUrl: string,
  relayNodes?: ClientRelayNodes | null,
  hostGroups?: readonly RelayGroup[],
): 'official' | 'community' {
  const matched = findOfficialRelayNode(relayUrl, relayNodes)
  if (matched) {
    return regionGroupOf(matched) === 'official' ? 'official' : 'community'
  }
  if (hostGroups && hostGroups.length === 1 && hostGroups[0] === 'official') {
    return 'official'
  }
  return 'community'
}

/** Builds a paired host's synced relay chain in its advertised routing order. */
export function buildHostRelayChain(
  host: Pick<HostStatus, 'ssh' | 'relay' | 'connection'>,
  relayNodes?: ClientRelayNodes | null,
  mainRelayUrl?: string | null,
): HostRelayChainItem[] {
  if (host.ssh) return []
  const main = mainRelayUrl || RELAY_URL
  const relay = host.relay
  const activeRelayUrl =
    host.connection.state === 'online' && 'relay' in host.connection ? host.connection.relay : null
  const activeIsOwn =
    host.connection.state === 'online' && 'relay' in host.connection && Boolean(host.connection.own)
  const activeCloudTier =
    activeRelayUrl && !activeIsOwn
      ? resolveCloudRelayTier(activeRelayUrl, relayNodes, relay?.groups)
      : null

  const owns = relay ? hostOwnRelays(relay, main) : []
  const ownByOrigin = new Map<string, (typeof owns)[number]>()
  for (const entry of owns) {
    const origin = normalizedRelayOrigin(entry.url)
    ownByOrigin.set(origin, entry)
  }

  const officialUrls = relay ? officialRelayUrls(relay, main) : []
  const hasCloudUrls = officialUrls.length > 0
  let hasOfficial = false
  let hasCommunity = false
  if (relay?.groups && relay.groups.length > 0) {
    hasOfficial = relay.groups.includes('official')
    hasCommunity = relay.groups.includes('community')
  } else if (hasCloudUrls) {
    // Older hosts without explicit `groups` advertised official/community via cloud URLs.
    const anyOfficialNode = officialUrls.some((url) => {
      const matched = findOfficialRelayNode(url, relayNodes)
      return matched ? regionGroupOf(matched) === 'official' : false
    })
    const anyCommunityNode = officialUrls.some((url) => {
      const matched = findOfficialRelayNode(url, relayNodes)
      return matched ? regionGroupOf(matched) !== 'official' : true
    })
    hasOfficial = anyOfficialNode
    hasCommunity = anyCommunityNode || !anyOfficialNode
  } else if (activeRelayUrl && !activeIsOwn) {
    if (activeCloudTier === 'official') hasOfficial = true
    else hasCommunity = true
  }

  // Add active own relay if not present in `host.relay` (e.g. partial older state).
  if (activeRelayUrl && activeIsOwn) {
    const origin = normalizedRelayOrigin(activeRelayUrl)
    if (!ownByOrigin.has(origin)) {
      ownByOrigin.set(origin, { url: origin })
    }
  }

  const policyMode: RelayRoutingMode = relay?.policy?.mode ?? 'priority'
  const rawOrder: string[] = []
  const pushSlot = (slot: string): void => {
    if (!rawOrder.includes(slot)) rawOrder.push(slot)
  }
  for (const slot of relay?.policy?.order ?? []) {
    if (slot === 'official' && hasOfficial) pushSlot(slot)
    else if (slot === 'community' && hasCommunity) pushSlot(slot)
    else if (slot.startsWith('own:')) {
      const origin = relayOrigin(slot.slice('own:'.length)) ?? slot.slice('own:'.length)
      if (ownByOrigin.has(origin)) pushSlot(`own:${origin}`)
    }
  }
  if (hasOfficial) pushSlot('official')
  if (hasCommunity) pushSlot('community')
  for (const origin of ownByOrigin.keys()) pushSlot(`own:${origin}`)

  const officialBestRtt = minRtt(
    (relayNodes?.official ?? [])
      .filter((node) => regionGroupOf(node) === 'official')
      .map((node) => node.rtt),
  )
  const communityBestRtt = minRtt(
    (relayNodes?.official ?? [])
      .filter((node) => regionGroupOf(node) !== 'official')
      .map((node) => node.rtt),
  )

  return rawOrder.map((slot, index): HostRelayChainItem => {
    const rank = policyMode === 'priority' ? index + 1 : null
    if (slot === 'official') {
      return {
        slot,
        kind: 'official',
        rtt: officialBestRtt,
        active: activeCloudTier === 'official',
        rank,
        supportsRemoteDesktop: true,
      }
    }
    if (slot === 'community') {
      return {
        slot,
        kind: 'community',
        rtt: communityBestRtt,
        active: activeCloudTier === 'community',
        rank,
        supportsRemoteDesktop: false,
      }
    }
    const origin = slot.slice('own:'.length)
    const entry = ownByOrigin.get(origin)
    const matchedOwn = findOwnRelayNode(origin, relayNodes)
    const activeOrigin = activeRelayUrl ? normalizedRelayOrigin(activeRelayUrl) : null
    return {
      slot,
      kind: 'own',
      origin,
      ...(entry?.name || matchedOwn?.name ? { name: entry?.name ?? matchedOwn?.name } : {}),
      ...(entry?.pin ? { pinned: true } : {}),
      rtt: matchedOwn?.rtt ?? null,
      active: Boolean(
        activeIsOwn &&
        activeOrigin !== null &&
        normalizeRelayUrlForMatch(activeOrigin) === normalizeRelayUrlForMatch(origin),
      ),
      rank,
      supportsRemoteDesktop: true,
    }
  })
}

/** Whether a non-SSH host has at least two relay choices (any mix of official, community, and own). */
export function hostHasMultiRelay(
  host: Pick<HostStatus, 'ssh' | 'relay' | 'connection'>,
  relayNodes?: ClientRelayNodes | null,
  mainRelayUrl?: string | null,
): boolean {
  if (host.ssh) return false
  return buildHostRelayChain(host, relayNodes, mainRelayUrl).length >= 2
}

export type HostActiveRouteKind =
  'ssh' | 'p2p' | 'lan' | 'direct' | 'own' | 'official' | 'community' | 'offline'

export interface HostActiveRouteInfo {
  kind: HostActiveRouteKind
  /** Matched own relay origin when `kind === 'own'`. */
  origin?: string
  /** Friendly own relay alias when known. */
  ownName?: string
  /** Matched cloud relay node when `kind === 'official' | 'community'`. */
  cloudNode?: ClientRelayOfficialNode | null
  rtt: number | null
  /** True when connected via a lower-priority backup relay than the host's #1 slot. */
  isFailover: boolean
  /** Active slot token (`'official' | 'community' | 'own:<origin>'`), or null if non-relay. */
  activeSlot: string | null
  /** First slot token in the host's priority chain when `isFailover === true`. */
  primarySlot: HostRelayChainItem | null
}

/** Classifies a paired host's active route, distinguishing Official Pro vs Community vs Self-hosted. */
export function classifyHostActiveRoute(
  host: Pick<HostStatus, 'ssh' | 'relay' | 'relayRoute' | 'connection'>,
  relayNodes?: ClientRelayNodes | null,
  mainRelayUrl?: string | null,
): HostActiveRouteInfo {
  if (host.ssh) {
    return {
      kind: 'ssh',
      rtt: null,
      isFailover: false,
      activeSlot: null,
      primarySlot: null,
    }
  }
  const { connection } = host
  if (connection.state !== 'online') {
    return {
      kind: 'offline',
      rtt: null,
      isFailover: false,
      activeSlot: null,
      primarySlot: null,
    }
  }
  if ('peer' in connection) {
    return {
      kind: 'p2p',
      rtt: null,
      isFailover: false,
      activeSlot: null,
      primarySlot: null,
    }
  }
  if (!('relay' in connection)) {
    return {
      kind: isLocalHost(connection.address.host) ? 'lan' : 'direct',
      rtt: null,
      isFailover: false,
      activeSlot: null,
      primarySlot: null,
    }
  }
  const chain = buildHostRelayChain(host, relayNodes, mainRelayUrl)
  const followsPriority =
    (host.relayRoute === undefined || host.relayRoute === 'follow') &&
    (host.relay?.policy?.mode ?? 'priority') === 'priority'

  if (connection.own) {
    const origin = normalizedRelayOrigin(connection.relay)
    const activeSlot = `own:${origin}`
    const matchedChain = chain.find((item) => item.slot === activeSlot)
    const matchedNode = findOwnRelayNode(origin, relayNodes)
    const primarySlot = chain[0] ?? null
    const isFailover = Boolean(followsPriority && primarySlot && primarySlot.slot !== activeSlot)
    return {
      kind: 'own',
      origin,
      ...(matchedChain?.name || matchedNode?.name
        ? { ownName: matchedChain?.name ?? matchedNode?.name }
        : {}),
      rtt: matchedNode?.rtt ?? null,
      isFailover,
      activeSlot,
      primarySlot: isFailover ? primarySlot : null,
    }
  }

  const cloudNode = findOfficialRelayNode(connection.relay, relayNodes)
  const tier = resolveCloudRelayTier(connection.relay, relayNodes, host.relay?.groups)
  const activeSlot = tier
  const primarySlot = chain[0] ?? null
  const isFailover = Boolean(followsPriority && primarySlot && primarySlot.slot !== activeSlot)
  return {
    kind: tier,
    cloudNode,
    rtt: cloudNode?.rtt ?? null,
    isFailover,
    activeSlot,
    primarySlot: isFailover ? primarySlot : null,
  }
}

export interface HostRemoteDesktopPath {
  relayFallbacks: HostRelayChainItem[]
  skipsCommunity: boolean
  directOrP2pOnly: boolean
}

/** Computes a host's effective Remote Desktop data path (always Direct/P2P first, skipping community). */
export function hostRemoteDesktopPath(
  host: Pick<HostStatus, 'ssh' | 'relay' | 'connection'>,
  relayNodes?: ClientRelayNodes | null,
  mainRelayUrl?: string | null,
): HostRemoteDesktopPath {
  const chain = buildHostRelayChain(host, relayNodes, mainRelayUrl)
  const relayFallbacks = chain.filter((item) => item.supportsRemoteDesktop)
  const skipsCommunity = chain.some((item) => item.kind === 'community')
  return {
    relayFallbacks,
    skipsCommunity,
    directOrP2pOnly: relayFallbacks.length === 0,
  }
}

/**
 * True when an online host's active transport is on a community/main relay that cannot carry
 * Remote Desktop video directly (so starting RD must use P2P or another allowed path).
 */
export function isHostOnCommunityRelay(
  host: Pick<HostStatus, 'ssh' | 'relay' | 'relayRoute' | 'connection'>,
  relayNodes?: ClientRelayNodes | null,
  mainRelayUrl?: string | null,
): boolean {
  return classifyHostActiveRoute(host, relayNodes, mainRelayUrl).kind === 'community'
}

export type HostRelayPreferenceMode = 'follow' | 'auto' | 'prefer'

export interface HostRelayPreferenceUi {
  mode: HostRelayPreferenceMode
  preferredSlot: string | null
}

/** Maps a persisted `HostRelayRoute` (including legacy `'own'`/`'official'`) to the 3-way UI model. */
export function parseHostRelayRouteUi(
  route: HostRelayRoute | undefined,
  chain: readonly HostRelayChainItem[],
): HostRelayPreferenceUi {
  if (!route || route === 'follow') {
    return { mode: 'follow', preferredSlot: null }
  }
  if (route === 'auto') {
    return { mode: 'auto', preferredSlot: null }
  }
  if (route === 'prefer:official') {
    return { mode: 'prefer', preferredSlot: 'official' }
  }
  if (route === 'prefer:community') {
    return { mode: 'prefer', preferredSlot: 'community' }
  }
  if (route.startsWith('prefer:own:')) {
    const origin = route.slice('prefer:own:'.length)
    return { mode: 'prefer', preferredSlot: `own:${origin}` }
  }
  if (route === 'own') {
    const firstOwn = chain.find((item) => item.kind === 'own')
    return { mode: 'prefer', preferredSlot: firstOwn?.slot ?? null }
  }
  // Legacy `'official'`
  const firstCloud =
    chain.find((item) => item.kind === 'official') ??
    chain.find((item) => item.kind === 'community')
  return { mode: 'prefer', preferredSlot: firstCloud?.slot ?? 'official' }
}

/** Converts a host chain slot (`'official' | 'community' | 'own:<origin>'`) into a `HostRelayRoute`. */
export function hostRelayRouteFromSlot(slot: string): HostRelayRoute {
  if (slot === 'official') return 'prefer:official'
  if (slot === 'community') return 'prefer:community'
  if (slot.startsWith('own:')) {
    const origin = slot.slice('own:'.length)
    return `prefer:own:${origin}`
  }
  return 'follow'
}

export interface GroupedCloudRelayNodes {
  official: ClientRelayOfficialNode[]
  community: ClientRelayOfficialNode[]
}

/** Splits client cloud relay nodes into Quality Relay Pool (`official`) vs Sponsor Relay Pool (`community` + main fallback). */
export function groupClientCloudRelays(
  nodes: readonly ClientRelayOfficialNode[],
): GroupedCloudRelayNodes {
  const official: ClientRelayOfficialNode[] = []
  const community: ClientRelayOfficialNode[] = []
  for (const node of nodes) {
    if (regionGroupOf(node) === 'official') official.push(node)
    else community.push(node)
  }
  return { official, community }
}
