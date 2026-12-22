// In-app Google OAuth login manager for Google Antigravity (`agy acp --login`, with automatic
// `agy login --no-browser` fallback when an active unified Google session blocks `acp --login`).
//
// Driving `agy` directly over piped stdio avoids shell-quoting failures across Windows PowerShell /
// CMD / POSIX shells and works identically for local and remote hosts. The authorization code
// entered by the user goes straight to `agy`'s stdin and is never logged.

import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { spawnArguments } from './agent-process'
import { AGY_FILE_TOKEN_ENV } from './antigravity-token'
import { needsShell, type Env } from './find-command'
import { withHome } from './shell-env'

const LOGIN_START_TIMEOUT_MS = 30_000
const LOGIN_FINISH_TIMEOUT_MS = 60_000
const LOGIN_WAIT_TIMEOUT_MS = 15 * 60_000
const SIGN_IN_URL_RE = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/
const UNIFIED_SESSION_ACTIVE_RE = /unified\s+Google\s+session\s+is\s+active/i

interface ActiveLogin {
  child: ChildProcess
  waitTimer: ReturnType<typeof setTimeout>
  output: string
  exited: { code: number | null; error?: string } | null
  waiters: Array<() => void>
  onCancel?: () => void
}

type StartAttemptResult =
  { kind: 'url'; url: string } | { kind: 'exited'; code: number | null; output: string }

interface SpawnLoginAttemptOptions {
  agentId: AgentId
  seq: number
  program: string
  args: readonly string[]
  env: Env
  platform: Platform
  startTimeoutMs: number
  waitTimeoutMs: number
  spawnFn?: typeof spawn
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

function withFileTokenEnv(env: Env, platform: Platform): Env {
  const out: Env = { ...env }
  if (platform === 'win32') {
    for (const key of Object.keys(out)) {
      if (key.toUpperCase() === AGY_FILE_TOKEN_ENV) delete out[key]
    }
  } else {
    delete out[AGY_FILE_TOKEN_ENV]
  }
  out[AGY_FILE_TOKEN_ENV] = '1'
  return out
}

/**
 * Environment for `agy login --no-browser` fallback. `agy login` takes no `--gemini-dir` flag, so
 * isolated accounts are scoped by pointing HOME/USERPROFILE at the parent of `.gemini` with
 * file-backed token storage forced. Returns null when a non-standard `geminiDir` cannot be safely
 * mapped without risking the user's real home or keyring.
 */
function unifiedFallbackEnv(geminiDir: string | null, env: Env, platform: Platform): Env | null {
  if (!geminiDir) return env
  const p = platform === 'win32' ? path.win32 : path.posix
  if (p.basename(geminiDir) !== '.gemini') return null
  const isolatedHome = p.dirname(geminiDir)
  if (!isolatedHome || isolatedHome === geminiDir) return null
  return withFileTokenEnv(withHome(env, isolatedHome, platform), platform)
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
  private readonly startSeq = new Map<AgentId, number>()

  /**
   * Starts `agy acp --login` for `agentId` (falling back to `agy login --no-browser` when an
   * active unified Google session blocks `acp --login`) and resolves with the Google OAuth URL
   * once `agy` prints it. Starting a second login for the same agent stops the previous one.
   */
  async start(options: StartAgyLoginOptions): Promise<{ url: string }> {
    this.cancel(options.agentId)
    const seq = (this.startSeq.get(options.agentId) ?? 0) + 1
    this.startSeq.set(options.agentId, seq)
    if (options.geminiDir) {
      // Pre-create the CLI data directory so `agy acp --login` does not emit summary_store errors.
      const p = options.platform === 'win32' ? path.win32 : path.posix
      await mkdir(p.join(options.geminiDir, 'antigravity-cli'), { recursive: true, mode: 0o700 })
    }
    if (this.startSeq.get(options.agentId) !== seq) {
      throw new Error('Sign-in was cancelled.')
    }
    const startTimeoutMs = options.startTimeoutMs ?? LOGIN_START_TIMEOUT_MS
    const waitTimeoutMs = options.waitTimeoutMs ?? LOGIN_WAIT_TIMEOUT_MS
    const deadline = Date.now() + startTimeoutMs
    const acpArgs = [
      'acp',
      '--login',
      ...(options.geminiDir ? ['--gemini-dir', options.geminiDir] : []),
    ]

    const first = await this.spawnLoginAttempt({
      agentId: options.agentId,
      seq,
      program: options.program,
      args: acpArgs,
      env: options.env,
      platform: options.platform,
      startTimeoutMs,
      waitTimeoutMs,
      spawnFn: options.spawnFn,
    })
    if (first.kind === 'url') return { url: first.url }
    if (this.startSeq.get(options.agentId) !== seq) {
      throw new Error('Sign-in was cancelled.')
    }
    if (/Usage:/i.test(first.output) && !SIGN_IN_URL_RE.test(first.output)) {
      throw new Error(
        'This agy version does not support `agy acp --login`. Update agy to 1.5.16 or newer and try again.',
      )
    }
    if (UNIFIED_SESSION_ACTIVE_RE.test(first.output)) {
      const fallbackEnv = unifiedFallbackEnv(options.geminiDir, options.env, options.platform)
      if (!fallbackEnv) {
        throw new Error(
          'An active unified Google session prevented `agy acp --login` from starting. Run `agy login` (or `agy logout` then `agy login`) in a terminal, then refresh.',
        )
      }
      const remainingStartMs = Math.max(1, deadline - Date.now())
      let fallback: StartAttemptResult
      try {
        fallback = await this.spawnLoginAttempt({
          agentId: options.agentId,
          seq,
          program: options.program,
          args: ['login', '--no-browser'],
          env: fallbackEnv,
          platform: options.platform,
          startTimeoutMs: remainingStartMs,
          waitTimeoutMs,
          spawnFn: options.spawnFn,
        })
      } catch (error) {
        if (this.startSeq.get(options.agentId) !== seq) throw error
        throw new Error(
          `An active unified Google session prevented \`agy acp --login\` from starting, and fallback \`agy login --no-browser\` failed: ${(error as Error).message} Run \`agy login\` (or \`agy logout\` then \`agy login\`) in a terminal, then refresh.`,
          { cause: error },
        )
      }
      if (fallback.kind === 'url') return { url: fallback.url }
      if (this.startSeq.get(options.agentId) !== seq) {
        throw new Error('Sign-in was cancelled.')
      }
      const detail = lastNonEmptyLine(fallback.output)
      throw new Error(
        `An active unified Google session prevented \`agy acp --login\` from starting, and \`agy login --no-browser\` exited before printing a sign-in link${detail ? `: ${detail}` : ` (exit code ${String(fallback.code)})`}. Run \`agy login\` (or \`agy logout\` then \`agy login\`) in a terminal, then refresh.`,
      )
    }
    const tail = lastNonEmptyLine(first.output)
    throw new Error(
      `agy exited before printing a sign-in link${tail ? `: ${tail}` : ` (exit code ${String(first.code)})`}.`,
    )
  }

  private async spawnLoginAttempt(options: SpawnLoginAttemptOptions): Promise<StartAttemptResult> {
    const spawnProcess = options.spawnFn ?? spawn
    return await new Promise<StartAttemptResult>((resolve, reject) => {
      if (this.startSeq.get(options.agentId) !== options.seq) {
        reject(new Error('Sign-in was cancelled.'))
        return
      }
      let child: ChildProcess
      try {
        const { file, args, windowsVerbatimArguments } = spawnArguments({
          command: options.program,
          args: [...options.args],
          shell: needsShell(options.program, options.platform),
        })
        child = spawnProcess(file, args, {
          cwd: os.tmpdir(),
          env: options.env as NodeJS.ProcessEnv,
          windowsVerbatimArguments,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
      } catch (error) {
        reject(new Error(`Could not start agy for sign-in: ${(error as Error).message}`))
        return
      }

      let settled = false
      const settleResolve = (result: StartAttemptResult): void => {
        if (settled) return
        settled = true
        clearTimeout(startTimer)
        entry.onCancel = undefined
        resolve(result)
      }
      const settleReject = (message: string): void => {
        if (settled) return
        settled = true
        clearTimeout(startTimer)
        entry.onCancel = undefined
        reject(new Error(message))
      }

      const waitTimer = setTimeout(() => {
        if (this.active.get(options.agentId) === entry) {
          this.active.delete(options.agentId)
        }
        stopChild(child)
      }, options.waitTimeoutMs)
      waitTimer.unref?.()

      const entry: ActiveLogin = {
        child,
        waitTimer,
        output: '',
        exited: null,
        waiters: [],
        onCancel: () => settleReject('Sign-in was cancelled.'),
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
          `agy did not print a sign-in link within ${Math.round(options.startTimeoutMs / 1000)}s${tail ? ` (${tail})` : ''}.`,
        )
      }, options.startTimeoutMs)
      startTimer.unref?.()

      const onData = (chunk: string | Buffer): void => {
        entry.output += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        const match = SIGN_IN_URL_RE.exec(entry.output)
        if (match?.[0]) settleResolve({ kind: 'url', url: match[0] })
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
        settleResolve({ kind: 'exited', code, output: entry.output })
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
    this.startSeq.set(agentId, (this.startSeq.get(agentId) ?? 0) + 1)
    const entry = this.active.get(agentId)
    if (!entry) return
    this.active.delete(agentId)
    clearTimeout(entry.waitTimer)
    entry.onCancel?.()
    stopChild(entry.child)
  }

  /** Terminates all active login processes (called when the agent host shuts down). */
  dispose(): void {
    const ids = new Set<AgentId>([...this.active.keys(), ...this.startSeq.keys()])
    for (const id of ids) {
      this.cancel(id)
    }
    this.startSeq.clear()
  }
}
