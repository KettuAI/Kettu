// An account's plan limits as the fields a theme's template reads, the same wherever they are drawn.

import type { TFunction } from 'i18next'
import type { PlanLimit, ProviderBalance } from '@shared/agent-host'
import { selectActiveModelLimit } from '@shared/plan-limits'
import type { ComponentData } from '@shared/theme-components/catalog'
import { METER } from '@renderer/features/session/composer/context-reading'
import {
  groupPlanLimits,
  isPlanLimitStale,
  type PlanLimitGroup,
  type PlanLimitItem,
} from '@renderer/features/session/composer/plan-limit-groups'
import { planReset, usageTone } from '@renderer/features/sidebar/plan-usage'
import { known } from '@renderer/features/theme-components/data'
import {
  balanceLabel,
  calendarDate,
  limitLabel,
  limitShort,
  monthDayTime,
  planAmount,
  planBalance,
  windowLabel,
} from '@renderer/lib/format'
import { shownPercent, type LimitView } from '@renderer/lib/plan-limit'
import type { CardResets } from '@renderer/lib/plan-readings'

type Data = ComponentData<'usage.limits'>
type WindowData = Data['windows'][number]
type T = TFunction<['usage', 'composer', 'common']>

/** What a place knows of a limit besides its reading. */
export interface LimitFacts {
  label?: string | null
  status?: string | null
  passed?: number | null
  forecast?: string | null
  /** How full it is, where the place colors it by a rule of its own. */
  level?: WindowData['level']
}

const unitText = (unit: string, t: T): string =>
  unit === 'credits'
    ? t('usage:limits.units.credits')
    : unit === 'requests'
      ? t('usage:limits.units.premiumRequests')
      : unit

export function limitWindow(
  limit: PlanLimit,
  now: number,
  view: LimitView,
  t: T,
  facts: LimitFacts = {},
): WindowData {
  // A window whose reset has passed since it was read holds nothing of what it said.
  const stale = isPlanLimitStale(limit, now)
  const used = stale ? 0 : Math.min(100, Math.max(0, Math.round(limit.usedPercent ?? 0)))
  const resetsAt = !stale && limit.resetsAt && limit.resetsAt > now ? limit.resetsAt : null
  const { amount } = limit
  return {
    id: limit.window,
    label: facts.label ?? limitLabel(limit),
    short: limitShort(limit),
    used,
    left: 100 - used,
    shown: shownPercent(used, view),
    level: facts.level ?? (stale ? 'ok' : METER[usageTone(limit)]),
    reached: !stale && limit.state === 'reached',
    ...known({
      resetsIn: resetsAt && Math.round((resetsAt - now) / 1000),
      resetsAt,
      status: facts.status ?? (resetsAt ? planReset(resetsAt, now) : null),
      amount:
        amount && planAmount(amount.used, amount.total, amount.unit, unitText(amount.unit, t)),
      passed: facts.passed,
      forecast: facts.forecast,
    }),
  }
}

/** A limit's name under its group's heading, without what the heading says. */
function nameInGroup({ limit, parts, labelMode }: PlanLimitItem): string {
  if (labelMode === 'scope' && parts.scope) return parts.scope
  if (labelMode === 'window' && parts.kind) {
    return windowLabel({ kind: parts.kind, count: parts.count, scope: null })
  }
  return limitLabel(limit)
}

function groupName(group: PlanLimitGroup, t: T): string | null {
  if (group.kind === 'solo') return null
  if (group.kind === 'group') return group.title
  if (group.kind === 'all') return t('composer:usage.limits.allModels')
  if (group.windowKind === 'seven_day') return t('composer:usage.limits.modelWeekly')
  return group.windowKind
    ? t('composer:usage.limits.modelWindow', {
        window: windowLabel({ kind: group.windowKind, count: null, scope: null }),
      })
    : null
}

export function limitWindows(
  limits: readonly PlanLimit[],
  holding: readonly PlanLimit[] | undefined,
  now: number,
  view: LimitView,
  t: T,
  factsOf: (limit: PlanLimit) => LimitFacts = () => ({}),
  named?: PlanLimit,
): Pick<Data, 'windows' | 'groups' | 'tightest'> {
  const read = limits.filter((limit) => limit.usedPercent !== null)
  const draw = (limit: PlanLimit) => limitWindow(limit, now, view, t, factsOf(limit))
  const tightest =
    named ??
    selectActiveModelLimit(read, now) ??
    read.toSorted((a, b) => b.usedPercent! - a.usedPercent!)[0]
  return {
    windows: read.map(draw),
    groups: groupPlanLimits(read, holding).map((group) => ({
      id: group.id,
      ...known({ name: groupName(group, t) }),
      current: group.current,
      windows: group.items.map((item) => {
        const facts = factsOf(item.limit)
        return limitWindow(item.limit, now, view, t, {
          ...facts,
          label: facts.label ?? nameInGroup(item),
        })
      }),
    })),
    ...known({ tightest: tightest && draw(tightest) }),
  }
}

/** Limits that only say how much is left, which stand with the balances. */
export const remainingOnly = (limits: readonly PlanLimit[], t: T): Data['balances'] =>
  limits.flatMap((limit) => {
    const { amount } = limit
    if (limit.usedPercent !== null || !amount) return []
    const left = Math.max(0, amount.total > 0 ? amount.total - amount.used : amount.used)
    return [
      {
        label: limitLabel(limit),
        value: planBalance(left, amount.unit, unitText(amount.unit, t)),
        empty: left <= 0,
      },
    ]
  })

export const balancesData = (
  balances: readonly ProviderBalance[],
  now: number,
  t: T,
): Data['balances'] =>
  balances.map((balance) => ({
    label: balanceLabel(balance.label),
    value: planBalance(balance.amount, balance.currency, unitText(balance.currency, t)),
    ...known({
      note: balance.expiresAt
        ? t(balance.expiresAt <= now ? 'usage:limits.expiredOn' : 'usage:limits.expiresOn', {
            date: calendarDate(balance.expiresAt),
          })
        : null,
    }),
    empty: balance.amount <= 0,
  }))

export const resetsData = (resets: CardResets, t: T): NonNullable<Data['resets']> => ({
  count: resets.count,
  label: t('usage:resets.count', { count: resets.count }),
  until: (resets.each ?? []).map(({ until }) =>
    until === null
      ? t('usage:resets.never')
      : t('usage:resets.until', { time: monthDayTime(until) }),
  ),
})
