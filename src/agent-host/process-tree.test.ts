// Tests for Windows taskkill resolution, quit timeout limits, and deduplicated stop/kill teardown.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawnAgent } from './agent-process'
import {
  findCommandRoots,
  parseCimWithCommand,
  parsePsWithCommand,
  processControl,
  safeSubtreeSignalTargets,
  stopCommandInTree,
  toolLimits,
  type ProcessControl,
  type ProcessRow,
} from './process-tree'

const originalSystemRoot = process.env.SystemRoot

afterEach(() => {
  if (originalSystemRoot === undefined) delete process.env.SystemRoot
  else process.env.SystemRoot = originalSystemRoot
})

describe('Windows taskkill control', () => {
  it('uses a 1500 ms quit taskkill timeout on win32 and resolves SystemRoot taskkill.exe', async () => {
    expect(toolLimits('win32').quitTaskkillMs).toBe(1_500)
    expect(toolLimits('darwin').quitTaskkillMs).toBe(500)

    process.env.SystemRoot = 'C:\\Windows'
    const calls: { file: string; args: string[]; timeoutMs: number }[] = []
    const control = processControl('win32', {
      run: async (file, args, timeoutMs) => {
        calls.push({ file, args, timeoutMs })
        return ''
      },
    })

    await control.taskkill([1234], { quitting: true })
    expect(calls).toEqual([
      {
        file: 'C:\\Windows\\System32\\taskkill.exe',
        args: ['/T', '/F', '/PID', '1234'],
        timeoutMs: 1_500,
      },
    ])
  })

  it('falls back to taskkill on PATH when SystemRoot is unset', async () => {
    delete process.env.SystemRoot
    const calls: string[] = []
    const control = processControl('win32', {
      run: async (file) => {
        calls.push(file)
        return ''
      },
    })

    await control.taskkill([42], { quitting: false })
    expect(calls).toEqual(['taskkill'])
  })

  it('does not spawn a duplicate concurrent taskkill when quit kill() overlaps stop()', async () => {
    let releaseTaskkill!: () => void
    const taskkillStarted = new Promise<void>((resolve) => {
      releaseTaskkill = resolve
    })
    let finishTaskkill!: () => void
    const taskkillCalls: number[][] = []
    const events: string[] = []

    const fakeControl: ProcessControl = {
      platform: 'win32',
      list: async () => [],
      kill: () => {},
      taskkill: async (pids) => {
        taskkillCalls.push(pids)
        releaseTaskkill()
        await new Promise<void>((resolve) => {
          finishTaskkill = resolve
        })
      },
      delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    }

    // Spawn a short-lived script that ignores stdin EOF until killed explicitly by the test.
    const agent = spawnAgent(
      {
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 10000)'],
        env: {},
        shell: false,
        display: { command: process.execPath, args: [], env: {} },
      },
      {
        platform: 'win32',
        env: {},
        cwd: process.cwd(),
        onStderr: () => {},
        onEvent: (event) => events.push(event),
        timings: { eofMs: 20, termMs: 100 },
        control: fakeControl,
      },
    )

    try {
      const stopPromise = agent.stop({ quitting: true })
      await taskkillStarted
      expect(taskkillCalls).toHaveLength(1)

      // Calling kill() while stop()'s taskkill is still in flight must not spawn a second taskkill.
      const killPromise = agent.kill()
      await vi.waitFor(() => expect(taskkillCalls).toHaveLength(1))

      // Simulate the process exiting as the first taskkill finishes.
      agent.child.kill('SIGKILL')
      finishTaskkill()
      await Promise.all([stopPromise, killPromise])

      expect(taskkillCalls).toHaveLength(1)
      expect(events.filter((e) => e === 'taskkill')).toHaveLength(1)
    } finally {
      if (!agent.hasExited) agent.child.kill('SIGKILL')
    }
  })
})

describe('targeted background command termination in agent process tree', () => {
  it('parses ps and CIM listings with full command lines', () => {
    const now = 1_000_000
    const psRows = parsePsWithCommand(
      [
        '  100     1   100   00:10 /usr/local/bin/agy acp',
        '  101   100   100   00:05 /bin/zsh -c pnpm dev --port 5173',
        '  102   101   100   00:04 node /repo/node_modules/.bin/vite --port 5173',
      ].join('\n'),
      now,
    )
    expect(psRows).toEqual([
      { pid: 100, ppid: 1, pgid: 100, startedAt: now - 10_000, command: '/usr/local/bin/agy acp' },
      {
        pid: 101,
        ppid: 100,
        pgid: 100,
        startedAt: now - 5_000,
        command: '/bin/zsh -c pnpm dev --port 5173',
      },
      {
        pid: 102,
        ppid: 101,
        pgid: 100,
        startedAt: now - 4_000,
        command: 'node /repo/node_modules/.bin/vite --port 5173',
      },
    ])

    const cimRows = parseCimWithCommand(
      '200\t100\t133500000000000000\tcmd.exe /c pnpm dev --port 5173\r\n',
    )
    expect(cimRows).toHaveLength(1)
    expect(cimRows[0]).toMatchObject({
      pid: 200,
      ppid: 100,
      pgid: 200,
      command: 'cmd.exe /c pnpm dev --port 5173',
    })
  })

  it('never signals shared agent process group when stopping a child command', async () => {
    const now = 500_000
    const rows: ProcessRow[] = [
      { pid: 100, ppid: 1, pgid: 100, startedAt: now - 60_000, command: 'agy acp' },
      // 与 agy 根进程共享 pgid=100 的后台壳进程与子进程
      {
        pid: 201,
        ppid: 100,
        pgid: 100,
        startedAt: now - 2_000,
        command: '/bin/zsh -c pnpm dev --port 5173',
      },
      {
        pid: 202,
        ppid: 201,
        pgid: 100,
        startedAt: now - 1_500,
        command: 'node vite --port 5173',
      },
    ]

    const safeTargets = safeSubtreeSignalTargets([rows[1]!, rows[2]!], rows)
    expect(safeTargets).toEqual([201, 202])
    expect(safeTargets).not.toContain(-100)

    const signals: { target: number; signal: NodeJS.Signals | 0 }[] = []
    const alivePids = new Set([100, 201, 202])
    const control: ProcessControl = {
      platform: 'darwin',
      list: async () => rows,
      listWithCommand: async () => rows,
      kill: (target, signal) => {
        signals.push({ target, signal })
        if (signal === 0) {
          if (!alivePids.has(target)) {
            throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
          }
          return
        }
        if (signal === 'SIGTERM' && target === 201) alivePids.delete(201)
        if (signal === 'SIGKILL') alivePids.delete(target)
      },
      taskkill: async () => {},
      delay: async () => {},
    }

    const result = await stopCommandInTree(
      control,
      { pid: 100, startedAt: now - 60_000 },
      'pnpm dev --port 5173',
      now - 2_000,
      200,
    )
    expect(result).toEqual({ status: 'stopped', pids: [201, 202], failures: [] })
    // 绝不能向共享进程组 -100 或根进程 100 发任何终止信号
    expect(signals.some((s) => s.target === -100 || s.target === 100)).toBe(false)
    expect(signals).toContainEqual({ target: 201, signal: 'SIGTERM' })
    expect(signals).toContainEqual({ target: 202, signal: 'SIGTERM' })
    // 未响应 SIGTERM 的 202 会收到 SIGKILL
    expect(signals).toContainEqual({ target: 202, signal: 'SIGKILL' })
  })

  it('signals dedicated child process group and refuses ambiguous matches', async () => {
    const now = 500_000
    const dedicatedRows: ProcessRow[] = [
      { pid: 100, ppid: 1, pgid: 100, startedAt: now - 60_000, command: 'agy acp' },
      {
        pid: 301,
        ppid: 100,
        pgid: 301,
        startedAt: now - 3_000,
        command: '/bin/zsh -c sleep 300',
      },
      {
        pid: 302,
        ppid: 301,
        pgid: 301,
        startedAt: now - 2_900,
        command: 'sleep 300',
      },
    ]
    expect(safeSubtreeSignalTargets([dedicatedRows[1]!, dedicatedRows[2]!], dedicatedRows)).toEqual(
      [-301],
    )

    const ambiguousRows: ProcessRow[] = [
      { pid: 100, ppid: 1, pgid: 100, startedAt: now - 60_000, command: 'agy acp' },
      { pid: 401, ppid: 100, pgid: 401, startedAt: now - 2_000, command: '/bin/zsh -c pnpm dev' },
      { pid: 402, ppid: 100, pgid: 402, startedAt: now - 1_500, command: '/bin/zsh -c pnpm dev' },
    ]
    const roots = findCommandRoots(
      ambiguousRows,
      { pid: 100, startedAt: now - 60_000 },
      'darwin',
      'pnpm dev',
      now - 1_800,
    )
    expect(roots.map((r) => r.pid)).toEqual([401, 402])

    const killed: number[] = []
    const result = await stopCommandInTree(
      {
        platform: 'darwin',
        list: async () => ambiguousRows,
        listWithCommand: async () => ambiguousRows,
        kill: (target) => {
          killed.push(target)
        },
        taskkill: async () => {},
        delay: async () => {},
      },
      { pid: 100, startedAt: now - 60_000 },
      'pnpm dev',
      now - 1_800,
    )
    expect(result).toEqual({ status: 'ambiguous', pids: [401, 402] })
    expect(killed).toEqual([])
  })
})
