// Hermes Agent's usage from its SQLite stores, `<HERMES_HOME>/state.db` and each named profile's
// `<HERMES_HOME>/profiles/<name>/state.db`, opened read-only while Hermes may be writing them.
// Hermes keeps running totals, not per-request records: `session_model_usage` per session, model,
// billing route and task (auxiliary calls included), and the `sessions` row's own counters. Each
// becomes one row rewritten as it grows; a session's counters beyond its per-model rows (sessions
// from before that table, or gateway totals) become one more row, as Hermes's insights reconcile
// them. Hermes stores input apart from cache reads and writes, and reasoning inside output.

import { createHash } from 'node:crypto'
import type { BigIntStats, Dirent } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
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

const AGENT_ID: AgentId = 'hermes'
const BUSY_TIMEOUT_MS = 1000
const SQLITE_BUSY = 5
const SQLITE_LOCKED = 6
const STATE_VERSION = 1
const DB_NAME = 'state.db'
const PROFILES = 'profiles'
/** Marks a session whose leftover row was committed non-empty, so an empty one overwrites it. */
const LEFTOVER_MARK = '+'

type Row = Record<string, SQLOutputValue>

interface Change {
  size: number
  mtimeNs: bigint
  bytes: number
}

interface HermesState {
  v: typeof STATE_VERSION
  /** Per session, a digest of the counters last committed, then LEFTOVER_MARK when it applies. */
  sessions: Record<string, string>
}

interface Counts {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  actualCost: number
}

interface Session extends Counts {
  id: string
  cwd: string | null
  model: string | null
  startedAt: number | null
  costStatus: string | null
  usage: ModelUsage[]
}

interface ModelUsage extends Counts {
  route: string
  model: string | null
  firstSeen: number | null
  costStatus: string | null
}

function pathModule(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

/** The Hermes homes Kettu knows: `HERMES_HOME`, else `~/.hermes` (and `%LOCALAPPDATA%\hermes`). */
export function hermesHomes(
  env: ScanContext['env'],
  home: string,
  platform: Platform = process.platform,
): string[] {
  const folder = configLocations(
    'hermes',
    (name) => getEnv(env, name, platform)?.trim(),
    home,
    platform,
  ).find((item) => item.id === 'folder')?.candidates
  return folder && folder.length > 0 ? folder : [pathModule(platform).join(home, '.hermes')]
}

/** A configured extra path: a database file, or a Hermes home holding one and its profiles. */
function homesAndFiles(
  env: ScanContext['env'],
  home: string,
  platform: Platform,
  extraPaths?: readonly string[],
): { homes: string[]; files: string[] } {
  const p = pathModule(platform)
  const homes = [...hermesHomes(env, home, platform)]
  const files: string[] = []
  for (const extra of extraPaths ?? []) {
    const trimmed = extra.trim()
    if (!trimmed) continue
    const resolved = p.resolve(home, trimmed)
    if (resolved.endsWith('.db') || resolved.endsWith('.sqlite')) files.push(resolved)
    else homes.push(resolved)
  }
  return { homes, files }
}

function keyOf(file: string, platform: Platform): string {
  return platform === 'win32' ? file.toLowerCase() : file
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

async function profileDatabases(
  hermesHome: string,
  platform: Platform,
  log: ScanContext['log'],
): Promise<string[]> {
  const p = pathModule(platform)
  const folder = p.join(hermesHome, PROFILES)
  let entries: Dirent[]
  try {
    entries = await readdir(folder, { withFileTypes: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      log('warn', `Could not list ${folder}: ${(error as Error).message}`)
    }
    return []
  }
  return entries
    .filter(
      (entry) => !entry.name.startsWith('.') && (entry.isDirectory() || entry.isSymbolicLink()),
    )
    .map((entry) => p.join(folder, entry.name, DB_NAME))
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

function money(value: SQLOutputValue | undefined): number {
  const n = num(value)
  return n !== null && n > 0 ? n : 0
}

/** Hermes stores times as float seconds since the epoch. */
function msOf(value: SQLOutputValue | undefined): number | null {
  const n = num(value)
  if (n === null || n <= 0) return null
  return n < 1e12 ? Math.trunc(n * 1000) : Math.trunc(n)
}

/** Hermes writes `unknown` for a call whose model it was not told. */
function modelOf(raw: string | null): string {
  return raw && raw.toLowerCase() !== 'unknown' ? normalizeModel(raw) : ''
}

function cursorIdOf(agentId: AgentId, file: string): string {
  return agentId === AGENT_ID ? file : `${agentId}:${file}`
}

function restoreState(cursor: FileCursor | null): HermesState {
  if (cursor?.state) {
    try {
      const parsed = JSON.parse(cursor.state) as Partial<HermesState> | null
      const sessions = parsed?.sessions
      if (
        parsed?.v === STATE_VERSION &&
        sessions &&
        typeof sessions === 'object' &&
        !Array.isArray(sessions)
      ) {
        return { v: STATE_VERSION, sessions: { ...sessions } }
      }
    } catch {
      // A state this version cannot read reads every session again.
    }
  }
  return { v: STATE_VERSION, sessions: {} }
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Row[]
  return new Set(rows.map((row) => String(row.name ?? '')).filter(Boolean))
}

function countsOf(record: Row): Counts {
  return {
    input: count(record.input_tokens),
    output: count(record.output_tokens),
    cacheRead: count(record.cache_read_tokens),
    cacheWrite: count(record.cache_write_tokens),
    actualCost: money(record.actual_cost_usd),
  }
}

function loadSessions(db: DatabaseSync, tables: Set<string>, signal: AbortSignal): Session[] {
  const sessionCols = tableColumns(db, 'sessions')
  const col = (name: string): string => (sessionCols.has(name) ? name : `NULL AS ${name}`)
  const sessions = new Map<string, Session>()
  const query = db.prepare(`
    SELECT id, ${col('cwd')}, ${col('model')}, ${col('started_at')},
      ${col('input_tokens')}, ${col('output_tokens')},
      ${col('cache_read_tokens')}, ${col('cache_write_tokens')},
      ${col('actual_cost_usd')}, ${col('cost_status')}
    FROM sessions`)
  for (const record of query.iterate() as Iterable<Row>) {
    signal.throwIfAborted()
    const id = text(record.id)
    if (!id) continue
    sessions.set(id, {
      id,
      cwd: text(record.cwd),
      model: text(record.model),
      startedAt: msOf(record.started_at),
      costStatus: text(record.cost_status),
      usage: [],
      ...countsOf(record),
    })
  }

  if (tables.has('session_model_usage')) {
    const usageCols = tableColumns(db, 'session_model_usage')
    const route = (name: string): string => (usageCols.has(name) ? `COALESCE(${name}, '')` : `''`)
    const ucol = (name: string): string => (usageCols.has(name) ? name : `NULL AS ${name}`)
    const usage = db.prepare(`
      SELECT session_id, ${ucol('model')},
        ${route('billing_provider')} AS provider, ${route('billing_base_url')} AS base_url,
        ${route('billing_mode')} AS mode, ${route('task')} AS task,
        ${ucol('input_tokens')}, ${ucol('output_tokens')},
        ${ucol('cache_read_tokens')}, ${ucol('cache_write_tokens')},
        ${ucol('actual_cost_usd')}, ${ucol('cost_status')}, ${ucol('first_seen')}
      FROM session_model_usage`)
    for (const record of usage.iterate() as Iterable<Row>) {
      signal.throwIfAborted()
      const session = sessions.get(text(record.session_id) ?? '')
      if (!session) continue
      const model = typeof record.model === 'string' ? record.model : ''
      session.usage.push({
        route: [model, record.provider, record.base_url, record.mode, record.task].join('|'),
        model: text(record.model),
        firstSeen: msOf(record.first_seen),
        costStatus: text(record.cost_status),
        ...countsOf(record),
      })
    }
  }
  return [...sessions.values()]
}

function digestOf(session: Session): string {
  const parts = [session.id, session.cwd ?? '', session.model ?? '', String(session.startedAt)]
  const counts = (item: Counts): string =>
    `${item.input},${item.output},${item.cacheRead},${item.cacheWrite},${item.actualCost}`
  parts.push(counts(session), session.costStatus ?? '')
  for (const item of [...session.usage].sort((a, b) => (a.route < b.route ? -1 : 1))) {
    parts.push(item.route, counts(item), item.costStatus ?? '', String(item.firstSeen))
  }
  return createHash('sha1').update(parts.join('\n')).digest('hex').slice(0, 16)
}

function rowOf(
  key: string,
  session: Session,
  agentId: AgentId,
  model: string,
  at: number,
  counts: Counts,
  costStatus: string | null,
): UsageRow {
  const row: UsageRow = {
    key,
    source: 'log',
    agentId,
    sessionId: session.id,
    project: session.cwd,
    model,
    at,
    input: counts.input,
    output: counts.output,
    reasoning: null,
    cacheRead: counts.cacheRead,
    cacheWrite: counts.cacheWrite,
    cacheWrite1h: 0,
    turn: 0,
  }
  // Only a cost the provider reported; Hermes's own estimates are left to Kettu's price list.
  if (costStatus === 'actual' && counts.actualCost > 0) row.cost = counts.actualCost
  return row
}

const isEmpty = (counts: Counts): boolean =>
  counts.input + counts.output + counts.cacheRead + counts.cacheWrite === 0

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
    const before = restoreState(cursor)
    const next: HermesState = { v: STATE_VERSION, sessions: {} }
    const fallbackAt = Number(change.mtimeNs / 1_000_000n)
    const rows: UsageRow[] = []

    for (const session of loadSessions(db, tables, context.signal)) {
      context.signal.throwIfAborted()
      const at = session.startedAt ?? fallbackAt
      const recorded: Counts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, actualCost: 0 }
      for (const item of session.usage) {
        recorded.input += item.input
        recorded.output += item.output
        recorded.cacheRead += item.cacheRead
        recorded.cacheWrite += item.cacheWrite
        recorded.actualCost += item.actualCost
      }
      const leftover: Counts = {
        input: Math.max(0, session.input - recorded.input),
        output: Math.max(0, session.output - recorded.output),
        cacheRead: Math.max(0, session.cacheRead - recorded.cacheRead),
        cacheWrite: Math.max(0, session.cacheWrite - recorded.cacheWrite),
        actualCost: Math.max(0, session.actualCost - recorded.actualCost),
      }
      const digest = digestOf(session) + (isEmpty(leftover) ? '' : LEFTOVER_MARK)
      next.sessions[session.id] = digest
      const previous = before.sessions[session.id]
      if (previous === digest) continue

      for (const item of session.usage) {
        if (isEmpty(item)) continue
        rows.push(
          rowOf(
            `hermes:${session.id}:${item.route}`,
            session,
            agentId,
            modelOf(item.model),
            item.firstSeen ?? at,
            item,
            item.costStatus,
          ),
        )
      }
      // An empty leftover is written only over one committed before, so the total stays right.
      if (!isEmpty(leftover) || previous?.endsWith(LEFTOVER_MARK)) {
        rows.push(
          rowOf(
            `hermes:${session.id}:session`,
            session,
            agentId,
            modelOf(session.model),
            at,
            leftover,
            session.costStatus,
          ),
        )
      }
    }

    context.commit(rows, {
      id: cursorId,
      agentId,
      size: change.size,
      mtimeNs: change.mtimeNs,
      offset: 0,
      tail: null,
      state: JSON.stringify(next),
    })
  } finally {
    db.close()
  }
}

export function createHermesReader(agentId: AgentId = AGENT_ID): LogReader {
  const failed = new FailedReads()
  return {
    agentId,

    locations(env, home, platform = process.platform, extraPaths) {
      const p = pathModule(platform)
      const { homes, files } = homesAndFiles(env, home, platform, extraPaths)
      return [
        ...homes.flatMap((folder) => [p.join(folder, DB_NAME), p.join(folder, PROFILES)]),
        ...files,
      ]
    },

    forAgent: (id) => createHermesReader(id),

    async scan(context) {
      const { platform } = context
      const p = pathModule(platform)
      const { homes, files } = homesAndFiles(
        context.env,
        context.home,
        platform,
        context.extraPaths,
      )
      const candidates: string[] = []
      for (const folder of homes) {
        candidates.push(p.join(folder, DB_NAME))
        candidates.push(...(await profileDatabases(folder, platform, context.log)))
      }
      candidates.push(...files)

      const seen = new Set<string>()
      let foundAny = false
      const pending: {
        file: string
        change: Change
        cursor: FileCursor | null
        cursorId: string
      }[] = []
      for (const file of candidates) {
        const key = keyOf(file, platform)
        if (seen.has(key)) continue
        seen.add(key)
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

export const hermesReader: LogReader = createHermesReader()
