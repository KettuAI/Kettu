import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IdleReclaimer, MAX_IDLE_RECLAIM_MS } from './idle-reclaim'

const MINUTE = 60_000

let busy = false
/** How long the next collections hold the host up, and how long they did so far. */
let pauseMs = 0
let paused = 0
const shrink = vi.fn(async () => {})
const gc = vi.fn(() => {
  paused += pauseMs
})
const logs: string[] = []

function start(): IdleReclaimer {
  return new IdleReclaimer({
    isBusy: () => busy,
    shrinkDatabases: shrink,
    gc,
    now: () => performance.now() + paused,
    log: (_level, message) => logs.push(message),
  })
}

/** Lets the time pass, a minute's rest at a time after `each`. */
async function minutes(count: number, each?: () => void): Promise<void> {
  for (let i = 0; i < count; i++) {
    each?.()
    await vi.advanceTimersByTimeAsync(MINUTE)
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  busy = false
  pauseMs = 12
  paused = 0
  logs.length = 0
  shrink.mockReset()
  gc.mockClear()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('IdleReclaimer', () => {
  it('cleans up once after a minute without use, the start included', async () => {
    const reclaimer = start()
    reclaimer.arm()
    await vi.advanceTimersByTimeAsync(MINUTE - 1)
    expect(shrink).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(shrink).toHaveBeenCalledTimes(1)
    expect(gc).toHaveBeenCalledTimes(1)
    await minutes(600)
    expect(shrink).toHaveBeenCalledTimes(1)

    reclaimer.noteUse()
    await vi.advanceTimersByTimeAsync(40_000)
    reclaimer.noteUse()
    await vi.advanceTimersByTimeAsync(MINUTE - 1)
    expect(gc).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(gc).toHaveBeenCalledTimes(2)
    reclaimer.stop()
  })

  it('never cleans up while the host is busy, however long ago it was noted', async () => {
    const reclaimer = start()
    reclaimer.noteUse()
    busy = true
    await minutes(300)
    expect(shrink).not.toHaveBeenCalled()
    expect(gc).not.toHaveBeenCalled()

    busy = false
    await minutes(2)
    expect(gc).toHaveBeenCalledTimes(1)
    reclaimer.stop()
  })

  it('does not collect when the host is used again while the databases shrink', async () => {
    const reclaimer = start()
    let shrunk = (): void => {}
    shrink.mockImplementationOnce(() => new Promise<void>((resolve) => (shrunk = resolve)))
    reclaimer.arm()
    await minutes(1)
    expect(shrink).toHaveBeenCalledTimes(1)

    busy = true
    shrunk()
    await minutes(5)
    expect(gc).not.toHaveBeenCalled()

    busy = false
    await minutes(2)
    expect(gc).toHaveBeenCalledTimes(1)
    reclaimer.stop()
  })

  it('is not held back by reads, and cleans up after them alone four times an hour', async () => {
    const reclaimer = start()
    reclaimer.noteUse()
    await vi.advanceTimersByTimeAsync(30_000)
    reclaimer.noteRead()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(gc).toHaveBeenCalledTimes(1)

    await minutes(120, () => reclaimer.noteRead())
    expect(gc.mock.calls.length - 1).toBe(8)

    // The wait for reads does not hold back the one after use.
    gc.mockClear()
    reclaimer.noteRead()
    reclaimer.noteUse()
    await minutes(1)
    expect(gc).toHaveBeenCalledTimes(1)
    reclaimer.stop()
  })

  it('waits twice as long after each collection over 100 ms, and as before after a short one', async () => {
    const reclaimer = start()
    /** The idle minutes until the collection after one use. */
    const waited = async (): Promise<number> => {
      gc.mockClear()
      reclaimer.noteUse()
      let count = 0
      while (gc.mock.calls.length === 0) {
        await minutes(1)
        count++
      }
      return count
    }

    pauseMs = 135
    const waits: number[] = []
    for (let i = 0; i < 9; i++) waits.push(await waited())
    expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60, 60, MAX_IDLE_RECLAIM_MS / MINUTE])
    expect(logs[0]).toContain('135 ms')

    pauseMs = 90
    expect(await waited()).toBe(60)
    expect(await waited()).toBe(1)
    reclaimer.stop()
  })
})
