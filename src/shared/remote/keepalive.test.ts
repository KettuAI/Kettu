import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEVICE_KEEPALIVE,
  DEVICE_RELAY_KEEPALIVE,
  DIRECT_WAITING_ANSWER_MS,
  DIRECT_WAITING_QUIET_MS,
  Keepalive,
  RELAY_WAITING_ANSWER_MS,
  RELAY_WAITING_EARLY_COMPARE_MS,
  RELAY_WAITING_QUIET_MS,
} from './keepalive'

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('two-tier waiting-request keepalive', () => {
  it('keeps direct waiting keepalive at 2s quiet -> ping -> 3s answer (5s hard drop)', () => {
    expect(DIRECT_WAITING_QUIET_MS).toBe(2_000)
    expect(DIRECT_WAITING_ANSWER_MS).toBe(3_000)
    expect(DEVICE_KEEPALIVE).toMatchObject({
      quietMs: 10_000,
      answerMs: 5_000,
      waitingQuietMs: 2_000,
      waitingAnswerMs: 3_000,
    })

    let pings = 0
    let earlyCompares = 0
    let silents = 0
    const keepalive = new Keepalive({
      ...DEVICE_KEEPALIVE,
      ping: () => pings++,
      earlyCompare: () => earlyCompares++,
      silent: () => silents++,
    })

    keepalive.setWaiting(true)
    vi.advanceTimersByTime(1_999)
    expect(pings).toBe(0)
    expect(keepalive.pingPending).toBe(false)

    vi.advanceTimersByTime(1)
    expect(pings).toBe(1)
    expect(keepalive.pingPending).toBe(true)

    vi.advanceTimersByTime(2_999)
    expect(silents).toBe(0)
    expect(earlyCompares).toBe(0)

    vi.advanceTimersByTime(1)
    expect(silents).toBe(1)
    expect(earlyCompares).toBe(0)
    keepalive.stop()
  })

  it('uses 3s quiet -> ping -> 5s early compare -> 9s hard drop on waiting relay sessions', () => {
    expect(RELAY_WAITING_QUIET_MS).toBe(3_000)
    expect(RELAY_WAITING_EARLY_COMPARE_MS).toBe(2_000)
    expect(RELAY_WAITING_ANSWER_MS).toBe(6_000)
    expect(DEVICE_RELAY_KEEPALIVE).toEqual({
      quietMs: 10_000,
      answerMs: 5_000,
      waitingQuietMs: 3_000,
      waitingAnswerMs: 6_000,
      waitingEarlyCompareMs: 2_000,
    })

    let pings = 0
    let earlyCompares = 0
    let silents = 0
    const keepalive = new Keepalive({
      ...DEVICE_RELAY_KEEPALIVE,
      ping: () => pings++,
      earlyCompare: () => earlyCompares++,
      silent: () => silents++,
    })

    keepalive.setWaiting(true)
    vi.advanceTimersByTime(2_999)
    expect(pings).toBe(0)

    // 3s: ping sent.
    vi.advanceTimersByTime(1)
    expect(pings).toBe(1)
    expect(keepalive.pingPending).toBe(true)
    expect(earlyCompares).toBe(0)

    // 5s (2s after ping): non-destructive early compare fires, no hard drop yet.
    vi.advanceTimersByTime(1_999)
    expect(earlyCompares).toBe(0)
    vi.advanceTimersByTime(1)
    expect(earlyCompares).toBe(1)
    expect(silents).toBe(0)
    expect(keepalive.pingPending).toBe(true)

    // 9s (6s after ping): hard drop fires once, earlyCompare does not fire again.
    vi.advanceTimersByTime(3_999)
    expect(silents).toBe(0)
    vi.advanceTimersByTime(1)
    expect(silents).toBe(1)
    expect(earlyCompares).toBe(1)
    keepalive.stop()
  })

  it('cancels hard drop when traffic arrives between early compare (5s) and 9s', () => {
    let pings = 0
    let earlyCompares = 0
    let silents = 0
    const keepalive = new Keepalive({
      ...DEVICE_RELAY_KEEPALIVE,
      ping: () => pings++,
      earlyCompare: () => earlyCompares++,
      silent: () => silents++,
    })

    keepalive.setWaiting(true)
    vi.advanceTimersByTime(5_000)
    expect(pings).toBe(1)
    expect(earlyCompares).toBe(1)
    expect(silents).toBe(0)

    // Host finally replies at 6s: pingPending clears and 9s check does not disconnect.
    vi.advanceTimersByTime(1_000)
    keepalive.heard()
    keepalive.setWaiting(false)
    expect(keepalive.pingPending).toBe(false)

    vi.advanceTimersByTime(3_000)
    expect(silents).toBe(0)
    keepalive.stop()
  })

  it('does not immediately ping when entering waiting mode after partial idle time', () => {
    let pings = 0
    const keepalive = new Keepalive({
      ...DEVICE_RELAY_KEEPALIVE,
      ping: () => pings++,
      silent: () => {},
    })

    // Idle for 6s, then send a request: should wait 3s (until 9s), not ping at 6s.
    vi.advanceTimersByTime(6_000)
    keepalive.setWaiting(true)
    vi.advanceTimersByTime(2_999)
    expect(pings).toBe(0)
    vi.advanceTimersByTime(1)
    expect(pings).toBe(1)
    keepalive.stop()
  })
})
