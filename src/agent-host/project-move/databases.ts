// The parts of Kettu's databases stored by a project's path. What was said in a thread stays as it
// is; only the records that say where a session, task, artifact or cost belongs move.

import { rm, stat } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { transaction } from '../sqlite'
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

/** Columns that hold a record as JSON with paths in it, with the table's key. */
const RECORDS: Record<string, readonly (readonly [table: string, key: string, column: string])[]> =
  {
    'threads.db': [
      ['threads', 'session_id', 'session_json'],
      ['workflow_tasks', 'task_id', 'json'],
      ['routine_runs', 'run_id', 'json'],
    ],
  }

export const DATABASES = Object.keys(PATHS)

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

/** Moves the paths in the database at `file`, a copy named `name` in the state folder. */
export function moveDatabase(file: string, name: string, move: PathMove): void {
  const db = new DatabaseSync(file)
  try {
    transaction(db, () => {
      for (const [table, column] of PATHS[name] ?? []) {
        const update = movesIn(db, table, column, move)
        if (update.length === 0) continue
        const set = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`)
        for (const { from, to } of update) set.run(to, from)
      }
      for (const [table, key, column] of RECORDS[name] ?? []) {
        if (!columnsOf(db, table).includes(column)) continue
        const set = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${key} = ?`)
        for (const row of db
          .prepare(`SELECT ${key} AS key, ${column} AS json FROM ${table}`)
          .all()) {
          const value = parsed(row.json)
          const moved = moveJson(value, move)
          if (moved !== value) set.run(JSON.stringify(moved), row.key as string)
        }
      }
      if (name === 'usage.db') moveBuckets(db, move)
    })
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } finally {
    db.close()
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

/**
 * Writes what a host that ended early left in the write-ahead log into the database itself, so
 * the file alone is the whole database and can be copied and replaced.
 */
export async function settleDatabase(file: string): Promise<void> {
  const waiting = await stat(`${file}-wal`).then(
    (info) => info.size,
    () => 0,
  )
  if (waiting > 0) {
    const db = new DatabaseSync(file)
    try {
      db.exec('PRAGMA busy_timeout = 5000')
      const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
      if (Number(row?.busy ?? 0) !== 0) throw new Error(`${file} is in use`)
    } finally {
      db.close()
    }
  }
  // Emptied, they belong to nothing, and the database that takes the place must not meet them.
  for (const side of ['-wal', '-shm']) await rm(`${file}${side}`, { force: true })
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
    return tables.map(([table, column]) => {
      let count = 0
      for (const { from } of movesIn(db, table, column, move)) {
        const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).get(from)
        count += Number(row?.n ?? 0)
      }
      return count
    })
  } finally {
    db.close()
  }
}
