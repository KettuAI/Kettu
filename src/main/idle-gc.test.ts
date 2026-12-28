import { afterEach, describe, expect, it, vi } from 'vitest'
import { AGENT_HOST_EXEC_ARGV, enableMainExposeGcSwitch, scheduleMainStartupGc } from './idle-gc'

afterEach(() => {
  vi.useRealTimers()
})

describe('main idle GC helpers', () => {
  it('exposes --expose-gc for agent-host and appends js-flags without duplicating', () => {
    expect(AGENT_HOST_EXEC_ARGV).toEqual(['--expose-gc'])

    const calls: [string, string | undefined][] = []
    let current = ''
    const cli = {
      getSwitchValue: () => current,
      appendSwitch: (name: string, value?: string) => {
        calls.push([name, value])
        if (name === 'js-flags') current = value ?? ''
      },
    }

    enableMainExposeGcSwitch(cli)
    expect(calls).toEqual([['js-flags', '--expose-gc']])

    // Second call is a no-op when already present.
    enableMainExposeGcSwitch(cli)
    expect(calls).toHaveLength(1)

    // Preserves existing js-flags.
    current = '--max-old-space-size=4096'
    enableMainExposeGcSwitch(cli)
    expect(calls[1]).toEqual(['js-flags', '--max-old-space-size=4096 --expose-gc'])
  })

  it('runs startup GC once after delay and marks disabled when pause exceeds 100 ms', async () => {
    vi.useFakeTimers()
    let clock = 0
    const gc = vi.fn(() => {
      clock += 140
    })
    const warns: string[] = []
    const infos: string[] = []

    const handle = scheduleMainStartupGc({
      delayMs: 15_000,
      maxPauseMs: 100,
      gc,
      now: () => clock,
      log: { info: (m) => infos.push(m), warn: (m) => warns.push(m) },
    })

    await vi.advanceTimersByTimeAsync(14_999)
    expect(gc).not.toHaveBeenCalled()
    expect(handle.ran).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    expect(gc).toHaveBeenCalledTimes(1)
    expect(handle.ran).toBe(true)
    expect(handle.disabled).toBe(true)
    expect(handle.lastPauseMs).toBe(140)
    expect(warns.some((m) => m.includes('140 ms'))).toBe(true)

    await vi.advanceTimersByTimeAsync(60_000)
    expect(gc).toHaveBeenCalledTimes(1)
  })

  it('cancels pending startup GC cleanly on quit', async () => {
    vi.useFakeTimers()
    const gc = vi.fn()
    const handle = scheduleMainStartupGc({ delayMs: 15_000, gc })
    handle.cancel()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(gc).not.toHaveBeenCalled()
    expect(handle.ran).toBe(false)
  })
})
