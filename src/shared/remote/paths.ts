// Ranking the paths a device has to a host: its direct addresses and the relay.
// Each path's round trip is the median of its last few samples, pings on open connections and
// handshakes on candidates; composite scoring compresses latency inside a sweet spot, adds jitter,
// server load penalty, and fixed-step failure penalties, prefers direct paths when close, and moves
// only to a clearly better path or off a failing one.

/** Samples a path's round trip is the median of. */
export const PATH_SAMPLES = 5

/** Latency threshold (ms) below which raw RTT differences are compressed by SWEET_SPOT_SLOPE. */
export const SWEET_SPOT_RTT_MS = 150

/** Slope applied to RTT values within SWEET_SPOT_RTT_MS. */
export const SWEET_SPOT_SLOPE = 0.35

/** Jitter (maxSample - median) threshold in ms above which jitter penalty starts. */
export const JITTER_THRESHOLD_MS = 80

/** Multiplier applied to jitter above JITTER_THRESHOLD_MS. */
export const JITTER_WEIGHT = 0.5

/** Maximum jitter penalty in ms added to a path's score. */
export const MAX_JITTER_PENALTY_MS = 300

/** How long a failure counts toward recent failure penalty and repeated-failure detection. */
export const FAILURE_WINDOW_MS = 10 * 60_000

/** Maximum failure escalation steps (1 -> 120, 2 -> 240, 3+ -> 480). */
export const MAX_FAILURE_DOUBLINGS = 3

/** Base additive penalty in ms for the first recent failure. */
export const FAILURE_BASE_PENALTY_MS = 120

/** Immediate cooldown after a single failure so reconnects avoid the path that just dropped. */
export const RECENT_DROP_COOLDOWN_MS = 90_000

/** Extended cooldown after >= 2 failures within FAILURE_WINDOW_MS. */
export const REPEATED_FAILURE_COOLDOWN_MS = 15 * 60_000

/** A path without a relay ranks first while its score is within this factor of a relay's. */
export const NO_RELAY_MARGIN = 1.2

/**
 * Minimum raw RTT advantage (ms) a relay must hold over a clean P2P path before keeping the relay.
 * Absorbs 1 ms clock quantization and V8/OS scheduling noise at sub-20 ms latencies (e.g. 2 ms vs 4 ms).
 */
export const MIN_RELAY_ADVANTAGE_MS = 10

/**
 * Maximum raw RTT slack (ms) a P2P path may add over a healthy, unloaded relay while still winning
 * via NO_RELAY_MARGIN. Prevents high-RTT relays (e.g. 150 ms) from being replaced by noticeably
 * slower cross-border P2P links (e.g. 185 ms).
 */
export const MAX_P2P_RTT_OVERHEAD_MS = 15

/** Cooldown before automatically re-probing a P2P route that measured slower than the active relay. */
export const SLOWER_P2P_RECHECK_MS = 5 * 60_000

/** A device moves when the best path's score is at most this share of the current one's. */
export const MOVE_RATIO = 0.7

/** Minimum composite score improvement required before moving between healthy paths. */
export const MIN_MOVE_GAIN = 25

/** A ping on the current path over this many times its median makes the device compare again. */
export const SLOW_RATIO = 2

/**
 * The least time from one comparison to the next that a slow ping asks for: about twelve idle
 * pings, so the next comparison goes by a median of fresh samples.
 */
export const SLOW_COMPARE_GAP_MS = 2 * 60_000

/** How long a candidate path has to finish its handshake. */
export const PROBE_TIMEOUT_MS = 4_000

/** Compresses latency differences inside the 150 ms sweet spot, leaving higher RTT linear. */
export function effectiveRtt(ms: number): number {
  const clamped = Math.max(0, ms)
  if (clamped <= SWEET_SPOT_RTT_MS) return clamped * SWEET_SPOT_SLOPE
  return SWEET_SPOT_RTT_MS * SWEET_SPOT_SLOPE + (clamped - SWEET_SPOT_RTT_MS)
}

/** Fixed-step failure penalty: 0 -> 0, 1 -> 120, 2 -> 240, 3+ -> 480. */
export function failurePenalty(failures: number): number {
  if (failures <= 0) return 0
  return FAILURE_BASE_PENALTY_MS * 2 ** (Math.min(MAX_FAILURE_DOUBLINGS, failures) - 1)
}

/** Jitter penalty from a path's recent RTT samples: half of (max - median - 80), capped at 300. */
export function jitterPenalty(samples: readonly number[]): number {
  if (samples.length === 0) return 0
  const sorted = [...samples].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  const median = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
  const maxSample = sorted[sorted.length - 1]!
  const jitter = Math.max(0, maxSample - median)
  return jitter > JITTER_THRESHOLD_MS
    ? Math.min(MAX_JITTER_PENALTY_MS, (jitter - JITTER_THRESHOLD_MS) * JITTER_WEIGHT)
    : 0
}

/** A path as ranking knows it: its key, whether it goes through a relay, and optional load penalty. */
export interface PathRef {
  key: string
  relay: boolean
  /** Optional server-reported load penalty in ms for relay paths (default 0). */
  penaltyMs?: number
}

/** The round trips and failures of each path, by key. */
export class PathTimes {
  private readonly samples = new Map<string, number[]>()
  private readonly failures = new Map<string, number[]>()
  private readonly repeatedCooldownUntil = new Map<string, number>()

  constructor(private readonly now: () => number = Date.now) {}

  /** A round trip measured on `key`; true when it is over SLOW_RATIO times the median before it. */
  sample(key: string, ms: number): boolean {
    if (!Number.isFinite(ms) || ms < 0) return false
    const before = this.rtt(key)
    const kept = this.samples.get(key) ?? []
    kept.push(ms)
    if (kept.length > PATH_SAMPLES) kept.shift()
    this.samples.set(key, kept)
    return before !== null && ms > before * SLOW_RATIO
  }

  /** The path failed or timed out. */
  failed(key: string): void {
    const now = this.now()
    const kept = this.retainedFailures(key, now)
    kept.push(now)
    this.failures.set(key, kept)
    const windowStart = now - FAILURE_WINDOW_MS
    let inWindow = 0
    for (const at of kept) {
      if (at >= windowStart) inWindow++
    }
    if (inWindow >= 2) {
      this.repeatedCooldownUntil.set(key, now + REPEATED_FAILURE_COOLDOWN_MS)
    }
  }

  /** Clears historical RTT samples for `key` (e.g. when probing a brand-new P2P peer connection). */
  clearSamples(key: string): void {
    this.samples.delete(key)
  }

  /** Clears recorded failures and cooldowns for `key` (e.g. on an explicit manual Retry P2P). */
  clearFailures(key: string): void {
    this.failures.delete(key)
    this.repeatedCooldownUntil.delete(key)
  }

  /** The median of the path's samples, or null before the first. */
  rtt(key: string): number | null {
    const kept = this.samples.get(key)
    if (!kept || kept.length === 0) return null
    const sorted = [...kept].sort((a, b) => a - b)
    const mid = sorted.length >> 1
    return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
  }

  /** Jitter penalty derived from recent RTT samples on `key`. */
  jitterPenalty(key: string): number {
    const kept = this.samples.get(key)
    if (!kept || kept.length === 0) return 0
    return jitterPenalty(kept)
  }

  /** Number of failures on `key` within FAILURE_WINDOW_MS (10 min). */
  recentFailureCount(key: string): number {
    const now = this.now()
    const kept = this.retainedFailures(key, now)
    const since = now - FAILURE_WINDOW_MS
    let count = 0
    for (const at of kept) {
      if (at >= since) count++
    }
    return count
  }

  /** True when >= 2 failures within FAILURE_WINDOW_MS triggered an active 15-minute cooldown. */
  isRepeatedFailureCoolingDown(key: string): boolean {
    const now = this.now()
    const until = this.repeatedCooldownUntil.get(key)
    if (until === undefined) return false
    if (now < until) return true
    this.repeatedCooldownUntil.delete(key)
    return false
  }

  /**
   * True when `key` should be deprioritized on reconnect: within 90s of its last failure, or
   * within 15m of a repeated failure (>= 2 failures within 10m).
   */
  isCoolingDown(key: string): boolean {
    const now = this.now()
    if (this.isRepeatedFailureCoolingDown(key)) return true
    const kept = this.retainedFailures(key, now)
    if (kept.length === 0) return false
    const last = kept[kept.length - 1]!
    return now - last < RECENT_DROP_COOLDOWN_MS
  }

  /** Composite stability score of `path`, or null before its first sample. Lower is better. */
  score(path: PathRef): number | null {
    const rtt = this.rtt(path.key)
    if (rtt === null) return null
    const base =
      effectiveRtt(rtt) +
      this.jitterPenalty(path.key) +
      failurePenalty(this.recentFailureCount(path.key))
    if (path.relay) {
      const loadPenalty =
        typeof path.penaltyMs === 'number' && Number.isFinite(path.penaltyMs) && path.penaltyMs > 0
          ? path.penaltyMs
          : 0
      return base + loadPenalty
    }
    return base / NO_RELAY_MARGIN
  }

  private retainedFailures(key: string, now: number): number[] {
    const since = now - REPEATED_FAILURE_COOLDOWN_MS
    const existing = this.failures.get(key)
    if (!existing || existing.length === 0) return []
    const kept = existing.filter((at) => at >= since)
    if (kept.length === 0) this.failures.delete(key)
    else if (kept.length !== existing.length) this.failures.set(key, kept)
    return kept
  }
}

/**
 * When a device compares its paths: once at the soonest time asked, however often it is asked
 * meanwhile. Each comparison opens a handshake on every other path, so where round trips jitter a
 * slow ping waits until SLOW_COMPARE_GAP_MS after the last comparison; nothing else is held back.
 */
export class CompareTimer {
  private timer: ReturnType<typeof setTimeout> | null = null
  private at = 0
  private last: number | null = null

  constructor(private readonly compare: () => void) {}

  /** Compares after `delay` ms, or sooner when already asked to. */
  soon(delay: number): void {
    const at = Date.now() + delay
    if (this.timer && this.at <= at) return
    if (this.timer) clearTimeout(this.timer)
    this.at = at
    this.timer = setTimeout(() => {
      this.timer = null
      this.compare()
    }, delay)
  }

  /** A ping came back far slower than before. */
  slow(): void {
    const last = this.last
    this.soon(last === null ? 0 : Math.max(0, last + SLOW_COMPARE_GAP_MS - Date.now()))
  }

  /** A comparison opens its handshakes now, whatever asked for it. */
  started(): void {
    this.last = Date.now()
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }
}

/** The paths best first; those whose score is unknown last, in the order given. */
export function rankPaths<T extends PathRef>(paths: readonly T[], times: PathTimes): T[] {
  return paths
    .map((path, order) => ({ path, order, score: times.score(path) }))
    .sort((a, b) => {
      if (a.score !== null && b.score !== null && a.score !== b.score) return a.score - b.score
      if (a.score === null && b.score !== null) return 1
      if (a.score !== null && b.score === null) return -1
      return a.order - b.order
    })
    .map(({ path }) => path)
}

/** Whether to move from `current` to `best`: off a failing path, or to one clearly better by score. */
export function shouldMove(
  current: PathRef,
  best: PathRef,
  times: PathTimes,
  failing: boolean,
): boolean {
  if (best.key === current.key) return false
  if (failing) return true
  const fromScore = times.score(current)
  const toScore = times.score(best)
  if (toScore === null) return false
  if (fromScore === null) return true
  return toScore <= fromScore * MOVE_RATIO && fromScore - toScore >= MIN_MOVE_GAIN
}

/**
 * Pure RTT comparison helper evaluating whether a healthy P2P route (`p2pRtt` ms) should be
 * preferred over an eligible relay (`relayRtt` ms, with optional `relayPenaltyMs` load penalty).
 */
export function shouldPreferP2pRtt(p2pRtt: number, relayRtt: number, relayPenaltyMs = 0): boolean {
  if (p2pRtt <= relayRtt + MIN_RELAY_ADVANTAGE_MS) return true
  const p2pScore = effectiveRtt(p2pRtt)
  const relayScore = (effectiveRtt(relayRtt) + Math.max(0, relayPenaltyMs)) * NO_RELAY_MARGIN
  if (p2pScore > relayScore) return false
  if (relayPenaltyMs <= 0 && p2pRtt > relayRtt + MAX_P2P_RTT_OVERHEAD_MS) return false
  return true
}

/**
 * Evaluates whether a newly probed `'p2p'` path should take over from `currentRelay` based on
 * measured end-to-end RTT, jitter, failure history, and server load penalty.
 */
export function shouldPreferP2p(
  currentRelay: PathRef,
  times: PathTimes,
): { prefer: boolean; p2pRtt: number | null; relayRtt: number | null } {
  const p2pRtt = times.rtt('p2p')
  const relayRtt = times.rtt(currentRelay.key)
  const p2pScore = times.score({ key: 'p2p', relay: false })
  if (p2pScore === null) return { prefer: false, p2pRtt, relayRtt }
  const relayScore = times.score(currentRelay)
  if (relayScore === null) return { prefer: true, p2pRtt, relayRtt }

  // Within the 10 ms scheduling noise floor (and without P2P jitter/failures), prefer direct P2P.
  const p2pClean = times.jitterPenalty('p2p') === 0 && times.recentFailureCount('p2p') === 0
  if (
    p2pClean &&
    p2pRtt !== null &&
    relayRtt !== null &&
    p2pRtt <= relayRtt + MIN_RELAY_ADVANTAGE_MS
  ) {
    return { prefer: true, p2pRtt, relayRtt }
  }
  if (p2pScore > relayScore) return { prefer: false, p2pRtt, relayRtt }

  const relayHealthy =
    times.recentFailureCount(currentRelay.key) === 0 &&
    !(typeof currentRelay.penaltyMs === 'number' && currentRelay.penaltyMs > 0)
  if (
    relayHealthy &&
    p2pRtt !== null &&
    relayRtt !== null &&
    p2pRtt > relayRtt + MAX_P2P_RTT_OVERHEAD_MS
  ) {
    return { prefer: false, p2pRtt, relayRtt }
  }
  return { prefer: true, p2pRtt, relayRtt }
}
