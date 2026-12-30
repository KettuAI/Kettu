import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEBUG_OFF } from '@shared/debug'
import { RECORDING_MAX_MS } from '@shared/report'
import { perfSampling, resetProcessLogForTests } from '@shared/log/process-log'
import {
  createDaemonDiagnostics,
  DaemonPerfController,
  DEFAULT_PERF_MINUTES,
  formatDaemonPerfOutput,
} from './perf'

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

  it('supports remote perf recording sessions with bounded auto-stop and span reporting', () => {
    vi.useFakeTimers()
    const t0 = Date.parse('2026-12-30T01:00:00.000Z')
    vi.setSystemTime(t0)

    const synced: boolean[] = []
    const controller = new DaemonPerfController((on) => synced.push(on))
    const diagnostics = createDaemonDiagnostics({
      perf: () => controller,
      debug: () => DEBUG_OFF,
      canClearVerbose: () => true,
      clearVerbose: async () => undefined,
    })

    expect(diagnostics.status()).toMatchObject({
      recording: null,
      perfRecording: null,
      canRecord: false,
      canPerfRecord: true,
    })

    const started = diagnostics.admin.startPerfRecording!()
    expect(started.perfRecording).toEqual({ startedAt: t0, endsAt: t0 + RECORDING_MAX_MS })
    expect(perfSampling()).toBe(true)

    vi.advanceTimersByTime(15_000)
    const stopped = diagnostics.admin.stopPerfRecording!()
    expect(stopped.status.perfRecording).toBeNull()
    expect(stopped.span).toEqual({ from: t0, to: t0 + 15_000 })
    expect(perfSampling()).toBe(false)

    // Starting again and letting the 30-minute cap expire turns sampling back off automatically.
    diagnostics.admin.startPerfRecording!()
    expect(controller.recordingState()).not.toBeNull()
    vi.advanceTimersByTime(RECORDING_MAX_MS)
    expect(controller.recordingState()).toBeNull()
    expect(perfSampling()).toBe(false)

    controller.stop()
  })
})
