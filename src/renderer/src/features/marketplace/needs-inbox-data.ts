// Reactive data aggregation for the Marketplace Needs you inbox and app-level blocking toast,
// snooze expiration, count-pulse, and 7-day handled resolution monitoring.

import { installedTextOf } from './installed-text'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  collectNeedsYou,
  type AttentionFailure,
  type ComputerFacts,
  type ComputerThing,
} from '@shared/marketplace-computers'
import {
  categoryOfAttention,
  countByCategory,
  countOccurrencesByCategory,
  detectResolvedThings,
  findNewlyAppearedThings,
  groupInboxByComputer,
  mergeInboxThings,
  nextSnoozeWakeMs,
  partitionSnoozed,
  pickBlockingToast,
  type InboxCategoryCounts,
  type InboxCategoryFilter,
  type InboxComputerGroup,
  type InboxOccurrence,
  type InboxThing,
  type SnoozeEntry,
} from '@shared/marketplace-inbox'
import { resolveMarketplaceTargetHosts } from '@shared/marketplace-multi-host'
import { MCP_TERMINAL_APPS, terminalApp, type McpTerminalRow } from '@shared/mcp-terminal'
import { nativePluginLocaleText } from '@shared/native-plugins'
import { recallText } from '@shared/plugin-recalls'
import { missingSettings, pluginState } from '@shared/plugins'
import type { AgentId } from '@shared/thread'
import { showToast } from '@renderer/components/ui/toast'
import { currentLocale, i18n } from '@renderer/lib/i18n'
import { isPageHidden, subscribePageVisibility } from '@renderer/lib/page-visibility'
import { hostPlatform, isWeb } from '@renderer/lib/platform'
import { agentName } from '@renderer/stores/agents'
import { cachedHostScopeOf, LOCAL_SCOPE } from '@renderer/stores/host-scope'
import { useOtherHosts } from '@renderer/stores/hosts'
import { useThemesStore } from '@renderer/stores/themes'
import { openMarketplace, useViewStore } from '@renderer/stores/view'
import { useHostName, useWindowHosts } from '@renderer/stores/window-host'
import { useWorkflowsStore, workflowsKey } from '@renderer/stores/workflows'
import { failureId, useInstallFailures, type InstallFailure } from './computer-failures'
import { useComputerThings, type ThingRead } from './computer-things'
import { itemKey } from './model'
import { readScope, useMarketplaceScopeInfo } from './multi-host'
import { nativePluginItemKey, useNativePluginsStore } from './native-plugin-hooks'
import { openMarketInbox, useMarketInboxStore } from './needs-inbox-store'
import { programDown } from './plugin-model'
import { awaitsApproval } from './workflow-model'

const tm = i18n.getFixedT(null, 'marketplace')

/** Max single setTimeout slice (1 hour) so timers stay safe across sleep/wake and 32-bit caps. */
const MAX_SNOOZE_TIMER_MS = 60 * 60 * 1000

/** Lookup maps for resolving each occurrence back to its live store entities and fix actions. */
export interface InboxLookups {
  computerById: Map<string | null, ComputerFacts>
  reads: Map<string | null, ThingRead[]>
  refs: Map<string, ThingRead>
  failures: Record<string, InstallFailure>
  terminalDriftByKey: Map<string, McpTerminalRow>
}

export interface MarketInboxData {
  /** Timestamp snapshot used for snooze evaluation and due-time formatting. */
  now: number
  computers: ComputerFacts[]
  onlineComputerCount: number
  /** All deduplicated items before snooze filtering. */
  allThings: InboxThing[]
  /** Active (non-snoozed) deduplicated items. */
  activeThings: InboxThing[]
  /** Blocking active items ("Agents can't use these now"). */
  blockingThings: InboxThing[]
  /** Non-blocking active items ("Waiting for you"). */
  waitingThings: InboxThing[]
  /** Currently snoozed items still present on online computers. */
  snoozedItems: { thing: InboxThing; entry: SnoozeEntry }[]
  /** Counts per filter chip across active deduplicated items ("By thing" mode). */
  categoryCounts: InboxCategoryCounts
  /** Counts per filter chip across per-computer occurrences ("By computer" mode). */
  occurrenceCategoryCounts: InboxCategoryCounts
  activeCount: number
  blockingCount: number
  waitingCount: number
  /** Active items grouped by computer (optionally filtered by category / host). */
  computerGroups: (options?: {
    category?: InboxCategoryFilter
    onlyHostId?: string | null | undefined
  }) => InboxComputerGroup[]
  lookups: InboxLookups
}

/** Collects all per-computer attention occurrences across online owned computers. */
export function buildInboxOccurrences(input: {
  computers: readonly ComputerFacts[]
  things: ReadonlyMap<string | null, readonly ComputerThing[]>
  reads: ReadonlyMap<string | null, readonly ThingRead[]>
  failures: Readonly<Record<string, InstallFailure>>
  themeFailedId: string | null
}): { occurrences: InboxOccurrence[]; terminalDriftByKey: Map<string, McpTerminalRow> } {
  const { computers, things, reads, failures, themeFailedId } = input
  const computerById = new Map(computers.map((c) => [c.id, c]))
  const attentionFailures: AttentionFailure[] = Object.values(failures).map((failure) => ({
    hostId: failure.hostId,
    key: failure.key,
    kind: failure.kind,
    name: failure.name,
    meta: failure.meta,
    reason: failure.reason,
  }))

  const raw = collectNeedsYou(computers, things, attentionFailures)
  const occurrences: InboxOccurrence[] = []
  const terminalDriftByKey = new Map<string, McpTerminalRow>()
  const workflowsByHost = useWorkflowsStore.getState().byHost

  for (const item of raw) {
    const computer = computerById.get(item.hostId)
    if (!computer) continue
    const read = reads.get(item.hostId)?.find((candidate) => candidate.thing.key === item.key)
    let category = categoryOfAttention(item.why)
    let sinceAt: number | null = null

    if (item.notInstalled) {
      sinceAt = failures[failureId(item.hostId, item.key)]?.at ?? null
    } else if (read?.source.kind === 'workflow' && item.why === 'setup') {
      const entryId = read.source.entryId
      const entry = workflowsByHost[workflowsKey(item.hostId)]?.entries.find(
        (candidate) => candidate.id === entryId,
      )
      if (entry && awaitsApproval(entry)) {
        category = 'review'
      }
    } else if (read?.source.kind === 'mcp' && item.why === 'review') {
      const scope = readScope(item.hostId)
      sinceAt =
        scope?.useMarketplaceStore.getState().mcpToolChanges[read.source.server.id]?.since ?? null
    }

    occurrences.push({
      thingKey: item.key,
      hostId: item.hostId,
      hostName: computer.name,
      kind: item.kind,
      name: item.name,
      meta: item.meta,
      why: item.why,
      category,
      notInstalled: item.notInstalled,
      reason: item.reason,
      sinceAt,
    })
  }

  for (const computer of computers) {
    if (!computer.online || !computer.owned) continue
    const scope = readScope(computer.id)
    const rawTerminal = scope?.useMarketplaceStore.getState().terminal
    const terminalRows = Array.isArray(rawTerminal) ? rawTerminal : []
    for (const row of terminalRows) {
      if (!row.on || row.changed <= 0) continue
      const app = terminalApp(row.target)
      const label = app ? MCP_TERMINAL_APPS[app] : agentName(row.target as AgentId, computer.id)
      const key = `terminal-drift:${row.target}`
      terminalDriftByKey.set(`${computer.id ?? ''}|${key}`, row)
      occurrences.push({
        thingKey: key,
        hostId: computer.id,
        hostName: computer.name,
        kind: 'mcp',
        name: label,
        meta: '',
        why: 'review',
        category: 'review',
        notInstalled: false,
        reason: null,
        sinceAt: null,
      })
    }

    if (computer.thisComputer && computer.id === null && themeFailedId) {
      occurrences.push({
        thingKey: `theme:${themeFailedId}`,
        hostId: null,
        hostName: computer.name,
        kind: 'themes',
        name: themeFailedId,
        meta: '',
        why: 'failed',
        category: 'not-installed',
        notInstalled: false,
        reason: null,
        sinceAt: null,
      })
    }
  }

  return { occurrences, terminalDriftByKey }
}

/**
 * Shared reactive inbox data for Marketplace components (rail badge, Installed head button,
 * and the Needs you drawer). Always respects the current Marketplace/sidebar host scope.
 */
export function useMarketInboxData(enabled = true): MarketInboxData {
  const { computers, reads, things, refs } = useComputerThings(enabled)
  const failures = useInstallFailures((s) => s.failures)
  const failedThemeId = useThemesStore((s) => s.state.failed?.id ?? null)
  const snoozed = useMarketInboxStore((s) => s.snoozed)
  const checkEpoch = useMarketInboxStore((s) => s.checkEpoch)
  const pruneExpiredSnoozes = useMarketInboxStore((s) => s.pruneExpiredSnoozes)

  // Keep timed snoozes waking promptly even if only the Marketplace hook is observing.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!enabled) return
    const wakeMs = nextSnoozeWakeMs(snoozed, Date.now())
    if (wakeMs === null) return
    const delay = Math.min(wakeMs + 50, MAX_SNOOZE_TIMER_MS)
    const timer = window.setTimeout(() => {
      const current = Date.now()
      pruneExpiredSnoozes(current)
      setNow(current)
    }, delay)
    return () => window.clearTimeout(timer)
  }, [enabled, snoozed, now, pruneExpiredSnoozes])

  useEffect(() => {
    if (!enabled) return
    const refreshClock = () => setNow(Date.now())
    const unsubVis = subscribePageVisibility((hidden) => {
      if (!hidden) refreshClock()
    })
    window.addEventListener('focus', refreshClock)
    return () => {
      unsubVis()
      window.removeEventListener('focus', refreshClock)
    }
  }, [enabled])

  return useMemo(() => {
    const computerById = new Map(computers.map((c) => [c.id, c]))
    const onlineComputerCount = computers.filter((c) => c.online && c.owned).length
    const { occurrences, terminalDriftByKey } = buildInboxOccurrences({
      computers,
      things,
      reads,
      failures,
      themeFailedId: failedThemeId,
    })

    const allThings = mergeInboxThings(occurrences)
    const { active: activeThings, snoozed: snoozedItems } = partitionSnoozed(
      allThings,
      snoozed,
      now,
      checkEpoch,
    )
    const blockingThings = activeThings.filter((item) => item.severity === 'blocking')
    const waitingThings = activeThings.filter((item) => item.severity === 'waiting')
    const categoryCounts = countByCategory(activeThings)
    const occurrenceCategoryCounts = countOccurrencesByCategory(activeThings)

    return {
      now,
      computers,
      onlineComputerCount,
      allThings,
      activeThings,
      blockingThings,
      waitingThings,
      snoozedItems,
      categoryCounts,
      occurrenceCategoryCounts,
      activeCount: activeThings.length,
      blockingCount: blockingThings.length,
      waitingCount: waitingThings.length,
      computerGroups: (options) => groupInboxByComputer(activeThings, computers, options),
      lookups: {
        computerById,
        reads,
        refs,
        failures,
        terminalDriftByKey,
      },
    }
  }, [computers, things, reads, refs, failures, failedThemeId, snoozed, checkEpoch, now])
}

/** Builds the title and description of a once-per-24h blocking reminder toast. */
function formatBlockingToastCopy(
  item: InboxThing,
  multiComputer: boolean,
): { title: string; description: string } {
  const count = item.occurrences.length
  const singleHost = item.occurrences[0]?.hostName ?? ''
  const useSingleName = count === 1 && multiComputer && singleHost.length > 0

  let title: string
  if (item.category === 'recalled') {
    title =
      count > 1
        ? tm('recall.toastMany', { name: item.name, count })
        : useSingleName
          ? tm('recall.toastOneHost', { name: item.name, host: singleHost })
          : tm('recall.toast', { name: item.name })
  } else if (item.category === 'sign-in') {
    title =
      count > 1
        ? tm('inbox.toast.signInMany', { name: item.name, count })
        : useSingleName
          ? tm('inbox.toast.signInOneHost', { name: item.name, host: singleHost })
          : tm('inbox.toast.signInOne', { name: item.name })
  } else if (item.notInstalled) {
    title =
      count > 1
        ? tm('inbox.toast.installFailedMany', { name: item.name, count })
        : useSingleName
          ? tm('inbox.toast.installFailedOneHost', { name: item.name, host: singleHost })
          : tm('inbox.toast.installFailedOne', { name: item.name })
  } else {
    title =
      count > 1
        ? tm('inbox.toast.cantConnectMany', { name: item.name, count })
        : useSingleName
          ? tm('inbox.toast.cantConnectOneHost', { name: item.name, host: singleHost })
          : tm('inbox.toast.cantConnectOne', { name: item.name })
  }

  const description =
    (item.notInstalled || item.category === 'recalled') && item.reason
      ? item.reason
      : count > 1
        ? tm('inbox.toast.agentsCantUseMany')
        : useSingleName
          ? tm('inbox.toast.agentsCantUseHost')
          : tm('inbox.toast.agentsCantUse')

  return { title, description }
}

/** Where a reminder leads: the thing's own page when it names one, or Installed. */
function openToastItem(thing: InboxThing): void {
  const lead = thing.occurrences.find((occurrence) => occurrence.item)
  if (!lead?.item) return openMarketInbox()
  openMarketplace({ item: lead.item, tab: 'installed', hostId: lead.hostId })
}

/**
 * Lightweight reader of already-cached host stores for the app-level monitor so we
 * never trigger extra network/IPC work while the user is outside Marketplace.
 */
function readCachedBlockingAndWaiting(
  computers: readonly ComputerFacts[],
  failures: Readonly<Record<string, InstallFailure>>,
  themeFailedId: string | null,
): InboxThing[] {
  const occurrences: InboxOccurrence[] = []
  const workflowsByHost = useWorkflowsStore.getState().byHost
  const native = useNativePluginsStore.getState().plugins
  const locale = currentLocale()

  for (const computer of computers) {
    if (!computer.online || !computer.owned) continue
    const scope = computer.id === null ? LOCAL_SCOPE : cachedHostScopeOf(computer.id)
    const here = new Set<string>()
    if (scope) {
      const settings = scope.useSettingsStore.getState().settings
      const texts = installedTextOf(scope, locale)
      const market = scope.useMarketplaceStore.getState()

      for (const server of settings.marketplace.mcp) {
        if (server.source === 'plugin') continue
        const key = `mcp:${server.id}`
        here.add(key)
        const check = market.mcpChecks[server.id]
        const connection = market.connections?.[server.id]
        const toolsChanged = Boolean(market.mcpToolChanges?.[server.id])
        const hasOAuth = server.spec.type === 'http' && Boolean(server.spec.oauth)

        if (server.on && check?.state === 'error') {
          occurrences.push({
            thingKey: key,
            hostId: computer.id,
            hostName: computer.name,
            kind: 'mcp',
            name: texts.server(server).name,
            meta: '',
            why: 'failed',
            category: 'not-installed',
            notInstalled: false,
            reason: null,
          })
        } else if (
          server.on &&
          (check?.state === 'needs-sign-in' ||
            (hasOAuth && connection && connection.state !== 'connected'))
        ) {
          occurrences.push({
            thingKey: key,
            hostId: computer.id,
            hostName: computer.name,
            kind: 'mcp',
            name: texts.server(server).name,
            meta: '',
            why: 'sign-in',
            category: 'sign-in',
            notInstalled: false,
            reason: null,
          })
        } else if (server.on && toolsChanged) {
          occurrences.push({
            thingKey: key,
            hostId: computer.id,
            hostName: computer.name,
            kind: 'mcp',
            name: texts.server(server).name,
            meta: '',
            why: 'review',
            category: 'review',
            notInstalled: false,
            reason: null,
          })
        }
      }

      const cachedPlugins = Array.isArray(market.plugins) ? market.plugins : []
      for (const plugin of cachedPlugins) {
        const key =
          plugin.source.kind === 'kettu'
            ? `plugins:${plugin.source.id}`
            : `plugins:${plugin.source.kind}:${plugin.source.kind === 'github' ? plugin.source.url : plugin.source.path}`
        here.add(key)
        const name = texts.plugin(plugin).name
        const pState = pluginState(plugin)
        const isError = (plugin.enabled && pState === 'error') || programDown(plugin)
        const missing = plugin.enabled && missingSettings(plugin).length > 0
        if (plugin.recall?.stopped) {
          occurrences.push({
            thingKey: key,
            hostId: computer.id,
            hostName: computer.name,
            kind: 'plugins',
            name,
            meta: '',
            why: 'recalled',
            category: 'recalled',
            notInstalled: false,
            reason: recallText(plugin.recall.reason, locale),
            item: itemKey({ kind: 'plugin', id: plugin.id }),
          })
        } else if (isError) {
          occurrences.push({
            thingKey: key,
            hostId: computer.id,
            hostName: computer.name,
            kind: 'plugins',
            name,
            meta: '',
            why: 'failed',
            category: 'not-installed',
            notInstalled: false,
            reason: null,
          })
        } else if (missing) {
          occurrences.push({
            thingKey: key,
            hostId: computer.id,
            hostName: computer.name,
            kind: 'plugins',
            name,
            meta: '',
            why: 'setup',
            category: 'setup',
            notInstalled: false,
            reason: null,
          })
        } else if (plugin.held) {
          occurrences.push({
            thingKey: key,
            hostId: computer.id,
            hostName: computer.name,
            kind: 'plugins',
            name,
            meta: '',
            why: 'review',
            category: 'review',
            notInstalled: false,
            reason: null,
          })
        }
      }

      const cachedTerminal = Array.isArray(market.terminal) ? market.terminal : []
      for (const row of cachedTerminal) {
        if (!row.on || row.changed <= 0) continue
        const app = terminalApp(row.target)
        const label = app ? MCP_TERMINAL_APPS[app] : agentName(row.target as AgentId, computer.id)
        occurrences.push({
          thingKey: `terminal-drift:${row.target}`,
          hostId: computer.id,
          hostName: computer.name,
          kind: 'mcp',
          name: label,
          meta: '',
          why: 'review',
          category: 'review',
          notInstalled: false,
          reason: null,
        })
      }

      const wfEntries = workflowsByHost[workflowsKey(computer.id)]?.entries ?? []
      for (const entry of wfEntries) {
        const listingId = entry.origin?.kind === 'community' ? entry.origin.listingId : null
        const key = listingId ? `workflows:${listingId}` : `workflows:${entry.id}`
        here.add(key)
        const name = texts.workflow(entry).name
        const needsApproval = entry.approval === 'pending' || entry.approval === 'changed'
        const hasProblems = !entry.workflow || entry.problems.length > 0
        if (needsApproval) {
          occurrences.push({
            thingKey: key,
            hostId: computer.id,
            hostName: computer.name,
            kind: 'workflows',
            name,
            meta: '',
            why: 'review',
            category: 'review',
            notInstalled: false,
            reason: null,
          })
        } else if (hasProblems) {
          occurrences.push({
            thingKey: key,
            hostId: computer.id,
            hostName: computer.name,
            kind: 'workflows',
            name,
            meta: '',
            why: 'setup',
            category: 'setup',
            notInstalled: false,
            reason: null,
          })
        } else if (entry.pending) {
          // A new version waits beside the approved one for the user to compare and approve.
          occurrences.push({
            thingKey: key,
            hostId: computer.id,
            hostName: computer.name,
            kind: 'workflows',
            name,
            meta: '',
            why: 'review',
            category: 'review',
            notInstalled: false,
            reason: null,
          })
        }
      }
    }

    if (computer.thisComputer && !isWeb) {
      for (const record of native) {
        if (record.installState === 'not-installed') continue
        const key = `native:${record.id}`
        here.add(key)
        if (record.recall?.stopped) {
          occurrences.push({
            thingKey: key,
            hostId: computer.id,
            hostName: computer.name,
            kind: 'plugins',
            name: nativePluginLocaleText(record.manifest, locale).title,
            meta: '',
            why: 'recalled',
            category: 'recalled',
            notInstalled: false,
            reason: recallText(record.recall.reason, locale),
            item: nativePluginItemKey(record.id),
          })
        } else if (record.runState.state === 'failed') {
          occurrences.push({
            thingKey: key,
            hostId: computer.id,
            hostName: computer.name,
            kind: 'plugins',
            name: nativePluginLocaleText(record.manifest, locale).title,
            meta: '',
            why: 'failed',
            category: 'not-installed',
            notInstalled: false,
            reason: record.runState.detail ?? null,
          })
        }
      }
      if (computer.id === null && themeFailedId) {
        occurrences.push({
          thingKey: `theme:${themeFailedId}`,
          hostId: null,
          hostName: computer.name,
          kind: 'themes',
          name: themeFailedId,
          meta: '',
          why: 'failed',
          category: 'not-installed',
          notInstalled: false,
          reason: null,
        })
      }
    }

    for (const failure of Object.values(failures)) {
      if (failure.hostId !== computer.id || here.has(failure.key)) continue
      occurrences.push({
        thingKey: failure.key,
        hostId: computer.id,
        hostName: computer.name,
        kind: failure.kind,
        name: failure.name,
        meta: failure.meta,
        why: 'failed',
        category: 'not-installed',
        notInstalled: true,
        reason: failure.reason,
        sinceAt: failure.at,
      })
    }
  }

  return mergeInboxThings(occurrences)
}

/**
 * Mounted once at the App root to watch for:
 * - Blocking Marketplace issues -> single bottom toast (8 s, 24 h dedupe) while Marketplace is
 *   open or Kettu is in front; never toasts while the inbox is open or when a snooze comes due.
 * - New items arriving while the inbox is open -> tagged "Just now".
 * - Active count increases -> 2 s pulse ring on the Installed head button.
 * - Resolved items -> logged into "Handled · last 7 days".
 * - Timed snoozes becoming due -> restored without a toast.
 */
export function useMarketInboxMonitor(): void {
  const windowHostIds = useWindowHosts()
  const others = useOtherHosts()
  const hostName = useHostName()
  const localName = hostName(null)
  const localPlatform = hostPlatform()
  const mainKind = useViewStore((s) => s.main.kind)
  const pinnedHostId = useViewStore((s) =>
    s.main.kind === 'marketplace' ? s.main.hostId : undefined,
  )
  const failures = useInstallFailures((s) => s.failures)
  const themeFailedId = useThemesStore((s) => s.state.failed?.id ?? null)
  const snoozed = useMarketInboxStore((s) => s.snoozed)
  const checkEpoch = useMarketInboxStore((s) => s.checkEpoch)
  const inboxOpen = useMarketInboxStore((s) => s.open)

  const computers = useMemo<ComputerFacts[]>(() => {
    const visibleHostIds =
      pinnedHostId !== undefined ? [pinnedHostId] : isWeb ? [null] : windowHostIds
    const hosts = resolveMarketplaceTargetHosts({
      visibleHostIds,
      localHost: { name: localName, platform: localPlatform },
      otherHosts: others,
    })
    return hosts.map((host) => ({
      id: host.id,
      name: host.name,
      platform: host.platform,
      thisComputer: !host.remote,
      online: host.online,
      connecting: host.connecting,
      lastOnlineAt: host.lastOnlineAt,
      desktop: !host.remote ? !isWeb : null,
      owned: true,
    }))
  }, [pinnedHostId, windowHostIds, localName, localPlatform, others])

  const hostScopeKey = computers.map((c) => `${c.id ?? ''}:${c.online ? 1 : 0}`).join('|')

  // Subscribe to local + already-cached remote stores without creating new remote scopes.
  const subscribe = useCallback(
    (onChange: () => void) => {
      const unsubs: (() => void)[] = [
        LOCAL_SCOPE.useSettingsStore.subscribe(onChange),
        LOCAL_SCOPE.useMarketplaceStore.subscribe(onChange),
        useWorkflowsStore.subscribe(onChange),
        useNativePluginsStore.subscribe(onChange),
      ]
      for (const comp of computers) {
        if (comp.id === null || !comp.online) continue
        const scope = cachedHostScopeOf(comp.id)
        if (!scope) continue
        unsubs.push(scope.useSettingsStore.subscribe(onChange))
        unsubs.push(scope.useMarketplaceStore.subscribe(onChange))
      }
      return () => {
        for (const unsub of unsubs) unsub()
      }
    },
    // Re-subscribe when the visible online computer list changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hostScopeKey],
  )

  const signature = useSyncExternalStore(
    subscribe,
    () => {
      const items = readCachedBlockingAndWaiting(computers, failures, themeFailedId)
      return items
        .map(
          (t) => `${t.id}:${t.occurrences.map((o) => o.hostId ?? '').join(',')}:${t.reason ?? ''}`,
        )
        .join('|')
    },
    () => '',
  )

  // Track window foreground / visibility so pending reminders can show when Kettu returns to front
  // and timed snoozes wake accurately after sleep.
  const [foregroundTick, setForegroundTick] = useState(0)
  useEffect(() => {
    const bump = () => {
      useMarketInboxStore.getState().pruneExpiredSnoozes(Date.now())
      setForegroundTick((n) => n + 1)
    }
    const unsubVis = subscribePageVisibility((hidden) => {
      if (!hidden) bump()
    })
    window.addEventListener('focus', bump)
    return () => {
      unsubVis()
      window.removeEventListener('focus', bump)
    }
  }, [])

  // Schedule next timed snooze expiration.
  useEffect(() => {
    const wakeMs = nextSnoozeWakeMs(snoozed, Date.now())
    if (wakeMs === null) return
    const delay = Math.min(wakeMs + 50, MAX_SNOOZE_TIMER_MS)
    const timer = window.setTimeout(() => {
      useMarketInboxStore.getState().pruneExpiredSnoozes(Date.now())
      setForegroundTick((n) => n + 1)
    }, delay)
    return () => window.clearTimeout(timer)
  }, [snoozed, foregroundTick])

  const prevStateRef = useRef<{
    scopeKey: string
    things: InboxThing[]
    activeIds: Set<string>
    activeCount: number
  } | null>(null)

  useEffect(() => {
    void signature
    void foregroundTick
    const now = Date.now()
    const store = useMarketInboxStore.getState()
    const allThings = readCachedBlockingAndWaiting(computers, failures, themeFailedId)
    const { active, expiredIds } = partitionSnoozed(allThings, store.snoozed, now, store.checkEpoch)

    if (expiredIds.length > 0) {
      store.pruneExpiredSnoozes(now)
    }

    const scopeOnlyIds = computers.map((c) => c.id ?? '').join(',')
    const prev = prevStateRef.current
    const sameScope = prev !== null && prev.scopeKey === scopeOnlyIds

    if (sameScope) {
      // 1. Record resolved items into Handled (last 7 days) and clear their toast suppression.
      const onlineHostIds = new Set(computers.filter((c) => c.online).map((c) => c.id))
      const snoozedIds = new Set(Object.keys(useMarketInboxStore.getState().snoozed))
      const resolved = detectResolvedThings(prev.things, allThings, onlineHostIds, snoozedIds)
      if (resolved.length > 0) {
        store.recordResolved(resolved, { fadeWhileOpen: true, now })
      }
    }

    // Drop suppression entries past the 24-hour cooldown, plus absent items when every computer in
    // the full scope is online and loaded.
    const activeIds = new Set(active.map((item) => item.id))
    const canPruneAbsent =
      pinnedHostId === undefined &&
      computers.length > 0 &&
      computers.every(
        (computer) =>
          computer.online && (computer.id === null || cachedHostScopeOf(computer.id) !== undefined),
      )
    store.pruneToastSuppressions(now, canPruneAbsent ? activeIds : undefined)

    if (sameScope) {
      // 2. Identify newly appeared active items.
      const suppressed = useMarketInboxStore.getState().toastSuppressedAt
      const newlyAppeared = findNewlyAppearedThings(active, prev.activeIds, suppressed, now)

      if (newlyAppeared.length > 0) {
        if (store.open) {
          // Arriving while inbox is open -> insert with "Just now" tag, no toast.
          const newIds = newlyAppeared.map((item) => item.id)
          store.markJustNow(newIds)
          const blockingNewIds = newlyAppeared
            .filter((item) => item.severity === 'blocking')
            .map((item) => item.id)
          if (blockingNewIds.length > 0) {
            store.suppressToastIds(blockingNewIds, now)
          }
        }
        if (active.length > prev.activeCount) {
          store.triggerPulse()
        }
      }
    }

    prevStateRef.current = {
      scopeKey: scopeOnlyIds,
      things: allThings,
      activeIds,
      activeCount: active.length,
    }

    // 3. Blocking reminder toast (once per 24 h per thing, only while Marketplace is open or Kettu
    // is in front, never while inbox is open or for snoozed items returning due).
    const isMarketplaceOpen = mainKind === 'marketplace'
    const isKettuInFront =
      !isPageHidden() && (typeof document === 'undefined' || document.hasFocus())
    if (!isMarketplaceOpen && !isKettuInFront) return

    const latestStore = useMarketInboxStore.getState()
    const candidate = pickBlockingToast(active, {
      inboxOpen: latestStore.open,
      toastedAt: latestStore.toastedAt,
      suppressedAt: latestStore.toastSuppressedAt,
      now,
    })

    if (!candidate) return

    const { title, description } = formatBlockingToastCopy(candidate, computers.length > 1)
    latestStore.markToasted(candidate.id, now)
    showToast(
      title,
      {
        label: tm('inbox.toast.goToIt'),
        onClick: () => openToastItem(candidate),
      },
      {
        tone: 'warning',
        description,
        duration: 8000,
      },
    )
  }, [
    signature,
    foregroundTick,
    computers,
    pinnedHostId,
    failures,
    themeFailedId,
    mainKind,
    inboxOpen,
    snoozed,
    checkEpoch,
  ])
}

/** Convenience hook returning the scoped computer count for empty-state wording. */
export function useInboxComputerCount(): number {
  const { allHosts } = useMarketplaceScopeInfo()
  return allHosts.length
}
