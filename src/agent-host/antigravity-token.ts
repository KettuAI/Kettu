// Google Antigravity (`agy`) 隔离配置目录的只读登录态检查、目录探测、环境变量净化与日志身份解析。
//
// `agy` 1.5.16+ 在设置 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` 时将 OAuth 凭据写入隔离目录内的
// `<gemini-dir>/antigravity-cli/antigravity-oauth-token-unified`（1.5.32+ 统一登录）或
// `<gemini-dir>/antigravity-cli/antigravity-oauth-token`，由官方 `agy` CLI 自行完成 OAuth 登录与刷新。
// Kettu 绝不读取或修改系统钥匙串、绝不导入第三方令牌，也绝不使用令牌发起外部 HTTP 请求；
// 仅对本地隔离目录内的官方文件与日志做只读元数据检查（存在性、有效期、账号邮箱）。

import { createHash } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AgyFolderProbe } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import type { Env } from './find-command'
import { versionAtLeast } from './versions'

/** Environment variable that forces `agy` (>= 1.5.16) to store OAuth tokens in a local file. */
export const AGY_FILE_TOKEN_ENV = 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE'

/** Minimum `agy` CLI version that honors `AGY_CLI_FORCE_FILE_TOKEN_STORAGE`. */
export const AGY_ISOLATION_MIN_VERSION = '1.5.16'

/** Unified OAuth token filename written by `agy` (>= 1.5.32) interactive/unified sign-in inside `<home>/.gemini/antigravity-cli/`. */
export const AGY_UNIFIED_TOKEN_FILENAME = 'antigravity-oauth-token-unified'

/** Companion session file for unified OAuth sign-in inside `<home>/.gemini/antigravity-cli/`. */
export const AGY_UNIFIED_SESSION_FILENAME = 'antigravity-oauth-token-unified-session'

/** Companion unified session file path used by some `agy` builds under `<home>/.gemini/` or `<home>/.gemini/antigravity-cli/`. */
export const AGY_LEGACY_UNIFIED_SESSION_FILENAME = 'antigravity-unified-session'

/** Legacy OAuth token filename inside `<home>/.gemini/antigravity-cli/`. */
export const AGY_TOKEN_FILENAME = 'antigravity-oauth-token'

/** Legacy standalone token filename written by interactive `agy` in some versions. */
export const AGY_LEGACY_TOKEN_FILENAME = 'jetski-standalone-oauth-token'

/** Supported file-backed OAuth token filenames under `<home>/.gemini/antigravity-cli/`. */
export type AgyTokenFileName = typeof AGY_UNIFIED_TOKEN_FILENAME | typeof AGY_TOKEN_FILENAME

/** Which file-backed OAuth token format produced a resolved summary. */
export type AgyTokenKind = 'unified' | 'legacy'

const MAX_TOKEN_FILE_BYTES = 1024 * 1024
const MAX_LOG_READ_BYTES = 64 * 1024
const MAX_LOG_CANDIDATES_PER_KIND = 6
const MAX_ACP_LOG_TAIL_BYTES = 32 * 1024
const MAX_ACP_LOG_CANDIDATES = 8
const ACP_LOG_LOOKBACK_MS = 2_000
const LOG_FILENAME_TS_RE = /(\d{4})(\d{2})(\d{2})[_-](\d{2})(\d{2})(\d{2})/
const GLOG_LINE_TS_RE = /^[IWEF](\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?\s/
const ISO_LOG_LINE_TS_RE =
  /^\[?(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?\]?\s/
const GO_STD_LOG_LINE_TS_RE = /^(\d{4})\/(\d{2})\/(\d{2})\s+(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?\s/
const TIME_ONLY_BRACKET_TS_RE = /^\[(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?\]\s/
const GLOG_PREFIX_RE = /^[IWEF]\d{4}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?\s+\d+\s+[^\]]+\]\s*/
const AGY_AUTH_LOG_CONTEXT_RE =
  /\b(?:oauth2?|keyring(?:auth)?|auth|token|credentials?)\b|oauth2\.googleapis\.com|server_oauth\.go|auth\.go/i

/**
 * Ambient auth and gateway variables that can hijack or corrupt an isolated Antigravity OAuth
 * account if inherited from the user's shell. Variables explicitly configured for the agent in
 * Kettu (such as a per-agent `GEMINI_API_KEY`) are preserved via `keepVariables`.
 */
export const AGY_CONFLICTING_ENV_KEYS: readonly string[] = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GCLOUD_PROJECT',
  'CLOUDSDK_CORE_PROJECT',
  'AGY_ACP_CCPA_PROJECT',
  'AGY_ADC_AUTH',
  'AGY_LLM_GATEWAY_URL',
  'AGY_LLM_GATEWAY_API_KEY',
  'AGY_LLM_GATEWAY_ENABLED',
  'CLOUD_CODE_URL',
  'GEMINI_HOME',
  'AGY_ACP_FORCE_FILE_STORAGE',
]

export interface AgyTokenSummary {
  exists: boolean
  usable: boolean
  email: string | null
  authMethod: string | null
  expired: boolean
  /** Optional display name of the plan tier stored in `antigravity-oauth-token-unified` (`tier_display_name`). */
  tierDisplayName?: string
  /** Optional tier identifier stored in `antigravity-oauth-token-unified` (`user_tier`). */
  userTier?: string
}

export interface AgyResolvedTokenSummary extends AgyTokenSummary {
  /** Resolved token file path (`antigravity-oauth-token-unified` preferred over `antigravity-oauth-token`), or null when absent. */
  path: string | null
  /** Matched token file kind (`'unified'` or `'legacy'`), or null when absent. */
  kind: AgyTokenKind | null
}

export interface AgyLogIdentity {
  email: string | null
  usesFileStorage: boolean | null
}

export interface AgyObservedIdentity extends AgyLogIdentity {
  /** Opaque fingerprint of the local file/log state that produced this observation, or null. */
  sourceKey: string | null
  /** Whether `<home>/.gemini/antigravity-cli/antigravity-oauth-token-unified` or `antigravity-oauth-token` holds a usable file token. */
  tokenUsable?: boolean
  /** Optional plan tier display name read from a file-backed unified token. */
  tierDisplayName?: string
  /** Optional plan tier identifier read from a file-backed unified token. */
  userTier?: string
}

function pathMod(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function cleanEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 200 || !trimmed.includes('@')) return null
  const [user, domain] = trimmed.split('@')
  if (!user || !domain || /\s/.test(trimmed)) return null
  return trimmed
}

/** Whether `version` is `agy` 1.5.16 or newer and therefore supports file token isolation. */
export function supportsAgyIsolation(version: string | null): boolean {
  if (!version) return false
  return versionAtLeast(version, AGY_ISOLATION_MIN_VERSION)
}

/** 独立账号运行 `agy usage --json` 时使用的轻量隔离目录名，不含 conversations 以规避上游 antigravity-cli#1884。 */
export const AGY_USAGE_PROBE_DIR = '.kettu-usage-probe'

/** 返回独立账号配额探针专用的隔离 HOME 目录路径。 */
export function antigravityUsageProbeHome(
  targetHome: string,
  platform: Platform = process.platform as Platform,
): string {
  return pathMod(platform).join(targetHome, AGY_USAGE_PROBE_DIR)
}

/** Path to the unified file-backed OAuth token (`agy` 1.5.32+) inside an Antigravity home folder. */
export function antigravityUnifiedTokenFile(
  home: string,
  platform: Platform = process.platform as Platform,
): string {
  return pathMod(platform).join(home, '.gemini', 'antigravity-cli', AGY_UNIFIED_TOKEN_FILENAME)
}

/** Path to the file-backed OAuth token inside an Antigravity home folder. */
export function antigravityTokenFile(
  home: string,
  platform: Platform = process.platform as Platform,
): string {
  return pathMod(platform).join(home, '.gemini', 'antigravity-cli', AGY_TOKEN_FILENAME)
}

/** File-backed OAuth token candidates inside an Antigravity home folder, ordered by `agy` priority (unified first). */
export function antigravityTokenFiles(
  home: string,
  platform: Platform = process.platform as Platform,
): readonly [string, string] {
  return [antigravityUnifiedTokenFile(home, platform), antigravityTokenFile(home, platform)]
}

/** Directories and filenames watched for external Antigravity token and auth-state changes. */
export function antigravityAuthWatchTargets(
  home: string,
  platform: Platform = process.platform as Platform,
): { dir: string; names: string[] }[] {
  const p = pathMod(platform)
  const cliDir = p.join(home, '.gemini', 'antigravity-cli')
  return [
    {
      dir: cliDir,
      names: [AGY_UNIFIED_TOKEN_FILENAME, AGY_TOKEN_FILENAME, AGY_LEGACY_TOKEN_FILENAME],
    },
    {
      dir: p.join(cliDir, 'cache'),
      names: ['acp-auth-state.json'],
    },
  ]
}

/** Computes a SHA-256 digest of a local Antigravity token file without exposing secrets. */
export async function hashAgyTokenFile(tokenPath: string | null): Promise<string | null> {
  if (!tokenPath) return null
  try {
    const info = await stat(tokenPath)
    if (!info.isFile() || info.size > MAX_TOKEN_FILE_BYTES) return null
    const raw = await readFile(tokenPath)
    return createHash('sha256').update(raw).digest('hex')
  } catch {
    return null
  }
}

/** Deletes an environment variable from `out`, matching case-insensitively on Windows. */
function unsetEnvKey(out: Env, name: string, platform: Platform): void {
  if (platform !== 'win32') {
    delete out[name]
    return
  }
  const target = name.toUpperCase()
  for (const existing of Object.keys(out)) {
    if (existing.toUpperCase() === target) delete out[existing]
  }
}

/**
 * Strips ambient variables that could hijack an isolated Antigravity account and forces file
 * token storage. Any variable name in `keepVariables` (explicitly set for this agent in Kettu)
 * is left untouched.
 */
export function sanitizeAgyIsolatedEnv(
  env: Env,
  platform: Platform,
  keepVariables?: ReadonlySet<string>,
): Env {
  const out: Env = { ...env }
  const keep = new Set(
    [...(keepVariables ?? [])].map((name) => (platform === 'win32' ? name.toUpperCase() : name)),
  )
  for (const key of AGY_CONFLICTING_ENV_KEYS) {
    const normalized = platform === 'win32' ? key.toUpperCase() : key
    if (keep.has(normalized)) continue
    unsetEnvKey(out, key, platform)
  }
  unsetEnvKey(out, AGY_FILE_TOKEN_ENV, platform)
  out[AGY_FILE_TOKEN_ENV] = '1'
  return out
}

/**
 * Removes `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` from the default Antigravity agent's launch
 * environment so an ambient shell flag cannot silently disconnect it from the system keyring.
 */
export function stripAgyFileTokenEnv(env: Env, platform: Platform): Env {
  const out: Env = { ...env }
  unsetEnvKey(out, AGY_FILE_TOKEN_ENV, platform)
  return out
}

/** 瞬态网络/传输/上游 5xx 故障特征（超时、TLS/socket 重置、EOF、DNS、代理瞬断及 agy 跳过认证告警）。 */
const AGY_TRANSIENT_NETWORK_ERROR_RE =
  /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EPIPE|ERR_SOCKET_CLOSED|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_SOCKET)\b|\b(?:unexpected\s+eof|eof)\b|tls\s+handshake\s+timeout|i\/o\s+timeout|timed\s+out|context\s+deadline\s+exceeded|client\.timeout|request\s+timeout|gateway\s+timeout|connection\s+(?:reset|refused|closed|aborted|timed\s*out)|broken\s+pipe|socket\s+(?:hang\s+up|closed|reset)|no\s+such\s+host|temporary\s+failure\s+in\s+name\s+resolution|getaddrinfo|network\s+(?:is\s+unreachable|unreachable|error)|host\s+is\s+unreachable|no\s+route\s+to\s+host|dial\s+tcp|proxyconnect|proxy\s+(?:error|connection|timeout)|tunneling\s+socket\s+could\s+not\s+be\s+established|error\s+connecting\s+to|token\s+(?:refresh|validation)\s+failed\s+due\s+to\s+network\s+error|skipping\s+keyring\s+auth|\bHTTP(?:\/[\d.]+)?\s+5\d\d\b|\bstatus(?:\s+code)?[:=\s]+5\d\d\b|oauth2:\s*cannot\s+fetch\s+token:\s*5\d\d\b|\b50[0234]\s+(?:Internal\s+Server\s+Error|Bad\s+Gateway|Service\s+Unavailable|Gateway\s+Timeout)\b|Internal\s+Server\s+Error|Bad\s+Gateway|Service\s+Unavailable|Gateway\s+Timeout/i

/** 明确的 Google OAuth 凭据撤销/客户端不匹配/缺少刷新令牌错误。 */
const AGY_EXPLICIT_OAUTH_REJECTION_RE =
  /\b(?:unauthorized_client|invalid_client|deleted_client|invalid_grant)\b|oauth2:\s*token expired and refresh token is not set/i

/** 通用 `oauth2: cannot fetch token` / `failed to refresh` 提示（需排除瞬态网络/5xx 后才算凭据失效）。 */
const AGY_GENERIC_OAUTH_FETCH_RE = /oauth2:\s*(?:cannot fetch token|failed to refresh)/i

/** 明确的 HTTP 401/403 或明确鉴权拒绝信号（需排除瞬态网络/5xx 故障）。 */
const AGY_EXPLICIT_AUTH_HTTP_RE =
  /\bHTTP(?:\/[\d.]+)?\s+40[13]\b|\bstatus(?:\s+code)?[:=\s]+40[13]\b|\b401\s+Unauthorized\b|\b403\s+Forbidden\b|\bUNAUTHENTICATED\b|\binvalid_token\b|token\s+has\s+been\s+expired\s+or\s+revoked/i

/** 判断 Antigravity CLI/ACP 错误文本是否属于瞬态网络、TLS/socket、EOF、DNS、代理或上游 5xx 故障。 */
export function isAgyTransientNetworkError(text: string): boolean {
  return AGY_TRANSIENT_NETWORK_ERROR_RE.test(text)
}

/**
 * 判断 CLI 或 ACP 错误文本是否明确表示 Google OAuth 拒绝刷新当前存储的凭据。
 * 遇超时、EOF、5xx 或连接重置等瞬态网络故障时返回 `false`，避免把网络抖动误判为凭据失效。
 */
export function isAgyTokenRefreshFailure(text: string): boolean {
  if (AGY_EXPLICIT_OAUTH_REJECTION_RE.test(text)) return true
  if (AGY_GENERIC_OAUTH_FETCH_RE.test(text)) {
    return !isAgyTransientNetworkError(text)
  }
  return false
}

/** 判断错误文本是否属于明确确认的凭据失效或 401/403 鉴权拒绝（排除瞬态网络/5xx 故障）。 */
export function isAgyExplicitAuthRejection(text: string): boolean {
  if (isAgyTokenRefreshFailure(text)) return true
  return AGY_EXPLICIT_AUTH_HTTP_RE.test(text) && !isAgyTransientNetworkError(text)
}

async function readSmallText(
  file: string,
  maxBytes = MAX_TOKEN_FILE_BYTES,
): Promise<string | null> {
  try {
    const info = await stat(file)
    if (!info.isFile() || info.size <= 0 || info.size > maxBytes) return null
    return await readFile(file, 'utf8')
  } catch {
    return null
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function cleanString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function cleanMetadataText(value: unknown, maxLength = 120): string | undefined {
  const trimmed = cleanString(value)
  if (!trimmed || trimmed.length > maxLength || /[\r\n\t\0]/.test(trimmed)) return undefined
  return trimmed
}

function emailFromJwt(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const parts = raw.split('.')
  if (parts.length !== 3 || !parts[1]) return null
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8')
    const payload = asRecord(JSON.parse(json))
    return payload ? cleanEmail(payload.email) : null
  } catch {
    return null
  }
}

/**
 * 只读解析官方 `agy` 写入本地隔离目录的 `antigravity-oauth-token-unified` 或 `antigravity-oauth-token` 元数据。
 * 仅提取是否存在有效令牌、是否过期、邮箱、认证方式及可选套餐展示名，绝不向外暴露令牌明文。
 */
function inspectNativeAgyToken(raw: string, now: number): Omit<AgyTokenSummary, 'exists'> | null {
  const text = raw.trim()
  if (!text) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  const obj = asRecord(parsed)
  if (!obj) return null
  const token = asRecord(obj.token)
  if (!token) return null
  const hasRefreshToken = cleanString(token.refresh_token) !== ''
  const hasAccessToken = cleanString(token.access_token) !== ''
  if (!hasRefreshToken && !hasAccessToken) return null
  const rawExpiry = typeof token.expiry === 'string' ? Date.parse(token.expiry) : Number.NaN
  // Go 零值时间（"0001-01-01T00:00:00Z"）对应的 Unix 毫秒数为负，视为未设置过期时间。
  const expiryMs = Number.isFinite(rawExpiry) && rawExpiry > 0 ? rawExpiry : null
  const expired = expiryMs !== null && now >= expiryMs
  const email =
    cleanEmail(obj.id_token_email) ??
    cleanEmail(obj.email) ??
    emailFromJwt(obj.id_token) ??
    emailFromJwt(token.id_token)
  const authMethod = cleanString(obj.auth_method) || null
  const tierDisplayName = cleanMetadataText(obj.tier_display_name)
  const userTier = cleanMetadataText(obj.user_tier)
  return {
    usable: hasRefreshToken || (hasAccessToken && !expired),
    email,
    authMethod,
    expired,
    ...(tierDisplayName ? { tierDisplayName } : {}),
    ...(userTier ? { userTier } : {}),
  }
}

/** Reads a non-sensitive summary of the file token at `file`. Never returns secret token strings. */
export async function readAgyTokenSummary(
  file: string,
  now = Date.now(),
): Promise<AgyTokenSummary> {
  const raw = await readSmallText(file)
  if (raw === null) {
    return { exists: false, usable: false, email: null, authMethod: null, expired: false }
  }
  const inspected = inspectNativeAgyToken(raw, now)
  if (!inspected) {
    return { exists: true, usable: false, email: null, authMethod: null, expired: false }
  }
  return {
    exists: true,
    ...inspected,
  }
}

/**
 * Reads a non-sensitive summary for an Antigravity home directory, checking
 * `antigravity-oauth-token-unified` first (matching `agy`'s keyring/file priority) and falling
 * back to `antigravity-oauth-token` when unified is absent or unusable.
 */
export async function readAgyHomeTokenSummary(
  home: string,
  platform: Platform = process.platform as Platform,
  now = Date.now(),
): Promise<AgyResolvedTokenSummary> {
  const [unifiedPath, legacyPath] = antigravityTokenFiles(home, platform)
  const [unified, legacy] = await Promise.all([
    readAgyTokenSummary(unifiedPath, now),
    readAgyTokenSummary(legacyPath, now),
  ])
  if (unified.usable) return { ...unified, path: unifiedPath, kind: 'unified' }
  if (legacy.usable) return { ...legacy, path: legacyPath, kind: 'legacy' }
  if (unified.exists) return { ...unified, path: unifiedPath, kind: 'unified' }
  if (legacy.exists) return { ...legacy, path: legacyPath, kind: 'legacy' }
  return {
    exists: false,
    usable: false,
    email: null,
    authMethod: null,
    expired: false,
    path: null,
    kind: null,
  }
}

/** Atomically writes a serialized token payload under `<targetHome>/.gemini/antigravity-cli/` with mode 0600. */
export async function writeAgyTokenFile(
  targetHome: string,
  json: string,
  platform: Platform = process.platform as Platform,
  filename: AgyTokenFileName = AGY_TOKEN_FILENAME,
): Promise<string> {
  const file =
    filename === AGY_UNIFIED_TOKEN_FILENAME
      ? antigravityUnifiedTokenFile(targetHome, platform)
      : antigravityTokenFile(targetHome, platform)
  await mkdir(pathMod(platform).dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.kettu-${process.pid}-${Date.now()}`
  await writeFile(tmp, json, { encoding: 'utf8', mode: 0o600 })
  try {
    await rename(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
  return file
}

export interface AgySignInRemovalFailure {
  path: string
  code: string | null
  message: string
  cause: unknown
}

export class AgyLocalSignInRemovalError extends Error {
  readonly failures: readonly AgySignInRemovalFailure[]

  constructor(failures: readonly AgySignInRemovalFailure[]) {
    const detail = failures
      .map((failure) =>
        failure.code ? `${failure.path} (${failure.code})` : `${failure.path} (${failure.message})`,
      )
      .join(', ')
    super(`Failed to remove local Antigravity sign-in files: ${detail}`, {
      cause: failures[0]?.cause,
    })
    this.name = 'AgyLocalSignInRemovalError'
    this.failures = failures
  }
}

export interface RemoveAgyLocalSignInOptions {
  /** Optional `rm` override for tests. */
  rm?: typeof rm
}

function isMissingFsError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
}

/** Removes file-backed sign-in files from an isolated Antigravity folder without touching the system keyring. */
export async function removeAgyLocalSignIn(
  targetHome: string,
  platform: Platform = process.platform as Platform,
  options: RemoveAgyLocalSignInOptions = {},
): Promise<void> {
  const p = pathMod(platform)
  const removeFn = options.rm ?? rm
  const targets: ReadonlyArray<{ path: string; recursive: boolean }> = [
    {
      path: p.join(targetHome, '.gemini', 'antigravity-cli', AGY_UNIFIED_TOKEN_FILENAME),
      recursive: false,
    },
    {
      path: p.join(targetHome, '.gemini', 'antigravity-cli', AGY_UNIFIED_SESSION_FILENAME),
      recursive: false,
    },
    {
      path: p.join(targetHome, '.gemini', 'antigravity-cli', AGY_LEGACY_UNIFIED_SESSION_FILENAME),
      recursive: false,
    },
    {
      path: p.join(targetHome, '.gemini', 'antigravity-cli', AGY_TOKEN_FILENAME),
      recursive: false,
    },
    {
      path: p.join(targetHome, '.gemini', AGY_LEGACY_TOKEN_FILENAME),
      recursive: false,
    },
    {
      path: p.join(targetHome, '.gemini', AGY_LEGACY_UNIFIED_SESSION_FILENAME),
      recursive: false,
    },
    {
      path: p.join(targetHome, '.gemini', 'antigravity-cli', 'cache', 'acp-auth-state.json'),
      recursive: false,
    },
    // Also clean up the isolated usage-probe directory, which temporarily holds copied token files.
    {
      path: antigravityUsageProbeHome(targetHome, platform),
      recursive: true,
    },
  ]
  const results = await Promise.allSettled(
    targets.map(async (target) => {
      try {
        await removeFn(target.path, {
          force: true,
          ...(target.recursive ? { recursive: true } : {}),
        })
      } catch (error) {
        if (isMissingFsError(error)) return
        throw error
      }
    }),
  )
  const failures: AgySignInRemovalFailure[] = []
  results.forEach((result, index) => {
    if (result.status !== 'rejected') return
    const error = result.reason
    const code =
      typeof (error as NodeJS.ErrnoException | null)?.code === 'string'
        ? (error as NodeJS.ErrnoException).code!
        : null
    failures.push({
      path: targets[index]!.path,
      code,
      message: error instanceof Error ? error.message : String(error),
      cause: error,
    })
  })
  if (failures.length > 0) {
    throw new AgyLocalSignInRemovalError(failures)
  }
}

/** Probes an existing folder selected by the user for pre-existing Antigravity tokens, config, and sessions. */
export async function probeAntigravityFolder(
  folder: string,
  platform: Platform = process.platform as Platform,
): Promise<AgyFolderProbe> {
  const p = pathMod(platform)
  const summary = await readAgyHomeTokenSummary(folder, platform)
  const configDir = p.join(folder, '.gemini', 'config')
  const convDir = p.join(folder, '.gemini', 'antigravity-cli', 'conversations')
  const [hasConfig, hasSessions] = await Promise.all([
    readdir(configDir)
      .then((entries) => entries.some((name) => name !== '.migrated'))
      .catch(() => false),
    readdir(convDir)
      .then((entries) => entries.some((name) => name.endsWith('.db') || name.endsWith('.pb')))
      .catch(() => false),
  ])
  return {
    hasToken: summary.exists,
    usable: summary.usable,
    email: summary.email,
    hasConfig,
    hasSessions,
  }
}

interface ParsedLogTimestamp {
  year: number
  month: number
  timestampMs: number
  raw: string
}

interface ParsedLogChunk extends AgyLogIdentity {
  emailTimestampMs: number | null
  storageTimestampMs: number | null
}

interface LogFileObservation extends AgyLogIdentity {
  name: string
  mtimeMs: number
  size: number
  filenameTs: ParsedLogTimestamp | null
  emailSortMs: number | null
  storageSortMs: number | null
  emailSource: 'tail' | 'head' | null
}

function parseLogFilenameTimestamp(name: string): ParsedLogTimestamp | null {
  const match = LOG_FILENAME_TS_RE.exec(name)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null
  }
  const timestampMs = new Date(year, month - 1, day, hour, minute, second).getTime()
  if (!Number.isFinite(timestampMs)) return null
  return {
    year,
    month,
    timestampMs,
    raw: `${match[1]}${match[2]}${match[3]}${match[4]}${match[5]}${match[6]}`,
  }
}

function parseGlogLineTimestamp(line: string, refYear: number, refMonth: number): number | null {
  const match = GLOG_LINE_TS_RE.exec(line)
  if (!match) return null
  const month = Number(match[1])
  const day = Number(match[2])
  const hour = Number(match[3])
  const minute = Number(match[4])
  const second = Number(match[5])
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null
  }
  const fracMs = match[6] ? Math.floor(Number(match[6].slice(0, 3).padEnd(3, '0'))) : 0
  let year = refYear
  if (refMonth === 12 && month === 1) year += 1
  else if (refMonth === 1 && month === 12) year -= 1
  const timestampMs = new Date(year, month - 1, day, hour, minute, second, fracMs).getTime()
  return Number.isFinite(timestampMs) ? timestampMs : null
}

function parseAgyLogChunk(logText: string, refYear?: number, refMonth?: number): ParsedLogChunk {
  let email: string | null = null
  let emailTimestampMs: number | null = null
  let usesFileStorage: boolean | null = null
  let storageTimestampMs: number | null = null
  const lines = logText.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (email === null && line.includes('server_oauth.go:')) {
      const idx = line.indexOf('applyAuthResult: email=')
      if (idx >= 0) {
        const raw = line
          .slice(idx + 'applyAuthResult: email='.length)
          .split(/\s+/)[0]
          ?.replace(/^["',;]+|["',;]+$/g, '')
        const cleaned = cleanEmail(raw)
        if (cleaned) {
          email = cleaned
          if (refYear !== undefined && refMonth !== undefined) {
            emailTimestampMs = parseGlogLineTimestamp(line, refYear, refMonth)
          }
        }
      }
    }
    if (usesFileStorage === null) {
      if (
        line.includes('composite_token_storage.go:') &&
        line.includes('Using file-based token storage')
      ) {
        usesFileStorage = true
        if (refYear !== undefined && refMonth !== undefined) {
          storageTimestampMs = parseGlogLineTimestamp(line, refYear, refMonth)
        }
      } else if (line.includes('auth.go:') && line.includes('authenticated via keyring')) {
        usesFileStorage = false
        if (refYear !== undefined && refMonth !== undefined) {
          storageTimestampMs = parseGlogLineTimestamp(line, refYear, refMonth)
        }
      }
    }
    if (email !== null && usesFileStorage !== null) break
  }
  return { email, usesFileStorage, emailTimestampMs, storageTimestampMs }
}

/**
 * Parses `applyAuthResult: email=...` and file-token storage log markers from `agy` logs.
 * Used as a read-only identity fallback that never invokes OS keychain prompts.
 */
export function parseAgyLogIdentity(logText: string): AgyLogIdentity {
  const { email, usesFileStorage } = parseAgyLogChunk(logText)
  return { email, usesFileStorage }
}

function compareCandidateNames(a: string, b: string): number {
  const tsA = parseLogFilenameTimestamp(a)?.raw ?? ''
  const tsB = parseLogFilenameTimestamp(b)?.raw ?? ''
  if (tsA !== tsB) return tsB.localeCompare(tsA)
  return b.localeCompare(a)
}

async function readLogRange(
  handle: Awaited<ReturnType<typeof open>>,
  offset: number,
  length: number,
): Promise<string> {
  const buffer = Buffer.allocUnsafe(length)
  const { bytesRead } = await handle.read(buffer, 0, length, offset)
  return buffer.subarray(0, bytesRead).toString('utf8')
}

async function inspectAgyLogFile(file: string, name: string): Promise<LogFileObservation | null> {
  let info
  try {
    info = await stat(file)
  } catch {
    return null
  }
  if (!info.isFile() || info.size === 0) return null
  const filenameTs = parseLogFilenameTimestamp(name)
  const mtimeDate = new Date(info.mtimeMs)
  const refYear = filenameTs?.year ?? mtimeDate.getFullYear()
  const refMonth = filenameTs?.month ?? mtimeDate.getMonth() + 1

  let email: string | null
  let emailTimestampMs: number | null
  let emailSource: 'tail' | 'head' | null = null
  let usesFileStorage: boolean | null
  let storageTimestampMs: number | null

  if (info.size <= MAX_LOG_READ_BYTES) {
    try {
      const text = await readFile(file, 'utf8')
      const parsed = parseAgyLogChunk(text, refYear, refMonth)
      email = parsed.email
      emailTimestampMs = parsed.emailTimestampMs
      if (email !== null) emailSource = 'tail'
      usesFileStorage = parsed.usesFileStorage
      storageTimestampMs = parsed.storageTimestampMs
    } catch {
      return null
    }
  } else {
    let handle: Awaited<ReturnType<typeof open>> | null = null
    try {
      handle = await open(file, 'r')
      const tailText = await readLogRange(
        handle,
        Math.max(0, info.size - MAX_LOG_READ_BYTES),
        MAX_LOG_READ_BYTES,
      )
      const tail = parseAgyLogChunk(tailText, refYear, refMonth)
      email = tail.email
      emailTimestampMs = tail.emailTimestampMs
      if (email !== null) emailSource = 'tail'
      usesFileStorage = tail.usesFileStorage
      storageTimestampMs = tail.storageTimestampMs

      // Long-lived `acp-server` logs grow past 64 KB while `applyAuthResult` is logged at startup;
      // check the log head when the tail has no newer re-authentication event.
      if (email === null || usesFileStorage === null) {
        const headText = await readLogRange(handle, 0, MAX_LOG_READ_BYTES)
        const head = parseAgyLogChunk(headText, refYear, refMonth)
        if (email === null && head.email !== null) {
          email = head.email
          emailTimestampMs = head.emailTimestampMs
          emailSource = 'head'
        }
        if (usesFileStorage === null && head.usesFileStorage !== null) {
          usesFileStorage = head.usesFileStorage
          storageTimestampMs = head.storageTimestampMs
        }
      }
    } catch {
      return null
    } finally {
      await handle?.close().catch(() => {})
    }
  }

  const emailSortMs =
    email === null ? null : (emailTimestampMs ?? filenameTs?.timestampMs ?? info.mtimeMs)
  const storageSortMs =
    usesFileStorage === null
      ? null
      : (storageTimestampMs ?? filenameTs?.timestampMs ?? info.mtimeMs)

  return {
    name,
    mtimeMs: info.mtimeMs,
    size: info.size,
    filenameTs,
    email,
    usesFileStorage,
    emailSortMs,
    storageSortMs,
    emailSource,
  }
}

function pickNewerObservation(
  a: LogFileObservation,
  b: LogFileObservation,
  key: 'emailSortMs' | 'storageSortMs',
): LogFileObservation {
  const sortA = a[key] ?? -1
  const sortB = b[key] ?? -1
  if (sortA !== sortB) return sortB > sortA ? b : a
  const fileTsA = a.filenameTs?.timestampMs ?? -1
  const fileTsB = b.filenameTs?.timestampMs ?? -1
  if (fileTsA !== fileTsB) return fileTsB > fileTsA ? b : a
  if (a.mtimeMs !== b.mtimeMs) return b.mtimeMs > a.mtimeMs ? b : a
  return b.name.localeCompare(a.name) > 0 ? b : a
}

function hashIdentityValue(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12)
}

interface AgyLogObservation extends AgyObservedIdentity {
  observedAtMs: number | null
  mtimeMs: number | null
}

async function readAgyLogObservation(
  home: string,
  platform: Platform = process.platform as Platform,
): Promise<AgyLogObservation> {
  const p = pathMod(platform)
  const dir = p.join(home, '.gemini', 'antigravity-cli', 'log')
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return {
      email: null,
      usesFileStorage: null,
      sourceKey: null,
      observedAtMs: null,
      mtimeMs: null,
    }
  }
  // Inspect the newest files of both `acp-*` and `cli-*` logs separately so a long history of
  // `cli-*` logs never hides a newer `acp-*` sign-in log (or vice versa) without statting the
  // entire log directory.
  const acpCandidates = entries
    .filter((name) => name.endsWith('.log') && name.startsWith('acp-'))
    .sort(compareCandidateNames)
    .slice(0, MAX_LOG_CANDIDATES_PER_KIND)
  const cliCandidates = entries
    .filter((name) => name.endsWith('.log') && name.startsWith('cli-'))
    .sort(compareCandidateNames)
    .slice(0, MAX_LOG_CANDIDATES_PER_KIND)
  const candidates = [...acpCandidates, ...cliCandidates]
  const inspected = (
    await Promise.all(candidates.map((name) => inspectAgyLogFile(p.join(dir, name), name)))
  ).filter((entry): entry is LogFileObservation => entry !== null)

  let bestEmail: LogFileObservation | null = null
  let bestStorage: LogFileObservation | null = null
  for (const item of inspected) {
    if (item.email !== null) {
      bestEmail = bestEmail ? pickNewerObservation(bestEmail, item, 'emailSortMs') : item
    }
    if (item.usesFileStorage !== null) {
      bestStorage = bestStorage ? pickNewerObservation(bestStorage, item, 'storageSortMs') : item
    }
  }

  return {
    email: bestEmail?.email ?? null,
    usesFileStorage: bestStorage?.usesFileStorage ?? null,
    sourceKey: bestEmail?.email
      ? `log:${bestEmail.name}:${bestEmail.mtimeMs}:${bestEmail.size}:${bestEmail.emailSource ?? 'tail'}:${hashIdentityValue(bestEmail.email)}`
      : null,
    observedAtMs: bestEmail?.emailSortMs ?? null,
    mtimeMs: bestEmail?.mtimeMs ?? null,
  }
}

/** Reads the newest `agy` log files under `<home>/.gemini/antigravity-cli/log` for observed identity. */
export async function readAgyLogIdentity(
  home: string,
  platform: Platform = process.platform as Platform,
): Promise<AgyLogIdentity> {
  const observed = await readAgyLogObservation(home, platform)
  return { email: observed.email, usesFileStorage: observed.usesFileStorage }
}

/**
 * Read-only identity lookup for the default Google Antigravity account. Never invokes OS keychain
 * tools or prompts; combines the newest `agy` log observation with the local file-backed token
 * when `agy` uses file storage (such as headless Linux servers) or holds a newer local token.
 */
export async function readDefaultAgyObservedIdentity(
  home: string,
  platform: Platform = process.platform as Platform,
): Promise<AgyObservedIdentity> {
  const [log, tokenSummary] = await Promise.all([
    readAgyLogObservation(home, platform),
    readAgyHomeTokenSummary(home, platform),
  ])
  const tokenInfo = tokenSummary.path ? await stat(tokenSummary.path).catch(() => null) : null

  const tokenFileUsable = Boolean(tokenInfo?.isFile() && tokenSummary.usable)
  if (tokenFileUsable && tokenInfo && tokenSummary.email) {
    const tokenMtimeMs = tokenInfo.mtimeMs
    const latestLogTimeMs = Math.max(log.observedAtMs ?? 0, log.mtimeMs ?? 0)
    const preferTokenFile =
      log.usesFileStorage === true ||
      log.email === null ||
      (log.usesFileStorage !== false &&
        (platform === 'linux'
          ? tokenMtimeMs >= (log.mtimeMs ?? 0)
          : tokenMtimeMs > latestLogTimeMs))
    if (preferTokenFile) {
      return {
        email: tokenSummary.email,
        usesFileStorage: true,
        sourceKey: `token:${tokenSummary.kind ?? 'legacy'}:${tokenMtimeMs}:${tokenInfo.size}:${hashIdentityValue(tokenSummary.email)}`,
        tokenUsable: true,
        ...(tokenSummary.tierDisplayName ? { tierDisplayName: tokenSummary.tierDisplayName } : {}),
        ...(tokenSummary.userTier ? { userTier: tokenSummary.userTier } : {}),
      }
    }
  }

  // When a file-backed default account runs `agy usage --json` in the isolated probe home and the
  // local token file carries no embedded email, read newer CLI-log email updates from the probe
  // home without letting the probe's forced file-storage flag override `usesFileStorage`.
  if (tokenFileUsable && log.usesFileStorage === true) {
    const probeLog = await readAgyLogObservation(
      antigravityUsageProbeHome(home, platform),
      platform,
    )
    if (probeLog.email !== null) {
      const probeSort = probeLog.observedAtMs ?? probeLog.mtimeMs ?? -1
      const logSort = log.observedAtMs ?? log.mtimeMs ?? -1
      if (log.email === null || probeSort > logSort) {
        return {
          email: probeLog.email,
          usesFileStorage: true,
          sourceKey: probeLog.sourceKey ? `probe-${probeLog.sourceKey}` : null,
          tokenUsable: true,
        }
      }
    }
  }

  return {
    email: log.email,
    usesFileStorage: log.usesFileStorage,
    sourceKey: log.sourceKey,
    tokenUsable: tokenFileUsable,
  }
}

export interface AgyRecentAcpTransientOptions {
  home: string | null
  platform?: Platform
  sinceMs: number
  /** Whether file-backed OAuth token storage is required for this account (isolated ownHome or forced file storage). */
  fileTokenRequired?: boolean
  /** Optional active `agy acp` process PIDs to prioritize matching `acp-*-<pid>.log` files. */
  pids?: readonly number[]
  /** Optional non-default `<home>/.gemini/<dir>` folder names to also inspect. */
  appDataDirs?: readonly string[]
  now?: number
}

function parseFracMs(raw: string | undefined): number {
  return raw ? Math.floor(Number(raw.slice(0, 3).padEnd(3, '0'))) : 0
}

function parseAgyLogLineTimestamp(
  line: string,
  refYear: number,
  refMonth: number,
  refDay: number,
): number | null {
  const glog = parseGlogLineTimestamp(line, refYear, refMonth)
  if (glog !== null) return glog

  const iso = ISO_LOG_LINE_TS_RE.exec(line)
  if (iso) {
    const [, y, mo, d, h, mi, s, frac, tz] = iso
    if (tz) {
      const parsed = Date.parse(
        `${y}-${mo}-${d}T${h}:${mi}:${s}.${(frac ?? '0').slice(0, 3).padEnd(3, '0')}${tz}`,
      )
      return Number.isFinite(parsed) ? parsed : null
    }
    const ts = new Date(
      Number(y),
      Number(mo) - 1,
      Number(d),
      Number(h),
      Number(mi),
      Number(s),
      parseFracMs(frac),
    ).getTime()
    return Number.isFinite(ts) ? ts : null
  }

  const goStd = GO_STD_LOG_LINE_TS_RE.exec(line)
  if (goStd) {
    const [, y, mo, d, h, mi, s, frac] = goStd
    const ts = new Date(
      Number(y),
      Number(mo) - 1,
      Number(d),
      Number(h),
      Number(mi),
      Number(s),
      parseFracMs(frac),
    ).getTime()
    return Number.isFinite(ts) ? ts : null
  }

  const timeOnly = TIME_ONLY_BRACKET_TS_RE.exec(line)
  if (timeOnly) {
    const [, h, mi, s, frac] = timeOnly
    const ts = new Date(
      refYear,
      refMonth - 1,
      refDay,
      Number(h),
      Number(mi),
      Number(s),
      parseFracMs(frac),
    ).getTime()
    return Number.isFinite(ts) ? ts : null
  }

  return null
}

function cleanAgyTransientLogLine(line: string): string {
  const stripped = line
    .replace(GLOG_PREFIX_RE, '')
    .replace(ISO_LOG_LINE_TS_RE, '')
    .replace(GO_STD_LOG_LINE_TS_RE, '')
    .replace(TIME_ONLY_BRACKET_TS_RE, '')
    .trim()
  return (stripped || line.trim()).slice(0, 180)
}

function isSafeGeminiSubdir(dir: string): boolean {
  return dir.length > 0 && dir !== '.' && dir !== '..' && !/[/\\]/.test(dir)
}

async function readAcpLogTail(file: string, size: number): Promise<string | null> {
  if (size <= MAX_ACP_LOG_TAIL_BYTES) {
    return readFile(file, 'utf8').catch(() => null)
  }
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(file, 'r')
    const tail = await readLogRange(
      handle,
      Math.max(0, size - MAX_ACP_LOG_TAIL_BYTES),
      MAX_ACP_LOG_TAIL_BYTES,
    )
    const firstNewline = tail.indexOf('\n')
    return firstNewline >= 0 ? tail.slice(firstNewline + 1) : tail
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => {})
  }
}

function extractRecentLogLines(tail: string, mtimeMs: number, cutoffMs: number): string[] {
  const refDate = new Date(mtimeMs)
  const refYear = refDate.getFullYear()
  const refMonth = refDate.getMonth() + 1
  const refDay = refDate.getDate()
  const parsed: Array<{ line: string; ts: number | null }> = []
  let sawAnyTimestamp = false
  let currentTs: number | null = null
  for (const rawLine of tail.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const ts = parseAgyLogLineTimestamp(line, refYear, refMonth, refDay)
    if (ts !== null) {
      sawAnyTimestamp = true
      currentTs = ts
    }
    parsed.push({ line, ts: currentTs })
  }
  if (!sawAnyTimestamp) return parsed.map((item) => item.line)
  return parsed.filter((item) => item.ts !== null && item.ts >= cutoffMs).map((item) => item.line)
}

/**
 * Verifies whether a bare `-32000 Authentication required` returned by `agy acp` was caused by a
 * transient OAuth refresh network/proxy error recorded in the account's own recent `acp-*.log`
 * files during the failed request window.
 *
 * Strictly scoped to `options.home` and `[sinceMs - 2s, now]`. Never downgrades when:
 * - a file-backed account has no usable local OAuth token (`readAgyTokenSummary().usable === false`),
 * - any line in the recent log window carries an explicit auth rejection (`invalid_grant`, `401`, etc.), or
 * - a keyring account without a file token only shows non-auth log noise.
 */
export async function detectAgyRecentAcpTransientNetworkError(
  options: AgyRecentAcpTransientOptions,
): Promise<string | null> {
  if (!options.home) return null
  const platform = options.platform ?? (process.platform as Platform)
  const now = options.now ?? Date.now()
  const tokenSummary = await readAgyHomeTokenSummary(options.home, platform, now)
  if (options.fileTokenRequired && !tokenSummary.usable) return null
  if (tokenSummary.exists && !tokenSummary.usable) return null

  const p = pathMod(platform)
  const subdirs = new Set<string>(['antigravity-cli'])
  for (const extra of options.appDataDirs ?? []) {
    if (isSafeGeminiSubdir(extra)) subdirs.add(extra)
  }

  const cutoffMs = options.sinceMs - ACP_LOG_LOOKBACK_MS
  const pidSuffixes = (options.pids ?? [])
    .filter((pid) => Number.isInteger(pid) && pid > 0)
    .map((pid) => `-${pid}.log`)

  let authTransientMatch: { mtimeMs: number; line: string } | null = null
  let genericTransientMatch: { mtimeMs: number; line: string } | null = null

  for (const subdir of subdirs) {
    const logDir = p.join(options.home, '.gemini', subdir, 'log')
    let entries: string[]
    try {
      entries = await readdir(logDir)
    } catch {
      continue
    }
    const acpLogs = entries.filter((name) => name.startsWith('acp-') && name.endsWith('.log'))
    if (acpLogs.length === 0) continue

    const picked = new Set<string>()
    for (const suffix of pidSuffixes) {
      for (const name of acpLogs) {
        if (name.endsWith(suffix)) picked.add(name)
      }
    }
    for (const name of [...acpLogs].sort(compareCandidateNames).slice(0, MAX_ACP_LOG_CANDIDATES)) {
      picked.add(name)
    }

    const candidates: Array<{ file: string; mtimeMs: number; size: number }> = []
    for (const name of picked) {
      const file = p.join(logDir, name)
      const info = await stat(file).catch(() => null)
      if (!info || !info.isFile() || info.size <= 0 || info.mtimeMs < cutoffMs) continue
      candidates.push({ file, mtimeMs: info.mtimeMs, size: info.size })
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)

    for (const candidate of candidates) {
      const tail = await readAcpLogTail(candidate.file, candidate.size)
      if (!tail) continue
      const recentLines = extractRecentLogLines(tail, candidate.mtimeMs, cutoffMs)
      if (recentLines.length === 0) continue

      let fileAuthLine: string | null = null
      let fileGenericLine: string | null = null
      for (const line of recentLines) {
        // Explicit OAuth/HTTP rejection on any recent line takes absolute precedence over transient errors.
        if (isAgyExplicitAuthRejection(line)) return null
        if (!isAgyTransientNetworkError(line)) continue
        if (AGY_AUTH_LOG_CONTEXT_RE.test(line)) {
          fileAuthLine = line
        } else if (tokenSummary.usable) {
          fileGenericLine = line
        }
      }
      if (
        fileAuthLine !== null &&
        (!authTransientMatch || candidate.mtimeMs > authTransientMatch.mtimeMs)
      ) {
        authTransientMatch = { mtimeMs: candidate.mtimeMs, line: fileAuthLine }
      } else if (
        fileGenericLine !== null &&
        (!genericTransientMatch || candidate.mtimeMs > genericTransientMatch.mtimeMs)
      ) {
        genericTransientMatch = { mtimeMs: candidate.mtimeMs, line: fileGenericLine }
      }
    }
  }

  const best = authTransientMatch ?? (tokenSummary.usable ? genericTransientMatch : null)
  return best ? cleanAgyTransientLogLine(best.line) : null
}
