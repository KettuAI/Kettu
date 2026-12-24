import type { LastTurn } from '@shared/agent-host'

export const LAST_TURN_REASONS: ReadonlySet<unknown> = new Set<LastTurn['reason']>([
  'end_turn',
  'max_tokens',
  'max_turn_requests',
  'refusal',
  'cancelled',
  'failed',
  'limit',
])

/** Whether a session's latest turn is another than the one its worktree is cleaned up after. */
export function turnIsLater(
  last: LastTurn | undefined,
  after: { turnEndedAt?: number; workEndedAt?: number },
): boolean {
  if (after.turnEndedAt !== undefined && last && last.endedAt !== after.turnEndedAt) return true
  if (after.workEndedAt === undefined || !last) return false
  // Work is ended before its session is stopped, so what counts is when the turn started.
  return last.endedAt - (last.workedMs ?? 0) > after.workEndedAt
}
