// Pure UI state helpers for client official relay routing and host-side relay disable warnings.

import type { TFunction } from 'i18next'
import type { ClientRelayNodes, ClientRelayOfficialNode } from '@shared/remote/hosts'
import type { RelayRegionStatus } from '@shared/remote/relay-host'
import {
  localizedRegionName,
  parseRelayPreference,
  resolveOfficialRelaySelection,
  serializeRelayPreference,
  type OfficialRelaySelection,
} from '@shared/remote/relay-regions'
import type { PairedDevice } from '@shared/remote/device'

export {
  buildHostRelayChain,
  buildRelayChainEntries,
  buildRoutePreview,
  classifyHostActiveRoute,
  groupClientCloudRelays,
  hostHasMultiRelay,
  hostRelayRouteFromSlot,
  hostRemoteDesktopPath,
  isHostOnCommunityRelay,
  moveRelaySlotByDelta,
  moveRelaySlotByIndex,
  moveRelaySlotToTop,
  multiRelayDisableWarning,
  parseHostRelayRouteUi,
  relayHostLabel,
  type GroupedCloudRelayNodes,
  type HostActiveRouteInfo,
  type HostActiveRouteKind,
  type HostRelayChainItem,
  type HostRelayPreferenceMode,
  type HostRelayPreferenceUi,
  type HostRemoteDesktopPath,
  type MultiRelayDisableWarning,
  type RelayChainEntry,
  type RelayLockedReason,
  type RelaySlotKind,
  type RoutePreview,
  type RoutePreviewStep,
} from '@shared/remote/relay-ui-model'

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

export type OfficialRelaySummaryInfo = OfficialRelaySelection<ClientRelayOfficialNode>

/**
 * 计算官方中继路由外层摘要与节点选择弹窗的统一状态：
 * - 按「使用中优先 → 实测 RTT 升序（已测优先于未测）→ 原序」排序；
 * - 当持久化偏好不在当前区域清单时统一回退为自动模式并记录缺失节点 ID，保留原偏好待后续自动恢复。
 */
export function summarizeOfficialRelay(
  nodes: ClientRelayNodes,
  preference?: string,
): OfficialRelaySummaryInfo {
  return resolveOfficialRelaySelection(nodes.official, preference ?? nodes.preference)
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
