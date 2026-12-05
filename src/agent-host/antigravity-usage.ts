// Google Antigravity's plan limits, read with the user's own `agy`. agy 1.5.22+ exposes a
// standalone `agy usage --json` subcommand; older versions fall back to print mode
// `agy -p "/usage" --output-format json` (see vendor-usage/antigravity.ts). Signed out, older agy
// print mode opens a browser to sign in while `agy usage --json` prints a sign-in error, so any
// auth prompt aborts the process immediately and surfaces `auth_required`.

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { runProgram, type ProgramOptions, type ProgramRun } from './adapter-install'
import {
  antigravityTokenFile,
  antigravityUsageProbeHome,
  isAgyTokenRefreshFailure,
  writeAgyTokenFile,
} from './antigravity-token'
import { AgentRequestError } from './connection'
import { findCommand, isExecutableFile, type Env } from './find-command'
import { t } from './i18n'
import { AGY_CLI } from './installed-cli'
import { withHome } from './shell-env'
import type { VendorUsage } from './vendor-usage/common'
import {
  ANTIGRAVITY_USAGE_SUBCOMMAND_VERSION,
  antigravityAuthStateFile,
  parseAntigravityUsage,
  replyError,
} from './vendor-usage/antigravity'
import { versionAtLeast } from './versions'

/** Lines agy prints when signed out (`-p` browser flow or `agy usage --json` error). */
const SIGN_IN_PROMPT = /Authentication required|Please sign in to view account usage/i

/** Errors older agy builds emit when the standalone `usage` subcommand or `--json` is missing. */
const UNSUPPORTED_USAGE_SUBCOMMAND =
  /unexpected argument\s+["']?usage["']?|unknown (?:sub)?command|unknown flag|flags? provided but not defined|unrecognized (?:sub)?command|unrecognized (?:option|flag)/i

const USAGE_SUBCOMMAND_ARGS = ['usage', '--json'] as const
const PRINT_USAGE_ARGS = ['-p', '/usage', '--output-format', 'json'] as const

/**
 * agy spawns a detached `--bg-updater` every 15 minutes, which flashes a terminal window on
 * Windows when it checks `--version`. agy checks this variable for the exact value `'true'`
 * (not `'1'`), so silent background polls always disable it.
 */
const DISABLE_AUTO_UPDATE = 'AGY_CLI_DISABLE_AUTO_UPDATE'

function pollEnv(env: Env, platform: Platform): Env {
  const next: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(env)) {
    if (platform === 'win32' && key.toUpperCase() === DISABLE_AUTO_UPDATE) continue
    next[key] = value
  }
  next[DISABLE_AUTO_UPDATE] = 'true'
  return next
}

export interface AntigravityUsageDeps {
  /** The agent's name, for user-facing errors. */
  name: string
  /** The user's `agy` executable. */
  program: string
  /** Arguments placed before usage/print flags (never ACP-only flags like `--gemini-dir`). */
  args: readonly string[]
  /** The agent's sanitized launch environment. */
  env: Env
  /** A folder of Kettu's own, so no project of the user's is involved. */
  cwd: string
  platform: Platform
  timeoutMs: number
  /** Detected `agy` CLI version, when known; versions below 1.5.22 skip `agy usage --json`. */
  version?: string | null
  /**
   * 独立文件 Token 账号的根目录。传入后会在不含 `conversations/` 的专用探针目录内执行
   * `agy usage --json`，避免与活跃会话争抢目录触发上游 antigravity-cli#1884。
   */
  isolatedTokenHome?: string | null
  /** Runs the program; tests pass their own stub. */
  run?: (options: ProgramOptions) => Promise<ProgramRun>
  /** Checks whether a candidate executable exists on disk; tests pass their own stub. */
  isExecutable?: (file: string) => Promise<boolean>
}

/**
 * Resolves a bare command or extensionless Windows path via PATH, PATHEXT, and Antigravity's
 * standard installer folders so `runProgram` receives the real executable (including `.cmd` shims).
 */
async function resolveProgram(deps: AntigravityUsageDeps): Promise<string> {
  const { program, platform, env } = deps
  const p = platform === 'win32' ? path.win32 : path.posix
  if (p.isAbsolute(program) && (platform !== 'win32' || p.extname(program) !== '')) {
    return program
  }
  const isExecutable = deps.isExecutable ?? ((file: string) => isExecutableFile(file, platform))
  const found = await findCommand(program, { platform, env, isExecutable })
  if (found) return found
  const isBareAgy =
    platform === 'win32' ? program.toLowerCase() === AGY_CLI.command : program === AGY_CLI.command
  if (isBareAgy) {
    for (const candidate of AGY_CLI.installedAt?.(env, platform) ?? []) {
      const installed = await findCommand(candidate, { platform, env, isExecutable })
      if (installed) return installed
    }
  }
  return program
}

function shouldPreferUsageSubcommand(version?: string | null): boolean {
  if (version && !versionAtLeast(version, ANTIGRAVITY_USAGE_SUBCOMMAND_VERSION)) return false
  return true
}

function cliErrorLine(output: string): string | null {
  for (const raw of output.split(/\r?\n/)) {
    const match = /^error:\s*(.+)$/i.exec(raw.trim())
    if (match?.[1]) return match[1].trim()
  }
  return null
}

function refreshFailureDetail(output: string): string {
  const cliError = cliErrorLine(output)
  if (cliError) return cliError.slice(0, 180)
  for (const raw of output.split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (trimmed && isAgyTokenRefreshFailure(trimmed)) return trimmed.slice(0, 180)
  }
  return 'invalid_grant'
}

type UsageAttempt = { ok: true; payload: unknown } | { ok: false; fallback: true }

async function runUsageInvocation(
  deps: AntigravityUsageDeps,
  program: string,
  env: Env,
  invocationArgs: readonly string[],
  allowSubcommandFallback: boolean,
): Promise<UsageAttempt> {
  const abort = new AbortController()
  let signIn = false
  const run = await (deps.run ?? runProgram)({
    program,
    args: [...deps.args, ...invocationArgs],
    cwd: deps.cwd,
    env,
    platform: deps.platform,
    timeoutMs: deps.timeoutMs,
    signal: abort.signal,
    onOutput: (text) => {
      if (signIn || !SIGN_IN_PROMPT.test(text)) return
      signIn = true
      abort.abort()
    },
  })
  const outputText = run.output.toString()
  if (isAgyTokenRefreshFailure(outputText)) {
    throw new AgentRequestError(
      'auth_required',
      t('agent.antigravityTokenRefreshFailed', {
        agent: deps.name,
        detail: refreshFailureDetail(outputText),
      }),
    )
  }
  if (signIn || SIGN_IN_PROMPT.test(outputText)) {
    throw new AgentRequestError(
      'auth_required',
      t('agent.antigravitySignedOut', { agent: deps.name }),
    )
  }
  if (run.timedOut) {
    throw new Error(
      t('agent.antigravity.noAnswer', { command: 'usage', seconds: deps.timeoutMs / 1000 }),
    )
  }
  if (run.error) throw new Error(t('agent.program.notStarted', { name: 'agy', error: run.error }))
  try {
    return { ok: true, payload: JSON.parse(run.stdout) as unknown }
  } catch {
    if (allowSubcommandFallback && UNSUPPORTED_USAGE_SUBCOMMAND.test(outputText)) {
      return { ok: false, fallback: true }
    }
    const cliError = cliErrorLine(outputText)
    if (cliError) {
      throw new Error(t('agent.antigravityLimitsFailed', { agent: deps.name, error: cliError }))
    }
    throw new Error(t('agent.antigravity.noJson', { command: 'usage', code: String(run.code) }))
  }
}

/**
 * 为独立文件 Token 账号准备不含 `conversations/` 的隔离探针 HOME 目录：
 * - 执行前同步当前 OAuth Token 文件与认证状态，确保不触碰活跃会话目录；
 * - 执行结束后若 `agy` 刷新了 OAuth Token 且原账号未被切换，则原子回写原文件；
 * - 无论成功或失败均立刻清理临时 Token 副本，避免长期留存多余凭证文件。
 */
async function withIsolatedProbeHome<T>(
  deps: AntigravityUsageDeps,
  baseEnv: Env,
  runWithEnv: (env: Env) => Promise<T>,
): Promise<T> {
  const ownHome = deps.isolatedTokenHome
  if (!ownHome) return runWithEnv(baseEnv)

  const p = deps.platform === 'win32' ? path.win32 : path.posix
  const sourceTokenPath = antigravityTokenFile(ownHome, deps.platform)
  let originalToken: string
  try {
    originalToken = await readFile(sourceTokenPath, 'utf8')
  } catch {
    throw new AgentRequestError(
      'auth_required',
      t('agent.antigravitySignedOut', { agent: deps.name }),
    )
  }

  const probeHome = antigravityUsageProbeHome(ownHome, deps.platform)
  const probeCliDir = p.join(probeHome, '.gemini', 'antigravity-cli')
  const probeTokenPath = antigravityTokenFile(probeHome, deps.platform)
  const sourceAuthState = antigravityAuthStateFile(ownHome)
  const probeAuthState = antigravityAuthStateFile(probeHome)

  await mkdir(probeCliDir, { recursive: true, mode: 0o700 })
  // 清理任何意外残留的 conversations 目录，彻底杜绝上游启动恢复逻辑干扰在线会话。
  await rm(p.join(probeCliDir, 'conversations'), { recursive: true, force: true }).catch(() => {})
  await writeFile(probeTokenPath, originalToken, { encoding: 'utf8', mode: 0o600 })

  const authStateText = await readFile(sourceAuthState, 'utf8').catch(() => null)
  if (authStateText !== null) {
    await mkdir(p.dirname(probeAuthState), { recursive: true, mode: 0o700 })
    await writeFile(probeAuthState, authStateText, { encoding: 'utf8', mode: 0o600 })
  } else {
    await rm(probeAuthState, { force: true }).catch(() => {})
  }

  const probeEnv = withHome(baseEnv, probeHome, deps.platform)
  try {
    return await runWithEnv(probeEnv)
  } finally {
    const updatedToken = await readFile(probeTokenPath, 'utf8').catch(() => null)
    await rm(probeTokenPath, { force: true }).catch(() => {})
    if (updatedToken !== null && updatedToken !== originalToken) {
      const currentSource = await readFile(sourceTokenPath, 'utf8').catch(() => null)
      if (currentSource === originalToken) {
        await writeAgyTokenFile(ownHome, updatedToken, deps.platform).catch(() => {})
      }
    }
  }
}

/**
 * Runs `agy usage --json` (falling back to `agy -p "/usage" --output-format json` on older CLI
 * versions without the `usage` subcommand) and returns the parsed JSON payload.
 */
async function askUsage(deps: AntigravityUsageDeps): Promise<unknown> {
  const program = await resolveProgram(deps)
  const baseEnv = pollEnv(deps.env, deps.platform)
  return withIsolatedProbeHome(deps, baseEnv, async (env) => {
    if (shouldPreferUsageSubcommand(deps.version)) {
      const attempt = await runUsageInvocation(deps, program, env, USAGE_SUBCOMMAND_ARGS, true)
      if (attempt.ok) return attempt.payload
    }
    const fallback = await runUsageInvocation(deps, program, env, PRINT_USAGE_ARGS, false)
    if (!fallback.ok) {
      throw new Error(t('agent.antigravity.noJson', { command: 'usage', code: 'null' }))
    }
    return fallback.payload
  })
}

/**
 * Reads the account's quota groups via `agy usage --json` (or `agy -p "/usage" --output-format
 * json` on older `agy` versions). Only intended for Google or Gemini Enterprise sign-ins.
 */
export async function readAntigravityUsage(
  deps: AntigravityUsageDeps,
  now: number,
): Promise<VendorUsage> {
  const reply = await askUsage(deps)
  const failed = replyError(reply)
  if (failed !== null) {
    if (isAgyTokenRefreshFailure(failed)) {
      throw new AgentRequestError(
        'auth_required',
        t('agent.antigravityTokenRefreshFailed', {
          agent: deps.name,
          detail: failed.slice(0, 180),
        }),
      )
    }
    throw new Error(t('agent.antigravityLimitsFailed', { agent: deps.name, error: failed }))
  }
  const usage = parseAntigravityUsage(reply, now)
  if (!usage) {
    throw new Error(t('agent.unreadableLimits', { agent: deps.name, command: '/usage' }))
  }
  return usage
}
