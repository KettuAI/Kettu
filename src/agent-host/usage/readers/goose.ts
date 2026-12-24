// Goose's usage from its session database, `<data>/sessions/sessions.db`, opened read-only while
// Goose may be writing it. Goose appends one `usage_ledger` row per model request, read here by its
// monotonic id. Usage a session recorded before the ledger existed lives only in its
// `accumulated_*` totals; that remainder becomes one row per session, rewritten as it changes.
// Goose's `input_tokens` includes both cache reads and cache writes.

import { existsSync, type BigIntStats } from 'node:fs'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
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

const AGENT_ID: AgentId = 'goose'
const BUSY_TIMEOUT_MS = 1000
const SQLITE_BUSY = 5
const SQLITE_LOCKED = 6
const STATE_VERSION = 1
/** The ledger rows Goose writes to make up for usage counted before the ledger existed. */
const CARRIED_FORWARD = 'carried_forward'

type Row = Record<string, SQLOutputValue>

interface Change {
  size: number
  mtimeNs: bigint
  bytes: number
}

interface GooseState {
  v: typeof STATE_VERSION
  /** Per session, the pre-ledger remainder last committed, as `input,output,cacheRead,cacheWrite`. */
  carried: Record<string, string>
}

function pathModule(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

/** Goose's data folder, as its `Paths::data_dir` resolves it through etcetera's app strategy. */
export function gooseDataFolder(
  env: ScanContext['env'],
  home: string,
  platform: Platform = process.platform,
): string {
  const p = pathModule(platform)
  const variable = (name: string): string | null => {
    const value = getEnv(env, name, platform)?.trim()
    return value ? value : null
  }
  const root = variable('GOOSE_PATH_ROOT')
  if (root && p.isAbsolute(root)) return p.join(root, 'data')
  if (platform === 'win32') {
    const appData = variable('APPDATA')
    return p.join(appData ?? p.join(home, 'AppData', 'Roaming'), 'Block', 'goose', 'data')
  }
  const xdg = variable('XDG_DATA_HOME')
  return p.join(xdg && p.isAbsolute(xdg) ? xdg : p.join(home, '.local', 'share'), 'goose')
}

export function gooseDatabasePath(
  env: ScanContext['env'],
  home: string,
  platform: Platform = process.platform,
): string {
  return pathModule(platform).join(gooseDataFolder(env, home, platform), 'sessions', 'sessions.db')
}

function resolveExtraDatabasePath(raw: string, home: string, platform: Platform): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const p = pathModule(platform)
  const resolved = p.resolve(home, trimmed)
  if (resolved.endsWith('.db') || resolved.endsWith('.sqlite')) return resolved
  for (const nested of [
    p.join(resolved, 'sessions', 'sessions.db'),
    p.join(resolved, 'data', 'sessions', 'sessions.db'),
  ]) {
    if (existsSync(nested)) return nested
  }
  return p.join(resolved, 'sessions.db')
}

function databasePaths(
  env: ScanContext['env'],
  home: string,
  platform: Platform,
  extraPaths?: readonly string[],
): string[] {
  const list = [gooseDatabasePath(env, home, platform)]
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

/** The stat of whichever of the database and its WAL was written last. */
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

function text(value: SQLOutputValue | undefined): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function num(value: SQLOutputValue | undefined): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'bigint') return Number(value)
  return null
}

function count(value: SQLOutputValue | undefined): number {
  const n = num(value)
  return n !== null && n > 0 ? Math.trunc(n) : 0
}

/** Seconds or ms since the epoch, or SQLite's `CURRENT_TIMESTAMP` text, which is UTC. */
function timeOf(value: SQLOutputValue | undefined): number | null {
  const n = num(value)
  if (n !== null && n > 0) return n < 1e12 ? Math.trunc(n * 1000) : Math.trunc(n)
  const raw = text(value)
  if (!raw) return null
  if (/^\d+(?:\.\d+)?$/.test(raw)) return timeOf(Number(raw))
  const bare = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(raw)
  const parsed = Date.parse(bare ? `${raw.replace(' ', 'T')}Z` : raw.replace(' ', 'T'))
  return Number.isFinite(parsed) ? parsed : null
}

function cursorIdOf(agentId: AgentId, file: string): string {
  return agentId === AGENT_ID ? file : `${agentId}:${file}`
}

function restoreState(cursor: FileCursor | null): GooseState | null {
  if (!cursor?.state) return null
  try {
    const parsed = JSON.parse(cursor.state) as Partial<GooseState> | null
    if (!parsed || parsed.v !== STATE_VERSION) return null
    const carried = parsed.carried
    if (!carried || typeof carried !== 'object' || Array.isArray(carried)) return null
    return { v: STATE_VERSION, carried: { ...carried } }
  } catch {
    return null
  }
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Row[]
  return new Set(rows.map((row) => String(row.name ?? '')).filter(Boolean))
}

const SESSION_MODEL = `CASE WHEN json_valid(s.model_config_json)
  THEN json_extract(s.model_config_json, '$.model_name') END`

function ledgerRows(
  db: DatabaseSync,
  sessionCols: Set<string>,
  lastId: number,
  agentId: AgentId,
  fallbackAt: number,
  signal: AbortSignal,
): { rows: UsageRow[]; maxId: number } {
  const ledgerCols = tableColumns(db, 'usage_ledger')
  const col = (name: string): string => (ledgerCols.has(name) ? `u.${name}` : `NULL AS ${name}`)
  const sessionModel = sessionCols.has('model_config_json') ? SESSION_MODEL : 'NULL'
  const statement = db.prepare(`
    SELECT u.id, u.session_id, ${col('created_timestamp')}, ${col('model')},
      ${col('input_tokens')}, ${col('output_tokens')},
      ${col('cache_read_tokens')}, ${col('cache_write_tokens')},
      ${col('cost')}, ${col('cost_source')},
      ${sessionCols.has('working_dir') ? 's.working_dir' : 'NULL'} AS working_dir,
      ${sessionModel} AS session_model
    FROM usage_ledger u
    LEFT JOIN sessions s ON s.id = u.session_id
    WHERE u.id > ?
    ORDER BY u.id ASC`)

  const rows: UsageRow[] = []
  let maxId = lastId
  for (const record of statement.iterate(lastId) as Iterable<Row>) {
    signal.throwIfAborted()
    const id = count(record.id)
    if (id > maxId) maxId = id
    if (record.cost_source === CARRIED_FORWARD) continue
    const sessionId = text(record.session_id)
    if (!sessionId) continue
    const total = count(record.input_tokens)
    const cacheRead = count(record.cache_read_tokens)
    const cacheWrite = count(record.cache_write_tokens)
    const input = Math.max(0, total - cacheRead - cacheWrite)
    const output = count(record.output_tokens)
    if (input + output + cacheRead + cacheWrite === 0) continue
    const cost = num(record.cost)
    const row: UsageRow = {
      key: `goose:${sessionId}:${id}`,
      source: 'log',
      agentId,
      sessionId,
      project: text(record.working_dir),
      model: normalizeModel(text(record.model) ?? text(record.session_model)),
      at: timeOf(record.created_timestamp) ?? fallbackAt,
      input,
      output,
      reasoning: null,
      cacheRead,
      cacheWrite,
      cacheWrite1h: 0,
      turn: 0,
    }
    // An estimate is Goose's own price table; only what the provider reported is taken as cost.
    if (record.cost_source === 'provider_reported' && cost !== null && cost >= 0) row.cost = cost
    rows.push(row)
  }
  return { rows, maxId }
}

/** Each session's usage its ledger does not hold: what it counted before the ledger existed. */
function carriedRows(
  db: DatabaseSync,
  sessionCols: Set<string>,
  hasLedger: boolean,
  state: GooseState,
  agentId: AgentId,
  fallbackAt: number,
  signal: AbortSignal,
): { rows: UsageRow[]; carried: Record<string, string> } {
  const accumulated = ['input', 'output', 'cache_read', 'cache_write'] as const
  if (!accumulated.some((name) => sessionCols.has(`accumulated_${name}_tokens`))) {
    return { rows: [], carried: {} }
  }
  const acc = (name: string): string =>
    sessionCols.has(`accumulated_${name}_tokens`)
      ? `COALESCE(s.accumulated_${name}_tokens, 0)`
      : '0'
  const ledger = hasLedger
    ? `LEFT JOIN (
        SELECT session_id,
          SUM(COALESCE(input_tokens, 0)) AS input,
          SUM(COALESCE(output_tokens, 0)) AS output,
          SUM(COALESCE(cache_read_tokens, 0)) AS cache_read,
          SUM(COALESCE(cache_write_tokens, 0)) AS cache_write
        FROM usage_ledger
        WHERE COALESCE(cost_source, '') != '${CARRIED_FORWARD}'
        GROUP BY session_id
      ) l ON l.session_id = s.id`
    : ''
  const used = (name: string): string => (hasLedger ? `COALESCE(l.${name}, 0)` : '0')
  const optional = (name: string): string => (sessionCols.has(name) ? `s.${name}` : 'NULL')
  const statement = db.prepare(`
    SELECT s.id,
      ${optional('working_dir')} AS working_dir,
      ${optional('created_at')} AS created_at,
      ${optional('updated_at')} AS updated_at,
      ${sessionCols.has('model_config_json') ? SESSION_MODEL : 'NULL'} AS session_model,
      MAX(${acc('input')} - ${used('input')}, 0) AS input,
      MAX(${acc('output')} - ${used('output')}, 0) AS output,
      MAX(${acc('cache_read')} - ${used('cache_read')}, 0) AS cache_read,
      MAX(${acc('cache_write')} - ${used('cache_write')}, 0) AS cache_write
    FROM sessions s
    ${ledger}`)

  const rows: UsageRow[] = []
  const carried: Record<string, string> = {}
  for (const record of statement.iterate() as Iterable<Row>) {
    signal.throwIfAborted()
    const sessionId = text(record.id)
    if (!sessionId) continue
    const total = count(record.input)
    const output = count(record.output)
    const cacheRead = count(record.cache_read)
    const cacheWrite = count(record.cache_write)
    const signature = `${total},${output},${cacheRead},${cacheWrite}`
    const empty = total + output + cacheRead + cacheWrite === 0
    if (!empty) carried[sessionId] = signature
    const before = state.carried[sessionId]
    // An empty remainder is written only over one committed before, so the total stays right.
    if (before === signature || (empty && before === undefined)) continue
    rows.push({
      key: `goose:${sessionId}:carried`,
      source: 'log',
      agentId,
      sessionId,
      project: text(record.working_dir),
      model: normalizeModel(text(record.session_model)),
      at: timeOf(record.created_at) ?? timeOf(record.updated_at) ?? fallbackAt,
      input: Math.max(0, total - cacheRead - cacheWrite),
      output,
      reasoning: null,
      cacheRead,
      cacheWrite,
      cacheWrite1h: 0,
      turn: 0,
    })
  }
  return { rows, carried }
}

function readDatabase(
  file: string,
  agentId: AgentId,
  change: Change,
  cursor: FileCursor | null,
  cursorId: string,
  context: ScanContext,
): void {
  const db = new DatabaseSync(file, { readOnly: true, timeout: BUSY_TIMEOUT_MS })
  try {
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Row[]).map(
        (row) => String(row.name ?? ''),
      ),
    )
    if (!tables.has('sessions')) return
    const sessionCols = tableColumns(db, 'sessions')
    const hasLedger = tables.has('usage_ledger')
    const fallbackAt = Number(change.mtimeNs / 1_000_000n)

    let state = restoreState(cursor)
    let lastId = state ? (cursor?.offset ?? 0) : 0
    if (hasLedger && lastId > 0) {
      // A database recreated under the same path starts its ids again.
      const top = count((db.prepare('SELECT MAX(id) AS top FROM usage_ledger').get() as Row).top)
      if (top < lastId) {
        lastId = 0
        state = null
      }
    }
    state ??= { v: STATE_VERSION, carried: {} }

    const ledger = hasLedger
      ? ledgerRows(db, sessionCols, lastId, agentId, fallbackAt, context.signal)
      : { rows: [], maxId: 0 }
    const remainder = carriedRows(
      db,
      sessionCols,
      hasLedger,
      state,
      agentId,
      fallbackAt,
      context.signal,
    )
    const next: GooseState = { v: STATE_VERSION, carried: remainder.carried }

    context.commit([...ledger.rows, ...remainder.rows], {
      id: cursorId,
      agentId,
      size: change.size,
      mtimeNs: change.mtimeNs,
      offset: ledger.maxId,
      tail: null,
      state: JSON.stringify(next),
    })
  } finally {
    db.close()
  }
}

export function createGooseReader(agentId: AgentId = AGENT_ID): LogReader {
  const failed = new FailedReads()
  return {
    agentId,

    locations(env, home, platform = process.platform, extraPaths) {
      return databasePaths(env, home, platform, extraPaths)
    },

    forAgent: (id) => createGooseReader(id),

    async scan(context) {
      const files = databasePaths(context.env, context.home, context.platform, context.extraPaths)
      let foundAny = false
      const pending: {
        file: string
        change: Change
        cursor: FileCursor | null
        cursorId: string
      }[] = []

      for (const file of files) {
        const change = await changeOf(file)
        if (!change) continue
        foundAny = true
        const cursorId = cursorIdOf(agentId, file)
        const rawCursor = context.cursor(cursorId)
        const cursor = rawCursor && rawCursor.agentId === agentId ? rawCursor : null
        if (unchanged(cursor, change.size, change.mtimeNs)) continue
        if (failed.waits(file, change)) continue
        pending.push({ file, change, cursor, cursorId })
      }

      if (!foundAny) return false
      context.plan(
        pending.length,
        pending.reduce((sum, item) => sum + item.change.bytes, 0),
      )

      for (const item of pending) {
        context.signal.throwIfAborted()
        try {
          readDatabase(item.file, agentId, item.change, item.cursor, item.cursorId, context)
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

export const gooseReader: LogReader = createGooseReader()
