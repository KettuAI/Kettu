// What a session reports of the plan limits, told to its agent when it is about its account.

import type { AgentManager } from '../agents'
import type { MapperEffect } from '../session-updates'
import { ACCOUNT_CHANGED_REASON } from './constants'
import type { Live } from './live'

type PlanEffect = Extract<MapperEffect, { kind: 'limit' | 'limits-allowed' | 'extra-usage' }>

/**
 * A session on a model provider reports the provider's limits, and one kept through an account
 * switch by the turn it runs, until it is released, those of the account before.
 */
export function tellOwnPlan(
  agents: Pick<AgentManager, 'setLimit' | 'allowLimits' | 'setExtraUsage'>,
  live: Live,
  effect: PlanEffect,
): void {
  if (live.record.provider || live.releaseAfterIdle === ACCOUNT_CHANGED_REASON) return
  const { agentId } = live.record
  if (effect.kind === 'limit') agents.setLimit(agentId, effect.limit)
  else if (effect.kind === 'limits-allowed') agents.allowLimits(agentId)
  else agents.setExtraUsage(agentId, effect.inUse)
}
