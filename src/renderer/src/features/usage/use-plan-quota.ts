// Hook loading, analyzing, sorting, and summarizing plan-quota accounts for the Usage page.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentStatus } from '@shared/agent-host'
import {
  EMPTY_REQUESTED_PLAN_LIMITS,
  mergeRequestedPlanLimits,
  selectPlanLimitReads,
  type PlanLimitReadWay,
  type RequestedPlanLimitReads,
} from '@shared/plan-accounts'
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
import { useNow } from '@renderer/lib/use-now'
import { usePlanReadings } from '@renderer/stores/agents'
import { otherHosts, useHostsStore } from '@renderer/stores/hosts'
import { usePlanOrderStore } from '@renderer/stores/plan-order'
import {
  planLimitWays,
  readLimitsThrough,
  useUsageHost,
  useUsageHostAgents,
  useUsageHostAway,
  type UsageViewMode,
} from '@renderer/stores/usage'
import { usageCards, type CardRing, type LimitRead, type UsageCard } from './plan-cards'

const EMPTY_LIMIT_WAYS: ReadonlyMap<string, readonly PlanLimitReadWay[]> = new Map()
const EMPTY_READS: Partial<Record<string, LimitRead>> = {}

function cardUsesCreditsCoverage(card: UsageCard): boolean {
  if (card.harnessId === 'codex') return true
  return (card.balances ?? []).some((b) => b.currency === 'credits' && b.amount > 0)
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
  const customOrder = usePlanOrderStore((s) => s.order)
  const onlineHosts = useHostsStore((s) =>
    otherHosts(s)
      .filter((h) => h.connection.state === 'online')
      .map((h) => h.id)
      .join('\0'),
  )

  const [scopeState, setScopeState] = useState<{
    hostKey: string
    requested: RequestedPlanLimitReads
    reads: Partial<Record<string, LimitRead>>
    refreshing: boolean
  }>({
    hostKey,
    requested: EMPTY_REQUESTED_PLAN_LIMITS,
    reads: EMPTY_READS,
    refreshing: false,
  })

  // Reset per-host read tracking when switching computers.
  if (scopeState.hostKey !== hostKey) {
    setScopeState({
      hostKey,
      requested: EMPTY_REQUESTED_PLAN_LIMITS,
      reads: EMPTY_READS,
      refreshing: false,
    })
  }

  const requested =
    scopeState.hostKey === hostKey ? scopeState.requested : EMPTY_REQUESTED_PLAN_LIMITS
  const reads = scopeState.hostKey === hostKey ? scopeState.reads : EMPTY_READS

  const onlineWays = useCallback(() => {
    const online = new Set(onlineHosts ? onlineHosts.split('\0') : [])
    return planLimitWays((hostId) => hostId === null || online.has(hostId))
  }, [onlineHosts])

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
            if (prev.hostKey !== hostKey || !(key in prev.reads)) return prev
            const next = { ...prev.reads }
            delete next[key]
            return { ...prev, reads: next }
          })
        },
        (error: unknown) => {
          console.warn(`Could not read the plan limits: ${errorMessage(error)}`)
          if (!mountedRef.current) return
          setScopeState((prev) =>
            prev.hostKey === hostKey
              ? { ...prev, reads: { ...prev.reads, [key]: 'failed' } }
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
  }, [activeView, away, onlineWays, readings, shownHosts, used])

  const {
    cards: rawCards,
    unreported,
    limitsOff,
  } = useMemo(
    () => usageCards(shownHosts, readings, used, reads, now),
    [shownHosts, readings, used, reads, now],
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
      setScopeState((prev) =>
        prev.hostKey === hostKey
          ? { ...prev, reads: { ...prev.reads, [cardKey]: 'reading' } }
          : prev,
      )
      readLimitsThrough(ways, { force: true }).then(
        () => {
          if (!mountedRef.current) return
          setScopeState((prev) => {
            if (prev.hostKey !== hostKey) return prev
            const next = { ...prev.reads }
            delete next[cardKey]
            return { ...prev, reads: next }
          })
        },
        (error: unknown) => {
          console.warn(`Could not read the plan limits: ${errorMessage(error)}`)
          if (!mountedRef.current) return
          setScopeState((prev) =>
            prev.hostKey === hostKey
              ? { ...prev, reads: { ...prev.reads, [cardKey]: 'failed' } }
              : prev,
          )
        },
      )
    },
    [away, hostKey, onlineWays],
  )

  const refreshAll = useCallback(() => {
    if (away) return
    const waysByKey = onlineWays()
    const visibleKeys = new Set(rawCards.map((c) => c.key))
    const entries = [...waysByKey].filter(
      ([wayKey, ways]) =>
        ways.length > 0 &&
        (visibleKeys.size === 0 ||
          visibleKeys.has(wayKey) ||
          [...visibleKeys].some((cardKey) => cardKey.startsWith(`${wayKey}:`))),
    )
    if (entries.length === 0) return
    setScopeState((prev) => (prev.hostKey === hostKey ? { ...prev, refreshing: true } : prev))
    void Promise.allSettled(
      entries.map(async ([wayKey, ways]) => {
        try {
          await readLimitsThrough(ways, { force: true })
          if (!mountedRef.current) return
          setScopeState((prev) => {
            if (prev.hostKey !== hostKey) return prev
            const next = { ...prev.reads }
            delete next[wayKey]
            return { ...prev, reads: next }
          })
        } catch (error) {
          console.warn(`Could not read the plan limits: ${errorMessage(error)}`)
          if (!mountedRef.current) return
          setScopeState((prev) =>
            prev.hostKey === hostKey
              ? { ...prev, reads: { ...prev.reads, [wayKey]: 'failed' } }
              : prev,
          )
        }
      }),
    ).finally(() => {
      if (!mountedRef.current) return
      setScopeState((prev) => (prev.hostKey === hostKey ? { ...prev, refreshing: false } : prev))
    })
  }, [away, hostKey, onlineWays, rawCards])

  const cards = useMemo(() => {
    const analyzed: QuotaCardModel[] = rawCards.map((card) => {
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
    })
    return sortQuotaCards(analyzed, sort, now, customOrder)
  }, [rawCards, now, sort, customOrder])

  const summary = useMemo(() => summarizeQuotaCards(cards, now), [cards, now])
  const readAt = useMemo(() => Math.max(0, ...rawCards.map((card) => card.readAt ?? 0)), [rawCards])
  const reading = scopeState.refreshing || Object.values(reads).some((state) => state === 'reading')

  return {
    cards,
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
  }
}
