// Whether what a session reports of the plan limits is about its agent's account.

import { ACCOUNT_CHANGED_REASON } from './constants'
import type { Live } from './live'

/**
 * A session on a model provider reports the provider's limits, and one kept through an account
 * switch by the turn it runs, until it is released, those of the account before.
 */
export function tellsOwnPlan(live: Live): boolean {
  return !live.record.provider && live.releaseAfterIdle !== ACCOUNT_CHANGED_REASON
}
