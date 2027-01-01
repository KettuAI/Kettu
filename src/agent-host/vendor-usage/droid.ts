// Factory Droid's plan usage, as Droid's /status asks `/api/billing/limits` (0.251.0): the
// standard 5-hour, weekly and monthly windows and the extra usage balance. Only a key in
// `FACTORY_API_KEY` is used; Droid's own sign-in is encrypted or in the system keychain.
// Follows Magpie, https://github.com/yetone/magpie/blob/3b643f3/internal/provider/factory_usage.go
// Copyright (c) 2026 yetone. MIT License.

import type { PlanLimit } from '@shared/agent-host'
import { readDroidSettings } from '../acp/droid-config'
import { t } from '../i18n'
import { balance, number, object, percentLimit, time, type VendorUsage } from './common'
import { askVendor, UsageReadError, variable, type SignInPlace } from './stored-sign-in'

const VENDOR = 'Factory Droid'

export const FACTORY_ORIGINS = ['https://api.factory.ai'] as const

const WINDOWS = [
  ['fiveHour', 'five_hour', '5-hour'],
  ['weekly', 'seven_day', 'Weekly'],
  ['monthly', 'monthly', 'Monthly'],
] as const

/** The standard windows and the extra usage balance; null when the reply has neither. */
export function parseFactoryLimits(value: unknown, now: number): VendorUsage | null {
  const root = object(value)
  if (!root) return null
  const standard = object(object(root.limits)?.standard)
  const limits: PlanLimit[] = []
  for (const [key, id, label] of WINDOWS) {
    const window = object(standard?.[key])
    const used = number(window?.usedPercent)
    if (used === null) continue
    limits.push(percentLimit(id, label, used, now, time(window?.windowEnd)))
  }
  const cents = number(root.extraUsageBalanceCents)
  const extra =
    cents !== null && (cents > 0 || root.extraUsageAllowed === true)
      ? [balance('Extra usage', cents / 100, 'USD')]
      : []
  if (limits.length === 0 && extra.length === 0) return null
  return { limits, balances: extra }
}

function isAuthoritativeEmptyFactoryLimits(value: unknown): boolean {
  const root = object(value)
  if (!root) return false
  if (!('limits' in root || 'extraUsageBalanceCents' in root || 'extraUsageAllowed' in root)) {
    return false
  }
  if ('extraUsageAllowed' in root && root.extraUsageAllowed != null) {
    if (typeof root.extraUsageAllowed !== 'boolean' || root.extraUsageAllowed) return false
  }
  if ('extraUsageBalanceCents' in root && root.extraUsageBalanceCents != null) {
    const cents = number(root.extraUsageBalanceCents)
    if (cents === null || cents > 0) return false
  }
  if ('limits' in root && root.limits != null) {
    const limitsObj = object(root.limits)
    if (!limitsObj) return false
    for (const [tierKey, tierVal] of Object.entries(limitsObj)) {
      if (tierVal == null) continue
      if (tierKey !== 'standard') return false
      const standard = object(tierVal)
      if (!standard) return false
      for (const windowVal of Object.values(standard)) {
        if (windowVal != null) return false
      }
    }
  }
  return true
}

async function hasConfiguredDroidCustomModels(place: SignInPlace): Promise<boolean> {
  const read = await readDroidSettings({
    env: place.env,
    home: place.home || undefined,
    platform: place.platform,
    chosen: place.chosenConfigDir ?? null,
  })
  return read.settings.customModels.length > 0
}

export async function readFactoryLimits(place: SignInPlace): Promise<VendorUsage> {
  const key = variable(place, 'FACTORY_API_KEY')
  if (!key) {
    if (!place.hasKnownPlan && (await hasConfiguredDroidCustomModels(place))) {
      return { limits: [], balances: [], authoritativeEmpty: true }
    }
    throw new UsageReadError(t('usageRead.noFactoryKey', { vendor: VENDOR }))
  }
  const reply = await askVendor(
    {
      vendor: VENDOR,
      origins: FACTORY_ORIGINS,
      url: `${FACTORY_ORIGINS[0]}/api/billing/limits`,
      headers: { authorization: `Bearer ${key}` },
    },
    place,
  )
  const usage = parseFactoryLimits(reply, place.now)
  if (!usage) {
    if (isAuthoritativeEmptyFactoryLimits(reply) && (await hasConfiguredDroidCustomModels(place))) {
      return { limits: [], balances: [], authoritativeEmpty: true, billingQueried: true }
    }
    throw new UsageReadError(t('usageRead.noPlanUsage', { vendor: VENDOR }))
  }
  return usage
}
