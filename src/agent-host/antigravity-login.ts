// In-app Google OAuth login manager for Google Antigravity (`agy acp --login`).
//
// Driving `agy acp --login` directly over piped stdio avoids shell-quoting failures across
// Windows PowerShell / CMD / POSIX shells and works identically for local and remote hosts.
// The authorization code entered by the user goes straight to `agy`'s stdin and is never logged.

import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { needsShell, type Env } from './find-command'

const LOGIN_START_TIMEOUT_MS = 30_000
const LOGIN_FINISH_TIMEOUT_MS = 60_000
const LOGIN_WAIT_TIMEOUT_MS = 15 * 60_000
const SIGN_IN_URL_RE = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/

interface ActiveLogin {
  child: ChildProcess
  waitTimer: ReturnType<typeof setTimeout>
  output: string
  exited: { code: number | null; error?: string } | null
  waiters: Array<() => void>
}

export interface StartAgyLoginOptions {
  agentId: AgentId
  program: string
  /** Isolated `.gemini` directory to pass via `--gemini-dir`; null for the default agent. */
  geminiDir: string | null
  env: Env
  platform: Platform
  startTimeoutMs?: number
  waitTimeoutMs?: number
  spawnFn?: typeof spawn
}

function lastNonEmptyLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  return lines.at(-1) ?? ''
}

function stopChild(child: ChildProcess): void {
  try {
    child.stdin?.end()
  } catch {
    // Ignore already-closed stdin.
  }
  try {
    child.kill()
  } catch {
    // Ignore already-exited child.
  }
}

export class AntigravityLoginManager {
  private readonly active = new Map<AgentId, ActiveLogin>()

  /**
   * Starts `agy acp --login` for `agentId` and resolves with the Google OAuth URL once `agy`
   * prints it. Starting a second login for the same agent stops the previous one.
   */
  async start(options: StartAgyLoginOptions): Promise<{ url: string }> {
    this.cancel(options.agentId)
    if (options.geminiDir) {
      // Pre-create the CLI data directory so `agy acp --login` does not emit summary_store errors.
      const p = options.platform === 'win32' ? path.win32 : path.posix
      await mkdir(p.join(options.geminiDir, 'antigravity-cli'), { recursive: true, mode: 0o700 })
    }
    const args = [
      'acp',
      '--login',
      ...(options.geminiDir ? ['--gemini-dir', options.geminiDir] : []),
    ]
    const spawnProcess = options.spawnFn ?? spawn
    const startTimeoutMs = options.startTimeoutMs ?? LOGIN_START_TIMEOUT_MS
    const waitTimeoutMs = options.waitTimeoutMs ?? LOGIN_WAIT_TIMEOUT_MS

    return await new Promise<{ url: string }>((resolve, reject) => {
      let child: ChildProcess
      try {
        child = spawnProcess(options.program, args, {
          cwd: os.tmpdir(),
          env: options.env as NodeJS.ProcessEnv,
          shell: needsShell(options.program, options.platform),
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
      } catch (error) {
        reject(new Error(`Could not start agy for sign-in: ${(error as Error).message}`))
        return
      }

      let settled = false
      const settleResolve = (url: string): void => {
        if (settled) return
        settled = true
        clearTimeout(startTimer)
        resolve({ url })
      }
      const settleReject = (message: string): void => {
        if (settled) return
        settled = true
        clearTimeout(startTimer)
        reject(new Error(message))
      }

      const waitTimer = setTimeout(() => {
        if (this.active.get(options.agentId) === entry) {
          this.active.delete(options.agentId)
        }
        stopChild(child)
      }, waitTimeoutMs)
      waitTimer.unref?.()

      const entry: ActiveLogin = {
        child,
        waitTimer,
        output: '',
        exited: null,
        waiters: [],
      }
      this.active.set(options.agentId, entry)

      const startTimer = setTimeout(() => {
        if (this.active.get(options.agentId) === entry) {
          this.active.delete(options.agentId)
        }
        clearTimeout(waitTimer)
        stopChild(child)
        const tail = lastNonEmptyLine(entry.output)
        settleReject(
          `agy did not print a sign-in link within ${Math.round(startTimeoutMs / 1000)}s${tail ? ` (${tail})` : ''}.`,
        )
      }, startTimeoutMs)
      startTimer.unref?.()

      const onData = (chunk: string | Buffer): void => {
        entry.output += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        const match = SIGN_IN_URL_RE.exec(entry.output)
        if (match?.[0]) settleResolve(match[0])
      }

      child.stdout?.setEncoding('utf8')
      child.stderr?.setEncoding('utf8')
      child.stdout?.on('data', onData)
      child.stderr?.on('data', onData)
      child.stdin?.on('error', () => {})

      child.on('error', (error) => {
        clearTimeout(waitTimer)
        if (this.active.get(options.agentId) === entry) this.active.delete(options.agentId)
        entry.exited = { code: null, error: error.message }
        for (const wake of entry.waiters.splice(0)) wake()
        settleReject(`Could not run agy: ${error.message}`)
      })

      child.on('close', (code) => {
        clearTimeout(waitTimer)
        if (this.active.get(options.agentId) === entry) this.active.delete(options.agentId)
        entry.exited ??= { code }
        for (const wake of entry.waiters.splice(0)) wake()
        if (!settled) {
          if (/Usage:/i.test(entry.output) && !SIGN_IN_URL_RE.test(entry.output)) {
            settleReject(
              'This agy version does not support `agy acp --login`. Update agy to 1.5.16 or newer and try again.',
            )
            return
          }
          const tail = lastNonEmptyLine(entry.output)
          settleReject(
            `agy exited before printing a sign-in link${tail ? `: ${tail}` : ` (exit code ${String(code)})`}.`,
          )
        }
      })
    })
  }

  /** Submits the pasted authorization code or callback URL to the running `agy acp --login` process. */
  async finish(
    agentId: AgentId,
    codeOrUrl: string,
    options: { finishTimeoutMs?: number } = {},
  ): Promise<void> {
    const entry = this.active.get(agentId)
    const trimmed = codeOrUrl.trim()
    if (!trimmed || /[\r\n]/.test(trimmed)) {
      throw new Error('Paste the authorization code or full callback URL shown by Google.')
    }
    if (!entry || entry.exited) {
      throw new Error('This sign-in session has expired. Start sign-in again to get a new link.')
    }
    const finishTimeoutMs = options.finishTimeoutMs ?? LOGIN_FINISH_TIMEOUT_MS
    const beforeLen = entry.output.length
    const exitedPromise = new Promise<{
      kind: 'exited'
      exit: { code: number | null; error?: string } | null
    }>((resolve) => {
      if (entry.exited) {
        resolve({ kind: 'exited', exit: entry.exited })
        return
      }
      entry.waiters.push(() => resolve({ kind: 'exited', exit: entry.exited }))
    })
    let timer: ReturnType<typeof setTimeout> | null = null
    const timeoutPromise = new Promise<{ kind: 'timeout' }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'timeout' }), finishTimeoutMs)
      timer.unref?.()
    })

    let exit: { code: number | null; error?: string } | null
    try {
      entry.child.stdin?.write(`${trimmed}\n`)
      const outcome = await Promise.race([exitedPromise, timeoutPromise])
      if (outcome.kind === 'timeout') {
        this.cancel(agentId)
        throw new Error(
          `agy did not finish signing in within ${Math.round(finishTimeoutMs / 1000)}s.`,
        )
      }
      exit = outcome.exit
    } finally {
      if (timer) clearTimeout(timer)
    }

    if (exit?.code === 0) return
    const tail = lastNonEmptyLine(entry.output.slice(beforeLen)) || lastNonEmptyLine(entry.output)
    if (/invalid_grant/i.test(tail)) {
      throw new Error(
        `Google rejected the authorization code (it may be expired, already used, or from another sign-in attempt). Start sign-in again. (${tail})`,
      )
    }
    throw new Error(
      tail ||
        exit?.error ||
        `agy sign-in failed with exit code ${String(exit?.code ?? 'unknown')}.`,
    )
  }

  /** Cancels an active login process for `agentId`, if any. */
  cancel(agentId: AgentId): void {
    const entry = this.active.get(agentId)
    if (!entry) return
    this.active.delete(agentId)
    clearTimeout(entry.waitTimer)
    stopChild(entry.child)
  }

  /** Terminates all active login processes (called when the agent host shuts down). */
  dispose(): void {
    for (const id of [...this.active.keys()]) {
      this.cancel(id)
    }
  }
}
