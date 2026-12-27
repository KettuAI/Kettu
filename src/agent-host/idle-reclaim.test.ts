import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_IDLE_RECLAIM_MS, IdleReclaimer, MAX_IDLE_GC_PAUSE_MS } from './idle-reclaim'

afterEach(() => {
  vi.useRealTimers()
})

describe('IdleReclaimer', () => {
  it('runs SQLite shrink and GC once after 60 s continuous idle, then stays quiet until new activity', async () => {
    vi.useFakeTimers()
    let busy = false
    let clock = 0
    const shrink = vi.fn(async () => {})
    const gc = vi.fn(() => {
      clock += 12
    })
    const logs: { level: string; message: string }[] = []

    const reclaimer = new IdleReclaimer({
      idleMs: DEFAULT_IDLE_RECLAIM_MS,
      maxGcPauseMs: MAX_IDLE_GC_PAUSE_MS,
      isBusy: () => busy,
      shrinkDatabases: shrink,
      gc,
      now: () => clock,
      log: (level, message) => logs.push({ level, message }),
    })

    // Startup completes and host settles into idle.
    reclaimer.checkIdle()
    await vi.advanceTimersByTimeAsync(59_999)
    expect(shrink).not.toHaveBeenCalled()
    expect(gc).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(shrink).toHaveBeenCalledTimes(1)
    expect(gc).toHaveBeenCalledTimes(1)
    expect(reclaimer.isGcDisabled).toBe(false)
    expect(reclaimer.lastPauseMs).toBe(12)

    // Staying idle for hours must not fire again until another busy-to-idle transition.
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(shrink).toHaveBeenCalledTimes(1)
    expect(gc).toHaveBeenCalledTimes(1)

    // New request arrives, runs, then finishes -> arms a fresh 60 s idle cycle.
    busy = true
    reclaimer.noteActivity()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(shrink).toHaveBeenCalledTimes(1)
    expect(gc).toHaveBeenCalledTimes(1)

    busy = false
    reclaimer.checkIdle()
    await vi.advanceTimersByTimeAsync(59_999)
    expect(gc).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(shrink).toHaveBeenCalledTimes(2)
    expect(gc).toHaveBeenCalledTimes(2)

    reclaimer.stop()
  })

  it('aborts synchronous GC if activity arrives while shrinking databases', async () => {
    vi.useFakeTimers()
    let busy = false
    let releaseShrink!: () => void
    const shrink = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseShrink = resolve
        }),
    )
    const gc = vi.fn()

    const reclaimer = new IdleReclaimer({
      idleMs: 60_000,
      isBusy: () => busy,
      shrinkDatabases: shrink,
      gc,
      log: () => {},
    })

    reclaimer.checkIdle()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(shrink).toHaveBeenCalledTimes(1)
    expect(gc).not.toHaveBeenCalled()

    // A new turn starts while SQLite shrink is awaiting worker replies.
    busy = true
    reclaimer.noteActivity()
    releaseShrink()
    await Promise.resolve()
    await Promise.resolve()
    expect(gc).not.toHaveBeenCalled()

    // Once the turn finishes and 60 s of idle pass, reclaim runs cleanly.
    busy = false
    reclaimer.checkIdle()
    shrink.mockImplementationOnce(async () => {})
    await vi.advanceTimersByTimeAsync(60_000)
    expect(gc).toHaveBeenCalledTimes(1)

    reclaimer.stop()
  })

  it('permanently disables idle GC after a pause exceeding 100 ms while still shrinking SQLite', async () => {
    vi.useFakeTimers()
    let clock = 0
    const shrink = vi.fn(async () => {})
    const gc = vi.fn(() => {
      clock += 135
    })
    const logs: { level: string; message: string }[] = []

    const reclaimer = new IdleReclaimer({
      idleMs: 60_000,
      maxGcPauseMs: 100,
      isBusy: () => false,
      shrinkDatabases: shrink,
      gc,
      now: () => clock,
      log: (level, message) => logs.push({ level, message }),
    })

    reclaimer.checkIdle()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(gc).toHaveBeenCalledTimes(1)
    expect(reclaimer.isGcDisabled).toBe(true)
    expect(logs.some((entry) => entry.level === 'warn' && entry.message.includes('135 ms'))).toBe(
      true,
    )

    // Subsequent busy-to-idle cycles still shrink SQLite caches, but never invoke GC again.
    reclaimer.noteActivity()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(shrink).toHaveBeenCalledTimes(2)
    expect(gc).toHaveBeenCalledTimes(1)

    reclaimer.stop()
  })
})
