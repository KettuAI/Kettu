import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { FileCursor, ScanContext, UsageRow } from '../model'
import { createDroidReader, droidModelName, droidReader } from './droid'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-usage-droid-'))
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

interface Usage {
  inputTokens: number
  outputTokens: number
  cacheCreationTokens?: number
  cacheReadTokens?: number
  thinkingTokens?: number
}

function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`
}

function message(id: string, timestamp: string, role = 'assistant'): string {
  return line({
    type: 'message',
    id,
    timestamp,
    message: { role, content: [{ type: 'text', text: `"type":"message" ${id}` }] },
  })
}

function writeSession(
  sessions: string,
  id: string,
  options: {
    folder?: string
    cwd?: string
    calling?: string
    forkedAt?: string
    model?: string
    usage?: Usage | null
    lines?: string[]
  } = {},
): { transcript: string; settings: string } {
  const dir = path.join(sessions, options.folder ?? '-repo-demo')
  mkdirSync(dir, { recursive: true })
  const transcript = path.join(dir, `${id}.jsonl`)
  const settings = path.join(dir, `${id}.settings.json`)
  writeFileSync(
    transcript,
    line({
      type: 'session_start',
      id,
      title: 'New Session',
      cwd: options.cwd ?? '/repo/demo',
      ...(options.calling ? { callingSessionId: options.calling } : {}),
      ...(options.forkedAt ? { parent: 'source', forkedAtMessageId: options.forkedAt } : {}),
    }) + (options.lines ?? []).join(''),
  )
  if (options.usage !== null) {
    writeSettings(settings, options.model ?? 'claude-sonnet-4-5-20250929', options.usage)
  }
  return { transcript, settings }
}

function writeSettings(file: string, model: string, usage: Usage | undefined): void {
  writeFileSync(
    file,
    JSON.stringify({
      model,
      reasoningEffort: 'high',
      tokenUsage: {
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        thinkingTokens: 0,
        factoryCredits: 0,
        ...(usage ?? { inputTokens: 100, outputTokens: 10 }),
      },
      inclusiveTokenUsage: { inputTokens: 999_999, outputTokens: 999_999 },
      lastCallTokenUsage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0 },
    }),
  )
}

/** Moves a file's time on, so a rewrite within one clock tick still reads as a change. */
function touch(file: string, seconds: number): void {
  const at = new Date(Date.UTC(2026, 11, 20, 12, 0, seconds))
  utimesSync(file, at, at)
}

/** The rows as the store keeps them: one per key, the later write replacing the earlier. */
function stored(rows: readonly UsageRow[]): Map<string, UsageRow> {
  return new Map(rows.map((row) => [row.key, row]))
}

describe('Factory Droid reader', () => {
  it('maps a session total to one row, keeps cache apart and counts thinking inside output', async () => {
    const home = tempDir()
    const sessions = path.join(home, '.factory', 'sessions')
    writeSession(sessions, 'main-1', {
      cwd: '/repo/demo',
      usage: {
        inputTokens: 1200,
        outputTokens: 340,
        cacheCreationTokens: 800,
        cacheReadTokens: 15_000,
        thinkingTokens: 120,
      },
      lines: [
        message('u1', '2026-12-20T10:00:00.000Z', 'user'),
        message('a1', '2026-12-20T10:00:05.000Z'),
        message('a2', '2026-12-20T10:01:30.500Z'),
        line({ type: 'agent_turn_outcome', reason: 'done' }),
      ],
    })
    // A subagent's transcript counts under the session that called it, with its own total.
    writeSession(sessions, 'sub-1', {
      calling: 'main-1',
      cwd: '/repo/demo/pkg',
      usage: { inputTokens: 50, outputTokens: 5 },
      lines: [message('s1', '2026-12-20T10:00:40.000Z')],
    })
    // A fork's copied messages are its source's; only its own date it.
    writeSession(sessions, 'fork-1', {
      forkedAt: 'copied-2',
      usage: { inputTokens: 70, outputTokens: 7 },
      lines: [
        message('copied-1', '2026-12-20T09:00:00.000Z', 'user'),
        message('copied-2', '2026-12-20T23:00:00.000Z'),
        message('own-1', '2026-12-20T11:00:00.000Z'),
      ],
    })
    // Neither an older session without settings nor an all-zero total is a row.
    writeSession(sessions, 'no-settings', { usage: null })
    writeSession(sessions, 'empty', { usage: { inputTokens: 0, outputTokens: 0 } })

    const { context, rows, plans } = scanContext(home)
    expect(await droidReader.scan(context)).toBe(true)
    expect(plans).toEqual([5])

    const byKey = stored(rows)
    expect([...byKey.keys()].sort()).toEqual(['droid:fork-1', 'droid:main-1', 'droid:sub-1'])
    expect(byKey.get('droid:main-1')).toEqual({
      key: 'droid:main-1',
      source: 'log',
      agentId: 'droid',
      sessionId: 'main-1',
      project: '/repo/demo',
      model: 'claude-sonnet-4-5',
      at: Date.parse('2026-12-20T10:01:30.500Z'),
      input: 1200,
      output: 340,
      reasoning: null,
      cacheRead: 15_000,
      cacheWrite: 800,
      cacheWrite1h: 0,
      turn: 0,
    })
    expect(byKey.get('droid:sub-1')).toMatchObject({
      sessionId: 'main-1',
      project: '/repo/demo/pkg',
      input: 50,
      output: 5,
    })
    expect(byKey.get('droid:fork-1')).toMatchObject({
      sessionId: 'fork-1',
      at: Date.parse('2026-12-20T11:00:00.000Z'),
      input: 70,
    })
  })

  it('names custom models by the model their entry asks for', async () => {
    const customs = new Map([['custom:My-Kimi-0', 'moonshotai/kimi-k2-0905']])
    expect(droidModelName('custom:My-Kimi-0', customs)).toBe('kimi-k2-0905')
    expect(droidModelName('custom:Kimi-K2-[Groq]-0', customs)).toBe('kimi-k2')
    expect(droidModelName('custom:kettu-1a2b3c4d', customs)).toBe('')
    expect(droidModelName('gpt-5-codex', customs)).toBe('gpt-5-codex')
    expect(droidModelName(null, customs)).toBe('')

    const home = tempDir()
    const factory = path.join(home, '.factory')
    mkdirSync(factory, { recursive: true })
    writeFileSync(
      path.join(factory, 'settings.json'),
      `{
        // droid's settings allow comments
        "customModels": [{ "id": "custom:My-Kimi-0", "model": "kimi-k2-0905", "baseUrl": "https://x" }],
      }`,
    )
    writeSession(path.join(factory, 'sessions'), 'custom-1', {
      model: 'custom:My-Kimi-0',
      lines: [message('a1', '2026-12-20T10:00:00.000Z')],
    })
    const { context, rows } = scanContext(home)
    await droidReader.scan(context)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.model).toBe('kimi-k2-0905')
  })

  it('reads only what changed and rewrites the session row with the grown total', async () => {
    const home = tempDir()
    const sessions = path.join(home, '.factory', 'sessions')
    const grows = writeSession(sessions, 'grows', {
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 1000 },
      lines: [message('a1', '2026-12-20T10:00:00.000Z')],
    })
    writeSession(sessions, 'still', {
      usage: { inputTokens: 300, outputTokens: 30 },
      lines: [message('b1', '2026-12-20T09:00:00.000Z')],
    })
    touch(grows.transcript, 1)
    touch(grows.settings, 1)

    const first = scanContext(home)
    await droidReader.scan(first.context)
    expect(first.rows).toHaveLength(2)

    appendFileSync(grows.transcript, message('a2', '2026-12-20T10:05:00.000Z'))
    writeSettings(grows.settings, 'claude-sonnet-4-5-20250929', {
      inputTokens: 250,
      outputTokens: 45,
      cacheReadTokens: 3000,
    })
    touch(grows.transcript, 2)
    touch(grows.settings, 2)

    const second = scanContext(home, {}, first.cursors)
    await droidReader.scan(second.context)
    expect(second.plans).toEqual([1])
    expect(second.rows).toHaveLength(1)
    expect(second.rows[0]).toMatchObject({
      key: 'droid:grows',
      at: Date.parse('2026-12-20T10:05:00.000Z'),
      input: 250,
      output: 45,
      cacheRead: 3000,
    })

    const byKey = stored([...first.rows, ...second.rows])
    expect(byKey.size).toBe(2)
    const total = [...byKey.values()].reduce((sum, row) => sum + row.input, 0)
    expect(total).toBe(550)

    const third = scanContext(home, {}, second.cursors)
    await droidReader.scan(third.context)
    expect(third.rows).toEqual([])
    expect(third.plans).toEqual([0])
  })

  it('gives the same keys and figures on a rescan without cursors', async () => {
    const home = tempDir()
    const sessions = path.join(home, '.factory', 'sessions')
    writeSession(sessions, 'one', { lines: [message('a1', '2026-12-20T10:00:00.000Z')] })
    writeSession(sessions, 'two', {
      folder: '-other',
      lines: [message('b1', '2026-12-20T11:00:00.000Z')],
    })

    const first = scanContext(home)
    await droidReader.scan(first.context)
    const again = scanContext(home)
    await droidReader.scan(again.context)
    const sort = (rows: UsageRow[]) => [...rows].sort((a, b) => a.key.localeCompare(b.key))
    expect(sort(again.rows)).toEqual(sort(first.rows))
    expect(first.rows.map((row) => row.key).sort()).toEqual(['droid:one', 'droid:two'])
  })

  it('leaves a settings file being rewritten for the next scan', async () => {
    const home = tempDir()
    const { settings } = writeSession(path.join(home, '.factory', 'sessions'), 'torn')
    writeFileSync(settings, '{"model":"claude-sonnet-4-5","tokenUsage":{"inputTo')
    const { context, rows, cursors, warnings } = scanContext(home)
    expect(await droidReader.scan(context)).toBe(true)
    expect(rows).toEqual([])
    expect(cursors.size).toBe(0)
    expect(warnings).toHaveLength(1)
  })

  it('resolves false when the sessions folder is missing', async () => {
    const home = tempDir()
    mkdirSync(path.join(home, '.factory'), { recursive: true })
    const { context, plans } = scanContext(home)
    expect(await droidReader.scan(context)).toBe(false)
    expect(plans).toEqual([])
  })

  it('honors FACTORY_HOME_OVERRIDE, added paths and added instances', async () => {
    const home = tempDir()
    const moved = tempDir()
    writeSession(path.join(moved, '.factory', 'sessions'), 'moved-1')
    const env = { FACTORY_HOME_OVERRIDE: moved }

    expect(droidReader.locations(env, home)).toEqual([path.join(moved, '.factory', 'sessions')])
    const { context, rows } = scanContext(home, env)
    expect(await droidReader.scan(context)).toBe(true)
    expect(rows.map((row) => row.key)).toEqual(['droid:moved-1'])

    const extra = tempDir()
    writeSession(path.join(extra, 'sessions'), 'extra-1')
    const added = scanContext(home, {}, new Map(), [extra])
    expect(await droidReader.scan(added.context)).toBe(true)
    expect(added.rows.map((row) => row.key)).toEqual(['droid:extra-1'])

    const instance = createDroidReader('droid~work')
    const other = scanContext(home, env)
    await instance.scan(other.context)
    expect(other.rows[0]).toMatchObject({ key: 'droid:moved-1', agentId: 'droid~work' })
    expect([...other.cursors.keys()][0]).toMatch(/^droid~work:/)
  })
})
