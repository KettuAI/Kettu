import { mkdirSync, mkdtempSync, rmSync, utimesSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { FileCursor, ScanContext, UsageRow } from '../model'
import { hermesReader } from './hermes'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-usage-hermes-'))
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
    source TEXT NOT NULL,
    model TEXT,
    started_at REAL NOT NULL,
    input_tokens INTEGER DEFAULT 0,
    output_tokens INTEGER DEFAULT 0,
    cache_read_tokens INTEGER DEFAULT 0,
    cache_write_tokens INTEGER DEFAULT 0,
    reasoning_tokens INTEGER DEFAULT 0,
    cwd TEXT,
    estimated_cost_usd REAL,
    actual_cost_usd REAL,
    cost_status TEXT
  );
  CREATE TABLE session_model_usage (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    model TEXT NOT NULL,
    billing_provider TEXT NOT NULL DEFAULT '',
    billing_base_url TEXT NOT NULL DEFAULT '',
    billing_mode TEXT NOT NULL DEFAULT '',
    task TEXT NOT NULL DEFAULT '',
    api_call_count INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    estimated_cost_usd REAL NOT NULL DEFAULT 0,
    actual_cost_usd REAL NOT NULL DEFAULT 0,
    cost_status TEXT,
    cost_source TEXT,
    first_seen REAL,
    last_seen REAL,
    PRIMARY KEY (session_id, model, billing_provider, billing_base_url, billing_mode, task)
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
  const bumped = new Date(Date.now() + 2_000 + Math.random() * 1_000)
  utimesSync(file, bumped, bumped)
}

type Tokens = [input: number, output: number, cacheRead: number, cacheWrite: number]

function addSession(db: DatabaseSync, id: string, model: string, tokens: Tokens): void {
  db.prepare(
    `INSERT INTO sessions (id, source, model, started_at, cwd, input_tokens, output_tokens,
      cache_read_tokens, cache_write_tokens) VALUES (?, 'cli', ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, model, 1797760800.25, `/repo/${id}`, ...tokens)
}

/** One API call through `update_token_counts`, or an auxiliary call when `task` is set. */
function addCall(
  db: DatabaseSync,
  id: string,
  route: [model: string, provider: string, baseUrl: string, task: string],
  tokens: Tokens,
  actual: number,
  status: string,
): void {
  const [model, provider, baseUrl, task] = route
  db.prepare(
    `INSERT INTO session_model_usage (session_id, model, billing_provider, billing_base_url,
      billing_mode, task, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      reasoning_tokens, actual_cost_usd, cost_status, first_seen, last_seen)
     VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, 7, ?, ?, 1797760860, 1797760860)
     ON CONFLICT (session_id, model, billing_provider, billing_base_url, billing_mode, task)
     DO UPDATE SET input_tokens = input_tokens + excluded.input_tokens,
       output_tokens = output_tokens + excluded.output_tokens,
       cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
       cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
       actual_cost_usd = actual_cost_usd + excluded.actual_cost_usd`,
  ).run(id, model, provider, baseUrl, task, ...tokens, actual, status)
  if (task) return
  db.prepare(
    `UPDATE sessions SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ?,
      cache_read_tokens = cache_read_tokens + ?, cache_write_tokens = cache_write_tokens + ?
     WHERE id = ?`,
  ).run(...tokens, id)
}

const OPUS: [string, string, string, string] = ['anthropic/claude-opus-4.5', 'anthropic', '', '']
const ROUTER: [string, string, string, string] = [
  'openai/gpt-5.4',
  'openrouter',
  'https://openrouter.ai/api/v1',
  '',
]

describe('Hermes Agent usage reader', () => {
  it('rewrites one row per session route and adds the counters no route holds', async () => {
    const hermesHome = tempDir()
    const file = path.join(hermesHome, 'state.db')
    withDb(file, (db) => {
      db.exec(SCHEMA)
      addSession(db, 'h1', 'anthropic/claude-opus-4.5', [0, 0, 0, 0])
      addCall(db, 'h1', OPUS, [600, 200, 3000, 200], 0, 'estimated')
      addCall(db, 'h1', ROUTER, [400, 100, 2000, 0], 0.05, 'actual')
      addCall(
        db,
        'h1',
        ['google/gemini-3-flash', 'openrouter', '', 'vision'],
        [50, 10, 0, 0],
        0,
        '',
      )
      // A session from before per-route rows: only its counters.
      addSession(db, 'h2', 'deepseek-v4', [70, 30, 0, 0])
    })
    withDb(path.join(hermesHome, 'profiles', 'work', 'state.db'), (db) => {
      db.exec(SCHEMA)
      addSession(db, 'p1', 'gpt-5.4', [0, 0, 0, 0])
      addCall(db, 'p1', ['gpt-5.4', 'openai', '', ''], [5, 5, 0, 0], 0, 'estimated')
    })

    const scan = scanContext(tempDir(), { HERMES_HOME: hermesHome })
    expect(await hermesReader.scan(scan.ctx)).toBe(true)
    const opusKey = 'hermes:h1:anthropic/claude-opus-4.5|anthropic|||'
    const routerKey = 'hermes:h1:openai/gpt-5.4|openrouter|https://openrouter.ai/api/v1||'
    expect([...scan.rows.keys()].sort()).toEqual([
      opusKey,
      'hermes:h1:google/gemini-3-flash|openrouter|||vision',
      routerKey,
      'hermes:h2:session',
      'hermes:p1:gpt-5.4|openai|||',
    ])
    expect(scan.rows.get(opusKey)).toMatchObject({
      source: 'log',
      agentId: 'hermes',
      sessionId: 'h1',
      project: '/repo/h1',
      model: 'claude-opus-4.5',
      at: 1797760860000,
      input: 600,
      output: 200,
      reasoning: null,
      cacheRead: 3000,
      cacheWrite: 200,
      turn: 0,
    })
    expect(scan.rows.get(opusKey)).not.toHaveProperty('cost')
    expect(scan.rows.get(routerKey)).toMatchObject({ model: 'gpt-5.4', cost: 0.05 })
    expect(scan.rows.get('hermes:h2:session')).toMatchObject({
      model: 'deepseek-v4',
      at: 1797760800250,
      input: 70,
      output: 30,
    })

    // Nothing changed: nothing is read or committed.
    const commits = scan.commits.length
    expect(await hermesReader.scan(scan.ctx)).toBe(true)
    expect(scan.commits).toHaveLength(commits)

    // h1 makes another call, and the gateway sets h2's totals: only those sessions are written.
    withDb(file, (db) => {
      addCall(db, 'h1', OPUS, [100, 10, 900, 0], 0, 'estimated')
      db.prepare('UPDATE sessions SET input_tokens = 90, output_tokens = 45 WHERE id = ?').run('h2')
    })
    expect(await hermesReader.scan(scan.ctx)).toBe(true)
    const written = scan.commits.at(-1)!.map((row) => row.key)
    expect(written).toContain(opusKey)
    expect(written).toContain('hermes:h2:session')
    expect(written).not.toContain('hermes:p1:gpt-5.4|openai|||')
    expect(scan.rows.size).toBe(5)
    expect(scan.rows.get(opusKey)).toMatchObject({ input: 700, output: 210, cacheRead: 3900 })
    expect(scan.rows.get('hermes:h2:session')).toMatchObject({ input: 90, output: 45 })

    // A rescan from no cursors yields the same keys and values.
    const fresh = scanContext(tempDir(), { HERMES_HOME: hermesHome })
    expect(await hermesReader.scan(fresh.ctx)).toBe(true)
    expect([...fresh.rows.entries()].sort()).toEqual([...scan.rows.entries()].sort())
  })

  it('empties a leftover row once per-route rows account for it', async () => {
    const home = tempDir()
    const file = path.join(home, '.hermes', 'state.db')
    withDb(file, (db) => {
      db.exec(SCHEMA)
      addSession(db, 'h3', 'gpt-5.4', [40, 4, 0, 0])
    })
    const scan = scanContext(home)
    expect(await hermesReader.scan(scan.ctx)).toBe(true)
    expect(scan.rows.get('hermes:h3:session')).toMatchObject({ input: 40, output: 4 })

    // A store migration seeds a per-route row from the session's counters.
    withDb(file, (db) => {
      db.prepare(
        `INSERT INTO session_model_usage (session_id, model, input_tokens, output_tokens)
         VALUES ('h3', 'gpt-5.4', 40, 4)`,
      ).run()
    })
    expect(await hermesReader.scan(scan.ctx)).toBe(true)
    expect(scan.rows.get('hermes:h3:session')).toMatchObject({ input: 0, output: 0 })
    expect(scan.rows.get('hermes:h3:gpt-5.4||||')).toMatchObject({ input: 40, output: 4 })
  })

  it('reports a missing store', async () => {
    const home = tempDir()
    mkdirSync(path.join(home, '.hermes', 'sessions'), { recursive: true })
    expect(await hermesReader.scan(scanContext(home).ctx)).toBe(false)
    expect(hermesReader.locations({ HERMES_HOME: '/srv/hermes' }, home, 'linux')).toEqual([
      '/srv/hermes/state.db',
      '/srv/hermes/profiles',
    ])
  })
})
