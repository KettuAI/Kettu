import type { AgentAccount } from '@shared/agent-host'

const MAX_PLAN = /^(.*\b)max(?:\s+(\d+x))?$/i
const MAX_TIER_NAMES: Record<string, string> = { '5x': 'Max', '10x': 'Ultra', '20x': 'Ultra' }

/**
 * A plan with its tier once. Claude's Max is named by its tier: 5x is "Max" and 10x is "Ultra",
 * and so is 20x, which older data still reports for it. A plan that already names its tier is
 * left as it is.
 */
export function joinPlanTier(plan: string, tier: string | undefined): string {
  const extra = tier?.trim().toLowerCase()
  const max = MAX_PLAN.exec(plan)
  const named = MAX_TIER_NAMES[max?.[2]?.toLowerCase() ?? extra ?? '']
  if (max && named) return `${max[1]}${named}`
  if (!extra || plan.toLowerCase().includes(extra) || /\bultra$/i.test(plan)) return plan
  return `${plan} ${tier!.trim()}`
}

/**
 * A subscription's plan for the badge. Claude Code and Codex name it "<brand> <plan>", such as
 * "Claude Max" or "ChatGPT Plus", and the agent's mark already shows the brand. Plan names that
 * lead with "Team " (such as Google Antigravity's "Team Standard" / "Team Premium") have no brand
 * prefix and are kept intact.
 */
export function planTier(account: AgentAccount | null): string | null {
  if (account?.kind !== 'account') return null
  const trimmed = account.label.trim()
  if (/^team\s+/i.test(trimmed)) return joinPlanTier(trimmed, account.tier)
  const plan = trimmed.split(/\s+/).slice(1).join(' ')
  if (!plan) return null
  return joinPlanTier(plan, account.tier)
}
