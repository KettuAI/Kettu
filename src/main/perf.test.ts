import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEBUG_OFF } from '@shared/debug'
import { RECORDING_MAX_MS } from '@shared/report'
import { perfSampling, resetProcessLogForTests, verboseRecords } from '@shared/log/process-log'

const broadcasts = vi.hoisted(() => [] as { channel: string; value: unknown }[])

vi.mock('electron', () => ({
  app: {
    isReady: () => false,
    isPackaged: false,
    getVersion: () => '0.0.0-test',
    commandLine: { hasSwitch: () => false },
  },
  powerMonitor: {},
  screen: { getAllDisplays: () => [] },
}))

vi.mock('./events', () => ({
  broadcast: (channel: string, value: unknown) => {
    broadcasts.push({ channel, value })
  },
}))

vi.mock('./window', () => ({
  hasVisibleAppWindow: () => true,
}))

import {
  createMainDiagnostics,
  perfRecordingState,
  setPerfRecording,
  setPerfRecordingCallbacks,
  startPerfRecordingSession,
  stopPerfRecordingSession,
} from './perf'

afterEach(() => {
  stopPerfRecordingSession('remote')
  setPerfRecording(false)
  setPerfRecordingCallbacks({})
  broadcasts.length = 0
  vi.useRealTimers()
  resetProcessLogForTests()
})

describe('main independent perf recording', () => {
  it('starts and stops local perf recording without enabling verbose and opens local report', () => {
    vi.useFakeTimers()
    const t0 = Date.parse('2026-12-30T02:00:00.000Z')
    vi.setSystemTime(t0)

    const recordedSpans: { from: number; to: number }[] = []
    setPerfRecordingCallbacks({ onRecorded: (span) => recordedSpans.push(span) })

    const started = startPerfRecordingSession('local')
    expect(started).toEqual({ startedAt: t0, endsAt: t0 + RECORDING_MAX_MS })
    expect(perfRecordingState()).toEqual(started)
    expect(perfSampling()).toBe(true)
    expect(verboseRecords()).toBe(false)
    expect(broadcasts).toContainEqual({ channel: 'perf:recording-changed', value: started })

    vi.advanceTimersByTime(12_000)
    const span = stopPerfRecordingSession('local')
    expect(span).toEqual({ from: t0, to: t0 + 12_000 })
    expect(perfRecordingState()).toBeNull()
    expect(perfSampling()).toBe(false)
    expect(recordedSpans).toEqual([{ from: t0, to: t0 + 12_000 }])
  })

  it('auto-stops at 30 minutes and keeps local/remote report ownership separate', () => {
    vi.useFakeTimers()
    const t0 = Date.parse('2026-12-30T03:00:00.000Z')
    vi.setSystemTime(t0)

    const recordedSpans: { from: number; to: number }[] = []
    setPerfRecordingCallbacks({ onRecorded: (span) => recordedSpans.push(span) })

    startPerfRecordingSession('remote')
    vi.advanceTimersByTime(RECORDING_MAX_MS)
    expect(perfRecordingState()).toBeNull()
    expect(perfSampling()).toBe(false)
    // Remote-initiated timeout does not pop open a dialog on the desktop host itself.
    expect(recordedSpans).toEqual([])

    const t1 = Date.now()
    startPerfRecordingSession('local')
    vi.advanceTimersByTime(RECORDING_MAX_MS)
    expect(perfRecordingState()).toBeNull()
    expect(recordedSpans).toEqual([{ from: t1, to: t1 + RECORDING_MAX_MS }])
  })

  it('defers to steps recording without dropping L1 sampling or duplicating pills', () => {
    vi.useFakeTimers()
    const t0 = Date.parse('2026-12-30T04:00:00.000Z')
    vi.setSystemTime(t0)

    const statusChanges: unknown[] = []
    const diag = createMainDiagnostics({
      reports: {
        recordingState: () => null,
        startRecording: () => ({ startedAt: t0, endsAt: t0 + RECORDING_MAX_MS }),
        stopRecording: () => null,
      },
      debugStatus: () => DEBUG_OFF,
      clearVerbose: async () => undefined,
      restartNormally: () => undefined,
      onChanged: (status) => statusChanges.push(status),
      onPerfRecorded: () => undefined,
    })

    const started = diag.admin.startPerfRecording!()
    expect(started.canPerfRecord).toBe(true)
    expect(started.perfRecording).not.toBeNull()
    expect(perfSampling()).toBe(true)

    // Starting steps recording supersedes independent perf recording seamlessly.
    setPerfRecording(true)
    expect(perfRecordingState()).toBeNull()
    expect(perfSampling()).toBe(true)
    expect(startPerfRecordingSession('local')).toBeNull()

    setPerfRecording(false)
    expect(perfSampling()).toBe(false)
    expect(statusChanges.length).toBeGreaterThanOrEqual(2)
  })
})
