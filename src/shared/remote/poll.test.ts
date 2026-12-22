import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { pollInTurn } from './poll'

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('pollInTurn', () => {
  it('waits for a slow read before it schedules the next one', async () => {
    let settle = (): void => {}
    const read = vi.fn(() => new Promise<void>((resolve) => (settle = resolve)))
    const stop = pollInTurn(read, 3_000)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(read).toHaveBeenCalledTimes(1)
    settle()
    await vi.advanceTimersByTimeAsync(2_999)
    expect(read).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(read).toHaveBeenCalledTimes(2)
    stop()
  })

  it('reads again after a failed read', async () => {
    const read = vi.fn(() => Promise.reject(new Error('offline')))
    const stop = pollInTurn(read, 3_000)
    await vi.advanceTimersByTimeAsync(6_000)
    expect(read).toHaveBeenCalledTimes(3)
    stop()
  })

  it('stops between reads and during one', async () => {
    const quick = vi.fn(() => Promise.resolve())
    const stopQuick = pollInTurn(quick, 3_000)
    await vi.advanceTimersByTimeAsync(1_000)
    stopQuick()
    let settle = (): void => {}
    const slow = vi.fn(() => new Promise<void>((resolve) => (settle = resolve)))
    const stopSlow = pollInTurn(slow, 3_000)
    stopSlow()
    settle()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(quick).toHaveBeenCalledTimes(1)
    expect(slow).toHaveBeenCalledTimes(1)
  })
})
