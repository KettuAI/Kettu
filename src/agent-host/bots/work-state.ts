// What a Bot's record of its work takes from the session doing it, both for a change as it happens
// and for a look at the session later.

import type { SessionSummary } from '@shared/agent-host'
import { lastTurnError } from '@shared/bots'

export function workStateOf(summary: SessionSummary) {
  return {
    status: summary.status,
    permissionCount: summary.permissionCount,
    error: lastTurnError(summary.lastTurn) ?? summary.error ?? null,
    lastTurnEndedAt: summary.lastTurn?.endedAt ?? null,
    lastTurnReason: summary.lastTurn?.reason ?? null,
    workPending: summary.workPending === true,
    outsideTurns: true as const,
    ...(summary.botDroppedCalls ? { droppedCalls: summary.botDroppedCalls } : {}),
  }
}
