// ZCode local read-only session discovery reader (#8300 + #8559).
// Reads BOTH `<base>/.zcode/cli/db/db.sqlite` (strictly read-only SQLite with schema probing and
// lock tolerance) AND `<base>/.zcode/v2/acp-lazy-sessions.json` (Windows and POSIX paths),
// merging and deduplicating cleanly without requiring ZCode protocol `listSessions`.

import path from 'node:path'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { writeLog } from '@shared/log/process-log'
import type { Platform } from '@shared/platform'
import type { PreviewTurn } from '@shared/session-import'
import { normalizeLocalPath } from '../paths'
import {
  extractBlockText,
  isRecord,
  MAX_TITLE_CHARS,
  nonEmptyString,
  parseTimestampMs,
  readJsonBounded,
  sanitizePreviewText,
  sanitizeSnippet,
  toIsoTimestamp,
} from './bounded-io'
import { firstPromptText, takeNewestTurns, withOlderTurns, type NewestTurns } from './newest-turns'
import type {
  DiskListResult,
  DiskPreviewData,
  DiskReaderContext,
  DiskReplicaTurn,
  DiskSessionReader,
  DiskSessionRecord,
} from './reader-types'
import {
  sqliteTableColumns,
  sqliteTables,
  sqlNumber,
  sqlText,
  withReadOnlySqlite,
} from './sqlite-readonly'

type SqlRow = Record<string, SQLOutputValue>

function pathApi(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function zcodeRootDir(configDir: string, platform: Platform): string {
  const p = pathApi(platform)
  const resolved = p.resolve(configDir)
  return p.basename(resolved) === '.zcode' ? resolved : p.join(resolved, '.zcode')
}

export function zcodeDbFile(configDir: string, platform: Platform): string {
  const p = pathApi(platform)
  return p.join(zcodeRootDir(configDir, platform), 'cli', 'db', 'db.sqlite')
}

export function zcodeLazySessionsFile(configDir: string, platform: Platform): string {
  const p = pathApi(platform)
  return p.join(zcodeRootDir(configDir, platform), 'v2', 'acp-lazy-sessions.json')
}

function pickColumn(
  cols: ReadonlyMap<string, string>,
  candidates: readonly string[],
): string | null {
  for (const name of candidates) {
    const exact = cols.get(name.toLowerCase())
    if (exact) return exact
  }
  return null
}

function normalizeCwd(raw: string | null, platform: Platform): string | null {
  if (!raw) return null
  const normalized = normalizeLocalPath(raw.trim(), platform)
  return normalized.length > 0 ? normalized : null
}

interface ParsedZCodeEntry {
  localId: string
  remoteSessionId: string
  cwd: string | null
  title: string | null
  firstPrompt: string | null
  createdAtMs: number | null
  updatedAtMs: number | null
  model: string | null
  messageCount: number | null
  hasLocalMessages: boolean
}

function parseLazySessionRecord(
  raw: unknown,
  fallbackKey: string | null,
  platform: Platform,
): ParsedZCodeEntry | null {
  if (!isRecord(raw)) return null
  const zcodeSid =
    nonEmptyString(raw.zcodeSid) ??
    nonEmptyString(raw.zcode_sid) ??
    nonEmptyString(raw.remoteSessionId) ??
    nonEmptyString(raw.remote_session_id)
  const localId =
    nonEmptyString(raw.sessionId) ??
    nonEmptyString(raw.session_id) ??
    nonEmptyString(raw.id) ??
    fallbackKey ??
    zcodeSid
  if (!localId && !zcodeSid) return null
  const effectiveLocal = localId ?? zcodeSid!
  const effectiveRemote = zcodeSid ?? effectiveLocal

  const rawCwd =
    nonEmptyString(raw.cwd) ??
    nonEmptyString(raw.workingDirectory) ??
    nonEmptyString(raw.working_directory) ??
    nonEmptyString(raw.directory) ??
    nonEmptyString(raw.workspace) ??
    nonEmptyString(raw.projectPath)
  const rawTitle =
    nonEmptyString(raw.title) ??
    nonEmptyString(raw.summary) ??
    nonEmptyString(raw.name) ??
    nonEmptyString(raw.firstPrompt) ??
    nonEmptyString(raw.prompt)
  const rawPrompt =
    nonEmptyString(raw.firstPrompt) ??
    nonEmptyString(raw.first_prompt) ??
    nonEmptyString(raw.prompt)
  const model =
    nonEmptyString(raw.modelChoice) ??
    nonEmptyString(raw.model_choice) ??
    nonEmptyString(raw.modelId) ??
    nonEmptyString(raw.model_id) ??
    nonEmptyString(raw.model)
  const createdAtMs =
    parseTimestampMs(raw.createdAt) ??
    parseTimestampMs(raw.created_at) ??
    parseTimestampMs(raw.time_created)
  const updatedAtMs =
    parseTimestampMs(raw.updatedAt) ??
    parseTimestampMs(raw.updated_at) ??
    parseTimestampMs(raw.lastUsedAt) ??
    parseTimestampMs(raw.last_used_at) ??
    parseTimestampMs(raw.time_updated) ??
    createdAtMs
  const msgCountRaw =
    typeof raw.messageCount === 'number'
      ? raw.messageCount
      : typeof raw.message_count === 'number'
        ? raw.message_count
        : typeof raw.turns === 'number'
          ? raw.turns
          : null
  const messageCount =
    msgCountRaw !== null && Number.isFinite(msgCountRaw) && msgCountRaw >= 0
      ? Math.trunc(msgCountRaw)
      : null

  return {
    localId: effectiveLocal,
    remoteSessionId: effectiveRemote,
    cwd: normalizeCwd(rawCwd, platform),
    title: sanitizeSnippet(rawTitle, MAX_TITLE_CHARS),
    firstPrompt: sanitizeSnippet(rawPrompt),
    createdAtMs,
    updatedAtMs,
    model,
    messageCount,
    hasLocalMessages: false,
  }
}

/** Reads `~/.zcode/v2/acp-lazy-sessions.json` supporting array, wrapper object, or map layouts. */
async function readLazySessionsJson(file: string, platform: Platform): Promise<ParsedZCodeEntry[]> {
  const loaded = await readJsonBounded(file)
  if (!loaded) return []
  const { data } = loaded
  const out: ParsedZCodeEntry[] = []

  const ingestCollection = (collection: unknown): void => {
    if (Array.isArray(collection)) {
      for (const item of collection) {
        const parsed = parseLazySessionRecord(item, null, platform)
        if (parsed) out.push(parsed)
      }
      return
    }
    if (isRecord(collection)) {
      for (const [key, value] of Object.entries(collection)) {
        const parsed = parseLazySessionRecord(value, key.trim() || null, platform)
        if (parsed) out.push(parsed)
      }
    }
  }

  if (Array.isArray(data)) {
    ingestCollection(data)
  } else if (isRecord(data)) {
    if (data.sessions !== undefined) {
      ingestCollection(data.sessions)
    } else if (data.items !== undefined) {
      ingestCollection(data.items)
    } else {
      ingestCollection(data)
    }
  }

  return out
}

const MESSAGE_TABLE_CANDIDATES = [
  'message',
  'messages',
  'chat_message',
  'chat_messages',
  'session_message',
  'session_messages',
  'conversation_message',
] as const

interface ZCodeSqliteMessagesSpec {
  table: string
  sessionCol: string
  roleCol: string | null
  contentCol: string | null
  timeCol: string | null
  /** SQL terms that put a session's messages in conversation order. */
  orderTerms: string[]
  idCol: string | null
}

/** Where ZCode 4.x keeps a message's text: one row per block, `message.data` has only metadata. */
interface ZCodePartsSpec {
  table: string
  messageCol: string
  dataCol: string
  orderTerms: string[]
}

/** Rows written before the sequence column existed have none and come last, as in ZCode itself. */
function sequenceTerms(col: string | null): string[] {
  return col ? [`(${col} IS NULL)`, col] : []
}

function probePartTable(db: DatabaseSync, tables: ReadonlySet<string>): ZCodePartsSpec | null {
  if (!tables.has('part')) return null
  const cols = sqliteTableColumns(db, 'part')
  const messageCol = pickColumn(cols, ['message_id', 'messageId'])
  const dataCol = pickColumn(cols, ['data'])
  if (!messageCol || !dataCol) return null
  return {
    table: 'part',
    messageCol,
    dataCol,
    orderTerms: [
      ...sequenceTerms(pickColumn(cols, ['sequence', 'seq'])),
      ...[
        pickColumn(cols, ['time_created', 'created_at']),
        pickColumn(cols, ['id']) ?? 'rowid',
      ].filter((col) => col !== null),
    ],
  }
}

function probeMessageTable(
  db: DatabaseSync,
  tables: ReadonlySet<string>,
): ZCodeSqliteMessagesSpec | null {
  for (const name of MESSAGE_TABLE_CANDIDATES) {
    if (!tables.has(name)) continue
    const cols = sqliteTableColumns(db, name)
    const sessionCol = pickColumn(cols, ['session_id', 'sessionId', 'conversation_id'])
    if (!sessionCol) continue
    const contentCol = pickColumn(cols, ['content', 'text', 'data', 'body', 'message', 'payload'])
    if (!contentCol) continue
    const timeCol = pickColumn(cols, ['time_created', 'created_at', 'createdAt', 'timestamp'])
    const idCol = pickColumn(cols, ['id'])
    return {
      table: name,
      sessionCol,
      roleCol: pickColumn(cols, ['role', 'type', 'sender', 'author']),
      contentCol,
      timeCol,
      // An id need not grow with time, so it only settles messages of the same time.
      orderTerms: [
        ...sequenceTerms(pickColumn(cols, ['sequence', 'seq'])),
        ...[timeCol, idCol ?? 'rowid'].filter((col) => col !== null),
      ],
      idCol,
    }
  }
  return null
}

function parseJson(text: string | null): unknown {
  if (!text) return undefined
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/** The text a message's own column holds, or null when it holds none; never the JSON around it. */
function messageColumnText(
  raw: string | null,
  parsed: unknown,
  contentCol: string | null,
): string | null {
  if (isRecord(parsed)) {
    return (
      nonEmptyString(parsed.text) ??
      nonEmptyString(parsed.content) ??
      nonEmptyString(extractBlockText(parsed.content ?? parsed.parts ?? parsed.message))
    )
  }
  if (Array.isArray(parsed)) return nonEmptyString(extractBlockText(parsed))
  // A `data` or `payload` column is JSON, so what does not parse there is a damaged record.
  if (raw && /^[{[]/.test(raw) && /^(?:data|payload)$/i.test(contentCol ?? '')) return null
  return raw
}

function normalizeRole(raw: string | null): 'user' | 'assistant' | null {
  const role = raw?.toLowerCase()
  if (role === 'user' || role === 'human') return 'user'
  if (role === 'assistant' || role === 'model' || role === 'ai') return 'assistant'
  return null
}

/** Whether ZCode keeps the message out of its own transcript: reminders, notices and summaries. */
function isHiddenMessage(info: Record<string, unknown>): boolean {
  const semantics = isRecord(info.semantics) ? info.semantics : {}
  return (
    info.synthetic === true ||
    info.visibility === 'model-only' ||
    semantics.transcriptVisibility === 'hidden' ||
    semantics.uiVisibility === 'hidden' ||
    semantics.kind === 'compact_summary' ||
    Boolean(info.summary)
  )
}

interface PartsText {
  text: string | null
  /** False for a message without any part, as older versions wrote them. */
  hasParts: boolean
  damaged: boolean
}

/** Reads one message's text blocks at a time; tool output and reasoning stay in the database. */
function partsTextReader(
  db: DatabaseSync,
  spec: ZCodePartsSpec,
): (messageId: SQLOutputValue) => PartsText {
  const { table, messageCol, dataCol } = spec
  const texts = db.prepare(
    `SELECT ${dataCol} AS data FROM ${table}
     WHERE ${messageCol} = ?
       AND CASE WHEN json_valid(${dataCol})
             THEN json_extract(${dataCol}, '$.type') = 'text' ELSE 1 END
     ORDER BY ${spec.orderTerms.join(', ')}`,
  )
  const any = db.prepare(`SELECT 1 FROM ${table} WHERE ${messageCol} = ? LIMIT 1`)
  return (messageId) => {
    const blocks: { text: string; index: unknown }[] = []
    let damaged = false
    for (const row of texts.iterate(messageId) as Iterable<SqlRow>) {
      const part = parseJson(sqlText(row.data))
      if (!isRecord(part)) {
        damaged = true
        continue
      }
      const metadata = isRecord(part.metadata) ? part.metadata : {}
      if (part.synthetic === true || part.ignored === true) continue
      if (metadata.visibility === 'model-only') continue
      const text = nonEmptyString(part.text)
      if (text) blocks.push({ text, index: part.blockIndex })
    }
    // Replies are stored as their blocks end; `blockIndex`, when all have it, is the order shown.
    if (blocks.every((block) => Number.isInteger(block.index))) {
      blocks.sort((a, b) => (a.index as number) - (b.index as number))
    }
    return {
      text: blocks.length > 0 ? blocks.map((block) => block.text).join('\n\n') : null,
      hasParts: blocks.length > 0 || damaged || any.get(messageId) !== undefined,
      damaged,
    }
  }
}

/** Reads `~/.zcode/cli/db/db.sqlite` strictly read-only with schema probing and lock tolerance. */
async function readZCodeSqlite(
  file: string,
  platform: Platform,
): Promise<{ entries: ParsedZCodeEntry[]; warning?: string }> {
  const result = await withReadOnlySqlite(
    file,
    (db) => {
      const tables = sqliteTables(db)
      const out: ParsedZCodeEntry[] = []
      const seenIds = new Set<string>()
      const msgSpec = probeMessageTable(db, tables)

      // Collect per-session usage stats (latest model & count) when `model_usage` exists.
      const usageStats = new Map<
        string,
        { model: string | null; count: number; maxAt: number | null; minAt: number | null }
      >()
      if (tables.has('model_usage')) {
        const uCols = sqliteTableColumns(db, 'model_usage')
        const uSid = pickColumn(uCols, ['session_id', 'sessionId'])
        const uModel = pickColumn(uCols, ['model_id', 'modelId', 'model'])
        const uAt = pickColumn(uCols, ['completed_at', 'started_at', 'created_at', 'timestamp'])
        if (uSid) {
          const rows = db
            .prepare(
              `SELECT ${uSid} AS sid,
                 COUNT(*) AS cnt,
                 ${uModel ? `MAX(${uModel})` : 'NULL'} AS model,
                 ${uAt ? `MAX(${uAt})` : 'NULL'} AS max_at,
                 ${uAt ? `MIN(${uAt})` : 'NULL'} AS min_at
               FROM model_usage
               WHERE ${uSid} IS NOT NULL AND ${uSid} != ''
               GROUP BY ${uSid}`,
            )
            .all() as SqlRow[]
          for (const row of rows) {
            const sid = sqlText(row.sid)
            if (!sid) continue
            usageStats.set(sid, {
              model: sqlText(row.model),
              count: Math.max(0, Math.trunc(sqlNumber(row.cnt) ?? 0)),
              maxAt: parseTimestampMs(row.max_at),
              minAt: parseTimestampMs(row.min_at),
            })
          }
        }
      }

      // Count local messages per session when a message table exists.
      const msgCounts = new Map<string, number>()
      if (msgSpec) {
        try {
          const rows = db
            .prepare(
              `SELECT ${msgSpec.sessionCol} AS sid, COUNT(*) AS cnt
               FROM ${msgSpec.table}
               WHERE ${msgSpec.sessionCol} IS NOT NULL AND ${msgSpec.sessionCol} != ''
               GROUP BY ${msgSpec.sessionCol}`,
            )
            .all() as SqlRow[]
          for (const row of rows) {
            const sid = sqlText(row.sid)
            if (!sid) continue
            msgCounts.set(sid, Math.max(0, Math.trunc(sqlNumber(row.cnt) ?? 0)))
          }
        } catch {
          // Ignore malformed message table.
        }
      }

      const sessionTable = tables.has('session')
        ? 'session'
        : tables.has('sessions')
          ? 'sessions'
          : null

      if (sessionTable) {
        const sCols = sqliteTableColumns(db, sessionTable)
        const idCol = pickColumn(sCols, ['id', 'session_id', 'sessionId'])
        if (idCol) {
          const remoteCol = pickColumn(sCols, [
            'remote_session_id',
            'remoteSessionId',
            'zcode_sid',
            'zcodeSid',
          ])
          const dirCol = pickColumn(sCols, [
            'directory',
            'cwd',
            'working_directory',
            'workspace',
            'project_path',
          ])
          const titleCol = pickColumn(sCols, ['title', 'name', 'summary'])
          const promptCol = pickColumn(sCols, ['first_prompt', 'firstPrompt', 'prompt'])
          const modelCol = pickColumn(sCols, ['model_id', 'modelId', 'model', 'model_choice'])
          const createdCol = pickColumn(sCols, ['time_created', 'created_at', 'createdAt'])
          const updatedCol = pickColumn(sCols, [
            'time_updated',
            'updated_at',
            'updatedAt',
            'last_used_at',
          ])
          const parentCol = pickColumn(sCols, ['parent_id', 'parentId'])

          const whereParent = parentCol ? `WHERE ${parentCol} IS NULL OR ${parentCol} = ''` : ''
          const rows = db
            .prepare(
              `SELECT
                 ${idCol} AS id,
                 ${remoteCol ?? 'NULL'} AS remote_id,
                 ${dirCol ?? 'NULL'} AS directory,
                 ${titleCol ?? 'NULL'} AS title,
                 ${promptCol ?? 'NULL'} AS first_prompt,
                 ${modelCol ?? 'NULL'} AS model,
                 ${createdCol ?? 'NULL'} AS created_at,
                 ${updatedCol ?? 'NULL'} AS updated_at
               FROM ${sessionTable}
               ${whereParent}`,
            )
            .all() as SqlRow[]

          for (const row of rows) {
            const id = sqlText(row.id)
            if (!id) continue
            seenIds.add(id)
            const remoteId = sqlText(row.remote_id) ?? id
            const usage = usageStats.get(id) ?? usageStats.get(remoteId)
            const msgCount = msgCounts.get(id) ?? msgCounts.get(remoteId) ?? null
            const createdAtMs = parseTimestampMs(row.created_at) ?? usage?.minAt ?? null
            const updatedAtMs = parseTimestampMs(row.updated_at) ?? usage?.maxAt ?? createdAtMs
            const rawTitle = sqlText(row.title)
            const rawPrompt = sqlText(row.first_prompt)
            out.push({
              localId: id,
              remoteSessionId: remoteId,
              cwd: normalizeCwd(sqlText(row.directory), platform),
              title: sanitizeSnippet(rawTitle ?? rawPrompt, MAX_TITLE_CHARS),
              firstPrompt: sanitizeSnippet(rawPrompt),
              createdAtMs,
              updatedAtMs,
              model: sqlText(row.model) ?? usage?.model ?? null,
              messageCount: msgCount ?? (usage ? usage.count : null),
              hasLocalMessages: (msgCount ?? 0) > 0,
            })
          }
        }
      }

      // Include sessions observed only in `model_usage` if `session` table was missing or incomplete.
      for (const [sid, stats] of usageStats) {
        if (seenIds.has(sid)) continue
        const msgCount = msgCounts.get(sid) ?? null
        out.push({
          localId: sid,
          remoteSessionId: sid,
          cwd: null,
          title: null,
          firstPrompt: null,
          createdAtMs: stats.minAt,
          updatedAtMs: stats.maxAt ?? stats.minAt,
          model: stats.model,
          messageCount: msgCount ?? stats.count,
          hasLocalMessages: (msgCount ?? 0) > 0,
        })
      }

      return out
    },
    { platform },
  )

  if (result.locked) {
    return {
      entries: [],
      warning: 'ZCode local database is currently locked by another process.',
    }
  }
  return { entries: result.value ?? [] }
}

/**
 * Merges ZCode entries discovered from `db.sqlite` and `acp-lazy-sessions.json`, deduplicating
 * across both `localId` and `remoteSessionId` (`zcodeSid`) while keeping the richest metadata.
 */
function mergeZCodeEntries(
  sqliteEntries: readonly ParsedZCodeEntry[],
  lazyEntries: readonly ParsedZCodeEntry[],
): DiskSessionRecord[] {
  const merged: ParsedZCodeEntry[] = []
  const indexById = new Map<string, number>()

  const upsert = (entry: ParsedZCodeEntry): void => {
    const existingIdx = indexById.get(entry.remoteSessionId) ?? indexById.get(entry.localId)
    if (existingIdx === undefined) {
      const idx = merged.length
      merged.push({ ...entry })
      indexById.set(entry.localId, idx)
      indexById.set(entry.remoteSessionId, idx)
      return
    }
    const target = merged[existingIdx]!
    // Prefer a distinct zcodeSid when one record only had a local placeholder ID.
    if (target.remoteSessionId === target.localId && entry.remoteSessionId !== entry.localId) {
      target.remoteSessionId = entry.remoteSessionId
    }
    if (!target.cwd && entry.cwd) target.cwd = entry.cwd
    if (!target.title && entry.title) target.title = entry.title
    if (!target.firstPrompt && entry.firstPrompt) target.firstPrompt = entry.firstPrompt
    const entryIsNewer =
      entry.updatedAtMs !== null &&
      (target.updatedAtMs === null || entry.updatedAtMs > target.updatedAtMs)
    if (entry.model && (!target.model || entryIsNewer)) target.model = entry.model
    if (entry.createdAtMs !== null) {
      target.createdAtMs =
        target.createdAtMs === null
          ? entry.createdAtMs
          : Math.min(target.createdAtMs, entry.createdAtMs)
    }
    if (entry.updatedAtMs !== null) {
      target.updatedAtMs =
        target.updatedAtMs === null
          ? entry.updatedAtMs
          : Math.max(target.updatedAtMs, entry.updatedAtMs)
    }
    if (entry.messageCount !== null) {
      target.messageCount =
        target.messageCount === null
          ? entry.messageCount
          : Math.max(target.messageCount, entry.messageCount)
    }
    if (entry.hasLocalMessages) target.hasLocalMessages = true
    indexById.set(entry.localId, existingIdx)
    indexById.set(entry.remoteSessionId, existingIdx)
  }

  for (const entry of sqliteEntries) upsert(entry)
  for (const entry of lazyEntries) upsert(entry)

  return merged.map((entry): DiskSessionRecord => ({
    // Use the resumable remote session ID (`zcodeSid` when present) as the canonical session ID.
    nativeSessionId: entry.remoteSessionId,
    remoteSessionId: entry.remoteSessionId,
    title: entry.title ?? entry.firstPrompt ?? null,
    firstPrompt: entry.firstPrompt,
    createdAtMs: entry.createdAtMs,
    updatedAtMs: entry.updatedAtMs ?? entry.createdAtMs,
    model: entry.model,
    messageCount: entry.messageCount,
    cwd: entry.cwd,
    preferredTier: 'resumable',
    historyInOriginalTool: !entry.hasLocalMessages,
  }))
}

/** Every local and remote ID the entries map to `sessionId`; messages may be stored under either. */
function matchingSessionIds(sessionId: string, entries: readonly ParsedZCodeEntry[]): Set<string> {
  const ids = new Set<string>([sessionId])
  for (const entry of entries) {
    if (entry.localId === sessionId || entry.remoteSessionId === sessionId) {
      ids.add(entry.localId)
      ids.add(entry.remoteSessionId)
    }
  }
  return ids
}

async function readZCodeLocalTurns(
  dbFile: string,
  sessionIds: readonly string[],
  platform: Platform,
): Promise<NewestTurns> {
  const none: NewestTurns = { turns: [], firstPrompt: null }
  const uniqueIds = [...new Set(sessionIds.filter((id) => id.trim().length > 0))]
  if (uniqueIds.length === 0) return none
  const result = await withReadOnlySqlite(
    dbFile,
    (db) => {
      const tables = sqliteTables(db)
      const spec = probeMessageTable(db, tables)
      if (!spec) return none
      const partSpec = spec.idCol ? probePartTable(db, tables) : null
      const readParts = partSpec ? partsTextReader(db, partSpec) : null
      const placeholders = uniqueIds.map(() => '?').join(', ')
      const rows = (order: 'ASC' | 'DESC') =>
        db
          .prepare(
            `SELECT
               ${spec.idCol ?? 'NULL'} AS id,
               ${spec.roleCol ?? 'NULL'} AS role,
               ${spec.contentCol ?? 'NULL'} AS content,
               ${spec.timeCol ?? 'NULL'} AS created_at
             FROM ${spec.table}
             WHERE ${spec.sessionCol} IN (${placeholders})
             ORDER BY ${spec.orderTerms.map((term) => `${term} ${order}`).join(', ')}`,
          )
          .iterate(...uniqueIds)
      let unreadable = 0
      const toTurn = (row: SqlRow): DiskReplicaTurn | null => {
        const raw = sqlText(row.content)
        const parsed = raw && /^[{[]/.test(raw) ? parseJson(raw) : undefined
        const info = isRecord(parsed) ? parsed : {}
        if (isHiddenMessage(info)) return null
        const roleText = sqlText(row.role)
        const role = normalizeRole(roleText) ?? normalizeRole(nonEmptyString(info.role))
        if (!role) {
          if (!roleText && !nonEmptyString(info.role)) unreadable += 1
          return null
        }
        const parts = readParts && row.id != null ? readParts(row.id) : null
        const text = parts?.hasParts ? parts.text : messageColumnText(raw, parsed, spec.contentCol)
        if (!text) {
          // A message of only tool calls or reasoning has no text to miss.
          if (!parts?.hasParts || parts.damaged) unreadable += 1
          return null
        }
        const at = parseTimestampMs(row.created_at) ?? undefined
        return { role, text: text.trim(), ...(at !== undefined ? { at } : {}) }
      }

      const turns = takeNewestTurns(rows('DESC'), toTurn)
      if (unreadable > 0) {
        writeLog('info', 'session-import', 'Skipped ZCode messages without readable text', {
          count: unreadable,
        })
      }
      const firstPrompt = turns[0]?.olderOmitted ? firstPromptText(rows('ASC'), toTurn) : null
      return { turns, firstPrompt }
    },
    { platform },
  )
  return result.value ?? none
}

export const zcodeDiskReader: DiskSessionReader = {
  harnessId: 'zcode',

  async list(ctx: DiskReaderContext): Promise<DiskListResult> {
    const dbFile = zcodeDbFile(ctx.configDir, ctx.platform)
    const lazyFile = zcodeLazySessionsFile(ctx.configDir, ctx.platform)
    const [sqliteResult, lazyEntries] = await Promise.all([
      readZCodeSqlite(dbFile, ctx.platform),
      readLazySessionsJson(lazyFile, ctx.platform),
    ])
    const sessions = mergeZCodeEntries(sqliteResult.entries, lazyEntries)
    return {
      sessions,
      ...(sqliteResult.warning ? { warnings: [sqliteResult.warning] } : {}),
    }
  },

  async preview(ctx: DiskReaderContext, nativeSessionId: string): Promise<DiskPreviewData | null> {
    const dbFile = zcodeDbFile(ctx.configDir, ctx.platform)
    const lazyFile = zcodeLazySessionsFile(ctx.configDir, ctx.platform)
    const [sqliteResult, lazyEntries] = await Promise.all([
      readZCodeSqlite(dbFile, ctx.platform),
      readLazySessionsJson(lazyFile, ctx.platform),
    ])
    const matchingIds = matchingSessionIds(nativeSessionId, [
      ...sqliteResult.entries,
      ...lazyEntries,
    ])
    const merged = mergeZCodeEntries(sqliteResult.entries, lazyEntries)
    const matched = merged.find(
      (item) =>
        item.nativeSessionId === nativeSessionId ||
        item.remoteSessionId === nativeSessionId ||
        matchingIds.has(item.nativeSessionId),
    )
    if (!matched) return null

    const read = await readZCodeLocalTurns(dbFile, [...matchingIds], ctx.platform)
    const { turns } = read
    const firstUser = turns.find((turn) => turn.role === 'user')
    const lastAssistant = [...turns].reverse().find((turn) => turn.role === 'assistant')
    const recentTurns: PreviewTurn[] = turns.slice(-6).map((turn) => ({
      role: turn.role,
      text: sanitizePreviewText(turn.text) ?? '',
      at: toIsoTimestamp(turn.at),
    }))
    const userTurnCount = turns.filter((turn) => turn.role === 'user').length
    const preview: DiskPreviewData = {
      title: matched.title,
      firstPrompt: sanitizePreviewText(firstUser?.text ?? matched.firstPrompt),
      latestReply: sanitizePreviewText(lastAssistant?.text),
      recentTurns,
      turnCount: userTurnCount > 0 ? userTurnCount : null,
      messageCount: turns.length > 0 ? turns.length : matched.messageCount,
      model: matched.model,
      createdAtMs: matched.createdAtMs,
      updatedAtMs: matched.updatedAtMs,
      cwd: matched.cwd,
      remoteSessionId: matched.remoteSessionId ?? matched.nativeSessionId,
    }
    return withOlderTurns(preview, read, matched.messageCount)
  },

  async extractTurns(ctx: DiskReaderContext, nativeSessionId: string): Promise<DiskReplicaTurn[]> {
    const dbFile = zcodeDbFile(ctx.configDir, ctx.platform)
    const lazyFile = zcodeLazySessionsFile(ctx.configDir, ctx.platform)
    const [sqliteResult, lazyEntries] = await Promise.all([
      readZCodeSqlite(dbFile, ctx.platform),
      readLazySessionsJson(lazyFile, ctx.platform),
    ])
    const ids = matchingSessionIds(nativeSessionId, [...sqliteResult.entries, ...lazyEntries])
    return (await readZCodeLocalTurns(dbFile, [...ids], ctx.platform)).turns
  },
}
