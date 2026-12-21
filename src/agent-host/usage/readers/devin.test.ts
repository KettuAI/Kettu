import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { FileCursor, ScanContext, UsageRow } from '../model'
import { createDevinReader, devinModelName, devinReader } from './devin'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-usage-devin-'))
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
  const warnings: string[] = []
  const plans: number[] = []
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
    plan: (files) => plans.push(files),
    done: () => {},
    log: (level, message) => {
      if (level !== 'info') warnings.push(message)
    },
  }
  return { context, rows, cursors, warnings, plans }
}

interface Metrics {
  input_tokens: number | null
  output_tokens: number | null
  cache_read_tokens?: number | null
  cache_creation_tokens?: number | null
}

function assistant(
  requestId: string | null,
  model: string,
  createdAt: string,
  metrics: Metrics | null,
) {
  return {
    message_id: `m-${requestId ?? 'none'}`,
    role: 'assistant',
    content: 'done',
    tool_calls: [],
    metadata: {
      num_tokens: metrics?.output_tokens ?? null,
      request_id: requestId,
      metrics: metrics && { ttft_ms: 100, total_time_ms: 900, ...metrics },
      created_at: createdAt,
      generation_model: model,
    },
  }
}

function user(text: string) {
  return {
    message_id: `u-${text}`,
    role: 'user',
    content: text,
    metadata: {
      is_user_input: true,
      request_id: null,
      metrics: null,
      created_at: '2026-11-13T04:09:17Z',
    },
  }
}

function createDatabase(file: string): DatabaseSync {
  mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, working_directory TEXT NOT NULL, backend_type TEXT NOT NULL,
      model TEXT NOT NULL, agent_mode TEXT NOT NULL, created_at INTEGER NOT NULL,
      last_activity_at INTEGER NOT NULL, title TEXT, main_chain_id INTEGER);
    CREATE TABLE message_nodes (
      row_id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, node_id INTEGER NOT NULL,
      parent_node_id INTEGER, chat_message TEXT NOT NULL, created_at INTEGER NOT NULL,
      metadata TEXT, UNIQUE(session_id, node_id));
  `)
  return db
}

function addSession(db: DatabaseSync, id: string, cwd: string, last: number): void {
  db.prepare(
    `INSERT INTO sessions (id, working_directory, backend_type, model, agent_mode, created_at,
      last_activity_at) VALUES (?, ?, 'windsurf', 'swe-2-high', 'normal', ?, ?)`,
  ).run(id, cwd, last - 5, last)
}

function addNode(db: DatabaseSync, session: string, message: unknown, at = 1794542958): void {
  const next = db
    .prepare('SELECT COALESCE(MAX(node_id), 0) + 1 AS n FROM message_nodes WHERE session_id = ?')
    .get(session) as { n: number }
  db.prepare(
    `INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message, created_at)
      VALUES (?, ?, ?, ?, ?)`,
  ).run(
    session,
    next.n,
    next.n - 1,
    typeof message === 'string' ? message : JSON.stringify(message),
    at,
  )
}

function touch(file: string, seconds: number): void {
  const at = new Date(Date.UTC(2026, 11, 20, 12, 0, seconds))
  utimesSync(file, at, at)
}

function node(message: unknown, at = 1794543180): string {
  return `${JSON.stringify({ kind: 'node', at, node: { id: 1, parent_id: 0, metadata: null, message } })}\n`
}

function writeFolderSession(cli: string, id: string, cwd: string, lines: string[]): string {
  const dir = path.join(cli, 'sessions', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    path.join(dir, 'meta.json'),
    JSON.stringify({ v: 1, id, working_directory: cwd, model: 'claude-haiku-5-5-low' }),
  )
  const log = path.join(dir, 'log.jsonl')
  writeFileSync(log, lines.join(''))
  return log
}

function stored(rows: readonly UsageRow[]): Map<string, UsageRow> {
  return new Map(rows.map((row) => [row.key, row]))
}

describe('Devin CLI reader', () => {
  it('splits a variant id into the model it runs', () => {
    expect(devinModelName('swe-2-high')).toBe('swe-2')
    expect(devinModelName('swe-2-flash-medium')).toBe('swe-2-flash')
    expect(devinModelName('claude-haiku-5-5-low')).toBe('claude-haiku-5-5')
    expect(devinModelName('claude-opus-5-5-high-fast')).toBe('claude-opus-5-5-fast')
    expect(devinModelName('gpt-6-sol-xhigh-priority')).toBe('gpt-6-sol-priority')
    expect(devinModelName('swe-1-6-fast')).toBe('swe-1-6-fast')
    expect(devinModelName('glm-5-2-1m')).toBe('glm-5-2-1m')
  })

  it('maps each request once from the database and the folder store', async () => {
    const home = tempDir()
    const cli = path.join(home, '.local', 'share', 'devin', 'cli')
    const db = createDatabase(path.join(cli, 'sessions.db'))
    addSession(db, 'plucky-switch', '/work/proj', 1794542959)
    addNode(db, 'plucky-switch', user('hi'))
    const reply = assistant('req-1', 'swe-2-high', '2026-11-13T04:09:19.123456Z', {
      input_tokens: 467,
      output_tokens: 85,
      cache_read_tokens: 12_633,
      cache_creation_tokens: 6163,
    })
    // Devin writes a reply as two nodes with one request id.
    addNode(db, 'plucky-switch', reply)
    addNode(db, 'plucky-switch', reply)
    // A message Devin made itself has no metrics; a damaged row is passed over.
    addNode(db, 'plucky-switch', assistant(null, 'swe-2-high', '2026-11-13T04:09:20Z', null))
    addNode(db, 'plucky-switch', '{"role":"assistant",')
    addSession(db, 'poised-trust', '/work/other', 1794542982)
    addNode(
      db,
      'poised-trust',
      assistant('req-2', 'claude-opus-5-5-high-fast', '2026-11-13T04:09:42Z', {
        input_tokens: 2,
        output_tokens: 19,
        cache_read_tokens: 18_796,
        cache_creation_tokens: null,
      }),
    )
    db.close()

    writeFolderSession(cli, 'cyan-skipjack', '/work/folder', [
      node(user('read note')),
      node(
        assistant('req-3', 'claude-haiku-5-5-low', '2026-11-13T04:13:00.5Z', {
          input_tokens: 10,
          output_tokens: 20,
          cache_read_tokens: 300,
          cache_creation_tokens: 40,
        }),
      ),
      node(
        assistant('req-3', 'claude-haiku-5-5-low', '2026-11-13T04:13:00.5Z', {
          input_tokens: 10,
          output_tokens: 20,
          cache_read_tokens: 300,
          cache_creation_tokens: 40,
        }),
      ),
    ])
    // A session copied into the folder store keeps its request ids, so it is not counted twice.
    writeFolderSession(cli, 'plucky-switch', '/work/proj', [node(reply)])

    const { context, rows, warnings } = scanContext(home)
    expect(await devinReader.scan(context)).toBe(true)
    expect(warnings).toEqual([])

    const byKey = stored(rows)
    expect([...byKey.keys()].sort()).toEqual(['devin:req-1', 'devin:req-2', 'devin:req-3'])
    expect(rows.filter((row) => row.key === 'devin:req-3')).toHaveLength(1)
    expect(byKey.get('devin:req-1')).toEqual({
      key: 'devin:req-1',
      source: 'log',
      agentId: 'devin',
      sessionId: 'plucky-switch',
      project: '/work/proj',
      model: 'swe-2',
      at: Date.parse('2026-11-13T04:09:19.123Z'),
      input: 467,
      output: 85,
      reasoning: null,
      cacheRead: 12_633,
      cacheWrite: 6163,
      cacheWrite1h: 0,
      turn: 0,
    })
    expect(byKey.get('devin:req-2')).toMatchObject({
      sessionId: 'poised-trust',
      project: '/work/other',
      model: 'claude-opus-5-5-fast',
      input: 2,
      cacheRead: 18_796,
      cacheWrite: 0,
    })
    expect(byKey.get('devin:req-3')).toMatchObject({
      sessionId: 'cyan-skipjack',
      project: '/work/folder',
      model: 'claude-haiku-5-5',
      at: Date.parse('2026-11-13T04:13:00.500Z'),
      input: 10,
      output: 20,
      cacheRead: 300,
      cacheWrite: 40,
    })
  })

  it('reads only new lines and changed sessions on the next scan', async () => {
    const home = tempDir()
    const cli = path.join(home, '.local', 'share', 'devin', 'cli')
    const file = path.join(cli, 'sessions.db')
    const db = createDatabase(file)
    addSession(db, 'still', '/work/a', 1794542959)
    addNode(
      db,
      'still',
      assistant('req-a', 'swe-2-high', '2026-11-13T04:00:00Z', {
        input_tokens: 1,
        output_tokens: 2,
      }),
    )
    addSession(db, 'grows', '/work/b', 1794542970)
    addNode(
      db,
      'grows',
      assistant('req-b', 'swe-2-high', '2026-11-13T04:01:00Z', {
        input_tokens: 3,
        output_tokens: 4,
      }),
    )
    db.close()
    touch(file, 1)
    const log = writeFolderSession(cli, 'folder', '/work/c', [
      node(
        assistant('req-c', 'swe-2-high', '2026-11-13T04:02:00Z', {
          input_tokens: 5,
          output_tokens: 6,
        }),
      ),
    ])

    const first = scanContext(home)
    await devinReader.scan(first.context)
    expect(first.rows.map((row) => row.key).sort()).toEqual([
      'devin:req-a',
      'devin:req-b',
      'devin:req-c',
    ])

    const write = new DatabaseSync(file)
    addNode(
      write,
      'grows',
      assistant('req-d', 'swe-2-high', '2026-11-13T04:03:00Z', {
        input_tokens: 7,
        output_tokens: 8,
      }),
    )
    write.prepare("UPDATE sessions SET last_activity_at = 1794542990 WHERE id = 'grows'").run()
    write.close()
    touch(file, 2)
    appendFileSync(
      log,
      node(
        assistant('req-e', 'swe-2-high', '2026-11-13T04:04:00Z', {
          input_tokens: 9,
          output_tokens: 10,
        }),
      ),
    )

    const second = scanContext(home, {}, first.cursors)
    await devinReader.scan(second.context)
    const keys = second.rows.map((row) => row.key)
    // The changed session is read whole; its earlier request comes again under the same key.
    expect(keys.sort()).toEqual(['devin:req-b', 'devin:req-d', 'devin:req-e'])
    expect(keys).not.toContain('devin:req-a')
    expect(keys).not.toContain('devin:req-c')

    const byKey = stored([...first.rows, ...second.rows])
    expect(byKey.size).toBe(5)
    expect([...byKey.values()].reduce((sum, row) => sum + row.input, 0)).toBe(25)

    const third = scanContext(home, {}, second.cursors)
    await devinReader.scan(third.context)
    expect(third.rows).toEqual([])
    expect(third.plans).toEqual([0])

    const rescan = scanContext(home)
    await devinReader.scan(rescan.context)
    expect(stored(rescan.rows)).toEqual(byKey)
  })

  it('resolves false when no session folder is there', async () => {
    const home = tempDir()
    mkdirSync(path.join(home, '.config', 'devin'), { recursive: true })
    const { context, plans } = scanContext(home)
    expect(await devinReader.scan(context)).toBe(false)
    expect(plans).toEqual([])
  })

  it('honors DEVIN_SESSIONS_DIR, XDG_DATA_HOME, added paths and added instances', async () => {
    const home = tempDir()
    const moved = tempDir()
    const data = tempDir()
    writeFolderSession(path.join(moved, 'cli'), 'moved', '/w', [
      node(
        assistant('req-m', 'swe-2-high', '2026-11-13T04:00:00Z', {
          input_tokens: 1,
          output_tokens: 1,
        }),
      ),
    ])
    writeFolderSession(path.join(data, 'devin', 'cli'), 'xdg', '/w', [
      node(
        assistant('req-x', 'swe-2-high', '2026-11-13T04:00:00Z', {
          input_tokens: 1,
          output_tokens: 1,
        }),
      ),
    ])
    const env = { DEVIN_SESSIONS_DIR: moved, XDG_DATA_HOME: data }

    expect(devinReader.locations(env, home)).toEqual([
      path.join(moved, 'cli'),
      path.join(data, 'devin', 'cli'),
    ])
    const { context, rows } = scanContext(home, env)
    expect(await devinReader.scan(context)).toBe(true)
    expect(rows.map((row) => row.key).sort()).toEqual(['devin:req-m', 'devin:req-x'])

    const extra = tempDir()
    writeFolderSession(path.join(extra, 'cli'), 'extra', '/w', [
      node(
        assistant('req-y', 'swe-2-high', '2026-11-13T04:00:00Z', {
          input_tokens: 1,
          output_tokens: 1,
        }),
      ),
    ])
    const added = scanContext(home, {}, new Map(), [extra])
    expect(await devinReader.scan(added.context)).toBe(true)
    expect(added.rows.map((row) => row.key)).toEqual(['devin:req-y'])

    const instance = createDevinReader('devin~work')
    const other = scanContext(home, { DEVIN_SESSIONS_DIR: moved })
    await instance.scan(other.context)
    expect(other.rows[0]).toMatchObject({ key: 'devin:req-m', agentId: 'devin~work' })
    expect([...other.cursors.keys()][0]).toMatch(/^devin~work:/)
  })
})
