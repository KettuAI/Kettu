import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentId } from '@shared/thread'
import type { FileCursor, ScanContext, UsageRow } from '../model'
import { qwenProjectsFolders, qwenReader } from './qwen'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-usage-qwen-'))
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
  const plans: number[] = []
  const warnings: string[] = []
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
  return { context, rows, cursors, plans, warnings }
}

const SESSION = '0a1b2c3d-1111-2222-3333-444455556666'
const SIDECAR_SESSION = '9f8e7d6c-1111-2222-3333-444455556666'
const CWD = '/repo/demo'

interface Response {
  uuid: string
  execution?: string
  model?: string
  auth?: string
  input: number
  output: number
  cached?: number
  thoughts?: number
  total?: number
  at?: string
  session?: string
  extra?: Record<string, unknown>
}

function apiResponse(r: Response): string {
  return `${JSON.stringify({
    uuid: r.uuid,
    parentUuid: null,
    sessionId: r.session ?? SESSION,
    timestamp: '2026-12-20T10:00:01.000Z',
    type: 'system',
    subtype: 'ui_telemetry',
    cwd: CWD,
    version: '0.30.9',
    systemPayload: {
      uiEvent: {
        'event.name': 'qwen-code.api_response',
        'event.timestamp': r.at ?? '2026-12-20T10:00:00.000Z',
        response_id: `resp-${r.uuid}`,
        ...(r.execution ? { execution_id: r.execution } : {}),
        model: r.model ?? 'qwen3-coder-plus',
        duration_ms: 1200,
        input_token_count: r.input,
        output_token_count: r.output,
        cached_content_token_count: r.cached ?? 0,
        thoughts_token_count: r.thoughts ?? 0,
        total_token_count: r.total ?? 0,
        prompt_id: 'p1',
        auth_type: r.auth ?? 'openai',
      },
    },
    ...r.extra,
  })}\n`
}

function chatsDir(qwenHome: string): string {
  const dir = path.join(qwenHome, 'projects', '-repo-demo', 'chats')
  mkdirSync(dir, { recursive: true })
  return dir
}

function writeSession(qwenHome: string): string {
  const file = path.join(chatsDir(qwenHome), `${SESSION}.jsonl`)
  const lines = [
    `${JSON.stringify({ uuid: 'u0', sessionId: SESSION, type: 'user', cwd: CWD, message: { role: 'user', parts: [{ text: 'hi' }] } })}\n`,
    // OpenAI-compatible: the output count already holds the thoughts.
    apiResponse({
      uuid: 'r1',
      execution: 'exec-1',
      input: 1000,
      cached: 400,
      output: 300,
      thoughts: 100,
      total: 1300,
    }),
    // Gemini: thoughts are reported apart and added to the total.
    apiResponse({
      uuid: 'r2',
      execution: 'exec-2',
      auth: 'gemini',
      model: 'gemini-2.5-pro',
      input: 500,
      cached: 100,
      output: 50,
      thoughts: 20,
      total: 570,
      at: '2026-12-20T10:05:00.000Z',
    }),
    // The assistant record repeats the response's usage; it is not counted twice.
    `${JSON.stringify({ uuid: 'a1', sessionId: SESSION, type: 'assistant', cwd: CWD, model: 'qwen3-coder-plus', usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 300 } })}\n`,
    // Copied from another session by a fork.
    apiResponse({
      uuid: 'r3',
      execution: 'exec-3',
      input: 999,
      output: 9,
      extra: { forkedFrom: { sessionId: 'other', messageUuid: 'r3' } },
    }),
    apiResponse({ uuid: 'r4', execution: 'exec-4', input: 0, output: 0 }),
  ]
  writeFileSync(file, lines.join(''), 'utf8')
  return file
}

describe('qwen reader', () => {
  it('maps api_response events, takes the cache out of input and counts thoughts once', async () => {
    const home = tempDir()
    writeSession(path.join(home, '.qwen'))
    const { context, rows } = scanContext(home)

    await expect(qwenReader.scan(context)).resolves.toBe(true)

    expect(rows.map((row) => row.key).sort()).toEqual([
      `qwen:${SESSION}:exec-1`,
      `qwen:${SESSION}:exec-2`,
    ])
    expect(rows.find((row) => row.key.endsWith('exec-1'))).toEqual({
      key: `qwen:${SESSION}:exec-1`,
      source: 'log',
      agentId: 'qwen',
      sessionId: SESSION,
      project: CWD,
      model: 'qwen3-coder-plus',
      at: Date.parse('2026-12-20T10:00:00.000Z'),
      input: 600,
      output: 300,
      reasoning: null,
      cacheRead: 400,
      cacheWrite: 0,
      cacheWrite1h: 0,
      turn: 0,
    })
    expect(rows.find((row) => row.key.endsWith('exec-2'))).toMatchObject({
      model: 'gemini-2.5-pro',
      at: Date.parse('2026-12-20T10:05:00.000Z'),
      input: 400,
      output: 50,
      reasoning: 20,
      cacheRead: 100,
    })
  })

  it('reads the telemetry sidecar, keying an event without an execution id by its record', async () => {
    const home = tempDir()
    const dir = chatsDir(path.join(home, '.qwen'))
    writeFileSync(
      path.join(dir, `${SIDECAR_SESSION}.telemetry.json`),
      apiResponse({ uuid: 'side-1', session: SIDECAR_SESSION, input: 40, output: 4 }),
    )
    // Other sidecars and files are not session records.
    writeFileSync(
      path.join(dir, `${SIDECAR_SESSION}.title.json`),
      apiResponse({ uuid: 'x', input: 1, output: 1 }),
    )
    const { context, rows } = scanContext(home)

    await qwenReader.scan(context)

    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      key: `qwen:${SIDECAR_SESSION}:side-1`,
      sessionId: SIDECAR_SESSION,
      input: 40,
      output: 4,
      reasoning: null,
    })
  })

  it('reads only appended lines on the next scan', async () => {
    const home = tempDir()
    const file = writeSession(path.join(home, '.qwen'))
    const cursors = new Map<string, FileCursor>()
    const first = scanContext(home, {}, cursors)
    await qwenReader.scan(first.context)
    expect(first.rows).toHaveLength(2)

    const idle = scanContext(home, {}, cursors)
    await qwenReader.scan(idle.context)
    expect(idle.rows).toHaveLength(0)
    expect(idle.plans).toEqual([0])

    appendFileSync(file, apiResponse({ uuid: 'r5', execution: 'exec-5', input: 10, output: 5 }))
    const next = scanContext(home, {}, cursors)
    await qwenReader.scan(next.context)
    expect(next.rows.map((row) => row.key)).toEqual([`qwen:${SESSION}:exec-5`])
  })

  it('keeps keys across a rescan without cursors and an archived file', async () => {
    const home = tempDir()
    const file = writeSession(path.join(home, '.qwen'))
    const first = scanContext(home)
    await qwenReader.scan(first.context)

    const archive = path.join(path.dirname(file), 'archive')
    mkdirSync(archive)
    renameSync(file, path.join(archive, path.basename(file)))
    const again = scanContext(home)
    await qwenReader.scan(again.context)

    expect(again.rows.map((row) => row.key).sort()).toEqual(first.rows.map((row) => row.key).sort())
  })

  it('recovers records glued onto one line by an interrupted append', async () => {
    const home = tempDir()
    const file = path.join(chatsDir(path.join(home, '.qwen')), `${SESSION}.jsonl`)
    const glued =
      apiResponse({ uuid: 'g1', execution: 'exec-g1', input: 7, output: 1 }).trim() +
      apiResponse({ uuid: 'g2', execution: 'exec-g2', input: 8, output: 2 })
    writeFileSync(file, glued)
    const { context, rows } = scanContext(home)

    await qwenReader.scan(context)

    expect(rows.map((row) => row.key)).toEqual([
      `qwen:${SESSION}:exec-g1`,
      `qwen:${SESSION}:exec-g2`,
    ])
  })

  it('resolves false when no projects folder exists', async () => {
    const home = tempDir()
    const { context, rows } = scanContext(home)
    await expect(qwenReader.scan(context)).resolves.toBe(false)
    expect(rows).toEqual([])
  })

  it('honors QWEN_HOME, QWEN_RUNTIME_DIR and extra paths', async () => {
    const home = tempDir()
    const moved = path.join(home, 'qwen-home')
    const runtime = path.join(home, 'qwen-runtime')
    writeSession(runtime)

    expect(qwenProjectsFolders({ QWEN_HOME: '~/qwen-home' }, home)).toEqual([
      path.join(moved, 'projects'),
    ])
    expect(
      qwenReader.locations({ QWEN_HOME: moved, QWEN_RUNTIME_DIR: 'qwen-runtime' }, home),
    ).toEqual([path.join(runtime, 'projects'), path.join(moved, 'projects')])

    const fromEnv = scanContext(home, { QWEN_RUNTIME_DIR: runtime })
    await expect(qwenReader.scan(fromEnv.context)).resolves.toBe(true)
    expect(fromEnv.rows).toHaveLength(2)

    const fromExtra = scanContext(home, {}, new Map(), [runtime])
    await expect(qwenReader.scan(fromExtra.context)).resolves.toBe(true)
    expect(fromExtra.rows).toHaveLength(2)
  })

  it('binds an added instance to its own agent id and cursors', async () => {
    const home = tempDir()
    writeSession(path.join(home, '.qwen'))
    const reader = qwenReader.forAgent!('qwen~work' as AgentId)
    const { context, rows, cursors } = scanContext(home)

    await reader.scan(context)

    expect(rows.every((row) => row.agentId === 'qwen~work')).toBe(true)
    expect(rows.every((row) => row.key.startsWith('qwen:'))).toBe(true)
    expect([...cursors.keys()].every((id) => id.startsWith('qwen~work:'))).toBe(true)
  })
})
