import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { ThreadEntry } from '@shared/thread'
import { ThreadDb } from './db'
import { schemaAt, SCHEMA_VERSION } from './schema'
import { entryTable } from './entry-table'
import type { PositionedEntry, ThreadHead } from './model'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** The tables that hold the conversations, and the columns they have for good. */
const CONVERSATIONS = {
  entries: ['session_id', 'pos', 'turn', 'entry_id', 'kind', 'json', 'json_zstd'],
  blobs: ['session_id', 'hash', 'mime', 'data'],
}

describe('the tables that hold the conversations', () => {
  it('gain no column, which would hold up every session of a large database', () => {
    const db = new DatabaseSync(':memory:')
    db.exec(schemaAt(SCHEMA_VERSION))
    for (const [table, columns] of Object.entries(CONVERSATIONS)) {
      const now = db.prepare('SELECT name FROM pragma_table_xinfo(?)').all(table)
      expect(
        now.map(({ name }) => name),
        `SQLite reads all of ${table} when its columns change, and no session opens until then. ` +
          'Put the new data into a table beside it: see entry-table.ts.',
      ).toEqual(columns)
    }
    db.close()
  })
})

describe('a table beside the entries', () => {
  const head: ThreadHead = { agentId: 'claude-code', acpSessionId: 'acp-1' }
  const EXTRAS = entryTable('test_extras', { tokens: 'INTEGER', model: 'TEXT' })

  const messages = (...texts: string[]): PositionedEntry[] =>
    texts.map((text, pos) => ({
      pos,
      entry: { kind: 'user', id: text, content: [{ type: 'text', text }] } satisfies ThreadEntry,
    }))

  it('has a row of an entry for as long as the entry is there, and null for one without', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-entry-table-'))
    dirs.push(dir)
    const file = path.join(dir, 'threads.db')
    const threads = ThreadDb.open(file, () => {})
    threads.write('s1', { head, entries: messages('a', 'b', 'c', 'd') })

    const db = new DatabaseSync(file)
    db.exec(EXTRAS.create)
    const put = db.prepare(EXTRAS.put)
    const rows = () =>
      db
        .prepare(
          `SELECT e.entry_id, tokens, model FROM entries e ${EXTRAS.join('e')} ORDER BY e.pos`,
        )
        .all()
        .map(({ entry_id, tokens, model }) => [entry_id, tokens, model])

    put.run('s1', 0, 5, 'small')
    put.run('s1', 2, 7, 'small')
    put.run('s1', 2, 9, 'large')
    expect(rows()).toEqual([
      ['a', 5, 'small'],
      ['b', null, null],
      ['c', 9, 'large'],
      ['d', null, null],
    ])
    expect(() => put.run('s1', 4, 1, 'small')).toThrow(/FOREIGN KEY/)

    // An edit takes out the entries from a position on and puts others in their place.
    threads.write('s1', { head, cut: 2, entries: [{ pos: 2, entry: messages('e')[0]!.entry }] })
    expect(rows()).toEqual([
      ['a', 5, 'small'],
      ['b', null, null],
      ['e', null, null],
    ])
    threads.write('s1', { head, replace: true, entries: messages('a') })
    expect(rows()).toEqual([['a', null, null]])

    put.run('s1', 0, 5, 'small')
    threads.remove(['s1'])
    expect(db.prepare('SELECT COUNT(*) AS n FROM test_extras').get()).toEqual({ n: 0 })
    db.close()
    threads.close()
  })
})
