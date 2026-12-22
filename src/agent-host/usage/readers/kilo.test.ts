import { mkdirSync, mkdtempSync, rmSync, utimesSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentId } from '@shared/thread'
import type { FileCursor, ScanContext, UsageRow } from '../model'
import { kiloReader } from './kilo'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-usage-kilo-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scanContext(
  home: string,
  env: Record<string, string | undefined> = {},
  cursors = new Map<string, FileCursor>(),
  extraPaths: readonly string[] = [],
) {
  const rows: UsageRow[] = []
  const context: ScanContext = {
    platform: process.platform,
    home,
    env,
    signal: new AbortController().signal,
    extraPaths,
    cursor: (id) => cursors.get(id) ?? null,
    commit: (batch, cursor) => {
      rows.push(...batch)
      cursors.set(cursor.id, cursor)
    },
    plan: () => {},
    done: () => {},
    log: () => {},
  }
  return { context, rows, cursors }
}

const T0 = Date.parse('2026-12-20T10:00:00.000Z')

interface Message {
  id: string
  session: string
  created: number
  completed?: number
  tokens: { input: number; output: number; reasoning: number; read: number; write: number }
}

/** Kilo's v1 tables, as its migrations leave them, cut to the columns the reader reads. */
function createDatabase(file: string): void {
  mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  try {
    db.exec(`
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        directory TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL
      );
      CREATE TABLE message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
    `)
  } finally {
    db.close()
  }
}

function addSession(file: string, id: string, created: number): void {
  const db = new DatabaseSync(file)
  try {
    db.prepare(
      'INSERT INTO session (id, directory, time_created, time_updated) VALUES (?, ?, ?, ?)',
    ).run(id, '/repo/kilo', created, created)
  } finally {
    db.close()
  }
}

function putMessage(file: string, message: Message, updated: number): void {
  const db = new DatabaseSync(file)
  try {
    const data = JSON.stringify({
      role: 'assistant',
      modelID: 'anthropic/claude-sonnet-4.5',
      providerID: 'kilo',
      cost: 0.01,
      time: { created: message.created, completed: message.completed },
      tokens: {
        input: message.tokens.input,
        output: message.tokens.output,
        reasoning: message.tokens.reasoning,
        cache: { read: message.tokens.read, write: message.tokens.write },
      },
    })
    db.prepare(
      `INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET data = excluded.data, time_updated = excluded.time_updated`,
    ).run(message.id, message.session, message.created, updated, data)
  } finally {
    db.close()
  }
  // A write within the same clock tick must still read as a change.
  const at = new Date(updated)
  utimesSync(file, at, at)
}

const TOKENS = { input: 700, output: 180, reasoning: 40, read: 50, write: 10 }

/** A session with one message, and a fork of it holding a copy and a message of its own. */
function writeStore(file: string): void {
  createDatabase(file)
  addSession(file, 'ses_a', T0)
  putMessage(
    file,
    { id: 'msg_1', session: 'ses_a', created: T0 + 1000, completed: T0 + 2000, tokens: TOKENS },
    T0 + 2000,
  )
  addSession(file, 'ses_fork', T0 + 5000)
  putMessage(
    file,
    {
      id: 'msg_copy',
      session: 'ses_fork',
      created: T0 + 1000,
      completed: T0 + 2000,
      tokens: TOKENS,
    },
    T0 + 5000,
  )
  putMessage(
    file,
    {
      id: 'msg_2',
      session: 'ses_fork',
      created: T0 + 6000,
      completed: T0 + 7000,
      tokens: { input: 30, output: 3, reasoning: 0, read: 0, write: 0 },
    },
    T0 + 7000,
  )
}

function storeFile(home: string): string {
  return path.join(home, '.local', 'share', 'kilo', 'kilo.db')
}

describe('kilo reader', () => {
  it('maps assistant messages and leaves out the copies a fork made', async () => {
    const home = tempDir()
    writeStore(storeFile(home))
    const { context, rows } = scanContext(home)

    await expect(kiloReader.scan(context)).resolves.toBe(true)

    expect(rows.map((row) => row.key).sort()).toEqual(['kilo:ses_a:msg_1', 'kilo:ses_fork:msg_2'])
    expect(rows.find((row) => row.key === 'kilo:ses_a:msg_1')).toEqual({
      key: 'kilo:ses_a:msg_1',
      source: 'log',
      agentId: 'kilo',
      sessionId: 'ses_a',
      project: '/repo/kilo',
      model: 'claude-sonnet-4.5',
      at: T0 + 1000,
      input: 700,
      output: 180,
      reasoning: 40,
      cacheRead: 50,
      cacheWrite: 10,
      cacheWrite1h: 0,
      turn: 0,
    })
  })

  it('reads only what changed, and a message once it completes', async () => {
    const home = tempDir()
    const file = storeFile(home)
    writeStore(file)
    const cursors = new Map<string, FileCursor>()
    const first = scanContext(home, {}, cursors)
    await kiloReader.scan(first.context)
    expect(first.rows).toHaveLength(2)

    const idle = scanContext(home, {}, cursors)
    await kiloReader.scan(idle.context)
    expect(idle.rows).toHaveLength(0)

    const pending: Message = {
      id: 'msg_3',
      session: 'ses_a',
      created: T0 + 8000,
      tokens: { input: 5, output: 1, reasoning: 0, read: 0, write: 0 },
    }
    // Only the session that changed is read again, under the same keys.
    putMessage(file, pending, T0 + 8000)
    const running = scanContext(home, {}, cursors)
    await kiloReader.scan(running.context)
    expect(running.rows.map((row) => row.key)).toEqual(['kilo:ses_a:msg_1'])

    putMessage(file, { ...pending, completed: T0 + 9000 }, T0 + 9000)
    const done = scanContext(home, {}, cursors)
    await kiloReader.scan(done.context)
    expect(done.rows.map((row) => row.key).sort()).toEqual(['kilo:ses_a:msg_1', 'kilo:ses_a:msg_3'])
  })

  it('keeps keys on a rescan without cursors', async () => {
    const home = tempDir()
    writeStore(storeFile(home))
    const first = scanContext(home)
    await kiloReader.scan(first.context)
    const again = scanContext(home)
    await kiloReader.scan(again.context)

    expect(again.rows.map((row) => row.key).sort()).toEqual(first.rows.map((row) => row.key).sort())
  })

  it('resolves false when the database is missing', async () => {
    const home = tempDir()
    const { context, rows } = scanContext(home)
    await expect(kiloReader.scan(context)).resolves.toBe(false)
    expect(rows).toEqual([])
  })

  it('honors XDG_DATA_HOME, KILO_DB and extra paths', async () => {
    const home = tempDir()
    const data = path.join(home, 'data')

    expect(kiloReader.locations({ XDG_DATA_HOME: data }, home)).toEqual([
      path.join(data, 'kilo', 'kilo.db'),
    ])
    expect(kiloReader.locations({ XDG_DATA_HOME: data, KILO_DB: 'other.db' }, home)).toEqual([
      path.join(data, 'kilo', 'other.db'),
    ])

    const moved = path.join(home, 'elsewhere', 'store.db')
    writeStore(moved)
    const fromEnv = scanContext(home, { KILO_DB: moved })
    await expect(kiloReader.scan(fromEnv.context)).resolves.toBe(true)
    expect(fromEnv.rows).toHaveLength(2)

    const folder = path.join(home, 'backup')
    writeStore(path.join(folder, 'kilo.db'))
    const fromExtra = scanContext(home, { KILO_DB: ':memory:' }, new Map(), [folder])
    await expect(kiloReader.scan(fromExtra.context)).resolves.toBe(true)
    expect(fromExtra.rows).toHaveLength(2)
  })

  it('binds an added instance to its own agent id and cursors', async () => {
    const home = tempDir()
    writeStore(storeFile(home))
    const reader = kiloReader.forAgent!('kilo~work' as AgentId)
    const { context, rows, cursors } = scanContext(home)

    await reader.scan(context)

    expect(rows).toHaveLength(2)
    expect(rows.every((row) => row.agentId === 'kilo~work')).toBe(true)
    expect([...cursors.keys()].every((id) => id.startsWith('kilo~work:'))).toBe(true)
  })
})
