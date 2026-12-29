import { afterEach, describe, expect, it, vi } from 'vitest'
import { perfSampling, resetProcessLogForTests } from '@shared/log/process-log'
import { DaemonPerfController, DEFAULT_PERF_MINUTES, formatDaemonPerfOutput } from './perf'

afterEach(() => {
  vi.useRealTimers()
  resetProcessLogForTests()
})

describe('DaemonPerfController', () => {
  it('toggles local perf sampling with auto-expiry and respects debug/verbose context', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-30T00:00:00.000Z'))
    const synced: boolean[] = []
    const controller = new DaemonPerfController((on) => synced.push(on))

    const started = controller.setManual(true)
    expect(started.on).toBe(true)
    expect(started.until).toBe(Date.now() + DEFAULT_PERF_MINUTES * 60_000)
    expect(perfSampling()).toBe(true)
    expect(synced).toEqual([true])
    expect(formatDaemonPerfOutput(started)).toContain('never uploaded automatically')

    // Auto-expires after default 30 minutes.
    vi.advanceTimersByTime(DEFAULT_PERF_MINUTES * 60_000)
    expect(perfSampling()).toBe(false)
    expect(synced).toEqual([true, false])

    // When debug mode is active, manual off reports keptByDebugOrVerbose.
    controller.setContext(true, false)
    const stopped = controller.setManual(false)
    expect(stopped).toEqual({ on: true, until: null, keptByDebugOrVerbose: true })
    expect(formatDaemonPerfOutput(stopped)).toContain('debug mode')

    controller.stop()
  })
})
