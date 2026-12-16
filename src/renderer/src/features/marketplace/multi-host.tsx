// Multi-host Marketplace scope context, reactive per-item aggregation hooks, update-check
// aggregation across visible online hosts, and consolidated batch-install toast helpers.

import { createContext, useCallback, useContext, useMemo, useSyncExternalStore } from 'react'
import { mcpFingerprint, type McpSpec } from '@shared/marketplace'
import {
  aggregateMarketplaceHostStatus,
  aggregateMultiHostAttention,
  isMultiHostMarketplace,
  resolveMarketplaceTargetHosts,
  summarizeBatchInstallResults,
  type BatchInstallHostResult,
  type HostAttentionCounts,
  type MarketplaceTargetHost,
  type MultiHostInstallSummary,
} from '@shared/marketplace-multi-host'
import { deriveMarketplaceUpdateSummary } from '@shared/marketplace-updates'
import { toast } from '@renderer/components/ui/toast'
import { currentLocale, i18n } from '@renderer/lib/i18n'
import { hostPlatform, isWeb } from '@renderer/lib/platform'
import {
  cachedHostScopeOf,
  getInstalledThemesForHost,
  LOCAL_SCOPE,
  scopeOfHost,
  subscribeHostThemes,
  type HostScope,
} from '@renderer/stores/host-scope'
import { useOtherHosts } from '@renderer/stores/hosts'
import { busyKey } from '@renderer/stores/marketplace'
import { useSettingsStore } from '@renderer/stores/settings'
import { useThemesStore } from '@renderer/stores/themes'
import { useHostName, useWindowHosts } from '@renderer/stores/window-host'
import { useWorkflowsStore, workflowsKey } from '@renderer/stores/workflows'
import { useAttentionSummary } from './hooks'
import { useNativePlugins, useNativePluginsStore } from './native-plugin-hooks'
import { pluginBusy, sourceKey } from './plugin-actions'
import { listingOrigin } from './workflow-model'

const tm = i18n.getFixedT(null, 'marketplace')

export interface MarketplaceScopeValue {
  /** Explicitly pinned host from a deep link or an embedded computer group; undefined when following sidebar. */
  pinnedHostId: string | null | undefined
  /** Ordered visible target hosts for the current Marketplace view. */
  targetHosts: readonly MarketplaceTargetHost[]
  /** True when following the sidebar's global host switcher and > 1 computer is visible. */
  isMultiHost: boolean
}

const DEFAULT_LOCAL_HOST: MarketplaceTargetHost = {
  id: null,
  name: '',
  platform: hostPlatform(),
  remote: false,
  online: true,
  connecting: false,
  away: false,
  lastOnlineAt: null,
}

export const MarketplaceScopeContext = createContext<MarketplaceScopeValue>({
  pinnedHostId: undefined,
  targetHosts: [DEFAULT_LOCAL_HOST],
  isMultiHost: false,
})

/** Reads the active Marketplace multi-host context. */
export function useMarketplaceScopeInfo(): MarketplaceScopeValue {
  return useContext(MarketplaceScopeContext)
}

/** Resolves the ordered target hosts and multi-host flag from `pinnedHostId` + sidebar host switcher. */
export function useResolvedMarketplaceScope(
  pinnedHostId: string | null | undefined,
): MarketplaceScopeValue {
  const windowHostIds = useWindowHosts()
  const others = useOtherHosts()
  const hostName = useHostName()
  const localName = hostName(null)
  const localPlatform = hostPlatform()

  return useMemo(() => {
    const visibleHostIds =
      pinnedHostId !== undefined ? [pinnedHostId] : isWeb ? [null] : windowHostIds
    const targetHosts = resolveMarketplaceTargetHosts({
      visibleHostIds,
      localHost: { name: localName, platform: localPlatform },
      otherHosts: others,
    })
    return {
      pinnedHostId,
      targetHosts,
      isMultiHost: !isWeb && isMultiHostMarketplace(pinnedHostId, visibleHostIds),
    }
  }, [pinnedHostId, windowHostIds, others, localName, localPlatform])
}

type Channel = 'settings' | 'marketplace' | 'workflows' | 'themes'

/** Reads the cached HostScope for `hostId` without creating a remote scope during render. */
function readScope(hostId: string | null): HostScope | null {
  return hostId === null ? LOCAL_SCOPE : cachedHostScopeOf(hostId)
}

/**
 * Subscribes reactively across a dynamic list of hosts without calling hooks in a loop.
 * `readKey` MUST return a primitive string/number so React skips re-renders when unrelated items change.
 */
function useMultiHostSignal(
  hosts: readonly MarketplaceTargetHost[],
  channels: readonly Channel[],
  readKey: () => string,
  enabled: boolean,
): string {
  const hostKey = hosts.map((h) => h.id ?? '').join('\0')
  const hostCount = hosts.length
  const channelKey = channels.join(',')

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!enabled || hostCount === 0) return () => {}
      const unsubs: (() => void)[] = []
      const activeChannels = new Set(channelKey.split(',') as Channel[])
      const hostIds = hostKey.split('\0').map((id) => (id === '' ? null : id))
      for (const hostId of hostIds) {
        const scope = hostId === null ? LOCAL_SCOPE : scopeOfHost(hostId)
        if (activeChannels.has('settings')) {
          unsubs.push(scope.useSettingsStore.subscribe(onStoreChange))
        }
        if (activeChannels.has('marketplace')) {
          unsubs.push(scope.useMarketplaceStore.subscribe(onStoreChange))
        }
        if (activeChannels.has('themes')) {
          unsubs.push(subscribeHostThemes(hostId, onStoreChange))
        }
      }
      if (activeChannels.has('workflows')) {
        unsubs.push(useWorkflowsStore.subscribe(onStoreChange))
      }
      return () => {
        for (const unsub of unsubs) unsub()
      }
    },
    [enabled, hostCount, hostKey, channelKey],
  )

  return useSyncExternalStore(
    subscribe,
    () => (enabled ? readKey() : ''),
    () => '',
  )
}

/** Formats a list of host names cleanly for toasts and menu subtitles. */
export function formatHostList(names: readonly string[]): string {
  const sep = currentLocale().startsWith('zh') ? '、' : ', '
  return names.join(sep)
}

/** Shows one consolidated toast after a parallel multi-host batch install. */
export function showBatchInstallToast(
  name: string,
  results: readonly BatchInstallHostResult[],
): void {
  const summary = summarizeBatchInstallResults(results)
  if (summary.allSucceeded) {
    toast(
      tm('multiHost.toast.batchSuccess', {
        name,
        hosts: formatHostList(summary.succeeded.map((r) => r.hostName)),
        count: summary.succeeded.length,
      }),
      undefined,
      { tone: 'success' },
    )
    return
  }
  if (summary.allFailed) {
    toast(
      tm('multiHost.toast.batchFailed', {
        name,
        failed: formatHostList(summary.failed.map((r) => r.hostName)),
      }),
      undefined,
      { tone: 'warning' },
    )
    return
  }
  toast(
    tm('multiHost.toast.batchPartial', {
      name,
      succeeded: formatHostList(summary.succeeded.map((r) => r.hostName)),
      failed: formatHostList(summary.failed.map((r) => r.hostName)),
    }),
    undefined,
    { tone: 'warning' },
  )
}

/** Runs an install function across multiple online hosts in parallel and reports one consolidated toast. */
export async function runBatchHostInstall(
  name: string,
  hosts: readonly MarketplaceTargetHost[],
  hostIds: readonly (string | null)[],
  installOne: (scope: HostScope, host: MarketplaceTargetHost) => Promise<boolean>,
): Promise<BatchInstallHostResult[]> {
  const targets = hostIds
    .map((id) => hosts.find((h) => h.id === id))
    .filter((h): h is MarketplaceTargetHost => h !== undefined && h.online)
  if (targets.length === 0) return []
  const results = await Promise.all(
    targets.map(async (host): Promise<BatchInstallHostResult> => {
      try {
        const ok = await installOne(scopeOfHost(host.id), host)
        return { hostId: host.id, hostName: host.name, ok }
      } catch {
        return { hostId: host.id, hostName: host.name, ok: false }
      }
    }),
  )
  showBatchInstallToast(name, results)
  return results
}

const SKILL_CHANNELS: readonly Channel[] = ['settings', 'marketplace']
const MCP_CHANNELS: readonly Channel[] = ['settings', 'marketplace']
const WORKFLOW_CHANNELS: readonly Channel[] = ['workflows', 'marketplace']
const PLUGIN_CHANNELS: readonly Channel[] = ['marketplace']
const THEME_CHANNELS: readonly Channel[] = ['themes', 'marketplace']
const ALL_ATTENTION_CHANNELS: readonly Channel[] = [
  'settings',
  'marketplace',
  'workflows',
  'themes',
]

export interface MultiHostSkillState {
  summary: MultiHostInstallSummary
  busy: boolean
  isHostInstalled: (hostId: string | null) => boolean
  isHostBusy: (hostId: string | null) => boolean
  conflictNameForHost: (hostId: string | null) => string | null
}

/** Aggregates skill installed/busy/name-conflict status across all visible target hosts. */
export function useMultiHostSkillStatus(
  skillId: string,
  skillName?: string,
  enabled = true,
): MultiHostSkillState {
  const { targetHosts } = useMarketplaceScopeInfo()
  const busyId = busyKey('skill', skillId)

  const read = () => {
    const installed = new Set<string | null>()
    const busySet = new Set<string | null>()
    const conflicts = new Map<string | null, string>()
    for (const host of targetHosts) {
      const scope = readScope(host.id)
      if (!scope) continue
      const skills = scope.useSettingsStore.getState().settings.marketplace.skills
      if (skills.some((s) => s.id === skillId)) {
        installed.add(host.id)
      } else if (skillName) {
        const clash = skills.find((s) => s.name === skillName && s.id !== skillId)
        if (clash) conflicts.set(host.id, clash.name)
      }
      if (scope.useMarketplaceStore.getState().busy.includes(busyId)) {
        busySet.add(host.id)
      }
    }
    return { installed, busySet, conflicts }
  }

  const signal = useMultiHostSignal(
    targetHosts,
    SKILL_CHANNELS,
    () => {
      const { installed, busySet, conflicts } = read()
      return targetHosts
        .map(
          (h) =>
            `${h.id ?? ''}:${h.online ? 1 : 0}:${installed.has(h.id) ? 1 : 0}:${busySet.has(h.id) ? 1 : 0}:${conflicts.has(h.id) ? 1 : 0}`,
        )
        .join('|')
    },
    enabled,
  )

  return useMemo(() => {
    void signal
    const { installed, busySet, conflicts } = read()
    const summary = aggregateMarketplaceHostStatus(
      targetHosts,
      (id) => installed.has(id),
      (id) => !conflicts.has(id),
    )
    return {
      summary,
      busy: busySet.size > 0,
      isHostInstalled: (id) => installed.has(id),
      isHostBusy: (id) => busySet.has(id),
      conflictNameForHost: (id) => conflicts.get(id) ?? null,
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signal, targetHosts, skillId, skillName])
}

export interface MultiHostMcpState {
  summary: MultiHostInstallSummary
  busy: boolean
  isHostInstalled: (hostId: string | null) => boolean
  isHostBusy: (hostId: string | null) => boolean
  matchedIdForHost: (hostId: string | null) => string | null
}

/** Aggregates MCP server installed/connecting/busy status across visible target hosts. */
export function useMultiHostMcpStatus(
  serverId: string,
  spec: McpSpec | null | undefined,
  enabled = true,
): MultiHostMcpState {
  const { targetHosts } = useMarketplaceScopeInfo()
  const fp = spec ? mcpFingerprint(spec) : null
  const busyId = busyKey('mcp', serverId)

  const read = () => {
    const matched = new Map<string | null, string>()
    const busySet = new Set<string | null>()
    for (const host of targetHosts) {
      const scope = readScope(host.id)
      if (!scope) continue
      const servers = scope.useSettingsStore.getState().settings.marketplace.mcp
      const found =
        servers.find((s) => s.id === serverId) ??
        (fp ? servers.find((s) => mcpFingerprint(s.spec) === fp) : undefined)
      const market = scope.useMarketplaceStore.getState()
      const flow = market.connecting[found?.id ?? serverId]
      if (found && !flow?.fresh) {
        matched.set(host.id, found.id)
      }
      if (market.busy.includes(busyId) || Boolean(flow && flow.phase !== 'failed')) {
        busySet.add(host.id)
      }
    }
    return { matched, busySet }
  }

  const signal = useMultiHostSignal(
    targetHosts,
    MCP_CHANNELS,
    () => {
      const { matched, busySet } = read()
      return targetHosts
        .map(
          (h) =>
            `${h.id ?? ''}:${h.online ? 1 : 0}:${matched.get(h.id) ?? ''}:${busySet.has(h.id) ? 1 : 0}`,
        )
        .join('|')
    },
    enabled,
  )

  return useMemo(() => {
    void signal
    const { matched, busySet } = read()
    const summary = aggregateMarketplaceHostStatus(targetHosts, (id) => matched.has(id))
    return {
      summary,
      busy: busySet.size > 0,
      isHostInstalled: (id) => matched.has(id),
      isHostBusy: (id) => busySet.has(id),
      matchedIdForHost: (id) => matched.get(id) ?? null,
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signal, targetHosts, serverId, fp])
}

export interface MultiHostWorkflowState {
  summary: MultiHostInstallSummary
  busy: boolean
  isHostInstalled: (hostId: string | null) => boolean
  isHostBusy: (hostId: string | null) => boolean
  workflowIdForHost: (hostId: string | null) => string | null
}

/** Aggregates community workflow installed/busy status across visible target hosts. */
export function useMultiHostWorkflowStatus(
  listingId: string | null,
  enabled = true,
): MultiHostWorkflowState {
  const { targetHosts } = useMarketplaceScopeInfo()
  const busyId = listingId ? busyKey('community', listingId) : ''

  const read = () => {
    const matched = new Map<string | null, string>()
    const busySet = new Set<string | null>()
    if (!listingId) return { matched, busySet }
    const byHost = useWorkflowsStore.getState().byHost
    for (const host of targetHosts) {
      const entries = byHost[workflowsKey(host.id)]?.entries ?? []
      const found = entries.find((entry) => listingOrigin(entry)?.listingId === listingId)
      if (found) matched.set(host.id, found.id)
      const scope = readScope(host.id)
      if (scope && busyId && scope.useMarketplaceStore.getState().busy.includes(busyId)) {
        busySet.add(host.id)
      }
    }
    return { matched, busySet }
  }

  const signal = useMultiHostSignal(
    targetHosts,
    WORKFLOW_CHANNELS,
    () => {
      const { matched, busySet } = read()
      return targetHosts
        .map(
          (h) =>
            `${h.id ?? ''}:${h.online ? 1 : 0}:${matched.get(h.id) ?? ''}:${busySet.has(h.id) ? 1 : 0}`,
        )
        .join('|')
    },
    enabled && Boolean(listingId),
  )

  return useMemo(() => {
    void signal
    const { matched, busySet } = read()
    const summary = aggregateMarketplaceHostStatus(targetHosts, (id) => matched.has(id))
    return {
      summary,
      busy: busySet.size > 0,
      isHostInstalled: (id) => matched.has(id),
      isHostBusy: (id) => busySet.has(id),
      workflowIdForHost: (id) => matched.get(id) ?? null,
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signal, targetHosts, listingId])
}

export interface MultiHostPluginState {
  summary: MultiHostInstallSummary
  busy: boolean
  isHostInstalled: (hostId: string | null) => boolean
  isHostBusy: (hostId: string | null) => boolean
  pluginIdForHost: (hostId: string | null) => string | null
}

/** Aggregates community Kettu plugin installed/reading status across visible target hosts. */
export function useMultiHostPluginStatus(
  listingId: string | null,
  enabled = true,
): MultiHostPluginState {
  const { targetHosts } = useMarketplaceScopeInfo()
  const busyId = listingId ? pluginBusy(sourceKey({ kind: 'kettu', id: listingId })) : ''

  const read = () => {
    const matched = new Map<string | null, string>()
    const busySet = new Set<string | null>()
    if (!listingId) return { matched, busySet }
    for (const host of targetHosts) {
      const scope = readScope(host.id)
      if (!scope) continue
      const market = scope.useMarketplaceStore.getState()
      const found = market.plugins?.find(
        (plugin) => plugin.source.kind === 'kettu' && plugin.source.id === listingId,
      )
      if (found) matched.set(host.id, found.id)
      if (busyId && market.busy.includes(busyId)) busySet.add(host.id)
    }
    return { matched, busySet }
  }

  const signal = useMultiHostSignal(
    targetHosts,
    PLUGIN_CHANNELS,
    () => {
      const { matched, busySet } = read()
      return targetHosts
        .map(
          (h) =>
            `${h.id ?? ''}:${h.online ? 1 : 0}:${matched.get(h.id) ?? ''}:${busySet.has(h.id) ? 1 : 0}`,
        )
        .join('|')
    },
    enabled && Boolean(listingId),
  )

  return useMemo(() => {
    void signal
    const { matched, busySet } = read()
    const summary = aggregateMarketplaceHostStatus(targetHosts, (id) => matched.has(id))
    return {
      summary,
      busy: busySet.size > 0,
      isHostInstalled: (id) => matched.has(id),
      isHostBusy: (id) => busySet.has(id),
      pluginIdForHost: (id) => matched.get(id) ?? null,
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signal, targetHosts, listingId])
}

export interface MultiHostThemeState {
  summary: MultiHostInstallSummary
  isHostInstalled: (hostId: string | null) => boolean
  themeIdForHost: (hostId: string | null) => string | null
  localInUse: boolean
}

/** Aggregates community theme installed status across visible target hosts. */
export function useMultiHostThemeStatus(listingId: string, enabled = true): MultiHostThemeState {
  const { targetHosts } = useMarketplaceScopeInfo()

  const read = () => {
    const matched = new Map<string | null, string>()
    for (const host of targetHosts) {
      const list = getInstalledThemesForHost(host.id)
      const found = list.find((item) => item.marketplace?.listingId === listingId)
      if (found) matched.set(host.id, found.id)
    }
    const localState = useThemesStore.getState().state
    const localId = matched.get(null)
    const localInUse = Boolean(localId && localState.chosen === localId && !localState.failed)
    return { matched, localInUse }
  }

  const signal = useMultiHostSignal(
    targetHosts,
    THEME_CHANNELS,
    () => {
      const { matched, localInUse } = read()
      return `${localInUse ? 1 : 0}|${targetHosts
        .map((h) => `${h.id ?? ''}:${h.online ? 1 : 0}:${matched.get(h.id) ?? ''}`)
        .join('|')}`
    },
    enabled,
  )

  return useMemo(() => {
    void signal
    const { matched, localInUse } = read()
    const summary = aggregateMarketplaceHostStatus(targetHosts, (id) => matched.has(id))
    return {
      summary,
      isHostInstalled: (id) => matched.has(id),
      themeIdForHost: (id) => matched.get(id) ?? null,
      localInUse,
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signal, targetHosts, listingId])
}

/**
 * Aggregates Installed tab badge counts (`needsAttention` & `updatesCount`) across all visible
 * hosts in multi-host mode; delegates directly to `useAttentionSummary` in single-host mode.
 */
export function useMultiHostAttentionBadge(): HostAttentionCounts {
  const { isMultiHost, targetHosts } = useMarketplaceScopeInfo()
  const single = useAttentionSummary()
  const { plugins: nativePlugins } = useNativePlugins()
  const localCloudEnabled = useSettingsStore((s) => s.settings.cloud.enabled)
  const locale = currentLocale()

  const compute = (): HostAttentionCounts => {
    const summaries: HostAttentionCounts[] = []
    const wfByHost = useWorkflowsStore.getState().byHost
    const localThemesState = useThemesStore.getState().state
    for (const host of targetHosts) {
      const scope = readScope(host.id)
      if (!scope) continue
      const settings = scope.useSettingsStore.getState().settings
      const market = scope.useMarketplaceStore.getState()
      const workflows = wfByHost[workflowsKey(host.id)]?.entries ?? []
      const includeLocalNative = host.id === null && !isWeb
      const includeLocalThemes = host.id === null && localCloudEnabled
      const installedThemes = includeLocalThemes
        ? localThemesState.installed.map((item) => ({
            id: item.id,
            name: item.theme.name,
            marketplace: item.marketplace ?? null,
          }))
        : []
      const core = deriveMarketplaceUpdateSummary({
        locale,
        servers: settings.marketplace.mcp,
        keptSkills: settings.marketplace.skills,
        mcpChecks: market.mcpChecks,
        connections: market.connections,
        toolChanges: market.mcpToolChanges,
        terminal: market.terminal,
        skillUpdates: market.skillUpdates,
        plugins: market.plugins,
        nativePlugins,
        includeLocalNative,
        workflows,
        workflowUpdateRisks: market.workflowUpdateRisks,
        standings: market.communityInstalled?.standings ?? null,
        installedThemes,
        themeFailed: Boolean(host.id === null && localThemesState.failed),
        includeLocalThemes,
      })
      summaries.push({ needsAttention: core.attentionCount, updatesCount: core.updateCount })
    }
    return aggregateMultiHostAttention(summaries)
  }

  const signal = useMultiHostSignal(
    targetHosts,
    ALL_ATTENTION_CHANNELS,
    () => {
      const counts = compute()
      return `${counts.needsAttention}:${counts.updatesCount}`
    },
    isMultiHost,
  )

  return useMemo(() => {
    if (!isMultiHost) {
      return { needsAttention: single.needsAttention, updatesCount: single.updatesCount }
    }
    void signal
    return compute()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMultiHost, single.needsAttention, single.updatesCount, signal, nativePlugins, locale])
}

/**
 * Aggregates update-check running state & latest checked timestamp across all visible online hosts
 * in multi-host mode, and exposes a handler that checks updates across all visible online hosts.
 */
export function useMultiHostUpdateCheck() {
  const { isMultiHost, targetHosts } = useMarketplaceScopeInfo()
  const nativePlugins = useNativePluginsStore((s) => s.plugins)

  const read = () => {
    let checking = false
    let latest = 0
    for (const host of targetHosts) {
      if (!host.online) continue
      const scope = readScope(host.id)
      if (!scope) continue
      const market = scope.useMarketplaceStore.getState()
      if (market.checkingUpdates) checking = true
      if (market.lastCheckedAt && market.lastCheckedAt > latest) latest = market.lastCheckedAt
      if (host.id === null && !isWeb) {
        for (const np of nativePlugins) {
          if (np.lastCheckedAt && np.lastCheckedAt > latest) latest = np.lastCheckedAt
        }
      }
    }
    return { checking, latest: latest > 0 ? latest : null }
  }

  const signal = useMultiHostSignal(
    targetHosts,
    PLUGIN_CHANNELS,
    () => {
      const state = read()
      return `${state.checking ? 1 : 0}:${state.latest ?? 0}`
    },
    isMultiHost,
  )

  const state = useMemo(() => {
    void signal
    return read()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signal, targetHosts, nativePlugins])

  const checkAllOnline = useCallback(() => {
    const onlineHosts = targetHosts.filter((h) => h.online)
    void Promise.allSettled(
      onlineHosts.map((host) => {
        const scope = scopeOfHost(host.id)
        const hasSkills = scope.useSettingsStore.getState().settings.marketplace.skills.length > 0
        const isLocalDesktop = host.id === null && !isWeb
        return scope.useMarketplaceStore.getState().checkAllUpdates({
          hasSkills,
          checkNative: isLocalDesktop
            ? () => useNativePluginsStore.getState().checkUpdates()
            : undefined,
        })
      }),
    )
  }, [targetHosts])

  return {
    checkingUpdates: state.checking,
    latestCheckedAt: state.latest,
    checkAllOnline,
  }
}

export interface HostInstalledCounts {
  all: number
  plugins: number
  skills: number
  mcp: number
  workflows: number
  themes: number
  attentionByKind: {
    plugins: { attention: number; updates: number }
    skills: { attention: number; updates: number }
    mcp: { attention: number; updates: number }
    workflows: { attention: number; updates: number }
    themes: { attention: number; updates: number }
  }
}

/** Counts installed items per kind for one host (used by multi-host Installed group headers & chips). */
export function countInstalledOnHost(
  hostId: string | null,
  nativeInstalledCount: number,
  locale: string,
  localCloudEnabled: boolean,
): HostInstalledCounts {
  const scope = readScope(hostId)
  const settings = scope?.useSettingsStore.getState().settings
  const market = scope?.useMarketplaceStore.getState()
  const wfEntries = useWorkflowsStore.getState().byHost[workflowsKey(hostId)]?.entries ?? []
  const plugins = (market?.plugins?.length ?? 0) + (hostId === null ? nativeInstalledCount : 0)
  const skills = settings?.marketplace.skills.length ?? 0
  const mcp = settings?.marketplace.mcp.length ?? 0
  const workflows = wfEntries.length
  const hostThemes = getInstalledThemesForHost(hostId)
  const themes = hostThemes.length
  const all = plugins + skills + mcp + workflows + themes

  const includeLocalNative = hostId === null && !isWeb
  const includeLocalThemes = hostId === null && localCloudEnabled
  const localThemesState = useThemesStore.getState().state
  const core = deriveMarketplaceUpdateSummary({
    locale,
    servers: settings?.marketplace.mcp ?? [],
    keptSkills: settings?.marketplace.skills ?? [],
    mcpChecks: market?.mcpChecks ?? {},
    connections: market?.connections ?? null,
    toolChanges: market?.mcpToolChanges ?? {},
    terminal: market?.terminal ?? null,
    skillUpdates: market?.skillUpdates ?? {},
    plugins: market?.plugins ?? null,
    nativePlugins: includeLocalNative ? useNativePluginsStore.getState().plugins : [],
    includeLocalNative,
    workflows: wfEntries,
    workflowUpdateRisks: market?.workflowUpdateRisks ?? {},
    standings: market?.communityInstalled?.standings ?? null,
    installedThemes: includeLocalThemes
      ? localThemesState.installed.map((item) => ({
          id: item.id,
          name: item.theme.name,
          marketplace: item.marketplace ?? null,
        }))
      : [],
    themeFailed: Boolean(hostId === null && localThemesState.failed),
    includeLocalThemes,
  })

  return {
    all,
    plugins,
    skills,
    mcp,
    workflows,
    themes,
    attentionByKind: core.byKind,
  }
}

/** Aggregates per-host and total installed counts across all visible hosts in multi-host Installed. */
export function useMultiHostInstalledCounts(enabled: boolean): {
  byHost: Map<string | null, HostInstalledCounts>
  totals: HostInstalledCounts
} {
  const { targetHosts } = useMarketplaceScopeInfo()
  const { plugins: nativeAll } = useNativePlugins()
  const localCloudEnabled = useSettingsStore((s) => s.settings.cloud.enabled)
  const locale = currentLocale()
  const nativeInstalledCount = useMemo(
    () => (isWeb ? 0 : nativeAll.filter((p) => p.installState !== 'not-installed').length),
    [nativeAll],
  )

  const read = () => {
    const byHost = new Map<string | null, HostInstalledCounts>()
    const totals: HostInstalledCounts = {
      all: 0,
      plugins: 0,
      skills: 0,
      mcp: 0,
      workflows: 0,
      themes: 0,
      attentionByKind: {
        plugins: { attention: 0, updates: 0 },
        skills: { attention: 0, updates: 0 },
        mcp: { attention: 0, updates: 0 },
        workflows: { attention: 0, updates: 0 },
        themes: { attention: 0, updates: 0 },
      },
    }
    for (const host of targetHosts) {
      const c = countInstalledOnHost(host.id, nativeInstalledCount, locale, localCloudEnabled)
      byHost.set(host.id, c)
      totals.all += c.all
      totals.plugins += c.plugins
      totals.skills += c.skills
      totals.mcp += c.mcp
      totals.workflows += c.workflows
      totals.themes += c.themes
      for (const k of ['plugins', 'skills', 'mcp', 'workflows', 'themes'] as const) {
        totals.attentionByKind[k].attention += c.attentionByKind[k].attention
        totals.attentionByKind[k].updates += c.attentionByKind[k].updates
      }
    }
    return { byHost, totals }
  }

  const signal = useMultiHostSignal(
    targetHosts,
    ALL_ATTENTION_CHANNELS,
    () => {
      const { byHost, totals } = read()
      const parts = targetHosts.map((h) => {
        const c = byHost.get(h.id)
        return c ? `${h.id ?? ''}:${c.plugins},${c.skills},${c.mcp},${c.workflows},${c.themes}` : ''
      })
      const dots = (['plugins', 'skills', 'mcp', 'workflows', 'themes'] as const)
        .map((k) => `${totals.attentionByKind[k].attention}/${totals.attentionByKind[k].updates}`)
        .join(',')
      return `${parts.join('|')}#${dots}`
    },
    enabled,
  )

  return useMemo(() => {
    void signal
    return read()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signal, targetHosts, nativeInstalledCount, locale, localCloudEnabled])
}
