// The search index: the text of finished user messages and agent replies, kept in a file of its
// own beside the thread database. It is derived data: the file can be deleted and built again.
// node:sqlite is synchronous, so this runs in the thread workers, never on the host's event loop.

import { mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync, type SQLOutputValue, type StatementSync } from 'node:sqlite'
import { countMatchSpans, foldBulk } from '@shared/search-fold'
import { transaction } from '../sqlite'
import { foldWal, foldWalToClose } from '../wal'
import type { IndexedMessage } from './messages'
import { snippetOf } from './snippet'

/** 索引库表与存储格式版本；升级格式时使用独立文件名，便于安全重建并释放旧版膨胀库空间。 */
export const INDEX_FORMAT = 5
export const INDEX_FILE = `search-${INDEX_FORMAT}.db`

// A word of fewer characters has no trigram, so it is matched by `instr` instead.
const TRIGRAM = 3
// 限制单连接页缓存上限为 16 MB，并将临时表落盘，防止检索操作推高工作线程内存。
const SEARCH_DB_CACHE_PRAGMAS = 'PRAGMA cache_size = -16000; PRAGMA temp_store = FILE;'
// SQLite PRAGMA auto_vacuum 的枚举值：2 表示 INCREMENTAL。
const AUTO_VACUUM_INCREMENTAL = 2
// 单次增量回收最多搬运的空闲页数，与 threads/db.ts 惯例一致，避免阻塞 writer worker。
const INCREMENTAL_VACUUM_PAGES = 200

const SQLITE_CORRUPT = 11
const SQLITE_NOTADB = 26
const SQLITE_CANTOPEN = 14

// `source` holds when each session's thread last changed as the index last saw it: the index of
// a session is current when that matches the thread database's own mark. `global` is 1 for
// user/agent messages and conversational cards indexed in FTS5, and 0 for in-session-only tool
// steps and thoughts scanned by `findIn` (which only reads `folded`, so `text` stays empty).
const TABLES = `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT, WITHOUT ROWID;
  CREATE TABLE source (session_id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL) STRICT, WITHOUT ROWID;
  CREATE TABLE message (
    id         INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL,
    pos        INTEGER NOT NULL,
    entry_id   TEXT NOT NULL,
    role       TEXT NOT NULL,
    global     INTEGER NOT NULL,
    text       TEXT NOT NULL,
    folded     TEXT NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX message_by_pos ON message (session_id, pos);
`

// The trigram index over globally searchable rows, kept by the triggers as entries come and go.
const FTS = `
  CREATE VIRTUAL TABLE message_fts USING fts5(
    folded, content = 'message', content_rowid = 'id', tokenize = 'trigram');
  CREATE TRIGGER message_ai AFTER INSERT ON message WHEN new.global = 1 BEGIN
    INSERT INTO message_fts (rowid, folded) VALUES (new.id, new.folded);
  END;
  CREATE TRIGGER message_ad AFTER DELETE ON message WHEN old.global = 1 BEGIN
    INSERT INTO message_fts (message_fts, rowid, folded) VALUES ('delete', old.id, old.folded);
  END;
  CREATE TRIGGER message_au_del BEFORE UPDATE ON message WHEN old.global = 1 BEGIN
    INSERT INTO message_fts (message_fts, rowid, folded) VALUES ('delete', old.id, old.folded);
  END;
  CREATE TRIGGER message_au_ins AFTER UPDATE ON message WHEN new.global = 1 BEGIN
    INSERT INTO message_fts (rowid, folded) VALUES (new.id, new.folded);
  END;
`

type Row = Record<string, SQLOutputValue>
export type IndexLog = (level: 'info' | 'warn' | 'error', message: string) => void

/** A session with messages that hold every word of a search, and its latest such message. */
export interface Candidate {
  sessionId: string
  pos: number
  /** How many of its messages hold every word. */
  matches: number
  /** When its thread last changed, which orders candidates. */
  updatedAt: number
}

export interface SnippetPick {
  sessionId: string
  pos: number
}

export interface Snippet extends SnippetPick {
  entryId: string
  role: 'user' | 'agent'
  snippet: string
}

/** A message of one session that holds every word of a search. */
export interface SessionMatch {
  pos: number
  entryId: string
  role: 'user' | 'agent'
  /** How many matching occurrences appear in this message. */
  occurrences: number
}

/** How far a build of the whole index has come: sessions done of the sessions it started with. */
export interface BuildProgress {
  done: number
  total: number
}

function resultCode(error: unknown): number | null {
  const errcode = (error as { errcode?: unknown } | null)?.errcode
  return typeof errcode === 'number' ? errcode & 0xff : null
}

/** Whether the file is damaged, or not an index of this format: it is built again. */
export function isIndexDamaged(error: unknown): boolean {
  const code = resultCode(error)
  return code === SQLITE_CORRUPT || code === SQLITE_NOTADB || error instanceof WrongIndexError
}

class WrongIndexError extends Error {}

/**
 * Whether this SQLite can run the trigram index a file already has. A file made by a Node.js
 * with FTS5 can be opened by one without (22.13 to 22.15): reads of the messages still work, but
 * every write fires a trigger into a module that is not there.
 */
function runsTrigram(db: DatabaseSync): boolean {
  try {
    db.prepare('SELECT 1 FROM message_fts LIMIT 0')
    return true
  } catch (error) {
    if (/no such (module|tokenizer)/i.test(message(error))) return false
    throw error
  }
}

/** An FTS5 phrase that matches `word` as it stands. */
const phrase = (word: string): string => `"${word.replace(/"/g, '""')}"`

const FINAL_SIGMA = '\u03c2'
const FINAL_SIGMA_RE = /\u03c2/g
const MEDIAL_SIGMA = '\u03c3'
const MAX_FTS_SIGMA_EXPANSION = 4

function normalizeSigma(text: string): string {
  return text.includes(FINAL_SIGMA) ? text.replace(FINAL_SIGMA_RE, MEDIAL_SIGMA) : text
}

/**
 * Expands a folded query word across `σ`/`ς` positions for FTS5 MATCH so pre-existing indexes
 * written before final-sigma folding still match without rebuilding. Returns null when a word has
 * too many sigmas to expand cleanly, letting the caller fall back to `instr`.
 */
function sigmaFtsVariants(word: string): string[] | null {
  const positions: number[] = []
  for (let i = 0; i < word.length; i++) {
    if (word[i] === MEDIAL_SIGMA) positions.push(i)
  }
  if (positions.length === 0) return [word]
  if (positions.length > MAX_FTS_SIGMA_EXPANSION) return null
  const out: string[] = []
  const total = 1 << positions.length
  for (let mask = 0; mask < total; mask++) {
    const units = word.split('')
    for (let bit = 0; bit < positions.length; bit++) {
      if (mask & (1 << bit)) units[positions[bit]!] = FINAL_SIGMA
    }
    out.push(units.join(''))
  }
  return out
}

function foldedInstrCondition(word: string): string {
  return word.includes(MEDIAL_SIGMA)
    ? `instr(replace(folded, '${FINAL_SIGMA}', '${MEDIAL_SIGMA}'), ?) > 0`
    : 'instr(folded, ?) > 0'
}

export class SearchIndex {
  private readonly statements = new Map<string, StatementSync>()
  private closed = false

  private constructor(
    private readonly db: DatabaseSync,
    private readonly file: string,
    /** Whether the trigram index exists; without it every word is matched by `instr`. */
    readonly hasFts: boolean,
    private readonly readOnly: boolean,
  ) {}

  /**
   * Opens the index for writing, making it when there is none. A file that is damaged or of
   * another format is deleted and made again, which loses nothing: the index is derived.
   */
  static open(file: string, log: IndexLog, options: { fts?: boolean } = {}): SearchIndex {
    mkdirSync(path.dirname(file), { recursive: true })
    const fts = options.fts ?? true
    try {
      return SearchIndex.connect(file, log, fts)
    } catch (error) {
      if (!isIndexDamaged(error)) throw error
      log('warn', `Search index ${path.basename(file)} is unusable, built again: ${message(error)}`)
      SearchIndex.remove(file)
      return SearchIndex.connect(file, log, fts)
    }
  }

  /**
   * Opens the index for reading; null when there is no file, or it is not ready: the writer may
   * be making it, or it is damaged and the writer will make it again.
   */
  static openReader(file: string, log: IndexLog): SearchIndex | null {
    let db: DatabaseSync | null = null
    try {
      db = new DatabaseSync(file, { readOnly: true })
      db.exec(`PRAGMA busy_timeout = 5000; ${SEARCH_DB_CACHE_PRAGMAS}`)
      const { fts } = SearchIndex.readMeta(db)
      return new SearchIndex(db, file, fts && runsTrigram(db), true)
    } catch (error) {
      db?.close()
      if (resultCode(error) !== SQLITE_CANTOPEN) {
        log('info', `Search index is not readable yet: ${message(error)}`)
      }
      return null
    }
  }

  /** Deletes the file with its journal files. */
  static remove(file: string): void {
    for (const name of [file, `${file}-wal`, `${file}-shm`]) {
      rmSync(name, { force: true, maxRetries: 3, retryDelay: 20 })
    }
  }

  /** Deletes index files left behind by earlier formats in the same directory. */
  static removeObsolete(dir: string): void {
    for (let version = 1; version < INDEX_FORMAT; version++) {
      SearchIndex.remove(path.join(dir, `search-${version}.db`))
    }
  }

  private static readMeta(db: DatabaseSync): { fts: boolean } {
    let rows: Row[]
    try {
      rows = db.prepare('SELECT key, value FROM meta').all()
    } catch (error) {
      if (isIndexDamaged(error)) throw error
      throw new WrongIndexError(`no meta table: ${message(error)}`)
    }
    const meta = new Map(rows.map((row) => [String(row.key), String(row.value)]))
    if (meta.get('format') !== String(INDEX_FORMAT)) {
      throw new WrongIndexError(`format ${meta.get('format') ?? 'none'}, not ${INDEX_FORMAT}`)
    }
    return { fts: meta.get('fts') === '1' }
  }

  private static connect(file: string, log: IndexLog, withFts: boolean): SearchIndex {
    const db = new DatabaseSync(file)
    try {
      db.exec('PRAGMA busy_timeout = 5000')
      const empty = db.prepare('SELECT count(*) AS n FROM sqlite_master').get()?.n === 0
      if (!empty) {
        db.exec(
          `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; ${SEARCH_DB_CACHE_PRAGMAS}`,
        )
        const { fts } = SearchIndex.readMeta(db)
        const autoVacuum = Number(db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum ?? 0)
        if (autoVacuum !== AUTO_VACUUM_INCREMENTAL) {
          throw new WrongIndexError(
            `auto_vacuum is ${autoVacuum}, not incremental (${AUTO_VACUUM_INCREMENTAL})`,
          )
        }
        if (fts && !runsTrigram(db)) {
          throw new WrongIndexError('its trigram index needs an FTS5 this SQLite does not have')
        }
        return new SearchIndex(db, file, fts, false)
      }
      // auto_vacuum 仅在首次建表与写入页头之前设置才生效。
      db.exec('PRAGMA auto_vacuum = INCREMENTAL')
      const autoVacuum = Number(db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum ?? 0)
      if (autoVacuum !== AUTO_VACUUM_INCREMENTAL) {
        throw new WrongIndexError(
          `empty database has auto_vacuum ${autoVacuum}, not incremental (${AUTO_VACUUM_INCREMENTAL})`,
        )
      }
      db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; ${SEARCH_DB_CACHE_PRAGMAS}`)
      db.exec('BEGIN')
      db.exec(TABLES)
      let fts = false
      try {
        if (withFts) db.exec(FTS)
        fts = withFts
      } catch (error) {
        log('warn', `Search index has no trigram index, words are scanned: ${message(error)}`)
      }
      const put = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)')
      put.run('format', String(INDEX_FORMAT))
      put.run('fts', fts ? '1' : '0')
      db.exec('COMMIT')
      return new SearchIndex(db, file, fts, false)
    } catch (error) {
      db.close()
      throw error
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.statements.clear()
    this.db.close()
  }

  private sql(text: string): StatementSync {
    let statement = this.statements.get(text)
    if (!statement) this.statements.set(text, (statement = this.db.prepare(text)))
    return statement
  }

  private transaction<T>(run: () => T): T {
    return transaction(this.db, run)
  }

  // Writing.

  private upsert(sessionId: string, messages: readonly IndexedMessage[]): void {
    const insert = this.sql(`
      INSERT INTO message (session_id, pos, entry_id, role, global, text, folded)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (session_id, pos) DO UPDATE SET
        entry_id = excluded.entry_id, role = excluded.role, global = excluded.global,
        text = excluded.text, folded = excluded.folded
      WHERE entry_id IS NOT excluded.entry_id
        OR role IS NOT excluded.role
        OR global IS NOT excluded.global
        OR text IS NOT excluded.text
        OR folded IS NOT excluded.folded`)
    for (const { pos, entryId, role, text, global } of messages) {
      const isGlobal = global === false ? 0 : 1
      const storedText = isGlobal === 1 ? text : ''
      insert.run(sessionId, pos, entryId, role, isGlobal, storedText, foldBulk(text))
    }
  }

  /**
   * Applies what a write of a session changed: drops entries from `cut` on if set, puts the
   * messages at their positions, and drops the positions that hold none. When `mark` is non-null,
   * the mark moves to `to` only when the session was current at `from` (null for a session the
   * write created), since otherwise changes before it are still missing. Passing `mark = null`
   * leaves `source.updated_at` untouched so deferred streaming writes remain recoverable on crash.
   */
  apply(
    sessionId: string,
    changes: { upserts: readonly IndexedMessage[]; removed: readonly number[]; cut?: number },
    mark: { from: number | null; to: number } | null,
  ): void {
    const hasCut = changes.cut !== undefined
    if (changes.upserts.length === 0 && changes.removed.length === 0 && !hasCut && mark === null) {
      return
    }
    this.transaction(() => {
      if (hasCut) {
        this.sql('DELETE FROM message WHERE session_id = ? AND pos >= ?').run(
          sessionId,
          changes.cut!,
        )
      }
      this.upsert(sessionId, changes.upserts)
      const drop = this.sql('DELETE FROM message WHERE session_id = ? AND pos = ?')
      for (const pos of changes.removed) drop.run(sessionId, pos)
      if (mark === null) return
      if (mark.from === null) {
        this.sql(
          `INSERT INTO source (session_id, updated_at) VALUES (?, ?)
           ON CONFLICT (session_id) DO UPDATE SET updated_at = excluded.updated_at`,
        ).run(sessionId, mark.to)
      } else {
        this.sql('UPDATE source SET updated_at = ? WHERE session_id = ? AND updated_at = ?').run(
          mark.to,
          sessionId,
          mark.from,
        )
      }
    })
  }

  /** Replaces everything a session has with these messages, as after its thread was rewritten. */
  replace(sessionId: string, messages: readonly IndexedMessage[], updatedAt: number): void {
    let deleted = 0
    this.transaction(() => {
      deleted = Number(this.sql('DELETE FROM message WHERE session_id = ?').run(sessionId).changes)
      this.upsert(sessionId, messages)
      this.setMark(sessionId, updatedAt)
    })
    if (deleted > 0) this.reclaim()
  }

  /** Drops a session's messages before they are read in again; its mark stays until then. */
  clear(sessionId: string): void {
    this.sql('DELETE FROM message WHERE session_id = ?').run(sessionId)
  }

  /** Puts messages read from the thread database, idempotently. */
  add(sessionId: string, messages: readonly IndexedMessage[]): void {
    this.transaction(() => this.upsert(sessionId, messages))
  }

  setMark(sessionId: string, updatedAt: number): void {
    this.sql(
      `INSERT INTO source (session_id, updated_at) VALUES (?, ?)
       ON CONFLICT (session_id) DO UPDATE SET updated_at = excluded.updated_at`,
    ).run(sessionId, updatedAt)
  }

  remove(sessionIds: readonly string[]): void {
    if (sessionIds.length === 0) return
    let deleted = 0
    this.transaction(() => {
      const messages = this.sql('DELETE FROM message WHERE session_id = ?')
      const sources = this.sql('DELETE FROM source WHERE session_id = ?')
      for (const sessionId of sessionIds) {
        deleted += Number(messages.run(sessionId).changes)
        sources.run(sessionId)
      }
    })
    if (deleted > 0) this.reclaim()
  }

  /** 增量回收最多 `pages` 个空闲页，避免删除或重建会话索引后长期占据磁盘空间且不阻塞 writer worker。 */
  reclaim(pages = INCREMENTAL_VACUUM_PAGES): void {
    if (this.readOnly) return
    const count = Math.max(1, Math.trunc(pages))
    this.db.exec(`PRAGMA incremental_vacuum(${count})`)
  }

  /** Folds the WAL back into the main index file and truncates the WAL to zero bytes. */
  checkpointTruncate(): void {
    if (this.readOnly) return
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  }

  /** Runs a non-blocking passive WAL checkpoint so reclaimed pages can truncate on disk. */
  checkpointPassive(): void {
    if (this.readOnly) return
    this.db.exec('PRAGMA wal_checkpoint(PASSIVE)')
  }

  /** Releases unused SQLite page cache memory while idle; safe no-op if closed. */
  shrinkMemory(): void {
    if (this.closed) return
    try {
      this.db.exec('PRAGMA shrink_memory')
    } catch {
      // Ignore closed or unavailable handles during idle memory shrink.
    }
  }

  /** Folds the WAL into the file once it is over `minBytes`; false when a reader is in the way. */
  foldWal(minBytes?: number): boolean {
    return this.readOnly || foldWal(this.db, this.file, minBytes)
  }

  /** Folds the WAL ahead of the last close, waiting only briefly for a reader. */
  foldWalToClose(): void {
    if (!this.readOnly) foldWalToClose(this.db)
  }

  /** 读取当前 SQLite 连接的空间与缓存参数（auto_vacuum/cache_size/temp_store 及页统计）。 */
  pragmas(): {
    autoVacuum: number
    cacheSize: number
    tempStore: number
    pageCount: number
    freelistCount: number
  } {
    return {
      autoVacuum: Number(this.sql('PRAGMA auto_vacuum').get()?.auto_vacuum ?? 0),
      cacheSize: Number(this.sql('PRAGMA cache_size').get()?.cache_size ?? 0),
      tempStore: Number(this.sql('PRAGMA temp_store').get()?.temp_store ?? 0),
      pageCount: Number(this.sql('PRAGMA page_count').get()?.page_count ?? 0),
      freelistCount: Number(this.sql('PRAGMA freelist_count').get()?.freelist_count ?? 0),
    }
  }

  /** When each indexed session's thread last changed, as the index saw it. */
  marks(): Map<string, number> {
    const rows = this.sql('SELECT session_id, updated_at FROM source').all()
    return new Map(rows.map((row) => [String(row.session_id), Number(row.updated_at)]))
  }

  mark(sessionId: string): number | null {
    const row = this.sql('SELECT updated_at FROM source WHERE session_id = ?').get(sessionId)
    return row ? Number(row.updated_at) : null
  }

  /** Records how far a build is, or that none is under way. */
  setBuild(progress: BuildProgress | null): void {
    this.transaction(() => {
      if (progress === null) {
        this.sql("DELETE FROM meta WHERE key IN ('build_done', 'build_total')").run()
        return
      }
      const put = this.sql(
        `INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      )
      put.run('build_done', String(progress.done))
      put.run('build_total', String(progress.total))
    })
  }

  // Reading.

  /** The build under way, or null when the index is complete. */
  build(): BuildProgress | null {
    const rows = this.sql(
      "SELECT key, value FROM meta WHERE key IN ('build_done', 'build_total')",
    ).all()
    const meta = new Map(rows.map((row) => [String(row.key), Number(row.value)]))
    const done = meta.get('build_done')
    const total = meta.get('build_total')
    return done === undefined || total === undefined ? null : { done, total }
  }

  /**
   * The sessions with a message that holds every one of `words`, which are folded, most recently
   * changed first, each with its latest such message and how many hold them.
   */
  find(words: readonly string[]): Candidate[] {
    if (words.length === 0) return []
    const normalized = words.map(normalizeSigma)
    const ftsClauses: string[] = []
    const scanWords: string[] = []
    for (const word of normalized) {
      if (this.hasFts && Array.from(word).length >= TRIGRAM) {
        const variants = sigmaFtsVariants(word)
        if (variants !== null) {
          ftsClauses.push(
            variants.length === 1 ? phrase(variants[0]!) : `(${variants.map(phrase).join(' OR ')})`,
          )
          continue
        }
      }
      scanWords.push(word)
    }
    const conditions: string[] = ['global = 1']
    const params: string[] = []
    if (ftsClauses.length > 0) {
      conditions.push('id IN (SELECT rowid FROM message_fts WHERE message_fts MATCH ?)')
      params.push(ftsClauses.join(' AND '))
    }
    for (const word of scanWords) {
      conditions.push(foldedInstrCondition(word))
      params.push(word)
    }
    const rows = this.sql(
      `
      SELECT found.session_id, found.pos, found.matches, source.updated_at
      FROM (
        SELECT session_id, max(pos) AS pos, count(*) AS matches FROM message
        WHERE ${conditions.join(' AND ')} GROUP BY session_id
      ) AS found JOIN source ON source.session_id = found.session_id
      ORDER BY source.updated_at DESC`,
    ).all(...params)
    return rows.map((row: Row) => ({
      sessionId: String(row.session_id),
      pos: Number(row.pos),
      matches: Number(row.matches),
      updatedAt: Number(row.updated_at),
    }))
  }

  /**
   * The messages of one session that hold every one of `words`, which are folded, oldest first.
   * A session holds a few hundred thousand characters at most, so its rows are scanned with
   * `instr` instead of finding the words in the whole index first. With more than `limit`
   * messages the newest are kept and `capped` is true. `among` holds the only positions to look at.
   */
  findIn(
    sessionId: string,
    words: readonly string[],
    limit: number,
    among?: ReadonlySet<number>,
  ): { matches: SessionMatch[]; capped: boolean } {
    if (words.length === 0) return { matches: [], capped: false }
    const normalized = words.map(normalizeSigma)
    const conditions = normalized.map(foldedInstrCondition)
    if (among) conditions.push('pos IN (SELECT value FROM json_each(?))')
    const params = among ? [...normalized, JSON.stringify([...among])] : normalized
    const rows = this.sql(
      `SELECT pos, entry_id, role, folded FROM message
       WHERE session_id = ? AND ${conditions.join(' AND ')} ORDER BY pos DESC LIMIT ?`,
    ).all(sessionId, ...params, limit + 1)
    const capped = rows.length > limit
    const matches = rows
      .slice(0, limit)
      .map((row: Row): SessionMatch => ({
        pos: Number(row.pos),
        entryId: String(row.entry_id),
        role: row.role === 'user' ? 'user' : 'agent',
        occurrences: Math.max(1, countMatchSpans(normalizeSigma(String(row.folded)), normalized)),
      }))
      .reverse()
    return { matches, capped }
  }

  /** The text around the first of `words` in each of the messages picked. */
  snippets(words: readonly string[], picks: readonly SnippetPick[]): Snippet[] {
    const read = this.sql(
      'SELECT entry_id, role, text, folded FROM message WHERE session_id = ? AND pos = ?',
    )
    const out: Snippet[] = []
    for (const { sessionId, pos } of picks) {
      const row = read.get(sessionId, pos)
      if (!row) continue
      const folded = String(row.folded)
      const text = String(row.text) || folded
      out.push({
        sessionId,
        pos,
        entryId: String(row.entry_id),
        role: row.role === 'user' ? 'user' : 'agent',
        snippet: snippetOf(text, folded, words[0]!),
      })
    }
    return out
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
