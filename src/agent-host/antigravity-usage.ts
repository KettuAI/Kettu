// Google Antigravity's plan limits, read with the user's own `agy`, whose print mode answers
// `/usage` locally with its own sign-in (see vendor-usage/antigravity.ts). Signed out, agy answers
// by opening a browser to sign in, so any auth prompt aborts the process immediately.

import path from 'node:path'
import type { Platform } from '@shared/platform'
import { runProgram, type ProgramOptions, type ProgramRun } from './adapter-install'
import { AgentRequestError } from './connection'
import { findCommand, isExecutableFile, type Env } from './find-command'
import { t } from './i18n'
import { AGY_CLI } from './installed-cli'
import type { VendorUsage } from './vendor-usage/common'
import { parseAntigravityUsage, replyError } from './vendor-usage/antigravity'

/** The line agy 1.5.9+ prints as it opens its browser sign-in. */
const SIGN_IN_PROMPT = /Authentication required/i

/**
 * agy's print mode spawns a detached `--bg-updater` every 15 minutes, which flashes a terminal
 * window on Windows when it checks `--version`. agy checks this variable for the exact value
 * `'true'` (not `'1'`), so silent background polls always disable it.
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
  /** Arguments placed before print-mode flags (never ACP-only flags like `--gemini-dir`). */
  args: readonly string[]
  /** The agent's sanitized launch environment. */
  env: Env
  /** A folder of Kettu's own, so no project of the user's is involved. */
  cwd: string
  platform: Platform
  timeoutMs: number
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

/** Runs `agy -p "/usage" --output-format json` and returns the parsed JSON payload. */
async function askUsage(deps: AntigravityUsageDeps): Promise<unknown> {
  const program = await resolveProgram(deps)
  const abort = new AbortController()
  let signIn = false
  const run = await (deps.run ?? runProgram)({
    program,
    args: [...deps.args, '-p', '/usage', '--output-format', 'json'],
    cwd: deps.cwd,
    env: pollEnv(deps.env, deps.platform),
    platform: deps.platform,
    timeoutMs: deps.timeoutMs,
    signal: abort.signal,
    onOutput: (text) => {
      if (signIn || !SIGN_IN_PROMPT.test(text)) return
      signIn = true
      abort.abort()
    },
  })
  if (signIn) {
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
    return JSON.parse(run.stdout) as unknown
  } catch {
    throw new Error(t('agent.antigravity.noJson', { command: 'usage', code: String(run.code) }))
  }
}

/**
 * Reads the account's quota groups with a single `agy -p "/usage" --output-format json` call.
 * Only intended for Google or Gemini Enterprise sign-ins.
 */
export async function readAntigravityUsage(
  deps: AntigravityUsageDeps,
  now: number,
): Promise<VendorUsage> {
  const reply = await askUsage(deps)
  const failed = replyError(reply)
  if (failed !== null) {
    throw new Error(t('agent.antigravityLimitsFailed', { agent: deps.name, error: failed }))
  }
  const usage = parseAntigravityUsage(reply, now)
  if (!usage) {
    throw new Error(t('agent.unreadableLimits', { agent: deps.name, command: '/usage' }))
  }
  return usage
}
