// Runs git and gh as child processes: never through a shell, always with a timeout.

import { execFile, type ChildProcess, type ExecFileException } from 'node:child_process'
import { stat } from 'node:fs/promises'
import type { Platform } from '@shared/platform'
import { t, tEnglish } from '../i18n'
import { recordHostGitTiming } from '../perf'
import {
  descendantsOf,
  processControl,
  type ProcessControl,
  type ToolOptions,
} from '../process-tree'
import { findWindowsExecutable } from './executable'
import {
  hardenGitExec,
  isGitExecutable,
  NETWORK_GIT_SUBCOMMANDS,
  parseGitInvocation,
} from './safe-config'

export type ExecFailure =
  'not-found' | 'cwd-missing' | 'timeout' | 'max-buffer' | 'killed' | 'spawn'

export interface ExecResult {
  /** The exit code; null when the process did not exit on its own (see `failure`). */
  code: number | null
  stdout: string
  stderr: string
  /** The output as the command wrote it, when `bytes` asked for it. */
  stdoutBytes?: Buffer
  /** Why there is no exit code, or null when the process ran to its end. */
  failure: ExecFailure | null
  message: string
  /** Wall-clock execution time of the child process in ms, excluding pool queue wait. */
  durationMs?: number
}

export type ExecPriority = 'normal' | 'low'

/** The place in the queue of commands that belong together, read again whenever one may start. */
export interface ExecLane {
  /** Raising it moves the ones still queued ahead of the background work. */
  priority: ExecPriority
  /** Set once the first of them left the queue. */
  begun?: boolean
}

export interface ExecOptions {
  cwd?: string
  timeoutMs: number
  /** Optional wait limit in the pool queue; when set (or for `gh` / `git status`), kept separate from `timeoutMs`. */
  queueTimeoutMs?: number
  /** Queue scheduling priority; `'normal'` runs ahead of queued `'low'` background tasks. */
  priority?: ExecPriority
  /** Says the priority instead, for commands that may be raised while they wait. */
  lane?: ExecLane
  /** Merged over the base environment. */
  env?: NodeJS.ProcessEnv
  maxBuffer?: number
  /** Also keeps the output's bytes, for a file's contents, which may not be UTF-8. */
  bytes?: boolean
  /** Optional input bytes written to stdin before closing it (e.g. `git hash-object --stdin`). */
  stdin?: Buffer | string
  /** Optional abort signal respected while queued and while running. */
  signal?: AbortSignal
  /**
   * When the command must have ended, in `Date.now()` milliseconds. Its wait for the environment,
   * for its command and for its turn all count against it, and it never starts with less than
   * `timeoutMs` left, so a command that may not be cut short is never started at the edge.
   */
  deadlineMs?: number
}

/** Never rejects: every outcome is in the result. */
export type Exec = (
  file: string,
  args: readonly string[],
  options: ExecOptions,
) => Promise<ExecResult>

const execEnvs = new WeakMap<Exec, () => NodeJS.ProcessEnv>()

/** Returns the base environment supplier for an `Exec` built by `createExec`, if known. */
export function execBaseEnv(exec: Exec): NodeJS.ProcessEnv | undefined {
  return execEnvs.get(exec)?.()
}

export interface ExecRunner {
  exec: Exec
  /** Terminates every running child tree and makes later results report `killed`. */
  killAll(): Promise<void>
}

// No locale: the few human-readable outputs that are matched (shortstat, error
// messages) must not be translated. The rest keeps git, gh, and glab from waiting for input.
export const CHILD_ENV: NodeJS.ProcessEnv = {
  GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0',
  GIT_PAGER: 'cat',
  GCM_INTERACTIVE: 'never',
  GH_PROMPT_DISABLED: '1',
  GH_NO_UPDATE_NOTIFIER: '1',
  GLAB_CHECK_UPDATE: 'false',
  GLAB_NO_PROMPT: '1',
  LC_ALL: 'C',
}

const DEFAULT_MAX_BUFFER = 32 * 1024 * 1024
/** Default concurrency fallback when a single shared pool is requested. */
export const DEFAULT_EXEC_MAX_CONCURRENCY = 8
export const LOCAL_GIT_POOL_LIMIT = 6
/** Dedicated low-concurrency cap for heavy filesystem-scanning `git status` commands. */
export const STATUS_GIT_POOL_LIMIT = 2
const NETWORK_GIT_POOL_LIMIT = 2
const GH_POOL_LIMIT = 3
/** Multiplies `timeoutMs` for `gh` pool queue waiting so bursts do not expire before running. */
export const GH_QUEUE_TIMEOUT_MULTIPLIER = 6
/** Multiplies `timeoutMs` for `git status` queue waiting so queued scans do not starve behind a slow repo. */
export const STATUS_QUEUE_TIMEOUT_MULTIPLIER = 6

export type ExecPoolKind = 'local' | 'status' | 'network' | 'gh'

/** Separates heavy `git status`, network git, and `gh`/`glab` from fast local git commands. */
export function classifyExecPool(file: string, args: readonly string[]): ExecPoolKind {
  const base = file.replace(/^.*[\\/]/, '').toLowerCase()
  if (base === 'gh' || base === 'gh.exe' || base === 'glab' || base === 'glab.exe') return 'gh'
  if (isGitExecutable(file)) {
    const { subcommand } = parseGitInvocation(args, undefined)
    if (subcommand === 'status') return 'status'
    if (subcommand !== null && NETWORK_GIT_SUBCOMMANDS.has(subcommand)) return 'network'
  }
  return 'local'
}

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: {
    cwd: string | undefined
    env: NodeJS.ProcessEnv
    maxBuffer: number
    windowsHide: boolean
    encoding: 'utf8' | 'buffer'
  },
  callback: (
    error: ExecFileException | null,
    stdout: string | Buffer,
    stderr: string | Buffer,
  ) => void,
) => ChildProcess

export interface CreateExecOptions {
  platform?: NodeJS.Platform
  /** Replaces the Windows lookup, for tests. */
  find?: (name: string, env: NodeJS.ProcessEnv) => Promise<string | null>
  /** Lists and ends processes, for a command that runs out of time. */
  control?: ProcessControl
  /** Replaces child_process.execFile, for tests. */
  runFile?: ExecFileFn
  /** 子进程并发信号量上限，默认 8；传 <= 0 时自动回退默认值。 */
  maxConcurrency?: number
  /** Waited for before a command that reaches the network, so it gets the environment of now. */
  ready?: (pool: 'network' | 'gh') => Promise<void>
}

/**
 * Ends one or more commands and everything they started, such as the git push under
 * `gh repo create --push`, which would otherwise run on: `taskkill /T` on Windows; elsewhere
 * their descendants, listed while they still run, since children lose their parent once it is
 * gone. They share the agent host's process group, so the group is not signalled.
 */
async function stopTree(
  control: ProcessControl,
  pids: number | readonly number[],
  tools?: ToolOptions,
): Promise<void> {
  const roots = typeof pids === 'number' ? [pids] : pids
  if (roots.length === 0) return
  if (control.platform === 'win32') {
    try {
      await control.taskkill([...roots], tools)
      return
    } catch {
      for (const pid of roots) {
        try {
          control.kill(pid, 'SIGKILL')
        } catch {
          // Already gone.
        }
      }
      return
    }
  }
  const rows = await control.list(tools).catch(() => [])
  const targets = new Set<number>(roots)
  for (const pid of roots) {
    for (const row of descendantsOf(rows, pid)) targets.add(row.pid)
  }
  for (const target of targets) {
    try {
      control.kill(target, 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
}

export function createExec(
  getEnv: () => NodeJS.ProcessEnv,
  {
    platform = process.platform,
    find = findWindowsExecutable,
    control = processControl(platform as Platform),
    runFile = (command, args, opts, cb) => execFile(command, args, opts, cb),
    maxConcurrency,
    ready,
  }: CreateExecOptions = {},
): ExecRunner {
  const explicitLimit =
    typeof maxConcurrency === 'number' && Number.isFinite(maxConcurrency) && maxConcurrency >= 1
      ? Math.trunc(maxConcurrency)
      : null
  const children = new Set<ChildProcess>()
  const resolved = new Map<string, string>()
  let stopped = false
  let stopping: Promise<void> | null = null

  interface SlotWaiter {
    lane: ExecLane
    settled: boolean
    grant(): void
    cancel(result: ExecResult): void
  }

  interface ExecPool {
    limit: number
    active: number
    waiters: SlotWaiter[]
  }

  const singlePool: ExecPool | null =
    explicitLimit !== null ? { limit: explicitLimit, active: 0, waiters: [] } : null
  const pools: Record<ExecPoolKind, ExecPool> = {
    local: singlePool ?? { limit: LOCAL_GIT_POOL_LIMIT, active: 0, waiters: [] },
    status: singlePool ?? { limit: STATUS_GIT_POOL_LIMIT, active: 0, waiters: [] },
    network: singlePool ?? { limit: NETWORK_GIT_POOL_LIMIT, active: 0, waiters: [] },
    gh: singlePool ?? { limit: GH_POOL_LIMIT, active: 0, waiters: [] },
  }
  const allPools: ExecPool[] = singlePool
    ? [singlePool]
    : [pools.local, pools.status, pools.network, pools.gh]

  function releaseSlot(pool: ExecPool): void {
    if (pool.active > 0) pool.active -= 1
    while (pool.active < pool.limit && pool.waiters.length > 0) {
      const normal = pool.waiters.findIndex((waiter) => waiter.lane.priority === 'normal')
      const next = pool.waiters.splice(Math.max(normal, 0), 1)[0]!
      if (next.settled) continue
      pool.active += 1
      next.grant()
      return
    }
  }

  /**
   * 申请一个并发槽位；若队列已满则异步等待，等待期间完整响应 `signal`、总超时与 `killAll()`，
   * 确保任何异常路径都不会泄漏槽位或死锁。
   */
  function acquireSlot(
    pool: ExecPool,
    timeoutMs: number,
    deadline: number,
    signal: AbortSignal | undefined,
    lane: ExecLane,
  ): Promise<{ granted: true; release(): void } | { granted: false; result: ExecResult }> {
    if (stopped) {
      return Promise.resolve({
        granted: false,
        result: failed('killed', 'The git service was disposed'),
      })
    }
    if (signal?.aborted) {
      return Promise.resolve({
        granted: false,
        result: failed('killed', 'The command was aborted'),
      })
    }
    const makeRelease = (): (() => void) => {
      let released = false
      return () => {
        if (released) return
        released = true
        releaseSlot(pool)
      }
    }
    if (pool.active < pool.limit) {
      pool.active += 1
      return Promise.resolve({ granted: true, release: makeRelease() })
    }
    const waitMs = deadline - Date.now()
    if (waitMs <= 0) {
      return Promise.resolve({
        granted: false,
        result: failed('timeout', `timed out after ${timeoutMs} ms`),
      })
    }

    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        signal?.removeEventListener('abort', onAbort)
      }
      const removeFromQueue = (): void => {
        const idx = pool.waiters.indexOf(waiter)
        if (idx >= 0) pool.waiters.splice(idx, 1)
      }
      const waiter: SlotWaiter = {
        lane,
        settled: false,
        grant() {
          if (waiter.settled) {
            releaseSlot(pool)
            return
          }
          waiter.settled = true
          cleanup()
          resolve({ granted: true, release: makeRelease() })
        },
        cancel(result) {
          if (waiter.settled) return
          waiter.settled = true
          cleanup()
          removeFromQueue()
          resolve({ granted: false, result })
        },
      }
      const onAbort = (): void => {
        waiter.cancel(failed('killed', 'The command was aborted'))
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => {
        waiter.cancel(failed('timeout', `timed out after ${timeoutMs} ms`))
      }, waitMs)
      timer.unref?.()
      pool.waiters.push(waiter)
    })
  }

  // On Windows the command is found here, because CreateProcess looks in the working
  // directory first and the working directory is a repository we do not trust.
  async function commandPath(file: string, env: NodeJS.ProcessEnv): Promise<string | null> {
    if (platform !== 'win32') return file
    const key = `${file}\0${env.PATH ?? env.Path ?? ''}`
    const known = resolved.get(key)
    if (known !== undefined) return known
    const found = await find(file, env)
    // A miss is not cached: the command may be installed a moment later.
    if (found !== null) resolved.set(key, found)
    return found
  }

  const exec: Exec = async (file, args, options) => {
    if (stopped) return failed('killed', 'The git service was disposed')
    if (options.signal?.aborted) return failed('killed', 'The command was aborted')
    const poolKind = classifyExecPool(file, args)
    const late = (): boolean =>
      options.deadlineMs !== undefined && options.deadlineMs - Date.now() < options.timeoutMs
    if (late()) return failed('timeout', 'No time was left to run the command')
    if (ready && (poolKind === 'network' || poolKind === 'gh')) await ready(poolKind)
    const startedAt = Date.now()
    const baseEnv = { ...getEnv(), ...CHILD_ENV, ...options.env }
    const baseName = file.replace(/^.*[\\/]/, '').toLowerCase()
    if ((baseName === 'glab' || baseName === 'glab.exe') && options.env?.NO_PROMPT === undefined) {
      delete baseEnv.NO_PROMPT
    }
    const { args: execArgs, env } = isGitExecutable(file)
      ? hardenGitExec(args, baseEnv, options.cwd, options.env)
      : { args, env: baseEnv }
    const command = await commandPath(file, env)
    if (command === null) return failed('not-found', `${file} was not found on PATH`)
    if (stopped) return failed('killed', 'The git service was disposed')
    if (options.signal?.aborted) return failed('killed', 'The command was aborted')

    // Separate queue wait from per-command execution timeout for `gh` and `git status`
    // (or explicit `queueTimeoutMs`) so queued bursts do not consume their execution budget.
    const separateQueueTimeout =
      poolKind === 'gh' || poolKind === 'status' || options.queueTimeoutMs !== undefined
    const queueLimitMs =
      options.queueTimeoutMs ??
      (poolKind === 'gh'
        ? options.timeoutMs * GH_QUEUE_TIMEOUT_MULTIPLIER
        : poolKind === 'status'
          ? options.timeoutMs * STATUS_QUEUE_TIMEOUT_MULTIPLIER
          : options.timeoutMs)
    // The wait for a turn ends in time for a whole run before the deadline.
    const queueTimeoutMs =
      options.deadlineMs === undefined
        ? queueLimitMs
        : Math.min(queueLimitMs, options.deadlineMs - options.timeoutMs - Date.now())
    if (queueTimeoutMs <= 0) return failed('timeout', 'No time was left to run the command')
    const queueDeadline = (separateQueueTimeout ? Date.now() : startedAt) + queueTimeoutMs
    const pool = pools[poolKind]
    const lane: ExecLane = options.lane ?? { priority: options.priority ?? 'normal' }
    const queueStartedAt = Date.now()
    const slot = await acquireSlot(pool, queueTimeoutMs, queueDeadline, options.signal, lane)
    if (!slot.granted) return slot.result
    lane.begun = true
    const queueMs = Math.max(0, Date.now() - queueStartedAt)
    const parsedCmd = isGitExecutable(file)
      ? (parseGitInvocation(args, undefined).subcommand ?? 'git')
      : file.replace(/^.*[\\/]/, '').toLowerCase()

    try {
      if (stopped) return failed('killed', 'The git service was disposed')
      if (options.signal?.aborted) return failed('killed', 'The command was aborted')
      if (late()) return failed('timeout', 'No time was left to run the command')
      let execTimeoutMs: number
      if (separateQueueTimeout) {
        execTimeoutMs = options.timeoutMs
      } else {
        const remainingMs = queueDeadline - Date.now()
        if (remainingMs <= 0) {
          return failed('timeout', `timed out after ${options.timeoutMs} ms`)
        }
        // Grant at least half the timeout window after waiting so a newly started child is not killed early.
        execTimeoutMs = Math.max(
          remainingMs,
          Math.min(options.timeoutMs, Math.ceil(options.timeoutMs * 0.5)),
        )
      }

      const execStartedAt = Date.now()
      const result = await new Promise<ExecResult>((resolve) => {
        const elapsedMs = (): number => Math.max(0, Date.now() - execStartedAt)
        let child: ChildProcess
        let timer: ReturnType<typeof setTimeout> | undefined
        let timedOut = false
        let aborted = false
        const onAbort = (): void => {
          aborted = true
          if (child?.pid !== undefined) {
            void stopTree(control, child.pid)
          } else {
            child?.kill()
          }
        }
        try {
          child = runFile(
            command,
            [...execArgs],
            {
              cwd: options.cwd,
              env,
              maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
              windowsHide: true,
              encoding: options.bytes ? 'buffer' : 'utf8',
            },
            (error, out, err) => {
              const stdout = out.toString()
              const stderr = err.toString()
              const kept = typeof out === 'string' ? {} : { stdoutBytes: out }
              clearTimeout(timer)
              options.signal?.removeEventListener('abort', onAbort)
              children.delete(child)
              const durationMs = elapsedMs()
              if (aborted) {
                resolve({
                  code: null,
                  stdout,
                  stderr,
                  failure: 'killed',
                  message: 'The command was aborted',
                  durationMs,
                })
                return
              }
              if (stopped) {
                resolve({
                  code: null,
                  stdout,
                  stderr,
                  failure: 'killed',
                  message: 'The git service was disposed',
                  durationMs,
                })
                return
              }
              if (!error) {
                resolve({
                  code: 0,
                  stdout,
                  stderr,
                  ...kept,
                  failure: null,
                  message: '',
                  durationMs,
                })
                return
              }
              if (timedOut) {
                const message = `timed out after ${options.timeoutMs} ms`
                resolve({ code: null, stdout, stderr, failure: 'timeout', message, durationMs })
                return
              }
              const code: unknown = error.code
              if (typeof code === 'number') {
                resolve({ code, stdout, stderr, failure: null, message: error.message, durationMs })
                return
              }
              void classify(error, options.cwd).then((failure) => {
                // The cached location may be stale, such as after an uninstall.
                if (failure === 'not-found') resolved.clear()
                resolve({
                  code: null,
                  stdout,
                  stderr,
                  ...kept,
                  failure,
                  message: error.message,
                  durationMs,
                })
              })
            },
          )
        } catch (error) {
          resolve({
            ...failed('spawn', error instanceof Error ? error.message : String(error)),
            durationMs: elapsedMs(),
          })
          return
        }
        children.add(child)
        const pid = child.pid
        if (options.signal) {
          if (options.signal.aborted) {
            onAbort()
          } else {
            options.signal.addEventListener('abort', onAbort, { once: true })
          }
        }
        if (pid !== undefined) {
          timer = setTimeout(() => {
            timedOut = true
            void stopTree(control, pid)
          }, execTimeoutMs)
        }
        // Close stdin (after writing any requested payload) so a stray prompt fails instead of hanging.
        child.stdin?.on('error', () => {})
        if (options.stdin !== undefined) {
          child.stdin?.end(options.stdin)
        } else {
          child.stdin?.end()
        }
      })
      recordHostGitTiming(
        poolKind,
        parsedCmd,
        queueMs,
        result.durationMs ?? Math.max(0, Date.now() - execStartedAt),
        children.size + 1,
        result.failure,
      )
      return result
    } finally {
      slot.release()
    }
  }

  execEnvs.set(exec, getEnv)

  return {
    exec,
    killAll() {
      stopped = true
      for (const pool of allPools) {
        for (const waiter of pool.waiters.splice(0)) {
          waiter.cancel(failed('killed', 'The git service was disposed'))
        }
      }
      const pids: number[] = []
      for (const child of children) {
        if (child.pid !== undefined) pids.push(child.pid)
        else child.kill()
      }
      children.clear()
      if (pids.length === 0) return stopping ?? Promise.resolve()
      const current = stopTree(control, pids, { quitting: true })
      stopping = stopping ? Promise.all([stopping, current]).then(() => undefined) : current
      return stopping
    },
  }
}

function failed(failure: ExecFailure, message: string): ExecResult {
  return { code: null, stdout: '', stderr: '', failure, message }
}

async function classify(error: ExecFileException, cwd: string | undefined): Promise<ExecFailure> {
  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'max-buffer'
  if (error.killed) return 'killed'
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
    // Node reports a missing working directory as ENOENT for the command.
    if (cwd !== undefined && !(await isDirectory(cwd))) return 'cwd-missing'
    return 'not-found'
  }
  return 'spawn'
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

function failureLine(result: ExecResult, say: typeof t): string {
  const detail = result.stderr.trim() || result.message
  switch (result.failure) {
    case 'timeout':
      return say('git.failure.timeout')
    case 'not-found':
      return say('git.failure.notFound')
    case 'cwd-missing':
      return say('git.failure.cwdMissing')
    case null:
      return detail || say('git.failure.exitCode', { code: String(result.code) })
    default:
      return detail || result.failure
  }
}

/** The result as one line for logs, always in English. */
export function describeFailure(result: ExecResult): string {
  return failureLine(result, tEnglish)
}

/** The result as one line for the user, in their language; git's own words stay as it wrote them. */
export function failureText(result: ExecResult): string {
  return failureLine(result, t)
}

/** A failed command as one line for the user: the command, then why. */
export function commandFailureText(command: string, result: ExecResult): string {
  return t('git.failure.command', { command, detail: failureText(result) })
}

export const GIT_TIMEOUT_MS = 10_000
export const FETCH_TIMEOUT_MS = 60_000
export const GH_TIMEOUT_MS = 10_000

/** A command that ran but did not succeed, or did not run at all. */
export class CommandError extends Error {
  /** The message in English, for logs; `message` is in the user's language. */
  readonly log: string

  constructor(
    readonly label: string,
    readonly result: ExecResult,
  ) {
    super(commandFailureText(label, result))
    this.name = 'CommandError'
    this.log = `${label}: ${describeFailure(result)}`
  }
}

/** Returns the result when the command exited with code 0, else throws a CommandError. */
export function expectOk(label: string, result: ExecResult): ExecResult {
  if (result.failure !== null || result.code !== 0) throw new CommandError(label, result)
  return result
}
