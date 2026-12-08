import type { PlanLimit } from '@shared/agent-host'
import { number, object, percentLimit, time, type VendorUsage } from './common'

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

/** 解析 Mistral Vibe `_account/read` 响应，同时兼容 3.1.x snake_case 与 3.2.x camelCase 结构。 */
export function parseMistralAccount(value: unknown, now: number): VendorUsage | null {
  const body = object(value)
  const account = object(body?.account) ?? body
  const budget = object(account?.budget)
  const percent = number(budget?.usagePercentage ?? budget?.usage_percentage)
  if (!account || percent === null) return null
  const reset = time(budget?.resetAt ?? budget?.reset_at)
  const limits: PlanLimit[] = [percentLimit('monthly', 'Monthly', percent, now, reset)]
  const plan = object(account.plan)
  return {
    tier: nonEmpty(plan?.title) ?? nonEmpty(plan?.name),
    limits,
    balances: [],
  }
}
