// How fast the model answers in a session: one reading per request of the main thread, its output
// tokens (thinking included) over the time from when it was sent to its last token. The wait for
// the first token is part of that time, so every agent, model and proxy is read the same way:
// hidden thinking, a buffering proxy or an agent that reports only finished messages cannot make
// a request look faster than it was.

/** Fewer output tokens than this say nothing about speed, such as a request that only calls a tool. */
export const SPEED_MIN_TOKENS = 50
/** A request shorter than this from sending to its end times nothing. */
export const SPEED_MIN_MS = 500
/** How many of the latest readings the session keeps, for their bars. */
export const SPEED_RECENT = 12
/**
 * What the readings mean. Speed kept under an earlier meaning (which timed streamed output from its
 * first token and the rest from sending) is not averaged with these readings but starts over.
 */
export const SPEED_BASIS = 'overall'

export interface SpeedTotals {
  tokens: number
  ms: number
  requests: number
  /** Readings timed under the earlier meaning; always 0 for `overall` speed, kept for old clients. */
  approx: number
}

/** One request of the main thread. */
export interface SpeedSample {
  /** Output tokens, thinking included. */
  tokens: number
  /** From when the request was sent to its last token. */
  ms: number
  /** Always false for `overall` speed; kept for old clients. */
  approx: boolean
  /** From when it was sent to its first output; null when that is not known. */
  firstTokenMs: number | null
}

export interface SpeedReading {
  rate: number
  /** Always false for `overall` speed; kept for old clients. */
  approx: boolean
  /** The request's output tokens; absent from speed kept before it was recorded. */
  tokens?: number
}

export interface OutputSpeed {
  /** `overall` for readings timed from sending; absent from speed kept under the earlier meaning. */
  basis?: typeof SPEED_BASIS
  last: SpeedSample
  /** The latest readings, oldest first, at most `SPEED_RECENT`. */
  recent: SpeedReading[]
  /** The readings of the turn that started at `since`, the session's `turnStartedAt`. */
  turn: SpeedTotals & { since: number | null }
  session: SpeedTotals
}

export interface DisplaySpeed {
  rate: number
  /** True only for speed kept under the earlier meaning with every reading timed from sending. */
  approx: boolean
  scope: 'turn' | 'last'
  requests: number
}

export function tokensPerSecond(tokens: number, ms: number): number {
  return ms > 0 ? (tokens * 1000) / ms : 0
}

/**
 * A request timed on the host from when it was sent to its end, with its first output when that is
 * known. Null when its start is unknown, since a reading timed from anywhere else would not mean
 * the same as the others.
 */
export function timeRequest(
  tokens: number,
  sentAt: number | null,
  firstOutputAt: number | null,
  endedAt: number,
): SpeedSample | null {
  if (sentAt === null || !Number.isFinite(sentAt) || endedAt < sentAt) return null
  const firstTokenMs =
    firstOutputAt !== null && firstOutputAt >= sentAt && firstOutputAt <= endedAt
      ? firstOutputAt - sentAt
      : null
  return { tokens, ms: endedAt - sentAt, approx: false, firstTokenMs }
}

/**
 * A request the agent timed itself, from its wait for the first token and its streaming after it.
 * Null when either is missing, since the streaming alone leaves out the thinking before it.
 */
export function agentTimedRequest(
  tokens: number,
  firstTokenMs: number | null,
  streamMs: number | null,
): SpeedSample | null {
  if (firstTokenMs === null || streamMs === null) return null
  if (!Number.isFinite(firstTokenMs) || !Number.isFinite(streamMs)) return null
  if (firstTokenMs < 0 || streamMs < 0) return null
  return { tokens, ms: firstTokenMs + streamMs, approx: false, firstTokenMs }
}

/**
 * The speed the composer tray and the popover's headline show: the turn's time-weighted average
 * once the turn has a reading, which smooths step-to-step jitter, else the latest request's.
 */
export function displaySpeed(speed: OutputSpeed): DisplaySpeed {
  if (speed.turn.requests > 0 && speed.turn.ms > 0) {
    return {
      rate: tokensPerSecond(speed.turn.tokens, speed.turn.ms),
      approx: speed.basis !== SPEED_BASIS && speed.turn.approx === speed.turn.requests,
      scope: 'turn',
      requests: speed.turn.requests,
    }
  }
  return {
    rate: tokensPerSecond(speed.last.tokens, speed.last.ms),
    approx: speed.basis !== SPEED_BASIS && speed.last.approx,
    scope: 'last',
    requests: 1,
  }
}

/** The later of two times, either of which may be unknown. */
export function latestTime(a: number | null, b: number | null): number | null {
  return a === null ? b : b === null ? a : Math.max(a, b)
}

/** The speed with one more request read, or null when the request does not count. */
export function addSpeedSample(
  previous: OutputSpeed | null | undefined,
  sample: SpeedSample,
  turnSince: number | null,
): OutputSpeed | null {
  if (sample.tokens < SPEED_MIN_TOKENS || sample.ms < SPEED_MIN_MS) return null
  // Readings of the earlier meaning are not averaged with these.
  const kept = previous?.basis === SPEED_BASIS ? previous : null
  const rate = Math.round(tokensPerSecond(sample.tokens, sample.ms) * 10) / 10
  // Only a known, equal turn start joins the turn so far; two unknown starts are not the same turn.
  const sameTurn = kept !== null && turnSince !== null && kept.turn.since === turnSince
  const turn = sameTurn ? kept.turn : { since: turnSince, ...EMPTY }
  return {
    basis: SPEED_BASIS,
    last: sample,
    recent: [...(kept?.recent ?? []), { rate, approx: false, tokens: sample.tokens }].slice(
      -SPEED_RECENT,
    ),
    turn: add(turn, sample),
    session: add(kept?.session ?? EMPTY, sample),
  }
}

const EMPTY: SpeedTotals = { tokens: 0, ms: 0, requests: 0, approx: 0 }

function add<T extends SpeedTotals>(totals: T, sample: SpeedSample): T {
  return {
    ...totals,
    tokens: totals.tokens + sample.tokens,
    ms: totals.ms + sample.ms,
    requests: totals.requests + 1,
    approx: totals.approx,
  }
}
