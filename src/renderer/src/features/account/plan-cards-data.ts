import { useMemo } from 'react'
import { accountBalances } from '@shared/account-balances'
import {
  reconcileExternalQuotas,
  selectDenoisedExternalCards,
  type HostExternalQuotaCard,
  type HostExternalQuotaSource,
  type NativeDedupCardInput,
} from '@shared/external-quotas'
import { errorMessage } from '@renderer/lib/host'
import {
  accountAgents,
  focusUnidentifiedAccounts,
  type AccountAgent,
} from '@renderer/lib/plan-readings'
import { planReadingsOf, useAgentsStore, usePlanReadings } from '@renderer/stores/agents'
import {
  externalQuotaHostKey,
  externalSourcePrefKey,
  useExternalQuotasStore,
  useHostsExternalQuotas,
} from '@renderer/stores/external-quotas'
import { planLimitWays, readLimitsThrough } from '@renderer/stores/usage'
import {
  activeHostId,
  shownHostAgents,
  useActiveHostId,
  useShownHostAgents,
  useWindowHosts,
} from '@renderer/stores/window-host'
import { applyLimitsToPlanCard, externalPlanCard, planCards, type PlanCard } from './model'

/**
 * Reads the plan limits the popover lists again, each account once through one of its hosts; the
 * host asks each agent at most once a minute.
 */
export function readLimits(): void {
  const accounts = focusUnidentifiedAccounts(
    accountAgents(shownHostAgents(), planReadingsOf(useAgentsStore.getState())),
    activeHostId(),
  )
  const listed = new Set(accounts.map((a) => a.key))
  for (const [key, ways] of planLimitWays()) {
    if (!listed.has(key)) continue
    readLimitsThrough(ways).catch((error: unknown) =>
      console.warn(`Could not read the plan limits: ${errorMessage(error)}`),
    )
  }
}

/**
 * The window's hosts' accounts with plan limits, an account once however many hosts it is on.
 * Unidentified multi-host harnesses focus onto the active host in compact surfaces.
 */
function useAccountsWithLimits(focusHost?: string | null): AccountAgent[] {
  const shown = useShownHostAgents()
  const readings = usePlanReadings()
  const activeHost = useActiveHostId()
  const targetHost = focusHost !== undefined ? focusHost : activeHost
  return useMemo(() => {
    const withLimits = accountAgents(shown, readings).filter(
      (a) =>
        a.limits.length > 0 ||
        accountBalances(a.agent).length > 0 ||
        (a.agent.providers?.some((p) => (p.usage?.limits.length ?? 0) > 0) ?? false),
    )
    return focusUnidentifiedAccounts(withLimits, targetHost)
  }, [shown, readings, targetHost])
}

export interface ExternalPopoverSection {
  prefKey: string
  title: string
  inRing: boolean
  autoInRing: boolean
  cards: PlanCard[]
}

/**
 * Combines native subscription cards with external quota sources through global N-to-1
 * deduplication and per-source de-noise / main-ring opt-in rules.
 */
export function useReconciledPlanCards(
  now: number,
  focusHost?: string | null,
): {
  nativeCards: PlanCard[]
  ringCards: PlanCard[]
  externalSections: ExternalPopoverSection[]
} {
  const accounts = useAccountsWithLimits(focusHost)
  const windowHosts = useWindowHosts()
  const { byHost } = useHostsExternalQuotas(windowHosts)
  const ringSources = useExternalQuotasStore((s) => s.ringSources)

  return useMemo(() => {
    const rawNative = planCards(accounts, now)
    const emailByKey = new Map<string, string | null>()
    for (const acc of accounts) {
      emailByKey.set(acc.key, acc.agent.account?.email ?? null)
    }

    const nativeInputs: NativeDedupCardInput[] = rawNative.map((card) => ({
      key: card.key,
      harnessId: card.harnessId,
      name: card.name,
      email: card.account?.email ?? emailByKey.get(card.key) ?? null,
      accountId: card.account?.id,
      hostId: card.hostId,
      limits: card.limits,
      balances: card.balances,
      readAt: card.limits.length > 0 ? Math.max(...card.limits.map((l) => l.observedAt)) : null,
    }))

    const externalSources: HostExternalQuotaSource[] = []
    const externalCards: HostExternalQuotaCard[] = []
    for (const id of windowHosts) {
      const snap = byHost[externalQuotaHostKey(id)]?.snapshot
      if (!snap) continue
      for (const source of snap.sources) externalSources.push({ hostId: id, source })
      for (const card of snap.cards) externalCards.push({ hostId: id, card })
    }

    const reconciled = reconcileExternalQuotas({
      nativeCards: nativeInputs,
      externalSources,
      externalCards,
    })

    const nativeCards = rawNative.map((card) => {
      const overlay = reconciled.nativeOverlays.get(card.key)
      return overlay
        ? applyLimitsToPlanCard(
            card,
            overlay.limits,
            overlay.balances,
            now,
            overlay.inheritedRoutes,
          )
        : card
    })

    const hasNative = nativeCards.length > 0
    const externalSections: ExternalPopoverSection[] = []
    const includedExternalRingCards: PlanCard[] = []

    for (const group of reconciled.groups) {
      if (group.hiddenBecauseAllMerged || group.source.state === 'disabled') continue
      const prefKey = externalSourcePrefKey(group.hostId, group.source.sourceKey)
      const inRing = Boolean(ringSources[prefKey])
      const autoInRing = !hasNative

      const sectionCards = group.cards
        .map((entry) => externalPlanCard(entry, now))
        .filter((card): card is PlanCard => card !== null)
      if (sectionCards.length === 0) continue

      externalSections.push({
        prefKey,
        title: group.source.title,
        inRing,
        autoInRing,
        cards: sectionCards,
      })

      if (autoInRing || inRing) {
        const denoisedKeys = new Set(
          selectDenoisedExternalCards(group.cards.map((c) => c.card)).map(
            (c) => `${group.hostId ?? ''}\0${c.key}`,
          ),
        )
        for (const card of sectionCards) {
          if (denoisedKeys.has(card.key)) includedExternalRingCards.push(card)
        }
      }
    }

    const ringCards = hasNative
      ? [...nativeCards, ...includedExternalRingCards]
      : includedExternalRingCards

    return { nativeCards, ringCards, externalSections }
  }, [accounts, windowHosts, byHost, ringSources, now])
}
