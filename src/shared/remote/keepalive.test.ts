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

  it('probes immediately via pingNow() once the previous ping was answered by heard()', () => {
    let pings = 0
    let silents = 0
    const keepalive = new Keepalive({
      quietMs: 10_000,
      answerMs: 5_000,
      ping: () => pings++,
      silent: () => silents++,
    })

    // First idle ping goes at 10s and is answered 50ms later.
    vi.advanceTimersByTime(10_000)
    expect(pings).toBe(1)
    expect(keepalive.pingPending).toBe(true)

    vi.advanceTimersByTime(50)
    keepalive.heard()
    expect(keepalive.pingPending).toBe(false)

    // Network switch / wake happens 50ms later (well inside the old 5s answer window).
    vi.advanceTimersByTime(50)
    keepalive.pingNow()
    expect(pings).toBe(2)
    expect(keepalive.pingPending).toBe(true)

    // Repeated pingNow() calls while that probe is unanswered must not spam pings.
    keepalive.pingNow()
    vi.advanceTimersByTime(1_000)
    keepalive.pingNow()
    expect(pings).toBe(2)

    // Silence is detected answerMs after the new probe, not delayed to the next idle cycle.
    vi.advanceTimersByTime(3_999)
    expect(silents).toBe(0)
    vi.advanceTimersByTime(1)
    expect(silents).toBe(1)
    keepalive.stop()
  })

  it('tracks pingPending and prevents spam even when heard() and pingNow() occur in the same ms', () => {
    let pings = 0
    let silents = 0
    const keepalive = new Keepalive({
      quietMs: 10_000,
      answerMs: 5_000,
      ping: () => pings++,
      silent: () => silents++,
    })

    vi.advanceTimersByTime(10_000)
    expect(pings).toBe(1)
    keepalive.heard()
    expect(keepalive.pingPending).toBe(false)

    // Same millisecond as heard(): first pingNow sends, second does not, and silence still fires.
    keepalive.pingNow()
    expect(pings).toBe(2)
    expect(keepalive.pingPending).toBe(true)
    keepalive.pingNow()
    expect(pings).toBe(2)

    vi.advanceTimersByTime(5_000)
    expect(silents).toBe(1)
    keepalive.stop()
  })

  it('switches to waitingQuietMs promptly when setWaiting(true) follows an answered ping', () => {
    let pings = 0
    let silents = 0
    const keepalive = new Keepalive({
      ...DEVICE_KEEPALIVE,
      ping: () => pings++,
      silent: () => silents++,
    })

    // Idle ping at 10s, answered immediately at 10.05s.
    vi.advanceTimersByTime(10_000)
    expect(pings).toBe(1)
    vi.advanceTimersByTime(50)
    keepalive.heard()
    expect(keepalive.pingPending).toBe(false)

    // A request starts at 10.1s: waiting ping must fire after waitingQuietMs (2s), not wait
    // until the stale 15s idle answer check runs.
    vi.advanceTimersByTime(50)
    keepalive.setWaiting(true)
    vi.advanceTimersByTime(1_999)
    expect(pings).toBe(1)
    vi.advanceTimersByTime(1)
    expect(pings).toBe(2)

    // Silence follows waitingAnswerMs (3s) later.
    vi.advanceTimersByTime(2_999)
    expect(silents).toBe(0)
    vi.advanceTimersByTime(1)
    expect(silents).toBe(1)
    keepalive.stop()
  })
})
