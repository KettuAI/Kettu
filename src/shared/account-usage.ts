// What an account uses of its plan, in the words and levels every place that shows it shares.

import type { AccountPlan, AccountStatus, AccountUsage } from './account'
import { limitLevel, type LimitLevel } from './plan-limits'

/** How a plan without a device limit writes it. */
export const UNLIMITED = '∞'

/** The share of a plan's limit in use, as a percentage; 0 when there is no limit. */
export function usageShare(used: number, limit: number | null): number {
  if (limit === null) return 0
  return limit > 0 ? (used / limit) * 100 : used > 0 ? 100 : 0
}

export function usageLevel(used: number, limit: number | null): LimitLevel {
  if (limit === null) return 'ok'
  return limitLevel({
    usedPercent: usageShare(used, limit),
    state: used >= limit && limit > 0 ? 'reached' : 'ok',
  })
}

export interface UsageValue {
  used: string
  limit: string
  level: LimitLevel
}

export function deviceValue(plan: AccountPlan, usage: AccountUsage): UsageValue {
  return {
    used: String(usage.devices),
    limit: plan.maxDevices === null ? UNLIMITED : String(plan.maxDevices),
    level: usageLevel(usage.devices, plan.maxDevices),
  }
}

/** `size` writes a byte count in the app's language. */
export function storageValue(
  plan: AccountPlan,
  usage: AccountUsage,
  size: (bytes: number) => string,
): UsageValue {
  return {
    used: size(usage.storageBytes),
    limit: size(plan.storageBytes),
    level: usageLevel(usage.storageBytes, plan.storageBytes),
  }
}

/** The account's values for a glance; each is null until it is read. */
export function accountValues(
  status: Pick<Extract<AccountStatus, { state: 'signed-in' }>, 'plan' | 'usage' | 'points'>,
  size: (bytes: number) => string,
): { devices: UsageValue | null; storage: UsageValue | null; points: number | null } {
  const { plan, usage, points } = status
  return {
    devices: plan && usage ? deviceValue(plan, usage) : null,
    storage: plan && usage ? storageValue(plan, usage, size) : null,
    points,
  }
}

export function isPaidPlan(plan: AccountPlan): boolean {
  return plan.id !== 'free'
}
