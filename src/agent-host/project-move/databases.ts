// The parts of Kettu's databases stored by a project's path. What was said in a thread stays as it
// is; only the records that say where a session, task, artifact or cost belongs move.
//
// A database can have many gigabytes and the rows that move a few megabytes, so they are changed in
// place. Each database notes the change in the same transaction that makes it. SQLite cannot commit
// several databases in WAL mode as one, attached or not, so a process that dies between them leaves
// some changed; the note says which, and the change goes on with the others.

import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { FileError, Interrupted, StuckError } from './journal'
import { bytesThatMove, columnsOf, countRowsThatMove, DATABASES, moveRows } from './rows'
import type { PathMove } from './rule'

/** The changes made to this database. Versions that do not know the table never look at it. */
const MADE = 'project_moves'

/** Longer than another program's short write; a database that stays in use fails the change. */
const BUSY_MS = 5000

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

const sizeOf = (file: string): number => statSync(file, { throwIfNoEntry: false })?.size ?? 0

/**
 * How much room the change takes in the databases of `state`, at most: the pages of the rows that
 * may change, once in the log and once for where the database grows and what SQLite sets aside
 * while it updates them. It does not grow with what else a database holds. Reads only, and no
 * record's content.
 */
export function databaseRoom(state: string, move: PathMove): number {
  let room = 0
  for (const { name, file } of databasesIn(state)) {
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      db.exec('PRAGMA busy_timeout = 2000')
      // What is in the log already goes into the database when it is closed.
      room += 2 * Math.min(bytesThatMove(db, name, move), sizeOf(file))
      room += sizeOf(`${file}-wal`)
    } catch (error) {
      throw new FileError(file, error)
    } finally {
      close(db)
    }
  }
  return room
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
    return tables.map((column) => countRowsThatMove(db, column, move))
  } finally {
    db.close()
  }
}
