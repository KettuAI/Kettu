import { readFileSync, statSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BotRecordsDb } from '../bots/records/db'
import { ThreadDb } from '../threads/db'
import { UsageDb } from '../usage/db'
import { anyMade, databaseRoom, moveDatabases } from './databases'
import { FileError, Interrupted, StuckError } from './journal'
import type { PathMove } from './rule'

let dir: string

beforeEach(async () => void (dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-move-db-'))))
afterEach(() => rm(dir, { recursive: true, force: true }))

const move: PathMove = { from: '/a/proj', to: '/b/new', platform: 'linux' }

type Row = Record<string, string | number | null>

/** Adds a row, with something in every column that needs it. */
function add(db: DatabaseSync, table: string, values: Row): void {
  const columns = db.prepare('SELECT name, type FROM pragma_table_info(?)').all(table)
  db.prepare(
    `INSERT INTO ${table} (${columns.map((c) => String(c.name)).join(', ')})
     VALUES (${columns.map(() => '?').join(', ')})`,
  ).run(...columns.map((c) => values[String(c.name)] ?? (c.type === 'TEXT' ? 'x' : 1)))
}

/** Both databases as Kettu makes them, with a few rows of the project. */
function seed(): { threads: string; usage: string } {
  const threads = path.join(dir, 'threads.db')
  const usage = path.join(dir, 'usage.db')
  ThreadDb.open(threads, () => {}).close()
  UsageDb.open(usage, () => {}).close()
  const one = new DatabaseSync(threads)
  add(one, 'autofix_watches', { pr_url: 'pr', project_path: '/a/proj' })
  add(one, 'threads', { session_id: 's', session_json: JSON.stringify({ projectPath: '/a/proj' }) })
  one.close()
  const two = new DatabaseSync(usage)
  for (const [seq, project] of ['/a/proj', '/a/proj/web', '/a/proj-2'].entries()) {
    add(two, 'totals', { seq, project })
  }
  for (const project of ['/a/proj', '/b/new']) add(two, 'buckets', { project })
  two.close()
  return { threads, usage }
}

const read = (file: string, sql: string): unknown[] => {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return db
      .prepare(sql)
      .all()
      .map((row) => Object.values(row)[0])
  } finally {
    db.close()
  }
}

const columnsOf = (db: DatabaseSync, table: string): string[] =>
  db
    .prepare('SELECT name FROM pragma_table_info(?)')
    .all(table)
    .map((row) => String(row.name))

const sizeOf = (file: string): number => statSync(file, { throwIfNoEntry: false })?.size ?? 0

function columnsLikePaths(file: string): string[] {
  const db = new DatabaseSync(file)
  try {
    return db
      .prepare(
        `SELECT m.name || '.' || c.name AS name FROM sqlite_master m, pragma_table_info(m.name) c
         WHERE m.type = 'table' ORDER BY 1`,
      )
      .all()
      .map((row) => String(row.name))
      .filter((name) => /\.\w*(project|path|folder|cwd|dir)/.test(name))
  } finally {
    db.close()
  }
}

describe('the databases of a project that gets another folder', () => {
  it('has no column with a folder that the change does not know of', () => {
    const threads = path.join(dir, 'threads.db')
    const usage = path.join(dir, 'usage.db')
    ThreadDb.open(threads, () => {}).close()
    UsageDb.open(usage, () => {}).close()
    // A new column here that holds a project's folder belongs in PATHS too.
    expect(columnsLikePaths(threads)).toEqual([
      'artifact_files.path', // A file inside its artifact, not a folder on the computer.
      'artifacts.project',
      'autofix_watches.project_path',
      'workflow_tasks.project_path',
    ])
    expect(columnsLikePaths(usage)).toEqual(['buckets.project', 'totals.project', 'usage.project'])
    const bots = path.join(dir, 'bots.db')
    BotRecordsDb.open(bots, () => {}).close()
    expect(columnsLikePaths(bots)).toEqual([])
  })

  it('moves the requests of Bots on this computer, as Kettu reads them afterwards', () => {
    const file = path.join(dir, 'bots.db')
    const saved = [
      { id: 'here', targetHostId: null, projectPath: '/a/proj', prompt: '/a/proj' },
      {
        id: 'inside',
        targetHostId: null,
        projectPath: '/a/proj/web',
        authorizedRoots: ['/a/proj'],
      },
      { id: 'beside', targetHostId: null, projectPath: '/a/proj-2' },
      { id: 'there', targetHostId: 'other', projectPath: '/a/proj' },
    ]
    const log: string[] = []
    const open = () => BotRecordsDb.open(file, (_, message) => void log.push(message))
    const before = open()
    before.run({
      name: 'saveRequests',
      params: {
        remove: [],
        put: saved.map((request, at) => ({
          id: request.id,
          botId: 'bot',
          hostId: request.targetHostId,
          sessionId: null,
          parentId: null,
          sourceSessionId: null,
          outside: false,
          threadId: null,
          taskId: request.id,
          open: false,
          archived: false,
          createdAt: at,
          updatedAt: at,
          json: JSON.stringify(request),
        })),
      },
    })
    before.close()
    moveDatabases(dir, 'one', move)
    const after = open()
    const ids = saved.map(({ id }) => id)
    const rows = after.run({ name: 'requests', params: { ids } })
    after.close()
    expect(rows.map((row) => JSON.parse(row) as unknown)).toEqual([
      { ...saved[0], projectPath: '/b/new' },
      { ...saved[1], projectPath: '/b/new/web', authorizedRoots: ['/b/new'] },
      saved[2],
      saved[3],
    ])
    expect(log).toEqual([])
  })

  const OLD = ['/a/proj', '/a/proj/web', '/a/proj-2']
  const NEW = ['/b/new', '/b/new/web', '/a/proj-2']
  const totals = (file: string) => read(file, 'SELECT project FROM totals ORDER BY seq')
  const watches = (file: string) =>
    read(file, 'SELECT project_path FROM autofix_watches ORDER BY pr_url')
  /** The costs of both folders, which are added up when they become one. */
  const buckets = (file: string) => read(file, 'SELECT rows FROM buckets ORDER BY project')

  it("moves the running totals of a session's usage", () => {
    const { usage } = seed()
    moveDatabases(dir, 'one', move)
    expect(totals(usage)).toEqual(NEW)
  })

  it('changes neither database when one of them fails', () => {
    const { threads, usage } = seed()
    const before = [readFileSync(threads), readFileSync(usage)]
    for (const at of ['change threads.db', 'change usage.db', 'commit threads.db']) {
      const step = (name: string): void => {
        if (name === `database ${at}`) throw new Error('disk error')
      }
      expect(() => moveDatabases(dir, 'one', move, { step }), at).toThrow(FileError)
      expect(anyMade(dir, 'one'), at).toBe(false)
      expect([readFileSync(threads), readFileSync(usage)], at).toEqual(before)
    }
    // SQLite refuses a row in the second one, after the first has all its changes.
    const db = new DatabaseSync(usage)
    db.exec(`CREATE TRIGGER no BEFORE DELETE ON buckets BEGIN SELECT RAISE(ABORT, 'no'); END`)
    db.close()
    expect(() => moveDatabases(dir, 'one', move)).toThrow(usage)
    expect(watches(threads)).toEqual(['/a/proj'])
    expect(totals(usage)).toEqual(OLD)
  })

  it('makes each change once when the process died between the two', () => {
    const { threads, usage } = seed()
    const step = (name: string): void => {
      if (name === 'database commit usage.db') throw new Interrupted()
    }
    expect(() => moveDatabases(dir, 'one', move, { step })).toThrow(Interrupted)
    expect(watches(threads)).toEqual(['/b/new'])
    expect(totals(usage)).toEqual(OLD)
    expect(anyMade(dir, 'one')).toBe(true)

    // Since then something was stored for the old folder, which a second run would take along.
    const db = new DatabaseSync(threads)
    add(db, 'autofix_watches', { pr_url: 'after', project_path: '/a/proj' })
    db.close()
    for (let start = 0; start < 2; start++) {
      moveDatabases(dir, 'one', move)
      expect(watches(threads)).toEqual(['/a/proj', '/b/new'])
      expect(totals(usage)).toEqual(NEW)
      expect(buckets(usage)).toEqual([2])
    }
  })

  it('waits a bounded time for a database in use, before and after the first commit', () => {
    const { threads, usage } = seed()
    const other = new DatabaseSync(usage)
    other.exec('BEGIN IMMEDIATE')
    const failure = (): unknown => {
      try {
        moveDatabases(dir, 'one', move, { busyMs: 50 })
        return null
      } catch (error) {
        return error
      }
    }
    expect(failure()).toMatchObject({ file: usage, cause: { message: 'database is locked' } })
    expect(failure()).not.toBeInstanceOf(StuckError)
    expect(watches(threads)).toEqual(['/a/proj'])
    other.exec('ROLLBACK')

    const step = (name: string): void => {
      if (name === 'database commit usage.db') throw new Interrupted()
    }
    expect(() => moveDatabases(dir, 'one', move, { step })).toThrow(Interrupted)
    other.exec('BEGIN IMMEDIATE')
    expect(failure()).toBeInstanceOf(StuckError)
    expect(failure()).toMatchObject({ file: usage, state: 'forward' })
    other.exec('ROLLBACK')
    other.close()
    expect(failure()).toBeNull()
    expect(totals(usage)).toEqual(NEW)
  })

  it('needs no more room when a database holds more of other things', () => {
    const { threads, usage } = seed()
    const small = databaseRoom(dir, move)
    const db = new DatabaseSync(threads)
    db.exec(`PRAGMA foreign_keys = OFF;
      WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 4000)
      INSERT INTO blobs (${columnsOf(db, 'blobs').join(', ')})
      SELECT ${columnsOf(db, 'blobs')
        .map((column) => (column === 'data' ? 'zeroblob(8000)' : 'i'))
        .join(', ')} FROM n`)
    db.close()
    const other = new DatabaseSync(usage)
    for (let seq = 10; seq < 500; seq++) add(other, 'totals', { seq, project: '/other' })
    other.close()
    expect(statSync(threads).size).toBeGreaterThan(30_000_000)
    // The small database was the bound before.
    expect(databaseRoom(dir, move)).toBeLessThan(small + 200_000)

    let log = 0
    const step = (name: string): void => {
      if (name === 'database commit usage.db') log = sizeOf(`${threads}-wal`)
    }
    const size = statSync(threads).size
    moveDatabases(dir, 'one', move, { step })
    expect(log).toBeGreaterThan(0)
    expect(log + statSync(threads).size - size).toBeLessThan(small + 200_000)
  })

  it('leaves databases that Kettu opens as before', () => {
    const { threads, usage } = seed()
    const versions = () => [threads, usage].map((file) => read(file, 'PRAGMA user_version')[0])
    const before = versions()
    moveDatabases(dir, 'one', move)
    expect(versions()).toEqual(before)
    for (const [file, open] of [
      [threads, ThreadDb.open],
      [usage, UsageDb.open],
    ] as const) {
      const log: string[] = []
      const store = open(file, (_, message) => void log.push(message))
      expect(store.status).toBe('ok')
      store.close()
      expect(log).toEqual([])
      expect(read(file, 'PRAGMA quick_check')).toEqual(['ok'])
    }
  })
})
