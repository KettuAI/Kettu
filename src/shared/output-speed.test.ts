import { describe, expect, it } from 'vitest'
import {
  addSpeedSample,
  buildSpeedSample,
  displaySpeed,
  endToEndSpeed,
  SPEED_RECENT,
  timeRequest,
  type OutputSpeed,
} from './output-speed'

const sample = (tokens: number, ms: number, approx = false, firstTokenMs: number | null = null) => ({
  tokens,
  ms,
  approx,
  firstTokenMs,
})

describe('output speed', () => {
  it('times streamed output from its first token, else from sending', () => {
    expect(timeRequest(300, 1_000, 2_000, 4_000)).toEqual({
      tokens: 300,
      ms: 2_000,
      approx: false,
      firstTokenMs: 1_000,
    })
    // Output that came at once times nothing, so the request is timed from when it went out.
    expect(timeRequest(300, 1_000, 3_990, 4_000)).toEqual({
      tokens: 300,
      ms: 3_000,
      approx: true,
      firstTokenMs: null,
    })
    expect(timeRequest(300, null, null, 4_000)).toBeNull()
  })

  it('filters short wait-dominated buffered bursts to end-to-end timing while keeping genuine fast streams', () => {
    // Reproduces an observed Antigravity buffered tool-call burst: 960 tokens flushed in 549 ms
    // after an 18.8 s wait (previously inflated to 1748.5 tok/s).
    const burst = buildSpeedSample({
      tokens: 960,
      streamMs: 549,
      firstTokenMs: 18_824,
      totalMs: 19_373,
    })
    expect(burst).toEqual({
      tokens: 960,
      ms: 19_373,
      approx: true,
      firstTokenMs: 18_824,
    })

    // Genuine sustained fast streaming (>= 1000 ms) is never downgraded even at high tok/s.
    const fastStream = buildSpeedSample({
      tokens: 900,
      streamMs: 1_500,
      firstTokenMs: 6_000,
      totalMs: 7_500,
    })
    expect(fastStream).toEqual({
      tokens: 900,
      ms: 1_500,
      approx: false,
      firstTokenMs: 6_000,
    })
  })

  it('computes turn-weighted display speed and end-to-end throughput', () => {
    const first = addSpeedSample(null, sample(400, 4_000, false, 2_000), 10)!
    const second = addSpeedSample(first, sample(200, 1_000, false, 1_000), 10)!
    // Turn weighted average: (400 + 200) / (4 + 1)s = 120 tok/s (smooths step-to-step 100 vs 200).
    expect(displaySpeed(second)).toEqual({
      rate: 120,
      approx: false,
      scope: 'turn',
      requests: 2,
    })
    // End-to-end throughput for the second step includes its 1s first-token wait: 200 / 2s = 100.
    expect(endToEndSpeed(second.last)).toBe(100)
    // Approximate samples already include wait time, so endToEndSpeed returns null.
    expect(endToEndSpeed(sample(200, 3_000, true, 2_000))).toBeNull()
  })

  it('starts the turn over when a request of a new turn counts', () => {
    const first = addSpeedSample(null, sample(100, 1_000), 1)!
    const second = addSpeedSample(first, sample(300, 1_000, true), 2)!
    expect(second.turn).toEqual({ since: 2, tokens: 300, ms: 1_000, requests: 1, approx: 1 })
    expect(second.session).toEqual({ tokens: 400, ms: 2_000, requests: 2, approx: 1 })
    expect(second.recent).toEqual([
      { rate: 100, approx: false },
      { rate: 300, approx: true },
    ])
  })

  it('keeps the latest readings only', () => {
    let speed: OutputSpeed | null = null
    for (let i = 1; i <= SPEED_RECENT + 3; i++) {
      speed = addSpeedSample(speed, sample(i * 100, 1_000), 1)
    }
    expect(speed!.recent).toHaveLength(SPEED_RECENT)
    expect(speed!.recent.at(-1)!.rate).toBe((SPEED_RECENT + 3) * 100)
    expect(speed!.session.requests).toBe(SPEED_RECENT + 3)
  })

  it('skips a request too short to time', () => {
    expect(addSpeedSample(null, sample(49, 1_000), 1)).toBeNull()
    expect(addSpeedSample(null, sample(400, 499), 1)).toBeNull()
  })
})
