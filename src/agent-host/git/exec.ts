// Runs git and gh as child processes: never through a shell, always with a timeout.

import { execFile, type ChildProcess, type ExecFileException } from 'node:child_process'
import { stat } from 'node:fs/promises'
import type { Platform } from '@shared/platform'
import { t, tEnglish } from '../i18n'
import { descendantsOf, processControl, type ProcessControl } from '../process-tree'
import { findWindowsExecutable } from './executable'

export type ExecFailure =
  'not-found' | 'cwd-missing' | 'timeout' | 'max-buffer' | 'killed' | 'spawn'

export interface ExecResult {
  /** The exit code; null when the process did not exit on its own (see `failure`). */
  code: number | null
  stdout: string
  stderr: string
  /** Why there is no exit code, or null when the process ran to its end. */
  failure: ExecFailure | null
  message: string
}

export interface ExecOptions {
  cwd?: string
  timeoutMs: number
  /** Optional wait limit in the pool queue; when set (or for `gh`), kept separate from `timeoutMs`. */
  queueTimeoutMs?: number
  /** Merged over the base environment. */
  env?: NodeJS.ProcessEnv
  maxBuffer?: number
  /** Optional abort signal respected while queued and while running. */
  signal?: AbortSignal
}

/** Never rejects: every outcome is in the result. */
export type Exec = (
  file: string,
  args: readonly string[],
  options: ExecOptions,
) => Promise<ExecResult>

export interface ExecRunner {
  exec: Exec
  /** Terminates every running child and makes later results report `killed`. */
  killAll(): void
}

// No locale: the few human-readable outputs that are matched (shortstat, error
// messages) must not be translated. The rest keeps git, gh, and glab from waiting for input.
export const CHILD_ENV: NodeJS.ProcessEnv = {
  GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
  GH_PROMPT_DISABLED: '1',
  GH_NO_UPDATE_NOTIFIER: '1',
  GLAB_CHECK_UPDATE: 'false',
  NO_PROMPT: '1',
  LC_ALL: 'C',
}

const DEFAULT_MAX_BUFFER = 32 * 1024 * 1024
/** 默认本地 git 并发上限，避免瞬时并发大量子进程争抢 CPU 与磁盘 IO。 */
export const DEFAULT_EXEC_MAX_CONCURRENCY = 8
const LOCAL_GIT_POOL_LIMIT = 6
const NETWORK_GIT_POOL_LIMIT = 2
const GH_POOL_LIMIT = 3
/** Multiplies `timeoutMs` for `gh` pool queue waiting so bursts do not expire before running. */
export const GH_QUEUE_TIMEOUT_MULTIPLIER = 6

const NETWORK_GIT_SUBCOMMANDS = new Set(['fetch', 'pull', 'push', 'ls-remote', 'clone'])

type ExecPoolKind = 'local' | 'network' | 'gh'

/** 按命令类别分池，防止慢速网络命令（gh / git fetch）占满槽位饿死本地 git status。 */
function classifyExecPool(file: string, args: readonly string[]): ExecPoolKind {
  const base = file.replace(/^.*[\\/]/, '').toLowerCase()
  if (base === 'gh' || base === 'gh.exe' || base === 'glab' || base === 'glab.exe') return 'gh'
  if (base === 'git' || base === 'git.exe') {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!
      if (arg === '-C' || arg === '-c' || arg === '--git-dir' || arg === '--work-tree') {
        i++
        continue
      }
      if (arg.startsWith('-')) continue
      return NETWORK_GIT_SUBCOMMANDS.has(arg) ? 'network' : 'local'
    }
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
    encoding: 'utf8'
  },
  callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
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
}

/**
 * Ends a command that ran out of time and what it started, such as the git push under
 * `gh repo create --push`, which would otherwise run on: `taskkill /T` on Windows; elsewhere
 * its descendants, listed while it still runs, since its children lose it as their parent once
 * it is gone. They share the agent host's process group, so the group is not signalled.
 */
async function stopTree(control: ProcessControl, pid: number): Promise<void> {
  if (control.platform === 'win32') {
    await control.taskkill([pid]).catch(() => {})
    return
  }
  const rows = await control.list().catch(() => [])
  for (const target of [pid, ...descendantsOf(rows, pid).map((row) => row.pid)]) {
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
  }: CreateExecOptions = {},
): ExecRunner {
  const explicitLimit =
    typeof maxConcurrency === 'number' && Number.isFinite(maxConcurrency) && maxConcurrency >= 1
      ? Math.trunc(maxConcurrency)
      : null
  const children = new Set<ChildProcess>()
  const resolved = new Map<string, string>()
  let stopped = false

  interface SlotWaiter {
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
    network: singlePool ?? { limit: NETWORK_GIT_POOL_LIMIT, active: 0, waiters: [] },
    gh: singlePool ?? { limit: GH_POOL_LIMIT, active: 0, waiters: [] },
  }
  const allPools: ExecPool[] = singlePool ? [singlePool] : [pools.local, pools.network, pools.gh]

  function releaseSlot(pool: ExecPool): void {
    if (pool.active > 0) pool.active -= 1
    while (pool.active < pool.limit && pool.waiters.length > 0) {
      const next = pool.waiters.shift()!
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
    const startedAt = Date.now()
    const env = { ...getEnv(), ...CHILD_ENV, ...options.env }
    const command = await commandPath(file, env)
    if (command === null) return failed('not-found', `${file} was not found on PATH`)
    if (stopped) return failed('killed', 'The git service was disposed')
    if (options.signal?.aborted) return failed('killed', 'The command was aborted')

    const poolKind = classifyExecPool(file, args)
    // Separate queue wait from per-command execution timeout for `gh` (or explicit `queueTimeoutMs`)
    // so queued bursts behind GH_POOL_LIMIT do not consume their execution budget before starting.
    const separateQueueTimeout = poolKind === 'gh' || options.queueTimeoutMs !== undefined
    const queueTimeoutMs =
      options.queueTimeoutMs ??
      (poolKind === 'gh' ? options.timeoutMs * GH_QUEUE_TIMEOUT_MULTIPLIER : options.timeoutMs)
    const queueDeadline = (separateQueueTimeout ? Date.now() : startedAt) + queueTimeoutMs
    const pool = pools[poolKind]
    const slot = await acquireSlot(pool, queueTimeoutMs, queueDeadline, options.signal)
    if (!slot.granted) return slot.result

    try {
      if (stopped) return failed('killed', 'The git service was disposed')
      if (options.signal?.aborted) return failed('killed', 'The command was aborted')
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

      return await new Promise<ExecResult>((resolve) => {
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
            [...args],
            {
              cwd: options.cwd,
              env,
              maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
              windowsHide: true,
              encoding: 'utf8',
            },
            (error, stdout, stderr) => {
              clearTimeout(timer)
              options.signal?.removeEventListener('abort', onAbort)
              children.delete(child)
              if (aborted) {
                resolve({
                  code: null,
                  stdout,
                  stderr,
                  failure: 'killed',
                  message: 'The command was aborted',
                })
                return
              }
              if (!error) {
                resolve({ code: 0, stdout, stderr, failure: null, message: '' })
                return
              }
              if (timedOut) {
                const message = `timed out after ${options.timeoutMs} ms`
                resolve({ code: null, stdout, stderr, failure: 'timeout', message })
                return
              }
              const code: unknown = error.code
              if (typeof code === 'number') {
                resolve({ code, stdout, stderr, failure: null, message: error.message })
                return
              }
              void classify(error, options.cwd).then((failure) => {
                // The cached location may be stale, such as after an uninstall.
                if (failure === 'not-found') resolved.clear()
                resolve({ code: null, stdout, stderr, failure, message: error.message })
              })
            },
          )
        } catch (error) {
          resolve(failed('spawn', error instanceof Error ? error.message : String(error)))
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
        // Nothing here reads input; a closed stdin makes a stray prompt fail instead of hang.
        child.stdin?.on('error', () => {})
        child.stdin?.end()
      })
    } finally {
      slot.release()
    }
  }

  return {
    exec,
    killAll() {
      stopped = true
      for (const pool of allPools) {
        for (const waiter of pool.waiters.splice(0)) {
          waiter.cancel(failed('killed', 'The git service was disposed'))
        }
      }
      for (const child of children) child.kill()
      children.clear()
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
