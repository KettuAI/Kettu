// The rows of Kettu's databases that are stored by a project's path. A project may have thousands
// of paths, one for each worktree, and hundreds of thousands of rows without an index on them, so
// every table is read a fixed number of times, however many paths there are.

import type { DatabaseSync } from 'node:sqlite'
import { moveJson, movePath, type PathMove } from './rule'

type Db = Pick<DatabaseSync, 'prepare' | 'exec'>
type Column = readonly [table: string, column: string]

/** Columns that hold a project's path, by database and table. */
const PATHS: Record<string, readonly Column[]> = {
  'threads.db': [
    ['artifacts', 'project'],
    ['workflow_tasks', 'project_path'],
    ['autofix_watches', 'project_path'],
  ],
  'usage.db': [
    ['usage', 'project'],
    ['totals', 'project'],
  ],
  'bots.db': [],
}

/** Keyed by the path, so its rows are merged instead of updated. */
const MERGED: Record<string, readonly Column[]> = { 'usage.db': [['buckets', 'project']] }

/**
 * Tables too large to read while the host works for the user, with the sums that count their rows
 * by path as well: a project's usage may be most of a file of hundreds of megabytes.
 */
const COUNTED: Record<string, readonly [table: string, column: string, rows: string]> = {
  usage: ['buckets', 'project', 'rows'],
}

/** Columns that hold a record as JSON with paths in it, with the table's key. */
const RECORDS: Record<string, readonly (readonly [table: string, key: string, column: string])[]> =
  {
    'threads.db': [
      ['threads', 'session_id', 'session_json'],
      ['workflow_tasks', 'task_id', 'json'],
    ],
    'bots.db': [['requests', 'id', 'json']],
  }

export const DATABASES = Object.keys(PATHS)

/** A changed row may touch its own page, one it grows into, and two of its indexes. */
const PAGES_PER_ROW = 4

export function columnsOf(db: Db, table: string): string[] {
  return db
    .prepare('SELECT name FROM pragma_table_info(?)')
    .all(table)
    .map((row) => String(row.name))
}

const hasColumn = (db: Db, [table, column]: Column): boolean =>
  columnsOf(db, table).includes(column)

/** Where each stored path that moves goes, as each is now: none is followed any further. */
function movesIn(db: Db, columns: readonly Column[], move: PathMove): Map<string, string> {
  const out = new Map<string, string>()
  for (const [table, column] of columns) {
    for (const row of db.prepare(`SELECT DISTINCT ${column} AS value FROM ${table}`).iterate()) {
      if (typeof row.value !== 'string' || out.has(row.value)) continue
      const to = movePath(row.value, move)
      if (to !== null && to !== row.value) out.set(row.value, to)
    }
  }
  return out
}

/**
 * How many rows of a table belong to a path that moves, or the sum of its column `rows` over them.
 * Writes nothing, not even for a while.
 */
export function countRowsThatMove(db: Db, column: Column, move: PathMove, rows?: string): number {
  if (!hasColumn(db, column)) return 0
  const paths = [...movesIn(db, [column], move).keys()]
  if (paths.length === 0) return 0
  const [table, name] = column
  const row = db
    .prepare(
      `SELECT ${rows ? `TOTAL(${rows})` : 'COUNT(*)'} AS n FROM ${table}
       WHERE ${name} IN (SELECT value FROM json_each(?))`,
    )
    .get(JSON.stringify(paths))
  return Number(row?.n ?? 0)
}

/** The most the change may write in the database `name`, in bytes. Reads no record's content. */
export function bytesThatMove(db: Db, name: string, move: PathMove): number {
  const page = Number(db.prepare('PRAGMA page_size').get()?.page_size ?? 4096)
  let rows = 0
  let bytes = 0
  for (const column of [...(PATHS[name] ?? []), ...(MERGED[name] ?? [])]) {
    const [table, path, sum] = COUNTED[column[0]] ?? column
    rows += hasColumn(db, [table, path])
      ? countRowsThatMove(db, [table, path], move, sum)
      : countRowsThatMove(db, column, move)
  }
  for (const [table, , column] of RECORDS[name] ?? []) {
    if (!hasColumn(db, [table, column])) continue
    const all = db
      .prepare(`SELECT COUNT(*) AS n, TOTAL(octet_length(${column})) AS size FROM ${table}`)
      .get()
    rows += Number(all?.n ?? 0)
    bytes += Number(all?.size ?? 0)
  }
  return rows * PAGES_PER_ROW * page + bytes
}

/** Moves the paths in the database `name`, inside the caller's transaction. */
export function moveRows(db: Db, name: string, move: PathMove): void {
  const updated = (PATHS[name] ?? []).filter((column) => hasColumn(db, column))
  const merged = (MERGED[name] ?? []).filter((column) => hasColumn(db, column))
  const moves = movesIn(db, [...updated, ...merged], move)
  if (moves.size > 0) {
    db.exec('CREATE TEMP TABLE path_moves (was TEXT PRIMARY KEY, now TEXT NOT NULL) WITHOUT ROWID')
    db.prepare(
      `INSERT INTO temp.path_moves (was, now)
       SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)`,
    ).run(JSON.stringify([...moves]))
    for (const [table, column] of updated) {
      // One statement gives each row its new path from the one it had, so none moves twice.
      db.exec(`
        UPDATE ${table}
        SET ${column} = (SELECT now FROM temp.path_moves WHERE was = ${table}.${column})
        WHERE ${column} IN (SELECT was FROM temp.path_moves)`)
    }
    for (const column of merged) mergeRows(db, column)
    db.exec('DROP TABLE temp.path_moves')
  }
  for (const record of RECORDS[name] ?? []) moveRecords(db, record, move)
}

/**
 * Rows that have the same key once their path moved become one, with the sums of both. They are
 * taken out first: a path that moves may be where another one goes.
 */
function mergeRows(db: Db, [table, path]: Column): void {
  const columns = columnsOf(db, table)
  const key = db
    .prepare('SELECT name FROM pragma_table_info(?) WHERE pk > 0')
    .all(table)
    .map((row) => String(row.name))
  const sums = columns.filter((column) => !key.includes(column))
  const all = columns.join(', ')
  db.exec(`
    CREATE TEMP TABLE merged_rows AS
      SELECT ${columns.map((column) => (column === path ? `now AS ${path}` : column)).join(', ')}
      FROM ${table} JOIN temp.path_moves ON was = ${path};
    DELETE FROM ${table} WHERE ${path} IN (SELECT was FROM temp.path_moves);
    INSERT INTO ${table} (${all}) SELECT ${all} FROM temp.merged_rows WHERE true
      ON CONFLICT (${key.join(', ')}) DO UPDATE SET
        ${sums.map((column) => `${column} = ${column} + excluded.${column}`).join(', ')};
    DROP TABLE temp.merged_rows;`)
}

/** Each record is found by its key and rewritten here, since only the rule knows its paths. */
function moveRecords(
  db: Db,
  [table, key, column]: readonly [string, string, string],
  move: PathMove,
): void {
  if (!hasColumn(db, [table, column])) return
  // One record at a time, since all of them together may take a lot of memory.
  const keys: string[] = []
  for (const row of db.prepare(`SELECT ${key} AS key, ${column} AS json FROM ${table}`).iterate()) {
    const value = parsed(row.json)
    if (moveJson(value, move) !== value) keys.push(String(row.key))
  }
  const get = db.prepare(`SELECT ${column} AS json FROM ${table} WHERE ${key} = ?`)
  const set = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${key} = ?`)
  for (const id of keys) {
    set.run(JSON.stringify(moveJson(parsed(get.get(id)?.json), move)), id)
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
