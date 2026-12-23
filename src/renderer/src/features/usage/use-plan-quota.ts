// Hook loading, analyzing, sorting, and summarizing plan-quota accounts for the Usage page.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentStatus } from '@shared/agent-host'
import {
  reconcileExternalQuotas,
  selectDenoisedExternalCards,
  type ExternalQuotaSourceRef,
  type HostExternalQuotaCard,
  type HostExternalQuotaSource,
  type NativeDedupCardInput,
  type ReconciledExternalSourceGroup,
} from '@shared/external-quotas'
import {
  EMPTY_REQUESTED_PLAN_LIMITS,
  mergeRequestedPlanLimits,
  selectPlanLimitReads,
  type PlanLimitReadWay,
  type RequestedPlanLimitReads,
} from '@shared/plan-accounts'
import { isResourcePackLimit } from '@shared/plan-limits'
import {
  analyzeQuotaWindow,
  groupQuotaWindows,
  showQuotaGroupHeadings,
  sortQuotaCards,
  summarizeQuotaCards,
  type QuotaSortMode,
  type QuotaTileSummary,
  type QuotaWindowAnalysis,
  type QuotaWindowGroup,
} from '@shared/plan-quota'
import type { AgentId } from '@shared/thread'
import { limitShortScope } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { accountCardKey, accountKey, ownKey } from '@renderer/lib/plan-readings'
import { useNow } from '@renderer/lib/use-now'
import { usePlanReadings } from '@renderer/stores/agents'
import { refreshHostProviderBalances } from '@renderer/stores/agent-providers'
import {
  externalQuotaHostKey,
  externalSourcePrefKey,
  refreshExternalQuotas,
  toggleExternalSourceCollapsed,
  toggleExternalSourceInRing,
  useExternalQuotasStore,
  useHostsExternalQuotas,
} from '@renderer/stores/external-quotas'
import { otherHosts, useHostsStore } from '@renderer/stores/hosts'
import { usePlanCardOrder, usePlanOrderStore } from '@renderer/stores/plan-order'
import {
  planLimitWays,
  readLimitsThrough,
  useUsageHost,
  useUsageHostAgents,
  useUsageHostAway,
  type UsageViewMode,
} from '@renderer/stores/usage'
import {
  cardRings,
  externalUsageCard,
  usageCards,
  type CardRing,
  type LimitRead,
  type UsageCard,
} from './plan-cards'

const EMPTY_LIMIT_WAYS: ReadonlyMap<string, readonly PlanLimitReadWay[]> = new Map()
const EMPTY_READS: Partial<Record<string, LimitRead>> = {}
const EMPTY_READ_ERRORS: Partial<Record<string, string>> = {}

function cardUsesResourcePackCoverage(card: UsageCard): boolean {
  return card.rings.some(
    (ring) =>
      isResourcePackLimit(ring.limit) &&
      !ring.reached &&
      ring.percent < 100 &&
      ring.limit.state !== 'reached',
  )
}

function cardUsesCreditsCoverage(card: UsageCard): boolean {
  if (card.harnessId === 'codex') return true
  return (card.balances ?? []).some((b) => b.currency === 'credits' && b.amount > 0)
}

function analyzeCardModel(card: UsageCard, now: number): QuotaCardModel {
  const coveredByResourcePack = cardUsesResourcePackCoverage(card)
  const coveredByCredits = cardUsesCreditsCoverage(card)
  const windows: QuotaWindowItem[] = card.rings.map((ring) => ({
    ring,
    analysis: analyzeQuotaWindow(
      {
        limit: ring.limit,
        percent: ring.percent,
        level: ring.level,
        reached: ring.reached,
        coveredByCredits,
        coveredByResourcePack,
      },
      now,
    ),
    percent: ring.percent,
    resetsAt: ring.limit.resetsAt,
  }))
  const groups = groupQuotaWindows(
    windows,
    (item) => item.ring.limit,
    (limit) => limitShortScope(limit),
  )
  return {
    key: card.key,
    name: card.name,
    tier: card.tier,
    state: card.state,
    card,
    windows,
    groups,
    showGroupHeadings: showQuotaGroupHeadings(groups),
  }
}

export interface ExternalQuotaSectionModel {
  prefKey: string
  hostId: string | null
  source: ExternalQuotaSourceRef
  cards: QuotaCardModel[]
  mergedCount: number
  /** Whether the user opted this source into the main ring & summary tile. */
  inRing: boolean
  /** True when included automatically because no native subscription accounts exist. */
  autoInRing: boolean
  collapsed: boolean
}

export interface QuotaWindowItem {
  ring: CardRing
  analysis: QuotaWindowAnalysis
  percent: number
  resetsAt: number | null
}

export interface QuotaCardModel {
  key: string
  name: string
  tier: string | null
  state: UsageCard['state']
  card: UsageCard
  windows: QuotaWindowItem[]
  groups: QuotaWindowGroup<QuotaWindowItem>[]
  showGroupHeadings: boolean
}

export interface PlanQuotaState {
  cards: QuotaCardModel[]
  /** External quota sections (plugins & HTTP Model Providers) after global N-to-1 deduplication. */
  externalSections: ExternalQuotaSectionModel[]
  /** External sources hidden because 100% of their accounts were merged into existing cards. */
  hiddenMergedSources: ReconciledExternalSourceGroup[]
  /** De-noised cards represented in the summary tile and mini rings. */
  summaryCards: QuotaCardModel[]
  summary: QuotaTileSummary
  unreported: AgentStatus[]
  limitsOff: AgentStatus[]
  named: boolean
  readAt: number
  reading: boolean
  sort: QuotaSortMode
  now: number
  refreshAll: () => void
  retryCard: (cardKey: string) => void
  retryExternalSource: (hostId: string | null, sourceKey: string) => void
  toggleExternalInRing: (prefKey: string) => void
  toggleExternalCollapsed: (prefKey: string) => void
}

/**
 * Loads, analyzes, sorts, and summarizes plan-quota cards for the active Usage host filter.
 * Reads each visible account once on mount and again when switching to the quota view.
 */
export function usePlanQuota(
  used: Readonly<Record<string, readonly AgentId[]>>,
  activeView: UsageViewMode,
): PlanQuotaState {
  const host = useUsageHost()
  const hostKey = host.kind === 'all' ? '*' : (host.hostId ?? '')
  const now = useNow()
  const shownHosts = useUsageHostAgents()
  const readings = usePlanReadings()
  const away = useUsageHostAway() !== null
  const sort = usePlanOrderStore((s) => s.sort)
  const customOrder = usePlanCardOrder(shownHosts)
  const onlineHosts = useHostsStore((s) =>
    otherHosts(s)
      .filter((h) => h.connection.state === 'online')
      .map((h) => h.id)
      .join('\0'),
  )
  const shownHostIds = useMemo(() => shownHosts.map((h) => h.hostId), [shownHosts])
  const { byHost: externalByHost, loading: externalLoading } = useHostsExternalQuotas(shownHostIds)
  const ringSources = useExternalQuotasStore((s) => s.ringSources)
  const collapsedSources = useExternalQuotasStore((s) => s.collapsedSources)

  // Opening the page reads the model providers' balances again, on each computer it shows.
  const balanceHosts = shownHostIds.map((id) => id ?? '').join('\0')
  useEffect(() => {
    if (away || shownHostIds.length === 0) return
    const online = new Set(onlineHosts.split('\0'))
    for (const id of balanceHosts.split('\0')) {
      if (id === '') refreshHostProviderBalances(null)
      else if (online.has(id)) refreshHostProviderBalances(id)
    }
    // The ids are compared by value: the list is new whenever an agent's status changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [away, balanceHosts, onlineHosts])

  const [scopeState, setScopeState] = useState<{
    hostKey: string
    requested: RequestedPlanLimitReads
    reads: Partial<Record<string, LimitRead>>
    readErrors: Partial<Record<string, string>>
    refreshing: boolean
  }>({
    hostKey,
    requested: EMPTY_REQUESTED_PLAN_LIMITS,
    reads: EMPTY_READS,
    readErrors: EMPTY_READ_ERRORS,
    refreshing: false,
  })

  // Reset per-host read tracking when switching computers.
  if (scopeState.hostKey !== hostKey) {
    setScopeState({
      hostKey,
      requested: EMPTY_REQUESTED_PLAN_LIMITS,
      reads: EMPTY_READS,
      readErrors: EMPTY_READ_ERRORS,
      refreshing: false,
    })
  }

  const requested =
    scopeState.hostKey === hostKey ? scopeState.requested : EMPTY_REQUESTED_PLAN_LIMITS
  const reads = scopeState.hostKey === hostKey ? scopeState.reads : EMPTY_READS
  const readErrors = scopeState.hostKey === hostKey ? scopeState.readErrors : EMPTY_READ_ERRORS

  const onlineWays = useCallback(
    (options?: { force?: boolean }) => {
      const online = new Set(onlineHosts ? onlineHosts.split('\0') : [])
      return planLimitWays((hostId) => hostId === null || online.has(hostId), options)
    },
    [onlineHosts],
  )

  const nextReads = away
    ? EMPTY_LIMIT_WAYS
    : selectPlanLimitReads({
        away,
        shownHosts,
        readings,
        used,
        waysByKey: onlineWays(),
        requested,
      })

  if (nextReads.size > 0 && scopeState.hostKey === hostKey) {
    setScopeState((prev) => {
      if (prev.hostKey !== hostKey) return prev
      const nextReadStates = { ...prev.reads }
      for (const key of nextReads.keys()) nextReadStates[key] = 'reading'
      return {
        ...prev,
        requested: mergeRequestedPlanLimits(prev.requested, nextReads),
        reads: nextReadStates,
      }
    })
  }

  const dispatchedRef = useRef<{ hostKey: string; keys: Set<string> }>({
    hostKey,
    keys: new Set(),
  })
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (dispatchedRef.current.hostKey !== hostKey) {
      dispatchedRef.current = { hostKey, keys: new Set() }
    }
    for (const [key, ways] of requested.entries) {
      if (dispatchedRef.current.keys.has(key)) continue
      dispatchedRef.current.keys.add(key)
      readLimitsThrough(ways).then(
        () => {
          if (!mountedRef.current) return
          setScopeState((prev) => {
            if (prev.hostKey !== hostKey || (!(key in prev.reads) && !(key in prev.readErrors))) {
              return prev
            }
            const next = { ...prev.reads }
            delete next[key]
            const nextErrors = { ...prev.readErrors }
            delete nextErrors[key]
            return { ...prev, reads: next, readErrors: nextErrors }
          })
        },
        (error: unknown) => {
          const message = errorMessage(error)
          console.warn(`Could not read the plan limits: ${message}`)
          if (!mountedRef.current) return
          setScopeState((prev) =>
            prev.hostKey === hostKey
              ? {
                  ...prev,
                  reads: { ...prev.reads, [key]: 'failed' },
                  readErrors: { ...prev.readErrors, [key]: message },
                }
              : prev,
          )
        },
      )
    }
  }, [hostKey, requested.entries])

  // Re-read visible accounts when switching to the quota view (throttled per-host by default).
  const prevViewRef = useRef<UsageViewMode>(activeView)
  useEffect(() => {
    const switchedToQuota = prevViewRef.current !== 'quota' && activeView === 'quota'
    prevViewRef.current = activeView
    if (!switchedToQuota || away) return
    const waysByKey = onlineWays()
    const visibleKeys = new Set(
      usageCards(shownHosts, readings, used, EMPTY_READS, Date.now()).cards.map((c) => c.key),
    )
    for (const [key, ways] of waysByKey) {
      const matched =
        visibleKeys.has(key) || [...visibleKeys].some((cardKey) => cardKey.startsWith(`${key}:`))
      if (!matched || ways.length === 0) continue
      void readLimitsThrough(ways).catch((error: unknown) =>
        console.warn(`Could not read the plan limits: ${errorMessage(error)}`),
      )
    }
    const online = new Set(onlineHosts ? onlineHosts.split('\0') : [])
    for (const id of shownHostIds) {
      if (id === null || online.has(id)) {
        void refreshExternalQuotas(id)
      }
    }
  }, [activeView, away, onlineHosts, onlineWays, readings, shownHostIds, shownHosts, used])

  const {
    cards: rawCards,
    unreported,
    limitsOff,
  } = useMemo(
    () => usageCards(shownHosts, readings, used, reads, now, readErrors),
    [shownHosts, readings, used, reads, now, readErrors],
  )

  // Re-read expired windows immediately while staying on the page.
  const expiredRef = useRef<Map<string, string>>(new Map())
  const expiredTokens = rawCards
    .map((card) => {
      const expired = card.rings
        .filter(
          (ring) =>
            ring.limit.resetsAt !== null &&
            ring.limit.resetsAt <= now &&
            ring.limit.observedAt < ring.limit.resetsAt,
        )
        .map((ring) => `${ring.limit.window}@${ring.limit.resetsAt}`)
      return expired.length > 0 ? `${card.key}=${expired.join(',')}` : null
    })
    .filter((entry): entry is string => entry !== null)
    .join('\n')

  useEffect(() => {
    if (away || !expiredTokens) {
      if (!expiredTokens) expiredRef.current.clear()
      return
    }
    const waysByKey = planLimitWays()
    const currentKeys = new Set<string>()
    for (const line of expiredTokens.split('\n')) {
      const sep = line.indexOf('=')
      if (sep <= 0) continue
      const cardKey = line.slice(0, sep)
      const sig = line.slice(sep + 1)
      currentKeys.add(cardKey)
      if (expiredRef.current.get(cardKey) === sig) continue
      const matchedWays = [...waysByKey].find(
        ([wayKey]) => wayKey === cardKey || cardKey.startsWith(`${wayKey}:`),
      )?.[1]
      if (!matchedWays || matchedWays.length === 0) continue
      expiredRef.current.set(cardKey, sig)
      void readLimitsThrough(matchedWays).catch((error: unknown) =>
        console.warn(`Could not read the plan limits: ${errorMessage(error)}`),
      )
    }
    for (const key of expiredRef.current.keys()) {
      if (!currentKeys.has(key)) expiredRef.current.delete(key)
    }
  }, [away, expiredTokens])

  const retryCard = useCallback(
    (cardKey: string) => {
      if (away) return
      const waysByKey = onlineWays()
      const matched = [...waysByKey].find(
        ([wayKey]) => wayKey === cardKey || cardKey.startsWith(`${wayKey}:`),
      )
      if (!matched || matched[1].length === 0) return
      const [, ways] = matched
      setScopeState((prev) => {
        if (prev.hostKey !== hostKey) return prev
        const nextErrors = { ...prev.readErrors }
        delete nextErrors[cardKey]
        return {
          ...prev,
          reads: { ...prev.reads, [cardKey]: 'reading' },
          readErrors: nextErrors,
        }
      })
      readLimitsThrough(ways, { force: true }).then(
        () => {
          if (!mountedRef.current) return
          setScopeState((prev) => {
            if (prev.hostKey !== hostKey) return prev
            const next = { ...prev.reads }
            delete next[cardKey]
            const nextErrors = { ...prev.readErrors }
            delete nextErrors[cardKey]
            return { ...prev, reads: next, readErrors: nextErrors }
          })
        },
        (error: unknown) => {
          const message = errorMessage(error)
          console.warn(`Could not read the plan limits: ${message}`)
          if (!mountedRef.current) return
          setScopeState((prev) =>
            prev.hostKey === hostKey
              ? {
                  ...prev,
                  reads: { ...prev.reads, [cardKey]: 'failed' },
                  readErrors: { ...prev.readErrors, [cardKey]: message },
                }
              : prev,
          )
        },
      )
    },
    [away, hostKey, onlineWays],
  )

  const retryExternalSource = useCallback(
    (targetHostId: string | null, sourceKey: string) => {
      if (away) return
      void refreshExternalQuotas(targetHostId, { sourceKey, force: true })
    },
    [away],
  )

  const refreshAll = useCallback(() => {
    if (away) return
    const waysByKey = onlineWays({ force: true })
    const visibleKeys = new Set(rawCards.map((c) => c.key))
    // Administrator-managed accounts have no card, so the button is their only way back to one.
    const managedKeys = new Set(
      shownHosts.flatMap(({ hostId, agents }) =>
        agents
          .filter((agent) => agent.limitsReason === 'administrator-managed')
          .map((agent) => {
            const account = accountKey(agent)
            return account === null ? ownKey(hostId, agent.id) : accountCardKey(account)
          }),
      ),
    )
    const entries = [...waysByKey].filter(
      ([wayKey, ways]) =>
        ways.length > 0 &&
        (visibleKeys.size === 0 ||
          visibleKeys.has(wayKey) ||
          managedKeys.has(wayKey) ||
          [...visibleKeys].some((cardKey) => cardKey.startsWith(`${wayKey}:`))),
    )
    const online = new Set(onlineHosts ? onlineHosts.split('\0') : [])
    const externalHostsToRefresh = shownHostIds.filter((id) => id === null || online.has(id))
    if (entries.length === 0 && externalHostsToRefresh.length === 0) return
    setScopeState((prev) => (prev.hostKey === hostKey ? { ...prev, refreshing: true } : prev))
    const tasks: Promise<unknown>[] = [
      ...entries.map(async ([wayKey, ways]) => {
        try {
          await readLimitsThrough(ways, { force: true })
          if (!mountedRef.current) return
          setScopeState((prev) => {
            if (prev.hostKey !== hostKey) return prev
            const next = { ...prev.reads }
            delete next[wayKey]
            const nextErrors = { ...prev.readErrors }
            delete nextErrors[wayKey]
            return { ...prev, reads: next, readErrors: nextErrors }
          })
        } catch (error) {
          const message = errorMessage(error)
          console.warn(`Could not read the plan limits: ${message}`)
          if (!mountedRef.current) return
          setScopeState((prev) =>
            prev.hostKey === hostKey
              ? {
                  ...prev,
                  reads: { ...prev.reads, [wayKey]: 'failed' },
                  readErrors: { ...prev.readErrors, [wayKey]: message },
                }
              : prev,
          )
        }
      }),
      ...externalHostsToRefresh.map((id) => refreshExternalQuotas(id, { force: true })),
    ]
    void Promise.allSettled(tasks).finally(() => {
      if (!mountedRef.current) return
      setScopeState((prev) => (prev.hostKey === hostKey ? { ...prev, refreshing: false } : prev))
    })
  }, [away, hostKey, onlineHosts, onlineWays, rawCards, shownHostIds, shownHosts])

  const reconciled = useMemo(() => {
    const nativeInputs: NativeDedupCardInput[] = rawCards.map((card) => ({
      key: card.key,
      harnessId: card.harnessId,
      name: card.name,
      email: card.email,
      accountId: card.accountId,
      hostId: card.hostId,
      limits: [...card.rings.map((r) => r.limit), ...(card.unmeasured ?? [])],
      balances: card.balances,
      readAt: card.readAt,
    }))
    const externalSources: HostExternalQuotaSource[] = []
    const externalCards: HostExternalQuotaCard[] = []
    for (const id of shownHostIds) {
      const snap = externalByHost[externalQuotaHostKey(id)]?.snapshot
      if (!snap) continue
      for (const source of snap.sources) externalSources.push({ hostId: id, source })
      for (const card of snap.cards) externalCards.push({ hostId: id, card })
    }
    return reconcileExternalQuotas({
      nativeCards: nativeInputs,
      externalSources,
      externalCards,
    })
  }, [rawCards, shownHostIds, externalByHost])

  const cards = useMemo(() => {
    const analyzed: QuotaCardModel[] = rawCards.map((card) => {
      const overlay = reconciled.nativeOverlays.get(card.key)
      if (!overlay) return analyzeCardModel(card, now)
      const rings = cardRings(overlay.limits, now)
      const unmeasured = overlay.limits.filter(
        (l) => l.usedPercent === null && l.amount !== undefined,
      )
      const hasData = rings.length > 0 || unmeasured.length > 0 || overlay.balances.length > 0
      const mergedCard: UsageCard = {
        ...card,
        rings,
        ...(unmeasured.length > 0 ? { unmeasured } : { unmeasured: undefined }),
        balances: overlay.balances,
        readAt: overlay.readAt,
        state: card.state === 'reading' ? card.state : hasData ? 'ready' : card.state,
        provenance: overlay.provenance,
        mergedExternalCount: overlay.mergedExternalCount,
      }
      return analyzeCardModel(mergedCard, now)
    })
    return sortQuotaCards(analyzed, sort, now, customOrder)
  }, [rawCards, reconciled.nativeOverlays, now, sort, customOrder])

  const { externalSections, summaryCards } = useMemo(() => {
    const hasNative = cards.length > 0
    const sections: ExternalQuotaSectionModel[] = []
    const includedExternalCards: QuotaCardModel[] = []

    for (const group of reconciled.groups) {
      if (group.hiddenBecauseAllMerged || group.source.state === 'disabled') continue
      const prefKey = externalSourcePrefKey(group.hostId, group.source.sourceKey)
      const inRing = Boolean(ringSources[prefKey])
      const autoInRing = !hasNative
      const collapsed = Boolean(collapsedSources[prefKey])

      const analyzedCards = group.cards.map((entry) =>
        analyzeCardModel(externalUsageCard(entry, now), now),
      )
      const sortedCards = sortQuotaCards(analyzedCards, sort, now, customOrder)

      sections.push({
        prefKey,
        hostId: group.hostId,
        source: group.source,
        cards: sortedCards,
        mergedCount: group.mergedCount,
        inRing,
        autoInRing,
        collapsed,
      })

      if (autoInRing || inRing) {
        const denoisedKeys = new Set(
          selectDenoisedExternalCards(group.cards.map((c) => c.card)).map(
            (c) => `${group.hostId ?? ''}\0${c.key}`,
          ),
        )
        for (const model of sortedCards) {
          if (denoisedKeys.has(model.key)) includedExternalCards.push(model)
        }
      }
    }

    return {
      externalSections: sections,
      summaryCards: hasNative ? [...cards, ...includedExternalCards] : includedExternalCards,
    }
  }, [cards, reconciled.groups, ringSources, collapsedSources, now, sort, customOrder])

  const summary = useMemo(() => summarizeQuotaCards(summaryCards, now), [summaryCards, now])
  const readAt = useMemo(() => {
    const nativeMax = Math.max(0, ...rawCards.map((card) => card.readAt ?? 0))
    const extMax = Math.max(
      0,
      ...externalSections.map((sec) => sec.source.readAt ?? 0),
      ...externalSections.flatMap((sec) => sec.cards.map((c) => c.card.readAt ?? 0)),
    )
    return Math.max(nativeMax, extMax)
  }, [rawCards, externalSections])
  const reading =
    scopeState.refreshing ||
    externalLoading ||
    Object.values(reads).some((state) => state === 'reading')

  return {
    cards,
    externalSections,
    hiddenMergedSources: reconciled.hiddenMergedSources,
    summaryCards,
    summary,
    unreported,
    limitsOff,
    named: shownHosts.length > 1,
    readAt,
    reading,
    sort,
    now,
    refreshAll,
    retryCard,
    retryExternalSource,
    toggleExternalInRing: toggleExternalSourceInRing,
    toggleExternalCollapsed: toggleExternalSourceCollapsed,
  }
}
