// Tests for Windows taskkill resolution, quit timeout limits, and deduplicated stop/kill teardown.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawnAgent } from './agent-process'
import { AgentTrees } from './agent-trees'
import {
  findCommandRoots,
  findUniqueDirectChild,
  parseCimWithCommand,
  parsePsWithCommand,
  processControl,
  safeSubtreeSignalTargets,
  stopCommandInTree,
  stopTrees,
  terminateTrees,
  toolLimits,
  treeOf,
  type ProcessControl,
  type ProcessRow,
} from './process-tree'
import { agentProcessesFile } from './storage'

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

  it('matches expanded macOS Framework Python and absolute interpreter paths without touching sibling processes', async () => {
    const now = 600_000
    const rows: ProcessRow[] = [
      { pid: 100, ppid: 1, pgid: 100, startedAt: now - 60_000, command: 'agy acp' },
      // 与 #4358 一致：macOS CommandLineTools Framework Python 路径展开，argv[0] 由 python3 变为 Python
      {
        pid: 501,
        ppid: 100,
        pgid: 501,
        startedAt: now - 2_000,
        command:
          '/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python -m http.server 8765 --bind 127.0.0.1',
      },
      // 同进程树下端口不同的兄弟 Python 进程，绝不可误匹配或误杀
      {
        pid: 502,
        ppid: 100,
        pgid: 502,
        startedAt: now - 2_000,
        command:
          '/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python -m http.server 8766 --bind 127.0.0.1',
      },
      // 同端口但缺少 --bind 参数的兄弟进程
      {
        pid: 503,
        ppid: 100,
        pgid: 503,
        startedAt: now - 2_000,
        command:
          '/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python -m http.server 8765',
      },
      // 同参数但解释器家族不同（node）的兄弟进程
      {
        pid: 504,
        ppid: 100,
        pgid: 504,
        startedAt: now - 2_000,
        command: '/opt/homebrew/bin/node -m http.server 8765 --bind 127.0.0.1',
      },
    ]

    const roots = findCommandRoots(
      rows,
      { pid: 100, startedAt: now - 60_000 },
      'darwin',
      'python3 -m http.server 8765 --bind 127.0.0.1',
      now - 2_000,
    )
    expect(roots.map((row) => row.pid)).toEqual([501])

    const signals: { target: number; signal: NodeJS.Signals | 0 }[] = []
    const alivePids = new Set([100, 501, 502, 503, 504])
    const result = await stopCommandInTree(
      {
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
          if (target === -501) alivePids.delete(501)
        },
        taskkill: async () => {},
        delay: async () => {},
      },
      { pid: 100, startedAt: now - 60_000 },
      'python3 -m http.server 8765 --bind 127.0.0.1',
      now - 2_000,
    )
    expect(result).toEqual({ status: 'stopped', pids: [501], failures: [] })
    expect(signals).toContainEqual({ target: -501, signal: 'SIGTERM' })
    // 确认兄弟进程 502 / 503 / 504 完全不受影响
    expect(alivePids.has(502)).toBe(true)
    expect(alivePids.has(503)).toBe(true)
    expect(alivePids.has(504)).toBe(true)
  })

  it('matches shell wrappers, cd/env/exec/nohup prefixes, redirections, quoted inline scripts, and Windows spaced paths', () => {
    const now = 700_000
    const root = { pid: 100, startedAt: now - 60_000 }

    // 1. cd + env + 尾部重定向的命令在 zsh tail-exec 后仅剩 Python 进程
    const cdEnvRows: ProcessRow[] = [
      { pid: 100, ppid: 1, pgid: 100, startedAt: now - 60_000, command: 'agy acp' },
      {
        pid: 601,
        ppid: 100,
        pgid: 601,
        startedAt: now - 1_000,
        command:
          '/opt/homebrew/Frameworks/Python.framework/Versions/3.12/Resources/Python.app/Contents/MacOS/Python -m http.server 8765 --bind 127.0.0.1',
      },
    ]
    expect(
      findCommandRoots(
        cdEnvRows,
        root,
        'darwin',
        'cd "/Users/me/My Site" && PORT=8765 env -u PYTHONPATH nohup python3 -m http.server 8765 --bind 127.0.0.1 > /tmp/http.log 2>&1 &',
        now - 1_000,
      ).map((r) => r.pid),
    ).toEqual([601])

    // 2. 带单引号含分号的 inline 脚本（ps 扁平拼接后不再有引号，不能被分号误切）
    const inlineRows: ProcessRow[] = [
      { pid: 100, ppid: 1, pgid: 100, startedAt: now - 60_000, command: 'agy acp' },
      {
        pid: 602,
        ppid: 100,
        pgid: 602,
        startedAt: now - 1_000,
        command:
          '/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python -c import time; time.sleep(60)',
      },
    ]
    expect(
      findCommandRoots(
        inlineRows,
        root,
        'darwin',
        "python3 -c 'import time; time.sleep(60)'",
        now - 1_000,
      ).map((r) => r.pid),
    ).toEqual([602])

    // 3. /usr/bin/env 与 sh -c 包装 + node 绝对路径展开
    const nodeRows: ProcessRow[] = [
      { pid: 100, ppid: 1, pgid: 100, startedAt: now - 60_000, command: 'agy acp' },
      {
        pid: 603,
        ppid: 100,
        pgid: 603,
        startedAt: now - 1_000,
        command: '/usr/bin/env /opt/homebrew/bin/node server.js --port 3000',
      },
    ]
    expect(
      findCommandRoots(
        nodeRows,
        root,
        'darwin',
        'sh -c "node server.js --port 3000"',
        now - 1_000,
      ).map((r) => r.pid),
    ).toEqual([603])

    // 4. Runtime + Script 展开（pnpm -> node .../pnpm.cjs，uv run 降级匹配内层 Python）
    const runtimeScriptRows: ProcessRow[] = [
      { pid: 100, ppid: 1, pgid: 100, startedAt: now - 60_000, command: 'agy acp' },
      {
        pid: 604,
        ppid: 100,
        pgid: 604,
        startedAt: now - 1_000,
        command:
          '/opt/homebrew/bin/node /opt/homebrew/lib/node_modules/pnpm/bin/pnpm.cjs dev --port 5173',
      },
      {
        pid: 605,
        ppid: 100,
        pgid: 605,
        startedAt: now - 1_000,
        command:
          '/opt/homebrew/bin/node /opt/homebrew/lib/node_modules/pnpm/bin/pnpm.cjs dev --port 5174',
      },
      {
        pid: 606,
        ppid: 100,
        pgid: 606,
        startedAt: now - 1_000,
        command: '/Users/me/.venv/bin/python -m uvicorn app:app --port 8000',
      },
    ]
    expect(
      findCommandRoots(runtimeScriptRows, root, 'darwin', 'pnpm dev --port 5173', now - 1_000).map(
        (r) => r.pid,
      ),
    ).toEqual([604])
    expect(
      findCommandRoots(
        runtimeScriptRows,
        root,
        'darwin',
        'uv run python3 -m uvicorn app:app --port 8000',
        now - 1_000,
      ).map((r) => r.pid),
    ).toEqual([606])

    // 5. Windows 含空格无引号 / 带引号绝对路径与 cmd.exe /c 包装
    const winRows: ProcessRow[] = [
      { pid: 100, ppid: 1, pgid: 100, startedAt: now - 60_000, command: 'agy.exe acp' },
      {
        pid: 701,
        ppid: 100,
        pgid: 701,
        startedAt: now - 1_000,
        command: 'C:\\Program Files\\Python312\\python.exe -m http.server 8765 --bind 127.0.0.1',
      },
      {
        pid: 702,
        ppid: 100,
        pgid: 702,
        startedAt: now - 1_000,
        command:
          'C:\\Windows\\system32\\cmd.exe /d /s /c "C:\\Program Files\\nodejs\\node.exe server.js --port 3000"',
      },
    ]
    expect(
      findCommandRoots(
        winRows,
        root,
        'win32',
        'python3 -m http.server 8765 --bind 127.0.0.1',
        now - 1_000,
      ).map((r) => r.pid),
    ).toEqual([701])
    expect(
      findCommandRoots(winRows, root, 'win32', 'node server.js --port 3000', now - 1_000).map(
        (r) => r.pid,
      ),
    ).toEqual([702])
  })

  it('prevents false positives across argument prefixes, conflicting cd/env, conflicting python major versions, and ambiguous expanded siblings', async () => {
    const now = 800_000
    const root = { pid: 100, startedAt: now - 60_000 }

    // 1. 前缀重叠命令（pnpm dev 绝不误匹配 pnpm dev --port 5174）
    const prefixRows: ProcessRow[] = [
      { pid: 100, ppid: 1, pgid: 100, startedAt: now - 60_000, command: 'agy acp' },
      {
        pid: 801,
        ppid: 100,
        pgid: 801,
        startedAt: now - 1_000,
        command: '/bin/zsh -c pnpm dev --port 5174',
      },
    ]
    expect(findCommandRoots(prefixRows, root, 'darwin', 'pnpm dev', now - 1_000)).toEqual([])

    // 2. 显式 cd 目录冲突（cd /dirA 绝不误杀仍在跑的 cd /dirB 兄弟壳进程）
    const conflictRows: ProcessRow[] = [
      { pid: 100, ppid: 1, pgid: 100, startedAt: now - 60_000, command: 'agy acp' },
      {
        pid: 802,
        ppid: 100,
        pgid: 802,
        startedAt: now - 1_000,
        command: '/bin/zsh -c cd /dirB && python3 -m http.server 8765',
      },
      {
        pid: 803,
        ppid: 100,
        pgid: 803,
        startedAt: now - 1_000,
        command: '/bin/zsh -c PORT=8766 node server.js',
      },
      {
        pid: 804,
        ppid: 100,
        pgid: 804,
        startedAt: now - 1_000,
        command: '/usr/bin/python2 -m SimpleHTTPServer 8769',
      },
    ]
    expect(
      findCommandRoots(
        conflictRows,
        root,
        'darwin',
        'cd /dirA && python3 -m http.server 8765',
        now - 1_000,
      ),
    ).toEqual([])
    expect(
      findCommandRoots(conflictRows, root, 'darwin', 'PORT=8765 node server.js', now - 1_000),
    ).toEqual([])
    expect(
      findCommandRoots(
        conflictRows,
        root,
        'darwin',
        'python3 -m SimpleHTTPServer 8769',
        now - 1_000,
      ),
    ).toEqual([])

    // 3. 两个完全相同参数与时间窗内的展开兄弟进程必须返回 ambiguous 且不发任何信号
    const ambiguousExpanded: ProcessRow[] = [
      { pid: 100, ppid: 1, pgid: 100, startedAt: now - 60_000, command: 'agy acp' },
      {
        pid: 811,
        ppid: 100,
        pgid: 811,
        startedAt: now - 1_200,
        command: '/Library/.../Python.app/Contents/MacOS/Python -m http.server 8765',
      },
      {
        pid: 812,
        ppid: 100,
        pgid: 812,
        startedAt: now - 1_000,
        command: '/Library/.../Python.app/Contents/MacOS/Python -m http.server 8765',
      },
    ]
    const killed: number[] = []
    const res = await stopCommandInTree(
      {
        platform: 'darwin',
        list: async () => ambiguousExpanded,
        listWithCommand: async () => ambiguousExpanded,
        kill: (target) => {
          killed.push(target)
        },
        taskkill: async () => {},
        delay: async () => {},
      },
      root,
      'python3 -m http.server 8765',
      now - 1_100,
    )
    expect(res).toEqual({ status: 'ambiguous', pids: [811, 812] })
    expect(killed).toEqual([])
  })

  it('uses boundProcess to stop reparented processes, report already-exited tasks safely without killing reused PIDs, and surface signal failures', async () => {
    const now = 900_000
    const root = { pid: 100, startedAt: now - 60_000 }

    // 1. 已绑定进程已被 OS 回收，同一 PID 被启动时间完全不同的无关进程复用 -> 返回 exited 且绝不发信号
    const reusedPidRows: ProcessRow[] = [
      { pid: 100, ppid: 1, pgid: 100, startedAt: now - 60_000, command: 'agy acp' },
      { pid: 901, ppid: 1, pgid: 901, startedAt: now - 500, command: '/usr/bin/unrelated-app' },
    ]
    const killedOnExited: number[] = []
    const exited = await stopCommandInTree(
      {
        platform: 'darwin',
        list: async () => reusedPidRows,
        listWithCommand: async () => reusedPidRows,
        kill: (target) => {
          killedOnExited.push(target)
        },
        taskkill: async () => {},
        delay: async () => {},
      },
      root,
      'python3 -m http.server 8765',
      now - 20_000,
      { boundProcess: { pid: 901, startedAt: now - 20_000 } },
    )
    expect(exited).toEqual({ status: 'exited', pid: 901 })
    expect(killedOnExited).toEqual([])

    // 2. 当发信号遭遇 EPERM 且目标进程仍存活时返回 failed（即使通过 -pgid 合并了多个 pid）
    const epermRows: ProcessRow[] = [
      { pid: 100, ppid: 1, pgid: 100, startedAt: now - 60_000, command: 'agy acp' },
      { pid: 910, ppid: 100, pgid: 910, startedAt: now - 1_000, command: '/bin/zsh -c sleep 300' },
      { pid: 911, ppid: 910, pgid: 910, startedAt: now - 900, command: 'sleep 300' },
    ]
    const failed = await stopCommandInTree(
      {
        platform: 'darwin',
        list: async () => epermRows,
        listWithCommand: async () => epermRows,
        kill: (_target, signal) => {
          if (signal === 0) return
          throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' })
        },
        taskkill: async () => {},
        delay: async () => {},
      },
      root,
      'sleep 300',
      now - 1_000,
      { graceMs: 0 },
    )
    expect(failed.status).toBe('failed')
    if (failed.status === 'failed') {
      expect(failed.pids).toEqual([910, 911])
      expect(failed.failures[0]?.error).toContain('Operation not permitted')
    }
  })

  it('matches and stops Maven (mvn/mvnw -> plexus-classworlds) and Volta (volta run npm run ...) launcher trees without touching siblings (#5202)', async () => {
    const now = 1_000_000
    const root = { pid: 61882, startedAt: now - 60_000 }

    const rows: ProcessRow[] = [
      { pid: 61882, ppid: 1, pgid: 61882, startedAt: now - 60_000, command: 'agy acp' },
      // 1. Maven `mvn spring-boot:run` 经过壳脚本 exec 后的真实进程树
      {
        pid: 62193,
        ppid: 61882,
        pgid: 62193,
        startedAt: now - 2_000,
        command:
          '/Library/Java/JavaVirtualMachines/jdk-17.jdk/Contents/Home/bin/java -classpath /opt/apache-maven-3.5.0/boot/plexus-classworlds-2.5.2.jar -Dclassworlds.conf=/opt/apache-maven-3.5.0/bin/m2.conf -Dmaven.home=/opt/apache-maven-3.5.0 -Dmaven.multiModuleProjectDirectory=/Users/dev/My App org.codehaus.plexus.classworlds.launcher.Launcher spring-boot:run',
      },
      {
        pid: 62216,
        ppid: 62193,
        pgid: 62193,
        startedAt: now - 1_500,
        command:
          '/Library/Java/JavaVirtualMachines/jdk-17.jdk/Contents/Home/bin/java -cp /app com.example.DemoApplication',
      },
      // 另一个不同目标的 Maven 兄弟进程，绝不可误匹配
      {
        pid: 62199,
        ppid: 61882,
        pgid: 62199,
        startedAt: now - 2_000,
        command:
          '/Library/Java/JavaVirtualMachines/jdk-17.jdk/Contents/Home/bin/java -classpath /opt/apache-maven-3.5.0/boot/plexus-classworlds-2.5.2.jar org.codehaus.plexus.classworlds.launcher.Launcher test',
      },
      // 2. Volta shim 包装的 `npm run dev` 真实进程树
      {
        pid: 62222,
        ppid: 61882,
        pgid: 62222,
        startedAt: now - 2_000,
        command: '/opt/homebrew/Cellar/volta/2.0.2/libexec/bin/volta run npm run dev',
      },
      {
        pid: 62226,
        ppid: 62222,
        pgid: 62222,
        startedAt: now - 1_800,
        command: 'npm',
      },
      {
        pid: 62229,
        ppid: 62226,
        pgid: 62222,
        startedAt: now - 1_500,
        command: 'node /repo/node_modules/.bin/vue-cli-service serve',
      },
      // 另一个不同脚本的 Volta 兄弟进程，绝不可误匹配
      {
        pid: 62230,
        ppid: 61882,
        pgid: 62230,
        startedAt: now - 2_000,
        command: '/opt/homebrew/Cellar/volta/2.0.2/libexec/bin/volta run npm run preview',
      },
      // 3. 树外的无关 Volta 进程（ppid=1），绝不可被选中
      {
        pid: 99999,
        ppid: 1,
        pgid: 99999,
        startedAt: now - 2_000,
        command: '/opt/homebrew/Cellar/volta/2.0.2/libexec/bin/volta run npm run dev',
      },
    ]

    expect(
      findCommandRoots(rows, root, 'darwin', 'mvn spring-boot:run', now - 2_000).map((r) => r.pid),
    ).toEqual([62193])
    expect(
      findCommandRoots(rows, root, 'darwin', './mvnw spring-boot:run', now - 2_000).map(
        (r) => r.pid,
      ),
    ).toEqual([62193])
    expect(
      findCommandRoots(rows, root, 'darwin', 'cd /repo && npm run dev', now - 2_000).map(
        (r) => r.pid,
      ),
    ).toEqual([62222])
    expect(
      findCommandRoots(rows, root, 'darwin', 'volta run --node 20 npm run dev', now - 2_000).map(
        (r) => r.pid,
      ),
    ).toEqual([62222])

    // 验证 stopCommandInTree 完整停止 Maven 子树与 Volta 子树，且完全不触碰根进程或兄弟进程
    const alivePids = new Set(rows.map((r) => r.pid))
    const signals: { target: number; signal: NodeJS.Signals | 0 }[] = []
    const control: ProcessControl = {
      platform: 'darwin',
      list: async () => rows.filter((r) => alivePids.has(r.pid)),
      listWithCommand: async () => rows.filter((r) => alivePids.has(r.pid)),
      kill: (target, signal) => {
        signals.push({ target, signal })
        if (signal === 0) {
          if (!alivePids.has(target)) {
            throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
          }
          return
        }
        if (target < 0) {
          const pgid = -target
          for (const r of rows) {
            if (r.pgid === pgid) alivePids.delete(r.pid)
          }
        } else {
          alivePids.delete(target)
        }
      },
      taskkill: async () => {},
      delay: async () => {},
    }

    const mvnRes = await stopCommandInTree(control, root, 'mvn spring-boot:run', now - 2_000, 100)
    expect(mvnRes).toEqual({ status: 'stopped', pids: [62193, 62216], failures: [] })
    expect(alivePids.has(61882)).toBe(true)
    expect(alivePids.has(62199)).toBe(true)
    expect(alivePids.has(62222)).toBe(true)

    const voltaRes = await stopCommandInTree(control, root, 'npm run dev', now - 2_000, 100)
    expect(voltaRes).toEqual({ status: 'stopped', pids: [62222, 62226, 62229], failures: [] })
    expect(alivePids.has(61882)).toBe(true)
    expect(alivePids.has(62230)).toBe(true)
    expect(alivePids.has(99999)).toBe(true)
  })

  it('supports Windows spaced Java paths for Maven/Gradle and other version managers (mise/fnm/asdf)', () => {
    const now = 1_100_000
    const root = { pid: 100, startedAt: now - 60_000 }

    const winRows: ProcessRow[] = [
      { pid: 100, ppid: 1, pgid: 100, startedAt: now - 60_000, command: 'agy.exe acp' },
      {
        pid: 201,
        ppid: 100,
        pgid: 201,
        startedAt: now - 1_000,
        command:
          'C:\\Program Files\\Java\\jdk-17\\bin\\java.exe -classpath C:\\maven\\boot\\plexus-classworlds-2.7.0.jar org.codehaus.plexus.classworlds.launcher.Launcher spring-boot:run',
      },
      {
        pid: 202,
        ppid: 100,
        pgid: 202,
        startedAt: now - 1_000,
        command:
          'C:\\Program Files\\Java\\jdk-17\\bin\\java.exe -cp C:\\repo\\gradle\\wrapper\\gradle-wrapper.jar org.gradle.wrapper.GradleWrapperMain bootRun',
      },
    ]
    expect(
      findCommandRoots(winRows, root, 'win32', 'mvn.cmd spring-boot:run', now - 1_000).map(
        (r) => r.pid,
      ),
    ).toEqual([201])
    expect(
      findCommandRoots(winRows, root, 'win32', 'gradlew.bat bootRun', now - 1_000).map(
        (r) => r.pid,
      ),
    ).toEqual([202])

    const unixRows: ProcessRow[] = [
      { pid: 100, ppid: 1, pgid: 100, startedAt: now - 60_000, command: 'agy acp' },
      {
        pid: 301,
        ppid: 100,
        pgid: 301,
        startedAt: now - 1_000,
        command: '/opt/homebrew/bin/fnm exec --using 20 npm run dev',
      },
      {
        pid: 302,
        ppid: 100,
        pgid: 302,
        startedAt: now - 1_000,
        command: '/opt/homebrew/bin/mise exec node@20 -- pnpm dev --port 4000',
      },
      {
        pid: 303,
        ppid: 100,
        pgid: 303,
        startedAt: now - 1_000,
        command: '/opt/homebrew/bin/asdf exec bundle exec rails server',
      },
    ]
    expect(
      findCommandRoots(unixRows, root, 'darwin', 'npm run dev', now - 1_000).map((r) => r.pid),
    ).toEqual([301])
    expect(
      findCommandRoots(unixRows, root, 'darwin', 'pnpm dev --port 4000', now - 1_000).map(
        (r) => r.pid,
      ),
    ).toEqual([302])
    expect(
      findCommandRoots(unixRows, root, 'darwin', 'bundle exec rails server', now - 1_000).map(
        (r) => r.pid,
      ),
    ).toEqual([303])
  })

  it('conservatively binds only a unique newly spawned direct child inside the startup window (#5202)', () => {
    const now = 1_200_000
    const root = { pid: 100, startedAt: now - 60_000 }
    const taskStartedAt = now - 1_000

    const rows: ProcessRow[] = [
      { pid: 100, ppid: 1, pgid: 100, startedAt: now - 60_000, command: 'agy acp' },
      // 早已存在的老子进程（不在启动时间窗内）
      { pid: 101, ppid: 100, pgid: 101, startedAt: now - 50_000, command: 'mcp-server' },
      // 已被其他任务绑定的直接子进程
      { pid: 102, ppid: 100, pgid: 102, startedAt: taskStartedAt, command: 'already-bound' },
      // 唯一未绑定的新建直接子进程
      {
        pid: 103,
        ppid: 100,
        pgid: 103,
        startedAt: taskStartedAt + 500,
        command: '/usr/bin/custom-daemon --cfg x',
      },
      // 其孙子进程（ppid !== root.pid，不应参与直接子进程计数）
      { pid: 104, ppid: 103, pgid: 103, startedAt: taskStartedAt + 700, command: 'worker' },
      // 进程树外的同时间窗进程（ppid=1），绝不可被绑定
      { pid: 105, ppid: 1, pgid: 105, startedAt: taskStartedAt + 200, command: 'external-app' },
    ]

    const unique = findUniqueDirectChild(rows, root, 'darwin', taskStartedAt, [
      { pid: 102, startedAt: taskStartedAt },
    ])
    expect(unique?.pid).toBe(103)

    // 未排除 102 时，时间窗内存在 2 个直接子进程 -> 保守返回 null
    expect(findUniqueDirectChild(rows, root, 'darwin', taskStartedAt, [])).toBeNull()

    // 所有直接子进程均已排除 -> 返回 null
    expect(
      findUniqueDirectChild(rows, root, 'darwin', taskStartedAt, [
        { pid: 102, startedAt: taskStartedAt },
        { pid: 103, startedAt: taskStartedAt + 500 },
      ]),
    ).toBeNull()
  })
})

describe('detached daemon exemption in process-tree (#7430)', () => {
  it('excludes detached process groups when excludeDetached is set while keeping default treeOf intact', async () => {
    const root = { pid: 100, startedAt: 10_000 }
    const rows: ProcessRow[] = [
      { pid: 100, ppid: 50, pgid: 100, startedAt: 10_000 },
      { pid: 101, ppid: 100, pgid: 100, startedAt: 10_500 },
      { pid: 102, ppid: 101, pgid: 100, startedAt: 10_800 },
      { pid: 200, ppid: 100, pgid: 200, startedAt: 11_000 },
      { pid: 201, ppid: 200, pgid: 200, startedAt: 11_200 },
    ]

    // Default traversal keeps dedicated-group children (used by explicit background command stops).
    expect(treeOf(rows, root, 'darwin').map((row) => row.pid)).toEqual([100, 101, 102, 200, 201])
    // Detached-exempt traversal omits detached daemons and their descendants on POSIX.
    expect(treeOf(rows, root, 'darwin', { excludeDetached: true }).map((row) => row.pid)).toEqual([
      100, 101, 102,
    ])
    expect(treeOf(rows, root, 'linux', { excludeDetached: true }).map((row) => row.pid)).toEqual([
      100, 101, 102,
    ])
    // On Windows, pgid === pid is synthetic so excludeDetached must not filter out normal children.
    const winRows: ProcessRow[] = [
      { pid: 100, ppid: 1, pgid: 100, startedAt: 10_000 },
      { pid: 101, ppid: 100, pgid: 101, startedAt: 10_500 },
      { pid: 102, ppid: 101, pgid: 102, startedAt: 10_800 },
    ]
    expect(treeOf(winRows, root, 'win32', { excludeDetached: true }).map((row) => row.pid)).toEqual(
      [100, 101, 102],
    )

    const signals: { target: number; signal: NodeJS.Signals | 0 }[] = []
    const alivePids = new Set([100, 101, 102, 200, 201])
    const control: ProcessControl = {
      platform: 'darwin',
      list: async () => rows,
      kill: (target, signal) => {
        signals.push({ target, signal })
        if (signal === 0 && !alivePids.has(target)) {
          throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
        }
        if (signal === 'SIGKILL' && target === -100) {
          alivePids.delete(100)
          alivePids.delete(101)
          alivePids.delete(102)
        }
      },
      taskkill: async () => {},
      delay: async () => {},
    }

    const terminated = await terminateTrees(control, [root], undefined, { excludeDetached: true })
    expect(terminated.members.map((row) => row.pid)).toEqual([100, 101, 102])
    expect(signals).toEqual([{ target: -100, signal: 'SIGTERM' }])

    signals.length = 0
    const stopped = await stopTrees(control, [root], 50, { excludeDetached: true })
    expect(stopped.members.map((row) => row.pid)).toEqual([100, 101, 102])
    expect(signals.filter((entry) => entry.signal !== 0)).toEqual([
      { target: -100, signal: 'SIGTERM' },
      { target: -100, signal: 'SIGKILL' },
    ])
    expect(alivePids.has(200)).toBe(true)
    expect(alivePids.has(201)).toBe(true)
  })
})

describe.skipIf(process.platform === 'win32')(
  'real POSIX detached daemon preservation (#7430)',
  () => {
    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }

    const waitGone = async (pid: number, ms = 10_000): Promise<boolean> => {
      for (const end = Date.now() + ms; Date.now() < end;) {
        if (!isAlive(pid)) return true
        await new Promise((resolve) => setTimeout(resolve, 40))
      }
      return !isAlive(pid)
    }

    const AGENT_SCRIPT = `
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const pidFile = process.argv[2]
const stubborn = process.argv[3] === 'stubborn'
const normal = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], {
  stdio: 'ignore',
})
const detached = spawn(
  process.execPath,
  [
    '-e',
    "const { spawn } = require('node:child_process'); const fs = require('node:fs'); const w = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' }); fs.writeFileSync(process.argv[1], JSON.stringify({ detached: process.pid, worker: w.pid })); setInterval(() => {}, 10000)",
    pidFile + '.detached',
  ],
  { detached: true, stdio: 'ignore' },
)
detached.unref()
fs.writeFileSync(pidFile + '.normal', String(normal.pid))
process.stdin.resume()
process.stdin.on('end', () => {
  if (!stubborn) process.exit(0)
})
`

    it.each([false, true])(
      'preserves a real detached daemon and its worker while reaping normal children (stubborn=%s)',
      async (stubborn) => {
        const platform = process.platform as 'darwin' | 'linux'
        const dir = await mkdtemp(path.join(tmpdir(), 'kettu-detached-daemon-'))
        const scriptPath = path.join(dir, 'agent.cjs')
        const pidBase = path.join(dir, 'pids')
        await writeFile(scriptPath, AGENT_SCRIPT, 'utf8')

        const control = processControl(platform)
        const trees = new AgentTrees({
          file: agentProcessesFile(dir, () => {}),
          control,
          graceMs: 250,
          log: () => {},
        })

        let normalPid = 0
        let detachedPid = 0
        let workerPid = 0
        const agent = spawnAgent(
          {
            command: process.execPath,
            args: [scriptPath, pidBase, stubborn ? 'stubborn' : 'graceful'],
            env: {},
            shell: false,
            display: { command: process.execPath, args: [], env: {} },
          },
          {
            platform,
            env: {},
            cwd: dir,
            onStderr: () => {},
            timings: { eofMs: 150, termMs: 400 },
            control,
          },
        )

        try {
          expect(agent.pid).not.toBeNull()
          const root = { pid: agent.pid!, startedAt: agent.startedAt }
          trees.launched(root)

          await vi.waitFor(
            async () => {
              normalPid = Number((await readFile(`${pidBase}.normal`, 'utf8')).trim())
              const detachedInfo = JSON.parse(await readFile(`${pidBase}.detached`, 'utf8')) as {
                detached: number
                worker: number
              }
              detachedPid = detachedInfo.detached
              workerPid = detachedInfo.worker
              expect(normalPid).toBeGreaterThan(1)
              expect(detachedPid).toBeGreaterThan(1)
              expect(workerPid).toBeGreaterThan(1)
            },
            { timeout: 10_000 },
          )

          expect(isAlive(normalPid)).toBe(true)
          expect(isAlive(detachedPid)).toBe(true)
          expect(isAlive(workerPid)).toBe(true)

          await trees.note(root)
          await agent.stop()
          await trees.reap(root, 'pi')

          expect(await waitGone(normalPid)).toBe(true)
          // Wait past graceMs to ensure killSurvivors() never touches the detached daemon either.
          await new Promise((resolve) => setTimeout(resolve, 350))
          expect(isAlive(detachedPid)).toBe(true)
          expect(isAlive(workerPid)).toBe(true)
        } finally {
          if (!agent.hasExited) agent.child.kill('SIGKILL')
          for (const target of [
            ...(detachedPid > 1 ? [-detachedPid, detachedPid] : []),
            ...(workerPid > 1 ? [workerPid] : []),
            ...(normalPid > 1 ? [normalPid] : []),
          ]) {
            try {
              process.kill(target, 'SIGKILL')
            } catch {
              // Already exited.
            }
          }
          await trees.close()
          await rm(dir, { recursive: true, force: true })
        }
      },
    )
  },
)
