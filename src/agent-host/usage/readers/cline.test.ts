import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { FileCursor, ScanContext, UsageRow } from '../model'
import { clineReader, createClineReader, freshInput } from './cline'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-usage-cline-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function createScanContext(
  home: string,
  env: Record<string, string | undefined> = {},
  extraPaths: readonly string[] = [],
  cursors = new Map<string, FileCursor>(),
) {
  const rows: UsageRow[] = []
  const committed: string[] = []
  const warnings: string[] = []
  const ctx: ScanContext = {
    platform: process.platform,
    home,
    env,
    signal: new AbortController().signal,
    extraPaths,
    cursor: (id) => cursors.get(id) ?? null,
    commit: (batch, cursor) => {
      rows.push(...batch)
      committed.push(cursor.id)
      cursors.set(cursor.id, cursor)
    },
    plan: () => {},
    done: () => {},
    log: (level, message) => {
      if (level !== 'info') warnings.push(message)
    },
  }
  return { ctx, rows, committed, warnings, cursors }
}

function byKey(rows: readonly UsageRow[]): Map<string, UsageRow> {
  return new Map(rows.map((row) => [row.key, row]))
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2), 'utf8')
}

function sdkSession(
  sessionsDir: string,
  id: string,
  messages: unknown[],
  metadata: Record<string, unknown> = {},
): string {
  writeJson(path.join(sessionsDir, id, `${id}.json`), {
    version: 1,
    session_id: id,
    source: 'cli',
    started_at: '2026-12-20T09:00:00.000Z',
    provider: 'openai',
    model: 'openai/gpt-5.4',
    cwd: '/repo/cline-app',
    workspace_root: '/repo',
    metadata,
  })
  const file = path.join(sessionsDir, id, `${id}.messages.json`)
  writeJson(file, { version: 1, agent: 'lead', sessionId: id, messages })
  return file
}

const T0 = Date.parse('2026-12-20T10:00:00.000Z')

const SDK_MESSAGES = [
  { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }], ts: T0 },
  {
    id: 'a1',
    role: 'assistant',
    content: [{ type: 'text', text: 'one' }],
    ts: T0 + 1000,
    modelInfo: { id: 'anthropic/claude-sonnet-4-5-20250929', provider: 'anthropic' },
    // The SDK's normalized usage: input includes the cache reads and writes.
    metrics: {
      inputTokens: 1000,
      outputTokens: 50,
      cacheReadTokens: 600,
      cacheWriteTokens: 100,
      cost: 0.02,
    },
  },
  {
    id: 'a2',
    role: 'assistant',
    content: [{ type: 'text', text: 'two' }],
    ts: T0 + 2000,
    // A custom provider reporting input without the cache.
    metrics: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 5000, cacheWriteTokens: 0 },
  },
  { id: 'a3', role: 'assistant', content: [], ts: T0 + 3000 },
  {
    id: 'a4',
    role: 'assistant',
    content: [],
    ts: T0 + 4000,
    metrics: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0 },
  },
]

function classicTask(dataDir: string, id: string, messages: unknown[]): string {
  const file = path.join(dataDir, 'tasks', id, 'ui_messages.json')
  writeJson(file, messages)
  return file
}

function apiReq(ts: number, info: Record<string, unknown>, modelId?: string): unknown {
  return {
    ts,
    type: 'say',
    say: 'api_req_started',
    text: JSON.stringify(info),
    ...(modelId ? { modelInfo: { modelId, providerId: 'anthropic', mode: 'act' } } : {}),
  }
}

describe('Cline reader', () => {
  it('normalizes cache-inclusive input only when the input can hold the cache', () => {
    expect(freshInput(1000, 600, 100)).toBe(300)
    expect(freshInput(700, 600, 100)).toBe(0)
    expect(freshInput(20, 5000, 0)).toBe(20)
    expect(freshInput(500, 0, 0)).toBe(500)
  })

  it('maps SDK session messages, subagent files and classic tasks', async () => {
    const home = tempDir()
    const dataDir = path.join(home, '.cline', 'data')
    const sessionsDir = path.join(dataDir, 'sessions')
    sdkSession(sessionsDir, 'sess-1', SDK_MESSAGES)
    writeJson(path.join(sessionsDir, 'sess-1', 'explorer.messages.json'), {
      version: 1,
      agent: 'subagent',
      sessionId: 'sess-1__explorer',
      messages: [
        {
          id: 's1',
          role: 'assistant',
          content: [],
          ts: T0 + 5000,
          modelInfo: { id: 'claude-haiku-4-5', provider: 'anthropic' },
          metrics: {
            inputTokens: 300,
            outputTokens: 30,
            cacheReadTokens: 200,
            cacheWriteTokens: 0,
          },
        },
      ],
    })

    writeJson(path.join(dataDir, 'state', 'taskHistory.json'), [
      { id: 'task-1', ts: T0, task: 'fix', cwdOnTaskInitialization: '/repo/classic' },
    ])
    writeJson(path.join(dataDir, 'tasks', 'task-1', 'task_metadata.json'), {
      files_in_context: [],
      model_usage: [
        { ts: T0 - 1000, model_id: 'gpt-5.4', model_provider_id: 'openai', mode: 'act' },
      ],
    })
    classicTask(dataDir, 'task-1', [
      { ts: T0, type: 'say', say: 'task', text: 'fix' },
      apiReq(
        T0 + 100,
        { tokensIn: 3, tokensOut: 200, cacheWrites: 1500, cacheReads: 20000, cost: 0.05 },
        'claude-sonnet-4-5-20250929',
      ),
      // Classic buckets are apart even when input outweighs the cache.
      apiReq(T0 + 200, { tokensIn: 8000, tokensOut: 100, cacheReads: 2000, cost: 0 }),
      apiReq(T0 + 300, { request: '<task>fix</task>' }),
      { ts: T0 + 400, type: 'say', say: 'deleted_api_reqs', text: '{"tokensIn":999}' },
    ])

    const scan = createScanContext(home)
    expect(await clineReader.scan(scan.ctx)).toBe(true)
    const rows = byKey(scan.rows)
    expect([...rows.keys()].sort()).toEqual([
      'cline:sess-1:a1',
      'cline:sess-1:a2',
      'cline:sess-1__explorer:s1',
      'cline:task-1:req:1797760800100',
      'cline:task-1:req:1797760800200',
    ])
    expect(rows.get('cline:sess-1:a1')).toEqual({
      key: 'cline:sess-1:a1',
      source: 'log',
      agentId: 'cline',
      sessionId: 'sess-1',
      project: '/repo/cline-app',
      model: 'claude-sonnet-4-5',
      at: T0 + 1000,
      input: 300,
      output: 50,
      reasoning: null,
      cacheRead: 600,
      cacheWrite: 100,
      cacheWrite1h: 0,
      turn: 0,
      cost: 0.02,
    })
    const custom = rows.get('cline:sess-1:a2')!
    expect(custom).toMatchObject({ input: 20, cacheRead: 5000, model: 'gpt-5.4' })
    expect(custom).not.toHaveProperty('cost')
    expect(rows.get('cline:sess-1__explorer:s1')).toMatchObject({
      sessionId: 'sess-1',
      project: '/repo/cline-app',
      model: 'claude-haiku-4-5',
      input: 100,
    })
    expect(rows.get('cline:task-1:req:1797760800100')).toMatchObject({
      sessionId: 'task-1',
      project: '/repo/classic',
      model: 'claude-sonnet-4-5',
      at: T0 + 100,
      input: 3,
      output: 200,
      cacheRead: 20000,
      cacheWrite: 1500,
      cost: 0.05,
    })
    const second = rows.get('cline:task-1:req:1797760800200')!
    expect(second).toMatchObject({ input: 8000, cacheRead: 2000, model: 'gpt-5.4' })
    expect(second).not.toHaveProperty('cost')
  })

  it('reads only changed files and keeps its keys across rescans', async () => {
    const home = tempDir()
    const dataDir = path.join(home, '.cline', 'data')
    const sessionFile = sdkSession(path.join(dataDir, 'sessions'), 'sess-1', SDK_MESSAGES)
    const taskFile = classicTask(dataDir, 'task-1', [apiReq(T0, { tokensIn: 10, tokensOut: 5 })])

    const first = createScanContext(home)
    await clineReader.scan(first.ctx)
    expect(first.committed.sort()).toEqual([sessionFile, taskFile].sort())
    const firstKeys = [...byKey(first.rows).keys()].sort()

    const idle = createScanContext(home, {}, [], first.cursors)
    expect(await clineReader.scan(idle.ctx)).toBe(true)
    expect(idle.committed).toEqual([])

    // The SDK rewrites the whole file as a session goes on.
    sdkSession(path.join(dataDir, 'sessions'), 'sess-1', [
      ...SDK_MESSAGES,
      {
        id: 'a5',
        role: 'assistant',
        content: [],
        ts: T0 + 6000,
        metrics: { inputTokens: 40, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    ])
    const later = new Date(Date.now() + 5000)
    utimesSync(sessionFile, later, later)
    const next = createScanContext(home, {}, [], first.cursors)
    await clineReader.scan(next.ctx)
    expect(next.committed).toEqual([sessionFile])
    const merged = byKey([...first.rows, ...next.rows])
    expect(merged.size).toBe(firstKeys.length + 1)
    expect(merged.get('cline:sess-1:a5')).toMatchObject({ input: 40, output: 4 })

    const fresh = createScanContext(home)
    await clineReader.scan(fresh.ctx)
    expect([...byKey(fresh.rows).keys()].sort()).toEqual([...merged.keys()].sort())
    expect(fresh.rows).toHaveLength(merged.size)
  })

  it('skips the copied history of forks and of resumed classic tasks', async () => {
    const home = tempDir()
    const sessionsDir = path.join(home, '.cline', 'data', 'sessions')
    sdkSession(sessionsDir, 'fork-1', SDK_MESSAGES, {
      fork: { forkedFromSessionId: 'sess-1', forkedAt: new Date(T0 + 1500).toISOString() },
    })
    sdkSession(sessionsDir, 'legacy-1', [
      { role: 'user', content: 'old task' },
      {
        id: 'old',
        role: 'assistant',
        content: [],
        ts: T0,
        metrics: {
          inputTokens: 90000,
          outputTokens: 9000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      },
      {
        id: 'warn',
        role: 'user',
        content:
          'Warning: this is a legacy conversation, which means tool names may have changed. Please use the most up-to-date tools you are aware of.',
      },
      {
        id: 'new',
        role: 'assistant',
        content: [],
        ts: T0 + 100,
        metrics: { inputTokens: 70, outputTokens: 7, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    ])

    const scan = createScanContext(home)
    await clineReader.scan(scan.ctx)
    expect([...byKey(scan.rows).keys()].sort()).toEqual(['cline:fork-1:a2', 'cline:legacy-1:new'])
  })

  it('honors CLINE_DIR, CLINE_SESSION_DATA_DIR and added paths, and reports missing logs', async () => {
    const home = tempDir()
    expect(await clineReader.scan(createScanContext(home).ctx)).toBe(false)

    const moved = path.join(home, 'cline-home')
    const sessionsDir = path.join(home, 'elsewhere', 'sessions')
    const editorStorage = path.join(home, 'Code', 'globalStorage', 'saoudrizwan.claude-dev')
    sdkSession(sessionsDir, 'env-sess', SDK_MESSAGES.slice(0, 2))
    classicTask(path.join(moved, 'data'), 'moved-task', [apiReq(T0, { tokensIn: 1, tokensOut: 1 })])
    classicTask(editorStorage, 'editor-task', [apiReq(T0, { tokensIn: 2, tokensOut: 2 })])
    const env = { CLINE_DIR: moved, CLINE_SESSION_DATA_DIR: sessionsDir }

    expect(clineReader.locations(env, home, process.platform, [editorStorage])).toEqual([
      sessionsDir,
      path.join(moved, 'data', 'tasks'),
      path.join(editorStorage, 'tasks'),
    ])
    const scan = createScanContext(home, env, [editorStorage])
    expect(await clineReader.scan(scan.ctx)).toBe(true)
    expect([...byKey(scan.rows).keys()].sort()).toEqual([
      'cline:editor-task:req:1797760800000',
      'cline:env-sess:a1',
      'cline:moved-task:req:1797760800000',
    ])
  })

  it('warns about an unreadable file without committing it', async () => {
    const home = tempDir()
    const file = path.join(home, '.cline', 'data', 'sessions', 'bad', 'bad.messages.json')
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, '{"messages": [', 'utf8')

    const scan = createScanContext(home)
    expect(await clineReader.scan(scan.ctx)).toBe(true)
    expect(scan.committed).toEqual([])
    expect(scan.warnings.some((message) => message.includes(file))).toBe(true)
  })

  it('keeps an added instance on cursors of its own', async () => {
    const home = tempDir()
    const file = sdkSession(path.join(home, '.cline', 'data', 'sessions'), 's', SDK_MESSAGES)
    const scan = createScanContext(home)
    await createClineReader('cline~work').scan(scan.ctx)
    expect(scan.committed).toEqual([`cline~work:${file}`])
    expect(scan.rows.every((row) => row.agentId === 'cline~work')).toBe(true)
  })
})
