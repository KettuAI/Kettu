// Devin CLI's usage. Devin keeps every session in one SQLite database, `devin/cli/sessions.db` in
// the user's data folder: a `sessions` row each (working_directory, model, last_activity_at in
// seconds), and a `message_nodes` row per message whose `chat_message` is JSON. An assistant
// message holds its request under `metadata`: `request_id`, `generation_model`, `created_at` and
// `metrics`, where `context_input_tokens` = `input_tokens` + `cache_read_tokens`, so input is
// already without the cache. The same message is stored again under another node each time the
// conversation is rebuilt, so a request is one row by its id.

import { stat } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { getEnv } from '../../find-command'
import { FailedReads } from '../failed-reads'
import { unchanged } from '../lines'
import { normalizeModel, type LogReader, type ScanContext, type UsageRow } from '../model'

const AGENT_ID: AgentId = 'devin'
const DATABASE = 'sessions.db'
const BUSY_TIMEOUT_MS = 1000
/** SQLite's SQLITE_BUSY and SQLITE_LOCKED, the low byte of node:sqlite's `errcode`. */
const BUSY_CODES = new Set([5, 6])

// Only these fields leave SQLite, never what a message says.
const REQUESTS = `
  SELECT s.id AS session, s.working_directory AS project, s.model AS session_model,
    n.created_at AS node_at,
    json_extract(n.chat_message, '$.message_id') AS message,
    json_extract(n.chat_message, '$.metadata.request_id') AS request,
    json_extract(n.chat_message, '$.metadata.generation_model') AS model,
    json_extract(n.chat_message, '$.metadata.created_at') AS at,
    json_extract(n.chat_message, '$.metadata.metrics.input_tokens') AS input,
    json_extract(n.chat_message, '$.metadata.metrics.output_tokens') AS output,
    json_extract(n.chat_message, '$.metadata.metrics.cache_read_tokens') AS cache_read,
    json_extract(n.chat_message, '$.metadata.metrics.cache_creation_tokens') AS cache_write
  FROM sessions s JOIN message_nodes n ON n.session_id = s.id
  WHERE s.last_activity_at >= ? AND json_valid(n.chat_message)
    AND json_type(n.chat_message, '$.metadata.metrics') = 'object'
  ORDER BY n.row_id`

type Row = Record<string, SQLOutputValue>

function databases(
  env: ScanContext['env'],
  home: string,
  platform: Platform,
  extraPaths: readonly string[] = [],
): string[] {
  const p = platform === 'win32' ? path.win32 : path.posix
  const variable = (name: string): string | undefined =>
    getEnv(env, name, platform)?.trim() || undefined
  const data =
    platform === 'win32'
      ? (variable('APPDATA') ?? p.join(home, 'AppData', 'Roaming'))
      : (variable('XDG_DATA_HOME') ?? p.join(home, '.local', 'share'))
  const files = [p.join(p.resolve(home, data), 'devin', 'cli', DATABASE)]
  for (const extra of extraPaths) {
    if (!extra.trim()) continue
    const resolved = p.resolve(home, extra.trim())
    files.push(resolved.endsWith('.db') ? resolved : p.join(resolved, DATABASE))
  }
  return [...new Set(files)]
}

/** The database's latest write, which lands in the WAL first; null when there is no database. */
async function lastWrite(
  file: string,
): Promise<{ size: number; mtimeNs: bigint; bytes: number } | null> {
  const [db, wal] = await Promise.all(
    [file, `${file}-wal`].map((name) =>
      stat(name, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
        throw error
      }),
    ),
  )
  if (!db?.isFile()) return null
  const latest = wal && wal.size > 0n && wal.mtimeNs > db.mtimeNs ? wal : db
  return {
    size: Number(latest.size),
    mtimeNs: latest.mtimeNs,
    bytes: Number(db.size + (wal?.size ?? 0n)),
  }
}

function tokens(value: SQLOutputValue | undefined): number {
  return typeof value === 'number' && value > 0 ? Math.trunc(value) : 0
}

function text(value: SQLOutputValue | undefined): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

/** Devin names a model with its effort, as in `swe-2-flash-medium`. */
function modelOf(name: string | null): string {
  return normalizeModel(name).replace(/-(?:minimal|low|medium|high|xhigh|max)$/, '')
}

function rowOf(record: Row, agentId: AgentId): UsageRow | null {
  const id = text(record.request) ?? text(record.message)
  if (!id) return null
  const at = Date.parse(text(record.at) ?? '')
  const row: UsageRow = {
    key: `devin:${id}`,
    source: 'log',
    agentId,
    sessionId: text(record.session),
    project: text(record.project),
    model: modelOf(text(record.model) ?? text(record.session_model)),
    at: Number.isFinite(at) ? at : tokens(record.node_at) * 1000,
    input: tokens(record.input),
    output: tokens(record.output),
    reasoning: null,
    cacheRead: tokens(record.cache_read),
    cacheWrite: tokens(record.cache_write),
    cacheWrite1h: 0,
    turn: 0,
  }
  return row.input + row.output + row.cacheRead + row.cacheWrite > 0 ? row : null
}

/** The requests of the sessions active since `since`, and the latest activity seen. */
function readRequests(
  file: string,
  since: number,
  agentId: AgentId,
): { rows: UsageRow[]; latest: number } {
  const db = new DatabaseSync(file, { readOnly: true, timeout: BUSY_TIMEOUT_MS })
  try {
    const known = db
      .prepare(
        `SELECT COUNT(*) AS n FROM sqlite_master
         WHERE type = 'table' AND name IN ('sessions', 'message_nodes')`,
      )
      .get()
    if (known?.n !== 2) return { rows: [], latest: 0 }
    const latest = tokens(db.prepare('SELECT MAX(last_activity_at) AS at FROM sessions').get()?.at)
    // Activity that went back means another database took the file's place.
    const from = latest < since ? 0 : since
    const rows = new Map<string, UsageRow>()
    for (const record of db.prepare(REQUESTS).iterate(from) as Iterable<Row>) {
      const row = rowOf(record, agentId)
      if (row) rows.set(row.key, row)
    }
    return { rows: [...rows.values()], latest }
  } finally {
    db.close()
  }
}

export function createDevinReader(agentId: AgentId = AGENT_ID): LogReader {
  const failed = new FailedReads()
  return {
    agentId,

    locations: (env, home, platform = process.platform, extraPaths) =>
      databases(env, home, platform, extraPaths),

    forAgent: createDevinReader,

    async scan(context) {
      let found = false
      const changed = []
      for (const file of databases(
        context.env,
        context.home,
        context.platform,
        context.extraPaths,
      )) {
        const write = await lastWrite(file)
        if (!write) continue
        found = true
        const id = agentId === AGENT_ID ? file : `${agentId}:${file}`
        const stored = context.cursor(id)
        const cursor = stored?.agentId === agentId ? stored : null
        if (!unchanged(cursor, write.size, write.mtimeNs)) {
          changed.push({ file, id, since: cursor?.offset ?? 0, ...write })
        }
      }
      if (!found) return false

      context.plan(
        changed.length,
        changed.reduce((sum, item) => sum + item.bytes, 0),
      )
      for (const { file, id, since, size, mtimeNs, bytes } of changed) {
        context.signal.throwIfAborted()
        try {
          failed.recall(file, { size, mtimeNs })
          const { rows, latest } = readRequests(file, since, agentId)
          // The offset is the latest activity, so sessions active since are read again whole.
          context.commit(rows, {
            id,
            agentId,
            size,
            mtimeNs,
            offset: latest,
            tail: null,
            state: null,
          })
        } catch (error) {
          await failed.add(file, error, { size, mtimeNs })
          const code = (error as { errcode?: number }).errcode
          if (code === undefined || !BUSY_CODES.has(code & 0xff)) throw error
          context.log('info', `${file} is busy; it is read again later`)
        }
        context.done(bytes)
      }
      return true
    },
  }
}

export const devinReader: LogReader = createDevinReader()
