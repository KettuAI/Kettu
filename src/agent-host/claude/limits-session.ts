// Tracks which open Claude Code session most recently received an API response so `readLimits`
// queries the process holding the freshest cached rate-limit headers.

import type { PlanLimit } from '@shared/agent-host'
import { withLimitsResponseAt } from '../session-updates'
import { SYNTHETIC_MODEL } from './mapper'
import type { AssistantMessage, Query, ResultMessage, SdkMessage, StreamEvent } from './sdk'

export interface LimitsSessionCandidate {
  query: Query | null
  stale: boolean
  quiet: boolean
  options: { providerLaunch?: unknown }
}

/** Whether an incoming SDK message came from a live API response on that CLI process. */
export function isApiResponseMessage(message: SdkMessage): boolean {
  if (message.type === 'rate_limit_event') return true
  if (message.type === 'assistant') {
    return (message as AssistantMessage).message.model !== SYNTHETIC_MODEL
  }
  if (message.type === 'stream_event') {
    const event = (message as StreamEvent).event
    return event.type === 'message_start' && event.message?.model !== SYNTHETIC_MODEL
  }
  if (message.type === 'result') {
    const result = message as ResultMessage
    return !result.is_error || Boolean(result.usage || result.modelUsage)
  }
  return false
}

/**
 * Selects the open non-provider session with the most recent API response (`get_usage` with
 * `skipBehaviors: true` returns in-memory headers cached by that specific CLI process).
 */
export class LimitsSessionTracker {
  private seq = 0
  private readonly lastResponse = new WeakMap<object, { seq: number; at: number }>()

  note(session: object, message: SdkMessage, at = Date.now()): void {
    if (isApiResponseMessage(message)) this.lastResponse.set(session, { seq: ++this.seq, at })
  }

  pick<T extends LimitsSessionCandidate>(sessions: Iterable<T>): T | undefined {
    let best: T | undefined
    let bestSeq = -1
    for (const session of sessions) {
      if (!session.query || session.stale || session.quiet || session.options.providerLaunch) {
        continue
      }
      const seq = this.lastResponse.get(session)?.seq ?? 0
      if (!best || seq > bestSeq) {
        best = session
        bestSeq = seq
      }
    }
    return best
  }

  /**
   * Tags polled limits with the API response time behind them:
   * - For an open session, the timestamp of its last observed live API response (or null if none).
   * - For a freshly spawned temporary session (`open === undefined`), `now`: a new CLI process
   *   holds no stale in-memory headers from earlier turns (CLI 2.1.356 returns `rate_limits: null`
   *   without a network fetch, so any populated limits from a temporary process come from a fresh
   *   request made during this read).
   */
  tagLimits(open: object | undefined, limits: PlanLimit[], now = Date.now()): PlanLimit[] {
    const at = open ? (this.lastResponse.get(open)?.at ?? null) : now
    return withLimitsResponseAt(limits, at)
  }
}
