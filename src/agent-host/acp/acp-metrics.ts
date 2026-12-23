// Generic output-speed and last-request metrics tracker for ACP harnesses that do not have a
// dedicated transcript metrics reader (i.e. all ACP harnesses other than Antigravity).
//
// Captures per-step counts when an agent reports them mid-turn (e.g. Qwen Code's `_meta.usage` on
// `agent_message_chunk`, or Goose's `_goose/unstable/session/update` `message_usage`), and falls
// back to the turn-end `PromptResult.tokens` summary when an agent only reports totals at the end
// of the prompt.

import type { LastRequest } from '@shared/model-requests'
import { addSpeedSample, latestTime, timeRequest, type SpeedSample } from '@shared/output-speed'
import type { TokenTotals } from '@shared/thread'
import type { SessionTarget } from '../connection'

export interface AcpMetricsHost {
  target(sessionId: string): Pick<SessionTarget, 'context' | 'apply'> | undefined
  now?: () => number
}

interface SessionTiming {
  sentAt: number | null
  firstOutputAt: number | null
  firstToolAt: number | null
  openTools: Set<string>
  nextSentAt: number | null
  hadTools: boolean
  /** Whether the step showed its thinking. */
  thought: boolean
  stepRecorded: boolean
  /** The latest call the agent timed itself, to tell a repeated report of it from a new call. */
  lastCall: SpeedSample | null
}

function generatedTokens(tokens: TokenTotals): number {
  // Some ACP agents report thought tokens separately from output while others fold them into
  // output; include thought only when output + thought still fits within total.
  const thought = tokens.thought ?? 0
  if (thought <= 0) return tokens.output
  const nonOutput = tokens.input + (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0)
  return tokens.total >= nonOutput + tokens.output + thought
    ? tokens.output + thought
    : tokens.output
}

/**
 * The thinking a step counted ahead of its first output. Unknown once it showed some, since agents
 * send either the thinking itself or a summary that comes after it.
 */
function hiddenTokens(tokens: TokenTotals, thought: boolean): number | null {
  return thought ? null : tokens.thought
}

/**
 * Tracks stream timing and token counts for generic ACP sessions so all ACP harnesses receive
 * filtered output speed and cumulative prompt cache hit metrics whenever they report tokens.
 */
export class AcpMetrics {
  private readonly states = new Map<string, SessionTiming>()
  private readonly now: () => number

  constructor(private readonly host: AcpMetricsHost) {
    this.now = host.now ?? Date.now
  }

  private stateOf(sessionId: string): SessionTiming {
    let state = this.states.get(sessionId)
    if (!state) {
      state = {
        sentAt: null,
        firstOutputAt: null,
        firstToolAt: null,
        openTools: new Set(),
        nextSentAt: null,
        hadTools: false,
        thought: false,
        stepRecorded: false,
        lastCall: null,
      }
      this.states.set(sessionId, state)
    }
    return state
  }

  /** Marks the start of a new prompt turn. */
  onPromptStart(sessionId: string): void {
    const state = this.stateOf(sessionId)
    state.sentAt = this.now()
    state.firstOutputAt = null
    state.firstToolAt = null
    state.openTools.clear()
    state.nextSentAt = null
    state.hadTools = false
    state.thought = false
    state.stepRecorded = false
  }

  /** Records arrival of an assistant text or thought chunk. */
  onOutput(sessionId: string, thought: boolean): void {
    const state = this.states.get(sessionId)
    if (!state) return
    if (thought) state.thought = true
    const now = this.now()
    if (state.firstOutputAt === null && state.firstToolAt === null && state.nextSentAt !== null) {
      state.sentAt = state.nextSentAt
      state.nextSentAt = null
    }
    state.firstOutputAt ??= now
  }

  /** Tracks tool-call lifecycle so tool execution time is separated from model generation. */
  onToolState(sessionId: string, toolCallId: string, done: boolean): void {
    const state = this.states.get(sessionId)
    if (!state) return
    const now = this.now()
    state.hadTools = true
    if (!done) {
      if (state.firstToolAt === null) state.firstToolAt = now
      state.openTools.add(toolCallId)
    } else {
      state.openTools.delete(toolCallId)
      if (state.openTools.size === 0) {
        state.nextSentAt = now
      }
    }
  }

  /** Records a single model step reported mid-turn (e.g. Qwen chunk usage or Goose message_usage). */
  onStepTokens(sessionId: string, tokens: TokenTotals): void {
    const state = this.states.get(sessionId)
    if (!state) return
    const now = this.now()
    const endedAt = state.firstToolAt ?? now
    // A call may show before its arguments are written, so its start does not time the last token.
    const hidden = state.firstToolAt === null ? hiddenTokens(tokens, state.thought) : null
    this.emitMetrics(sessionId, tokens, state.sentAt, state.firstOutputAt, endedAt, false, hidden)
    state.stepRecorded = true
    state.sentAt = state.nextSentAt ?? now
    state.firstOutputAt = null
    state.firstToolAt = null
    state.nextSentAt = null
    state.thought = false
  }

  /** Whether the model call running now showed its thinking. */
  showedThought(sessionId: string): boolean {
    return this.states.get(sessionId)?.thought ?? false
  }

  /**
   * Records a model call the agent timed itself (CodeBuddy's `model_calls`). The agent may report
   * the same call again when its context changes, which counts once.
   */
  onTimedCall(sessionId: string, call: SpeedSample): void {
    const state = this.states.get(sessionId)
    const ctx = this.host.target(sessionId)?.context()
    if (!state || !ctx || ctx.replaying || ctx.cancelling) return
    const last = state.lastCall
    if (
      last?.tokens === call.tokens &&
      last.ms === call.ms &&
      last.firstTokenMs === call.firstTokenMs
    ) {
      return
    }
    state.lastCall = call
    state.thought = false
    state.stepRecorded = true
    const { speed: previous, turnStartedAt } = ctx.thread.session
    const speed = addSpeedSample(previous, call, turnStartedAt)
    if (!speed) return
    this.host.target(sessionId)?.apply({
      patches: [{ op: 'session.update', changes: { speed } }],
      effects: [],
    })
  }

  /**
   * Finalizes turn-level metrics when a prompt completes. If per-step metrics were already recorded
   * during the turn, or the turn was cancelled, nothing extra is emitted.
   */
  onPromptEnd(sessionId: string, stopReason: string, tokens: TokenTotals | null): void {
    const state = this.states.get(sessionId)
    if (!state) return
    if (stopReason === 'end_turn' && !state.stepRecorded && tokens) {
      const now = this.now()
      // A turn-end total over a turn that ran tools spans their run time too, which cannot be
      // told apart from the model's, so it keeps the request's counts but gives no speed.
      this.emitMetrics(
        sessionId,
        tokens,
        state.sentAt,
        state.firstOutputAt,
        now,
        true,
        hiddenTokens(tokens, state.thought),
        !state.hadTools,
      )
    }
    state.sentAt = null
    state.firstOutputAt = null
    state.firstToolAt = null
    state.openTools.clear()
    state.nextSentAt = null
    state.hadTools = false
    state.thought = false
    state.stepRecorded = false
  }

  forget(sessionId: string): void {
    this.states.delete(sessionId)
  }

  stop(): void {
    this.states.clear()
  }

  private emitMetrics(
    sessionId: string,
    tokens: TokenTotals,
    rawSentAt: number | null,
    firstOutputAt: number | null,
    endedAt: number,
    isTurnSummary: boolean,
    hidden: number | null,
    timed = true,
  ): void {
    const target = this.host.target(sessionId)
    if (!target) return
    const ctx = target.context()
    if (!ctx || ctx.replaying || ctx.cancelling || !ctx.thread?.session) return
    const session = ctx.thread.session
    const sentAt = latestTime(rawSentAt, session.turnStartedAt)
    const output = generatedTokens(tokens)
    const sample =
      timed && output > 0 ? timeRequest(output, sentAt, firstOutputAt, endedAt, hidden) : null
    const speed = sample && addSpeedSample(session.speed, sample, session.turnStartedAt)
    const hasUsefulRequest =
      tokens.input > 0 || (tokens.cacheRead !== null && tokens.cacheRead > 0) || output > 0
    const lastRequest: LastRequest | undefined = hasUsefulRequest
      ? {
          at: sentAt ?? endedAt,
          input: tokens.input,
          cacheRead: tokens.cacheRead,
          cacheWrite: tokens.cacheWrite,
          output,
          ms: sentAt !== null && endedAt >= sentAt ? endedAt - sentAt : null,
        }
      : undefined
    // If a turn-end summary carries neither speed nor cache/input counts, leave session untouched.
    if (
      !speed &&
      (!lastRequest || (isTurnSummary && lastRequest.cacheRead === null && output === 0))
    ) {
      return
    }
    target.apply({
      patches: [
        {
          op: 'session.update',
          changes: {
            ...(speed ? { speed } : {}),
            ...(lastRequest ? { lastRequest } : {}),
          },
        },
      ],
      effects: [],
    })
  }
}
