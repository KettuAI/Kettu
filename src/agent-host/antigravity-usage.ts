// Google Antigravity's plan limits, read with the user's own `agy`. agy 1.5.22+ exposes a
// standalone `agy usage --json` subcommand; older versions fall back to print mode
// `agy -p "/usage" --output-format json` (see vendor-usage/antigravity.ts). Signed out, older agy
// print mode opens a browser to sign in while `agy usage --json` prints a sign-in error, so any
// auth prompt aborts the process immediately and surfaces `auth_required`.

import { mkdir, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { LimitsErrorAction } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import { runProgram, type ProgramOptions, type ProgramRun } from './adapter-install'
import {
  AGY_FILE_TOKEN_ENV,
  AGY_LEGACY_UNIFIED_SESSION_FILENAME,
  AGY_TOKEN_FILENAME,
  AGY_UNIFIED_SESSION_FILENAME,
  AGY_UNIFIED_TOKEN_FILENAME,
  antigravityTokenFile,
  antigravityUnifiedTokenFile,
  antigravityUsageProbeHome,
  isAgyExplicitAuthRejection,
  isAgyTokenRefreshFailure,
  isAgyTransientNetworkError,
  writeAgyTokenFile,
  type AgyTokenFileName,
} from './antigravity-token'
import { AgentRequestError } from './connection'
import { findCommand, getEnv, isExecutableFile, type Env } from './find-command'
import { t } from './i18n'
import { AGY_CLI } from './installed-cli'
import { withHome } from './shell-env'
import type { VendorUsage } from './vendor-usage/common'
import {
  ANTIGRAVITY_USAGE_SUBCOMMAND_VERSION,
  isAntigravityAdminManagedUsage,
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

/** Default backoff delays (ms) for bounded retries when `agy usage` hits a transient network error. */
export const DEFAULT_AGY_USAGE_RETRY_DELAYS_MS: readonly number[] = [500, 1_500]

/** Longest (ms) all attempts of one read may take together, retry waits included. */
export const DEFAULT_AGY_USAGE_TOTAL_TIMEOUT_MS = 45_000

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

/**
 * Forces `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` in the isolated probe environment so file-backed
 * default accounts (whose normal launch env strips this variable) read `probeTokenPath` instead of
 * touching the OS keyring.
 */
export function withForcedFileTokenEnv(env: Env, platform: Platform): Env {
  const next: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(env)) {
    if (platform === 'win32' && key.toUpperCase() === AGY_FILE_TOKEN_ENV) continue
    next[key] = value
  }
  next[AGY_FILE_TOKEN_ENV] = '1'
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
   * Home directory of a file-backed Antigravity account (either an added isolated account or a
   * file-backed default account). When set, `agy usage --json` runs inside a dedicated probe home
   * without `conversations/` to avoid upstream `antigravity-cli#1884` races with active sessions.
   */
  isolatedTokenHome?: string | null
  /** Runs the program; tests pass their own stub. */
  run?: (options: ProgramOptions) => Promise<ProgramRun>
  /** Checks whether a candidate executable exists on disk; tests pass their own stub. */
  isExecutable?: (file: string) => Promise<boolean>
  /** Backoff delays (ms) for bounded retries on transient network errors; tests may override. */
  retryDelaysMs?: readonly number[]
  /** Budget (ms) for all attempts and waits together; each attempt still ends at `timeoutMs`. */
  totalTimeoutMs?: number
  /** Sleep implementation for retry backoff; tests may override for instant deterministic runs. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Random source in [0, 1] for retry jitter; defaults to `Math.random`. */
  random?: () => number
  /** Optional abort signal cancelling in-flight probes and retry backoff waits. */
  signal?: AbortSignal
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

/** `auth_required` 错误携带的 Antigravity 凭据判定分级：`confirmed` 为确凿凭据失效，`prompt` 仅为登录提示。 */
export type AntigravityAuthFailureKind = 'confirmed' | 'prompt'

const MAX_CLI_LOG_TAIL_BYTES = 32 * 1024
const CLI_LOG_LOOKBACK_MS = 2_000
const MAX_VERIFICATION_URL_LENGTH = 2_048
export const GOOGLE_VALIDATION_URL_FALLBACK = 'https://myaccount.google.com/security'
const GOOGLE_VALIDATION_LEARN_MORE_FALLBACK = 'https://support.google.com/accounts?p=al_alert'
const AGY_ACCOUNT_VERIFICATION_RE = /\bVALIDATION_REQUIRED\b|verify\s+your\s+account/i
const AGY_LOG_VERIFICATION_HINT_RE =
  /eligibility\s+check\s+failed|not\s+eligible|permission_denied|\b403\b/i
const VALIDATION_URL_JSON_RE = /"validation_url"\s*:\s*("(?:\\.|[^"\\])*")/g
const VALIDATION_LEARN_MORE_JSON_RE = /"validation_learn_more_url"\s*:\s*("(?:\\.|[^"\\])*")/g
const ALLOWED_VERIFICATION_HOSTS = new Set(['accounts.google.com', 'myaccount.google.com'])
const ALLOWED_LEARN_MORE_HOSTS = new Set([
  'support.google.com',
  'accounts.google.com',
  'myaccount.google.com',
  'developers.google.com',
])

/** Error thrown when reading Antigravity plan limits fails with optional structured recovery data. */
export class AntigravityLimitsError extends Error {
  constructor(
    message: string,
    readonly action?: LimitsErrorAction,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'AntigravityLimitsError'
  }
}

/** Error thrown when Google refuses the account because Antigravity does not serve its region. */
export class AntigravityRegionError extends AntigravityLimitsError {
  constructor(message: string) {
    super(message)
    this.name = 'AntigravityRegionError'
  }
}

const AGY_REGION_REFUSAL_RE =
  /\bUNSUPPORTED_LOCATION\b|not\s+(?:currently\s+)?available\s+in\s+your\s+(?:current\s+)?(?:location|region|country)/i

/** Whether `text` says Antigravity refused the account for its region. */
export function isAgyRegionRefusal(text: string): boolean {
  return AGY_REGION_REFUSAL_RE.test(text) && !isAgyAccountVerificationError(text)
}

/** Reads structured recovery details attached to an `AntigravityLimitsError`, if any. */
export function antigravityLimitsErrorAction(error: unknown): LimitsErrorAction | null {
  return error instanceof AntigravityLimitsError ? (error.action ?? null) : null
}

/** Whether `text` indicates Google requires account verification before Antigravity access. */
export function isAgyAccountVerificationError(text: string): boolean {
  return AGY_ACCOUNT_VERIFICATION_RE.test(text)
}

function sanitizeGoogleUrl(
  raw: string | null,
  allowedHosts: ReadonlySet<string>,
): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_VERIFICATION_URL_LENGTH || /[\r\n\t\0]/.test(trimmed)) {
    return undefined
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'https:') return undefined
  if (parsed.username !== '' || parsed.password !== '') return undefined
  if (!allowedHosts.has(parsed.hostname.toLowerCase())) return undefined
  return parsed.href
}

function lastJsonStringMatch(text: string, pattern: RegExp): string | null {
  pattern.lastIndex = 0
  let lastRaw: string | null = null
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    if (match[1]) lastRaw = match[1]
  }
  if (!lastRaw) return null
  try {
    const decoded: unknown = JSON.parse(lastRaw)
    return typeof decoded === 'string' ? decoded : null
  } catch {
    return null
  }
}

/**
 * Parses Google's `VALIDATION_REQUIRED` account verification challenge and trusted Google URLs
 * from `agy` output or CLI logs. Rejects non-HTTPS or non-Google URLs.
 */
export function parseAgyAccountVerification(text: string): LimitsErrorAction | null {
  if (!isAgyAccountVerificationError(text)) return null
  const url = sanitizeGoogleUrl(
    lastJsonStringMatch(text, VALIDATION_URL_JSON_RE),
    ALLOWED_VERIFICATION_HOSTS,
  )
  const learnMoreUrl = sanitizeGoogleUrl(
    lastJsonStringMatch(text, VALIDATION_LEARN_MORE_JSON_RE),
    ALLOWED_LEARN_MORE_HOSTS,
  )
  return {
    kind: 'verify-account',
    ...(url ? { url } : {}),
    ...(learnMoreUrl ? { learnMoreUrl } : {}),
  }
}

/** 从 `AgentRequestError` 读取 Antigravity 凭据失效确认分级，供上层区分真实登出与可疑瞬态提示。 */
export function antigravityAuthFailureKind(error: unknown): AntigravityAuthFailureKind | null {
  if (!(error instanceof AgentRequestError) || error.kind !== 'auth_required') return null
  const data = error.data
  if (!data || typeof data !== 'object') return null
  const kind = (data as { antigravityAuth?: unknown }).antigravityAuth
  return kind === 'confirmed' || kind === 'prompt' ? kind : null
}

function cliErrorLine(output: string): string | null {
  for (const raw of output.split(/\r?\n/)) {
    const match = /^error:\s*(.+)$/i.exec(raw.trim())
    if (match?.[1]) return match[1].trim()
  }
  return null
}

function verificationErrorDetail(output: string): string {
  const cliError = cliErrorLine(output)
  if (cliError) return cliError.slice(0, 240)
  for (const raw of output.split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (trimmed && isAgyAccountVerificationError(trimmed)) return trimmed.slice(0, 240)
  }
  return 'Verify your account to continue.'
}

function refreshFailureDetail(output: string): string {
  const cliError = cliErrorLine(output)
  if (cliError && isAgyTokenRefreshFailure(cliError)) return cliError.slice(0, 180)
  for (const raw of output.split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (trimmed && isAgyTokenRefreshFailure(trimmed)) return trimmed.slice(0, 180)
  }
  return cliError ? cliError.slice(0, 180) : 'invalid_grant'
}

/** Internal marker for transient network errors eligible for bounded retry. */
class TransientAntigravityUsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TransientAntigravityUsageError'
  }
}

function abortErrorFromSignal(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason
  const error = new Error('Aborted')
  error.name = 'AbortError'
  return error
}

function computeRetryDelayMs(baseMs: number, random: () => number): number {
  if (baseMs <= 0) return 0
  // +/-20% jitter avoids synchronized retry bursts across multiple Antigravity accounts.
  const factor = 0.8 + Math.min(1, Math.max(0, random())) * 0.4
  return Math.round(baseMs * factor)
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortErrorFromSignal(signal))
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(abortErrorFromSignal(signal!))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function transientErrorDetail(output: string): string {
  for (const raw of output.split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (trimmed && isAgyTransientNetworkError(trimmed)) return trimmed.slice(0, 240)
  }
  const cliError = cliErrorLine(output)
  return cliError ? cliError.slice(0, 240) : 'network error'
}

async function readTailText(file: string, size: number): Promise<string> {
  if (size <= MAX_CLI_LOG_TAIL_BYTES) return readFile(file, 'utf8')
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.allocUnsafe(MAX_CLI_LOG_TAIL_BYTES)
    const { bytesRead } = await handle.read(
      buffer,
      0,
      MAX_CLI_LOG_TAIL_BYTES,
      Math.max(0, size - MAX_CLI_LOG_TAIL_BYTES),
    )
    return buffer.subarray(0, bytesRead).toString('utf8')
  } finally {
    await handle.close().catch(() => {})
  }
}

function usageHome(env: Env, platform: Platform): string | null {
  return getEnv(env, platform === 'win32' ? 'USERPROFILE' : 'HOME', platform) ?? null
}

function agyCliLogDir(home: string, platform: Platform): string {
  const p = platform === 'win32' ? path.win32 : path.posix
  return p.join(home, '.gemini', 'antigravity-cli', 'log')
}

async function agyCliLogNames(home: string | null, platform: Platform): Promise<string[]> {
  if (!home) return []
  const entries = await readdir(agyCliLogDir(home, platform)).catch((): string[] => [])
  return entries.filter((name) => name.startsWith('cli-') && name.endsWith('.log'))
}

async function readRecentAgyCliLogs(
  home: string | null,
  platform: Platform,
  sinceMs: number,
  ignored?: ReadonlySet<string>,
): Promise<string[]> {
  if (!home) return []
  const p = platform === 'win32' ? path.win32 : path.posix
  const logDir = agyCliLogDir(home, platform)
  const candidates = (await agyCliLogNames(home, platform))
    .filter((name) => !ignored?.has(name))
    .sort((a, b) => b.localeCompare(a))
    .slice(0, 3)
  const tails: string[] = []
  for (const name of candidates) {
    const file = p.join(logDir, name)
    const info = await stat(file).catch(() => null)
    if (!info || !info.isFile() || info.size <= 0) continue
    if (info.mtimeMs < sinceMs - CLI_LOG_LOOKBACK_MS) continue
    const text = await readTailText(file, info.size).catch(() => null)
    if (text) tails.push(text)
  }
  return tails
}

/**
 * `agy usage --json` 遇 OAuth 刷新超时/网络抖动时会将 `keyringAuth: timed out`、`TLS handshake timeout`
 * 等详情写入本次 `cli-*.log` 并在标准输出仅打印登录提示；这里只读检查本次调用刚生成的最新日志，
 * 若确认为瞬态网络错误且不含明确凭据失效，则提取瞬态错误摘要，避免误判为已登出。
 */
async function recentAgyCliLogTransientError(
  home: string | null,
  platform: Platform,
  sinceMs: number,
): Promise<string | null> {
  for (const text of await readRecentAgyCliLogs(home, platform, sinceMs)) {
    if (isAgyExplicitAuthRejection(text)) return null
    if (isAgyTransientNetworkError(text)) return transientErrorDetail(text)
  }
  return null
}

/**
 * agy may only log "Account ineligible" and exit, leaving nothing useful in its output. Accounts
 * can share the log folder, so the logs from before this check (`priorLogs`) say nothing about it.
 */
async function recentAgyCliLogRegionRefusal(
  home: string | null,
  platform: Platform,
  sinceMs: number,
  priorLogs: ReadonlySet<string>,
): Promise<boolean> {
  return (await readRecentAgyCliLogs(home, platform, sinceMs, priorLogs)).some(isAgyRegionRefusal)
}

function regionError(name: string): AntigravityRegionError {
  return new AntigravityRegionError(t('agent.antigravityRegionUnavailable', { agent: name }))
}

/** Whether agy answered with a successful reply, which a logged region warning must not discard. */
function hasUsageReply(stdout: string): boolean {
  try {
    return replyError(JSON.parse(stdout) as unknown) === null
  } catch {
    return false
  }
}

async function recentAgyCliLogVerificationAction(
  home: string | null,
  platform: Platform,
  sinceMs: number,
): Promise<LimitsErrorAction | null> {
  let fallback: LimitsErrorAction | null = null
  for (const text of await readRecentAgyCliLogs(home, platform, sinceMs)) {
    const parsed = parseAgyAccountVerification(text)
    if (!parsed) continue
    if (parsed.url) return parsed
    fallback ??= parsed
  }
  return fallback
}

async function resolveAgyLimitsErrorAction(
  errorText: string,
  fullOutput: string,
  home: string | null,
  platform: Platform,
  sinceMs: number,
): Promise<LimitsErrorAction | null> {
  const inline = parseAgyAccountVerification(errorText) ?? parseAgyAccountVerification(fullOutput)
  const shouldCheckLog =
    inline !== null ||
    AGY_LOG_VERIFICATION_HINT_RE.test(errorText) ||
    AGY_LOG_VERIFICATION_HINT_RE.test(fullOutput)
  const fromLog = shouldCheckLog
    ? await recentAgyCliLogVerificationAction(home, platform, sinceMs)
    : null
  if (!inline && !fromLog) return null
  const url = fromLog?.url ?? inline?.url ?? GOOGLE_VALIDATION_URL_FALLBACK
  const learnMoreUrl =
    fromLog?.learnMoreUrl ?? inline?.learnMoreUrl ?? GOOGLE_VALIDATION_LEARN_MORE_FALLBACK
  return {
    kind: 'verify-account',
    url,
    ...(learnMoreUrl ? { learnMoreUrl } : {}),
  }
}

type UsageAttempt =
  | {
      ok: true
      payload: unknown
      effectiveHome: string | null
      startedAt: number
      outputText: string
    }
  | { ok: false; fallback: true }

async function runUsageInvocation(
  deps: AntigravityUsageDeps,
  program: string,
  env: Env,
  invocationArgs: readonly string[],
  allowSubcommandFallback: boolean,
  timeoutMs: number,
  priorLogs: ReadonlySet<string>,
): Promise<UsageAttempt> {
  if (deps.signal?.aborted) throw abortErrorFromSignal(deps.signal)
  const startedAt = Date.now()
  const effectiveHome = usageHome(env, deps.platform)
  const abort = new AbortController()
  const onExternalAbort = (): void => {
    abort.abort(deps.signal?.reason)
  }
  deps.signal?.addEventListener('abort', onExternalAbort, { once: true })
  let signIn = false
  let run: ProgramRun
  try {
    run = await (deps.run ?? runProgram)({
      program,
      args: [...deps.args, ...invocationArgs],
      cwd: deps.cwd,
      env,
      platform: deps.platform,
      timeoutMs,
      signal: abort.signal,
      onOutput: (text) => {
        if (signIn || !SIGN_IN_PROMPT.test(text)) return
        signIn = true
        abort.abort()
      },
    })
  } finally {
    deps.signal?.removeEventListener('abort', onExternalAbort)
  }
  if (deps.signal?.aborted) throw abortErrorFromSignal(deps.signal)
  const outputText = run.output.toString()
  if (isAgyTokenRefreshFailure(outputText)) {
    throw new AgentRequestError(
      'auth_required',
      t('agent.antigravityTokenRefreshFailed', {
        agent: deps.name,
        detail: refreshFailureDetail(outputText),
      }),
      null,
      { antigravityAuth: 'confirmed' },
    )
  }
  // Before the auth checks: a refusal may carry a 403, but signing in again would not help.
  if (isAgyRegionRefusal(outputText) && !hasUsageReply(run.stdout)) throw regionError(deps.name)
  if (isAgyExplicitAuthRejection(outputText) && !isAgyAccountVerificationError(outputText)) {
    throw new AgentRequestError(
      'auth_required',
      t('agent.antigravitySignedOut', { agent: deps.name }),
      null,
      { antigravityAuth: 'confirmed' },
    )
  }
  if (isAgyTransientNetworkError(outputText)) {
    throw new TransientAntigravityUsageError(
      t('agent.antigravityLimitsFailed', {
        agent: deps.name,
        error: transientErrorDetail(outputText),
      }),
    )
  }
  if (signIn || SIGN_IN_PROMPT.test(outputText)) {
    if (await recentAgyCliLogRegionRefusal(effectiveHome, deps.platform, startedAt, priorLogs)) {
      throw regionError(deps.name)
    }
    const logTransient = await recentAgyCliLogTransientError(
      effectiveHome,
      deps.platform,
      startedAt,
    )
    if (logTransient !== null) {
      throw new TransientAntigravityUsageError(
        t('agent.antigravityLimitsFailed', { agent: deps.name, error: logTransient }),
      )
    }
    throw new AgentRequestError(
      'auth_required',
      t('agent.antigravitySignedOut', { agent: deps.name }),
      null,
      { antigravityAuth: 'prompt' },
    )
  }
  if (run.timedOut) {
    throw new Error(
      t('agent.antigravity.noAnswer', {
        command: 'usage',
        seconds: Math.max(1, Math.round(timeoutMs / 1000)),
      }),
    )
  }
  if (run.error) throw new Error(t('agent.program.notStarted', { name: 'agy', error: run.error }))
  try {
    return {
      ok: true,
      payload: JSON.parse(run.stdout) as unknown,
      effectiveHome,
      startedAt,
      outputText,
    }
  } catch {
    if (allowSubcommandFallback && UNSUPPORTED_USAGE_SUBCOMMAND.test(outputText)) {
      return { ok: false, fallback: true }
    }
    if (
      !isAgyAccountVerificationError(outputText) &&
      (await recentAgyCliLogRegionRefusal(effectiveHome, deps.platform, startedAt, priorLogs))
    ) {
      throw regionError(deps.name)
    }
    const cliError = cliErrorLine(outputText)
    if (cliError) {
      const action = await resolveAgyLimitsErrorAction(
        cliError,
        outputText,
        effectiveHome,
        deps.platform,
        startedAt,
      )
      throw new AntigravityLimitsError(
        t('agent.antigravityLimitsFailed', { agent: deps.name, error: cliError }),
        action ?? undefined,
      )
    }
    if (isAgyAccountVerificationError(outputText)) {
      const detail = verificationErrorDetail(outputText)
      const action = await resolveAgyLimitsErrorAction(
        detail,
        outputText,
        effectiveHome,
        deps.platform,
        startedAt,
      )
      throw new AntigravityLimitsError(
        t('agent.antigravityLimitsFailed', { agent: deps.name, error: detail }),
        action ?? undefined,
      )
    }
    throw new Error(t('agent.antigravity.noJson', { command: 'usage', code: String(run.code) }))
  }
}

/**
 * Optional config and auth-state files synced from `ownHome` into `.kettu-usage-probe` so
 * isolated `agy usage --json` probes honor Enterprise/GCP project settings and onboarding state.
 */
const ISOLATED_PROBE_OPTIONAL_FILES: readonly (readonly string[])[] = [
  ['.gemini', 'antigravity-cli', 'cache', 'acp-auth-state.json'],
  ['.gemini', 'antigravity-cli', 'cache', 'onboarding.json'],
  ['.gemini', 'antigravity-cli', 'settings.json'],
  ['.gemini', 'settings.json'],
]

/**
 * 为独立文件 Token 账号准备不含 `conversations/` 的隔离探针 HOME 目录：
 * - 执行前同步当前 OAuth Token 文件（优先包含 `antigravity-oauth-token-unified`，兼容旧版
 *   `antigravity-oauth-token`）、Enterprise/GCP 配置（`settings.json`、`cache/onboarding.json`）
 *   与认证状态，确保不触碰活跃会话目录；
 * - 执行结束后若 `agy` 刷新了 OAuth Token 且原账号未被切换，则原子回写对应原文件；
 * - 无论成功或失败均立刻清理临时 Token 及会话副本，避免长期留存多余凭证文件。
 */
async function withIsolatedProbeHome<T>(
  deps: AntigravityUsageDeps,
  baseEnv: Env,
  runWithEnv: (env: Env) => Promise<T>,
): Promise<T> {
  const ownHome = deps.isolatedTokenHome
  if (!ownHome) return runWithEnv(baseEnv)

  const p = deps.platform === 'win32' ? path.win32 : path.posix
  const probeHome = antigravityUsageProbeHome(ownHome, deps.platform)
  const probeCliDir = p.join(probeHome, '.gemini', 'antigravity-cli')
  const tokenCandidates: ReadonlyArray<{
    filename: AgyTokenFileName
    sourcePath: string
    probePath: string
  }> = [
    {
      filename: AGY_UNIFIED_TOKEN_FILENAME,
      sourcePath: antigravityUnifiedTokenFile(ownHome, deps.platform),
      probePath: antigravityUnifiedTokenFile(probeHome, deps.platform),
    },
    {
      filename: AGY_TOKEN_FILENAME,
      sourcePath: antigravityTokenFile(ownHome, deps.platform),
      probePath: antigravityTokenFile(probeHome, deps.platform),
    },
  ]

  const copiedTokens: Array<{
    filename: AgyTokenFileName
    sourcePath: string
    probePath: string
    original: string
  }> = []
  let readFailure: unknown = null

  for (const candidate of tokenCandidates) {
    try {
      const original = await readFile(candidate.sourcePath, 'utf8')
      copiedTokens.push({ ...candidate, original })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') continue
      readFailure ??= error
    }
  }

  if (copiedTokens.length === 0) {
    if (readFailure !== null) {
      throw new Error(
        t('agent.antigravityLimitsFailed', {
          agent: deps.name,
          error: readFailure instanceof Error ? readFailure.message : String(readFailure),
        }),
        { cause: readFailure },
      )
    }
    throw new AgentRequestError(
      'auth_required',
      t('agent.antigravitySignedOut', { agent: deps.name }),
      null,
      { antigravityAuth: 'confirmed' },
    )
  }

  const probeEnv = withForcedFileTokenEnv(
    withHome(baseEnv, probeHome, deps.platform),
    deps.platform,
  )
  const removeProbeSessions = async (): Promise<void> => {
    const files = [
      p.join(probeCliDir, AGY_UNIFIED_SESSION_FILENAME),
      p.join(probeCliDir, AGY_LEGACY_UNIFIED_SESSION_FILENAME),
      p.join(probeHome, '.gemini', AGY_LEGACY_UNIFIED_SESSION_FILENAME),
    ]
    await Promise.all(files.map((file) => rm(file, { force: true }).catch(() => {})))
  }
  let prepared = false
  // Copying is inside too, so a failure halfway leaves no token copy behind.
  try {
    await mkdir(probeCliDir, { recursive: true, mode: 0o700 })
    // 清理任何意外残留的 conversations 目录，彻底杜绝上游启动恢复逻辑干扰在线会话。
    await rm(p.join(probeCliDir, 'conversations'), { recursive: true, force: true }).catch(() => {})
    // A read that was cut short may have left the session of an account signed in before.
    await removeProbeSessions()

    const copiedByFile = new Map(copiedTokens.map((entry) => [entry.filename, entry]))
    for (const candidate of tokenCandidates) {
      const copied = copiedByFile.get(candidate.filename)
      if (copied) {
        await writeFile(candidate.probePath, copied.original, { encoding: 'utf8', mode: 0o600 })
      } else {
        await rm(candidate.probePath, { force: true }).catch(() => {})
      }
    }

    for (const segments of ISOLATED_PROBE_OPTIONAL_FILES) {
      const sourcePath = p.join(ownHome, ...segments)
      const probePath = p.join(probeHome, ...segments)
      const text = await readFile(sourcePath, 'utf8').catch(() => null)
      if (text !== null) {
        await mkdir(p.dirname(probePath), { recursive: true, mode: 0o700 })
        await writeFile(probePath, text, { encoding: 'utf8', mode: 0o600 })
      } else {
        await rm(probePath, { force: true }).catch(() => {})
      }
    }

    prepared = true
    return await runWithEnv(probeEnv)
  } finally {
    const updatedTokens = await Promise.all(
      copiedTokens.map(async (entry) => ({
        entry,
        updated: await readFile(entry.probePath, 'utf8').catch(() => null),
      })),
    )
    await Promise.all([
      ...tokenCandidates.map((candidate) =>
        rm(candidate.probePath, { force: true }).catch(() => {}),
      ),
      removeProbeSessions(),
    ])
    for (const { entry, updated } of updatedTokens) {
      if (prepared && updated !== null && updated !== entry.original) {
        const currentSource = await readFile(entry.sourcePath, 'utf8').catch(() => null)
        if (currentSource === entry.original) {
          await writeAgyTokenFile(ownHome, updated, deps.platform, entry.filename).catch(() => {})
        }
      }
    }
  }
}

interface UsageReplyResult {
  payload: unknown
  effectiveHome: string | null
  startedAt: number
  outputText: string
}

export interface AntigravityUsageResult extends VendorUsage {
  /** True when `agy usage --json` reported only an administrator-managed summary with no buckets. */
  adminManaged?: boolean
}

/**
 * Reads the account's quota groups via `agy usage --json` (or `agy -p "/usage" --output-format
 * json` on older `agy` versions), retrying bounded times with backoff on transient network errors.
 * Only intended for Google or Gemini Enterprise sign-ins.
 */
export async function readAntigravityUsage(
  deps: AntigravityUsageDeps,
  now: number,
): Promise<AntigravityUsageResult> {
  if (deps.signal?.aborted) throw abortErrorFromSignal(deps.signal)
  const program = await resolveProgram(deps)
  if (deps.signal?.aborted) throw abortErrorFromSignal(deps.signal)
  const baseEnv = pollEnv(deps.env, deps.platform)
  const retryDelays = deps.retryDelaysMs ?? DEFAULT_AGY_USAGE_RETRY_DELAYS_MS
  const sleep = deps.sleep ?? sleepWithSignal
  const random = deps.random ?? Math.random
  const deadline = performance.now() + (deps.totalTimeoutMs ?? DEFAULT_AGY_USAGE_TOTAL_TIMEOUT_MS)
  const remainingMs = (): number => deadline - performance.now()
  const attemptMs = (): number => Math.max(1, Math.min(deps.timeoutMs, Math.ceil(remainingMs())))

  return withIsolatedProbeHome(deps, baseEnv, async (env) => {
    const priorLogs = new Set(await agyCliLogNames(usageHome(env, deps.platform), deps.platform))
    let preferSubcommand = shouldPreferUsageSubcommand(deps.version)
    for (let attempt = 0; ; attempt++) {
      if (deps.signal?.aborted) throw abortErrorFromSignal(deps.signal)
      try {
        let replyResult: UsageReplyResult
        if (preferSubcommand) {
          const first = await runUsageInvocation(
            deps,
            program,
            env,
            USAGE_SUBCOMMAND_ARGS,
            true,
            attemptMs(),
            priorLogs,
          )
          if (first.ok) {
            replyResult = first
          } else {
            preferSubcommand = false
            const fallback = await runUsageInvocation(
              deps,
              program,
              env,
              PRINT_USAGE_ARGS,
              false,
              attemptMs(),
              priorLogs,
            )
            if (!fallback.ok) {
              throw new Error(t('agent.antigravity.noJson', { command: 'usage', code: 'null' }))
            }
            replyResult = fallback
          }
        } else {
          const fallback = await runUsageInvocation(
            deps,
            program,
            env,
            PRINT_USAGE_ARGS,
            false,
            attemptMs(),
            priorLogs,
          )
          if (!fallback.ok) {
            throw new Error(t('agent.antigravity.noJson', { command: 'usage', code: 'null' }))
          }
          replyResult = fallback
        }

        const { payload: reply, effectiveHome, startedAt, outputText } = replyResult
        const failed = replyError(reply)
        if (failed !== null) {
          if (isAgyTokenRefreshFailure(failed)) {
            throw new AgentRequestError(
              'auth_required',
              t('agent.antigravityTokenRefreshFailed', {
                agent: deps.name,
                detail: failed.slice(0, 180),
              }),
              null,
              { antigravityAuth: 'confirmed' },
            )
          }
          const action = await resolveAgyLimitsErrorAction(
            failed,
            outputText,
            effectiveHome,
            deps.platform,
            startedAt,
          )
          if (action) {
            throw new AntigravityLimitsError(
              t('agent.antigravityLimitsFailed', { agent: deps.name, error: failed }),
              action,
            )
          }
          if (
            await recentAgyCliLogRegionRefusal(effectiveHome, deps.platform, startedAt, priorLogs)
          ) {
            throw regionError(deps.name)
          }
          if (isAgyExplicitAuthRejection(failed)) {
            throw new AgentRequestError(
              'auth_required',
              t('agent.antigravitySignedOut', { agent: deps.name }),
              null,
              { antigravityAuth: 'confirmed' },
            )
          }
          if (isAgyTransientNetworkError(failed)) {
            throw new TransientAntigravityUsageError(
              t('agent.antigravityLimitsFailed', {
                agent: deps.name,
                error: transientErrorDetail(failed),
              }),
            )
          }
          throw new Error(t('agent.antigravityLimitsFailed', { agent: deps.name, error: failed }))
        }
        const usage = parseAntigravityUsage(reply, now)
        const adminManaged = isAntigravityAdminManagedUsage(reply)
        if (
          !adminManaged &&
          !usage?.limits.length &&
          !usage?.balances.length &&
          (isAgyRegionRefusal(outputText) ||
            (await recentAgyCliLogRegionRefusal(
              effectiveHome,
              deps.platform,
              startedAt,
              priorLogs,
            )))
        ) {
          throw regionError(deps.name)
        }
        if (!usage) {
          throw new Error(t('agent.unreadableLimits', { agent: deps.name, command: '/usage' }))
        }
        return adminManaged ? { ...usage, adminManaged: true } : usage
      } catch (error) {
        const delayMs =
          attempt < retryDelays.length ? computeRetryDelayMs(retryDelays[attempt]!, random) : null
        if (
          !(error instanceof TransientAntigravityUsageError) ||
          delayMs === null ||
          delayMs >= remainingMs() ||
          deps.signal?.aborted
        ) {
          if (error instanceof TransientAntigravityUsageError) {
            throw new Error(error.message, { cause: error })
          }
          throw error
        }
        await sleep(delayMs, deps.signal)
      }
    }
  })
}
