import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { AgentId } from '@shared/thread'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { recordHidden, recordRows } from './record'
import { claudeReader } from './readers/claude'
import type { UsageReply, UsageRequest } from './protocol'
import type { LogReader, UsageRow } from './model'
import { startUsageService } from './service'

const MIN = 60_000
const T0 = Date.parse('2026-12-20T08:00:00Z')

let home: string
let ask: (request: Record<string, unknown>) => Promise<unknown>
let stop: () => Promise<unknown>

/** An agent's logs, as far as these tests need them: one row of 10 tokens for each session. */
const plainReader = (agentId: AgentId, sessions: readonly string[]): LogReader => ({
  agentId,
  locations: () => [],
  scan: (context) => {
    const rows = sessions.map((sessionId): UsageRow => ({
      key: `${agentId}:${sessionId}:1`,
      source: 'log',
      agentId,
      sessionId,
      project: '/p',
      model: 'gpt-6',
      at: T0,
      input: 5,
      output: 5,
      reasoning: null,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      turn: 0,
    }))
    const cursor = { id: agentId, agentId, size: 0, mtimeNs: 0n, offset: 0 }
    context.commit(rows, { ...cursor, tail: null, state: null })
    return Promise.resolve(true)
  },
})
const piSessions = ['s']

function open(): void {
  let id = 0
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()
  const handle = startUsageService(
    path.join(home, 'usage.db'),
    [claudeReader, plainReader('codex', ['s']), plainReader('pi', piSessions)],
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
  home = mkdtempSync(path.join(os.tmpdir(), 'kettu-gaps-'))
  open()
})

afterEach(async () => {
  await stop().catch(() => {})
  rmSync(home, { recursive: true, force: true })
})

const scan = (agents: AgentId[] = ['claude-code']) =>
  ask({ op: 'scan', agents, envs: {}, home, platform: process.platform })

/** All tokens the page counts for an agent from its logs. */
async function counted(agentId: AgentId = 'claude-code'): Promise<number> {
  const totals = (await ask({
    op: 'totals',
    from: T0 - 86_400_000,
    to: T0 + 86_400_000,
    sources: { [agentId]: 'log' },
  })) as { input: number; output: number; cacheRead: number; cacheWrite: number }[]
  return totals.reduce((sum, t) => sum + t.input + t.output + t.cacheRead + t.cacheWrite, 0)
}

interface Used {
  input: number
  output?: number
  read?: number
}

const message = (session: string, id: string, at: number, used: Used, extra = {}) => ({
  type: 'assistant',
  sessionId: session,
  cwd: '/p',
  timestamp: new Date(at).toISOString(),
  message: {
    id,
    model: 'claude-opus-5-5',
    stop_reason: 'end_turn',
    usage: {
      input_tokens: used.input,
      output_tokens: used.output ?? 0,
      cache_read_input_tokens: used.read ?? 0,
    },
  },
  ...extra,
})

const total = (session: string, start: number, used: Used, model = 'claude-opus-5-5[1m]') => ({
  type: 'cost-state',
  sessionId: session,
  startTime: start,
  modelUsage: {
    [model]: {
      inputTokens: used.input,
      outputTokens: used.output ?? 0,
      cacheReadInputTokens: used.read ?? 0,
      cacheCreationInputTokens: 0,
    },
  },
})

function log(session: string, lines: object[]): void {
  const folder = path.join(home, '.claude', 'projects', '-p')
  mkdirSync(folder, { recursive: true })
  const text = lines.map((line) => JSON.stringify(line) + '\n').join('')
  writeFileSync(path.join(folder, `${session}.jsonl`), text)
}

const turn = (session: string, at: number, used: Used, model = 'claude-opus-5-5') =>
  recordRows({
    sessionId: `kettu-${session}`,
    acpSessionId: session,
    agentId: 'claude-code',
    project: '/p',
    turnEntryId: `e:${at}`,
    at,
    tokens: null,
    models: [
      {
        model,
        tokens: {
          total: 0,
          input: used.input,
          output: used.output ?? 0,
          thought: null,
          cacheRead: used.read ?? 0,
          cacheWrite: 0,
        },
      },
    ],
    model,
  })

describe("what Claude Code's messages leave out", () => {
  it('counts the requests only the running total holds, once', async () => {
    log('a', [
      message('a', 'm1', T0, { input: 10, output: 5, read: 100 }),
      message('a', 'm2', T0 + MIN, { input: 10, output: 5, read: 200 }),
      total('a', T0 - MIN, { input: 520, output: 14, read: 900 }),
    ])
    await scan()
    expect(await counted()).toBe(520 + 14 + 900)
    await scan()
    expect(await counted()).toBe(520 + 14 + 900)
    await ask({ op: 'removeLogs', agentId: 'claude-code' })
    await scan()
    expect(await counted()).toBe(520 + 14 + 900)
  })

  it('takes a model answering under another name for the same request', async () => {
    log('a', [
      message('a', 'm1', T0, { input: 10, output: 5 }),
      total('a', T0, { input: 12, output: 5 }, 'gateway/auto-best'),
    ])
    await scan()
    expect(await counted()).toBe(17)
  })

  it('goes on from a total written again and from one a killed process never wrote', async () => {
    const first = [
      message('a', 'm1', T0, { input: 10 }),
      total('a', T0, { input: 15 }),
      message('a', 'm2', T0 + MIN, { input: 100 }),
      total('a', T0, { input: 15 }),
    ]
    log('a', first)
    await scan()
    expect(await counted()).toBe(115)
    const second = [
      ...first,
      message('a', 'm3', T0 + 2 * MIN, { input: 100 }),
      total('a', T0, { input: 222 }),
    ]
    log('a', second)
    await scan()
    expect(await counted()).toBe(222)
    // The process that answered m4 died, so the next total leaves its messages out.
    log('a', [
      ...second,
      message('a', 'm4', T0 + 3 * MIN, { input: 1000 }),
      message('a', 'm5', T0 + 4 * MIN, { input: 10 }),
      total('a', T0, { input: 235 }),
    ])
    await scan()
    expect(await counted()).toBe(1222 + 10)
  })

  it('leaves out what a fork or a process that went through another session carried over', async () => {
    log('a', [message('a', 'm1', T0, { input: 10 }), total('a', T0, { input: 1000 })])
    const copied = { forkedFrom: { sessionId: 'a', messageUuid: 'u' } }
    log('b', [
      message('b', 'm1', T0, { input: 10 }, copied),
      message('b', 'm2', T0 + MIN, { input: 20 }),
      total('b', T0, { input: 1025 }),
      message('b', 'm3', T0 + 2 * MIN, { input: 30 }),
      total('b', T0, { input: 1062 }),
    ])
    log('c', [message('c', 'm4', T0 + 60 * MIN, { input: 7 }), total('c', T0, { input: 5000 })])
    await scan()
    // a: 1000; b: its own 20, then the 37 its second total adds; c: its message alone.
    expect(await counted()).toBe(1000 + 20 + 37 + 7)
  })

  it("adds Kettu's record of a running session, and drops it for the total that comes", async () => {
    log('a', [message('a', 'm1', T0, { input: 10 })])
    await ask({ op: 'write', rows: turn('a', T0 + 1000, { input: 60 }) })
    await scan()
    expect(await counted()).toBe(60)
    log('a', [message('a', 'm1', T0, { input: 10 }), total('a', T0, { input: 65 })])
    await scan()
    expect(await counted()).toBe(65)
  })

  it('counts a session whose log is gone, but not an agent no log was read for', async () => {
    await ask({ op: 'write', rows: turn('gone', T0, { input: 400 }) })
    await scan()
    expect(await counted()).toBe(0)
    log('a', [message('a', 'm1', T0, { input: 10 })])
    await scan()
    expect(await counted()).toBe(410)
    await ask({ op: 'clearRecord' })
    await scan()
    expect(await counted()).toBe(10)
  })

  it("does not count a turn twice whose messages were stored under a fork's session", async () => {
    log('b', [message('b', 'm1', T0, { input: 10 })])
    await scan()
    log('a', [message('a', 'm1', T0, { input: 10 })])
    await ask({ op: 'write', rows: turn('a', T0 + 1000, { input: 10 }) })
    await scan()
    expect(await counted()).toBe(10)
  })

  it("shows Kettu's own small requests among the logs", async () => {
    const tokens = { total: 30, input: 20, output: 10, thought: null, cacheRead: 0, cacheWrite: 0 }
    const used = { texts: [], tokens, model: 'gpt-6', durationMs: 1 }
    await ask({ op: 'write', rows: recordHidden('codex', used, 'hidden', T0) })
    await scan(['codex'])
    await scan(['codex'])
    expect(await counted('codex')).toBe(10 + 30)
  })

  it('counts a small request once when the agent has a log of it, whichever comes first', async () => {
    const tokens = { total: 30, input: 20, output: 10, thought: null, cacheRead: 0, cacheWrite: 0 }
    const used = { texts: [], tokens, model: 'gpt-6', durationMs: 1 }
    await ask({ op: 'write', rows: recordHidden('pi', used, 'hidden', T0) })
    await scan(['pi'])
    await ask({ op: 'write', rows: recordHidden('pi', used, 'hidden', T0 + 1) })
    await scan(['pi'])
    expect(await counted('pi')).toBe(10 + 60)
    piSessions.push('hidden')
    await scan(['pi'])
    expect(await counted('pi')).toBe(10 + 10)
  })

  it('reads the logs again after the upgrade to version 9 and keeps the rows', async () => {
    log('a', [message('a', 'm1', T0, { input: 10 }), total('a', T0, { input: 50 })])
    await scan()
    await stop()
    const file = path.join(home, 'usage.db')
    const raw = new DatabaseSync(file)
    raw.exec(`
      DROP INDEX usage_claude_session; DROP INDEX usage_kettu_session;
      DROP TABLE totals; DROP TABLE kin; DROP TABLE unsettled;
      DELETE FROM usage WHERE key LIKE 'claude-gap:%';
      DELETE FROM buckets WHERE input = 40;
      UPDATE buckets SET rows = 1, input = 10;
      PRAGMA user_version = 8;
    `)
    raw.close()
    open()
    expect(await counted()).toBe(10)
    await scan()
    expect(await counted()).toBe(50)
  })
})
