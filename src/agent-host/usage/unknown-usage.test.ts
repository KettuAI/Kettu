import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { AgentId } from '@shared/thread'
import type { TokenParts, UsageSummary } from '@shared/usage'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SCHEMA_VERSION, UsageDb } from './db'
import type { UsageReply, UsageRequest } from './protocol'
import { claudeReader } from './readers/claude'
import { startUsageService } from './service'

const MIN = 60_000
const DAY = 86_400_000
const DAY_START = Date.parse('2026-12-20T00:00:00Z')
const T0 = DAY_START + 8 * 3_600_000

let home: string
let ask: (request: Record<string, unknown>) => Promise<unknown>
let stop: () => Promise<unknown>

function openService(): void {
  let id = 0
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()
  const handle = startUsageService(
    path.join(home, 'usage.db'),
    [claudeReader],
    (reply: UsageReply) => {
      if (reply.type === 'result') waiting.get(reply.id)?.resolve(reply.value)
      if (reply.type === 'error') waiting.get(reply.id)?.reject(new Error(reply.message))
    },
  )
  ask = (request) =>
    new Promise((resolve, reject) => {
      waiting.set(++id, { resolve, reject })
      handle({ ...request, id } as UsageRequest)
    })
  stop = () => ask({ op: 'close' })
}

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'kettu-unknown-usage-'))
  openService()
})

afterEach(async () => {
  await stop().catch(() => {})
  rmSync(home, { recursive: true, force: true })
})

const scan = () =>
  ask({ op: 'scan', agents: ['claude-code'], envs: {}, home, platform: process.platform })

async function readTotals(): Promise<(TokenParts & { agentId: AgentId })[]> {
  return (await ask({
    op: 'totals',
    from: DAY_START,
    to: DAY_START + DAY,
    sources: { 'claude-code': 'log' },
  })) as (TokenParts & { agentId: AgentId })[]
}

async function readSummary(): Promise<UsageSummary> {
  return (await ask({
    op: 'summary',
    dayStarts: [DAY_START, DAY_START + DAY],
    from: DAY_START,
    to: DAY_START + DAY,
    sources: { 'claude-code': 'log' },
  })) as UsageSummary
}

function writeLog(session: string, lines: object[]): void {
  const folder = path.join(home, '.claude', 'projects', '-p')
  mkdirSync(folder, { recursive: true })
  writeFileSync(
    path.join(folder, `${session}.jsonl`),
    lines.map((line) => JSON.stringify(line) + '\n').join(''),
  )
}

interface MsgOptions {
  session?: string
  id: string
  at: number
  model?: string
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
  stopReason?: string | null
  content?: unknown
  usageExtra?: Record<string, unknown>
  messageExtra?: Record<string, unknown>
  lineExtra?: Record<string, unknown>
}

function assistantLine(opts: MsgOptions): object {
  return {
    type: 'assistant',
    sessionId: opts.session ?? 's1',
    cwd: '/p',
    timestamp: new Date(opts.at).toISOString(),
    message: {
      id: opts.id,
      model: opts.model ?? 'gemini-4-neon',
      stop_reason: opts.stopReason !== undefined ? opts.stopReason : 'tool_use',
      ...(opts.content !== undefined ? { content: opts.content } : {}),
      usage: {
        input_tokens: opts.input,
        output_tokens: opts.output,
        cache_read_input_tokens: opts.cacheRead ?? 0,
        cache_creation_input_tokens: opts.cacheWrite ?? 0,
        ...opts.usageExtra,
      },
      ...opts.messageExtra,
    },
    ...opts.lineExtra,
  }
}

function costStateLine(
  session: string,
  start: number,
  model: string,
  used: { input: number; output: number; cacheRead?: number; cacheWrite?: number },
): object {
  return {
    type: 'cost-state',
    sessionId: session,
    startTime: start,
    modelUsage: {
      [model]: {
        inputTokens: used.input,
        outputTokens: used.output,
        cacheReadInputTokens: used.cacheRead ?? 0,
        cacheCreationInputTokens: used.cacheWrite ?? 0,
      },
    },
  }
}

describe('generic detection of estimated/unknown gateway usage (#11263)', () => {
  it('excludes zero-output tool_use/content responses from totals and prevents cost-state gap leakage', async () => {
    const toolContent = [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: { file: 'a.ts' } }]
    writeLog('s1', [
      assistantLine({
        id: 'm1',
        at: T0,
        input: 2_800,
        cacheRead: 261_537,
        output: 2_320,
        content: toolContent,
      }),
      // Estimated gateway usage: huge uncached input, zero output despite returning tool_use.
      assistantLine({
        id: 'm2',
        at: T0 + MIN,
        input: 774_199,
        cacheRead: 264_337,
        output: 0,
        content: toolContent,
      }),
      assistantLine({
        id: 'm3',
        at: T0 + 2 * MIN,
        input: 4_214,
        cacheRead: 264_335,
        output: 460,
        content: toolContent,
      }),
      // Claude Code's cost-state includes m1 + m2 + m3 plus one genuine hidden permission check.
      costStateLine('s1', T0 - MIN, 'gemini-4-neon', {
        input: 2_800 + 774_199 + 4_214 + 500,
        cacheRead: 261_537 + 264_337 + 264_335 + 1_000,
        output: 2_320 + 0 + 460 + 20,
      }),
    ])

    await scan()
    const [total] = await readTotals()
    expect(total).toMatchObject({
      agentId: 'claude-code',
      requests: 3, // m1 + m3 + genuine hidden gap
      unknownRequests: 1, // m2
      input: 2_800 + 4_214 + 500,
      cacheRead: 261_537 + 264_335 + 1_000,
      output: 2_320 + 460 + 20,
    })

    // Re-importing produces the exact same result.
    await ask({ op: 'removeLogs', agentId: 'claude-code' })
    await scan()
    const [reimported] = await readTotals()
    expect(reimported).toEqual(total)
  })

  it('detects explicit flags, multi-line zero-output messages, and non-zero-output context spikes', async () => {
    const toolContent = [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: {} }]
    writeLog('s2', [
      // Normal turn 1
      assistantLine({
        session: 's2',
        id: 'm1',
        at: T0,
        input: 2_800,
        cacheRead: 261_537,
        output: 2_320,
        content: toolContent,
      }),
      // Explicit usage_unknown flag even with non-zero output
      assistantLine({
        session: 's2',
        id: 'm2',
        at: T0 + MIN,
        input: 9_000,
        cacheRead: 100,
        output: 50,
        usageExtra: { usage_unknown: true },
      }),
      // Consecutive estimated-input spikes with non-zero output followed by preserved cache prefix
      assistantLine({
        session: 's2',
        id: 'm3',
        at: T0 + 2 * MIN,
        input: 774_199,
        cacheRead: 264_337,
        output: 120,
        content: toolContent,
      }),
      assistantLine({
        session: 's2',
        id: 'm4',
        at: T0 + 3 * MIN,
        input: 780_000,
        cacheRead: 264_337,
        output: 90,
        content: toolContent,
      }),
      // Normal turn proving the 264k cache prefix survived intact (so 774k/780k inputs were estimates)
      assistantLine({
        session: 's2',
        id: 'm5',
        at: T0 + 4 * MIN,
        input: 4_214,
        cacheRead: 264_335,
        output: 460,
        content: toolContent,
      }),
      // Zero-output streaming split across two lines: content on line 1, stop_reason on line 2
      assistantLine({
        session: 's2',
        id: 'm6',
        at: T0 + 5 * MIN,
        input: 0,
        output: 0,
        stopReason: null,
        content: [{ type: 'text', text: 'All set.' }],
      }),
      assistantLine({
        session: 's2',
        id: 'm6',
        at: T0 + 5 * MIN,
        input: 0,
        output: 0,
        stopReason: 'end_turn',
        content: [],
      }),
      // Trailing estimated request (non-zero output) immediately continuing an unknown run
      assistantLine({
        session: 's2',
        id: 'm7',
        at: T0 + 6 * MIN,
        input: 790_000,
        cacheRead: 264_335,
        output: 80,
        content: toolContent,
      }),
      // Synthetic API error stub must be ignored entirely (neither normal nor unknown)
      assistantLine({
        session: 's2',
        id: 'err1',
        at: T0 + 7 * MIN,
        model: '<synthetic>',
        input: 0,
        output: 0,
        stopReason: 'end_turn',
        content: [{ type: 'text', text: 'API Error' }],
        lineExtra: { isApiErrorMessage: true },
      }),
    ])

    await scan()
    const [total] = await readTotals()
    expect(total).toMatchObject({
      requests: 2, // m1 + m5
      unknownRequests: 5, // m2 + m3 + m4 + m6 + m7
      input: 2_800 + 4_214,
      cacheRead: 261_537 + 264_335,
      output: 2_320 + 460,
    })
  })

  it('heals mid-stream zero-output messages when real output arrives and retroactively flags spikes across scans', async () => {
    const toolContent = [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: {} }]
    const m1 = assistantLine({
      session: 's3',
      id: 'm1',
      at: T0,
      input: 2_800,
      cacheRead: 261_537,
      output: 2_320,
      content: toolContent,
    })
    // Scan 1: m2 is an estimated-input spike with non-zero output at end of log; m3 is mid-stream.
    const m2 = assistantLine({
      session: 's3',
      id: 'm2',
      at: T0 + MIN,
      input: 774_199,
      cacheRead: 264_337,
      output: 120,
      content: toolContent,
    })
    const m3Partial = assistantLine({
      session: 's3',
      id: 'm3',
      at: T0 + 2 * MIN,
      input: 4_214,
      cacheRead: 264_335,
      output: 0,
      stopReason: null,
      content: [{ type: 'thinking', thinking: 'Checking...' }],
    })
    writeLog('s3', [m1, m2, m3Partial])
    await scan()

    // Scan 2: m3 finishes with real output, proving cache survived across m2 and healing m3.
    const m3Final = assistantLine({
      session: 's3',
      id: 'm3',
      at: T0 + 2 * MIN,
      input: 4_214,
      cacheRead: 264_335,
      output: 460,
      stopReason: 'end_turn',
      content: [{ type: 'text', text: 'Done.' }],
    })
    writeLog('s3', [m1, m2, m3Partial, m3Final])
    await scan()

    const [total] = await readTotals()
    expect(total).toMatchObject({
      requests: 2, // m1 + m3Final
      unknownRequests: 1, // m2 retroactively reclassified by settleSession
      input: 2_800 + 4_214,
      cacheRead: 261_537 + 264_335,
      output: 2_320 + 460,
    })
  })

  it('classifies huge zero-output claude-gap rows as unknown usage excluded from totals', async () => {
    writeLog('s4', [
      assistantLine({
        session: 's4',
        id: 'm1',
        at: T0,
        input: 3_000,
        cacheRead: 200_000,
        output: 500,
        content: [{ type: 'text', text: 'ok' }],
      }),
      // Unlogged gateway request added 500k estimated input with 0 output and 0 cache read.
      costStateLine('s4', T0 - MIN, 'gemini-4-neon', {
        input: 503_000,
        cacheRead: 200_000,
        output: 500,
      }),
    ])

    await scan()
    const [total] = await readTotals()
    expect(total).toMatchObject({
      requests: 1,
      unknownRequests: 1,
      input: 3_000,
      cacheRead: 200_000,
      output: 500,
    })
  })

  it('keeps legitimate context growth and post-compact turns untouched', async () => {
    writeLog('s5', [
      assistantLine({
        session: 's5',
        id: 'm1',
        at: T0,
        model: 'claude-sonnet-4-6',
        input: 3_000,
        cacheRead: 50_000,
        output: 400,
        content: [{ type: 'text', text: 'first' }],
      }),
      // Legitimate large pasted input (120k) whose tokens stay in context on the next turn.
      assistantLine({
        session: 's5',
        id: 'm2',
        at: T0 + MIN,
        model: 'claude-sonnet-4-6',
        input: 120_000,
        cacheRead: 50_000,
        output: 600,
        content: [{ type: 'text', text: 'second' }],
      }),
      assistantLine({
        session: 's5',
        id: 'm3',
        at: T0 + 2 * MIN,
        model: 'claude-sonnet-4-6',
        input: 2_000,
        cacheRead: 168_000,
        output: 300,
        content: [{ type: 'text', text: 'third' }],
      }),
    ])

    await scan()
    const [total] = await readTotals()
    expect(total).toMatchObject({
      requests: 3,
      input: 125_000,
      cacheRead: 268_000,
      output: 1_300,
    })
    expect(total!.unknownRequests).toBeUndefined()
  })

  it('does not fabricate $0.00 cost when a period has only unknown-usage requests', async () => {
    writeLog('s6', [
      assistantLine({
        session: 's6',
        id: 'm1',
        at: T0,
        model: 'claude-sonnet-4-6',
        input: 774_199,
        cacheRead: 264_337,
        output: 0,
        stopReason: 'tool_use',
        content: [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: {} }],
      }),
    ])

    await scan()
    const summary = await readSummary()
    expect(summary.days).toHaveLength(1)
    expect(summary.days[0]).toMatchObject({
      requests: 0,
      unknownRequests: 1,
      input: 0,
      output: 0,
      cacheRead: 0,
      cost: null,
    })
  })

  it('recalculates previously imported v10 records on upgrade both without and with logs on disk', async () => {
    await stop()
    const dbFile = path.join(home, 'usage.db')

    // Build a v10 database holding previously imported inflated gateway rows and a huge zero-output gap.
    const raw = new DatabaseSync(dbFile)
    raw.exec(`
      DROP TABLE usage;
      DROP TABLE buckets;
      CREATE TABLE usage (
        key TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        session_id TEXT,
        project TEXT,
        model TEXT NOT NULL,
        at INTEGER NOT NULL,
        input INTEGER NOT NULL,
        output INTEGER NOT NULL,
        reasoning INTEGER,
        cache_read INTEGER NOT NULL,
        cache_write INTEGER NOT NULL,
        cache_write_1h INTEGER NOT NULL,
        turn INTEGER NOT NULL,
        cost REAL,
        model_turn INTEGER NOT NULL DEFAULT 0
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX usage_by_agent ON usage (source, agent_id);
      CREATE TABLE buckets (
        quarter INTEGER NOT NULL,
        source TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        model TEXT NOT NULL,
        project TEXT NOT NULL,
        reported INTEGER NOT NULL DEFAULT 0,
        rows INTEGER NOT NULL,
        input INTEGER NOT NULL,
        output INTEGER NOT NULL,
        reasoning INTEGER NOT NULL,
        cache_read INTEGER NOT NULL,
        cache_write INTEGER NOT NULL,
        cache_write_1h INTEGER NOT NULL,
        turns INTEGER NOT NULL,
        cost REAL NOT NULL DEFAULT 0,
        model_turns INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (quarter, source, agent_id, model, project, reported)
      ) STRICT, WITHOUT ROWID;
      PRAGMA user_version = 10;
    `)
    const q = Math.floor(T0 / 900_000)
    const insertU = raw.prepare(`
      INSERT INTO usage (key, source, agent_id, session_id, project, model, at, input, output,
        reasoning, cache_read, cache_write, cache_write_1h, turn, cost, model_turn)
      VALUES (?, 'log', 'claude-code', 'legacy', '/p', 'gemini-4-neon', ?, ?, ?, NULL, ?, 0, 0, 0, NULL, 0)
    `)
    // Normal m1, zero-output inflated m2, non-zero-output spike m3, normal m4, small zero-output m5, and inflated gap.
    insertU.run('claude:m1', T0, 2_800, 2_320, 261_537)
    insertU.run('claude:m2', T0 + MIN, 774_199, 0, 264_337)
    insertU.run('claude:m3', T0 + 2 * MIN, 775_000, 120, 264_337)
    insertU.run('claude:m4', T0 + 3 * MIN, 4_214, 460, 264_335)
    insertU.run('claude:m5', T0 + 4 * MIN, 1_500, 0, 0)
    insertU.run('claude-gap:total:legacy:100', T0 + 5 * MIN, 400_000, 0, 0)
    raw
      .prepare(
        `INSERT INTO buckets (quarter, source, agent_id, model, project, reported, rows, input,
          output, reasoning, cache_read, cache_write, cache_write_1h, turns, cost, model_turns)
         VALUES (?, 'log', 'claude-code', 'gemini-4-neon', '/p', 0, 6, ?, ?, 0, ?, 0, 0, 0, 0, 0)`,
      )
      .run(
        q,
        2_800 + 774_199 + 775_000 + 4_214 + 1_500 + 400_000,
        2_320 + 0 + 120 + 460 + 0 + 0,
        261_537 + 264_337 + 264_337 + 264_335,
      )
    raw
      .prepare(
        `INSERT INTO cursors (id, agent_id, size, mtime_ns, offset, tail, state, seen_at)
         VALUES ('/tmp/legacy.jsonl', 'claude-code', 100, 1, 100, 1, NULL, ?)`,
      )
      .run(T0)
    raw.close()

    // 1. Open on v11 with NO log files on disk: in-place recalculation immediately cleans m2, m3, and gap.
    const upgraded = UsageDb.open(dbFile, () => {})
    expect(upgraded.open).toBe(true)
    const [beforeRescan] = upgraded.totals(DAY_START, DAY_START + DAY, { 'claude-code': 'log' })
    expect(beforeRescan).toMatchObject({
      requests: 3, // m1 + m4 + m5 (m5 needs transcript content to prove zero-output tool_use)
      unknownRequests: 3, // m2 + m3 + gap
      input: 2_800 + 4_214 + 1_500,
      cacheRead: 261_537 + 264_335,
      output: 2_320 + 460,
    })
    expect(upgraded.cursor('/tmp/legacy.jsonl')).toBeNull()
    upgraded.close()

    const checkVer = new DatabaseSync(dbFile, { readOnly: true })
    expect(checkVer.prepare('PRAGMA user_version').get()!.user_version).toBe(SCHEMA_VERSION)
    checkVer.close()

    // 2. When the log file IS present on disk, re-scan catches m5 too via its tool_use content and
    // updates the already-stored row in place (keepsNewer).
    writeLog('legacy', [
      assistantLine({
        session: 'legacy',
        id: 'm1',
        at: T0,
        input: 2_800,
        cacheRead: 261_537,
        output: 2_320,
      }),
      assistantLine({
        session: 'legacy',
        id: 'm2',
        at: T0 + MIN,
        input: 774_199,
        cacheRead: 264_337,
        output: 0,
        stopReason: 'tool_use',
      }),
      assistantLine({
        session: 'legacy',
        id: 'm3',
        at: T0 + 2 * MIN,
        input: 775_000,
        cacheRead: 264_337,
        output: 120,
      }),
      assistantLine({
        session: 'legacy',
        id: 'm4',
        at: T0 + 3 * MIN,
        input: 4_214,
        cacheRead: 264_335,
        output: 460,
      }),
      assistantLine({
        session: 'legacy',
        id: 'm5',
        at: T0 + 4 * MIN,
        input: 1_500,
        cacheRead: 0,
        output: 0,
        stopReason: 'tool_use',
        content: [{ type: 'tool_use', id: 'tu_5', name: 'Read', input: {} }],
      }),
    ])
    openService()
    await scan()
    const [afterRescan] = await readTotals()
    expect(afterRescan).toMatchObject({
      requests: 2, // m1 + m4
      unknownRequests: 3, // m2 + m3 + m5 (stale orphan gap removed by settleSession)
      input: 2_800 + 4_214,
      cacheRead: 261_537 + 264_335,
      output: 2_320 + 460,
    })
  })
})
