// Generic output-speed and last-request metrics tracker for ACP harnesses that do not have a
// dedicated transcript metrics reader (i.e. all ACP harnesses other than Antigravity).
//
// Captures per-step counts when an agent reports them mid-turn (e.g. Qwen Code's `_meta.usage` on
// `agent_message_chunk`, or Goose's `_goose/unstable/session/update` `message_usage`), and falls
// back to the turn-end `PromptResult.tokens` summary when an agent only reports totals at the end
// of the prompt. An agent that keeps its own record of each request (OMP) is read from that record
// first. A turn that ran tools and that nothing timed shows no speed, not an earlier turn's.

import type { LastRequest } from '@shared/model-requests'
import {
  addSpeedSample,
  latestTime,
  timeRequest,
  type OutputSpeed,
  type SpeedSample,
} from '@shared/output-speed'
import { patchTurnCache } from '@shared/prompt-cache'
import type { SessionView, TokenTotals } from '@shared/thread'
import type { SessionTarget } from '../connection'

/** A model request an agent recorded itself. */
export interface LoggedRequest {
  sample: SpeedSample
  request: LastRequest
}

/** An agent's own record of its model requests, for one that reports only a turn's total. */
export interface RequestLog {
  /**
   * The requests completed since `since` that no read gave yet, oldest first; null when the
   * session has no record.
   */
  read(sessionId: string, cwd: string, since: number): Promise<LoggedRequest[] | null>
  forget(sessionId: string): void
}

export interface AcpMetricsHost {
  target(sessionId: string): Pick<SessionTarget, 'context' | 'apply'> | undefined
  now?: () => number
  log?: RequestLog
}

/** The waits before looking again for a turn's last request, which may still be being written. */
const LOG_RETRIES_MS = [80, 160] as const

interface Turn {
  /** When its prompt went out. */
  since: number
  /** Whether a request of it was counted or timed on its own. */
  recorded: boolean
  /** Whether a read of the log waits to start, which takes in what is written until then. */
  reading: boolean
  /** Whether the session had no log when it was last looked for. */
  unlogged: boolean
}

/** What a turn's end has to work with, since the next turn may start before the log is read. */
interface TurnEnd {
  stopReason: string
  tokens: TokenTotals | null
  sentAt: number | null
  firstOutputAt: number | null
  endedAt: number
  thought: boolean
  hadTools: boolean
  turn: Turn | null
  turnSince: number | null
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
  turn: Turn | null
  /** Whether the agent has counted or timed single requests in this session. */
  timesRequests: boolean
  /** The latest call the agent timed itself, to tell a repeated report of it from a new call. */
  lastCall: SpeedSample | null
  /** The speed a turn nothing timed took off, whose averages the next reading goes on from. */
  held: OutputSpeed | null
  /** Whether the session turned out to have no log, as when the agent keeps it elsewhere. */
  logless: boolean
  /** Reads of the log and the turn ends that wait for them, in order. */
  chain: Promise<void>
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

function interrupted({ stopReason }: TurnEnd): boolean {
  return stopReason === 'cancelled' || stopReason === 'error'
}

/**
 * The latest request, with the turn's cache totals when the turn already ended: the session would
 * count it in no turn then.
 */
function requestChanges(
  session: SessionView,
  lastRequest: LastRequest,
  turnSince: number | null,
): Partial<SessionView> {
  if (session.turnStartedAt === turnSince) return { lastRequest }
  const turnCache = patchTurnCache(session.turnCache, lastRequest, turnSince)
  return { lastRequest, turnCache: turnCache === undefined ? session.turnCache : turnCache }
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
        turn: null,
        timesRequests: false,
        lastCall: null,
        held: null,
        logless: false,
        chain: Promise.resolve(),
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
    state.turn = { since: state.sentAt, recorded: false, reading: false, unlogged: false }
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
      this.readDuringTurn(sessionId, state)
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
    this.recorded(state)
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
    this.recorded(state)
    const { speed: previous, turnStartedAt } = ctx.thread.session
    const speed = addSpeedSample(previous ?? state.held, call, turnStartedAt)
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
    const end: TurnEnd = {
      stopReason,
      tokens,
      sentAt: state.sentAt,
      firstOutputAt: state.firstOutputAt,
      endedAt: this.now(),
      thought: state.thought,
      hadTools: state.hadTools,
      turn: state.turn,
      turnSince: this.turnSince(sessionId),
    }
    state.sentAt = null
    state.firstOutputAt = null
    state.firstToolAt = null
    state.openTools.clear()
    state.nextSentAt = null
    state.hadTools = false
    state.thought = false
    state.turn = null
    if (!this.host.log || state.logless) {
      this.finish(sessionId, state, end)
      return
    }
    this.enqueue(sessionId, state, async () => {
      if (end.turn && !interrupted(end)) await this.readAtEnd(sessionId, state, end, end.turn)
      if (this.states.get(sessionId) === state) this.finish(sessionId, state, end)
    })
  }

  forget(sessionId: string): void {
    this.states.delete(sessionId)
    this.host.log?.forget(sessionId)
  }

  stop(): void {
    for (const sessionId of [...this.states.keys()]) this.forget(sessionId)
  }

  private recorded(state: SessionTiming): void {
    state.timesRequests = true
    if (state.turn) state.turn.recorded = true
  }

  private turnSince(sessionId: string): number | null {
    return this.host.target(sessionId)?.context().thread?.session?.turnStartedAt ?? null
  }

  /** What is left to show of a turn once each request it recorded was taken in. */
  private finish(sessionId: string, state: SessionTiming, end: TurnEnd): void {
    if (end.turn?.recorded) return
    if (end.stopReason === 'end_turn' && end.tokens) {
      // A turn-end total over a turn that ran tools spans their run time too, which cannot be
      // told apart from the model's, so it keeps the request's counts but gives no speed.
      this.emitMetrics(
        sessionId,
        end.tokens,
        end.sentAt,
        end.firstOutputAt,
        end.endedAt,
        true,
        hiddenTokens(end.tokens, end.thought),
        !end.hadTools,
        end.turnSince,
      )
    }
    // An agent that times its requests may be stopped before it reports the turn's first.
    if (end.hadTools && !(interrupted(end) && state.timesRequests)) this.hideSpeed(sessionId, state)
  }

  /** Takes off a speed that says nothing of the latest turn. */
  private hideSpeed(sessionId: string, state: SessionTiming): void {
    const target = this.host.target(sessionId)
    const ctx = target?.context()
    const speed = ctx?.thread?.session?.speed
    if (!target || !speed || ctx.replaying) return
    state.held = speed
    target.apply({
      patches: [{ op: 'session.update', changes: { speed: null } }],
      effects: [],
    })
  }

  private enqueue(sessionId: string, state: SessionTiming, work: () => Promise<void>): void {
    state.chain = state.chain
      .then(() => (this.states.get(sessionId) === state ? work() : undefined))
      .catch(() => {})
  }

  /** Reads what the agent recorded once a tool ends, so a long turn shows its speed as it runs. */
  private readDuringTurn(sessionId: string, state: SessionTiming): void {
    const { turn } = state
    if (!this.host.log || !turn || turn.reading || turn.unlogged || state.logless) return
    const turnSince = this.turnSince(sessionId)
    turn.reading = true
    this.enqueue(sessionId, state, async () => {
      turn.reading = false
      if ((await this.readLog(sessionId, state, turn, turnSince)) === null) turn.unlogged = true
    })
  }

  private async readAtEnd(
    sessionId: string,
    state: SessionTiming,
    end: TurnEnd,
    turn: Turn,
  ): Promise<void> {
    for (const wait of [0, ...LOG_RETRIES_MS]) {
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
      if (this.states.get(sessionId) !== state) return
      const read = await this.readLog(sessionId, state, turn, end.turnSince)
      if (read === null) {
        // A turn that called no model, such as a command's, may come before the log's first line.
        if (end.tokens && end.tokens.output > 0) state.logless = true
        return
      }
      if (read > 0) return
    }
    // The session may go on in another file, which the next turn looks for.
    if (!turn.recorded) this.host.log?.forget(sessionId)
  }

  /** Takes in the requests recorded since the last read: how many, or null without a log. */
  private async readLog(
    sessionId: string,
    state: SessionTiming,
    turn: Turn,
    turnSince: number | null,
  ): Promise<number | null> {
    const cwd = this.host.target(sessionId)?.context().thread.session.projectPath
    if (!this.host.log || cwd === undefined) return null
    const requests = await this.host.log.read(sessionId, cwd, turn.since)
    if (!requests || this.states.get(sessionId) !== state) return requests && 0
    for (const { sample, request } of requests) {
      const target = this.host.target(sessionId)
      const ctx = target?.context()
      if (!target || !ctx || ctx.replaying || ctx.cancelling) break
      // Not `recorded()`: the session may be in its next turn by now.
      state.timesRequests = true
      turn.recorded = true
      const { session } = ctx.thread
      const speed = addSpeedSample(session.speed ?? state.held, sample, turnSince)
      target.apply({
        patches: [
          {
            op: 'session.update',
            changes: {
              ...(speed ? { speed } : {}),
              ...requestChanges(session, request, turnSince),
            },
          },
        ],
        effects: [],
      })
    }
    return requests.length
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
    /** The turn's start for a turn that ended, which the session no longer has. */
    endedTurn?: number | null,
  ): void {
    const target = this.host.target(sessionId)
    if (!target) return
    const ctx = target.context()
    if (!ctx || ctx.replaying || ctx.cancelling || !ctx.thread?.session) return
    const session = ctx.thread.session
    const turnSince = endedTurn === undefined ? session.turnStartedAt : endedTurn
    const sentAt = latestTime(rawSentAt, turnSince)
    const output = generatedTokens(tokens)
    const sample =
      timed && output > 0 ? timeRequest(output, sentAt, firstOutputAt, endedAt, hidden) : null
    const previous = session.speed ?? this.states.get(sessionId)?.held
    const speed = sample && addSpeedSample(previous, sample, turnSince)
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
            ...(lastRequest ? requestChanges(session, lastRequest, turnSince) : {}),
          },
        },
      ],
      effects: [],
    })
  }
}
