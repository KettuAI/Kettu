import type { ChildProcess, ExecFileException } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProcessControl } from '../process-tree'
import {
  classifyExecPool,
  createExec,
  GIT_TIMEOUT_MS,
  STATUS_GIT_POOL_LIMIT,
  type Exec,
  type ExecFileFn,
  type ExecOptions,
  type ExecResult,
} from './exec'
import {
  createRepositorySummaries,
  DEGRADED_REPROBE_MS,
  LARGE_INDEX_BYTES,
  SUMMARY_CACHE_FAST_MS,
  SUMMARY_CACHE_MEDIUM_MS,
  SUMMARY_CACHE_SLOW_MS,
  SUMMARY_CACHE_VERY_SLOW_MS,
  SUMMARY_CONCURRENCY,
  SUMMARY_FAILURE_FAST_MS,
  summaryCacheTtlMs,
  type SummaryFs,
  type SummaryStat,
} from './repositories'
import { createGitService, editRefreshDelayMs, statusFreshMs, watcherCooldownMs } from './service'
import { shouldIgnore, type WatchFn } from './watch'

const OID_1 = '1'.repeat(40)
const OID_2 = '2'.repeat(40)

function ok(stdout = '', durationMs?: number): ExecResult {
  return {
    code: 0,
    stdout,
    stderr: '',
    failure: null,
    message: '',
    ...(durationMs !== undefined ? { durationMs } : {}),
  }
}

function porcelainOutput(opts?: {
  oid?: string
  branch?: string
  upstream?: string
  ahead?: number
  behind?: number
  entries?: string[]
}): string {
  const oid = opts?.oid ?? OID_1
  const branch = opts?.branch ?? 'main'
  const upstream = opts?.upstream ?? `origin/${branch}`
  const ahead = opts?.ahead ?? 0
  const behind = opts?.behind ?? 0
  const entries = (opts?.entries ?? []).map((e) => `${e}\0`).join('')
  return `# branch.oid ${oid}\0# branch.head ${branch}\0# branch.upstream ${upstream}\0# branch.ab +${ahead} -${behind}\0${entries}`
}

function createFakeProcessHarness(
  durationFor: (file: string, args: readonly string[], cwd: string | undefined) => number | 'hang',
) {
  let nextPid = 20_000
  const inFlightByKind = { status: 0, local: 0, other: 0 }
  const maxInFlightByKind = { status: 0, local: 0, other: 0 }
  const events: Array<{ kind: string; args: string[]; startedAt: number; cwd?: string }> = []
  const killHandlers = new Map<number, () => void>()

  const control: ProcessControl = {
    platform: 'darwin',
    async list() {
      return []
    },
    kill(pid) {
      killHandlers.get(pid)?.()
    },
    async taskkill() {},
    async delay() {},
  }

  const runFile: ExecFileFn = (file, args, options, callback) => {
    const pid = ++nextPid
    const pool = classifyExecPool(file, args)
    const bucket = pool === 'status' ? 'status' : pool === 'local' ? 'local' : 'other'
    inFlightByKind[bucket] += 1
    if (inFlightByKind[bucket] > maxInFlightByKind[bucket]) {
      maxInFlightByKind[bucket] = inFlightByKind[bucket]
    }
    events.push({ kind: pool, args: [...args], startedAt: Date.now(), cwd: options.cwd })
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const finish = (error: ExecFileException | null, stdout: string) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      killHandlers.delete(pid)
      inFlightByKind[bucket] -= 1
      callback(error, stdout, '')
    }

    const onKill = () => {
      const err = Object.assign(new Error('killed'), { killed: true }) as ExecFileException
      finish(err, '')
    }
    killHandlers.set(pid, onKill)

    const duration = durationFor(file, args, options.cwd)
    if (duration !== 'hang') {
      timer = setTimeout(() => finish(null, `ok:${args.join(' ')}`), duration)
    }

    return {
      pid,
      kill: () => {
        onKill()
        return true
      },
      stdin: null,
    } as unknown as ChildProcess
  }

  return {
    control,
    runFile,
    events,
    maxInFlightByKind,
  }
}

function createFakeFs(
  entries: Map<string, { kind: 'dir' | 'file'; size?: number; mtimeMs?: number; content?: string }>,
): SummaryFs {
  return {
    async stat(path): Promise<SummaryStat> {
      const entry = entries.get(path)
      if (!entry) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return {
        size: entry.size ?? (entry.content ? Buffer.byteLength(entry.content) : 0),
        mtimeMs: entry.mtimeMs ?? 1_000,
        isDirectory: () => entry.kind === 'dir',
        isFile: () => entry.kind === 'file',
      }
    },
    async readFile(path): Promise<string> {
      const entry = entries.get(path)
      if (!entry || entry.kind !== 'file' || entry.content === undefined) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      }
      return entry.content
    },
  }
}

function createControllableWatch() {
  const listeners = new Map<
    string,
    Array<(event: string, filename: string | Buffer | null) => void>
  >()
  const watch: WatchFn = (path, _opts, listener) => {
    const emitter = new EventEmitter()
    const list = listeners.get(path) ?? []
    list.push(listener)
    listeners.set(path, list)
    return Object.assign(emitter, {
      close() {
        const arr = listeners.get(path)
        if (!arr) return
        const idx = arr.indexOf(listener)
        if (idx >= 0) arr.splice(idx, 1)
      },
      ref() {
        return this
      },
      unref() {
        return this
      },
    }) as unknown as ReturnType<WatchFn>
  }
  return {
    watch,
    emit(path: string, filename: string) {
      for (const listener of [...(listeners.get(path) ?? [])]) {
        listener('change', filename)
      }
    },
  }
}

describe('createExec dedicated git status pool, queue budget, and priority', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('classifies git status separately from fast local git commands, network git, and gh', () => {
    expect(classifyExecPool('git', ['status', '--porcelain=v2'])).toBe('status')
    expect(classifyExecPool('/usr/bin/git', ['-C', '/repo', 'status', '-z'])).toBe('status')
    expect(classifyExecPool('C:\\Git\\cmd\\git.exe', ['--git-dir', '/repo/.git', 'status'])).toBe(
      'status',
    )
    expect(classifyExecPool('git', ['-c', 'core.quotepath=off', 'status'])).toBe('status')
    expect(classifyExecPool('git', ['config', '-z', '--get-regexp', 'remote'])).toBe('local')
    expect(classifyExecPool('git', ['rev-parse', '--show-toplevel'])).toBe('local')
    expect(classifyExecPool('git', ['fetch', '--prune'])).toBe('network')
    expect(classifyExecPool('gh', ['auth', 'status'])).toBe('gh')
  })

  it('caps git status at STATUS_GIT_POOL_LIMIT without blocking fast local git commands', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)

    const harness = createFakeProcessHarness((_file, args) => (args[0] === 'status' ? 6_000 : 50))
    const runner = createExec(() => ({}), {
      platform: 'darwin',
      control: harness.control,
      runFile: harness.runFile,
    })

    // Launch 6 slow git status calls (3 waves of 2 = 18s > 10s GIT_TIMEOUT_MS) and 4 local config calls.
    const statusTasks = Array.from({ length: 6 }, (_, i) =>
      runner.exec('git', ['status', '--porcelain=v2', `--wave=${i}`], {
        cwd: `/repo-${i}`,
        timeoutMs: GIT_TIMEOUT_MS,
      }),
    )
    const localTasks = Array.from({ length: 4 }, (_, i) =>
      runner.exec('git', ['config', '--get', `remote.origin.url.${i}`], {
        cwd: `/repo-${i}`,
        timeoutMs: GIT_TIMEOUT_MS,
      }),
    )

    // Fast local commands must finish at 50ms even while all status slots are occupied for 6s.
    await vi.advanceTimersByTimeAsync(100)
    const localResults = await Promise.all(localTasks)
    expect(localResults.every((r) => r.failure === null && r.code === 0)).toBe(true)
    expect(harness.events.filter((e) => e.kind === 'local').every((e) => e.startedAt === 0)).toBe(
      true,
    )

    await vi.advanceTimersByTimeAsync(18_500)
    const statusResults = await Promise.all(statusTasks)

    expect(harness.maxInFlightByKind.status).toBe(STATUS_GIT_POOL_LIMIT)
    expect(statusResults.every((r) => r.failure === null && r.code === 0)).toBe(true)
    // Every status result measures actual execution time (6000ms), excluding queue wait time.
    expect(statusResults.map((r) => r.durationMs)).toEqual([
      6_000, 6_000, 6_000, 6_000, 6_000, 6_000,
    ])
    const statusStarts = harness.events.filter((e) => e.kind === 'status').map((e) => e.startedAt)
    expect(statusStarts).toEqual([0, 0, 6_000, 6_000, 12_000, 12_000])

    runner.killAll()
  })

  it('schedules normal-priority git status ahead of queued low-priority background scans', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)

    const harness = createFakeProcessHarness(() => 1_000)
    const runner = createExec(() => ({}), {
      platform: 'darwin',
      control: harness.control,
      runFile: harness.runFile,
    })

    // Occupy both status slots immediately.
    const active1 = runner.exec('git', ['status', 'active-1'], { timeoutMs: GIT_TIMEOUT_MS })
    const active2 = runner.exec('git', ['status', 'active-2'], { timeoutMs: GIT_TIMEOUT_MS })
    // Queue two low-priority background summaries.
    const bg1 = runner.exec('git', ['status', 'bg-1'], {
      timeoutMs: GIT_TIMEOUT_MS,
      priority: 'low',
    })
    const bg2 = runner.exec('git', ['status', 'bg-2'], {
      timeoutMs: GIT_TIMEOUT_MS,
      priority: 'low',
    })
    // Queue an interactive normal-priority status after the low-priority ones.
    const fg = runner.exec('git', ['status', 'fg-urgent'], {
      timeoutMs: GIT_TIMEOUT_MS,
      priority: 'normal',
    })

    await vi.advanceTimersByTimeAsync(3_500)
    await Promise.all([active1, active2, bg1, bg2, fg])

    const order = harness.events.map((e) => e.args[1])
    expect(order.slice(0, 2)).toEqual(['active-1', 'active-2'])
    // fg-urgent must run in the second wave ahead of bg-2 (and first in wave 2).
    expect(order[2]).toBe('fg-urgent')
    expect(order.slice(3)).toEqual(['bg-1', 'bg-2'])

    await runner.killAll()
  })

  it('never starts a command with less than its timeout left before its deadline', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const harness = createFakeProcessHarness(() => 50)
    let environmentWait = 0
    const runner = createExec(() => ({}), {
      platform: 'darwin',
      control: harness.control,
      runFile: harness.runFile,
      ready: async () => {
        vi.setSystemTime(Date.now() + environmentWait)
      },
    })
    const post = (deadlineMs: number) =>
      runner.exec('gh', ['api', '-X', 'POST', 'repos/a/b/issues/1/comments'], {
        timeoutMs: 30_000,
        queueTimeoutMs: 30_000,
        deadlineMs,
      })
    // Already short of a whole run.
    expect(await post(20_000)).toMatchObject({ failure: 'timeout' })
    // The wait for the environment took what a whole run needed.
    environmentWait = 15_000
    const late = await post(Date.now() + 40_000)
    expect(late).toMatchObject({ failure: 'timeout' })
    expect(late.durationMs).toBeUndefined()
    expect(harness.events).toEqual([])
    // With a whole run left it starts.
    environmentWait = 0
    const inTime = post(Date.now() + 40_000)
    await vi.advanceTimersByTimeAsync(100)
    expect(await inTime).toMatchObject({ failure: null, code: 0 })
    await runner.killAll()
  })

  it('killAll() terminates descendant processes on POSIX and reports killed (#6923)', async () => {
    const childPid = 41_001
    const grandchildPid = 41_002
    const killed: Array<{ target: number; signal: NodeJS.Signals | 0 }> = []
    let listOptions: { quitting?: boolean } | undefined
    let finishChild:
      ((error: ExecFileException | null, stdout: string, stderr: string) => void) | null = null

    const control: ProcessControl = {
      platform: 'darwin',
      async list(options) {
        listOptions = options
        return [
          { pid: childPid, ppid: process.pid, pgid: process.pid, startedAt: 1_000 },
          { pid: grandchildPid, ppid: childPid, pgid: process.pid, startedAt: 1_100 },
        ]
      },
      kill(target, signal) {
        killed.push({ target, signal })
        if (target === childPid) {
          finishChild?.(
            Object.assign(new Error('killed'), {
              killed: false,
              signal: 'SIGKILL',
            }) as ExecFileException,
            '',
            '',
          )
        }
      },
      async taskkill() {},
      async delay() {},
    }

    const runFile: ExecFileFn = (_file, _args, _options, callback) => {
      finishChild = callback
      return {
        pid: childPid,
        kill: () => {
          throw new Error('direct child.kill() should not be used when pid is present')
        },
        stdin: null,
      } as unknown as ChildProcess
    }

    const runner = createExec(() => ({}), { platform: 'darwin', control, runFile })
    const running = runner.exec('gh', ['repo', 'create', '--push'], { timeoutMs: 120_000 })
    await vi.waitFor(() => expect(finishChild).not.toBeNull())

    await runner.killAll()
    const result = await running

    expect(listOptions).toEqual({ quitting: true })
    expect(killed).toEqual([
      { target: childPid, signal: 'SIGKILL' },
      { target: grandchildPid, signal: 'SIGKILL' },
    ])
    expect(result.failure).toBe('killed')
    expect(result.message).toBe('The git service was disposed')
  })

  it('killAll() terminates process trees via taskkill on Windows and reports killed (#6923)', async () => {
    const childPid = 52_001
    const taskkillCalls: Array<{ pids: number[]; options: { quitting?: boolean } | undefined }> = []
    let finishChild:
      ((error: ExecFileException | null, stdout: string, stderr: string) => void) | null = null

    const control: ProcessControl = {
      platform: 'win32',
      async list() {
        return []
      },
      kill() {},
      async taskkill(pids, options) {
        taskkillCalls.push({ pids, options })
        finishChild?.(
          Object.assign(new Error('terminated'), { code: 1, killed: false }) as ExecFileException,
          '',
          '',
        )
      },
      async delay() {},
    }

    const runFile: ExecFileFn = (_file, _args, _options, callback) => {
      finishChild = callback
      return {
        pid: childPid,
        kill: () => {
          throw new Error('direct child.kill() should not be used when pid is present')
        },
        stdin: null,
      } as unknown as ChildProcess
    }

    const runner = createExec(() => ({}), {
      platform: 'win32',
      find: async () => 'C:\\Program Files\\GitHub CLI\\gh.exe',
      control,
      runFile,
    })
    const running = runner.exec('gh', ['repo', 'create', '--push'], { timeoutMs: 120_000 })
    await vi.waitFor(() => expect(finishChild).not.toBeNull())

    await runner.killAll()
    const result = await running

    expect(taskkillCalls).toEqual([{ pids: [childPid], options: { quitting: true } }])
    expect(result.failure).toBe('killed')
    expect(result.message).toBe('The git service was disposed')
  })
})

describe('createRepositorySummaries concurrency, adaptive TTL, config cache, and degradation', () => {
  it('computes adaptive TTL tiers by status duration and failure mode', () => {
    expect(summaryCacheTtlMs(50)).toBe(SUMMARY_CACHE_FAST_MS)
    expect(summaryCacheTtlMs(199)).toBe(SUMMARY_CACHE_FAST_MS)
    expect(summaryCacheTtlMs(200)).toBe(SUMMARY_CACHE_MEDIUM_MS)
    expect(summaryCacheTtlMs(999)).toBe(SUMMARY_CACHE_MEDIUM_MS)
    expect(summaryCacheTtlMs(1_000)).toBe(SUMMARY_CACHE_SLOW_MS)
    expect(summaryCacheTtlMs(2_999)).toBe(SUMMARY_CACHE_SLOW_MS)
    expect(summaryCacheTtlMs(3_000)).toBe(SUMMARY_CACHE_VERY_SLOW_MS)
    expect(summaryCacheTtlMs(8_338)).toBe(SUMMARY_CACHE_VERY_SLOW_MS)
    expect(summaryCacheTtlMs(20, true)).toBe(SUMMARY_FAILURE_FAST_MS)
    expect(summaryCacheTtlMs(1_000, true)).toBe(SUMMARY_CACHE_VERY_SLOW_MS)
  })

  it('caps concurrent summary reads globally across calls with low priority while serving cache hits immediately', async () => {
    let clock = 10_000
    let activeStatus = 0
    let maxActiveStatus = 0
    const priorities: Array<ExecOptions['priority']> = []
    const gates: Array<() => void> = []

    const exec: Exec = async (_file, args, options) => {
      if (args[0] === 'status') {
        priorities.push(options.priority)
        activeStatus += 1
        if (activeStatus > maxActiveStatus) maxActiveStatus = activeStatus
        await new Promise<void>((resolve) => gates.push(resolve))
        activeStatus -= 1
        return ok(porcelainOutput({ branch: 'main' }), 40)
      }
      return ok('remote.origin.url\ngit@github.com:KettuAI/Kettu.git\0', 5)
    }

    const summaries = createRepositorySummaries(
      exec,
      () => clock,
      (root) => root,
      undefined,
      { fs: createFakeFs(new Map()) },
    )

    // Pre-seed repo-cached so it must return immediately without waiting on the queue.
    summaries.seed(
      '/repo-cached',
      {
        branch: 'dev',
        upstream: 'origin/dev',
        ahead: 0,
        behind: 0,
        changed: 2,
        github: null,
        gitlab: null,
      },
      30,
    )

    // Launch two concurrent summarize() calls spanning 4 uncached repos.
    const batchA = summaries([
      { root: '/repo-1', name: 'r1', source: 'discovered' },
      { root: '/repo-2', name: 'r2', source: 'discovered' },
    ])
    const batchB = summaries([
      { root: '/repo-3', name: 'r3', source: 'discovered' },
      { root: '/repo-4', name: 'r4', source: 'discovered' },
    ])

    await vi.waitFor(() => expect(gates.length).toBe(SUMMARY_CONCURRENCY))
    expect(maxActiveStatus).toBe(SUMMARY_CONCURRENCY)

    // Cached repo resolves immediately even while all uncached work is blocked.
    const cachedRes = await summaries([{ root: '/repo-cached', name: 'cached', source: 'root' }])
    expect(cachedRes[0]?.branch).toBe('dev')
    expect(cachedRes[0]?.changed).toBe(2)

    // Drain the 4 uncached repos one by one.
    for (let i = 0; i < 4; i++) {
      await vi.waitFor(() => expect(gates.length).toBeGreaterThan(i))
      expect(maxActiveStatus).toBe(SUMMARY_CONCURRENCY)
      gates[i]!()
    }

    const [resA, resB] = await Promise.all([batchA, batchB])
    expect(resA).toHaveLength(2)
    expect(resB).toHaveLength(2)
    expect(maxActiveStatus).toBe(SUMMARY_CONCURRENCY)
    expect(priorities).toEqual(['low', 'low', 'low', 'low'])
    clock += 1
  })

  it('applies adaptive TTLs, degrades slow repos without oscillation, and recovers after reprobe', async () => {
    let clock = 100_000
    let repoDurationMs = 4_000
    const statusArgsSeen: string[][] = []

    const exec: Exec = async (_file, args) => {
      if (args[0] === 'status') {
        statusArgsSeen.push([...args])
        const dur = args.includes('--untracked-files=no') ? 120 : repoDurationMs
        return ok(porcelainOutput({ branch: 'main' }), dur)
      }
      return ok('', 5)
    }

    const summaries = createRepositorySummaries(
      exec,
      () => clock,
      (root) => root,
      undefined,
      { fs: createFakeFs(new Map()) },
    )
    const target = [{ root: '/slow-repo', name: 'slow-repo', source: 'root' as const }]

    // 1. Initial scan runs --untracked-files=normal and measures 4000ms -> 120s TTL + degraded.
    await summaries(target)
    expect(statusArgsSeen).toHaveLength(1)
    expect(statusArgsSeen[0]).toContain('--untracked-files=normal')

    // Within 120s TTL (at +100s): must serve from cache without running git status.
    clock += 100_000
    await summaries(target)
    expect(statusArgsSeen).toHaveLength(1)

    // 2. After 120s TTL: runs degraded --untracked-files=no (120ms) and keeps >=60s floor TTL.
    clock += 25_000 // +125s from initial
    await summaries(target)
    expect(statusArgsSeen).toHaveLength(2)
    expect(statusArgsSeen[1]).toContain('--untracked-files=no')

    // At +45s after degraded read: still cached (does not drop back to 10s fast TTL!).
    clock += 45_000
    await summaries(target)
    expect(statusArgsSeen).toHaveLength(2)

    // 3. After +65s (still < 10 min reprobe): stays on --untracked-files=no (no oscillation).
    clock += 20_000
    await summaries(target)
    expect(statusArgsSeen).toHaveLength(3)
    expect(statusArgsSeen[2]).toContain('--untracked-files=no')

    // 4. User enables fsmonitor/untrackedCache -> full status is now fast (80ms).
    // After DEGRADED_REPROBE_MS: re-probes --untracked-files=normal once and recovers!
    repoDurationMs = 80
    clock += DEGRADED_REPROBE_MS + 1_000
    await summaries(target)
    expect(statusArgsSeen).toHaveLength(4)
    expect(statusArgsSeen[3]).toContain('--untracked-files=normal')

    // Subsequent scan after fast 10s TTL stays on --untracked-files=normal.
    clock += SUMMARY_CACHE_FAST_MS + 1_000
    await summaries(target)
    expect(statusArgsSeen).toHaveLength(5)
    expect(statusArgsSeen[4]).toContain('--untracked-files=normal')
  })

  it('immediately skips untracked scan when .git/index exceeds LARGE_INDEX_BYTES', async () => {
    const repo = '/big-monorepo'
    const dotGit = join(repo, '.git')
    const fsEntries = new Map<
      string,
      { kind: 'dir' | 'file'; size?: number; mtimeMs?: number; content?: string }
    >([
      [dotGit, { kind: 'dir' }],
      [join(dotGit, 'index'), { kind: 'file', size: LARGE_INDEX_BYTES + 1024, mtimeMs: 500 }],
      [join(dotGit, 'config'), { kind: 'file', size: 120, mtimeMs: 500 }],
    ])

    const statusCalls: string[][] = []
    const exec: Exec = async (_file, args) => {
      if (args[0] === 'status') {
        statusCalls.push([...args])
        return ok(porcelainOutput({ branch: 'main' }), 90)
      }
      return ok('', 5)
    }

    let clock = 50_000
    const summaries = createRepositorySummaries(
      exec,
      () => clock,
      (root) => root,
      undefined,
      { fs: createFakeFs(fsEntries), globalConfigFiles: () => [] },
    )

    await summaries([{ root: repo, name: 'big', source: 'root' }])
    expect(statusCalls).toHaveLength(1)
    expect(statusCalls[0]).toContain('--untracked-files=no')

    // Large-index repo also respects the relaxed medium floor TTL (>=30s) even if --untracked-files=no was fast.
    clock += SUMMARY_CACHE_FAST_MS + 5_000
    await summaries([{ root: repo, name: 'big', source: 'root' }])
    expect(statusCalls).toHaveLength(1)
  })

  it('caches git config by .git/config signature across linked worktrees and refreshes on mtime change', async () => {
    const wtRoot = '/worktrees/wt-1'
    const wtGitDir = '/repos/main/.git/worktrees/wt-1'
    const commonDir = '/repos/main/.git'
    const configPath = join(commonDir, 'config')

    const fsEntries = new Map<
      string,
      { kind: 'dir' | 'file'; size?: number; mtimeMs?: number; content?: string }
    >([
      [join(wtRoot, '.git'), { kind: 'file', content: `gitdir: ${wtGitDir}\n` }],
      [join(wtGitDir, 'commondir'), { kind: 'file', content: '../..\n' }],
      [join(wtGitDir, 'index'), { kind: 'file', size: 1024, mtimeMs: 100 }],
      [configPath, { kind: 'file', size: 100, mtimeMs: 1_000 }],
    ])

    let configCalls = 0
    let remoteUrl = 'git@github.com:KettuAI/Kettu.git'
    const exec: Exec = async (_file, args) => {
      if (args[0] === 'status') return ok(porcelainOutput({ branch: 'dev' }), 20)
      if (args[0] === 'config') {
        configCalls += 1
        return ok(`remote.origin.url\n${remoteUrl}\0`, 5)
      }
      return ok('', 5)
    }

    let clock = 10_000
    const summaries = createRepositorySummaries(
      exec,
      () => clock,
      (root) => root,
      undefined,
      { fs: createFakeFs(fsEntries), globalConfigFiles: () => [] },
    )
    const target = [{ root: wtRoot, name: 'wt-1', source: 'root' as const }]

    const first = await summaries(target)
    expect(configCalls).toBe(1)
    expect(first[0]?.github).toEqual({ owner: 'KettuAI', repo: 'Kettu' })

    // Invalidate summary cache without modifying .git/config -> must reuse cached config entries.
    summaries.invalidate(wtRoot)
    clock += 1_000
    const second = await summaries(target)
    expect(configCalls).toBe(1)
    expect(second[0]?.github).toEqual({ owner: 'KettuAI', repo: 'Kettu' })

    // Update .git/config mtime and remote URL -> must re-read git config.
    fsEntries.set(configPath, { kind: 'file', size: 112, mtimeMs: 2_000 })
    remoteUrl = 'git@github.com:KettuAI/ios.git'
    summaries.invalidate(wtRoot)
    const third = await summaries(target)
    expect(configCalls).toBe(2)
    expect(third[0]?.github).toEqual({ owner: 'KettuAI', repo: 'ios' })
  })

  it('prevents stale in-flight summary read from populating cache after invalidate()', async () => {
    let clock = 10_000
    let statusCalls = 0
    let releaseFirst: (() => void) | null = null

    const exec: Exec = async (_file, args) => {
      if (args[0] === 'status') {
        statusCalls += 1
        if (statusCalls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve
          })
          return ok(porcelainOutput({ branch: 'old-branch' }), 25)
        }
        return ok(porcelainOutput({ branch: 'new-branch' }), 25)
      }
      return ok('', 5)
    }

    const summaries = createRepositorySummaries(
      exec,
      () => clock,
      (root) => root,
      undefined,
      { fs: createFakeFs(new Map()) },
    )
    const target = [{ root: '/race-repo', name: 'race', source: 'root' as const }]

    const firstPromise = summaries(target)
    await vi.waitFor(() => expect(releaseFirst).not.toBeNull())
    // Invalidate while the first read is still in flight.
    summaries.invalidate('/race-repo')
    releaseFirst!()

    const first = await firstPromise
    expect(first[0]?.branch).toBe('old-branch')

    // Next read must NOT hit the stale first result in cache.
    const second = await summaries(target)
    expect(statusCalls).toBe(2)
    expect(second[0]?.branch).toBe('new-branch')
    clock += 1
  })

  it('starts a fresh read when called immediately after invalidate() while a prior read is still in flight (#7004)', async () => {
    let clock = 10_000
    let statusCalls = 0
    let releaseFirst: (() => void) | null = null
    let releaseSecond: (() => void) | null = null

    const exec: Exec = async (_file, args) => {
      if (args[0] === 'status') {
        statusCalls += 1
        if (statusCalls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve
          })
          return ok(
            porcelainOutput({
              branch: 'old-branch',
              entries: ['1 M. N... 100644 100644 100644 a b old.ts'],
            }),
            25,
          )
        }
        await new Promise<void>((resolve) => {
          releaseSecond = resolve
        })
        return ok(porcelainOutput({ branch: 'new-branch', entries: [] }), 25)
      }
      return ok('', 5)
    }

    const summaries = createRepositorySummaries(
      exec,
      () => clock,
      (root) => root,
      undefined,
      { fs: createFakeFs(new Map()) },
    )
    const target = [{ root: '/in-flight-repo', name: 'race', source: 'root' as const }]

    const firstPromise = summaries(target)
    await vi.waitFor(() => expect(releaseFirst).not.toBeNull())

    // Invalidate while the first read is still running, then immediately request again.
    summaries.invalidate('/in-flight-repo')
    const secondPromise = summaries(target)
    const thirdPromise = summaries(target)

    // Release the pre-invalidation read first; post-invalidation callers must NOT receive it.
    releaseFirst!()
    const first = await firstPromise
    expect(first[0]?.branch).toBe('old-branch')
    expect(first[0]?.changed).toBe(1)

    await vi.waitFor(() => expect(releaseSecond).not.toBeNull())
    releaseSecond!()

    const [second, third] = await Promise.all([secondPromise, thirdPromise])
    expect(statusCalls).toBe(2)
    expect(second[0]?.branch).toBe('new-branch')
    expect(second[0]?.changed).toBe(0)
    expect(third[0]?.branch).toBe('new-branch')

    // Cache now holds the fresh post-invalidation summary.
    const cached = await summaries(target)
    expect(statusCalls).toBe(2)
    expect(cached[0]?.branch).toBe('new-branch')
    clock += 1
  })

  it('backs off timed-out summary scans for 120s and degrades the next attempt to --untracked-files=no', async () => {
    let clock = 10_000
    const statusArgsSeen: string[][] = []

    const exec: Exec = async (_file, args) => {
      if (args[0] === 'status') {
        statusArgsSeen.push([...args])
        if (statusArgsSeen.length === 1) {
          return {
            code: null,
            stdout: '',
            stderr: '',
            failure: 'timeout',
            message: 'timed out after 10000 ms',
            durationMs: 10_000,
          }
        }
        return ok(porcelainOutput({ branch: 'main' }), 350)
      }
      return ok('', 5)
    }

    const summaries = createRepositorySummaries(
      exec,
      () => clock,
      (root) => root,
      undefined,
      { fs: createFakeFs(new Map()) },
    )
    const target = [{ root: '/timeout-repo', name: 'timeout-repo', source: 'root' as const }]

    const first = await summaries(target)
    expect(first[0]?.failed).toBe(true)
    expect(statusArgsSeen).toHaveLength(1)
    expect(statusArgsSeen[0]).toContain('--untracked-files=normal')

    // Must remain backed off at +60s (120s timeout backoff).
    clock += 60_000
    const cachedFailed = await summaries(target)
    expect(cachedFailed[0]?.failed).toBe(true)
    expect(statusArgsSeen).toHaveLength(1)

    // After 120s backoff, retries with --untracked-files=no and succeeds.
    clock += 61_000
    const recovered = await summaries(target)
    expect(recovered[0]?.failed).toBeUndefined()
    expect(recovered[0]?.branch).toBe('main')
    expect(statusArgsSeen).toHaveLength(2)
    expect(statusArgsSeen[1]).toContain('--untracked-files=no')
  })
})

describe('watch.ts shouldIgnore', () => {
  it('ignores fsmonitor daemon files, gc files, lock files, and .DS_Store without hiding real git updates', () => {
    expect(shouldIgnore('fsmonitor--daemon/cookies/12345-1')).toBe(true)
    expect(shouldIgnore('fsmonitor--daemon.ipc')).toBe(true)
    expect(shouldIgnore('gc.pid')).toBe(true)
    expect(shouldIgnore('gc.log')).toBe(true)
    expect(shouldIgnore('.DS_Store')).toBe(true)
    expect(shouldIgnore('refs/heads/.DS_Store')).toBe(true)
    expect(shouldIgnore('index.lock')).toBe(true)
    expect(shouldIgnore('objects/pack/pack-abc.idx')).toBe(true)
    expect(shouldIgnore('logs/HEAD')).toBe(true)
    expect(shouldIgnore('worktrees/wt1/index')).toBe(true)

    expect(shouldIgnore('index')).toBe(false)
    expect(shouldIgnore('HEAD')).toBe(false)
    expect(shouldIgnore('refs/heads/main')).toBe(false)
    expect(shouldIgnore('packed-refs')).toBe(false)
    expect(shouldIgnore('config')).toBe(false)
    expect(shouldIgnore('MERGE_HEAD')).toBe(false)
  })
})

describe('GitService adaptive freshness, summary deduplication, and slow-repo cooldowns', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('exposes adaptive freshness, edit debounce, and watcher cooldown tiers', () => {
    expect(statusFreshMs(50)).toBe(800)
    expect(statusFreshMs(300)).toBe(5_000)
    expect(statusFreshMs(1_500)).toBe(15_000)
    expect(statusFreshMs(4_000)).toBe(30_000)

    expect(editRefreshDelayMs(1_500, 50)).toBe(1_500)
    expect(editRefreshDelayMs(1_500, 300)).toBe(4_000)
    expect(editRefreshDelayMs(1_500, 1_500)).toBe(8_000)
    expect(editRefreshDelayMs(1_500, 4_000)).toBe(15_000)

    expect(watcherCooldownMs(50)).toBe(0)
    expect(watcherCooldownMs(300)).toBe(2_000)
    expect(watcherCooldownMs(1_500)).toBe(5_000)
    expect(watcherCooldownMs(4_000)).toBe(10_000)
  })

  it('deduplicates concurrent service.status() and service.repositories() into a single git status with exact changed count', async () => {
    const repo = '/live/repo'
    const gitDir = '/live/repo/.git'
    let statusCalls = 0
    let releaseStatus: (() => void) | null = null

    const exec: Exec = async (_file, args) => {
      if (args[0] === 'rev-parse') return ok(`${repo}\n${gitDir}\n${gitDir}\n`, 5)
      if (args[0] === 'status') {
        statusCalls += 1
        await new Promise<void>((resolve) => {
          releaseStatus = resolve
        })
        // File modified in both index and worktree (MM) counts as 1 changed path, plus 1 untracked = 2.
        return ok(
          porcelainOutput({
            branch: 'feat/perf',
            ahead: 1,
            behind: 0,
            entries: ['1 MM N... 100644 100644 100644 0 0 a.ts', '? new.ts'],
          }),
          3_500,
        )
      }
      if (args[0] === 'config')
        return ok('remote.origin.url\ngit@github.com:KettuAI/Kettu.git\0', 5)
      if (args[0] === 'diff') return ok(' 1 file changed, 3 insertions(+)\n', 5)
      if (args[0] === 'for-each-ref') return ok('refs/remotes/origin/main\0\n', 5)
      if (args[0] === 'rev-list')
        return ok(args.includes('--left-right') ? '0\t1\n' : `${OID_1}\n`, 5)
      if (args[0] === 'log') return ok(`${OID_1}\x00init\x001700000000\n`, 5)
      return ok('', 5)
    }

    const service = createGitService({ env: {}, log: () => {} }, { exec })
    const statusPromise = service.status(repo)
    await vi.waitFor(() => expect(releaseStatus).not.toBeNull())

    // Concurrent repositories() call for the same repo waits on the in-flight status refresh.
    const summariesPromise = service.repositories([{ root: repo, name: 'repo', source: 'root' }])
    releaseStatus!()

    const [status, summaries] = await Promise.all([statusPromise, summariesPromise])
    expect(statusCalls).toBe(1)
    expect(status.head.branch).toBe('feat/perf')
    expect(summaries).toEqual([
      {
        root: repo,
        name: 'repo',
        source: 'root',
        branch: 'feat/perf',
        upstream: 'origin/feat/perf',
        ahead: 1,
        behind: 0,
        changed: 2,
        github: { owner: 'KettuAI', repo: 'Kettu' },
        gitlab: null,
      },
    ])

    await service.dispose()
  })

  it('reuses slow live status within adaptive freshness window yet refreshes immediately on epoch bumps', async () => {
    const repo = '/slow/live'
    const gitDir = '/slow/live/.git'
    const fakeWatch = createControllableWatch()
    let clock = 1_000_000
    let statusCalls = 0
    let branch = 'main'

    const exec: Exec = async (_file, args) => {
      if (args[0] === 'rev-parse') return ok(`${repo}\n${gitDir}\n${gitDir}\n`, 5)
      if (args[0] === 'status') {
        statusCalls += 1
        return ok(porcelainOutput({ branch, oid: statusCalls > 1 ? OID_2 : OID_1 }), 4_000)
      }
      if (args[0] === 'config') return ok('', 5)
      if (args[0] === 'for-each-ref') return ok('', 5)
      if (args[0] === 'log') return ok(`${OID_1}\x00init\x001700000000\n`, 5)
      return ok('', 5)
    }

    const service = createGitService(
      { env: {}, log: () => {} },
      { exec, watch: fakeWatch.watch, debounceMs: 10, now: () => clock },
    )

    service.retain(repo, 'win-1')
    await service.status(repo)
    await vi.waitFor(() => expect(statusCalls).toBe(1))

    // 10s later (< 30s adaptive freshness for a 4000ms repo) with no watcher/epoch change: reuses cache!
    clock += 10_000
    await service.status(repo)
    expect(statusCalls).toBe(1)

    // turnEnded bumps worktreeEpoch -> immediate refresh even inside the 30s window.
    branch = 'dev'
    service.turnEnded(repo, 's1')
    await vi.waitFor(() => expect(statusCalls).toBe(2))
    expect((await service.status(repo)).head.branch).toBe('dev')
    expect(statusCalls).toBe(2)

    // 31s later (> 30s adaptive freshness): refreshes again.
    clock += 31_000
    await service.status(repo)
    expect(statusCalls).toBe(3)

    await service.dispose()
  })

  it('throttles rapid watcher bursts on slow repos via cooldown while keeping idle changes immediate', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(1_000_000)

    const repo = '/slow/watch'
    const gitDir = '/slow/watch/.git'
    const fakeWatch = createControllableWatch()
    let statusCalls = 0

    const exec: Exec = async (_file, args) => {
      if (args[0] === 'rev-parse') return ok(`${repo}\n${gitDir}\n${gitDir}\n`, 5)
      if (args[0] === 'status') {
        statusCalls += 1
        return ok(porcelainOutput({ branch: 'main' }), 4_000)
      }
      if (args[0] === 'config') return ok('', 5)
      if (args[0] === 'for-each-ref') return ok('', 5)
      if (args[0] === 'log') return ok(`${OID_1}\x00init\x001700000000\n`, 5)
      return ok('', 5)
    }

    const service = createGitService(
      { env: {}, log: () => {} },
      { exec, watch: fakeWatch.watch, debounceMs: 50, now: () => Date.now() },
    )

    service.retain(repo, 'win-1')
    await service.status(repo)
    expect(statusCalls).toBe(1)

    // Immediate thrashing of .git/index right after a 4000ms refresh must wait for the 10s cooldown.
    fakeWatch.emit(gitDir, 'index')
    await vi.advanceTimersByTimeAsync(1_000)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(statusCalls).toBe(1)

    // More .git/index touches during cooldown coalesce into the single pending refresh.
    fakeWatch.emit(gitDir, 'index')
    await vi.advanceTimersByTimeAsync(5_000)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(statusCalls).toBe(1)

    // Once the 10s cooldown expires, exactly one refresh runs.
    await vi.advanceTimersByTimeAsync(4_500)
    await vi.waitFor(() => expect(statusCalls).toBe(2))

    // After being idle for >10s, a new external commit triggers immediately after debounce (no cooldown wait).
    await vi.advanceTimersByTimeAsync(15_000)
    fakeWatch.emit(gitDir, 'HEAD')
    await vi.advanceTimersByTimeAsync(60)
    await vi.waitFor(() => expect(statusCalls).toBe(3))

    await service.dispose()
  })

  it('defers watcher updates arriving during an in-flight slow refresh until after the cooldown window', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(1_000_000)

    const repo = '/slow/inflight-watch'
    const gitDir = '/slow/inflight-watch/.git'
    const fakeWatch = createControllableWatch()
    let statusCalls = 0
    let releaseSecond: (() => void) | null = null

    const exec: Exec = async (_file, args) => {
      if (args[0] === 'rev-parse') return ok(`${repo}\n${gitDir}\n${gitDir}\n`, 5)
      if (args[0] === 'status') {
        statusCalls += 1
        if (statusCalls === 2) {
          await new Promise<void>((resolve) => {
            releaseSecond = resolve
          })
        }
        return ok(porcelainOutput({ branch: 'main' }), 4_000)
      }
      if (args[0] === 'config') return ok('', 5)
      if (args[0] === 'for-each-ref') return ok('', 5)
      if (args[0] === 'log') return ok(`${OID_1}\x00init\x001700000000\n`, 5)
      return ok('', 5)
    }

    const service = createGitService(
      { env: {}, log: () => {} },
      { exec, watch: fakeWatch.watch, debounceMs: 50, now: () => Date.now() },
    )

    service.retain(repo, 'win-1')
    await service.status(repo)
    expect(statusCalls).toBe(1)

    // Advance past 10s so the next refresh starts immediately.
    await vi.advanceTimersByTimeAsync(15_000)
    fakeWatch.emit(gitDir, 'index')
    await vi.advanceTimersByTimeAsync(60)
    await vi.waitFor(() => expect(releaseSecond).not.toBeNull())
    expect(statusCalls).toBe(2)

    // While refresh #2 is still running, more watcher events arrive.
    fakeWatch.emit(gitDir, 'index')
    await vi.advanceTimersByTimeAsync(100)
    releaseSecond!()
    await new Promise<void>((resolve) => setImmediate(resolve))

    // Must NOT immediately launch refresh #3 back-to-back; waits for 10s cooldown.
    await vi.advanceTimersByTimeAsync(5_000)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(statusCalls).toBe(2)

    // Once the 10s cooldown expires, runs exactly one deferred refresh.
    await vi.advanceTimersByTimeAsync(5_500)
    await vi.waitFor(() => expect(statusCalls).toBe(3))

    await service.dispose()
  })

  it('backs off mid-turn edit refreshes on slow repos while keeping turnEnded immediate', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(1_000_000)

    const repo = '/slow/edit'
    const gitDir = '/slow/edit/.git'
    const fakeWatch = createControllableWatch()
    let statusCalls = 0

    const exec: Exec = async (_file, args) => {
      if (args[0] === 'rev-parse') return ok(`${repo}\n${gitDir}\n${gitDir}\n`, 5)
      if (args[0] === 'status') {
        statusCalls += 1
        return ok(porcelainOutput({ branch: 'main' }), 4_000)
      }
      if (args[0] === 'config') return ok('', 5)
      if (args[0] === 'for-each-ref') return ok('', 5)
      if (args[0] === 'log') return ok(`${OID_1}\x00init\x001700000000\n`, 5)
      return ok('', 5)
    }

    const service = createGitService(
      { env: {}, log: () => {} },
      { exec, watch: fakeWatch.watch, editDebounceMs: 1_500, now: () => Date.now() },
    )

    service.retain(repo, 'win-1')
    await service.status(repo)
    expect(statusCalls).toBe(1)

    // Edit tool ends on a 4000ms repo -> debounced to 15s (not 1.5s).
    service.toolCallStarted(repo, 's1', 'edit-1')
    service.toolCallEnded(repo, 's1', 'edit-1', {
      toolKind: 'edit',
      status: 'completed',
      output: '',
    })

    await vi.advanceTimersByTimeAsync(5_000)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(statusCalls).toBe(1)

    await vi.advanceTimersByTimeAsync(10_500)
    await vi.waitFor(() => expect(statusCalls).toBe(2))

    // Another edit followed immediately by turnEnded cancels the 15s timer and refreshes immediately.
    service.toolCallStarted(repo, 's1', 'edit-2')
    service.toolCallEnded(repo, 's1', 'edit-2', {
      toolKind: 'edit',
      status: 'completed',
      output: '',
    })
    service.turnEnded(repo, 's1')
    await vi.waitFor(() => expect(statusCalls).toBe(3))

    // No duplicate refresh after the cancelled 15s window elapses.
    await vi.advanceTimersByTimeAsync(20_000)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(statusCalls).toBe(3)

    await service.dispose()
  })
})
