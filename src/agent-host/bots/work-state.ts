// What a Bot's record of its work takes from the session doing it, both for a change as it happens
// and for a look at the session later.

import type { SessionSummary } from '@shared/agent-host'
import { isQuotaLimitLastTurn, isValidContinueAt, limitLabel } from '@shared/at-limit'
import { lastTurnError, type BotRequest } from '@shared/bots'
import type { StopReason } from '@shared/thread'

/** Planned continuation timestamp (ms) when the last turn hit a plan limit and will continue. */
export function plannedLimitContinueAt(
  state:
    | {
        lastTurnReason?: StopReason | 'failed' | 'limit' | null
        lastTurnContinuesAt?: number | null
      }
    | null
    | undefined,
): number | null {
  if (state?.lastTurnReason !== 'limit' && state?.lastTurnReason !== 'failed') return null
  const at = state.lastTurnContinuesAt
  if (!isValidContinueAt(at)) return null
  return typeof at === 'number' && Number.isFinite(at) ? at : null
}

/** Records a work request as paused waiting for a planned plan-limit automatic continuation. */
export function markRequestWaitingLimit(
  request: BotRequest,
  continuesAt: number,
  lastTurnEndedAt: number | null | undefined,
  lastWorkTurnEndedAt: Map<string, number>,
): void {
  request.status = 'running'
  request.continuesAt = continuesAt
  request.error = null
  if (lastTurnEndedAt != null) lastWorkTurnEndedAt.set(request.id, lastTurnEndedAt)
}

export function workStateOf(summary: SessionSummary) {
  const continuesAt =
    isQuotaLimitLastTurn(summary.lastTurn) &&
    isValidContinueAt(summary.lastTurn.continuesAt) &&
    typeof summary.lastTurn.continuesAt === 'number' &&
    Number.isFinite(summary.lastTurn.continuesAt)
      ? summary.lastTurn.continuesAt
      : null
  return {
    status: summary.status,
    permissionCount: summary.permissionCount,
    error: lastTurnError(summary.lastTurn) ?? summary.error ?? null,
    lastTurnEndedAt: summary.lastTurn?.endedAt ?? null,
    lastTurnReason: summary.lastTurn?.reason ?? null,
    ...(continuesAt !== null ? { lastTurnContinuesAt: continuesAt } : {}),
    limitWindow: continuesAt ? limitLabel(summary.lastTurn?.limit?.label) : undefined,
    workPending: summary.workPending === true,
    outsideTurns: true as const,
    ...(summary.botDroppedCalls ? { droppedCalls: summary.botDroppedCalls } : {}),
  }
}
