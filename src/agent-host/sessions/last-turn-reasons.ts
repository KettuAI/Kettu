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
