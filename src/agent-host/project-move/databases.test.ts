import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ThreadDb } from '../threads/db'
import { UsageDb } from '../usage/db'
import { moveDatabase } from './databases'

let dir: string

beforeEach(async () => void (dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-move-db-'))))
afterEach(() => rm(dir, { recursive: true, force: true }))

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
  })

  it("moves the running totals of a session's usage", () => {
    const file = path.join(dir, 'usage.db')
    UsageDb.open(file, () => {}).close()
    const db = new DatabaseSync(file)
    const columns = db.prepare('SELECT name, type FROM pragma_table_info(?)').all('totals')
    const add = db.prepare(
      `INSERT INTO totals (${columns.map((c) => String(c.name)).join(', ')})
       VALUES (${columns.map(() => '?').join(', ')})`,
    )
    for (const [seq, project] of ['/a/proj', '/a/proj/web', '/a/proj-2'].entries()) {
      add.run(
        ...columns.map((c) =>
          c.name === 'project' ? project : c.name === 'seq' ? seq : c.type === 'TEXT' ? 'x' : 0,
        ),
      )
    }
    db.close()
    moveDatabase(file, 'usage.db', { from: '/a/proj', to: '/b/new', platform: 'linux' })
    const read = new DatabaseSync(file)
    expect(read.prepare('SELECT project FROM totals ORDER BY seq').all()).toEqual([
      { project: '/b/new' },
      { project: '/b/new/web' },
      { project: '/a/proj-2' },
    ])
    read.close()
  })
})
