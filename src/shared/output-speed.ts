// How fast the model writes in a session: one reading per request of the main thread. A request
// whose output streamed is timed from its first output to its end; one whose output did not show
// until it was whole, through a buffering proxy or an agent that reports only finished messages,
// is timed from when it was sent, waiting included, and shown as approximate.

/** Fewer output tokens than this say nothing about speed, such as a request that only calls a tool. */
export const SPEED_MIN_TOKENS = 50
/** Output that arrived in less time than this came at once, so it times nothing. */
export const SPEED_MIN_MS = 500
/**
 * Upper bound (ms) for a bursty streaming window that may reflect buffered delivery (for example,
 * a server or proxy holding tool-call JSON until the end of generation and flushing it at once).
 */
export const SPEED_BURST_MAX_MS = 1_000
/**
 * When a short streaming window (`< SPEED_BURST_MAX_MS`) was preceded by a wait longer than this
 * multiple of the stream duration, treat the window as buffered delivery and fall back to
 * end-to-end timing.
 */
export const SPEED_BURST_WAIT_RATIO = 3
/**
 * Secondary sanity ceiling (tok/s) for short streaming windows when wait ratio alone is unknown
 * or ambiguous but end-to-end duration is significantly longer than the stream window.
 */
export const SPEED_BURST_FALLBACK_TPS = 600
/** How many of the latest readings the session keeps, for their bars. */
export const SPEED_RECENT = 12

export interface SpeedTotals {
  tokens: number
  ms: number
  requests: number
  /** How many of them were timed from when they were sent. */
  approx: number
}

/** One request of the main thread, timed on the host. */
export interface SpeedSample {
  /** Output tokens, thinking included. */
  tokens: number
  /** From its first output to its end, or from when it was sent when `approx`. */
  ms: number
  /** Timed from when it was sent, since its output did not show as it was written. */
  approx: boolean
  /** From when it was sent to its first output; null when that is not known. */
  firstTokenMs: number | null
}

export interface SpeedReading {
  rate: number
  approx: boolean
}

export interface OutputSpeed {
  last: SpeedSample
  /** The latest readings, oldest first, at most `SPEED_RECENT`. */
  recent: SpeedReading[]
  /** The readings of the turn that started at `since`, the session's `turnStartedAt`. */
  turn: SpeedTotals & { since: number | null }
  session: SpeedTotals
}

export interface DisplaySpeed {
  rate: number
  approx: boolean
  scope: 'turn' | 'last'
  requests: number
}

export function tokensPerSecond(tokens: number, ms: number): number {
  return ms > 0 ? (tokens * 1000) / ms : 0
}

/**
 * Builds a speed sample from either host-measured or stream-observed durations, filtering short
 * buffered bursts where most time was spent waiting before a sub-second flush.
 */
export function buildSpeedSample(params: {
  tokens: number
  streamMs: number | null
  firstTokenMs: number | null
  totalMs: number | null
}): SpeedSample | null {
  const { tokens, streamMs, firstTokenMs, totalMs } = params
  const safeFirstTokenMs =
    firstTokenMs !== null && Number.isFinite(firstTokenMs) && firstTokenMs >= 0
      ? firstTokenMs
      : null
  const safeTotalMs =
    totalMs !== null && Number.isFinite(totalMs) && totalMs >= 0
      ? totalMs
      : streamMs !== null && safeFirstTokenMs !== null
        ? safeFirstTokenMs + streamMs
        : null

  if (streamMs !== null && Number.isFinite(streamMs) && streamMs >= SPEED_MIN_MS) {
    const waitDominated =
      streamMs < SPEED_BURST_MAX_MS &&
      ((safeFirstTokenMs !== null && safeFirstTokenMs > streamMs * SPEED_BURST_WAIT_RATIO) ||
        (safeTotalMs !== null &&
          safeTotalMs > streamMs * SPEED_BURST_WAIT_RATIO &&
          tokensPerSecond(tokens, streamMs) > SPEED_BURST_FALLBACK_TPS))
    if (waitDominated && safeTotalMs !== null && safeTotalMs >= streamMs) {
      return {
        tokens,
        ms: safeTotalMs,
        approx: true,
        firstTokenMs: safeFirstTokenMs,
      }
    }
    return {
      tokens,
      ms: streamMs,
      approx: false,
      firstTokenMs: safeFirstTokenMs,
    }
  }
  if (safeTotalMs === null) return null
  return { tokens, ms: safeTotalMs, approx: true, firstTokenMs: null }
}

/**
 * A request timed both ways where it can be: from its first output when its output streamed over
 * at least `SPEED_MIN_MS` (and was not a short buffered burst), else from when it was sent. Null
 * when neither can be timed.
 */
export function timeRequest(
  tokens: number,
  sentAt: number | null,
  firstOutputAt: number | null,
  endedAt: number,
): SpeedSample | null {
  const streamMs =
    firstOutputAt !== null && endedAt >= firstOutputAt ? endedAt - firstOutputAt : null
  const firstTokenMs =
    sentAt !== null && firstOutputAt !== null && sentAt <= firstOutputAt
      ? firstOutputAt - sentAt
      : null
  const totalMs = sentAt !== null && sentAt <= endedAt ? endedAt - sentAt : null
  return buildSpeedSample({ tokens, streamMs, firstTokenMs, totalMs })
}

/**
 * Primary speed reading for the composer tray and popover headline: uses the weighted turn average
 * when the current turn has counted requests (smoothing step-to-step jitter), falling back to the
 * latest sample.
 */
export function displaySpeed(speed: OutputSpeed): DisplaySpeed {
  if (speed.turn.requests > 0 && speed.turn.ms > 0) {
    return {
      rate: tokensPerSecond(speed.turn.tokens, speed.turn.ms),
      approx: speed.turn.approx === speed.turn.requests,
      scope: 'turn',
      requests: speed.turn.requests,
    }
  }
  return {
    rate: tokensPerSecond(speed.last.tokens, speed.last.ms),
    approx: speed.last.approx,
    scope: 'last',
    requests: 1,
  }
}

/**
 * End-to-end throughput (output tokens divided by waiting + streaming time) for a streamed sample
 * whose first-token wait is known. Returns null for already-approximate samples whose `ms` already
 * includes waiting time.
 */
export function endToEndSpeed(sample: SpeedSample): number | null {
  if (sample.approx || sample.firstTokenMs === null || sample.firstTokenMs <= 0) return null
  return tokensPerSecond(sample.tokens, sample.ms + sample.firstTokenMs)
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
  const rate = Math.round(tokensPerSecond(sample.tokens, sample.ms) * 10) / 10
  // 仅当 turnSince 非空且与前序统计相同时才归入同一回合，避免 null === null 误合并无关回合。
  const sameTurn =
    previous !== null &&
    previous !== undefined &&
    turnSince !== null &&
    previous.turn.since === turnSince
  const turn = sameTurn ? previous.turn : { since: turnSince, ...EMPTY }
  return {
    last: sample,
    recent: [...(previous?.recent ?? []), { rate, approx: sample.approx }].slice(-SPEED_RECENT),
    turn: add(turn, sample),
    session: add(previous?.session ?? EMPTY, sample),
  }
}

const EMPTY: SpeedTotals = { tokens: 0, ms: 0, requests: 0, approx: 0 }

function add<T extends SpeedTotals>(totals: T, sample: SpeedSample): T {
  return {
    ...totals,
    tokens: totals.tokens + sample.tokens,
    ms: totals.ms + sample.ms,
    requests: totals.requests + 1,
    approx: totals.approx + (sample.approx ? 1 : 0),
  }
}
