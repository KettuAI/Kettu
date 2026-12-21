import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { FileCursor, ScanContext, UsageRow } from '../model'
import { devinReader } from './devin'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-usage-devin-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scanContext(data: string, cursors = new Map<string, FileCursor>()) {
  const rows: UsageRow[] = []
  const context: ScanContext = {
    platform: process.platform,
    home: data,
    env: { XDG_DATA_HOME: data, APPDATA: data },
    signal: new AbortController().signal,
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

function openDatabase(data: string): DatabaseSync {
  const folder = path.join(data, 'devin', 'cli')
  mkdirSync(folder, { recursive: true })
  const db = new DatabaseSync(path.join(folder, 'sessions.db'))
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, working_directory TEXT NOT NULL,
      model TEXT NOT NULL, last_activity_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS message_nodes (row_id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL, chat_message TEXT NOT NULL, created_at INTEGER NOT NULL);`)
  return db
}

function addSession(db: DatabaseSync, id: string, activeAt: number): void {
  db.prepare('INSERT OR REPLACE INTO sessions VALUES (?, ?, ?, ?)').run(
    id,
    '/repo/demo',
    'swe-2-flash-medium',
    activeAt,
  )
}

function addMessage(db: DatabaseSync, session: string, request: string | null, input = 5028): void {
  const message = {
    message_id: `message-${request}`,
    role: request ? 'assistant' : 'user',
    content: 'never read',
    metadata: {
      request_id: request,
      metrics: request
        ? {
            input_tokens: input,
            output_tokens: 38,
            cache_read_tokens: 12288,
            cache_creation_tokens: null,
            context_input_tokens: input + 12288,
          }
        : null,
      created_at: '2026-11-18T14:56:03.605Z',
      ...(request ? { generation_model: 'swe-2-flash-medium' } : {}),
    },
  }
  db.prepare(
    'INSERT INTO message_nodes (session_id, chat_message, created_at) VALUES (?, ?, ?)',
  ).run(session, JSON.stringify(message), 1795013763)
}

describe('Devin reader', () => {
  it('counts a request once however many nodes hold it', async () => {
    const data = tempDir()
    const db = openDatabase(data)
    addSession(db, 'smart-bear', 1795013784)
    addMessage(db, 'smart-bear', null)
    addMessage(db, 'smart-bear', 'request-1')
    addMessage(db, 'smart-bear', 'request-1')
    db.close()

    const { context, rows } = scanContext(data)
    expect(await devinReader.scan(context)).toBe(true)
    expect(rows).toEqual([
      {
        key: 'devin:request-1',
        source: 'log',
        agentId: 'devin',
        sessionId: 'smart-bear',
        project: '/repo/demo',
        model: 'swe-2-flash',
        at: Date.parse('2026-11-18T14:56:03.605Z'),
        input: 5028,
        output: 38,
        reasoning: null,
        cacheRead: 12288,
        cacheWrite: 0,
        cacheWrite1h: 0,
        turn: 0,
      },
    ])
  })

  it('reads again only the sessions active since the last scan', async () => {
    const data = tempDir()
    const db = openDatabase(data)
    addSession(db, 'old', 100)
    addMessage(db, 'old', 'request-old')
    addSession(db, 'current', 200)
    addMessage(db, 'current', 'request-1')

    const first = scanContext(data)
    await devinReader.scan(first.context)
    expect(first.rows).toHaveLength(2)

    const idle = scanContext(data, first.cursors)
    await devinReader.scan(idle.context)
    expect(idle.rows).toEqual([])

    addMessage(db, 'current', 'request-2', 700)
    addSession(db, 'current', 300)
    db.close()
    const next = scanContext(data, first.cursors)
    await devinReader.scan(next.context)
    expect(next.rows.map((row) => row.key)).toEqual(['devin:request-1', 'devin:request-2'])
  })

  it('reads a replaced database from its start', async () => {
    const data = tempDir()
    const db = openDatabase(data)
    addSession(db, 'before', 900)
    addMessage(db, 'before', 'request-1')
    const first = scanContext(data)
    await devinReader.scan(first.context)
    db.exec('DELETE FROM sessions; DELETE FROM message_nodes')
    addSession(db, 'after', 100)
    addMessage(db, 'after', 'request-2')
    db.close()

    const next = scanContext(data, first.cursors)
    await devinReader.scan(next.context)
    expect(next.rows.map((row) => row.key)).toEqual(['devin:request-2'])
  })

  it('finds nothing without a database, and binds an added instance to its own cursor', async () => {
    const data = tempDir()
    expect(await devinReader.scan(scanContext(data).context)).toBe(false)

    const db = openDatabase(data)
    addSession(db, 'smart-bear', 100)
    addMessage(db, 'smart-bear', 'request-1')
    db.close()
    const { context, rows, cursors } = scanContext(data)
    await devinReader.forAgent!('devin~work').scan(context)
    expect(rows[0]?.agentId).toBe('devin~work')
    expect([...cursors.keys()][0]).toMatch(/^devin~work:/)
  })
})
