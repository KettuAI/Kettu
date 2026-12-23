import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ThreadDb } from '../threads/db'
import { UsageDb } from '../usage/db'
import { databaseRoom } from './databases'
import { bytesThatMove, columnsOf, countRowsThatMove, moveRows } from './rows'
import { movePath, type PathMove } from './rule'

let dir: string
let file: string
let db: DatabaseSync

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-move-rows-'))
  file = path.join(dir, 'usage.db')
  UsageDb.open(file, () => {}).close()
  db = new DatabaseSync(file)
})
afterEach(async () => {
  db.close()
  await rm(dir, { recursive: true, force: true })
})

const move: PathMove = { from: '/a/proj', to: '/b/new', platform: 'linux' }
const TABLES = ['usage', 'totals', 'buckets']

/** Adds `count` rows; row `i` has the values given as SQL over `i`, and its own key otherwise. */
function fill(table: string, count: number, values: Record<string, string>): void {
  const columns = db.prepare('SELECT name, type FROM pragma_table_info(?)').all(table)
  const own = columns.map(({ name, type }) => {
    return values[String(name)] ?? (type === 'TEXT' ? `'x' || i` : 'i % 7')
  })
  db.exec(`WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ${count})
    INSERT INTO ${table} SELECT ${own.join(', ')} FROM n`)
}

/** Rows of a few paths in every table, some of them already at the new folder. */
function seed(paths: readonly string[], rows = 60): void {
  const project = `(SELECT value FROM json_each('${JSON.stringify(paths).replaceAll("'", "''")}') WHERE key = i % ${paths.length})`
  fill('usage', rows, { project })
  fill('totals', rows, { project, seq: 'i' })
  // Few keys, so that many rows meet once their paths are one.
  const same = { source: `'log'`, agent_id: `'c'`, model: `'m'`, reported: '0' }
  fill('buckets', paths.length * 4, {
    ...same,
    project,
    quarter: `i / ${paths.length}`,
    cost: 'i * 0.25',
  })
}

const content = (): unknown[][] =>
  TABLES.map((table) => {
    const order = columnsOf(db, table).join(', ')
    return db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all()
  })

/** What the change comes to, one path and one statement at a time. */
function moveOneByOne(paths: readonly string[]): void {
  const columns = columnsOf(db, 'buckets')
  const key = ['quarter', 'source', 'agent_id', 'model', 'project', 'reported']
  const sums = columns.filter((column) => !key.includes(column))
  for (const from of new Set(paths)) {
    const to = movePath(from, move)
    if (to === null) continue
    for (const table of ['usage', 'totals']) {
      db.prepare(`UPDATE ${table} SET project = ? WHERE project = ?`).run(to, from)
    }
    db.prepare(
      `INSERT INTO buckets (${columns.join(', ')})
       SELECT ${columns.map((column) => (column === 'project' ? '?' : column)).join(', ')}
       FROM buckets WHERE project = ?
       ON CONFLICT (${key.join(', ')}) DO UPDATE SET
         ${sums.map((column) => `${column} = ${column} + excluded.${column}`).join(', ')}`,
    ).run(to, from)
    db.prepare('DELETE FROM buckets WHERE project = ?').run(from)
  }
}

/** Counts the statements that run, whatever each of them does. */
function counting(): {
  db: Pick<DatabaseSync, 'prepare' | 'exec'>
  ran(): number
  prepared: string[]
} {
  let ran = 0
  const prepared: string[] = []
  const RUNS = new Set<PropertyKey>(['run', 'get', 'all', 'iterate'])
  const prepare = (sql: string) => {
    prepared.push(sql)
    return new Proxy(db.prepare(sql), {
      get(statement, name) {
        if (RUNS.has(name)) ran++
        const value: unknown = Reflect.get(statement, name, statement)
        return typeof value === 'function' ? (value.bind(statement) as unknown) : value
      },
    })
  }
  const exec = (sql: string): void => {
    ran += sql.split(';').filter((part) => part.trim()).length
    db.exec(sql)
  }
  return {
    db: { prepare, exec } as Pick<DatabaseSync, 'prepare' | 'exec'>,
    ran: () => ran,
    prepared,
  }
}

describe('the rows of a project with many paths', () => {
  it('come out as if each path were moved on its own', () => {
    const paths = [
      '/a/proj',
      '/a/proj/web',
      '/a/proj-2',
      '/b/new',
      '/b/new/web',
      `/a/proj/it's "one"\\é`,
      '/other',
    ]
    seed(paths)
    const before = content()
    db.exec('SAVEPOINT start')
    moveOneByOne(paths)
    const expected = content()
    db.exec('ROLLBACK TO start')
    expect(content()).toEqual(before)

    moveRows(db, 'usage.db', move)
    expect(content()).toEqual(expected)
    // The rows of both folders met, and nothing of either was lost.
    expect(expected[2]!.length).toBeLessThan(before[2]!.length)
    const cost = (rows: unknown[]) =>
      (rows as { cost: number }[]).reduce((sum, row) => sum + row.cost, 0)
    expect(cost(expected[2]!)).toBe(cost(before[2]!))
  })

  it('move once where a new path is itself one that moves', () => {
    const inside: PathMove = { from: '/a', to: '/a/b', platform: 'linux' }
    seed(['/a', '/a/b', '/a/b/b', '/ab'], 8)
    const add = (rows: unknown[]) => {
      const sums = new Map<string, number>()
      for (const { project, quarter, cost } of rows as Record<string, never>[]) {
        const key = `${quarter} ${movePath(project, inside) ?? project}`
        sums.set(key, (sums.get(key) ?? 0) + cost)
      }
      return sums
    }
    const [usage, totals, buckets] = content() as Record<string, string>[][]
    const moved = (rows: Record<string, string>[]) =>
      rows.map((row) => ({ ...row, project: movePath(row.project!, inside) ?? row.project }))
    moveRows(db, 'usage.db', inside)
    const [usageNow, totalsNow, bucketsNow] = content() as Record<string, string>[][]
    const byAll = (rows: object[]) => rows.map((row) => JSON.stringify(row)).sort()
    expect(byAll(usageNow!)).toEqual(byAll(moved(usage!)))
    expect(byAll(totalsNow!)).toEqual(byAll(moved(totals!)))
    const costs = new Map(
      (bucketsNow as unknown as { quarter: number; project: string; cost: number }[]).map((row) => [
        `${row.quarter} ${row.project}`,
        row.cost,
      ]),
    )
    expect(costs).toEqual(add(buckets!))
  })

  it('take as many statements for thousands of paths as for one', () => {
    const ran = (work: (counted: Pick<DatabaseSync, 'prepare' | 'exec'>) => void): number => {
      const counted = counting()
      work(counted.db)
      return counted.ran()
    }
    const both = (): number[] => [
      ran((counted) => void bytesThatMove(counted, 'usage.db', move)),
      ran((counted) => moveRows(counted, 'usage.db', move)),
    ]
    fill('usage', 1, { project: `'/a/proj'` })
    fill('totals', 1, { project: `'/a/proj'` })
    fill('buckets', 1, { project: `'/a/proj'` })
    const few = both()

    for (const table of TABLES) db.exec(`DELETE FROM ${table}`)
    const project = `'/a/proj/.worktrees/w' || (i % 3000)`
    fill('usage', 300_000, { project })
    fill('totals', 6_000, { project, seq: 'i' })
    fill('buckets', 30_000, { project })
    expect(countRowsThatMove(db, ['usage', 'project'], move)).toBe(300_000)
    expect(both()).toEqual(few)
    for (const table of TABLES) {
      const left = `SELECT COUNT(*) AS n, COUNT(DISTINCT project) AS paths FROM ${table}
        WHERE project LIKE '/b/new/.worktrees/w%'`
      const all = { usage: 300_000, totals: 6_000, buckets: 30_000 }[table]
      expect(db.prepare(left).get(), table).toEqual({ n: all, paths: 3000 })
    }
    expect(db.prepare('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' })
  }, 60_000)

  it('are counted for the room they take without reading all the usage', () => {
    const paths = ['/a/proj', '/a/proj/web', '/b/new']
    const project = `(SELECT value FROM json_each('${JSON.stringify(paths)}') WHERE key = i % 3)`
    fill('usage', 90, { project })
    db.exec('DELETE FROM totals')
    fill('buckets', 6, { project, rows: '15' })
    const { db: counted, prepared } = counting()
    // 60 of the rows and 4 of the sums, at four pages each.
    expect(bytesThatMove(counted, 'usage.db', move)).toBe(64 * 4 * 4096)
    expect(prepared.filter((sql) => /FROM usage\b/.test(sql))).toEqual([])
    db.exec('DROP TABLE buckets')
    expect(bytesThatMove(db, 'usage.db', move)).toBe(60 * 4 * 4096)
  })

  it('leave nothing else in the database, and nothing at all when only counted', () => {
    seed(['/a/proj', '/a/proj/web', '/b/new'])
    ThreadDb.open(path.join(dir, 'threads.db'), () => {}).close()
    const made = () => [
      ...db.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all(),
      ...db.prepare('SELECT name FROM temp.sqlite_master').all(),
    ]
    const before = made()
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    const bytes = readFileSync(file)
    expect(databaseRoom(dir, move)).toBeGreaterThan(0)
    expect(readFileSync(file)).toEqual(bytes)
    expect(readFileSync(`${file}-wal`)).toHaveLength(0)

    moveRows(db, 'usage.db', move)
    expect(made()).toEqual(before)
  })
})
