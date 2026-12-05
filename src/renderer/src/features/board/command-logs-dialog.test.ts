import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { BackgroundTaskView } from '@shared/thread'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}))

vi.mock('@renderer/lib/platform', () => ({
  platform: 'darwin',
  isMac: true,
  isWindows: false,
  isWeb: false,
  isHosted: false,
}))

vi.mock('@renderer/lib/host', () => ({
  host: vi.fn().mockResolvedValue({ output: '', truncated: false }),
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

vi.mock('@renderer/stores/reveal', () => ({
  revealMessage: vi.fn(),
}))

vi.mock('@renderer/components/ui/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? createElement('div', { 'data-mock-dialog': 'true' }, children) : null,
  DialogContent: ({ className, children }: { className?: string; children?: ReactNode }) =>
    createElement('div', { className }, children),
  DialogTitle: ({ className, children }: { className?: string; children?: ReactNode }) =>
    createElement('h2', { className }, children),
}))

import { CommandLogsDialog } from './command-logs-dialog'
import type { SessionCommandRun } from './command-runs-model'
import { TaskDetail } from './task-detail'

describe('TaskDetail inline preview & CommandLogsDialog', () => {
  it('renders clickable live log preview box, clamped long command, and Full log button inside TaskDetail', () => {
    const task: BackgroundTaskView = {
      id: 'build-1',
      kind: 'monitor',
      title: 'Build Kettu Release',
      command:
        'cd /Users/dev/KettuAI/ios-worktrees/device-build && xcodebuild -project Kettu.xcodeproj -scheme Kettu -configuration Release build',
      status: 'running',
      startedAt: 10_000,
      endedAt: null,
      summary: null,
      entryId: 't:build-1',
      stopCapability: 'process_tree',
      outputReadable: true,
    }

    const html = renderToStaticMarkup(
      createElement(TaskDetail, {
        task,
        output: { text: 'CompileSwift normal arm64 App.swift\n', truncated: false, error: null },
        onOpenLogs: () => {},
      }),
    )

    expect(html).toContain('kb-log-box--clickable')
    expect(html).toContain('kb-detail__command--clamped')
    expect(html).toContain('CompileSwift normal arm64 App.swift')
    expect(html).toContain('actions.fullLog')
    expect(html).toContain('actions.expandLog')
    expect(html).toContain('detail.stopViaProcessTreeShort')
  })

  it('defaults Wrap to enabled, lists all session command runs, classifies warning/error lines, and handles Timer empty state', () => {
    const runs: SessionCommandRun[] = [
      {
        id: 't:test-1',
        entryId: 't:test-1',
        title: 'Run unit tests',
        command: 'swift test --filter KettuCoreTests',
        kind: 'shell',
        status: 'failed',
        exitCode: 1,
        startedAt: 10_000,
        endedAt: 28_000,
        durationMs: 18_000,
        stopCapability: 'none',
        outputReadable: false,
        entryOutput:
          'CompileSwift normal arm64 Foo.swift\nwarning: deprecated API\nerror: assertion failed\n',
        summary: null,
        isSchedule: false,
        isBackground: false,
        seq: 2,
      },
      {
        id: 'timer-1',
        taskId: 'timer-1',
        entryId: 't:timer-1',
        title: 'Check CI status',
        command: 'Timer: 15m',
        kind: 'timer',
        status: 'completed',
        exitCode: null,
        startedAt: 5_000,
        endedAt: 8_000,
        durationMs: 3_000,
        stopCapability: 'ask_agent',
        outputReadable: false,
        entryOutput: null,
        summary: 'Fired',
        schedule: { mode: 'timer', durationSeconds: 900, condition: 'any' },
        isSchedule: true,
        isBackground: true,
        seq: 1,
      },
    ]

    const htmlLog = renderToStaticMarkup(
      createElement(CommandLogsDialog, {
        sessionId: 's1',
        runs,
        openRunId: 't:test-1',
        onOpenChange: () => {},
        onSelectRun: () => {},
      }),
    )

    // 1. 默认开启自动换行（Wrap）
    expect(htmlLog).toContain('data-wrap="true"')
    // 2. 左栏展示全部记录，右栏渲染命令输出与错误/警告行级别
    expect(htmlLog).toContain('Run unit tests')
    expect(htmlLog).toContain('Check CI status')
    expect(htmlLog).toContain('data-level="warn"')
    expect(htmlLog).toContain('data-level="error"')
    expect(htmlLog).toContain('actions.locateInChat')

    // 3. 切到无日志 Timer 任务时展示结构化空态，不渲染日志工具栏
    const htmlTimer = renderToStaticMarkup(
      createElement(CommandLogsDialog, {
        sessionId: 's1',
        runs,
        openRunId: 'timer-1',
        onOpenChange: () => {},
        onSelectRun: () => {},
      }),
    )
    expect(htmlTimer).not.toContain('kl-toolbar')
    expect(htmlTimer).toContain('logs.noLogTitle')
    expect(htmlTimer).toContain('One-shot timer')
  })
})
