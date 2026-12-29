import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PtyListenerTracker, TerminalHostReclaimer } from './idle-reclaim'

describe('PtyListenerTracker (#13187)', () => {
  it('disposes previous PTY listeners when re-attaching or tearing down a terminal', () => {
    const tracker = new PtyListenerTracker<{ id: string }>()
    const term = { id: 't1' }
    const firstA = vi.fn()
    const firstB = vi.fn()
    const secondA = vi.fn()

    tracker.attach(term, [{ dispose: firstA }, { dispose: firstB }])
    expect(firstA).not.toHaveBeenCalled()

    tracker.attach(term, [{ dispose: secondA }])
    expect(firstA).toHaveBeenCalledTimes(1)
    expect(firstB).toHaveBeenCalledTimes(1)
    expect(secondA).not.toHaveBeenCalled()

    tracker.dispose(term)
    expect(secondA).toHaveBeenCalledTimes(1)

    // Idempotent second dispose does not double-invoke.
    tracker.dispose(term)
    expect(secondA).toHaveBeenCalledTimes(1)
  })
})

describe('TerminalHostReclaimer (#13187)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('runs a guarded GC sweep after idle delay and on high native-handle churn', () => {
    let clock = 10_000
    const gc = vi.fn(() => {
      clock += 5
    })
    const reclaimer = new TerminalHostReclaimer({
      idleMs: 1_000,
      minChurnIntervalMs: 5_000,
      churnThreshold: 4,
      maxGcPauseMs: 100,
      gc,
      now: () => clock,
    })

    reclaimer.noteChurn(1)
    vi.advanceTimersByTime(999)
    expect(gc).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(gc).toHaveBeenCalledTimes(1)

    // High churn while active respects minChurnIntervalMs before sweeping again.
    clock += 1_000
    reclaimer.noteChurn(4)
    vi.advanceTimersByTime(3_999)
    expect(gc).toHaveBeenCalledTimes(1)
    clock += 4_000
    vi.advanceTimersByTime(1)
    expect(gc).toHaveBeenCalledTimes(2)

    reclaimer.stop()
  })

  it('permanently disables manual GC when a pause exceeds maxGcPauseMs', () => {
    let clock = 0
    const warnings: string[] = []
    const gc = vi.fn(() => {
      clock += 150
    })
    const reclaimer = new TerminalHostReclaimer({
      idleMs: 100,
      maxGcPauseMs: 100,
      gc,
      now: () => clock,
      warn: (msg) => warnings.push(msg),
    })

    reclaimer.noteChurn(1)
    vi.advanceTimersByTime(100)
    expect(gc).toHaveBeenCalledTimes(1)
    expect(reclaimer.isGcDisabled).toBe(true)
    expect(warnings).toHaveLength(1)

    reclaimer.noteChurn(100)
    vi.advanceTimersByTime(60_000)
    expect(gc).toHaveBeenCalledTimes(1)
  })
})
