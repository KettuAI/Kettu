// Read-only token inspection, folder probing, environment sanitization, and safe
// credential import for Google Antigravity (`agy`).
//
// `agy` 1.5.16+ stores its OAuth grant in `<gemini-dir>/antigravity-cli/antigravity-oauth-token`
// when `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` is set instead of the single system keyring slot
// (service "gemini", account "antigravity"). Kettu never writes to the system keyring and never
// makes outbound HTTP requests with these tokens; account identity is read strictly from local
// token fields, offline JWT decode, or `agy`'s own local log files.

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AgyFolderProbe, AgyKeychainProbe } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import type { Env } from './find-command'
import { versionAtLeast } from './versions'

/** Environment variable that forces `agy` (>= 1.5.16) to store OAuth tokens in a local file. */
export const AGY_FILE_TOKEN_ENV = 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE'

/** Minimum `agy` CLI version that honors `AGY_CLI_FORCE_FILE_TOKEN_STORAGE`. */
export const AGY_ISOLATION_MIN_VERSION = '1.5.16'

/** OAuth token filename inside `<home>/.gemini/antigravity-cli/`. */
export const AGY_TOKEN_FILENAME = 'antigravity-oauth-token'

/** Legacy standalone token filename written by interactive `agy` in some versions. */
export const AGY_LEGACY_TOKEN_FILENAME = 'jetski-standalone-oauth-token'

const AGY_KEYRING_SERVICE = 'gemini'
const AGY_KEYRING_ACCOUNT = 'antigravity'
const MAX_TOKEN_FILE_BYTES = 1024 * 1024
const MAX_LOG_READ_BYTES = 64 * 1024
const MAX_LOG_CANDIDATES_PER_KIND = 6
const KEYCHAIN_READ_TIMEOUT_MS = 10_000
const LOG_FILENAME_TS_RE = /(\d{4})(\d{2})(\d{2})[_-](\d{2})(\d{2})(\d{2})/
const GLOG_LINE_TS_RE = /^[IWEF](\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?\s/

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

export interface DecodedAgyToken {
  email: string | null
  hasRefreshToken: boolean
  hasAccessToken: boolean
  accessToken: string | null
  refreshToken: string | null
  expiryMs: number | null
  expired: boolean
  authMethod: string | null
  usable: boolean
  rawObject: Record<string, unknown>
}

export interface AgyTokenSummary {
  exists: boolean
  usable: boolean
  email: string | null
  authMethod: string | null
  expired: boolean
}

export interface AgyLogIdentity {
  email: string | null
  usesFileStorage: boolean | null
}

export interface AgyObservedIdentity extends AgyLogIdentity {
  /** Opaque fingerprint of the local file/log state that produced this observation, or null. */
  sourceKey: string | null
}

function pathMod(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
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

/** Path to the file-backed OAuth token inside an Antigravity home folder. */
export function antigravityTokenFile(
  home: string,
  platform: Platform = process.platform as Platform,
): string {
  return pathMod(platform).join(home, '.gemini', 'antigravity-cli', AGY_TOKEN_FILENAME)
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

/** Unwraps go-keyring prefixes (`go-keyring-base64:` / `go-keyring-encoded:`) into UTF-8 text. */
export function unwrapKeyringEncoding(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('go-keyring-base64:')) {
    return Buffer.from(trimmed.slice('go-keyring-base64:'.length), 'base64').toString('utf8')
  }
  if (trimmed.startsWith('go-keyring-encoded:')) {
    return Buffer.from(trimmed.slice('go-keyring-encoded:'.length), 'hex').toString('utf8')
  }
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

/** Parses an `antigravity-oauth-token` JSON payload (raw or keyring-encoded). */
export function decodeAgyStoredToken(raw: string, now = Date.now()): DecodedAgyToken | null {
  const text = unwrapKeyringEncoding(raw)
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
  const refreshToken =
    typeof token.refresh_token === 'string' && token.refresh_token.trim() !== ''
      ? token.refresh_token.trim()
      : null
  const accessToken =
    typeof token.access_token === 'string' && token.access_token.trim() !== ''
      ? token.access_token.trim()
      : null
  if (!refreshToken && !accessToken) return null
  const rawExpiry = typeof token.expiry === 'string' ? Date.parse(token.expiry) : Number.NaN
  // Go zero time ("0001-01-01T00:00:00Z") is negative in Unix ms and means "no expiry set".
  const expiryMs = Number.isFinite(rawExpiry) && rawExpiry > 0 ? rawExpiry : null
  const expired = expiryMs !== null && now >= expiryMs
  const email =
    cleanEmail(obj.id_token_email) ?? emailFromJwt(obj.id_token) ?? emailFromJwt(token.id_token)
  const authMethod =
    typeof obj.auth_method === 'string' && obj.auth_method.trim() !== ''
      ? obj.auth_method.trim()
      : null
  return {
    email,
    hasRefreshToken: refreshToken !== null,
    hasAccessToken: accessToken !== null,
    accessToken,
    refreshToken,
    expiryMs,
    expired,
    authMethod,
    usable: refreshToken !== null || (accessToken !== null && !expired),
    rawObject: obj,
  }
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

/** Reads a non-sensitive summary of the file token at `file`. Never returns secret token strings. */
export async function readAgyTokenSummary(
  file: string,
  now = Date.now(),
): Promise<AgyTokenSummary> {
  const raw = await readSmallText(file)
  if (raw === null) {
    return { exists: false, usable: false, email: null, authMethod: null, expired: false }
  }
  const decoded = decodeAgyStoredToken(raw, now)
  if (!decoded) {
    return { exists: true, usable: false, email: null, authMethod: null, expired: false }
  }
  return {
    exists: true,
    usable: decoded.usable,
    email: decoded.email,
    authMethod: decoded.authMethod,
    expired: decoded.expired,
  }
}

/**
 * Normalizes an imported token payload (either `agy`'s own `antigravity-oauth-token` JSON or a
 * legacy `{ type: "oauth", refresh, access?, expires?, accountId? }` record) into the exact JSON
 * structure `agy` reads from `antigravity-oauth-token`.
 */
export function normalizeImportedAgyToken(
  raw: string,
  now = Date.now(),
): {
  json: string
  email: string | null
} | null {
  const direct = decodeAgyStoredToken(raw, now)
  if (direct && direct.usable) {
    return { json: JSON.stringify(direct.rawObject), email: direct.email }
  }
  const text = unwrapKeyringEncoding(raw)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  const obj = asRecord(parsed)
  if (!obj) return null
  // Support legacy OAuth export objects: { type: "oauth", refresh: "<token>|<project>", ... }.
  if (obj.type === 'oauth' && typeof obj.refresh === 'string') {
    const refresh = obj.refresh.split('|')[0]?.trim() ?? ''
    if (!refresh) return null
    const access = typeof obj.access === 'string' ? obj.access.trim() : ''
    const rawExpires = Number(obj.expires)
    const expires = Number.isFinite(rawExpires) && rawExpires > 0 ? rawExpires : 0
    const meta = asRecord(obj.metadata)
    const email = cleanEmail(obj.accountId) ?? cleanEmail(meta?.email)
    const normalized: Record<string, unknown> = {
      token: {
        access_token: access,
        token_type: 'Bearer',
        refresh_token: refresh,
        // Epoch 0 tells `agy` the access token is expired and must be refreshed via refresh_token.
        expiry: new Date(expires).toISOString(),
      },
      auth_method: 'consumer',
      ...(email ? { id_token_email: email } : {}),
    }
    return { json: JSON.stringify(normalized), email }
  }
  return null
}

/** Atomically writes a serialized token payload to `<targetHome>/.gemini/antigravity-cli/antigravity-oauth-token` with mode 0600. */
export async function writeAgyTokenFile(
  targetHome: string,
  json: string,
  platform: Platform = process.platform as Platform,
): Promise<string> {
  const file = antigravityTokenFile(targetHome, platform)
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

/** Imports a token text into an isolated Antigravity folder and returns its email if present. */
export async function importAgyTokenText(
  targetHome: string,
  rawText: string,
  options: { platform?: Platform; now?: number } = {},
): Promise<{ email: string | null }> {
  const normalized = normalizeImportedAgyToken(rawText, options.now)
  if (!normalized) {
    throw new Error(
      'Invalid Antigravity token file. Provide an antigravity-oauth-token JSON file containing a valid refresh or access token.',
    )
  }
  await writeAgyTokenFile(targetHome, normalized.json, options.platform)
  // Clear any stale ACP auth-state override so `agy acp` picks up the imported Google sign-in.
  await rm(
    pathMod(options.platform ?? (process.platform as Platform)).join(
      targetHome,
      '.gemini',
      'antigravity-cli',
      'cache',
      'acp-auth-state.json',
    ),
    { force: true },
  ).catch(() => {})
  return { email: normalized.email }
}

/** Removes file-backed sign-in files from an isolated Antigravity folder without touching the system keyring. */
export async function removeAgyLocalSignIn(
  targetHome: string,
  platform: Platform = process.platform as Platform,
): Promise<void> {
  const p = pathMod(platform)
  const files = [
    p.join(targetHome, '.gemini', 'antigravity-cli', AGY_TOKEN_FILENAME),
    p.join(targetHome, '.gemini', AGY_LEGACY_TOKEN_FILENAME),
    p.join(targetHome, '.gemini', 'antigravity-cli', 'cache', 'acp-auth-state.json'),
  ]
  await Promise.all(files.map((file) => rm(file, { force: true }).catch(() => {})))
}

/** Probes an existing folder selected by the user for pre-existing Antigravity tokens, config, and sessions. */
export async function probeAntigravityFolder(
  folder: string,
  platform: Platform = process.platform as Platform,
): Promise<AgyFolderProbe> {
  const p = pathMod(platform)
  const tokenPath = antigravityTokenFile(folder, platform)
  const summary = await readAgyTokenSummary(tokenPath)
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
  const tokenPath = antigravityTokenFile(home, platform)
  const [log, tokenInfo, tokenSummary] = await Promise.all([
    readAgyLogObservation(home, platform),
    stat(tokenPath).catch(() => null),
    readAgyTokenSummary(tokenPath),
  ])

  const tokenUsable = Boolean(tokenInfo?.isFile() && tokenSummary.usable && tokenSummary.email)
  if (tokenUsable && tokenInfo && tokenSummary.email) {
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
        sourceKey: `token:${tokenMtimeMs}:${tokenInfo.size}:${hashIdentityValue(tokenSummary.email)}`,
      }
    }
  }

  return {
    email: log.email,
    usesFileStorage: log.usesFileStorage,
    sourceKey: log.sourceKey,
  }
}

// Read-only system keyring lookup (explicitly triggered only when the user opts to snapshot their
// machine sign-in into an isolated Antigravity folder).

const WINDOWS_CRED_READ_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -Namespace KettuAgy -Name Cred -MemberDefinition @'
[DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
public static extern bool CredRead(string target, int type, int flags, out IntPtr cred);
[DllImport("advapi32.dll", EntryPoint = "CredFree")]
public static extern void CredFree(IntPtr cred);
'@
$p = [IntPtr]::Zero
if (-not [KettuAgy.Cred]::CredRead('${AGY_KEYRING_SERVICE}:${AGY_KEYRING_ACCOUNT}', 1, 0, [ref]$p)) {
  $e = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
  if ($e -eq 1168) { 'MISSING' } else { "ERROR $e" }
  exit 0
}
try {
  $ptr = [IntPtr]::Size
  $sizeAt = 8 + 2 * $ptr + 8
  $blobAt = $sizeAt + 4
  if ($blobAt % $ptr) { $blobAt += $ptr - ($blobAt % $ptr) }
  $size = [Runtime.InteropServices.Marshal]::ReadInt32($p, $sizeAt)
  $blob = [Runtime.InteropServices.Marshal]::ReadIntPtr($p, $blobAt)
  $bytes = New-Object byte[] $size
  if ($size -gt 0) { [Runtime.InteropServices.Marshal]::Copy($blob, $bytes, 0, $size) }
  'OK ' + [Convert]::ToBase64String($bytes)
} finally { [KettuAgy.Cred]::CredFree($p) }
`

function execCapture(
  file: string,
  args: string[],
  timeoutMs = KEYCHAIN_READ_TIMEOUT_MS,
): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    try {
      execFile(
        file,
        args,
        {
          timeout: timeoutMs,
          windowsHide: true,
          maxBuffer: MAX_TOKEN_FILE_BYTES,
          encoding: 'utf8',
        },
        (error, stdout) => {
          const code = error
            ? typeof (error as { code?: unknown }).code === 'number'
              ? (error as { code: number }).code
              : -1
            : 0
          resolve({ code, stdout: String(stdout ?? '') })
        },
      )
    } catch {
      resolve({ code: -1, stdout: '' })
    }
  })
}

export interface KeychainReadOptions {
  platform?: Platform
  home?: string
  env?: Env
  exec?: (file: string, args: string[]) => Promise<{ code: number; stdout: string }>
}

/** Reads the raw `agy` OAuth JSON from the OS keyring (read-only), or null when unavailable. */
export async function readSystemKeychainAgyToken(
  options: KeychainReadOptions = {},
): Promise<string | null> {
  const platform = options.platform ?? (process.platform as Platform)
  const home = options.home ?? os.homedir()
  const run = options.exec ?? execCapture

  if (platform === 'darwin') {
    const res = await run('/usr/bin/security', [
      'find-generic-password',
      '-s',
      AGY_KEYRING_SERVICE,
      '-a',
      AGY_KEYRING_ACCOUNT,
      '-w',
    ])
    return res.code === 0 && res.stdout.trim() !== '' ? res.stdout : null
  }

  if (platform === 'win32') {
    const res = await run('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      WINDOWS_CRED_READ_SCRIPT,
    ])
    if (res.code !== 0) return null
    const last = res.stdout.trim().split(/\r?\n/).at(-1)?.trim() ?? ''
    if (!last.startsWith('OK ')) return null
    return Buffer.from(last.slice(3), 'base64').toString('utf8')
  }

  // Linux: check file fallback first on headless/WSL setups, then secret-tool.
  const fileFallback = await readSmallText(antigravityTokenFile(home, platform))
  if (fileFallback) return fileFallback
  const res = await run('secret-tool', [
    'lookup',
    'service',
    AGY_KEYRING_SERVICE,
    'username',
    AGY_KEYRING_ACCOUNT,
  ])
  return res.code === 0 && res.stdout.trim() !== '' ? res.stdout : null
}

/** Probes whether the machine's system keyring currently holds a snapshotable Antigravity sign-in. */
export async function probeSystemKeychainAgyAccount(
  options: KeychainReadOptions = {},
): Promise<AgyKeychainProbe> {
  const raw = await readSystemKeychainAgyToken(options)
  if (!raw) return { available: false, email: null }
  const decoded = decodeAgyStoredToken(raw)
  if (!decoded || !decoded.usable) return { available: false, email: null }
  return { available: true, email: decoded.email }
}

/**
 * Copies the current machine keyring sign-in into `targetHome` as a standalone `0600` file token.
 * The system keyring is never modified.
 */
export async function snapshotKeychainToFolder(
  targetHome: string,
  options: KeychainReadOptions = {},
): Promise<{ email: string | null }> {
  const raw = await readSystemKeychainAgyToken(options)
  if (!raw) {
    throw new Error("No Antigravity sign-in was found in this computer's system keyring.")
  }
  const decoded = decodeAgyStoredToken(raw)
  if (!decoded || !decoded.usable) {
    throw new Error('The Antigravity sign-in in the system keyring is expired or unreadable.')
  }
  await writeAgyTokenFile(targetHome, JSON.stringify(decoded.rawObject), options.platform)
  await rm(
    pathMod(options.platform ?? (process.platform as Platform)).join(
      targetHome,
      '.gemini',
      'antigravity-cli',
      'cache',
      'acp-auth-state.json',
    ),
    { force: true },
  ).catch(() => {})
  return { email: decoded.email }
}
