// Multi-host Marketplace scope context, reactive per-item aggregation hooks, update-check
// aggregation across visible online hosts, and consolidated batch-install toast helpers.

import { createContext, useCallback, useContext, useMemo, useSyncExternalStore } from 'react'
import { mcpFingerprint, type McpSpec } from '@shared/marketplace'
import type { ComputerFacts, MatrixKind } from '@shared/marketplace-computers'
import {
  aggregateMarketplaceHostStatus,
  resolveMarketplaceTargetHosts,
  summarizeBatchInstallResults,
  type BatchInstallHostResult,
  type MarketplaceTargetHost,
  type MultiHostInstallSummary,
} from '@shared/marketplace-multi-host'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale, i18n } from '@renderer/lib/i18n'
import { hostPlatform, isWeb } from '@renderer/lib/platform'
import {
  cachedHostScopeOf,
  LOCAL_SCOPE,
  scopeOfHost,
  subscribeHostThemes,
  type HostScope,
} from '@renderer/stores/host-scope'
import { useOtherHosts } from '@renderer/stores/hosts'
import { busyKey } from '@renderer/stores/marketplace'
import { useHostName } from '@renderer/stores/window-host'
import { useWorkflowsStore, workflowsKey } from '@renderer/stores/workflows'
import { useInstallFailures } from './computer-failures'
import { selectMarketplaceComputer, useMarketplaceComputerId } from './marketplace-computer'
import { pluginBusy, sourceKey } from './plugin-actions'
import { listingOrigin } from './workflow-model'

const tm = i18n.getFixedT(null, 'marketplace')

export interface MarketplaceScopeValue {
  /** The single computer every Marketplace page currently acts on (`null` = this computer). */
  chosenHostId: string | null
  /** Every computer known to this client (this computer first, then paired hosts). */
  allHosts: readonly MarketplaceTargetHost[]
  /** True when this desktop client has more than one computer. */
  hasMultipleComputers: boolean
  /** Switches the Marketplace's chosen computer without changing the sidebar or Settings. */
  selectHost: (hostId: string | null) => void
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
  chosenHostId: null,
  allHosts: [DEFAULT_LOCAL_HOST],
  hasMultipleComputers: false,
  selectHost: selectMarketplaceComputer,
})

/** Reads the active Marketplace computer context. */
export function useMarketplaceScopeInfo(): MarketplaceScopeValue {
  return useContext(MarketplaceScopeContext)
}

/** Resolves the chosen computer and all known computers for the Marketplace rail and pages. */
export function useResolvedMarketplaceScope(
  pinnedHostId: string | null | undefined,
): MarketplaceScopeValue {
  const chosenHostId = useMarketplaceComputerId(pinnedHostId)
  const others = useOtherHosts()
  const hostName = useHostName()
  const localName = hostName(null)
  const localPlatform = hostPlatform()

  return useMemo(() => {
    const visibleHostIds: (string | null)[] = isWeb
      ? [null]
      : [null, ...others.map((host) => host.id)]
    const allHosts = resolveMarketplaceTargetHosts({
      visibleHostIds,
      localHost: { name: localName, platform: localPlatform },
      otherHosts: others,
    })
    return {
      chosenHostId,
      allHosts,
      hasMultipleComputers: !isWeb && allHosts.length > 1,
      selectHost: selectMarketplaceComputer,
    }
  }, [chosenHostId, others, localName, localPlatform])
}

/** Whether `hostId`'s computer runs the desktop app: this computer does, another says so itself. */
function desktopOf(host: MarketplaceTargetHost): boolean | null {
  if (!host.remote) return !isWeb
  const info = cachedHostScopeOf(host.id!)?.useInfoStore.getState().info
  return info ? info.remoteSwitch === true : null
}

/**
 * What the rail picker and cross-computer views need to know of every computer known to this
 * client, in display order. Every computer a paired device lists is the person's own.
 */
export function useComputerFacts(): ComputerFacts[] {
  const { allHosts } = useMarketplaceScopeInfo()
  const signal = useMultiHostSignal(
    allHosts,
    INFO_CHANNELS,
    () => allHosts.map((h) => `${h.id ?? ''}:${String(desktopOf(h))}`).join('|'),
    true,
  )
  return useMemo(() => {
    void signal
    return allHosts.map((host): ComputerFacts => ({
      id: host.id,
      name: host.name,
      platform: host.platform,
      thisComputer: !host.remote,
      online: host.online,
      connecting: host.connecting,
      lastOnlineAt: host.lastOnlineAt,
      desktop: desktopOf(host),
      owned: true,
    }))
  }, [signal, allHosts])
}

/** Facts for the single computer currently chosen in the Marketplace. */
export function useChosenComputerFacts(): ComputerFacts {
  const { chosenHostId } = useMarketplaceScopeInfo()
  const computers = useComputerFacts()
  return useMemo(
    () =>
      computers.find((computer) => computer.id === chosenHostId) ??
      computers[0] ?? {
        id: null,
        name: '',
        platform: hostPlatform(),
        thisComputer: true,
        online: true,
        connecting: false,
        lastOnlineAt: null,
        desktop: !isWeb,
        owned: true,
      },
    [computers, chosenHostId],
  )
}

type Channel = 'settings' | 'marketplace' | 'workflows' | 'themes' | 'info'

/** The stores of a computer a component can listen to. */
export type MultiHostChannel = Channel

/** Reads the cached HostScope for `hostId` without creating a remote scope during render. */
export function readScope(hostId: string | null): HostScope | null {
  return hostId === null ? LOCAL_SCOPE : cachedHostScopeOf(hostId)
}

/**
 * Subscribes reactively across a dynamic list of hosts without calling hooks in a loop.
 * `readKey` MUST return a primitive string/number so React skips re-renders when unrelated items change.
 */
export function useMultiHostSignal(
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
        if (activeChannels.has('info')) {
          // A host's info store is a Zustand store; the scope's type only promises a read.
          const info = scope.useInfoStore as { subscribe?: (listener: () => void) => () => void }
          if (info.subscribe) unsubs.push(info.subscribe(onStoreChange))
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
  return new Intl.ListFormat(currentLocale(), { type: 'conjunction' }).format(names)
}

/** Shows one consolidated toast after a parallel multi-host batch install. */
export function showBatchInstallToast(
  name: string,
  results: readonly BatchInstallHostResult[],
): void {
  const summary = summarizeBatchInstallResults(results)
  const ready = formatHostList(summary.succeeded.map((r) => r.hostName))
  const failed = formatHostList(summary.failed.map((r) => r.hostName))
  if (summary.allSucceeded) {
    toast(tm('computers.toast.ready', { name, hosts: ready }), undefined, { tone: 'success' })
  } else if (summary.allFailed) {
    toast(tm('computers.toast.failed', { name, failed }), undefined, { tone: 'warning' })
  } else {
    toast(tm('computers.toast.readySome', { name, ready, failed }), undefined, {
      tone: 'warning',
    })
  }
}

/** What a failed install is recorded as, so each place that lists computers can show it. */
export interface BatchInstallThing {
  /** The thing's key, the same on every computer. */
  key: string
  kind: MatrixKind
  meta?: string
}

/**
 * Runs an install function across multiple online hosts in parallel and reports one consolidated
 * toast. `installOne` gets a third argument to say why an install failed; a failure is kept, with
 * a retry, for the item page and Installed, and a later success on that computer clears it.
 */
export async function runBatchHostInstall(
  name: string,
  hosts: readonly MarketplaceTargetHost[],
  hostIds: readonly (string | null)[],
  installOne: (
    scope: HostScope,
    host: MarketplaceTargetHost,
    fail: (reason: string) => void,
  ) => Promise<boolean>,
  thing?: BatchInstallThing,
  options?: { silentToast?: boolean },
): Promise<BatchInstallHostResult[]> {
  const targets = hostIds
    .map((id) => hosts.find((h) => h.id === id))
    .filter((h): h is MarketplaceTargetHost => h !== undefined && h.online)
  if (targets.length === 0) return []
  const results = await Promise.all(
    targets.map(async (host): Promise<BatchInstallHostResult> => {
      let reason: string | undefined
      let ok = false
      try {
        ok = await installOne(scopeOfHost(host.id), host, (message) => {
          reason = message
        })
      } catch (error) {
        reason = errorMessage(error)
      }
      if (thing) {
        const failures = useInstallFailures.getState()
        if (ok) failures.clear(host.id, thing.key)
        else {
          failures.record({
            hostId: host.id,
            key: thing.key,
            kind: thing.kind,
            name,
            meta: thing.meta ?? '',
            reason: reason ?? null,
            at: Date.now(),
            retry: () =>
              void runBatchHostInstall(name, hosts, [host.id], installOne, thing, options),
          })
        }
      }
      return { hostId: host.id, hostName: host.name, ok, ...(reason ? { error: reason } : {}) }
    }),
  )
  if (!options?.silentToast) showBatchInstallToast(name, results)
  return results
}

const INFO_CHANNELS: readonly Channel[] = ['info']
const SKILL_CHANNELS: readonly Channel[] = ['settings', 'marketplace']
const MCP_CHANNELS: readonly Channel[] = ['settings', 'marketplace']
const WORKFLOW_CHANNELS: readonly Channel[] = ['workflows', 'marketplace']
const PLUGIN_CHANNELS: readonly Channel[] = ['marketplace']

export interface MultiHostSkillState {
  summary: MultiHostInstallSummary
  busy: boolean
  isHostInstalled: (hostId: string | null) => boolean
  isHostBusy: (hostId: string | null) => boolean
  conflictNameForHost: (hostId: string | null) => string | null
}

/** Aggregates skill installed/busy/name-conflict status across all known computers. */
export function useMultiHostSkillStatus(
  skillId: string,
  skillName?: string,
  enabled = true,
): MultiHostSkillState {
  const { allHosts } = useMarketplaceScopeInfo()
  const busyId = busyKey('skill', skillId)

  const read = () => {
    const installed = new Set<string | null>()
    const busySet = new Set<string | null>()
    const conflicts = new Map<string | null, string>()
    for (const host of allHosts) {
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
    allHosts,
    SKILL_CHANNELS,
    () => {
      const { installed, busySet, conflicts } = read()
      return allHosts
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
      allHosts,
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
  }, [signal, allHosts, skillId, skillName])
}

export interface MultiHostMcpState {
  summary: MultiHostInstallSummary
  busy: boolean
  isHostInstalled: (hostId: string | null) => boolean
  isHostBusy: (hostId: string | null) => boolean
  matchedIdForHost: (hostId: string | null) => string | null
}

/** Aggregates MCP server installed/connecting/busy status across all known computers. */
export function useMultiHostMcpStatus(
  serverId: string,
  spec: McpSpec | null | undefined,
  enabled = true,
): MultiHostMcpState {
  const { allHosts } = useMarketplaceScopeInfo()
  const fp = spec ? mcpFingerprint(spec) : null
  const busyId = busyKey('mcp', serverId)

  const read = () => {
    const matched = new Map<string | null, string>()
    const busySet = new Set<string | null>()
    for (const host of allHosts) {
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
    allHosts,
    MCP_CHANNELS,
    () => {
      const { matched, busySet } = read()
      return allHosts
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
    const summary = aggregateMarketplaceHostStatus(allHosts, (id) => matched.has(id))
    return {
      summary,
      busy: busySet.size > 0,
      isHostInstalled: (id) => matched.has(id),
      isHostBusy: (id) => busySet.has(id),
      matchedIdForHost: (id) => matched.get(id) ?? null,
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signal, allHosts, serverId, fp])
}

export interface MultiHostWorkflowState {
  summary: MultiHostInstallSummary
  busy: boolean
  isHostInstalled: (hostId: string | null) => boolean
  isHostBusy: (hostId: string | null) => boolean
  workflowIdForHost: (hostId: string | null) => string | null
}

/** Aggregates community workflow installed/busy status across all known computers. */
export function useMultiHostWorkflowStatus(
  listingId: string | null,
  enabled = true,
): MultiHostWorkflowState {
  const { allHosts } = useMarketplaceScopeInfo()
  const busyId = listingId ? busyKey('community', listingId) : ''

  const read = () => {
    const matched = new Map<string | null, string>()
    const busySet = new Set<string | null>()
    if (!listingId) return { matched, busySet }
    const byHost = useWorkflowsStore.getState().byHost
    for (const host of allHosts) {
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
    allHosts,
    WORKFLOW_CHANNELS,
    () => {
      const { matched, busySet } = read()
      return allHosts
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
    const summary = aggregateMarketplaceHostStatus(allHosts, (id) => matched.has(id))
    return {
      summary,
      busy: busySet.size > 0,
      isHostInstalled: (id) => matched.has(id),
      isHostBusy: (id) => busySet.has(id),
      workflowIdForHost: (id) => matched.get(id) ?? null,
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signal, allHosts, listingId])
}

export interface MultiHostPluginState {
  summary: MultiHostInstallSummary
  busy: boolean
  isHostInstalled: (hostId: string | null) => boolean
  isHostBusy: (hostId: string | null) => boolean
  pluginIdForHost: (hostId: string | null) => string | null
}

/** Aggregates community Kettu plugin installed/reading status across all known computers. */
export function useMultiHostPluginStatus(
  listingId: string | null,
  enabled = true,
): MultiHostPluginState {
  const { allHosts } = useMarketplaceScopeInfo()
  const busyId = listingId ? pluginBusy(sourceKey({ kind: 'kettu', id: listingId })) : ''

  const read = () => {
    const matched = new Map<string | null, string>()
    const busySet = new Set<string | null>()
    if (!listingId) return { matched, busySet }
    for (const host of allHosts) {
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
    allHosts,
    PLUGIN_CHANNELS,
    () => {
      const { matched, busySet } = read()
      return allHosts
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
    const summary = aggregateMarketplaceHostStatus(allHosts, (id) => matched.has(id))
    return {
      summary,
      busy: busySet.size > 0,
      isHostInstalled: (id) => matched.has(id),
      isHostBusy: (id) => busySet.has(id),
      pluginIdForHost: (id) => matched.get(id) ?? null,
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signal, allHosts, listingId])
}
