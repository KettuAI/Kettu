// Pure UI state helpers for client official relay routing and host-side relay disable warnings.

import type { TFunction } from 'i18next'
import type { ClientRelayNodes, ClientRelayOfficialNode } from '@shared/remote/hosts'
import type { RelayRegionStatus } from '@shared/remote/relay-host'
import {
  localizedRegionName,
  parseRelayPreference,
  serializeRelayPreference,
} from '@shared/remote/relay-regions'
import type { PairedDevice } from '@shared/remote/device'
import { relayLatencyTier } from './relay-latency'

/**
 * Normalizes a persisted global relay preference for the official-only routing UI.
 * Any legacy `own:...` preference falls back to `'auto'` because per-host own relay preference
 * is configured individually on each computer's detail page.
 */
export function officialRelayPreference(preference: string): string {
  const parsed = parseRelayPreference(preference)
  if (parsed.kind === 'official') return serializeRelayPreference(parsed)
  return 'auto'
}

export interface OfficialRelaySummaryInfo {
  mode: 'auto' | 'manual'
  activePreference: string
  activeNode: ClientRelayOfficialNode | null
}

/**
 * Computes the summary row state for official relay routing: whether automatic or pinned to a
 * specific official region, and the best active/fastest official node to display.
 */
export function summarizeOfficialRelay(
  nodes: ClientRelayNodes,
  preference?: string,
): OfficialRelaySummaryInfo {
  const activePreference = officialRelayPreference(preference ?? nodes.preference)
  const parsed = parseRelayPreference(activePreference)
  if (parsed.kind === 'official') {
    const matched = nodes.official.find((node) => node.id === parsed.id) ?? null
    if (matched) return { mode: 'manual', activePreference, activeNode: matched }
  }
  const inUse = nodes.official.find((node) => node.inUse) ?? null
  if (inUse) return { mode: 'auto', activePreference: 'auto', activeNode: inUse }
  let fastest: ClientRelayOfficialNode | null = null
  for (const node of nodes.official) {
    if (relayLatencyTier(node.rtt) === null || node.rtt === null) continue
    if (fastest === null || (fastest.rtt !== null && node.rtt < fastest.rtt)) fastest = node
  }
  return {
    mode: 'auto',
    activePreference: 'auto',
    activeNode: fastest ?? nodes.official[0] ?? null,
  }
}

/** Localized label for an official relay region; never falls back to hostnames or IPs. */
export function officialRegionLabel(
  t: TFunction<'settings'>,
  language: string,
  node: ClientRelayOfficialNode,
): string {
  if (node.id === 'main') return t('remote.relay.regionMain')
  return (
    localizedRegionName(node.name, node.names, language) ??
    t('remote.relay.region', { id: node.id.toUpperCase() })
  )
}

/** Warning context shown before turning off a host relay when paired/offline devices exist. */
export interface RelayDisableWarning {
  target: 'official' | 'own'
  leavesNone: boolean
  affectedCount: number
  offlineNames: string[]
}

/**
 * Computes whether disabling either relay requires an offline-device warning dialog (D3).
 * Turning off the last enabled relay warns whenever any paired device exists; turning off either
 * official or own relay while both are enabled warns whenever any paired device is offline.
 */
export function relayDisableWarning(input: {
  target: 'official' | 'own'
  officialEnabled: boolean
  ownEnabled: boolean
  dualRelay: boolean
  devices: readonly Pick<PairedDevice, 'id' | 'name'>[]
  onlineIds: readonly string[]
}): RelayDisableWarning | null {
  const { target, officialEnabled, ownEnabled, dualRelay, devices, onlineIds } = input
  const leavesNone =
    target === 'official' ? (dualRelay ? !ownEnabled : true) : dualRelay ? !officialEnabled : true
  const online = new Set(onlineIds)
  const offline = devices.filter((device) => !online.has(device.id))
  if (leavesNone && devices.length > 0) {
    return {
      target,
      leavesNone: true,
      affectedCount: devices.length,
      offlineNames: offline.map((device) => device.name),
    }
  }
  if (!leavesNone && offline.length > 0) {
    return {
      target,
      leavesNone: false,
      affectedCount: offline.length,
      offlineNames: offline.map((device) => device.name),
    }
  }
  return null
}

/**
 * Selects the compact summary chips for host-side automatic official regions: main relay plus all
 * actively connected regions (falling back to the first two entries while connecting).
 */
export function summarizeHostRegions(nodes: readonly RelayRegionStatus[]): RelayRegionStatus[] {
  const active = nodes.filter(
    (entry) => entry.id === 'main' || entry.connection.state === 'connected',
  )
  return active.length > 0 ? active : nodes.slice(0, 2)
}
