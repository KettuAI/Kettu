// ZCode (Desktop / CLI) local SQLite usage log reader:
// Scans `<ZCODE_DATA_BASE_DIR|HOME>/.zcode/cli/db/db.sqlite` (read-only SQLite + WAL) and any
// custom paths configured by the user, joining `model_usage` with `session` for project paths.
// Automatically distinguishes OpenAI/BigModel style (`input_tokens` includes cache) from Anthropic
// style (`input_tokens` excludes cache) using `provider_total_tokens ?? computed_total_tokens`.

import type { BigIntStats } from 'node:fs'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync, type SQLOutputValue, type StatementSync } from 'node:sqlite'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { getEnv } from '../../find-command'
import { FailedReads } from '../failed-reads'
import { unchanged } from '../lines'
import {
  normalizeModel,
  type FileCursor,
  type LogReader,
  type ScanContext,
  type UsageRow,
} from '../model'

const AGENT_ID = 'zcode'
const BUSY_TIMEOUT_MS = 1000
const SQLITE_BUSY = 5
const SQLITE_LOCKED = 6

type Row = Record<string, SQLOutputValue>

interface Change {
  size: number
  mtimeNs: bigint
  bytes: number
}

function pathModule(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function defaultDatabasePath(env: ScanContext['env'], home: string, platform: Platform): string {
  const p = pathModule(platform)
  const moved = getEnv(env, 'ZCODE_DATA_BASE_DIR', platform)?.trim()
  const base = moved ? p.resolve(home, moved) : home
  const zcodeDir = p.basename(base) === '.zcode' ? base : p.join(base, '.zcode')
  return p.join(zcodeDir, 'cli', 'db', 'db.sqlite')
}

function resolveExtraDatabasePath(raw: string, home: string, platform: Platform): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const p = pathModule(platform)
  const resolved = p.resolve(home, trimmed)
  if (resolved.endsWith('.sqlite') || resolved.endsWith('.db')) return resolved
  const base = p.basename(resolved)
  if (base === 'db') return p.join(resolved, 'db.sqlite')
  if (base === 'cli') return p.join(resolved, 'db', 'db.sqlite')
  if (base === '.zcode') return p.join(resolved, 'cli', 'db', 'db.sqlite')
  return p.join(resolved, '.zcode', 'cli', 'db', 'db.sqlite')
}

function databasePaths(
  env: ScanContext['env'],
  home: string,
  platform: Platform,
  extraPaths?: readonly string[],
): string[] {
  const list = [defaultDatabasePath(env, home, platform)]
  for (const extra of extraPaths ?? []) {
    const resolved = resolveExtraDatabasePath(extra, home, platform)
    if (resolved) list.push(resolved)
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const file of list) {
    const key = platform === 'win32' ? file.toLowerCase() : file
    if (seen.has(key)) continue
    seen.add(key)
    out.push(file)
  }
  return out
}

async function statOf(file: string): Promise<BigIntStats | null> {
  try {
    return await stat(file, { bigint: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw error
  }
}

async function changeOf(file: string): Promise<Change | null> {
  const db = await statOf(file)
  if (!db?.isFile()) return null
  const wal = await statOf(`${file}-wal`)
  const newer = wal && wal.size > 0n && wal.mtimeNs > db.mtimeNs ? wal : db
  return {
    size: Number(newer.size),
    mtimeNs: newer.mtimeNs,
    bytes: Number(db.size + (wal?.size ?? 0n)),
  }
}

function isBusy(error: unknown): boolean {
  const errcode = (error as { errcode?: unknown } | null)?.errcode
  if (typeof errcode !== 'number') return false
  const code = errcode & 0xff
  return code === SQLITE_BUSY || code === SQLITE_LOCKED
}

const text = (value: SQLOutputValue | undefined): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null

function num(value: SQLOutputValue | undefined): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

const count = (value: SQLOutputValue | undefined): number => {
  const parsed = num(value)
  return parsed !== null && parsed > 0 ? Math.trunc(parsed) : 0
}

function parseTimestamp(value: SQLOutputValue | undefined): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.trunc(value * 1000) : Math.trunc(value)
  }
  if (typeof value === 'bigint' && value > 0n) {
    const n = Number(value)
    return n < 1e12 ? Math.trunc(n * 1000) : Math.trunc(n)
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const trimmed = value.trim()
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed)
      if (Number.isFinite(n) && n > 0) return n < 1e12 ? Math.trunc(n * 1000) : Math.trunc(n)
    }
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/**
 * Splits raw `input_tokens` into non-cached input vs cache read/write without double counting:
 * - OpenAI/BigModel style: `input_tokens` includes `cache_read_input_tokens` (and possibly writes),
 *   so `rawInput + output ≈ reportedTotal`.
 * - Anthropic style: `input_tokens` excludes cache, so `rawInput + cacheRead + cacheWrite + output ≈ reportedTotal`.
 */
export function resolveZCodeInputTokens(
  rawInput: number,
  output: number,
  cacheRead: number,
  cacheWrite: number,
  reportedTotal: number | null,
): number {
  const cacheTotal = cacheRead + cacheWrite
  if (cacheTotal === 0 || rawInput === 0) return rawInput
  if (reportedTotal !== null && reportedTotal > 0) {
    const sumExclusive = rawInput + cacheTotal + output
    const sumInclusive = rawInput + output
    if (Math.abs(sumExclusive - reportedTotal) < Math.abs(sumInclusive - reportedTotal)) {
      return rawInput
    }
    return Math.max(0, rawInput - cacheTotal)
  }
  // When no total is reported and rawInput covers cacheTotal, deduct cacheRead to avoid inflating totals.
  return rawInput >= cacheRead ? Math.max(0, rawInput - cacheRead) : rawInput
}

function rowOf(row: Row, agentId: AgentId, fallbackAt: number): UsageRow | null {
  const id = text(row.id)
  if (!id) return null
  const rawInput = count(row.input_tokens)
  const output = count(row.output_tokens)
  const cacheRead = count(row.cache_read_input_tokens)
  const cacheWrite = count(row.cache_creation_input_tokens)
  const reportedTotal = num(row.provider_total_tokens) ?? num(row.computed_total_tokens) ?? null
  const input = resolveZCodeInputTokens(rawInput, output, cacheRead, cacheWrite, reportedTotal)
  if (input + output + cacheRead + cacheWrite === 0) return null
  const at =
    parseTimestamp(row.completed_at) ??
    parseTimestamp(row.started_at) ??
    parseTimestamp(row.session_updated) ??
    fallbackAt
  return {
    key: `zcode:${id}`,
    source: 'log',
    agentId,
    sessionId: text(row.session_id),
    project: text(row.directory),
    model: normalizeModel(text(row.model_id)),
    at,
    input,
    output,
    // ZCode's `output_tokens` already includes `reasoning_tokens`.
    reasoning: null,
    cacheRead,
    cacheWrite,
    cacheWrite1h: 0,
    turn: 0,
  }
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name?: unknown }[]
  return new Set(
    cols.map((col) => (typeof col.name === 'string' ? col.name.toLowerCase() : '')).filter(Boolean),
  )
}

function readWatermark(cursor: FileCursor | null): string | null {
  if (!cursor?.state) return null
  try {
    const parsed = JSON.parse(cursor.state) as { watermark?: unknown } | null
    return typeof parsed?.watermark === 'string' ? parsed.watermark : null
  } catch {
    return null
  }
}

function cursorIdOf(agentId: AgentId, id: string): string {
  return agentId === AGENT_ID ? id : `${agentId}:${id}`
}

function readDatabase(
  file: string,
  agentId: AgentId,
  fallbackAt: number,
  context: ScanContext,
): boolean {
  const db = new DatabaseSync(file, { readOnly: true, timeout: BUSY_TIMEOUT_MS })
  try {
    const usageCols = tableColumns(db, 'model_usage')
    if (!usageCols.has('id')) return true
    const sessionCols = tableColumns(db, 'session')
    const hasSession = sessionCols.has('id')
    const hasDirectory = hasSession && sessionCols.has('directory')
    const hasSessionUpdated = hasSession && sessionCols.has('time_updated')

    const col = (name: string): string => (usageCols.has(name) ? `u.${name}` : `NULL AS ${name}`)
    const query = `
      SELECT
        ${col('id')},
        ${col('session_id')},
        ${col('model_id')},
        ${col('status')},
        ${col('started_at')},
        ${col('completed_at')},
        ${col('input_tokens')},
        ${col('output_tokens')},
        ${col('cache_read_input_tokens')},
        ${col('cache_creation_input_tokens')},
        ${col('provider_total_tokens')},
        ${col('computed_total_tokens')},
        ${hasDirectory ? 's.directory' : 'NULL'} AS directory,
        ${hasSessionUpdated ? 's.time_updated' : 'NULL'} AS session_updated
      FROM model_usage u
      ${hasSession ? 'LEFT JOIN session s ON s.id = u.session_id' : ''}
      WHERE u.session_id = ?`
    const sessionStmt: StatementSync = db.prepare(query)

    const sessions = db
      .prepare(
        `SELECT COALESCE(session_id, '') AS session_id,
           COUNT(*) AS cnt,
           MAX(COALESCE(completed_at, started_at, '')) AS max_at,
           SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running_cnt
         FROM model_usage
         GROUP BY COALESCE(session_id, '')`,
      )
      .all() as Row[]

    let complete = true
    for (const group of sessions) {
      context.signal.throwIfAborted()
      const sid = typeof group.session_id === 'string' ? group.session_id : ''
      const runningCnt = count(group.running_cnt)
      const watermark = `${count(group.cnt)}:${String(group.max_at ?? '')}`
      const id = cursorIdOf(agentId, `${file}#${sid}`)
      const rawCursor = context.cursor(id)
      const cursor = rawCursor && rawCursor.agentId === agentId ? rawCursor : null
      const prevWatermark = readWatermark(cursor)
      if (runningCnt === 0 && prevWatermark === watermark) continue

      let rows: Row[]
      try {
        rows = (
          sid === ''
            ? db
                .prepare(
                  query.replace(
                    'WHERE u.session_id = ?',
                    "WHERE u.session_id IS NULL OR u.session_id = ''",
                  ),
                )
                .all()
            : sessionStmt.all(sid)
        ) as Row[]
      } catch (error) {
        if (isBusy(error)) throw error
        context.log(
          'warn',
          `Session ${sid || '(none)'} could not be read: ${(error as Error).message}`,
        )
        complete = false
        continue
      }

      const usageRows: UsageRow[] = []
      let hasRunning = false
      for (const record of rows) {
        if (text(record.status)?.toLowerCase() === 'running') {
          hasRunning = true
          continue
        }
        const parsed = rowOf(record, agentId, fallbackAt)
        if (parsed) usageRows.push(parsed)
      }
      const nextState = hasRunning ? (cursor?.state ?? null) : JSON.stringify({ watermark })
      if (usageRows.length > 0 || nextState !== (cursor?.state ?? null)) {
        context.commit(usageRows, {
          id,
          agentId,
          size: 0,
          mtimeNs: 0n,
          offset: 0,
          tail: null,
          state: nextState,
        })
      }
    }
    return complete
  } finally {
    db.close()
  }
}

export function createZCodeReader(agentId: AgentId = AGENT_ID): LogReader {
  const failed = new FailedReads()
  // The databases with a session that could not be read.
  const partly = new FailedReads()
  return {
    agentId,

    locations(env, home, platform = process.platform, extraPaths) {
      return databasePaths(env, home, platform, extraPaths)
    },

    forAgent: (id) => createZCodeReader(id),

    async scan(context) {
      const files = databasePaths(context.env, context.home, context.platform, context.extraPaths)
      let foundAny = false
      const pending: { file: string; change: Change; cursorId: string }[] = []

      for (const file of files) {
        const change = await changeOf(file)
        if (!change) continue
        foundAny = true
        const cursorId = cursorIdOf(agentId, file)
        const rawCursor = context.cursor(cursorId)
        const cursor = rawCursor && rawCursor.agentId === agentId ? rawCursor : null
        if (unchanged(cursor, change.size, change.mtimeNs)) continue
        if (partly.waits(file, change) || failed.waits(file, change)) continue
        pending.push({ file, change, cursorId })
      }

      if (!foundAny) return false
      if (pending.length === 0) return true

      context.plan(
        pending.length,
        pending.reduce((sum, item) => sum + item.change.bytes, 0),
      )

      for (const item of pending) {
        context.signal.throwIfAborted()
        const fallbackAt = Number(item.change.mtimeNs / 1_000_000n)
        try {
          if (readDatabase(item.file, agentId, fallbackAt, context)) {
            context.commit([], {
              id: item.cursorId,
              agentId,
              size: item.change.size,
              mtimeNs: item.change.mtimeNs,
              offset: 0,
              tail: null,
              state: null,
            })
          } else await partly.add(item.file, new Error('sessions left out'), item.change)
        } catch (error) {
          if (context.signal.aborted) throw error
          await failed.add(item.file, error, item.change)
          if (isBusy(error)) {
            context.log('info', `${item.file} is busy; it is read again later`)
          } else {
            context.log('warn', `Could not read ${item.file}: ${(error as Error).message}`)
          }
        } finally {
          context.done(item.change.bytes)
        }
      }
      return true
    },
  }
}

export const zcodeReader: LogReader = createZCodeReader()
