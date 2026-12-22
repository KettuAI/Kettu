// The parts of Kettu's databases stored by a project's path. What was said in a thread stays as it
// is; only the records that say where a session, task, artifact or cost belongs move.
//
// A database can have many gigabytes and the rows that move a few megabytes, so they are changed in
// place. Each database notes the change in the same transaction that makes it. SQLite cannot commit
// two databases in WAL mode as one, attached or not, so a process that dies between them leaves one
// changed; the note says which, and the change goes on with the other.

import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { FileError, Interrupted, StuckError } from './journal'
import { moveJson, movePath, type PathMove } from './rule'

/** Columns that hold a project's path, by database and table. */
const PATHS: Record<string, readonly (readonly [table: string, column: string])[]> = {
  'threads.db': [
    ['artifacts', 'project'],
    ['workflow_tasks', 'project_path'],
    ['autofix_watches', 'project_path'],
  ],
  'usage.db': [
    ['usage', 'project'],
    ['totals', 'project'],
  ],
}

/** Keyed by the path, so its rows are merged instead of updated. */
const BUCKETS = ['buckets', 'project'] as const

/** Columns that hold a record as JSON with paths in it, with the table's key. */
const RECORDS: Record<string, readonly (readonly [table: string, key: string, column: string])[]> =
  {
    'threads.db': [
      ['threads', 'session_id', 'session_json'],
      ['workflow_tasks', 'task_id', 'json'],
    ],
  }

const DATABASES = Object.keys(PATHS)

/** The changes made to this database. Versions that do not know the table never look at it. */
const MADE = 'project_moves'

/** Longer than another program's short write; a database that stays in use fails the change. */
const BUSY_MS = 5000

/** A changed row may touch its own page, one it grows into, and two of its indexes. */
const PAGES_PER_ROW = 4

export interface DatabaseOptions {
  /** Called before each step that touches a database; the tests fail there. */
  step?(name: string): void
  /** How long to wait for a database another connection writes to. */
  busyMs?: number
}

/** The databases of the state folder that are there, in the order they are changed. */
const databasesIn = (state: string): { name: string; file: string }[] =>
  DATABASES.map((name) => ({ name, file: path.join(state, name) })).filter(({ file }) =>
    existsSync(file),
  )

function columnsOf(db: DatabaseSync, table: string): string[] {
  return db
    .prepare('SELECT name FROM pragma_table_info(?)')
    .all(table)
    .map((row) => String(row.name))
}

/** The distinct values of a column that move, with where each goes. */
function movesIn(
  db: DatabaseSync,
  table: string,
  column: string,
  move: PathMove,
): { from: string; to: string }[] {
  if (!columnsOf(db, table).includes(column)) return []
  const out: { from: string; to: string }[] = []
  for (const row of db.prepare(`SELECT DISTINCT ${column} AS value FROM ${table}`).all()) {
    if (typeof row.value !== 'string') continue
    const to = movePath(row.value, move)
    if (to !== null && to !== row.value) out.push({ from: row.value, to })
  }
  return out
}

/** The costs of one quarter hour under both paths become one row, since the path is in its key. */
function moveBuckets(db: DatabaseSync, move: PathMove): void {
  const columns = columnsOf(db, 'buckets')
  if (!columns.includes('project')) return
  const key = db
    .prepare('SELECT name FROM pragma_table_info(?) WHERE pk > 0')
    .all('buckets')
    .map((row) => String(row.name))
  const sums = columns.filter((column) => !key.includes(column))
  const merge = db.prepare(`
    INSERT INTO buckets (${columns.join(', ')})
    SELECT ${columns.map((column) => (column === 'project' ? '?' : column)).join(', ')}
    FROM buckets WHERE project = ?
    ON CONFLICT (${key.join(', ')}) DO UPDATE SET
      ${sums.map((column) => `${column} = ${column} + excluded.${column}`).join(', ')}`)
  const drop = db.prepare('DELETE FROM buckets WHERE project = ?')
  for (const { from, to } of movesIn(db, 'buckets', 'project', move)) {
    merge.run(to, from)
    drop.run(from)
  }
}

/** Moves the paths in the database `name`, inside the caller's transaction. */
function moveRows(db: DatabaseSync, name: string, move: PathMove): void {
  for (const [table, column] of PATHS[name] ?? []) {
    const update = movesIn(db, table, column, move)
    if (update.length === 0) continue
    const set = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`)
    for (const { from, to } of update) set.run(to, from)
  }
  for (const [table, key, column] of RECORDS[name] ?? []) {
    if (!columnsOf(db, table).includes(column)) continue
    // One record at a time, since all of them together may take a lot of memory.
    const keys: string[] = []
    for (const row of db
      .prepare(`SELECT ${key} AS key, ${column} AS json FROM ${table}`)
      .iterate()) {
      const value = parsed(row.json)
      if (moveJson(value, move) !== value) keys.push(String(row.key))
    }
    const get = db.prepare(`SELECT ${column} AS json FROM ${table} WHERE ${key} = ?`)
    const set = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${key} = ?`)
    for (const id of keys) {
      set.run(JSON.stringify(moveJson(parsed(get.get(id)?.json), move)), id)
    }
  }
  if (name === 'usage.db') moveBuckets(db, move)
}

function isMade(db: DatabaseSync, id: string): boolean {
  if (columnsOf(db, MADE).length === 0) return false
  return db.prepare(`SELECT 1 FROM ${MADE} WHERE id = ?`).get(id) !== undefined
}

function close(db: DatabaseSync): void {
  try {
    db.close()
  } catch {
    // What was committed is in its log, and what was not is gone either way.
  }
}

/**
 * Whether any database in `state` has the change `id`. Then it can only be finished, as a
 * committed database does not go back. Throws when one cannot be read.
 */
export function anyMade(state: string, id: string): boolean {
  return databasesIn(state).some(({ file }) => {
    const db = new DatabaseSync(file)
    try {
      db.exec(`PRAGMA busy_timeout = ${BUSY_MS}`)
      return isMade(db, id)
    } finally {
      close(db)
    }
  })
}

/**
 * Makes the change `id` in every database of `state` that does not have it yet. Everything that
 * can fail comes before the first commit, and then none is changed. When one was committed and
 * another cannot be, it throws a `StuckError`.
 */
export function moveDatabases(
  state: string,
  id: string,
  move: PathMove,
  { step, busyMs = BUSY_MS }: DatabaseOptions = {},
): void {
  const open: { name: string; file: string; db: DatabaseSync }[] = []
  let at = state
  let begun = false
  let committing = false
  try {
    for (const { name, file } of databasesIn(state)) {
      at = file
      step?.(`database change ${name}`)
      const db = new DatabaseSync(file)
      open.push({ name, file, db })
      // A commit has to be on the disk itself before the journal says that the change is made.
      db.exec(
        `PRAGMA busy_timeout = ${busyMs}; PRAGMA synchronous = FULL; PRAGMA fullfsync = 1;
         BEGIN IMMEDIATE`,
      )
      if (isMade(db, id)) {
        begun = true
        db.exec('ROLLBACK')
        open.pop()
        close(db)
        continue
      }
      moveRows(db, name, move)
      db.exec(`CREATE TABLE IF NOT EXISTS ${MADE} (id TEXT PRIMARY KEY NOT NULL)`)
      db.prepare(`INSERT INTO ${MADE} (id) VALUES (?)`).run(id)
    }
    for (const { name, file, db } of open) {
      at = file
      step?.(`database commit ${name}`)
      committing = true
      db.exec('COMMIT')
      begun = true
      committing = false
    }
  } catch (error) {
    // Closing a connection rolls back what it did not commit.
    for (const { db } of open.splice(0)) close(db)
    if (error instanceof Interrupted) throw error
    if (committing && !begun) begun = madeAfterAll(state, id)
    throw begun ? new StuckError(at, error, 'forward') : new FileError(at, error)
  } finally {
    for (const { db } of open) close(db)
  }
}

/** After a commit that failed: the database itself says whether it counts, and no answer is a yes. */
function madeAfterAll(state: string, id: string): boolean {
  try {
    return anyMade(state, id)
  } catch {
    return true
  }
}

/** A record that does not read is left as it is, as its store does. */
function parsed(json: unknown): unknown {
  try {
    return JSON.parse(String(json)) as unknown
  } catch {
    return null
  }
}

const sizeOf = (file: string): number => statSync(file, { throwIfNoEntry: false })?.size ?? 0

/**
 * How much room the change takes in the databases of `state`, at most: the pages of the rows that
 * may change, once in the log and once where the database grows. It does not grow
 * with what else a database holds. Reads only, and no record's content.
 */
export function databaseRoom(state: string, move: PathMove): number {
  let room = 0
  for (const { name, file } of databasesIn(state)) {
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      db.exec('PRAGMA busy_timeout = 2000')
      const page = Number(db.prepare('PRAGMA page_size').get()?.page_size ?? 4096)
      let rows = 0
      let bytes = 0
      const paths = [...(PATHS[name] ?? []), ...(name === 'usage.db' ? [BUCKETS] : [])]
      for (const [table, column] of paths) rows += rowsThatMove(db, table, column, move)
      for (const [table, , column] of RECORDS[name] ?? []) {
        if (!columnsOf(db, table).includes(column)) continue
        const all = db
          .prepare(`SELECT COUNT(*) AS n, TOTAL(octet_length(${column})) AS size FROM ${table}`)
          .get()
        rows += Number(all?.n ?? 0)
        bytes += Number(all?.size ?? 0)
      }
      // What is in the log already goes into the database when it is closed.
      room += 2 * Math.min(rows * PAGES_PER_ROW * page + bytes, sizeOf(file))
      room += sizeOf(`${file}-wal`)
    } catch (error) {
      throw new FileError(file, error)
    } finally {
      close(db)
    }
  }
  return room
}

function rowsThatMove(db: DatabaseSync, table: string, column: string, move: PathMove): number {
  let count = 0
  for (const { from } of movesIn(db, table, column, move)) {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).get(from)
    count += Number(row?.n ?? 0)
  }
  return count
}

/** How many rows of `table` in the thread database belong to a path that moves. */
export function countRows(
  file: string,
  tables: readonly (readonly [table: string, column: string])[],
  move: PathMove,
): number[] {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 2000')
    return tables.map(([table, column]) => rowsThatMove(db, table, column, move))
  } finally {
    db.close()
  }
}
