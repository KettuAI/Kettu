// The Bots' database, beside the threads': chats, requests, webhook calls and a channel's groups,
// which grow without end, so a change writes one row and an old one is read when asked for. It is
// a file of its own, which an app from before it never opens.

import { existsSync, mkdirSync, renameSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { BotPageCursor } from '@shared/bot-paging'
import type { LogFn } from '../../storage'
import { transaction } from '../../sqlite'
import { foldWal, foldWalToClose } from '../../wal'
import type {
  BotListRow,
  BotRecordCall,
  BotRecordCallName,
  BotRecordCalls,
  BotRequestRow,
  BotRequestStart,
  BotWebhookCallRow,
} from './calls'

export const BOT_RECORDS_FILE = 'bots.db'
export const BOT_RECORDS_VERSION = 1

const SCHEMA = `
  CREATE TABLE lists (
    seq INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,
    owner TEXT NOT NULL,
    id TEXT NOT NULL,
    at INTEGER NOT NULL,
    json TEXT NOT NULL,
    UNIQUE (kind, owner, id)
  );
  CREATE TABLE requests (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    host_id TEXT,
    session_id TEXT,
    task_id TEXT NOT NULL,
    open INTEGER NOT NULL,
    archived INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    parent_id TEXT,
    source_session TEXT,
    thread_id TEXT,
    outside INTEGER NOT NULL,
    json TEXT NOT NULL
  );
  CREATE INDEX requests_by_bot ON requests (bot_id, created_at, id);
  CREATE INDEX requests_by_time ON requests (created_at);
  CREATE INDEX requests_by_session ON requests (session_id) WHERE session_id IS NOT NULL;
  CREATE INDEX requests_by_task ON requests (task_id);
  CREATE INDEX requests_open ON requests (id) WHERE open = 1;
  CREATE INDEX requests_unarchived ON requests (bot_id) WHERE archived = 0;
  CREATE INDEX requests_by_thread ON requests (bot_id, thread_id)
    WHERE thread_id IS NOT NULL AND archived = 0;
  CREATE TABLE webhook_calls (
    webhook_id TEXT NOT NULL,
    id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    json TEXT NOT NULL,
    PRIMARY KEY (webhook_id, id)
  ) WITHOUT ROWID;
  CREATE INDEX webhook_calls_by_time ON webhook_calls (webhook_id, at, id);
  CREATE INDEX webhook_calls_by_bot ON webhook_calls (bot_id);
`

const SQLITE_CORRUPT = 11
const SQLITE_NOTADB = 26

export class BotRecordsError extends Error {
  constructor(
    message: string,
    /** `corrupt`: the file was moved aside and is empty now. */
    readonly code: 'corrupt' | 'unavailable',
  ) {
    super(message)
    this.name = 'BotRecordsError'
  }
}

function isCorrupt(error: unknown): boolean {
  const code = (error as { errcode?: unknown } | null)?.errcode
  if (typeof code !== 'number') return false
  return (code & 0xff) === SQLITE_CORRUPT || (code & 0xff) === SQLITE_NOTADB
}

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)

function prepareAll(db: DatabaseSync) {
  const sql = (statement: string) => db.prepare(statement)
  return {
    lists: sql('SELECT owner, id, at, json FROM lists WHERE kind = ? ORDER BY owner, seq'),
    putListRow: sql(`
      INSERT INTO lists (kind, owner, id, at, json) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (kind, owner, id) DO UPDATE SET at = excluded.at, json = excluded.json`),
    removeListRow: sql('DELETE FROM lists WHERE kind = ? AND owner = ? AND id = ?'),
    removeList: sql('DELETE FROM lists WHERE kind = ? AND owner = ?'),
    putRequest: sql(`
      INSERT INTO requests
        (id, bot_id, host_id, session_id, task_id, open, archived, created_at, updated_at,
          parent_id, source_session, thread_id, outside, json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET bot_id = excluded.bot_id, host_id = excluded.host_id,
        session_id = excluded.session_id, task_id = excluded.task_id, open = excluded.open,
        archived = excluded.archived, created_at = excluded.created_at,
        updated_at = excluded.updated_at, parent_id = excluded.parent_id,
        source_session = excluded.source_session, thread_id = excluded.thread_id,
        outside = excluded.outside, json = excluded.json`),
    removeRequest: sql('DELETE FROM requests WHERE id = ?'),
    request: sql('SELECT json FROM requests WHERE id = ?'),
    requestsOfSession: sql(
      'SELECT json FROM requests WHERE session_id = ? ORDER BY created_at, id',
    ),
    relatedRequests: sql(`
      SELECT json FROM requests
        WHERE task_id = (SELECT task_id FROM requests WHERE id = ?1)
      UNION
      SELECT json FROM requests
        WHERE session_id = (SELECT session_id FROM requests WHERE id = ?1)`),
    unarchivedRequests: sql('SELECT json FROM requests WHERE bot_id = ? AND archived = 0'),
    requestsOfThread: sql(
      'SELECT json FROM requests WHERE bot_id = ? AND thread_id = ? AND archived = 0',
    ),
    requestStarts: sql(`
      SELECT id, bot_id, host_id, session_id, parent_id, source_session, outside FROM requests
      ORDER BY created_at, id`),
    requestBots: sql('SELECT DISTINCT bot_id FROM requests'),
    openRequests: sql('SELECT id, json FROM requests WHERE open = 1'),
    requestsSince: sql('SELECT id, json FROM requests WHERE created_at >= ?'),
    recentRequests: sql('SELECT json FROM requests ORDER BY created_at DESC LIMIT ?'),
    requestPage: sql(`
      SELECT id, created_at AS at, json FROM requests
      WHERE bot_id = ? AND (created_at, id) < (?, ?)
      ORDER BY created_at DESC, id DESC LIMIT ?`),
    requestSessions: sql(`
      SELECT id, host_id, session_id, json_extract(json, '$.workspace') AS workspace,
        json_extract(json, '$.projectName') AS project
      FROM requests WHERE bot_id = ?`),
    putCall: sql(`
      INSERT INTO webhook_calls (webhook_id, id, bot_id, at, json) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (webhook_id, id) DO UPDATE SET bot_id = excluded.bot_id, at = excluded.at,
        json = excluded.json`),
    callEntries: sql('SELECT DISTINCT webhook_id FROM webhook_calls'),
    callPage: sql(`
      SELECT id, bot_id, at, json FROM webhook_calls
      WHERE webhook_id = ? AND (at, id) < (?, ?)
      ORDER BY at DESC, id DESC LIMIT ?`),
    call: sql('SELECT json FROM webhook_calls WHERE webhook_id = ? AND id = ?'),
    removeCalls: sql('DELETE FROM webhook_calls WHERE webhook_id = ?'),
    removeBotRequests: sql('DELETE FROM requests WHERE bot_id = ?'),
    removeBotCalls: sql('DELETE FROM webhook_calls WHERE bot_id = ?'),
  }
}

type Statements = ReturnType<typeof prepareAll>

/** Sorts after every id, so a page without a cursor starts with the newest entry. */
const START: BotPageCursor = { at: Number.MAX_SAFE_INTEGER, id: '' }

export class BotRecordsDb {
  private db: DatabaseSync | null = null
  private sql: Statements | null = null

  private constructor(
    private readonly file: string,
    private readonly log: LogFn,
    private readonly now: () => number,
  ) {}

  /** Opens the file, creating it, or moving a damaged one aside and starting empty. */
  static open(file: string, log: LogFn, now: () => number = Date.now): BotRecordsDb {
    const records = new BotRecordsDb(file, log, now)
    mkdirSync(path.dirname(file), { recursive: true })
    try {
      records.connect()
    } catch (error) {
      if (!isCorrupt(error)) throw error
      records.recover(error)
    }
    return records
  }

  private connect(): void {
    const db = new DatabaseSync(this.file)
    try {
      const version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
      if (version > BOT_RECORDS_VERSION) {
        throw new BotRecordsError(
          `${path.basename(this.file)} has schema version ${version}, newer than this app understands (${BOT_RECORDS_VERSION})`,
          'unavailable',
        )
      }
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000')
      if (version === 0) {
        db.exec(`BEGIN; ${SCHEMA} PRAGMA user_version = ${BOT_RECORDS_VERSION}; COMMIT;`)
      }
      this.sql = prepareAll(db)
      this.db = db
    } catch (error) {
      try {
        db.close()
      } catch {
        // A handle that failed to read anything may not close either; the first error matters.
      }
      throw error
    }
  }

  private recover(error: unknown): void {
    try {
      this.close()
    } catch {
      // A damaged file may refuse to close cleanly; it is moved aside either way.
    }
    this.db = null
    this.sql = null
    const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-')
    const target = `${this.file}.corrupt-${stamp}`
    for (const suffix of ['', '-wal', '-shm']) {
      if (existsSync(this.file + suffix)) renameSync(this.file + suffix, target + suffix)
    }
    this.log(
      'error',
      `${path.basename(this.file)} is damaged (${(error as Error).message}); it was moved to ${path.basename(target)}`,
    )
    this.connect()
  }

  foldWal(minBytes?: number): boolean {
    return this.db ? foldWal(this.db, this.file, minBytes) : true
  }

  /** Releases unused SQLite page cache memory while idle; safe no-op if closed. */
  shrinkMemory(): void {
    if (!this.db) return
    try {
      this.db.exec('PRAGMA shrink_memory')
    } catch {
      // Ignore closed or unavailable handles during idle memory shrink.
    }
  }

  close(): void {
    const { db } = this
    this.db = null
    this.sql = null
    if (!db) return
    try {
      foldWalToClose(db)
    } finally {
      db.close()
    }
  }

  run<K extends BotRecordCallName>(call: {
    name: K
    params: BotRecordCalls[K]['params']
  }): BotRecordCalls[K]['result'] {
    const { db, sql } = this
    if (!db || !sql) throw new BotRecordsError('The Bots database is not open', 'unavailable')
    try {
      return this.answer(db, sql, call as BotRecordCall) as BotRecordCalls[K]['result']
    } catch (error) {
      if (!isCorrupt(error)) throw error
      this.recover(error)
      throw new BotRecordsError(
        `The Bots database was damaged: ${(error as Error).message}`,
        'corrupt',
      )
    }
  }

  private answer(db: DatabaseSync, sql: Statements, call: BotRecordCall): unknown {
    switch (call.name) {
      case 'lists': {
        const lists = new Map<string, BotListRow[]>()
        for (const row of sql.lists.iterate(call.params.kind)) {
          const owner = String(row.owner)
          let rows = lists.get(owner)
          if (!rows) lists.set(owner, (rows = []))
          rows.push({ id: String(row.id), at: Number(row.at), json: String(row.json) })
        }
        return [...lists].map(([owner, rows]) => ({ owner, rows }))
      }
      case 'saveList': {
        const { kind, owner, put, remove } = call.params
        transaction(db, () => {
          for (const id of remove) sql.removeListRow.run(kind, owner, id)
          for (const row of put) sql.putListRow.run(kind, owner, row.id, row.at, row.json)
        })
        return null
      }
      case 'removeList':
        sql.removeList.run(call.params.kind, call.params.owner)
        return null
      case 'requestWindow':
        return this.requestWindow(sql, call.params.perBot, call.params.since)
      case 'saveRequests': {
        const { put, remove } = call.params
        transaction(db, () => {
          for (const id of remove) sql.removeRequest.run(id)
          for (const row of put) sql.putRequest.run(...requestValues(row))
        })
        return null
      }
      case 'requests':
        return call.params.ids.flatMap((id) => text(sql.request.get(id)?.json) ?? [])
      case 'requestsOfSession':
        return sql.requestsOfSession.all(call.params.sessionId).map((row) => String(row.json))
      case 'relatedRequests':
        return [
          ...new Set(
            call.params.ids.flatMap((id) =>
              sql.relatedRequests.all(id).map((row) => String(row.json)),
            ),
          ),
        ]
      case 'unarchivedRequests':
        return sql.unarchivedRequests.all(call.params.botId).map((row) => String(row.json))
      case 'requestsOfThread': {
        const { botId, threadId } = call.params
        return sql.requestsOfThread.all(botId, threadId).map((row) => String(row.json))
      }
      case 'recentRequests':
        return sql.recentRequests.all(call.params.limit).map((row) => String(row.json))
      case 'requestPage': {
        const { botId, before, limit } = call.params
        const from = before ?? START
        return pageOf(sql.requestPage.all(botId, from.at, from.id, limit + 1), limit)
      }
      case 'requestSessions':
        return sql.requestSessions.all(call.params.botId).map((row) => ({
          id: String(row.id),
          hostId: text(row.host_id),
          sessionId: text(row.session_id),
          workspace: Number(row.workspace) === 1,
          projectName: text(row.project) ?? '',
        }))
      case 'saveWebhookCalls':
        transaction(db, () => {
          for (const row of call.params.put) sql.putCall.run(...callValues(row))
        })
        return null
      case 'recentWebhookCalls':
        return sql.callEntries
          .all()
          .flatMap((entry) =>
            sql.callPage
              .all(String(entry.webhook_id), START.at, START.id, call.params.perEntry)
              .map((row) => ({ botId: String(row.bot_id), json: String(row.json) })),
          )
      case 'webhookCallPage': {
        const { webhookId, before, limit } = call.params
        const from = before ?? START
        return pageOf(sql.callPage.all(webhookId, from.at, from.id, limit + 1), limit)
      }
      case 'webhookCall':
        return text(sql.call.get(call.params.webhookId, call.params.id)?.json)
      case 'removeWebhookCalls':
        sql.removeCalls.run(call.params.webhookId)
        return null
      case 'removeBot': {
        const { botId } = call.params
        transaction(db, () => {
          sql.removeList.run('chat', botId)
          sql.removeBotRequests.run(botId)
          sql.removeBotCalls.run(botId)
        })
        return null
      }
    }
  }

  private requestWindow(
    sql: Statements,
    perBot: number,
    since: number,
  ): BotRecordCalls['requestWindow']['result'] {
    const rows = new Map<string, string>()
    const tails: Record<string, BotPageCursor> = {}
    for (const bot of sql.requestBots.all()) {
      const botId = String(bot.bot_id)
      const newest = sql.requestPage.all(botId, START.at, START.id, perBot + 1)
      for (const row of newest.slice(0, perBot)) rows.set(String(row.id), String(row.json))
      const last = newest[perBot - 1]
      if (newest.length > perBot && last)
        tails[botId] = { at: Number(last.at), id: String(last.id) }
    }
    for (const row of sql.openRequests.all()) rows.set(String(row.id), String(row.json))
    for (const row of sql.requestsSince.all(since)) rows.set(String(row.id), String(row.json))
    const starts: BotRequestStart[] = []
    for (const row of sql.requestStarts.iterate()) {
      const id = String(row.id)
      if (rows.has(id)) continue
      starts.push({
        id,
        botId: String(row.bot_id),
        hostId: text(row.host_id),
        sessionId: text(row.session_id),
        parentId: text(row.parent_id),
        sourceSessionId: text(row.source_session),
        outside: Number(row.outside) === 1,
      })
    }
    return { rows: [...rows.values()], tails, starts }
  }
}

const requestValues = (row: BotRequestRow) =>
  [
    row.id,
    row.botId,
    row.hostId,
    row.sessionId,
    row.taskId,
    row.open ? 1 : 0,
    row.archived ? 1 : 0,
    row.createdAt,
    row.updatedAt,
    row.parentId,
    row.sourceSessionId,
    row.threadId,
    row.outside ? 1 : 0,
    row.json,
  ] as const

const callValues = (row: BotWebhookCallRow) =>
  [row.webhookId, row.id, row.botId, row.at, row.json] as const

function pageOf(
  found: readonly Record<string, unknown>[],
  limit: number,
): { rows: string[]; before: BotPageCursor | null } {
  const page = found.slice(0, limit)
  const last = page.at(-1)
  return {
    rows: page.map((row) => String(row.json)),
    before: found.length > limit && last ? { at: Number(last.at), id: String(last.id) } : null,
  }
}
