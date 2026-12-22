// The plan windows under way of the one account the usage statistics are narrowed to, which the
// toolbar offers as ranges, and what keeps a chosen one current as windows reset and start.

import { useLayoutEffect, useMemo } from 'react'
import type { TFunction } from 'i18next'
import type { PlanLimit } from '@shared/agent-host'
import { windowParts } from '@shared/plan-limits'
import { currentQuotaWindow, windowLength } from '@shared/plan-quota'
import type { AgentId } from '@shared/thread'
import { limitLength, limitShortScope } from '@renderer/lib/format'
import {
  awaitUsageWindow,
  forgetAwaitedWindow,
  moveUsageAccount,
  setUsageFilters,
  useUsageStore,
  type UsageAccountChip,
} from '@renderer/stores/usage'
import { isSingleAgentFilter, type AgentFilter, type WindowChoice } from './model'
import type { UsageCard } from './plan-cards'
import type { PlanQuotaState, QuotaCardModel } from './use-plan-quota'

/** A plan window under way, as a range to choose. */
export interface QuotaRange {
  choice: WindowChoice
  limit: PlanLimit
  /** Its start was worked out from the calendar, not reported or of a fixed length. */
  estimated: boolean
}

export interface QuotaAccount {
  card: UsageCard
  ranges: QuotaRange[]
  /**
   * The other accounts one of its places is used with, as an OpenCode with several providers has.
   * Usage is recorded by agent, so theirs cannot be told from its own.
   */
  sharedWith: string[]
}

/** The card's limit as a range; null unless its window is under way. */
export function quotaRange(card: string, limit: PlanLimit, now: number): QuotaRange | null {
  const span = currentQuotaWindow(limit, now)
  if (!span) return null
  const { startsAt, resetsAt, estimated } = span
  return {
    choice: { kind: 'window', card, window: limit.window, startsAt, resetsAt },
    limit,
    estimated,
  }
}

/**
 * The card of the one account the filter keeps: the one it was opened from, else the only one an
 * agent stands for. An agent with usage on a computer where it is on another account stands for
 * more than one.
 */
function accountCard(
  cards: readonly QuotaCardModel[],
  agent: AgentFilter,
  chip: UsageAccountChip | null,
  used: Readonly<Record<string, readonly AgentId[]>>,
): QuotaCardModel | null {
  if (chip) return cards.find((model) => model.key === chip.card) ?? null
  if (!isSingleAgentFilter(agent)) return null
  const own = cards.filter((model) => model.card.places.some((place) => place.agentId === agent))
  const [model] = own
  if (!model || own.length > 1) return null
  const elsewhere = Object.entries(used).some(
    ([hostId, ids]) =>
      ids.includes(agent) &&
      !model.card.places.some(
        (place) => (place.hostId ?? '') === hostId && place.agentId === agent,
      ),
  )
  return elsewhere ? null : model
}

/** The names of the other cards that count an agent on a computer the card counts too. */
function sharedWith(cards: readonly QuotaCardModel[], { card }: QuotaCardModel): string[] {
  const names = cards
    .filter(
      (other) =>
        other.key !== card.key &&
        other.card.places.some((place) =>
          card.places.some((own) => own.hostId === place.hostId && own.agentId === place.agentId),
        ),
    )
    .map((other) => other.name)
  return [...new Set(names)]
}

/** The account the statistics are narrowed to, with its windows, each pool's shortest first. */
export function useQuotaAccount(
  quota: PlanQuotaState,
  used: Readonly<Record<string, readonly AgentId[]>>,
): QuotaAccount | null {
  const agent = useUsageStore((s) => s.filters.agent)
  const chip = useUsageStore((s) => s.accountChip)
  const { cards, now } = quota
  return useMemo(() => {
    const model = accountCard(cards, agent, chip, used)
    if (!model) return null
    const length = (limit: PlanLimit) => windowLength(limit) ?? 0
    const ranges = model.groups.flatMap((group) =>
      group.items
        .map((item) => item.ring.limit)
        .sort((a, b) => length(a) - length(b))
        .flatMap((limit) => quotaRange(model.key, limit, now) ?? []),
    )
    return { card: model.card, ranges, sharedWith: sharedWith(cards, model) }
  }, [cards, agent, chip, used, now])
}

/** Keeps the account opened from a card counted wherever the card says it is signed in. */
export function useFollowAccountPlaces(account: QuotaAccount | null): void {
  const chipCard = useUsageStore((s) => s.accountChip?.card)
  useLayoutEffect(() => {
    if (account && account.card.key === chipCard) moveUsageAccount(account.card.places)
  }, [account, chipCard])
}

/** Two readings of one window may differ by the vendor's rounding. */
const SAME_WINDOW = 60_000

/**
 * Keeps a chosen plan window current: moves on to the account's next one when it resets, or to a
 * range of days until that starts, and back once it has.
 */
export function useFollowQuotaWindow(account: QuotaAccount | null): void {
  const range = useUsageStore((s) => s.filters.range)
  const awaited = useUsageStore((s) => s.awaitedWindow)
  useLayoutEffect(() => {
    const chosen = range.kind === 'window' ? range : awaited
    if (!chosen) return
    const next =
      account?.card.key === chosen.card
        ? account.ranges.find((item) => item.choice.window === chosen.window)?.choice
        : undefined
    if (next) {
      const moved = Math.abs(next.resetsAt - chosen.resetsAt) >= SAME_WINDOW
      if (range.kind !== 'window' || moved) setUsageFilters({ range: next })
    } else if (range.kind === 'window') {
      awaitUsageWindow(range)
    } else if (account?.card.key !== chosen.card) {
      forgetAwaitedWindow()
    }
  }, [account, range, awaited])
}

/** The model pool a window is for, or the provider of an agent that has several; null for all. */
export function quotaPool(
  card: Pick<UsageCard, 'harnessId' | 'plan'>,
  limit: Pick<PlanLimit, 'window' | 'label'>,
): string | null {
  return limitShortScope(limit) ?? (card.harnessId === 'opencode' ? card.plan : null)
}

/** A window's name as a range: "5h window", with its pool before it when it is for one. */
export function quotaRangeName(
  limit: Pick<PlanLimit, 'window' | 'label'>,
  t: TFunction<'usage'>,
): string {
  const { kind, count } = windowParts(limit)
  const pool = limitShortScope(limit)
  const name =
    kind === 'five_hour' || kind === 'daily' || kind === 'seven_day' || kind === 'monthly'
      ? t(`window.names.${kind}`)
      : kind === 'annual'
        ? t('window.names.annual')
        : kind === 'minutes' || kind === 'hours' || kind === 'days'
          ? t(`window.names.${kind}`, { count: count ?? 0 })
          : t('window.names.other', { window: limitLength(limit) })
  return pool ? `${pool} · ${name}` : name
}
