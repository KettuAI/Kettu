import { mkdtempSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { INDEX_FILE } from './search/index'
import { EMPTY_SESSION } from './threads/model'
import type { ThreadReply } from './threads/protocol'
import { startThreadService } from './threads/service'
import type { UsageRow } from './usage/model'
import type { UsageReply } from './usage/protocol'
import { startUsageService } from './usage/service'
import { foldWal, startWalFolding } from './wal'

const dirs: string[] = []
const cleanups: (() => void)[] = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-wal-'))
  dirs.push(dir)
  return dir
}

const walSize = (file: string): number =>
  statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0

function openWithLog(file: string): DatabaseSync {
  const db = new DatabaseSync(file)
  cleanups.push(() => db.close())
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; CREATE TABLE t (x TEXT)')
  db.prepare('INSERT INTO t VALUES (?)').run('x'.repeat(100_000))
  return db
}

const busyTimeout = (db: DatabaseSync): number =>
  Number(db.prepare('PRAGMA busy_timeout').get()?.timeout)

describe('foldWal', () => {
  it('empties a log over the limit and leaves a smaller one', () => {
    const file = path.join(tempDir(), 'a.db')
    const db = openWithLog(file)
    const before = walSize(file)
    expect(before).toBeGreaterThan(100_000)

    expect(foldWal(db, file, before)).toBe(true)
    expect(walSize(file)).toBe(before)

    expect(foldWal(db, file, 1_000)).toBe(true)
    expect(walSize(file)).toBe(0)
    expect(db.prepare('SELECT count(*) AS n FROM t').get()?.n).toBe(1)
  })

  it('never waits for a reader in the way, and folds once it is gone', () => {
    const file = path.join(tempDir(), 'a.db')
    const db = openWithLog(file)
    const reader = new DatabaseSync(file, { readOnly: true })
    cleanups.push(() => reader.close())
    reader.exec('BEGIN')
    reader.prepare('SELECT count(*) FROM t').get()
    db.prepare('INSERT INTO t VALUES (?)').run('y')

    const started = performance.now()
    expect(foldWal(db, file, 1_000)).toBe(false)
    expect(performance.now() - started).toBeLessThan(2_000)
    expect(busyTimeout(db)).toBe(5_000)
    expect(walSize(file)).toBeGreaterThan(0)

    reader.exec('COMMIT')
    expect(foldWal(db, file, 1_000)).toBe(true)
    expect(walSize(file)).toBe(0)
  })
})

it('tries a failed fold again, logs it once, and folds the others', async () => {
  const logs: string[] = []
  let failed = 0
  let folded = 0
  const stop = startWalFolding(
    {
      broken: () => {
        failed++
        throw new Error('disk I/O error')
      },
      other: () => void folded++,
    },
    (_level, message) => logs.push(message),
    { everyMs: 5 },
  )
  cleanups.push(stop)
  await vi.waitFor(() => expect(failed).toBeGreaterThan(2))
  expect(folded).toBeGreaterThan(2)
  expect(logs).toEqual(['Could not fold the broken WAL, will try again: disk I/O error'])
})

describe('the databases of a running host', () => {
  const often = { everyMs: 20, minBytes: 50_000 }

  it('folds the threads and the search index', async () => {
    const dir = tempDir()
    const file = path.join(dir, 'threads.db')
    const replies: ThreadReply[] = []
    const handle = startThreadService(
      { file, contentDir: null },
      (reply) => replies.push(reply),
      undefined,
      undefined,
      undefined,
      often,
    )
    cleanups.push(() => handle({ id: 2, op: 'close' }))
    handle({
      id: 1,
      op: 'write',
      sessionId: 's1',
      change: {
        head: { agentId: 'fake-agent', acpSessionId: 'acp' },
        session: EMPTY_SESSION,
        entries: Array.from({ length: 20 }, (_, pos) => ({
          pos,
          entry: {
            kind: 'agent' as const,
            id: `e${pos}`,
            markdown: Array.from({ length: 2_000 }, (__, i) => (pos * i + i).toString(36)).join(
              ' ',
            ),
            attachments: [],
            streaming: false,
          },
        })),
      },
    })
    const index = path.join(dir, INDEX_FILE)
    expect(walSize(file)).toBeGreaterThan(often.minBytes)
    expect(walSize(index)).toBeGreaterThan(often.minBytes)

    await vi.waitFor(() => expect([walSize(file), walSize(index)]).toEqual([0, 0]))
    expect(replies.filter((reply) => reply.type === 'error')).toEqual([])
  })

  it('folds the usage', async () => {
    const file = path.join(tempDir(), 'usage.db')
    const replies: UsageReply[] = []
    const handle = startUsageService(
      file,
      [],
      (reply) => replies.push(reply),
      undefined,
      undefined,
      often,
    )
    cleanups.push(() => handle({ id: 2, op: 'close' }))
    const rows = Array.from({ length: 1_000 }, (_, index): UsageRow => ({
      key: `row-${index}`,
      source: 'kettu',
      agentId: 'fake-agent',
      sessionId: 's1',
      project: '/repo',
      model: 'model',
      at: 1_700_000_000_000 + index * 60_000,
      input: 1,
      output: 1,
      reasoning: null,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      turn: 1,
    }))
    handle({ id: 1, op: 'write', rows })
    expect(walSize(file)).toBeGreaterThan(often.minBytes)

    await vi.waitFor(() => expect(walSize(file)).toBe(0))
    expect(replies).toContainEqual({ type: 'result', id: 1, value: 1_000 })
  })
})
