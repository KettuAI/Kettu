// Watches what waits on every computer for the app itself: the toast about something that stopped
// working, the reminders put off, and what was settled in the last seven days.

import { installedTextOf } from './installed-text'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { type ComputerFacts } from '@shared/marketplace-computers'
import {
  detectResolvedThings,
  findNewlyAppearedThings,
  mergeInboxThings,
  nextSnoozeWakeMs,
  partitionSnoozed,
  pickBlockingToast,
  type InboxOccurrence,
  type InboxThing,
} from '@shared/marketplace-inbox'
import { resolveMarketplaceTargetHosts } from '@shared/marketplace-multi-host'
import { mcpSignInAttention } from '@shared/marketplace-updates'
import { MCP_TERMINAL_APPS, terminalApp } from '@shared/mcp-terminal'
import { nativePluginLocaleText } from '@shared/native-plugins'
import { isActiveRecall, recallText } from '@shared/plugin-recalls'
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
import { useInstallFailures, type InstallFailure } from './computer-failures'
import { itemKey } from './model'
import { nativePluginItemKey, useNativePluginsStore } from './native-plugin-hooks'
import { openMarketInbox, useMarketInboxStore } from './needs-inbox-store'
import { programDown } from './plugin-model'

const tm = i18n.getFixedT(null, 'marketplace')

/** Max single setTimeout slice (1 hour) so timers stay safe across sleep/wake and 32-bit caps. */
const MAX_SNOOZE_TIMER_MS = 60 * 60 * 1000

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
        if (server.source === 'plugin' || !server.on) continue
        const key = `mcp:${server.id}`
        here.add(key)
        const check = market.mcpChecks[server.id]
        const connection = market.connections?.[server.id]
        const toolsChanged = Boolean(market.mcpToolChanges?.[server.id])
        const signIn = mcpSignInAttention(server, check, connection)

        if (check?.state === 'error') {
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
        } else if (signIn === 'expired' || signIn === 'asks') {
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
        } else if (toolsChanged) {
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
        if (isActiveRecall(plugin.recall)) {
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
            reason: recallText(plugin.recall!.reason, locale),
            item: itemKey({ kind: 'plugin', id: plugin.id }),
          })
        } else if (!plugin.enabled) {
          continue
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
        if (entry.enabled === false) continue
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
        if (isActiveRecall(record.recall)) {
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
            reason: recallText(record.recall!.reason, locale),
            item: nativePluginItemKey(record.id),
          })
        } else if (record.enabled && record.runState.state === 'failed') {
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
    const visibleHostIds = pinnedHostId !== undefined ? [pinnedHostId] : windowHostIds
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
