import { act, cleanup, render, screen } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEBUG_OFF } from '@shared/debug'
import type { DiagnosticsStatus, HostInfo } from '@shared/remote/host-admin'
import { applyLanguage, i18n } from '@renderer/lib/i18n'
import { RecordingPill } from '@renderer/features/report/report-status'
import { buildAdvancedSection } from '@renderer/features/settings/advanced-section'
import { RecordPerformance } from '@renderer/features/settings/data-controls'
import { useReportStore } from '@renderer/stores/report'
import { seedStores } from './fixtures'

beforeEach(() => {
  MotionGlobalConfig.skipAnimations = true
})

afterEach(() => {
  cleanup()
  MotionGlobalConfig.skipAnimations = false
  useReportStore.setState({ dialog: null, recording: null, perfRecording: null })
})

describe('Independent performance recording UI', () => {
  it('shows record-perf row locally and on capable remote hosts, and hides on older hosts', () => {
    const t = i18n.getFixedT('en', 'settings')
    const baseInfo = { diagnostics: true } as HostInfo
    const baseDiag: DiagnosticsStatus = {
      recording: null,
      debug: DEBUG_OFF,
      canRecord: true,
      canClearVerbose: true,
      canRestartNormally: true,
    }

    const localRows = buildAdvancedSection({
      t,
      onHost: {},
      remote: false,
      info: null,
      diagnostics: { ...baseDiag, canPerfRecord: true },
    }).rows.map((r) => r.id)
    expect(localRows).toContain('record-perf')

    const olderRemoteRows = buildAdvancedSection({
      t,
      onHost: { host: 'OldHost' },
      remote: true,
      info: baseInfo,
      diagnostics: baseDiag,
    }).rows.map((r) => r.id)
    expect(olderRemoteRows).not.toContain('record-perf')

    const capableDaemonRows = buildAdvancedSection({
      t,
      onHost: { host: 'DaemonHost' },
      remote: true,
      info: baseInfo,
      diagnostics: { ...baseDiag, canRecord: false, canPerfRecord: true },
    }).rows.map((r) => r.id)
    expect(capableDaemonRows).not.toContain('record-steps')
    expect(capableDaemonRows).toContain('record-perf')
  })

  it('reflects idle, active perf recording, and steps-recording deferral in Settings and topbar pill', () => {
    applyLanguage('zh-CN')
    seedStores()
    const tSettings = i18n.getFixedT('zh-CN', 'settings')
    const tReport = i18n.getFixedT('zh-CN', 'report')

    const { rerender } = render(
      <>
        <RecordPerformance />
        <RecordingPill />
      </>,
    )

    const button = document.querySelector<HTMLButtonElement>('[data-perf-record-button]')
    expect(button).not.toBeNull()
    expect(button?.disabled).toBe(false)
    expect(button?.textContent).toBe(tSettings('advanced.perfRecord.start'))
    expect(document.querySelector('[data-recording-pill]')).toBeNull()

    // Active independent perf recording shows timer, Stop button, and blue perf pill.
    act(() => {
      useReportStore.setState({
        perfRecording: { startedAt: Date.now() - 5_000, endsAt: Date.now() + 60_000 },
      })
    })
    rerender(
      <>
        <RecordPerformance />
        <RecordingPill />
      </>,
    )
    expect(button?.textContent).toBe(tSettings('advanced.perfRecord.stop'))
    const perfPill = document.querySelector('[data-recording-pill="perf"]')
    expect(perfPill).not.toBeNull()
    expect(perfPill?.textContent).toContain(tReport('perfRecording.label'))
    expect(document.querySelectorAll('[data-recording-pill]')).toHaveLength(1)

    // When steps recording is active, perf row disables cleanly and only the steps pill renders.
    act(() => {
      useReportStore.setState({
        recording: { startedAt: Date.now() - 3_000, endsAt: Date.now() + 60_000 },
        perfRecording: null,
      })
    })
    rerender(
      <>
        <RecordPerformance />
        <RecordingPill />
      </>,
    )
    expect(button?.disabled).toBe(true)
    expect(screen.getByText(tSettings('advanced.perfRecord.includedInSteps'))).toBeTruthy()
    expect(document.querySelector('[data-recording-pill="steps"]')).not.toBeNull()
    expect(document.querySelector('[data-recording-pill="perf"]')).toBeNull()
    expect(document.querySelectorAll('[data-recording-pill]')).toHaveLength(1)
  })
})
