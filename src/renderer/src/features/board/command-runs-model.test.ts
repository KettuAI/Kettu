import { describe, expect, it, vi } from 'vitest'
import type { BackgroundTaskView, ThreadEntry, ThreadState } from '@shared/thread'

vi.mock('@renderer/lib/platform', () => ({
  platform: 'darwin',
  isMac: true,
  isWindows: false,
  isWeb: false,
  isHosted: false,
}))

import { classifyLogLine, collectSessionCommandRuns, formatByteSize } from './command-runs-model'

function threadOf(entries: ThreadEntry[]): Pick<ThreadState, 'order' | 'byId'> {
  const order: string[] = []
  const byId: Record<string, ThreadEntry> = {}
  for (const entry of entries) {
    order.push(entry.id)
    byId[entry.id] = entry
  }
  return { order, byId }
}

function cmdTool(
  id: string,
  command: string,
  options: {
    description?: string
    status?: 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled'
    output?: string
  } = {},
): ThreadEntry {
  return {
    kind: 'tool',
    id,
    title: 'Run run_command',
    toolKind: 'execute',
    status: options.status ?? 'completed',
    rawInput: command,
    ...(options.description ? { description: options.description } : {}),
    content: options.output
      ? [{ type: 'markdown', markdown: `\`\`\`\n${options.output}\n\`\`\`` }]
      : [],
    locations: [],
    permission: null,
    permissionResult: null,
  }
}

describe('command-runs-model', () => {
  it('merges background tasks with all session shell tool entries while deduplicating by entryId', () => {
    const bgBuild: BackgroundTaskView = {
      id: 'build-1',
      kind: 'monitor',
      title: 'Build Kettu Release',
      command: 'xcodebuild -scheme Kettu build',
      status: 'running',
      startedAt: 20_000,
      endedAt: null,
      summary: null,
      entryId: 't:build-1',
      stopCapability: 'process_tree',
      outputReadable: true,
    }
    const bgTimer: BackgroundTaskView = {
      id: 'timer-1',
      kind: 'monitor',
      title: 'Check CI status',
      command: 'Timer: 15m',
      status: 'completed',
      startedAt: 10_000,
      endedAt: 15_000,
      summary: 'Fired',
      entryId: 't:timer-1',
      stopCapability: 'ask_agent',
      outputReadable: false,
      schedule: { mode: 'timer', durationSeconds: 900 },
    }
    const readTool: ThreadEntry = {
      kind: 'tool',
      id: 't:read-1',
      title: 'Read file',
      toolKind: 'read',
      status: 'completed',
      content: [],
      locations: [{ path: '/repo/README.md' }],
      permission: null,
      permissionResult: null,
    }

    const thread = threadOf([
      cmdTool('t:sync-1', 'git fetch origin dev', {
        description: 'Sync git worktree',
        status: 'completed',
        output: 'From github.com:KettuAI/ios\nHEAD updated',
      }),
      readTool,
      cmdTool('t:test-1', 'swift test', {
        description: 'Run unit tests',
        status: 'failed',
        output: 'Exit code 1\nerror: assertion failed',
      }),
      cmdTool('t:build-1', 'xcodebuild -scheme Kettu build', {
        description: 'Build Kettu Release',
        status: 'in_progress',
        output: 'CompileSwift normal arm64 App.swift',
      }),
    ])

    const runs = collectSessionCommandRuns({
      sessionId: 's-1',
      backgroundTasks: [bgTimer, bgBuild],
      thread,
      projectPath: '/repo',
      harness: 'claude-code',
    })

    // 非命令的 readTool 不应混入；t:build-1 与 bgBuild 按 entryId 去重合并为 1 条。
    expect(runs.map((r) => r.id)).toEqual(['build-1', 'timer-1', 't:test-1', 't:sync-1'])

    const build = runs[0]!
    expect(build.isBackground).toBe(true)
    expect(build.outputReadable).toBe(true)
    expect(build.stopCapability).toBe('process_tree')
    expect(build.entryOutput).toBe('CompileSwift normal arm64 App.swift')

    const timer = runs[1]!
    expect(timer.isSchedule).toBe(true)
    expect(timer.outputReadable).toBe(false)

    const failedTest = runs[2]!
    expect(failedTest.isBackground).toBe(false)
    expect(failedTest.status).toBe('failed')
    expect(failedTest.exitCode).toBe(1)
    expect(failedTest.entryOutput).toBe('error: assertion failed')
  })

  it('classifies ANSI-colored log lines into error, warn, and normal levels', () => {
    expect(classifyLogLine('\x1b[31m  ✗ error: XCTAssertEqual failed\x1b[0m')).toBe('error')
    expect(classifyLogLine('Command exited with code 2.')).toBe('error')
    expect(classifyLogLine('  warning: deprecated API in Foo.swift')).toBe('warn')
    expect(classifyLogLine('Stopped by user via host process tree.')).toBe('warn')
    expect(classifyLogLine('CompileSwift normal arm64 Foo.swift')).toBe('normal')
    expect(classifyLogLine('   ')).toBe('normal')
  })

  it('formats byte sizes cleanly across B, KB, and MB ranges', () => {
    expect(formatByteSize(0)).toBe('0 B')
    expect(formatByteSize(512)).toBe('512 B')
    expect(formatByteSize(28 * 1024 + 410)).toBe('28.4 KB')
    expect(formatByteSize(2 * 1024 * 1024)).toBe('2.00 MB')
  })
})
