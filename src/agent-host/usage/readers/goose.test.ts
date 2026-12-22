import { mkdirSync, mkdtempSync, rmSync, utimesSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { FileCursor, ScanContext, UsageRow } from '../model'
import { gooseDatabasePath, gooseReader } from './goose'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-usage-goose-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scanContext(home: string, env: Record<string, string | undefined> = {}) {
  const commits: UsageRow[][] = []
  const rows = new Map<string, UsageRow>()
  const cursors = new Map<string, FileCursor>()
  const ctx: ScanContext = {
    platform: process.platform,
    home,
    env,
    signal: new AbortController().signal,
    cursor: (id) => cursors.get(id) ?? null,
    commit: (batch, cursor) => {
      commits.push(batch)
      for (const row of batch) rows.set(row.key, row)
      cursors.set(cursor.id, cursor)
    },
    plan: () => {},
    done: () => {},
    log: () => {},
  }
  return { ctx, commits, rows }
}

const SCHEMA = `
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    working_dir TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    accumulated_total_tokens INTEGER,
    accumulated_input_tokens INTEGER,
    accumulated_output_tokens INTEGER,
    accumulated_cache_read_tokens INTEGER,
    accumulated_cache_write_tokens INTEGER,
    accumulated_cost REAL,
    model_config_json TEXT
  );
  CREATE TABLE usage_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    created_timestamp INTEGER NOT NULL,
    model TEXT,
    input_tokens INTEGER,
    output_tokens INTEGER,
    total_tokens INTEGER,
    cache_read_tokens INTEGER,
    cache_write_tokens INTEGER,
    cost REAL,
    cost_source TEXT,
    is_compaction INTEGER DEFAULT 0
  );
`

function withDb(file: string, run: (db: DatabaseSync) => void): void {
  mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  try {
    run(db)
  } finally {
    db.close()
  }
  // Same-second writes on coarse file systems would otherwise look unchanged.
  const bumped = new Date(Date.now() + 2_000 + Math.random() * 1_000)
  utimesSync(file, bumped, bumped)
}

function addSession(
  db: DatabaseSync,
  id: string,
  dir: string,
  createdAt: string,
  acc: [number, number, number, number],
): void {
  db.prepare(
    `INSERT INTO sessions (id, working_dir, created_at, accumulated_input_tokens,
      accumulated_output_tokens, accumulated_cache_read_tokens, accumulated_cache_write_tokens,
      model_config_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, dir, createdAt, ...acc, JSON.stringify({ model_name: 'gpt-5.4' }))
}

function addLedger(
  db: DatabaseSync,
  session: string,
  model: string | null,
  usage: [number, number, number, number],
  cost: number | null,
  source: string | null,
): void {
  db.prepare(
    `INSERT INTO usage_ledger (session_id, created_timestamp, model, input_tokens, output_tokens,
      cache_read_tokens, cache_write_tokens, cost, cost_source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(session, 1797760800, model, ...usage, cost, source)
  db.prepare(
    `UPDATE sessions SET accumulated_input_tokens = accumulated_input_tokens + ?,
      accumulated_output_tokens = accumulated_output_tokens + ?,
      accumulated_cache_read_tokens = accumulated_cache_read_tokens + ?,
      accumulated_cache_write_tokens = accumulated_cache_write_tokens + ? WHERE id = ?`,
  ).run(...usage, session)
}

describe('Goose usage reader', () => {
  it('maps ledger rows, splits cache out of input and carries pre-ledger totals once', async () => {
    const root = tempDir()
    const file = path.join(root, 'data', 'sessions', 'sessions.db')
    expect(gooseDatabasePath({ GOOSE_PATH_ROOT: root }, '/home/u', 'linux')).toBe(file)
    withDb(file, (db) => {
      db.exec(SCHEMA)
      addSession(db, '20261220_1', '/repo/goose', '2026-12-20 10:00:00', [0, 0, 0, 0])
      addLedger(
        db,
        '20261220_1',
        'anthropic/claude-sonnet-4-5-20250929',
        [1000, 200, 600, 100],
        0.01,
        'provider_reported',
      )
      addLedger(db, '20261220_1', 'gpt-5', [500, 50, 0, 0], 0.002, 'estimated')
      // Usage counted before the ledger existed: only the session's totals hold it.
      addSession(db, '20261101_1', '/repo/old', '2026-11-01 08:30:00', [400, 40, 100, 0])
    })

    const scan = scanContext(tempDir(), { GOOSE_PATH_ROOT: root })
    expect(await gooseReader.scan(scan.ctx)).toBe(true)
    expect([...scan.rows.keys()].sort()).toEqual([
      'goose:20261101_1:carried',
      'goose:20261220_1:1',
      'goose:20261220_1:2',
    ])
    expect(scan.rows.get('goose:20261220_1:1')).toMatchObject({
      source: 'log',
      agentId: 'goose',
      sessionId: '20261220_1',
      project: '/repo/goose',
      model: 'claude-sonnet-4-5',
      at: 1797760800000,
      input: 300,
      output: 200,
      reasoning: null,
      cacheRead: 600,
      cacheWrite: 100,
      turn: 0,
      cost: 0.01,
    })
    expect(scan.rows.get('goose:20261220_1:2')).not.toHaveProperty('cost')
    expect(scan.rows.get('goose:20261101_1:carried')).toMatchObject({
      project: '/repo/old',
      model: 'gpt-5.4',
      at: Date.UTC(2026, 10, 1, 8, 30),
      input: 300,
      output: 40,
      cacheRead: 100,
      cacheWrite: 0,
    })

    // Nothing changed: nothing is read or committed.
    const commits = scan.commits.length
    expect(await gooseReader.scan(scan.ctx)).toBe(true)
    expect(scan.commits).toHaveLength(commits)

    // The old session resumes: Goose carries its remainder into the ledger, then logs a request.
    withDb(file, (db) => {
      db.prepare(
        `INSERT INTO usage_ledger (session_id, created_timestamp, input_tokens, output_tokens,
          cache_read_tokens, cache_write_tokens, cost_source) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run('20261101_1', 1797760900, 400, 40, 100, 0, 'carried_forward')
      addLedger(db, '20261101_1', 'gpt-5.4', [70, 7, 0, 0], null, null)
    })
    expect(await gooseReader.scan(scan.ctx)).toBe(true)
    expect(scan.commits.at(-1)?.map((row) => row.key)).toEqual(['goose:20261101_1:4'])
    expect(scan.rows.get('goose:20261101_1:carried')?.input).toBe(300)

    // A rescan from no cursors yields the same keys and values.
    const fresh = scanContext(tempDir(), { GOOSE_PATH_ROOT: root })
    expect(await gooseReader.scan(fresh.ctx)).toBe(true)
    expect([...fresh.rows.entries()].sort()).toEqual([...scan.rows.entries()].sort())
  })

  it('reads the XDG data folder by default and reports a missing database', async () => {
    const home = tempDir()
    const scan = scanContext(home)
    expect(await gooseReader.scan(scan.ctx)).toBe(false)
    if (process.platform === 'win32') return

    const xdg = tempDir()
    expect(gooseReader.locations({ XDG_DATA_HOME: xdg }, home, 'linux')).toEqual([
      path.join(xdg, 'goose', 'sessions', 'sessions.db'),
    ])
    expect(gooseReader.locations({}, home, 'darwin')).toEqual([
      path.join(home, '.local', 'share', 'goose', 'sessions', 'sessions.db'),
    ])
    withDb(path.join(home, '.local', 'share', 'goose', 'sessions', 'sessions.db'), (db) => {
      db.exec(SCHEMA)
      addSession(db, 's', '/repo', '2026-12-20 10:00:00', [0, 0, 0, 0])
      addLedger(db, 's', 'gpt-5.4', [10, 5, 0, 0], null, null)
    })
    expect(await gooseReader.scan(scan.ctx)).toBe(true)
    expect([...scan.rows.keys()]).toEqual(['goose:s:1'])
  })
})
