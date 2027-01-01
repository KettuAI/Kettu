import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CompareTimer,
  FAILURE_BASE_PENALTY_MS,
  FAILURE_WINDOW_MS,
  JITTER_THRESHOLD_MS,
  JITTER_WEIGHT,
  MAX_JITTER_PENALTY_MS,
  MIN_MOVE_GAIN,
  NO_RELAY_MARGIN,
  PathTimes,
  RECENT_DROP_COOLDOWN_MS,
  REPEATED_FAILURE_COOLDOWN_MS,
  SLOW_COMPARE_GAP_MS,
  SWEET_SPOT_RTT_MS,
  SWEET_SPOT_SLOPE,
  effectiveRtt,
  failurePenalty,
  jitterPenalty,
  rankPaths,
  shouldMove,
  shouldPreferP2p,
  type PathRef,
} from './paths'

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

/** A timer whose comparisons open their handshakes as soon as they run, as a device's do. */
function timer(): { compares: CompareTimer; runs: () => number } {
  let runs = 0
  const compares: CompareTimer = new CompareTimer(() => {
    runs++
    compares.started()
  })
  return { compares, runs: () => runs }
}

describe('composite stability scoring and cooldown math', () => {
  it('compresses RTT inside the 150ms sweet spot and stays linear above it', () => {
    expect(SWEET_SPOT_RTT_MS).toBe(150)
    expect(SWEET_SPOT_SLOPE).toBe(0.35)
    expect(effectiveRtt(0)).toBe(0)
    expect(effectiveRtt(35)).toBeCloseTo(12.25, 6)
    expect(effectiveRtt(100)).toBeCloseTo(35, 6)
    expect(effectiveRtt(150)).toBeCloseTo(52.5, 6)
    expect(effectiveRtt(151)).toBeCloseTo(53.5, 6)
    expect(effectiveRtt(250)).toBeCloseTo(152.5, 6)
  })

  it('computes jitter penalty above 80ms and caps it at 300ms', () => {
    expect(JITTER_THRESHOLD_MS).toBe(80)
    expect(JITTER_WEIGHT).toBe(0.5)
    expect(MAX_JITTER_PENALTY_MS).toBe(300)
    expect(jitterPenalty([])).toBe(0)
    expect(jitterPenalty([40])).toBe(0)
    expect(jitterPenalty([20, 30, 30, 40, 110])).toBe(0)
    expect(jitterPenalty([20, 30, 30, 40, 190])).toBeCloseTo(40, 6)
    expect(jitterPenalty([20, 20, 20, 20, 900])).toBe(300)
  })

  it('applies fixed-step failure penalties capped at 3 doublings', () => {
    expect(FAILURE_BASE_PENALTY_MS).toBe(120)
    expect(failurePenalty(0)).toBe(0)
    expect(failurePenalty(1)).toBe(120)
    expect(failurePenalty(2)).toBe(240)
    expect(failurePenalty(3)).toBe(480)
    expect(failurePenalty(4)).toBe(480)
    expect(failurePenalty(10)).toBe(480)
  })

  it('tracks single-drop 90s cooldown and repeated-failure 15m cooldown accurately', () => {
    let clock = 1_000_000
    const times = new PathTimes(() => clock)

    expect(times.recentFailureCount('relay sh')).toBe(0)
    expect(times.isCoolingDown('relay sh')).toBe(false)
    expect(times.isRepeatedFailureCoolingDown('relay sh')).toBe(false)

    // First failure triggers 90s immediate cooldown but not repeated-failure cooldown.
    times.failed('relay sh')
    expect(times.recentFailureCount('relay sh')).toBe(1)
    expect(times.isCoolingDown('relay sh')).toBe(true)
    expect(times.isRepeatedFailureCoolingDown('relay sh')).toBe(false)

    clock += RECENT_DROP_COOLDOWN_MS - 1
    expect(times.isCoolingDown('relay sh')).toBe(true)

    clock += 1
    expect(times.isCoolingDown('relay sh')).toBe(false)
    expect(times.recentFailureCount('relay sh')).toBe(1)

    // Second failure 8 minutes after first (within 10m window) starts a full 15m cooldown.
    clock = 1_000_000 + 8 * 60_000
    times.failed('relay sh')
    expect(times.recentFailureCount('relay sh')).toBe(2)
    expect(times.isCoolingDown('relay sh')).toBe(true)
    expect(times.isRepeatedFailureCoolingDown('relay sh')).toBe(true)

    // 12 minutes after second failure (20m after first): recentFailureCount aged out, but
    // the 15-minute repeated-failure cooldown is still active.
    clock += 12 * 60_000
    expect(times.recentFailureCount('relay sh')).toBe(0)
    expect(times.isRepeatedFailureCoolingDown('relay sh')).toBe(true)
    expect(times.isCoolingDown('relay sh')).toBe(true)

    // Exactly 15 minutes after second failure: cooldown expires.
    clock = 1_000_000 + 8 * 60_000 + REPEATED_FAILURE_COOLDOWN_MS
    expect(times.isRepeatedFailureCoolingDown('relay sh')).toBe(false)
    expect(times.isCoolingDown('relay sh')).toBe(false)

    // Two failures spaced > 10m apart do NOT trigger the 15m repeated-failure cooldown.
    times.failed('relay bj')
    clock += FAILURE_WINDOW_MS + 1_000
    times.failed('relay bj')
    expect(times.recentFailureCount('relay bj')).toBe(1)
    expect(times.isRepeatedFailureCoolingDown('relay bj')).toBe(false)
    expect(times.isCoolingDown('relay bj')).toBe(true)
    clock += RECENT_DROP_COOLDOWN_MS
    expect(times.isCoolingDown('relay bj')).toBe(false)
  })

  it('scores relay and direct paths with penaltyMs, jitter, failures, and direct margin', () => {
    let clock = 10_000
    const times = new PathTimes(() => clock)

    for (const ms of [35, 35, 35, 35, 35]) times.sample('relay hot', ms)
    for (const ms of [140, 140, 140, 140, 140]) times.sample('relay overseas', ms)
    for (const ms of [30, 30, 30, 30, 210]) times.sample('relay jittery', ms)
    times.sample('direct lan', 100)

    const hot: PathRef = { key: 'relay hot', relay: true }
    const hotLoaded: PathRef = { key: 'relay hot', relay: true, penaltyMs: 150 }
    const overseas: PathRef = { key: 'relay overseas', relay: true }
    const jittery: PathRef = { key: 'relay jittery', relay: true }
    const lan: PathRef = { key: 'direct lan', relay: false, penaltyMs: 400 }

    expect(times.score(hot)).toBeCloseTo(12.25, 6)
    expect(times.score(hotLoaded)).toBeCloseTo(162.25, 6)
    expect(times.score(overseas)).toBeCloseTo(49, 6)
    // median=30, max=210, jitter=180 -> penalty=(180-80)*0.5=50; effectiveRtt(30)=10.5 -> 60.5
    expect(times.score(jittery)).toBeCloseTo(60.5, 6)
    // Direct ignores relay penaltyMs and divides by NO_RELAY_MARGIN.
    expect(times.score(lan)).toBeCloseTo(effectiveRtt(100) / NO_RELAY_MARGIN, 6)

    // A single failure pushes the 35ms hot relay (+120 => 132.25) well behind the 140ms healthy
    // overseas relay (49.0), and shouldMove switches smoothly.
    times.failed('relay hot')
    expect(times.score(hot)).toBeCloseTo(132.25, 6)
    expect(rankPaths([hot, overseas], times).map((p) => p.key)).toEqual([
      'relay overseas',
      'relay hot',
    ])
    expect(shouldMove(hot, overseas, times, false)).toBe(true)

    // Even without failures, server penaltyMs=150 moves off hot onto healthy overseas.
    clock += FAILURE_WINDOW_MS + 1
    expect(shouldMove(hotLoaded, overseas, times, false)).toBe(true)
  })

  it('enforces MIN_MOVE_GAIN hysteresis on composite score in shouldMove', () => {
    expect(MIN_MOVE_GAIN).toBe(25)
    const times = new PathTimes(() => 1_000)
    times.sample('relay a', 100) // effectiveRtt = 35.0
    times.sample('relay b', 40) // effectiveRtt = 14.0 (ratio 0.4 <= 0.7, gain 21 < 25)
    times.sample('relay c', 10) // effectiveRtt = 3.5 (ratio 0.1 <= 0.7, gain 31.5 >= 25)

    const a: PathRef = { key: 'relay a', relay: true }
    const b: PathRef = { key: 'relay b', relay: true }
    const c: PathRef = { key: 'relay c', relay: true }
    const unknown: PathRef = { key: 'relay unknown', relay: true }

    expect(shouldMove(a, a, times, true)).toBe(false)
    expect(shouldMove(a, b, times, false)).toBe(false)
    expect(shouldMove(a, c, times, false)).toBe(true)
    expect(shouldMove(a, b, times, true)).toBe(true)
    expect(shouldMove(a, unknown, times, false)).toBe(false)
    expect(shouldMove(unknown, b, times, false)).toBe(true)
  })

  it('prefers P2P only when measured RTT and composite score beat or match the active relay', () => {
    const clock = 5_000
    const times = new PathTimes(() => clock)
    const relay: PathRef = { key: 'relay sg', relay: true }

    // Same-region fast P2P (14ms) vs 35ms relay -> upgrade to P2P.
    times.sample('relay sg', 35)
    times.sample('p2p', 14)
    expect(shouldPreferP2p(relay, times)).toEqual({
      prefer: true,
      p2pRtt: 14,
      relayRtt: 35,
    })

    // Sub-10ms quantization / event-loop noise floor (e.g. 2ms relay vs 5ms P2P) -> still prefers P2P!
    const lowRttTimes = new PathTimes(() => clock)
    lowRttTimes.sample('relay sg', 2)
    lowRttTimes.sample('p2p', 5)
    expect(shouldPreferP2p(relay, lowRttTimes).prefer).toBe(true)

    // Within NO_RELAY_MARGIN (35ms * 1.2 = 42ms, +5ms overhead <= 15ms) -> still prefers P2P.
    const closeTimes = new PathTimes(() => clock)
    closeTimes.sample('relay sg', 35)
    closeTimes.sample('p2p', 40)
    expect(shouldPreferP2p(relay, closeTimes).prefer).toBe(true)

    // Cross-ISP / cross-border slower P2P (180ms vs 35ms BGP relay) -> keep the faster relay!
    const crossIspTimes = new PathTimes(() => clock)
    crossIspTimes.sample('relay sg', 35)
    crossIspTimes.sample('p2p', 180)
    expect(shouldPreferP2p(relay, crossIspTimes)).toEqual({
      prefer: false,
      p2pRtt: 180,
      relayRtt: 35,
    })

    // High-RTT overseas relay (150ms) vs noticeably slower P2P (185ms, +35ms > 15ms cap) -> keep relay!
    const overseasTimes = new PathTimes(() => clock)
    overseasTimes.sample('relay sg', 150)
    overseasTimes.sample('p2p', 185)
    expect(shouldPreferP2p(relay, overseasTimes).prefer).toBe(false)

    // If the relay suffers recent drops or load penalty, P2P rescues the session despite higher RTT.
    overseasTimes.failed('relay sg')
    expect(shouldPreferP2p(relay, overseasTimes).prefer).toBe(true)
  })
})

describe('when a device compares its paths', () => {
  it('compares once per gap however many pings in a row come back slow', () => {
    const { compares, runs } = timer()
    compares.slow()
    vi.advanceTimersByTime(0)
    expect(runs()).toBe(1)

    // An idle connection pings about every 10 s; each of these is slow.
    for (let ping = 0; ping < 11; ping++) {
      vi.advanceTimersByTime(10_000)
      compares.slow()
    }
    expect(runs()).toBe(1)

    // The slow pings are not dropped: one comparison follows once the gap is over.
    vi.advanceTimersByTime(SLOW_COMPARE_GAP_MS - 110_000)
    expect(runs()).toBe(2)
    vi.advanceTimersByTime(SLOW_COMPARE_GAP_MS)
    expect(runs()).toBe(2)
  })

  it('compares at once for a slow ping long after the last comparison', () => {
    const { compares, runs } = timer()
    compares.started()
    vi.advanceTimersByTime(SLOW_COMPARE_GAP_MS)
    compares.slow()
    vi.advanceTimersByTime(0)
    expect(runs()).toBe(1)
  })

  it('compares at once for a network change or coming to the front, inside the gap', () => {
    const { compares, runs } = timer()
    compares.slow()
    vi.advanceTimersByTime(0)
    vi.advanceTimersByTime(10_000)
    compares.slow()

    compares.soon(0)
    vi.advanceTimersByTime(0)
    expect(runs()).toBe(2)
    // That comparison took the slow ping's place, and the gap starts again from it.
    vi.advanceTimersByTime(SLOW_COMPARE_GAP_MS / 2)
    expect(runs()).toBe(2)
    compares.slow()
    vi.advanceTimersByTime(SLOW_COMPARE_GAP_MS / 2 - 1)
    expect(runs()).toBe(2)
    vi.advanceTimersByTime(1)
    expect(runs()).toBe(3)
  })

  it('counts a comparison off a failing path toward the gap', () => {
    const { compares, runs } = timer()
    // A draining region compares at once without the timer, and says so.
    compares.started()
    compares.slow()
    vi.advanceTimersByTime(SLOW_COMPARE_GAP_MS - 1)
    expect(runs()).toBe(0)
    vi.advanceTimersByTime(1)
    expect(runs()).toBe(1)
  })

  it('compares no more once stopped', () => {
    const { compares, runs } = timer()
    compares.soon(1_000)
    compares.stop()
    vi.advanceTimersByTime(SLOW_COMPARE_GAP_MS)
    expect(runs()).toBe(0)
  })
})
