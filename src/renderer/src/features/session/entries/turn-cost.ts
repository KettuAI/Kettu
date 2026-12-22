import { useTranslation } from 'react-i18next'
import type { AgentId, TurnUsage } from '@shared/thread'
import { isSubscriptionAccount, summarizeTurnUsage } from '@shared/turn-usage'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import { exactCount, exactTurnCost, tokens, turnCost } from '@renderer/lib/format'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'

export function formatDisplayedCost(amount: number, estimated: boolean, exact = false): string {
  const formatted = exact ? exactTurnCost(amount) : turnCost(amount)
  return estimated ? `~${formatted}` : formatted
}

/**
 * Resolves whether a turn's cost is an API-price estimate on a subscription account.
 * Prefers the flag recorded when the turn finished, falling back to the agent's current account
 * for legacy turns hydrated from the usage database.
 */
export function useTurnSubscription(
  usage: TurnUsage | null,
  agentId: AgentId | null,
  hostId: string | null,
): boolean {
  const inferred = useAgentsStore((state) => {
    if (!usage || usage.subscription !== undefined || !agentId) return undefined
    const status = agentsOn(state, hostId).byId[agentId]
    if (!status) return undefined
    return isSubscriptionAccount(agentId, status.account, status.limits)
  })
  return usage?.subscription ?? inferred ?? false
}

/** What a turn cost in short, or its tokens where no price is known; null when neither is. */
export function useTurnCost(
  usage: TurnUsage | null,
  agentId: AgentId | null,
  hostId: string | null,
): { text: string; title: string } | null {
  const { t } = useTranslation('session')
  const tokenUnit = useTokenUnit()
  const subscription = useTurnSubscription(usage, agentId, hostId)
  if (!usage || usage.models.length === 0) return null
  const { totalTokens } = summarizeTurnUsage(usage)
  if (totalTokens <= 0) return null
  if (usage.costUsd === null) {
    return {
      text: t('turnUsage.tokensShort', { tokens: tokens(totalTokens, tokenUnit) }),
      title: `${exactCount(totalTokens)} · ${t('turnUsage.noPrice')}`,
    }
  }
  return {
    text: formatDisplayedCost(usage.costUsd, subscription),
    title: subscription
      ? `${formatDisplayedCost(usage.costUsd, true, true)} · ${t('turnUsage.subscriptionNote')}`
      : formatDisplayedCost(usage.costUsd, false, true),
  }
}
