// MiniMax Code (mcode) local SQLite usage log reader:
// Scans `<MINIMAX_DATA_DIR|HOME/.minimax>/v2/sqlite/runtime-state.sqlite` read-only (SQLite + WAL),
// reading `local_runtime_token_usage` incrementally by monotonic `id` and joining
// `local_runtime_sessions` for workspace/project attribution.
// `input_tokens` is fresh input (cache excluded); `reasoning_tokens` is reported apart from `output_tokens`.

import { existsSync, type BigIntStats } from 'node:fs'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { configLocations } from '../../agent-details'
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

const AGENT_ID: AgentId = 'minimax'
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

export function minimaxDatabasePath(
  env: ScanContext['env'],
  home: string,
  platform: Platform = process.platform,
): string {
  const folder = configLocations(
    'minimax',
    (name) => getEnv(env, name, platform)?.trim(),
    home,
    platform,
  ).find((item) => item.id === 'folder')?.candidates[0]
  const p = pathModule(platform)
  return p.join(folder ?? p.join(home, '.minimax'), 'v2', 'sqlite', 'runtime-state.sqlite')
}

function resolveExtraDatabasePath(raw: string, home: string, platform: Platform): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const p = pathModule(platform)
  const resolved = p.resolve(home, trimmed)
  if (resolved.endsWith('.sqlite') || resolved.endsWith('.db')) return resolved
  const v2 = p.join(resolved, 'v2', 'sqlite', 'runtime-state.sqlite')
  if (existsSync(v2)) return v2
  const sqliteDir = p.join(resolved, 'sqlite', 'runtime-state.sqlite')
  if (existsSync(sqliteDir)) return sqliteDir
  return p.join(resolved, 'runtime-state.sqlite')
}

function databasePaths(
  env: ScanContext['env'],
  home: string,
  platform: Platform,
  extraPaths?: readonly string[],
): string[] {
  const list = [minimaxDatabasePath(env, home, platform)]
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

function text(value: SQLOutputValue | undefined): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function num(value: SQLOutputValue | undefined): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function count(value: SQLOutputValue | undefined): number {
  const n = num(value)
  return n !== null && n > 0 ? Math.trunc(n) : 0
}

function parseTimestamp(value: SQLOutputValue | undefined, fallbackAt: number): number {
  const n = num(value)
  if (n !== null && n > 0) return n < 1e12 ? Math.trunc(n * 1000) : Math.trunc(n)
  const raw = text(value)
  if (raw) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallbackAt
}

function cursorIdOf(agentId: AgentId, file: string): string {
  return agentId === AGENT_ID ? file : `${agentId}:${file}`
}

function stripCustomProviderPrefix(raw: string): string {
  const withoutCustom = raw.startsWith('custom_provider:')
    ? raw.slice('custom_provider:'.length)
    : raw
  const slash = withoutCustom.indexOf('/')
  return slash >= 0 ? withoutCustom.slice(slash + 1) : withoutCustom
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Row[]
  return new Set(rows.map((row) => String(row.name ?? '')).filter(Boolean))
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
      (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
          name?: unknown
        }[]
      ).map((row) => String(row.name ?? '')),
    )
    if (!tables.has('local_runtime_token_usage')) return

    const usageCols = tableColumns(db, 'local_runtime_token_usage')
    if (!usageCols.has('id')) return

    const sessionCols = tables.has('local_runtime_sessions')
      ? tableColumns(db, 'local_runtime_sessions')
      : new Set<string>()
    const hasSessionJoin = sessionCols.has('session_id')
    const hasProjectWorkspace = sessionCols.has('project_workspace_dir')
    const hasWorkspace = sessionCols.has('workspace_dir')

    const col = (name: string): string => (usageCols.has(name) ? `u.${name}` : `NULL AS ${name}`)
    const projectSelect =
      hasSessionJoin && hasProjectWorkspace && hasWorkspace
        ? 'COALESCE(s.project_workspace_dir, s.workspace_dir) AS project_dir'
        : hasSessionJoin && hasProjectWorkspace
          ? 's.project_workspace_dir AS project_dir'
          : hasSessionJoin && hasWorkspace
            ? 's.workspace_dir AS project_dir'
            : 'NULL AS project_dir'

    const query = `
      SELECT
        u.id,
        ${col('session_id')},
        ${col('model')},
        ${col('ts')},
        ${col('input_tokens')},
        ${col('output_tokens')},
        ${col('reasoning_tokens')},
        ${col('cache_read_tokens')},
        ${col('cache_write_tokens')},
        ${col('cost_usd')},
        ${projectSelect}
      FROM local_runtime_token_usage u
      ${hasSessionJoin ? 'LEFT JOIN local_runtime_sessions s ON s.session_id = u.session_id' : ''}
      WHERE u.id > ?
      ORDER BY u.id ASC`

    let lastId = cursor?.offset ?? 0
    if (lastId > 0) {
      // A database recreated under the same path starts its ids again.
      const top = db.prepare('SELECT MAX(id) AS top FROM local_runtime_token_usage').get() as Row
      if (count(top.top) < lastId) lastId = 0
    }
    const rows = db.prepare(query).all(lastId) as Row[]
    const fallbackAt = Number(change.mtimeNs / 1_000_000n)
    const usageRows: UsageRow[] = []
    let maxId = lastId

    for (const record of rows) {
      context.signal.throwIfAborted()
      const id = count(record.id)
      if (id > maxId) maxId = id
      const input = count(record.input_tokens)
      const output = count(record.output_tokens)
      const reasoning = count(record.reasoning_tokens)
      const cacheRead = count(record.cache_read_tokens)
      const cacheWrite = count(record.cache_write_tokens)
      if (input === 0 && output === 0 && reasoning === 0 && cacheRead === 0 && cacheWrite === 0) {
        continue
      }

      const sessionId = text(record.session_id)
      const rawModel = text(record.model)
      const model = rawModel ? normalizeModel(stripCustomProviderPrefix(rawModel)) : ''
      const rawCost = num(record.cost_usd)
      // Custom providers record 0.0 when pricing is unknown; fall back to Kettu's price table.
      const cost = rawCost !== null && rawCost > 0 ? rawCost : null

      usageRows.push({
        key: `minimax:${sessionId ?? 'unknown'}:${id}`,
        source: 'log',
        agentId,
        sessionId,
        project: text(record.project_dir),
        model,
        at: parseTimestamp(record.ts, fallbackAt),
        input,
        output,
        reasoning: reasoning > 0 ? reasoning : null,
        cacheRead,
        cacheWrite,
        cacheWrite1h: 0,
        turn: 0,
        cost,
      })
    }

    context.commit(usageRows, {
      id: cursorId,
      agentId,
      size: change.size,
      mtimeNs: change.mtimeNs,
      offset: maxId,
      tail: null,
      state: null,
    })
  } finally {
    db.close()
  }
}

export function createMinimaxReader(agentId: AgentId = AGENT_ID): LogReader {
  const failed = new FailedReads()
  return {
    agentId,

    locations(env, home, platform = process.platform, extraPaths) {
      return databasePaths(env, home, platform, extraPaths)
    },

    forAgent: (id) => createMinimaxReader(id),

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
        pending.push({ file, change, cursor, cursorId })
      }

      if (!foundAny) return false
      if (pending.length === 0) return true

      context.plan(
        pending.length,
        pending.reduce((sum, item) => sum + item.change.bytes, 0),
      )

      for (const item of pending) {
        context.signal.throwIfAborted()
        try {
          failed.recall(item.file, item.change)
          readDatabase(item.file, agentId, item.change, item.cursor, item.cursorId, context)
        } catch (error) {
          if (!context.signal.aborted) await failed.add(item.file, error, item.change)
          if (!isBusy(error)) throw error
          context.log('info', `${item.file} is busy; it is read again later`)
        } finally {
          context.done(item.change.bytes)
        }
      }
      return true
    },
  }
}

export const minimaxReader: LogReader = createMinimaxReader()
