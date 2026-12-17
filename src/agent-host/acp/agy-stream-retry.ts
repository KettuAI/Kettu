// Observes Antigravity (`agy acp`) model stream retries logged to `<home>/.gemini/<appDataDir>/log/acp-*-<pid>.log`
// and parses structured ACP retry updates so Kettu can surface retry counts and errors while a turn waits.

import { open, readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { ProcessId } from '../process-tree'
import { sanitizeModelRetryError, type MapperEffect } from '../session-updates'
import { DEFAULT_AGY_APP_DATA_DIR, isSafeAgyAppDataDir } from './agy-store'

export { sanitizeModelRetryError }
export type ModelRetryEffect = Extract<MapperEffect, { kind: 'modelRetry' }>

export interface ParsedAgyRetryEvent {
  attempt: number
  error: string
  retryDelayMs: number | null
  timestampMs: number | null
}

/** Default polling interval (ms) while an `agy acp` prompt is actively running. */
export const DEFAULT_AGY_STREAM_RETRY_POLL_MS = 2_500

const INITIAL_TAIL_BYTES = 64 * 1024
const MAX_INCREMENTAL_BYTES = 256 * 1024
const MAX_CARRY_CHARS = 8 * 1024
const CLOCK_SKEW_MS = 1_000
const PROCESS_MTIME_SLACK_MS = 5_000

const LOG_FILENAME_TS_RE = /(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})/
const GLOG_LINE_TS_RE = /^[IWEF](\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?/
const ISO_LOG_LINE_TS_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?/
const GO_STD_LOG_LINE_TS_RE = /^(\d{4})\/(\d{2})\/(\d{2})\s+(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?/
const TIME_ONLY_BRACKET_TS_RE = /^\[?(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?\]?(?:\s|$)/

const ATTEMPT_FAILED_RE = /\battempt\s+(\d+)\s+failed\s*\(/i
const RETRYING_IN_RE = /^\s*,?\s*retrying\s+in\s+([0-9.]+(?:ns|us|µs|μs|ms|s|m|h)+)/i
const GO_DURATION_PART_RE = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|s|m|h)/g

const ACP_RETRY_VARIANTS: ReadonlySet<string> = new Set([
  'retry',
  'api_retry',
  'request_retry',
  'stream_retry',
  'model_retry',
  'retrying',
])

function pathMod(platform: Platform): typeof path.posix | typeof path.win32 {
  return platform === 'win32' ? path.win32 : path.posix
}

function parseFracMs(raw: string | undefined): number {
  return raw ? Math.floor(Number(raw.slice(0, 3).padEnd(3, '0'))) : 0
}

function parseLogFilenameTimestamp(
  name: string,
): { year: number; month: number; day: number; raw: string } | null {
  const match = LOG_FILENAME_TS_RE.exec(name)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  return {
    year,
    month,
    day,
    raw: `${match[1]}${match[2]}${match[3]}${match[4]}${match[5]}${match[6]}`,
  }
}

function compareLogNamesNewestFirst(a: string, b: string): number {
  const tsA = parseLogFilenameTimestamp(a)?.raw ?? ''
  const tsB = parseLogFilenameTimestamp(b)?.raw ?? ''
  if (tsA !== tsB) return tsB.localeCompare(tsA)
  return b.localeCompare(a)
}

function parseLogLineTimestamp(
  line: string,
  refYear: number,
  refMonth: number,
  refDay: number,
): number | null {
  const glog = GLOG_LINE_TS_RE.exec(line)
  if (glog) {
    const month = Number(glog[1])
    const day = Number(glog[2])
    const hour = Number(glog[3])
    const minute = Number(glog[4])
    const second = Number(glog[5])
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
      return null
    }
    let year = refYear
    if (refMonth === 12 && month === 1) year += 1
    else if (refMonth === 1 && month === 12) year -= 1
    const ts = new Date(year, month - 1, day, hour, minute, second, parseFracMs(glog[6])).getTime()
    return Number.isFinite(ts) ? ts : null
  }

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

/** Parses Go's `time.Duration` string (e.g. `4s`, `7.42s`, `500ms`, `1m30s`) into rounded ms. */
export function parseGoDurationMs(raw: string): number | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  GO_DURATION_PART_RE.lastIndex = 0
  let totalMs = 0
  let matchedChars = 0
  let match: RegExpExecArray | null
  while ((match = GO_DURATION_PART_RE.exec(trimmed)) !== null) {
    if (match.index !== matchedChars) return null
    matchedChars += match[0].length
    const value = Number(match[1])
    if (!Number.isFinite(value) || value < 0) return null
    switch (match[2]) {
      case 'h':
        totalMs += value * 3_600_000
        break
      case 'm':
        totalMs += value * 60_000
        break
      case 's':
        totalMs += value * 1_000
        break
      case 'ms':
        totalMs += value
        break
      case 'us':
      case 'µs':
      case 'μs':
        totalMs += value / 1_000
        break
      case 'ns':
        totalMs += value / 1_000_000
        break
    }
  }
  if (matchedChars !== trimmed.length || totalMs <= 0) return null
  return Math.round(totalMs)
}

/** Finds the closing `)` matching the `(` at `openIdx`, handling nested parens and quoted strings. */
function findMatchingParen(text: string, openIdx: number): number {
  let depth = 0
  let inQuote = false
  let escaped = false
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i]!
    if (inQuote) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inQuote = false
      }
      continue
    }
    if (ch === '"') {
      inQuote = true
      continue
    }
    if (ch === '(') {
      depth += 1
    } else if (ch === ')') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * Parses an `agy acp` retry log line such as:
 * `I1216 23:27:25.114154 447 machine_generate.go:598] Run: attempt 1 failed (stream reading error: stream idle timeout (5m0s): context deadline exceeded), retrying in 4s`
 */
export function parseAgyRetryLogLine(
  line: string,
  refYear?: number,
  refMonth?: number,
  refDay?: number,
): ParsedAgyRetryEvent | null {
  const match = ATTEMPT_FAILED_RE.exec(line)
  if (!match) return null
  const attempt = Number(match[1])
  if (!Number.isInteger(attempt) || attempt <= 0) return null

  const openIdx = match.index + match[0].length - 1
  let closeIdx = findMatchingParen(line, openIdx)
  let tail: string
  if (closeIdx >= 0) {
    tail = line.slice(closeIdx + 1)
  } else {
    const retryPos = line.search(/,?\s*retrying\s+in\s+/i)
    const fallbackEnd = retryPos >= 0 ? line.lastIndexOf(')', retryPos) : line.lastIndexOf(')')
    if (fallbackEnd > openIdx) {
      closeIdx = fallbackEnd
      tail = line.slice(closeIdx + 1)
    } else {
      closeIdx = retryPos >= 0 ? retryPos : line.length
      tail = retryPos >= 0 ? line.slice(retryPos) : ''
    }
  }

  const rawError = line.slice(openIdx + 1, closeIdx)
  const error = sanitizeModelRetryError(rawError)
  if (!error) return null

  const retryMatch = RETRYING_IN_RE.exec(tail)
  const retryDelayMs = retryMatch ? parseGoDurationMs(retryMatch[1]!) : null

  const nowDate = new Date()
  const timestampMs = parseLogLineTimestamp(
    line,
    refYear ?? nowDate.getFullYear(),
    refMonth ?? nowDate.getMonth() + 1,
    refDay ?? nowDate.getDate(),
  )

  return { attempt, error, retryDelayMs, timestampMs }
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

function retryErrorFromPayload(record: Record<string, unknown>): string | undefined {
  const candidates: unknown[] = [record.error, record.message, record.reason, record.detail]
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const cleaned = sanitizeModelRetryError(candidate)
      if (cleaned) return cleaned
    } else if (typeof candidate === 'object' && candidate !== null) {
      const msg = (candidate as { message?: unknown }).message
      if (typeof msg === 'string') {
        const cleaned = sanitizeModelRetryError(msg)
        if (cleaned) return cleaned
      }
    }
  }
  return undefined
}

function retryDelayFromPayload(record: Record<string, unknown>): number | null {
  for (const key of [
    'retryDelayMs',
    'retryAfterMs',
    'delayMs',
    'retry_delay_ms',
    'retry_after_ms',
  ]) {
    const val = record[key]
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) return Math.round(val)
    if (typeof val === 'string') {
      const parsed = parseGoDurationMs(val)
      if (parsed !== null) return parsed
    }
  }
  const retryIn = record.retryingIn ?? record.retryIn
  if (typeof retryIn === 'string') return parseGoDurationMs(retryIn)
  return null
}

/**
 * Parses a structured ACP `session/update` retry payload (if an ACP server emits retry updates
 * directly over JSON-RPC) into a `modelRetry` effect, or returns null for other variants.
 */
export function parseAcpRetryUpdate(update: unknown, now = Date.now()): ModelRetryEffect | null {
  if (typeof update !== 'object' || update === null) return null
  const record = update as Record<string, unknown>
  const variant = record.sessionUpdate
  if (typeof variant !== 'string' || !ACP_RETRY_VARIANTS.has(variant.toLowerCase())) return null

  const attempt =
    positiveInt(record.attempt) ??
    positiveInt(record.retry) ??
    positiveInt(record.attemptNumber) ??
    positiveInt(record.count)
  const maxAttempts =
    positiveInt(record.maxAttempts) ??
    positiveInt(record.maxRetries) ??
    positiveInt(record.max_retries) ??
    positiveInt(record.max)
  const error = retryErrorFromPayload(record)
  const rawNextRetryAt = record.nextRetryAt ?? record.next_retry_at
  const delayMs = retryDelayFromPayload(record)
  const nextRetryAt =
    typeof rawNextRetryAt === 'number' && Number.isFinite(rawNextRetryAt) && rawNextRetryAt > now
      ? Math.round(rawNextRetryAt)
      : delayMs !== null
        ? now + delayMs
        : undefined

  return {
    kind: 'modelRetry',
    ...(attempt !== undefined ? { attempt } : {}),
    ...(maxAttempts !== undefined ? { maxAttempts } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(nextRetryAt !== undefined ? { nextRetryAt } : {}),
    observedAt: now,
  }
}

export interface AgyStreamRetryHost {
  /** Resolves the agy home directory (parent of `.gemini`), or null when unavailable. */
  home(): string | null
  /** Host OS platform for path semantics; defaults to `process.platform`. */
  platform?: Platform
  /** Resolves the session's own `agy acp` process identity (`pid`, `startedAt`), if known. */
  processOf(sessionId: string): ProcessId | undefined
  /** Resolves the session's `--app-data-dir` (defaults to `antigravity-cli`). */
  appDataDirOf(sessionId: string): string | undefined
  /** True when the session is idle-waiting on background work (skip polling/reporting). */
  isWaitingBackground?(sessionId: string): boolean
  /** True when another session or subagent concurrently shares the same `agy acp` PID. */
  hasConcurrentSession?(sessionId: string, pid: number): boolean
  /** Delivers an observed retry effect to the live session target. */
  emit(sessionId: string, effect: ModelRetryEffect): void
  /** Poll interval (ms) while a prompt is active; defaults to 2500 ms. `0` disables the timer. */
  pollMs?: number
  /** Injectable clock for deterministic tests. */
  now?: () => number
}

interface WatchedPrompt {
  pid: number
  procStartedAt: number | null
  appDataDir: string
  startedAt: number
  lastActivityAt: number
  activityEpoch: number
  logFile: string | null
  logFileName: string | null
  offset: number
  initialized: boolean
  carry: string
  lastEmittedKey: string | null
  polling: boolean
  timer: ReturnType<typeof setInterval> | null
}

interface KnownProcessOffset {
  file: string
  name: string
  offset: number
}

async function readRange(file: string, offset: number, length: number): Promise<string | null> {
  if (length <= 0) return ''
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(file, 'r')
    const buffer = Buffer.allocUnsafe(length)
    const { bytesRead } = await handle.read(buffer, 0, length, offset)
    return buffer.subarray(0, bytesRead).toString('utf8')
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => {})
  }
}

/**
 * Watches active Antigravity ACP prompts' per-process `acp-*-<pid>.log` files for upstream model
 * stream timeout/retry events (`Run: attempt N failed (...)`) and surfaces them as `modelRetry`
 * effects. Polls only while a prompt is actively waiting on the model and stops immediately on
 * prompt end, session close, or shutdown.
 */
export class AgyStreamRetryWatcher {
  private readonly watched = new Map<string, WatchedPrompt>()
  private readonly knownOffsets = new Map<string, KnownProcessOffset>()
  private readonly pollMs: number
  private readonly now: () => number
  private stopped = false

  constructor(private readonly host: AgyStreamRetryHost) {
    this.pollMs = host.pollMs ?? DEFAULT_AGY_STREAM_RETRY_POLL_MS
    this.now = host.now ?? Date.now
  }

  /** Starts watching the session's `agy acp` process log for the duration of this prompt. */
  onPromptStart(sessionId: string): void {
    if (this.stopped) return
    this.onPromptEnd(sessionId)
    const proc = this.host.processOf(sessionId)
    if (!proc || !Number.isInteger(proc.pid) || proc.pid <= 0) return
    const rawDir = this.host.appDataDirOf(sessionId)
    const appDataDir = rawDir && isSafeAgyAppDataDir(rawDir) ? rawDir : DEFAULT_AGY_APP_DATA_DIR
    const now = this.now()
    const key = `${proc.pid}:${appDataDir}`
    const known = this.knownOffsets.get(key)
    const state: WatchedPrompt = {
      pid: proc.pid,
      procStartedAt: Number.isFinite(proc.startedAt) ? proc.startedAt : null,
      appDataDir,
      startedAt: now,
      lastActivityAt: now,
      activityEpoch: 0,
      logFile: known?.file ?? null,
      logFileName: known?.name ?? null,
      offset: known?.offset ?? 0,
      initialized: known !== undefined,
      carry: '',
      lastEmittedKey: null,
      polling: false,
      timer: null,
    }
    this.watched.set(sessionId, state)
    if (this.pollMs > 0) {
      state.timer = setInterval(() => {
        void this.pollNow(sessionId)
      }, this.pollMs)
      state.timer.unref?.()
    }
  }

  /** Records live stream or tool activity so older retry log lines are ignored. */
  onActivity(sessionId: string): void {
    const state = this.watched.get(sessionId)
    if (!state) return
    state.lastActivityAt = this.now()
    state.activityEpoch += 1
    state.lastEmittedKey = null
  }

  /** Stops polling when the prompt settles. */
  onPromptEnd(sessionId: string): void {
    const state = this.watched.get(sessionId)
    if (!state) return
    if (state.timer !== null) {
      clearInterval(state.timer)
      state.timer = null
    }
    this.watched.delete(sessionId)
  }

  /** Drops all state for a closed or forgotten session. */
  forget(sessionId: string): void {
    const state = this.watched.get(sessionId)
    this.onPromptEnd(sessionId)
    if (state) {
      const key = `${state.pid}:${state.appDataDir}`
      const stillUsed = [...this.watched.values()].some(
        (other) => other.pid === state.pid && other.appDataDir === state.appDataDir,
      )
      if (!stillUsed) this.knownOffsets.delete(key)
    }
  }

  /** Permanently stops all watchers on connection close. */
  stop(): void {
    this.stopped = true
    for (const state of this.watched.values()) {
      if (state.timer !== null) {
        clearInterval(state.timer)
        state.timer = null
      }
    }
    this.watched.clear()
    this.knownOffsets.clear()
  }

  /** Runs a single incremental poll for `sessionId`; exported for deterministic unit tests. */
  async pollNow(sessionId: string): Promise<void> {
    if (this.stopped) return
    const state = this.watched.get(sessionId)
    if (!state || state.polling) return
    if (this.host.isWaitingBackground?.(sessionId)) return
    if (this.host.hasConcurrentSession?.(sessionId, state.pid)) return
    const home = this.host.home()
    if (!home) return

    state.polling = true
    const epochBefore = state.activityEpoch
    const sinceBefore = state.lastActivityAt
    try {
      const resolved = await this.resolveLogFile(home, state)
      if (!resolved || this.stopped || this.watched.get(sessionId) !== state) return

      const info = await stat(resolved.file).catch(() => null)
      if (!info || !info.isFile() || info.size <= 0) return
      if (
        state.procStartedAt !== null &&
        info.mtimeMs < state.procStartedAt - PROCESS_MTIME_SLACK_MS
      ) {
        return
      }

      if (resolved.file !== state.logFile) {
        state.logFile = resolved.file
        state.logFileName = resolved.name
        state.offset = 0
        state.initialized = false
        state.carry = ''
      }

      let chunk: string | null
      const nextOffset = info.size
      if (!state.initialized) {
        state.initialized = true
        if (info.size <= INITIAL_TAIL_BYTES) {
          chunk = await readFile(resolved.file, 'utf8').catch(() => null)
        } else {
          const tail = await readRange(
            resolved.file,
            info.size - INITIAL_TAIL_BYTES,
            INITIAL_TAIL_BYTES,
          )
          if (tail === null) return
          const firstNl = tail.indexOf('\n')
          chunk = firstNl >= 0 ? tail.slice(firstNl + 1) : tail
        }
      } else {
        if (info.size < state.offset) {
          state.offset = 0
          state.carry = ''
        }
        if (info.size === state.offset) return
        const delta = info.size - state.offset
        const readStart =
          delta > MAX_INCREMENTAL_BYTES ? info.size - MAX_INCREMENTAL_BYTES : state.offset
        const readLen = info.size - readStart
        chunk = await readRange(resolved.file, readStart, readLen)
        if (delta > MAX_INCREMENTAL_BYTES) {
          state.carry = ''
          if (chunk !== null) {
            const firstNl = chunk.indexOf('\n')
            if (firstNl >= 0) chunk = chunk.slice(firstNl + 1)
          }
        }
      }

      if (chunk === null || this.stopped || this.watched.get(sessionId) !== state) return
      state.offset = nextOffset
      this.knownOffsets.set(`${state.pid}:${state.appDataDir}`, {
        file: resolved.file,
        name: resolved.name,
        offset: nextOffset,
      })

      const combined = state.carry + chunk
      const endsWithNewline = combined.endsWith('\n') || combined.endsWith('\r')
      const rawLines = combined.split(/\r?\n/)
      let trailing = ''
      if (!endsWithNewline && rawLines.length > 0) {
        trailing = rawLines.pop() ?? ''
      }

      const filenameTs = parseLogFilenameTimestamp(resolved.name)
      const mtimeDate = new Date(info.mtimeMs)
      const refYear = filenameTs?.year ?? mtimeDate.getFullYear()
      const refMonth = filenameTs?.month ?? mtimeDate.getMonth() + 1
      const refDay = filenameTs?.day ?? mtimeDate.getDate()

      let latest: ParsedAgyRetryEvent | null = null
      for (const rawLine of rawLines) {
        const parsed = parseAgyRetryLogLine(rawLine, refYear, refMonth, refDay)
        if (parsed) latest = parsed
      }

      if (trailing) {
        const trailingParsed = parseAgyRetryLogLine(trailing, refYear, refMonth, refDay)
        if (trailingParsed) {
          latest = trailingParsed
          state.carry = ''
        } else {
          state.carry =
            trailing.length > MAX_CARRY_CHARS ? trailing.slice(-MAX_CARRY_CHARS) : trailing
        }
      } else {
        state.carry = ''
      }

      if (!latest) return
      // Re-check activity epoch and background/concurrent guards after async I/O.
      if (state.activityEpoch !== epochBefore) return
      if (this.host.isWaitingBackground?.(sessionId)) return
      if (this.host.hasConcurrentSession?.(sessionId, state.pid)) return

      const cutoffMs = Math.max(state.startedAt, sinceBefore) - CLOCK_SKEW_MS
      if (latest.timestampMs !== null && latest.timestampMs < cutoffMs) return

      const emitKey = `${latest.attempt}|${latest.error}|${latest.timestampMs ?? ''}`
      if (state.lastEmittedKey === emitKey) return
      state.lastEmittedKey = emitKey

      const observedAt = latest.timestampMs ?? this.now()
      const nextRetryAt =
        latest.retryDelayMs !== null ? observedAt + latest.retryDelayMs : undefined
      this.host.emit(sessionId, {
        kind: 'modelRetry',
        attempt: latest.attempt,
        error: latest.error,
        ...(nextRetryAt !== undefined ? { nextRetryAt } : {}),
        observedAt,
      })
    } finally {
      state.polling = false
    }
  }

  private async resolveLogFile(
    home: string,
    state: WatchedPrompt,
  ): Promise<{ file: string; name: string } | null> {
    if (state.logFile && state.logFileName) {
      const existing = await stat(state.logFile).catch(() => null)
      if (existing?.isFile()) return { file: state.logFile, name: state.logFileName }
    }
    const platform = this.host.platform ?? (process.platform as Platform)
    const p = pathMod(platform)
    const logDir = p.join(home, '.gemini', state.appDataDir, 'log')
    let entries: string[]
    try {
      entries = await readdir(logDir)
    } catch {
      return null
    }
    const suffix = `-${state.pid}.log`
    const matches = entries
      .filter((name) => name.startsWith('acp-') && name.endsWith(suffix))
      .sort(compareLogNamesNewestFirst)
    if (matches.length === 0) return null
    const picked = matches[0]!
    return { file: p.join(logDir, picked), name: picked }
  }
}
