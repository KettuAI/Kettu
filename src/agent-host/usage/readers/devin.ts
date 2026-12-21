// Devin CLI's usage from its local session store, `<data>/devin/cli` where `<data>` is %APPDATA% on
// Windows, else $XDG_DATA_HOME or ~/.local/share, and `$DEVIN_SESSIONS_DIR/cli` when that is set:
// `sessions.db` (SQLite, opened read-only: `sessions` and the `message_nodes` tree of
// `chat_message` JSON), and the folder store's `sessions/<id>/log.jsonl` with its `meta.json`.
// An assistant message carries its request in `metadata`: `request_id`, `generation_model` (the
// variant id, effort and all), `created_at` and `metrics` (`input_tokens` without the cache,
// `output_tokens`, `cache_read_tokens`, `cache_creation_tokens`). Devin writes a reply as more
// than one node, and a session may sit in both stores, so a request is keyed by its id alone.
// Ported from Magpie, https://github.com/yetone/magpie/blob/d6f224b/internal/sessions/calls_devin.go
// Copyright (c) 2026 yetone. MIT License.

import { existsSync, type BigIntStats, type Dirent } from 'node:fs'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { getEnv } from '../../find-command'
import { eachLine, openLog, resumeOffset, tailHash, unchanged } from '../lines'
import {
  normalizeModel,
  type FileCursor,
  type LogReader,
  type ScanContext,
  type UsageRow,
} from '../model'

const AGENT_ID: AgentId = 'devin'
const STATE_VERSION = 1
const DATABASE = 'sessions.db'
const LOG = 'log.jsonl'
/** Lines without it carry no request. */
const NEEDLE = '"request_id"'
const BUSY_TIMEOUT_MS = 1000
// SQLite's primary result codes, the low byte of node:sqlite's `errcode`.
const SQLITE_BUSY = 5
const SQLITE_LOCKED = 6
/** The effort words a variant id ends in, and the tiers that may follow one. */
const LEVELS = ['none', 'xhigh', 'minimal', 'min', 'low', 'medium', 'high', 'max']
const TIERS = ['fast', 'priority']

type JsonRecord = Record<string, unknown>
type SqlRow = Record<string, SQLOutputValue>

type Target =
  { kind: 'root'; path: string } | { kind: 'db'; path: string } | { kind: 'log'; path: string }

/** A request's fields, as either store gives them. */
interface Call {
  requestId: unknown
  model: unknown
  createdAt: unknown
  input: unknown
  output: unknown
  cacheRead: unknown
  cacheWrite: unknown
}

interface Change {
  size: number
  mtimeNs: bigint
  bytes: number
}

interface PendingDb {
  kind: 'db'
  file: string
  change: Change
  cursor: FileCursor | null
  cursorId: string
}

interface PendingLog {
  kind: 'log'
  file: string
  change: Change
  cursor: FileCursor | null
  cursorId: string
}

/** What a database's cursor keeps: each session's message count, last row and activity. */
interface DbState {
  v: typeof STATE_VERSION
  sessions: Record<string, string>
}

function pathApi(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function isBusy(error: unknown): boolean {
  const errcode = (error as { errcode?: unknown } | null)?.errcode
  if (typeof errcode !== 'number') return false
  const code = errcode & 0xff
  return code === SQLITE_BUSY || code === SQLITE_LOCKED
}

function asObject(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : null
}

function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function num(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'bigint') return Number(value)
  return null
}

function count(value: unknown): number {
  const n = num(value)
  return n !== null && n > 0 ? Math.trunc(n) : 0
}

/** Seconds or milliseconds since the epoch, as ms; null for anything else. */
function epochMs(value: unknown): number | null {
  const n = num(value)
  if (n === null || n <= 0) return null
  return n < 1e12 ? Math.trunc(n * 1000) : Math.trunc(n)
}

function cursorIdOf(agentId: AgentId, file: string): string {
  return agentId === AGENT_ID ? file : `${agentId}:${file}`
}

function endsWithWord(id: string, word: string): boolean {
  const low = id.toLowerCase()
  return low.endsWith(`-${word}`) || low.endsWith(`_${word}`)
}

function withoutLevel(id: string): string | null {
  for (const word of LEVELS) {
    if (endsWithWord(id, word)) return id.slice(0, -(word.length + 1))
  }
  return null
}

/**
 * The model a Devin variant id runs, without the effort it runs at: `swe-2-high` is `swe-2`,
 * `claude-opus-5-5-high-fast` is `claude-opus-5-5-fast`; an id naming no effort (`swe-1-6-fast`)
 * is itself.
 */
export function devinModelName(id: string): string {
  for (const tier of TIERS) {
    if (!endsWithWord(id, tier)) continue
    const rest = id.slice(0, -(tier.length + 1))
    const base = withoutLevel(rest)
    if (base !== null) return base + id.slice(rest.length)
  }
  return withoutLevel(id) ?? id
}

/** The folders Devin's CLI may keep its sessions in, its own variable's first. */
export function devinSessionFolders(
  env: ScanContext['env'],
  home: string,
  platform: Platform = process.platform,
): string[] {
  const p = pathApi(platform)
  const variable = (name: string): string | null => {
    const value = getEnv(env, name, platform)?.trim()
    return value ? p.resolve(home, value) : null
  }
  const out: string[] = []
  const moved = variable('DEVIN_SESSIONS_DIR')
  if (moved) out.push(p.join(moved, 'cli'))
  const data =
    (platform === 'win32' ? variable('APPDATA') : null) ??
    variable('XDG_DATA_HOME') ??
    p.join(home, '.local', 'share')
  const own = p.join(data, 'devin', 'cli')
  if (!out.includes(own)) out.push(own)
  return out
}

function resolveExtraTarget(raw: string, home: string, platform: Platform): Target | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const p = pathApi(platform)
  const resolved = p.resolve(home, trimmed)
  if (resolved.endsWith('.db')) return { kind: 'db', path: resolved }
  if (resolved.endsWith('.jsonl')) return { kind: 'log', path: resolved }
  if (p.basename(resolved) === 'cli') return { kind: 'root', path: resolved }
  const cli = p.join(resolved, 'cli')
  if (existsSync(cli)) return { kind: 'root', path: cli }
  const nested = p.join(resolved, 'devin', 'cli')
  if (existsSync(nested)) return { kind: 'root', path: nested }
  if (existsSync(p.join(resolved, LOG))) return { kind: 'log', path: p.join(resolved, LOG) }
  if (p.basename(resolved) === 'sessions' && !existsSync(p.join(resolved, DATABASE))) {
    return { kind: 'root', path: p.dirname(resolved) }
  }
  return { kind: 'root', path: resolved }
}

function devinTargets(
  env: ScanContext['env'],
  home: string,
  platform: Platform,
  extraPaths?: readonly string[],
): Target[] {
  const targets = devinSessionFolders(env, home, platform).map((folder): Target => ({
    kind: 'root',
    path: folder,
  }))
  const keyOf = (value: string): string => (platform === 'win32' ? value.toLowerCase() : value)
  const seen = new Set(targets.map((target) => keyOf(target.path)))
  for (const extra of extraPaths ?? []) {
    const target = resolveExtraTarget(extra, home, platform)
    if (!target || seen.has(keyOf(target.path))) continue
    seen.add(keyOf(target.path))
    targets.push(target)
  }
  return targets
}

async function statOf(file: string): Promise<BigIntStats | null> {
  try {
    return await stat(file, { bigint: true })
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
}

/** A database's change mark: its write-ahead log's when that is newer. */
async function databaseChange(file: string): Promise<Change | null> {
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

/** A folder's database and session logs; null when the folder is not there. */
async function listRoot(
  dir: string,
  log: ScanContext['log'],
): Promise<{ db: string; logs: string[] } | null> {
  const info = await statOf(dir).catch((error: Error) => {
    log('warn', `Could not check ${dir}: ${error.message}`)
    return null
  })
  if (!info?.isDirectory()) return null
  const logs: string[] = []
  const sessions = path.join(dir, 'sessions')
  let entries: Dirent[] = []
  try {
    entries = await readdir(sessions, { withFileTypes: true })
  } catch (error) {
    if (!isMissing(error)) log('warn', `Could not list ${sessions}: ${(error as Error).message}`)
  }
  for (const entry of entries) {
    if (entry.isDirectory() || entry.isSymbolicLink()) {
      logs.push(path.join(sessions, entry.name, LOG))
    }
  }
  return { db: path.join(dir, DATABASE), logs }
}

function callRow(
  call: Call,
  sessionId: string,
  project: string | null,
  fallbackAt: number,
  agentId: AgentId,
): UsageRow | null {
  const requestId = nonEmpty(call.requestId)
  if (!requestId) return null
  const input = count(call.input)
  const output = count(call.output)
  const cacheRead = count(call.cacheRead)
  const cacheWrite = count(call.cacheWrite)
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return null
  const parsedAt = typeof call.createdAt === 'string' ? Date.parse(call.createdAt) : NaN
  const rawModel = nonEmpty(call.model)
  return {
    key: `devin:${requestId}`,
    source: 'log',
    agentId,
    sessionId,
    project,
    model: rawModel ? normalizeModel(devinModelName(rawModel)) : '',
    at: Number.isFinite(parsedAt) ? parsedAt : fallbackAt,
    input,
    output,
    reasoning: null,
    cacheRead,
    cacheWrite,
    cacheWrite1h: 0,
    turn: 0,
  }
}

function restoreDbState(raw: string | null): DbState {
  const empty: DbState = { v: STATE_VERSION, sessions: {} }
  if (!raw) return empty
  try {
    const parsed = asObject(JSON.parse(raw))
    const sessions = asObject(parsed?.sessions)
    if (!parsed || parsed.v !== STATE_VERSION || !sessions) return empty
    const out: Record<string, string> = {}
    for (const [id, mark] of Object.entries(sessions)) {
      if (typeof mark === 'string') out[id] = mark
    }
    return { v: STATE_VERSION, sessions: out }
  } catch {
    return empty
  }
}

function columnsOf(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as SqlRow[]
  return new Set(rows.map((row) => String(row.name ?? '')).filter(Boolean))
}

/** Reads the sessions whose messages or activity changed since the cursor, each whole. */
function readDatabase(item: PendingDb, agentId: AgentId, context: ScanContext): void {
  const db = new DatabaseSync(item.file, { readOnly: true, timeout: BUSY_TIMEOUT_MS })
  try {
    const sessionCols = columnsOf(db, 'sessions')
    const nodeCols = columnsOf(db, 'message_nodes')
    const cursor: FileCursor = {
      id: item.cursorId,
      agentId,
      size: item.change.size,
      mtimeNs: item.change.mtimeNs,
      offset: 0,
      tail: null,
      state: null,
    }
    if (
      !sessionCols.has('id') ||
      !nodeCols.has('row_id') ||
      !nodeCols.has('session_id') ||
      !nodeCols.has('chat_message')
    ) {
      context.commit([], cursor)
      return
    }
    const optional = (name: string): string => (sessionCols.has(name) ? `s.${name}` : 'NULL')
    const sessions = db
      .prepare(
        `SELECT s.id AS id, ${optional('working_directory')} AS cwd,
          ${optional('last_activity_at')} AS last,
          COUNT(m.row_id) AS n, COALESCE(MAX(m.row_id), 0) AS top
        FROM sessions s LEFT JOIN message_nodes m ON m.session_id = s.id
        GROUP BY s.id`,
      )
      .all() as SqlRow[]
    const messages = db.prepare(
      `SELECT
        json_extract(chat_message, '$.metadata.request_id') AS request_id,
        json_extract(chat_message, '$.metadata.generation_model') AS model,
        json_extract(chat_message, '$.metadata.created_at') AS created_at,
        json_extract(chat_message, '$.metadata.metrics.input_tokens') AS input,
        json_extract(chat_message, '$.metadata.metrics.output_tokens') AS output,
        json_extract(chat_message, '$.metadata.metrics.cache_read_tokens') AS cache_read,
        json_extract(chat_message, '$.metadata.metrics.cache_creation_tokens') AS cache_write,
        ${nodeCols.has('created_at') ? 'created_at' : 'NULL'} AS node_at
      FROM message_nodes
      WHERE session_id = ?
        AND CASE WHEN json_valid(chat_message)
          THEN json_extract(chat_message, '$.role') = 'assistant' ELSE 0 END
      ORDER BY row_id`,
    )

    const previous = restoreDbState(item.cursor?.state ?? null)
    const next: DbState = { v: STATE_VERSION, sessions: {} }
    const fallbackAt = Number(item.change.mtimeNs / 1_000_000n)
    const rows: UsageRow[] = []
    const keys = new Set<string>()
    for (const session of sessions) {
      context.signal.throwIfAborted()
      const id = typeof session.id === 'string' && session.id !== '' ? session.id : null
      if (!id) continue
      const mark = `${count(session.n)}:${count(session.top)}:${count(session.last)}`
      next.sessions[id] = mark
      if (previous.sessions[id] === mark || count(session.n) === 0) continue
      const project = nonEmpty(session.cwd)
      const sessionAt = epochMs(session.last) ?? fallbackAt
      for (const message of messages.all(id) as SqlRow[]) {
        const row = callRow(
          {
            requestId: message.request_id,
            model: message.model,
            createdAt: message.created_at,
            input: message.input,
            output: message.output,
            cacheRead: message.cache_read,
            cacheWrite: message.cache_write,
          },
          id,
          project,
          epochMs(message.node_at) ?? sessionAt,
          agentId,
        )
        if (!row || keys.has(row.key)) continue
        keys.add(row.key)
        rows.push(row)
      }
    }
    context.commit(rows, { ...cursor, state: JSON.stringify(next) })
  } finally {
    db.close()
  }
}

async function readProject(log: string): Promise<string | null> {
  try {
    const meta = asObject(
      JSON.parse(await readFile(path.join(path.dirname(log), 'meta.json'), 'utf8')),
    )
    return nonEmpty(meta?.working_directory)
  } catch {
    return null
  }
}

async function readSessionLog(
  item: PendingLog,
  agentId: AgentId,
  signal: AbortSignal,
): Promise<{ rows: UsageRow[]; cursor: FileCursor }> {
  const sessionId = path.basename(path.dirname(item.file))
  const project = await readProject(item.file)
  const log = await openLog(item.file)
  const start = await resumeOffset(log.source, item.cursor)
  const fallbackAt = Number(log.mtimeNs / 1_000_000n)
  const rows: UsageRow[] = []
  const keys = new Set<string>()

  const offset = await eachLine(
    log.source,
    start,
    (text) => {
      let line: JsonRecord | null
      try {
        line = asObject(JSON.parse(text))
      } catch {
        return
      }
      if (line?.kind !== 'node') return
      const message = asObject(asObject(line.node)?.message)
      if (message?.role !== 'assistant') return
      const metadata = asObject(message.metadata)
      const metrics = asObject(metadata?.metrics)
      if (!metadata || !metrics) return
      const row = callRow(
        {
          requestId: metadata.request_id,
          model: metadata.generation_model,
          createdAt: metadata.created_at,
          input: metrics.input_tokens,
          output: metrics.output_tokens,
          cacheRead: metrics.cache_read_tokens,
          cacheWrite: metrics.cache_creation_tokens,
        },
        sessionId,
        project,
        epochMs(line.at) ?? fallbackAt,
        agentId,
      )
      if (!row || keys.has(row.key)) return
      keys.add(row.key)
      rows.push(row)
    },
    { contains: NEEDLE, signal },
  )

  return {
    rows,
    cursor: {
      id: item.cursorId,
      agentId,
      size: log.size,
      mtimeNs: log.mtimeNs,
      offset,
      tail: await tailHash(log.source, offset),
      state: null,
    },
  }
}

export function createDevinReader(agentId: AgentId = AGENT_ID): LogReader {
  return {
    agentId,

    locations(env, home, platform = process.platform, extraPaths) {
      return devinTargets(env, home, platform, extraPaths).map((target) => target.path)
    },

    forAgent: (id) => createDevinReader(id),

    async scan(context) {
      const targets = devinTargets(context.env, context.home, context.platform, context.extraPaths)
      let found = false
      const dbs: string[] = []
      const logs: string[] = []
      for (const target of targets) {
        context.signal.throwIfAborted()
        if (target.kind === 'root') {
          const listed = await listRoot(target.path, context.log)
          if (!listed) continue
          found = true
          dbs.push(listed.db)
          logs.push(...listed.logs)
        } else {
          const info = await statOf(target.path).catch(() => null)
          if (!info?.isFile()) continue
          found = true
          if (target.kind === 'db') dbs.push(target.path)
          else logs.push(target.path)
        }
      }
      if (!found) return false

      const keyOf = (file: string): string =>
        context.platform === 'win32' ? file.toLowerCase() : file
      const seen = new Set<string>()
      const unique = async (file: string): Promise<boolean> => {
        const real = await realpath(file).catch(() => path.resolve(file))
        if (seen.has(keyOf(real))) return false
        seen.add(keyOf(real))
        return true
      }
      const cursorFor = (file: string): { cursorId: string; cursor: FileCursor | null } => {
        const cursorId = cursorIdOf(agentId, file)
        const raw = context.cursor(cursorId)
        return { cursorId, cursor: raw && raw.agentId === agentId ? raw : null }
      }

      const pending: (PendingDb | PendingLog)[] = []
      for (const file of dbs) {
        let change: Change | null
        try {
          change = await databaseChange(file)
        } catch (error) {
          context.log('warn', `Could not check ${file}: ${(error as Error).message}`)
          continue
        }
        if (!change || !(await unique(file))) continue
        const { cursorId, cursor } = cursorFor(file)
        if (unchanged(cursor, change.size, change.mtimeNs)) continue
        pending.push({ kind: 'db', file, change, cursor, cursorId })
      }
      for (const file of logs) {
        let info: BigIntStats | null
        try {
          info = await statOf(file)
        } catch (error) {
          context.log('warn', `Could not check ${file}: ${(error as Error).message}`)
          continue
        }
        if (!info?.isFile() || !(await unique(file))) continue
        const size = Number(info.size)
        const { cursorId, cursor } = cursorFor(file)
        if (unchanged(cursor, size, info.mtimeNs)) continue
        const bytes = cursor && cursor.offset <= size ? size - cursor.offset : size
        pending.push({
          kind: 'log',
          file,
          change: { size, mtimeNs: info.mtimeNs, bytes },
          cursor,
          cursorId,
        })
      }

      context.plan(
        pending.length,
        pending.reduce((sum, item) => sum + item.change.bytes, 0),
      )

      for (const item of pending) {
        context.signal.throwIfAborted()
        try {
          if (item.kind === 'db') {
            readDatabase(item, agentId, context)
          } else {
            const read = await readSessionLog(item, agentId, context.signal)
            context.commit(read.rows, read.cursor)
          }
        } catch (error) {
          if (context.signal.aborted) throw error
          if (isBusy(error)) {
            context.log('info', `${item.file} is busy; it is read again at the next scan`)
          } else {
            context.log('warn', `Could not read ${item.file}: ${(error as Error).message}`)
          }
        }
        context.done(item.change.bytes)
      }

      return true
    },
  }
}

export const devinReader: LogReader = createDevinReader()
