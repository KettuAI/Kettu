import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { inUsageWorker } from '../testing/usage-worker'
import { SCHEMA_VERSION, UsageDb } from './db'
import { eachLine, type ByteSource } from './lines'
import { UsageManager } from './manager'
import {
  normalizeModel,
  priceFor,
  PRICES,
  QUARTER_MS,
  type LogReader,
  type UsageRow,
} from './model'
import { claudeReader } from './readers/claude'
import { recordRows, repriceTurnUsage } from './record'
import { keepsNewer } from './rows'
import { startUsageService } from './service'
import { UsageStore } from './store'

const dirs: string[] = []

function tempFile(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-usage-'))
  dirs.push(dir)
  return path.join(dir, 'state', 'usage.db')
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("the usage database's upgrade to version 3", () => {
  it("takes the cache out of the input of Kettu's rows for agents that held it there", () => {
    const file = tempFile()
    UsageDb.open(file, () => {}).close()
    const raw = new DatabaseSync(file)
    const insert = raw.prepare(
      `INSERT INTO usage (key, source, agent_id, session_id, project, model, at, input, output,
        reasoning, cache_read, cache_write, cache_write_1h, turn)
      VALUES (?, ?, ?, 's', '/p', 'm', 0, ?, 10, NULL, ?, ?, 0, 1)`,
    )
    const rows: [string, string, string, number, number, number, number][] = [
      // key, source, agent, input as stored, cache read, cache write, input after
      ['pi', 'kettu', 'pi', 1_584_482, 1_402_752, 0, 181_730],
      ['dsh', 'kettu', 'deepseek~work', 1500, 300, 0, 1200],
      ['cline', 'kettu', 'cline', 100, 60, 5, 35],
      ['gemini', 'kettu', 'gemini', 3150, 3000, 0, 150],
      ['qoder', 'kettu', 'qoder-cn~cn', 3150, 3000, 50, 100],
      ['pi-plain', 'kettu', 'pi', 100, 0, 0, 100],
      // An input under its cache never held it.
      ['pi-apart', 'kettu', 'pi', 10, 300, 0, 10],
      ['claude', 'kettu', 'claude-code', 8, 80_289, 85_417, 8],
      ['codex', 'log', 'codex', 100, 3000, 0, 100],
      ['picky', 'kettu', 'pinata', 1500, 300, 0, 1500],
    ]
    for (const [key, source, agent, input, read, write] of rows) {
      insert.run(key, source, agent, input, read, write)
    }
    raw.exec('PRAGMA user_version = 2')
    raw.close()

    const db = UsageDb.open(file, () => {})
    expect(db.status).toBe('ok')
    db.close()
    const check = new DatabaseSync(file)
    expect(check.prepare('PRAGMA user_version').get()!.user_version).toBe(SCHEMA_VERSION)
    const input = (key: string) =>
      (check.prepare('SELECT input FROM usage WHERE key = ?').get(key) as { input: number }).input
    for (const [key, , , , , , after] of rows) expect(input(key), key).toBe(after)
    const bucket = (agent: string) =>
      check
        .prepare("SELECT input, cache_read FROM buckets WHERE source = 'kettu' AND agent_id = ?")
        .get(agent)
    expect(bucket('pi')).toEqual({ input: 181_730 + 100 + 10, cache_read: 1_402_752 + 300 })
    expect(bucket('claude-code')).toEqual({ input: 8, cache_read: 80_289 })
    check.close()
  })
})

describe('priceFor variant matching', () => {
  it('strips reasoning effort and routing suffixes and falls back to -preview', () => {
    expect(priceFor('gemini-4-argon-high')).toEqual(priceFor('gemini-4-argon'))
    expect(priceFor('claude-opus-5-5-max')).toEqual(priceFor('claude-opus-5-5'))
    expect(priceFor('gemini-3.8-flash-n')).toEqual(priceFor('gemini-3.8-flash'))
    expect(priceFor('gemini-3.7-flash-tiered')).toEqual(priceFor('gemini-3.7-flash'))
    expect(priceFor('gemini-3-flash-a')).toEqual(priceFor('gemini-3-flash'))
    const previewOnly = Object.keys(PRICES.models).find(
      (k) => k.endsWith('-preview') && !PRICES.models[k.slice(0, -'-preview'.length)],
    )
    expect(previewOnly).toBeDefined()
    expect(priceFor(`${previewOnly!.slice(0, -'-preview'.length)}-a`)).toEqual(
      priceFor(previewOnly!),
    )
    expect(priceFor('non-existent-model-xyz')).toBeNull()
  })

  it('normalizes and prices Codex persistent effort variants and hyphenated version spellings (#7580)', () => {
    const base = priceFor('gpt-6.3-astra')
    expect(base).not.toBeNull()

    expect(normalizeModel('gpt-6.3-astra/persistent')).toBe('gpt-6.3-astra')
    expect(normalizeModel('openai/gpt-6.3-astra/persistent')).toBe('gpt-6.3-astra')
    expect(normalizeModel('gpt-6.3-astra (persistent)')).toBe('gpt-6.3-astra')
    expect(normalizeModel('GPT-6.3-Astra (Persistent)[1m]')).toBe('gpt-6.3-astra')
    expect(normalizeModel('openai/gpt-6.3-astra/x-high')).toBe('gpt-6.3-astra')
    expect(normalizeModel('openai/deepseek-v4/off')).toBe('deepseek-v4')
    expect(normalizeModel('persistent')).toBe('persistent')

    expect(priceFor('gpt-6.3-astra-persistent')).toEqual(base)
    expect(priceFor('gpt-6.3-astra:persistent')).toEqual(base)
    expect(priceFor('gpt-6.3-astra/persistent')).toEqual(base)
    expect(priceFor('gpt-6.3-astra (persistent)')).toEqual(base)
    expect(priceFor('gpt-6.3-astra-2026-12-01-persistent')).toEqual(base)
    expect(priceFor('gpt-6-3-astra-medium')).toEqual(base)
    expect(priceFor('gpt-6-3-astra-persistent')).toEqual(base)

    // Exact matches remain preferred when both hyphenated and dotted entries exist.
    expect(priceFor('claude-3-5-sonnet')).toEqual(PRICES.models['claude-3-5-sonnet'])
  })

  it('reprices stale unpriced TurnUsage models while preserving already-priced entries (#7580)', () => {
    const stale = {
      models: [
        {
          model: 'gpt-6.3-astra-persistent',
          input: 20_195,
          output: 697,
          cacheRead: 80_000,
          cacheWrite: 0,
          costUsd: null,
        },
      ],
      costUsd: null,
      subscription: true,
    }
    const repriced = repriceTurnUsage(stale)
    expect(repriced).not.toBe(stale)
    expect(repriced.costUsd).toBeGreaterThan(0)
    expect(repriced.partialCost).toBeUndefined()
    expect(repriced.subscription).toBe(true)
    expect(repriced.pricesAsOf).toBe(PRICES.asOf)
    expect(repriced.models[0]?.costUsd).toBe(repriced.costUsd)

    // Calling repriceTurnUsage again on a fully priced turn returns the same reference.
    expect(repriceTurnUsage(repriced)).toBe(repriced)

    // Partial turns preserve existing priced costs and clear partialCost once all models price.
    const partial = {
      models: [
        {
          model: 'claude-sonnet-4-6',
          input: 1_000,
          output: 200,
          cacheRead: 0,
          cacheWrite: 0,
          costUsd: 0.42,
        },
        {
          model: 'gpt-6.3-astra (persistent)',
          input: 10_000,
          output: 500,
          cacheRead: 0,
          cacheWrite: 0,
          costUsd: null,
        },
      ],
      costUsd: 0.42,
      partialCost: true as const,
    }
    const completed = repriceTurnUsage(partial)
    expect(completed.partialCost).toBeUndefined()
    expect(completed.costUsd).toBeGreaterThan(0.42)
    expect(completed.models.find((m) => m.model === 'claude-sonnet-4-6')?.costUsd).toBe(0.42)

    // Turns whose unpriced models remain unlisted stay unchanged.
    const unknown = {
      models: [
        {
          model: 'private-local-model',
          input: 5_000,
          output: 1_000,
          cacheRead: 0,
          cacheWrite: 0,
          costUsd: null,
        },
      ],
      costUsd: null,
    }
    expect(repriceTurnUsage(unknown)).toBe(unknown)
  })
})

describe('the usage database upgrade to version 4 and reported log costs', () => {
  it('migrates v3 tables cleanly and preserves existing bucket figures', () => {
    const file = tempFile()
    UsageDb.open(file, () => {}).close()
    const raw = new DatabaseSync(file)
    raw.exec(`
      DROP TABLE usage;
      DROP TABLE buckets;
      CREATE TABLE usage (
        key         TEXT PRIMARY KEY,
        source      TEXT NOT NULL,
        agent_id    TEXT NOT NULL,
        session_id  TEXT,
        project     TEXT,
        model       TEXT NOT NULL,
        at          INTEGER NOT NULL,
        input       INTEGER NOT NULL,
        output      INTEGER NOT NULL,
        reasoning   INTEGER,
        cache_read  INTEGER NOT NULL,
        cache_write INTEGER NOT NULL,
        cache_write_1h INTEGER NOT NULL,
        turn        INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE buckets (
        quarter     INTEGER NOT NULL,
        source      TEXT NOT NULL,
        agent_id    TEXT NOT NULL,
        model       TEXT NOT NULL,
        project     TEXT NOT NULL,
        rows        INTEGER NOT NULL,
        input       INTEGER NOT NULL,
        output      INTEGER NOT NULL,
        reasoning   INTEGER NOT NULL,
        cache_read  INTEGER NOT NULL,
        cache_write INTEGER NOT NULL,
        cache_write_1h INTEGER NOT NULL,
        turns       INTEGER NOT NULL,
        PRIMARY KEY (quarter, source, agent_id, model, project)
      ) STRICT, WITHOUT ROWID;
      INSERT INTO usage VALUES (
        'k1', 'log', 'claude-code', 's1', '/p', 'claude-opus-5-5', 900000,
        1000, 200, NULL, 500, 0, 0, 0
      );
      INSERT INTO buckets VALUES (
        1, 'log', 'claude-code', 'claude-opus-5-5', '/p', 1, 1000, 200, 0, 500, 0, 0, 0
      );
      PRAGMA user_version = 3;
    `)
    raw.close()

    const db = UsageDb.open(file, () => {})
    try {
      expect(db.status).toBe('ok')
      const [total] = db.totals(0, 1_800_000, { 'claude-code': 'log' })
      expect(total).toMatchObject({
        agentId: 'claude-code',
        requests: 1,
        input: 1000,
        output: 200,
        cacheRead: 500,
      })
      expect(total!.cost).not.toBeNull()
    } finally {
      db.close()
    }
  })

  it('uses confirmed log cost when present and falls back to price list or unpriced otherwise', () => {
    const file = tempFile()
    const db = UsageDb.open(file, () => {})
    try {
      const at = Date.parse('2026-11-20T10:00:00.000Z')
      db.write([
        // Unlisted model with confirmed cost from Pi log.
        {
          key: 'pi:priced-custom',
          source: 'log',
          agentId: 'pi',
          sessionId: 's1',
          project: '/repo',
          model: 'custom-unlisted-model',
          at,
          input: 1000,
          output: 200,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 0,
          cost: 0.042,
        },
        // Same model and quarter without log cost should count as unpriced tokens.
        {
          key: 'pi:unpriced-custom',
          source: 'log',
          agentId: 'pi',
          sessionId: 's1',
          project: '/repo',
          model: 'custom-unlisted-model',
          at,
          input: 500,
          output: 100,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 0,
          cost: null,
        },
      ])

      const [total] = db.totals(
        Date.parse('2026-11-20T00:00:00.000Z'),
        Date.parse('2026-11-21T00:00:00.000Z'),
        { pi: 'log' },
      )
      expect(total).toMatchObject({
        agentId: 'pi',
        requests: 2,
        input: 1500,
        output: 300,
        unpricedTokens: 600,
      })
      expect(total!.cost).toBeCloseTo(0.042, 10)
    } finally {
      db.close()
    }
  })
})

describe('UsageDb.sessionTurnUsage', () => {
  it('groups Kettu rows by turnEntryId with colon-containing IDs and ignores other sessions or logs', () => {
    const file = tempFile()
    const db = UsageDb.open(file, () => {})
    const at = Date.parse('2026-11-26T12:00:00.000Z')
    try {
      db.write([
        {
          key: 'ob:s1:e:4:claude-sonnet-4-6',
          source: 'kettu',
          agentId: 'claude-code',
          sessionId: 'acp-1',
          project: '/repo',
          model: 'claude-sonnet-4-6',
          at,
          input: 1000,
          output: 400,
          reasoning: null,
          cacheRead: 8000,
          cacheWrite: 1000,
          cacheWrite1h: 0,
          turn: 1,
        },
        {
          key: 'ob:s1:e:4:claude-haiku-4-5',
          source: 'kettu',
          agentId: 'claude-code',
          sessionId: 'acp-1',
          project: '/repo',
          model: 'claude-haiku-4-5',
          at,
          input: 200,
          output: 100,
          reasoning: null,
          cacheRead: 500,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 0,
        },
        {
          key: 'ob:s1:e:9:unknown-custom-model',
          source: 'kettu',
          agentId: 'claude-code',
          sessionId: 'acp-1',
          project: '/repo',
          model: 'unknown-custom-model',
          at: at + 1000,
          input: 600,
          output: 200,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 1,
        },
        // Different session with shared prefix must not bleed into s1.
        {
          key: 'ob:s10:e:4:claude-sonnet-4-6',
          source: 'kettu',
          agentId: 'claude-code',
          sessionId: 'acp-10',
          project: '/repo',
          model: 'claude-sonnet-4-6',
          at,
          input: 9999,
          output: 9999,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 1,
        },
        // Imported log rows must not be matched even if a key starts similarly.
        {
          key: 'claude:msg-1',
          source: 'log',
          agentId: 'claude-code',
          sessionId: 'acp-1',
          project: '/repo',
          model: 'claude-sonnet-4-6',
          at,
          input: 500,
          output: 100,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 0,
        },
      ])

      const byTurn = db.sessionTurnUsage('s1')
      expect(Object.keys(byTurn).sort()).toEqual(['e:4', 'e:9'])
      expect(byTurn['e:4']!.models).toHaveLength(2)
      expect(byTurn['e:4']!.models.map((m) => m.model)).toContain('claude-sonnet-4-6')
      expect(byTurn['e:4']!.models.map((m) => m.model)).toContain('claude-haiku-4-5')
      expect(byTurn['e:4']!.costUsd).toBeGreaterThan(0)
      expect(byTurn['e:9']!.costUsd).toBeNull()
      expect(byTurn['e:9']!.models).toEqual([
        {
          model: 'unknown-custom-model',
          input: 600,
          output: 200,
          cacheRead: 0,
          cacheWrite: 0,
          costUsd: null,
        },
      ])
    } finally {
      db.close()
    }
  })

  it('pushes optional turnEntryIds filtering into SQL primary-key range lookup without false prefix matches or double counting', async () => {
    const file = tempFile()
    const db = UsageDb.open(file, () => {})
    const at = Date.parse('2026-11-26T12:00:00.000Z')
    try {
      db.write([
        {
          key: 'ob:s1:e:4:claude-sonnet-4-6',
          source: 'kettu',
          agentId: 'claude-code',
          sessionId: 'acp-1',
          project: '/repo',
          model: 'claude-sonnet-4-6',
          at,
          input: 1000,
          output: 300,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 1,
        },
        {
          key: 'ob:s1:e:40:claude-sonnet-4-6',
          source: 'kettu',
          agentId: 'claude-code',
          sessionId: 'acp-1',
          project: '/repo',
          model: 'claude-sonnet-4-6',
          at: at + 1000,
          input: 2000,
          output: 500,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 1,
        },
        // 含更长冒号后缀的 turnEntryId，用于验证不会误匹配 e:4。
        {
          key: 'ob:s1:e:4:sub:claude-sonnet-4-6',
          source: 'kettu',
          agentId: 'claude-code',
          sessionId: 'acp-1',
          project: '/repo',
          model: 'claude-sonnet-4-6',
          at: at + 2000,
          input: 3000,
          output: 600,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 1,
        },
        // 含冒号模型名与空模型名边界测试。
        {
          key: 'ob:s1:e:9:ollama:llama3',
          source: 'kettu',
          agentId: 'claude-code',
          sessionId: 'acp-1',
          project: '/repo',
          model: 'ollama:llama3',
          at: at + 3000,
          input: 400,
          output: 100,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 1,
        },
        {
          key: 'ob:s1:e:10:',
          source: 'kettu',
          agentId: 'claude-code',
          sessionId: 'acp-1',
          project: '/repo',
          model: '',
          at: at + 4000,
          input: 50,
          output: 25,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 1,
        },
      ])

      // 传重复 ID 不得重复叠加 token，且只命中精准匹配的 turn。
      const subset = db.sessionTurnUsage('s1', ['e:4', 'e:4', 'e:9', 'e:10'])
      expect(Object.keys(subset).sort()).toEqual(['e:10', 'e:4', 'e:9'])
      expect(subset['e:4']!.models[0]!.input).toBe(1000)
      expect(subset['e:9']!.models[0]!.model).toBe('ollama:llama3')
      expect(subset['e:10']!.models[0]!.model).toBe('')
      expect(db.sessionTurnUsage('s1', [])).toEqual({})
      expect(db.sessionTurnUsage('s1', ['not-exist'])).toEqual({})
      expect(Object.keys(db.sessionTurnUsage('s1')).sort()).toEqual([
        'e:10',
        'e:4',
        'e:40',
        'e:4:sub',
        'e:9',
      ])
    } finally {
      db.close()
    }

    // 验证 SQL 查询计划走 WITHOUT ROWID 主键范围索引（SEARCH u USING PRIMARY KEY），不被 usage_by_agent 干扰。
    const raw = new DatabaseSync(file)
    try {
      const plan = raw
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT u.key, u.model, u.input
           FROM json_each(?) AS t
           CROSS JOIN usage AS u
           WHERE u.key >= ? || t.value || ':'
             AND u.key < ? || t.value || ';'
             AND +u.source = 'kettu'`,
        )
        .all('["e:4"]', 'ob:s1:', 'ob:s1:')
        .map((row) => String(row.detail))
      expect(plan.some((line) => line.includes('SEARCH u USING PRIMARY KEY'))).toBe(true)
    } finally {
      raw.close()
    }

    // 验证 UsageStore 经由 worker 协议端到端透传 turnEntryIds。
    const store = new UsageStore({
      file,
      createWorker: (f) => inUsageWorker(f),
      log: () => {},
      onChanged: () => {},
      onProgress: () => {},
      onStatus: () => {},
    })
    try {
      await store.ready
      const viaStore = await store.sessionTurnUsage('s1', ['e:4', 'e:9'])
      expect(Object.keys(viaStore).sort()).toEqual(['e:4', 'e:9'])
      expect(viaStore['e:4']!.models[0]!.input).toBe(1000)
      expect(await store.sessionTurnUsage('s1', [])).toEqual({})
    } finally {
      await store.close()
    }
  })

  it('aggregates Antigravity ob-sub:<agentId>:<acpSessionId>: rows via subagentTurnUsage for cost estimation (#7521)', async () => {
    const file = tempFile()
    const db = UsageDb.open(file, () => {})
    try {
      const at = Date.UTC(2026, 11, 18, 12, 0, 0)
      db.write([
        {
          key: 'ob-sub:antigravity:child-uuid-1:1',
          source: 'kettu',
          agentId: 'antigravity',
          sessionId: 'child-uuid-1',
          project: '/repo',
          model: 'gemini-3-pro',
          at,
          input: 100_000,
          output: 20_000,
          reasoning: null,
          cacheRead: 50_000,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 0,
        },
        {
          key: 'ob-sub:antigravity:child-uuid-1:2',
          source: 'kettu',
          agentId: 'antigravity',
          sessionId: 'child-uuid-1',
          project: '/repo',
          model: 'gemini-3-pro',
          at: at + 1000,
          input: 50_000,
          output: 10_000,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 0,
        },
        {
          key: 'ob-sub:antigravity:child-uuid-2:1',
          source: 'kettu',
          agentId: 'antigravity',
          sessionId: 'child-uuid-2',
          project: '/repo',
          model: 'gemini-3-pro',
          at: at + 2000,
          input: 999_000,
          output: 100_000,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 0,
        },
      ])

      const sub = db.subagentTurnUsage('antigravity', 'CHILD-UUID-1')
      expect(sub).not.toBeNull()
      expect(sub!.models).toHaveLength(1)
      expect(sub!.models[0]).toMatchObject({
        model: 'gemini-3-pro',
        input: 150_000,
        output: 30_000,
        cacheRead: 50_000,
      })
      expect(sub!.costUsd).toBeGreaterThan(0)
      expect(db.subagentTurnUsage('antigravity', 'missing-child')).toBeNull()
    } finally {
      db.close()
    }
  })
})

describe('placeholder model overwrite and usage.db v5 migration', () => {
  const baseRow = (overrides: Partial<UsageRow> = {}): UsageRow => ({
    key: 'antigravity:sess-1:10',
    source: 'log',
    agentId: 'antigravity',
    sessionId: 'sess-1',
    project: '/repo',
    model: 'model_placeholder_m532',
    at: Date.parse('2026-11-28T10:00:00.000Z'),
    input: 1000,
    output: 500,
    reasoning: null,
    cacheRead: 4000,
    cacheWrite: 0,
    cacheWrite1h: 0,
    turn: 0,
    cost: null,
    ...overrides,
  })

  it('keepsNewer allows resolved models to replace stale model_placeholder_* rows without downgrading', () => {
    const placeholder = baseRow({ model: 'model_placeholder_m532' })
    const resolved = baseRow({ model: 'gemini-4-neon' })
    const empty = baseRow({ model: '' })

    expect(keepsNewer(placeholder, resolved)).toBe(true)
    expect(keepsNewer(resolved, placeholder)).toBe(false)
    expect(keepsNewer(placeholder, empty)).toBe(false)
    expect(keepsNewer(placeholder, baseRow({ model: 'model_placeholder_m532' }))).toBe(false)
    expect(keepsNewer(empty, placeholder)).toBe(false)
    expect(keepsNewer(empty, resolved)).toBe(true)
  })

  it('replaces a stored model_placeholder_* row in UsageDb.write and drops its stale bucket', () => {
    const file = tempFile()
    const db = UsageDb.open(file, () => {})
    const at = Date.parse('2026-11-28T10:00:00.000Z')
    try {
      expect(db.write([baseRow({ model: 'model_placeholder_m532', at })])).toBe(1)
      expect(db.write([baseRow({ model: 'gemini-4-neon', at })])).toBe(1)

      const summary = db.summary(
        [Date.parse('2026-11-28T00:00:00.000Z'), Date.parse('2026-11-29T00:00:00.000Z')],
        Date.parse('2026-11-28T00:00:00.000Z'),
        Date.parse('2026-11-29T00:00:00.000Z'),
        { antigravity: 'log' },
      )
      expect(summary.models.map((m) => m.model)).toEqual(['gemini-4-neon'])
      expect(summary.models[0]).toMatchObject({
        input: 1000,
        output: 500,
        cacheRead: 4000,
        requests: 1,
      })
    } finally {
      db.close()
    }
  })

  it('migrates v4 historical model_placeholder_* rows, rebuilds buckets, and resets antigravity cursors', () => {
    const file = tempFile()
    UsageDb.open(file, () => {}).close()
    const at = Date.parse('2026-11-28T10:00:00.000Z')
    const quarter = Math.floor(at / 900_000)

    const raw = new DatabaseSync(file)
    try {
      raw.exec(`
        DELETE FROM usage;
        DELETE FROM buckets;
        DELETE FROM cursors;
        PRAGMA user_version = 4;
      `)
      const insUsage = raw.prepare(`
        INSERT INTO usage (key, source, agent_id, session_id, project, model, at, input, output,
          reasoning, cache_read, cache_write, cache_write_1h, turn, cost)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 0, 0, 0, NULL)
      `)
      const insBucket = raw.prepare(`
        INSERT INTO buckets (quarter, source, agent_id, model, project, reported, rows, input,
          output, reasoning, cache_read, cache_write, cache_write_1h, turns, cost)
        VALUES (?, ?, ?, ?, ?, 0, 1, ?, ?, 0, ?, 0, 0, 0, 0)
      `)

      // Known static placeholder M532 -> gemini-4-neon
      insUsage.run(
        'antigravity:s1:1',
        'log',
        'antigravity',
        's1',
        '/repo',
        'model_placeholder_m532',
        at,
        1000,
        300,
        2000,
      )
      insBucket.run(
        quarter,
        'log',
        'antigravity',
        'model_placeholder_m532',
        '/repo',
        1000,
        300,
        2000,
      )
      // Known static placeholder M525 -> gemini-4-hydrogen
      insUsage.run(
        'antigravity:s2:1',
        'log',
        'antigravity',
        's2',
        '/repo',
        'model_placeholder_m525',
        at,
        600,
        150,
        1000,
      )
      insBucket.run(
        quarter,
        'log',
        'antigravity',
        'model_placeholder_m525',
        '/repo',
        600,
        150,
        1000,
      )
      // Unknown placeholder M999 in session s3 with an already-resolved neighbor gemini-5-krypton
      insUsage.run(
        'antigravity:s3:1',
        'log',
        'antigravity',
        's3',
        '/repo',
        'gemini-5-krypton',
        at,
        900,
        200,
        3000,
      )
      insBucket.run(quarter, 'log', 'antigravity', 'gemini-5-krypton', '/repo', 900, 200, 3000)
      insUsage.run(
        'antigravity:s3:2',
        'log',
        'antigravity',
        's3',
        '/repo',
        'model_placeholder_m999',
        at + 1000,
        400,
        100,
        500,
      )
      insBucket.run(quarter, 'log', 'antigravity', 'model_placeholder_m999', '/repo', 400, 100, 500)
      // Unknown placeholder M998 in session s1 inherits from s1:1 after pass 1 resolves M532 -> gemini-4-neon
      insUsage.run(
        'antigravity:s1:2',
        'log',
        'antigravity',
        's1',
        '/repo',
        'model_placeholder_m998',
        at + 2000,
        200,
        50,
        400,
      )
      insBucket.run(quarter, 'log', 'antigravity', 'model_placeholder_m998', '/repo', 200, 50, 400)

      const insCursor = raw.prepare(`
        INSERT INTO cursors (id, agent_id, size, mtime_ns, offset, tail, state, seen_at)
        VALUES (?, ?, 100, 1000, 100, NULL, NULL, 1000)
      `)
      insCursor.run('/path/to/s1.db', 'antigravity')
      insCursor.run('/path/to/rollout.jsonl', 'codex')
    } finally {
      raw.close()
    }

    const db = UsageDb.open(file, () => {})
    try {
      expect(db.status).toBe('ok')
      expect(db.cursor('/path/to/s1.db')).toBeNull()
      expect(db.cursor('/path/to/rollout.jsonl')).not.toBeNull()

      const summary = db.summary(
        [Date.parse('2026-11-28T00:00:00.000Z'), Date.parse('2026-11-29T00:00:00.000Z')],
        Date.parse('2026-11-28T00:00:00.000Z'),
        Date.parse('2026-11-29T00:00:00.000Z'),
        { antigravity: 'log' },
      )
      const byModel = new Map(summary.models.map((m) => [m.model, m]))
      expect([...byModel.keys()].sort()).toEqual([
        'gemini-4-hydrogen',
        'gemini-4-neon',
        'gemini-5-krypton',
      ])
      expect(byModel.get('gemini-4-neon')).toMatchObject({
        input: 1200,
        output: 350,
        cacheRead: 2400,
        requests: 2,
      })
      expect(byModel.get('gemini-4-hydrogen')).toMatchObject({
        input: 600,
        output: 150,
        requests: 1,
      })
      expect(byModel.get('gemini-5-krypton')).toMatchObject({
        input: 1300,
        output: 300,
        cacheRead: 3500,
        requests: 2,
      })
    } finally {
      db.close()
    }
  })
})

describe('UsageDb.summary drill-down filters', () => {
  it('filters days, clock, models and projects by model, project list, and empty values', () => {
    const file = tempFile()
    const db = UsageDb.open(file, () => {})
    const day0 = Date.parse('2026-12-01T00:00:00.000Z')
    const day1 = Date.parse('2026-12-02T00:00:00.000Z')
    const day2 = Date.parse('2026-12-03T00:00:00.000Z')
    try {
      db.write([
        {
          key: 'r1',
          source: 'kettu',
          agentId: 'claude-code',
          sessionId: 's1',
          project: '/work/alpha',
          model: 'claude-opus-4-6',
          at: day0 + 2 * 3_600_000,
          input: 1000,
          output: 200,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 1,
        },
        {
          key: 'r2',
          source: 'kettu',
          agentId: 'codex',
          sessionId: 's2',
          project: '/work/alpha-wt',
          model: 'gpt-5.4',
          at: day1 + 5 * 3_600_000,
          input: 400,
          output: 100,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 1,
        },
        {
          key: 'r3',
          source: 'kettu',
          agentId: 'claude-code',
          sessionId: 's3',
          project: null,
          model: '',
          at: day1 + 9 * 3_600_000,
          input: 300,
          output: 50,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 1,
        },
      ])

      expect(db.projects().sort()).toEqual(['', '/work/alpha', '/work/alpha-wt'])

      const sources = { 'claude-code': 'kettu', codex: 'kettu' } as const
      const clock = { from: day0, to: day2, zones: [{ from: day0, offset: 0 }] }

      const byModel = db.summary([day0, day1, day2], day0, day2, sources, clock, {
        model: 'claude-opus-4-6',
      })
      expect(byModel.days).toHaveLength(1)
      expect(byModel.days[0]).toMatchObject({ day: 0, agentId: 'claude-code', input: 1000 })
      expect(byModel.clock).toHaveLength(1)
      expect(byModel.clock[0]).toMatchObject({ hour: 2, agentId: 'claude-code', input: 1000 })
      expect(byModel.models.map((m) => m.model)).toEqual(['claude-opus-4-6'])
      expect(byModel.projects.map((p) => p.project)).toEqual(['/work/alpha'])

      const byProjects = db.summary([day0, day1, day2], day0, day2, sources, clock, {
        projects: ['/work/alpha', '/work/alpha-wt'],
      })
      expect(byProjects.days).toHaveLength(2)
      expect(byProjects.models.map((m) => m.model).sort()).toEqual(['claude-opus-4-6', 'gpt-5.4'])

      const byUnknownAndNoProject = db.summary([day0, day1, day2], day0, day2, sources, clock, {
        model: '',
        projects: [''],
      })
      expect(byUnknownAndNoProject.days).toHaveLength(1)
      expect(byUnknownAndNoProject.days[0]).toMatchObject({ day: 1, input: 300 })
      expect(byUnknownAndNoProject.clock[0]).toMatchObject({ hour: 9, input: 300 })
      expect(byUnknownAndNoProject.projects).toHaveLength(1)
      expect(byUnknownAndNoProject.projects[0]?.project).toBeNull()

      const empty = db.summary([day0, day1, day2], day0, day2, sources, clock, {
        projects: [],
      })
      expect(empty.days).toEqual([])
      expect(empty.clock).toEqual([])
      expect(empty.models).toEqual([])
      expect(empty.projects).toEqual([])
    } finally {
      db.close()
    }
  })

  it('normalizes clockBuckets and filteredClockBuckets hours into 0..23 for at <= 0 and negative UTC offsets (#8319)', () => {
    const file = tempFile()
    const db = UsageDb.open(file, () => {})
    const dayMs = 86_400_000
    try {
      db.write([
        // at = 0 (quarter 0): 1970-01-01T00:00Z -> UTC-5 is hour 19, UTC-3:30 is hour 20, UTC-12 is hour 12
        {
          key: 'neg:zero',
          source: 'log',
          agentId: 'opencode',
          sessionId: 's1',
          project: '/work/a',
          model: 'claude-sonnet-4-6',
          at: 0,
          input: 100,
          output: 10,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 0,
        },
        // Same UTC hour on next day (quarter 96): must merge into hour 19 under UTC-5 instead of splitting from -5
        {
          key: 'neg:next-day',
          source: 'log',
          agentId: 'opencode',
          sessionId: 's2',
          project: '/work/a',
          model: 'claude-sonnet-4-6',
          at: dayMs,
          input: 200,
          output: 20,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 0,
        },
        // Positive at with quarter + offsetQuarters < 0 (quarter 2, 00:30Z -> UTC-5 is hour 19)
        {
          key: 'neg:small-pos',
          source: 'log',
          agentId: 'opencode',
          sessionId: 's3',
          project: '/work/b',
          model: 'gpt-5.4',
          at: 1_800_000,
          input: 50,
          output: 5,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 0,
        },
        // Negative timestamp just before epoch (quarter -1): UTC is hour 23, UTC-5 is hour 18, UTC+1 is hour 0
        {
          key: 'neg:before-epoch',
          source: 'log',
          agentId: 'opencode',
          sessionId: 's4',
          project: '/work/a',
          model: 'claude-sonnet-4-6',
          at: -1,
          input: 70,
          output: 7,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 0,
        },
        // Exact negative multiple of 96 quarters (quarter -96): UTC is hour 0, UTC-5 is hour 19
        {
          key: 'neg:exact-day-before',
          source: 'log',
          agentId: 'opencode',
          sessionId: 's5',
          project: '/work/b',
          model: 'gpt-5.4',
          at: -dayMs,
          input: 30,
          output: 3,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 0,
        },
      ])

      const sources = { opencode: 'log' } as const
      const from = -dayMs
      const to = 2 * dayMs

      // UTC-5 (offset = -300 min = -20 quarters): unfiltered clockBuckets
      const utcMinus5 = db.summary([from, to], from, to, sources, {
        from,
        to,
        zones: [{ from, offset: -300 }],
      })
      const byHourMinus5 = new Map(utcMinus5.clock.map((row) => [row.hour, row]))
      expect([...byHourMinus5.keys()].sort((a, b) => a - b)).toEqual([18, 19])
      expect(byHourMinus5.get(18)).toMatchObject({ hour: 18, input: 70, requests: 1 })
      // quarter 0 (100) + quarter 96 (200) + quarter 2 (50) + quarter -96 (30) = 380
      expect(byHourMinus5.get(19)).toMatchObject({ hour: 19, input: 380, requests: 4 })

      // UTC-5 with drill-down filter: filteredClockBuckets
      const utcMinus5Filtered = db.summary(
        [from, to],
        from,
        to,
        sources,
        { from, to, zones: [{ from, offset: -300 }] },
        { model: 'claude-sonnet-4-6', projects: ['/work/a'] },
      )
      const byHourFiltered = new Map(utcMinus5Filtered.clock.map((row) => [row.hour, row]))
      expect([...byHourFiltered.keys()].sort((a, b) => a - b)).toEqual([18, 19])
      expect(byHourFiltered.get(18)).toMatchObject({ hour: 18, input: 70, requests: 1 })
      expect(byHourFiltered.get(19)).toMatchObject({ hour: 19, input: 300, requests: 2 })

      // Half-hour negative offset UTC-3:30 (offset = -210 min = -14 quarters) on at = 0 only
      const utcMinus330 = db.summary([0, 900_000], 0, 900_000, sources, {
        from: 0,
        to: 900_000,
        zones: [{ from: 0, offset: -210 }],
      })
      expect(utcMinus330.clock).toHaveLength(1)
      expect(utcMinus330.clock[0]).toMatchObject({ hour: 20, input: 100 })

      // UTC-12 (offset = -720 min = -48 quarters) on at = 0 with filteredClockBuckets
      const utcMinus12 = db.summary(
        [0, 900_000],
        0,
        900_000,
        sources,
        { from: 0, to: 900_000, zones: [{ from: 0, offset: -720 }] },
        { model: 'claude-sonnet-4-6' },
      )
      expect(utcMinus12.clock).toHaveLength(1)
      expect(utcMinus12.clock[0]).toMatchObject({ hour: 12, input: 100 })

      // Negative timestamps under UTC (0) and UTC+1 (+60 min)
      const utcZero = db.summary([from, 0], from, 0, sources, {
        from,
        to: 0,
        zones: [{ from, offset: 0 }],
      })
      expect(
        utcZero.clock
          .map((row) => ({ hour: row.hour, input: row.input }))
          .sort((a, b) => a.hour - b.hour),
      ).toEqual([
        { hour: 0, input: 30 },
        { hour: 23, input: 70 },
      ])

      const utcPlus1 = db.summary([-900_000, 0], -900_000, 0, sources, {
        from: -900_000,
        to: 0,
        zones: [{ from: -900_000, offset: 60 }],
      })
      expect(utcPlus1.clock).toHaveLength(1)
      expect(utcPlus1.clock[0]).toMatchObject({ hour: 0, input: 70 })
    } finally {
      db.close()
    }
  })
})

describe('Antigravity 多账号用量去重与 v6 迁移 (#4228)', () => {
  it('v5 升级到 v6 时原地纠正错归主账号的附加账号 log 行并重建 buckets，且重置游标', () => {
    const file = tempFile()
    UsageDb.open(file, () => {}).close()
    const raw = new DatabaseSync(file)
    try {
      const at = Date.UTC(2026, 11, 6, 2, 0, 0)
      const quarter = Math.floor(at / 900_000)
      const insertUsage = raw.prepare(
        `INSERT INTO usage (key, source, agent_id, session_id, project, model, at, input, output,
          reasoning, cache_read, cache_write, cache_write_1h, turn, cost)
        VALUES (?, ?, ?, ?, '/repo', 'gemini-4-neon', ?, ?, 100, NULL, 500, 0, 0, ?, NULL)`,
      )
      const insertBucket = raw.prepare(
        `INSERT INTO buckets (quarter, source, agent_id, model, project, reported, rows, input, output,
          reasoning, cache_read, cache_write, cache_write_1h, turns, cost)
        VALUES (?, ?, ?, 'gemini-4-neon', '/repo', 0, 1, ?, 100, 0, 500, 0, 0, ?, 0)`,
      )
      // 1. 附加账号会话：旧版同时写入主账号 log 与附加账号 kettu。
      insertUsage.run('antigravity:sess-extra:1', 'log', 'antigravity', 'sess-extra', at, 2_000, 0)
      insertUsage.run(
        'ob:k1:e1:gemini-4-neon',
        'kettu',
        'antigravity~work',
        'sess-extra',
        at,
        2_000,
        1,
      )
      // 2. 主账号自有会话：仅在主账号 log 中存在，迁移后应完整保留在主账号下。
      insertUsage.run('antigravity:sess-main:1', 'log', 'antigravity', 'sess-main', at, 1_000, 0)
      insertBucket.run(quarter, 'log', 'antigravity', 3_000, 0)
      insertBucket.run(quarter, 'kettu', 'antigravity~work', 2_000, 1)
      raw
        .prepare(
          'INSERT INTO cursors (id, agent_id, size, mtime_ns, offset, tail, state, seen_at) VALUES (?, ?, 10, 10, 10, NULL, NULL, 10)',
        )
        .run('/tmp/sess-extra.db', 'antigravity')
      raw.exec('PRAGMA user_version = 5')
    } finally {
      raw.close()
    }

    const db = UsageDb.open(file, () => {})
    try {
      expect(db.status).toBe('ok')
      const totals = db.totals(0, Date.UTC(2026, 11, 7), {
        antigravity: 'log',
        'antigravity~work': 'log',
      })
      const byAgent = Object.fromEntries(totals.map((t) => [t.agentId, t]))
      expect(byAgent.antigravity?.input).toBe(1_000)
      expect(byAgent['antigravity~work']?.input).toBe(2_000)
      expect(db.cursor('/tmp/sess-extra.db')).toBeNull()
    } finally {
      db.close()
    }
  })

  it('UsageDb.write 在 log 行 agentId 变更时搬迁 buckets，且 UsageManager 对附加账号选用 log 源杜绝双倍统计', async () => {
    const file = tempFile()
    const at = Date.UTC(2026, 11, 6, 4, 0, 0)
    const fakeReader: LogReader = {
      agentId: 'antigravity',
      locations: () => [],
      async scan(context) {
        context.commit(
          [
            {
              key: 'antigravity:extra-1:1',
              source: 'log',
              agentId: 'antigravity~work',
              sessionId: 'extra-1',
              project: '/repo',
              model: 'gemini-4-neon',
              at,
              input: 4_000,
              output: 300,
              reasoning: null,
              cacheRead: 1_000,
              cacheWrite: 0,
              cacheWrite1h: 0,
              turn: 0,
            },
          ],
          {
            id: '/extra/extra-1.db',
            agentId: 'antigravity~work',
            size: 100,
            mtimeNs: 100n,
            offset: 100,
            tail: null,
            state: null,
          },
        )
        return true
      },
    }

    // 验证 write() 纠正旧 agentId 时同步迁移 buckets。
    const directDb = UsageDb.open(file, () => {})
    try {
      directDb.write([
        {
          key: 'antigravity:extra-1:1',
          source: 'log',
          agentId: 'antigravity',
          sessionId: 'extra-1',
          project: '/repo',
          model: 'gemini-4-neon',
          at,
          input: 4_000,
          output: 300,
          reasoning: null,
          cacheRead: 1_000,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 0,
        },
        {
          key: 'ob:s1:e1:gemini-4-neon',
          source: 'kettu',
          agentId: 'antigravity~work',
          sessionId: 'extra-1',
          project: '/repo',
          model: 'gemini-4-neon',
          at,
          input: 4_000,
          output: 300,
          reasoning: null,
          cacheRead: 1_000,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 1,
        },
      ])
    } finally {
      directDb.close()
    }

    const store = new UsageStore({
      file,
      createWorker: (dbFile) => inUsageWorker(dbFile, [fakeReader]),
      log: () => {},
      onChanged: () => {},
      onProgress: () => {},
      onStatus: () => {},
    })
    const manager = new UsageManager({
      store,
      readers: [fakeReader],
      fromComputer: true,
      platform: 'darwin',
      home: '/home/u',
      env: async () => ({}),
      isScratch: () => false,
      log: () => {},
      changed: () => {},
      status: () => {},
    })
    try {
      await store.ready
      await manager.sync()
      expect(manager.sources('computer')).toMatchObject({
        antigravity: 'log',
        'antigravity~work': 'log',
      })
      const dayStart = Date.UTC(2026, 11, 6, 0, 0, 0)
      const dayEnd = Date.UTC(2026, 11, 7, 0, 0, 0)
      const summary = await manager.summary([dayStart, dayEnd], dayStart, dayEnd, 'computer')
      // 仅统计附加账号 1 次（4000 input），主账号不重复计入。
      expect(summary.days).toHaveLength(1)
      expect(summary.days[0]).toMatchObject({
        agentId: 'antigravity~work',
        input: 4_000,
        output: 300,
        cacheRead: 1_000,
      })

      // reimport 主账号应一并清除 antigravity~* 的 log 记录后重扫。
      await manager.reimport('antigravity')
      expect(manager.sources('computer')['antigravity~work']).toBe('log')
    } finally {
      await manager.close()
    }
  })

  it('upgrades a v7 (v0.1.57) gateway schema cleanly to v8 while restoring deduped log/kettu buckets', () => {
    const file = tempFile()
    mkdirSync(path.dirname(file), { recursive: true })
    const at = Date.UTC(2026, 11, 7, 10, 0, 0)
    const quarter = Math.floor(at / 900_000)

    const raw = new DatabaseSync(file)
    try {
      raw.exec(`
        CREATE TABLE usage (
          key             TEXT PRIMARY KEY,
          source          TEXT NOT NULL,
          agent_id        TEXT NOT NULL,
          provider        TEXT NOT NULL DEFAULT '',
          response_id     TEXT,
          matched_gateway TEXT,
          session_id      TEXT,
          project         TEXT,
          model           TEXT NOT NULL,
          at              INTEGER NOT NULL,
          input           INTEGER NOT NULL,
          output          INTEGER NOT NULL,
          reasoning       INTEGER,
          cache_read      INTEGER NOT NULL,
          cache_write     INTEGER NOT NULL,
          cache_write_1h  INTEGER NOT NULL,
          turn            INTEGER NOT NULL,
          cost            REAL
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX usage_by_agent ON usage (source, agent_id);
        CREATE INDEX usage_by_response_id ON usage (response_id) WHERE response_id IS NOT NULL;
        CREATE INDEX usage_by_dedup ON usage (source, agent_id, at) WHERE matched_gateway IS NULL;
        CREATE TABLE buckets (
          quarter        INTEGER NOT NULL,
          source         TEXT NOT NULL,
          agent_id       TEXT NOT NULL,
          provider       TEXT NOT NULL DEFAULT '',
          model          TEXT NOT NULL,
          project        TEXT NOT NULL,
          reported       INTEGER NOT NULL DEFAULT 0,
          rows           INTEGER NOT NULL,
          input          INTEGER NOT NULL,
          output         INTEGER NOT NULL,
          reasoning      INTEGER NOT NULL,
          cache_read     INTEGER NOT NULL,
          cache_write    INTEGER NOT NULL,
          cache_write_1h INTEGER NOT NULL,
          turns          INTEGER NOT NULL,
          cost           REAL NOT NULL DEFAULT 0,
          PRIMARY KEY (quarter, source, agent_id, provider, model, project, reported)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE cursors (
          id        TEXT PRIMARY KEY,
          agent_id  TEXT NOT NULL,
          size      INTEGER NOT NULL,
          mtime_ns  INTEGER NOT NULL,
          offset    INTEGER NOT NULL,
          tail      INTEGER,
          state     TEXT,
          seen_at   INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX cursors_by_agent ON cursors (agent_id);
        CREATE TABLE gateway_requests (
          id TEXT PRIMARY KEY,
          start INTEGER NOT NULL
        ) STRICT, WITHOUT ROWID;
      `)
      raw
        .prepare(
          `INSERT INTO usage (key, source, agent_id, provider, response_id, matched_gateway, session_id, project, model, at, input, output, reasoning, cache_read, cache_write, cache_write_1h, turn, cost)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'claude:msg_1',
          'log',
          'claude-code',
          'openrouter',
          'msg_1',
          'gw_1',
          's1',
          '/repo',
          'claude-sonnet-4-6',
          at,
          1_200,
          300,
          null,
          400,
          0,
          0,
          1,
          null,
        )
      raw
        .prepare(
          `INSERT INTO usage (key, source, agent_id, provider, response_id, matched_gateway, session_id, project, model, at, input, output, reasoning, cache_read, cache_write, cache_write_1h, turn, cost)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'gw:gw_1',
          'gateway',
          'claude-code',
          'openrouter',
          'msg_1',
          null,
          's1',
          '/repo',
          'claude-sonnet-4-6',
          at,
          1_200,
          300,
          null,
          400,
          0,
          0,
          1,
          null,
        )
      // Simulate v7 state where the gateway bucket replaced the deduped log bucket.
      raw
        .prepare(
          `INSERT INTO buckets (quarter, source, agent_id, provider, model, project, reported, rows, input, output, reasoning, cache_read, cache_write, cache_write_1h, turns, cost)
           VALUES (?, 'gateway', 'claude-code', 'openrouter', 'claude-sonnet-4-6', '/repo', 0, 1, 1200, 300, 0, 400, 0, 0, 1, 0)`,
        )
        .run(quarter)
      raw.prepare('INSERT INTO gateway_requests (id, start) VALUES (?, ?)').run('gw_1', at)
      raw
        .prepare(
          'INSERT INTO cursors (id, agent_id, size, mtime_ns, offset, tail, state, seen_at) VALUES (?, ?, 10, 10, 10, NULL, NULL, 10)',
        )
        .run('gateway:2026-12-07.jsonl', 'gateway')
      raw.exec('PRAGMA user_version = 7')
    } finally {
      raw.close()
    }

    const db = UsageDb.open(file, () => {})
    try {
      expect(db.status).toBe('ok')
      const totals = db.totals(0, Date.UTC(2026, 11, 8), { 'claude-code': 'log' })
      expect(totals).toHaveLength(1)
      expect(totals[0]).toMatchObject({
        agentId: 'claude-code',
        input: 1_200,
        output: 300,
        cacheRead: 400,
      })
      expect(db.cursor('gateway:2026-12-07.jsonl')).toBeNull()
    } finally {
      db.close()
    }

    const check = new DatabaseSync(file)
    try {
      expect(check.prepare('PRAGMA user_version').get()!.user_version).toBe(SCHEMA_VERSION)
      expect(
        check
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gateway_requests'")
          .get(),
      ).toBeUndefined()
      const bucketCols = check
        .prepare('PRAGMA table_info(buckets)')
        .all()
        .map((c) => c.name)
      expect(bucketCols).not.toContain('provider')
      const usageCols = check
        .prepare('PRAGMA table_info(usage)')
        .all()
        .map((c) => c.name)
      expect(usageCols).not.toContain('provider')
      expect(usageCols).not.toContain('matched_gateway')
    } finally {
      check.close()
    }
  })
})

describe('usage.db incremental freelist reclamation', () => {
  function makeRows(
    count: number,
    source: 'kettu' | 'log',
    agentId: 'claude-code' | 'codex',
    prefix: string,
  ): UsageRow[] {
    const baseAt = Date.UTC(2026, 11, 1, 0, 0, 0)
    const rows: UsageRow[] = []
    for (let i = 0; i < count; i++) {
      rows.push({
        key: `${prefix}:${'x'.repeat(80)}:${i}`,
        source,
        agentId,
        sessionId: `session-${i % 25}-${'s'.repeat(40)}`,
        project: `/workspace/project-${i % 10}/${'p'.repeat(40)}`,
        model: 'claude-sonnet-4-6',
        at: baseAt + i * 60_000,
        input: 1_000 + i,
        output: 200,
        reasoning: null,
        cacheRead: 300,
        cacheWrite: 0,
        cacheWrite1h: 0,
        turn: 1,
        cost: null,
      })
    }
    return rows
  }

  it('reclaims freed pages after removeLogs and clearRecord and handles auto_vacuum=NONE safely', () => {
    const file = tempFile()
    const db = UsageDb.open(file, () => {})
    try {
      db.write(makeRows(1_500, 'log', 'claude-code', 'log-claude'))
      db.write(makeRows(1_500, 'kettu', 'codex', 'kettu-codex'))
      const populated = db.pragmas()
      expect(populated.autoVacuum).toBe(2)
      expect(populated.pageCount).toBeGreaterThan(100)

      db.removeLogs('claude-code')
      const afterRemoveLogs = db.pragmas()
      expect(afterRemoveLogs.pageCount).toBeLessThan(populated.pageCount)
      expect(afterRemoveLogs.freelistCount).toBe(0)

      db.clearRecord()
      const afterClearRecord = db.pragmas()
      expect(afterClearRecord.pageCount).toBeLessThan(afterRemoveLogs.pageCount)
      expect(afterClearRecord.freelistCount).toBe(0)
    } finally {
      db.close()
    }

    // Legacy database with auto_vacuum = 0 must no-op safely without throwing.
    const legacyFile = tempFile()
    mkdirSync(path.dirname(legacyFile), { recursive: true })
    const raw = new DatabaseSync(legacyFile)
    raw.exec(`
      PRAGMA auto_vacuum = NONE;
      CREATE TABLE usage (
        key TEXT PRIMARY KEY, source TEXT NOT NULL, agent_id TEXT NOT NULL, session_id TEXT,
        project TEXT, model TEXT NOT NULL, at INTEGER NOT NULL, input INTEGER NOT NULL,
        output INTEGER NOT NULL, reasoning INTEGER, cache_read INTEGER NOT NULL,
        cache_write INTEGER NOT NULL, cache_write_1h INTEGER NOT NULL, turn INTEGER NOT NULL,
        cost REAL
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX usage_by_agent ON usage (source, agent_id);
      CREATE TABLE buckets (
        quarter INTEGER NOT NULL, source TEXT NOT NULL, agent_id TEXT NOT NULL,
        model TEXT NOT NULL, project TEXT NOT NULL, reported INTEGER NOT NULL DEFAULT 0,
        rows INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL,
        reasoning INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL,
        cache_write_1h INTEGER NOT NULL, turns INTEGER NOT NULL, cost REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (quarter, source, agent_id, model, project, reported)
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE cursors (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, size INTEGER NOT NULL,
        mtime_ns INTEGER NOT NULL, offset INTEGER NOT NULL, tail INTEGER,
        state TEXT, seen_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX cursors_by_agent ON cursors (agent_id);
      PRAGMA user_version = 8;
    `)
    raw.close()

    const legacyDb = UsageDb.open(legacyFile, () => {})
    try {
      const res = legacyDb.reclaim(200)
      expect(res.autoVacuum).toBe(0)
      expect(res.after).toBe(res.before)
    } finally {
      legacyDb.close()
    }
  })

  it('reclaims accumulated freelist pages incrementally during steady-state writes and background service slices', async () => {
    const file = tempFile()
    const seed = UsageDb.open(file, () => {})
    seed.write(makeRows(3_000, 'log', 'claude-code', 'bulk-a'))
    seed.write(makeRows(600, 'kettu', 'codex', 'keep-b'))
    seed.close()

    // Delete bulk rows directly without running incremental_vacuum to simulate a bloated existing store.
    const raw = new DatabaseSync(file)
    raw.exec("DELETE FROM usage WHERE source = 'log'; DELETE FROM buckets WHERE source = 'log';")
    raw.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    const bloatedFreelist = Number(raw.prepare('PRAGMA freelist_count').get()!.freelist_count)
    raw.close()
    const bloatedBytes = statSync(file).size
    expect(bloatedFreelist).toBeGreaterThan(100)

    // 1) Bound one manual slice to verify incremental_vacuum(N) respects its cap.
    const db = UsageDb.open(file, () => {})
    try {
      const beforeWrite = db.pragmas()
      expect(beforeWrite.freelistCount).toBe(bloatedFreelist)
      const bounded = db.reclaim(20)
      expect(bounded.autoVacuum).toBe(2)
      expect(bounded.before - bounded.after).toBeLessThanOrEqual(20)
      expect(bounded.after).toBeLessThan(bounded.before)
    } finally {
      db.close(false)
    }

    // 2) Steady-state write cadence triggers bounded reclamation once >= 500 rows change.
    const writeFile = tempFile()
    const seedWrite = UsageDb.open(writeFile, () => {})
    seedWrite.write(makeRows(3_000, 'log', 'claude-code', 'bulk-write'))
    seedWrite.close()
    const rawWrite = new DatabaseSync(writeFile)
    rawWrite.exec(
      "DELETE FROM usage WHERE source = 'log'; DELETE FROM buckets WHERE source = 'log';",
    )
    rawWrite.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    const writeFreelistBefore = Number(
      rawWrite.prepare('PRAGMA freelist_count').get()!.freelist_count,
    )
    rawWrite.close()
    expect(writeFreelistBefore).toBeGreaterThan(100)

    const writeDb = UsageDb.open(writeFile, () => {})
    try {
      writeDb.write(makeRows(500, 'kettu', 'codex', 'steady'))
      const afterSteady = writeDb.pragmas()
      expect(afterSteady.freelistCount).toBeLessThan(writeFreelistBefore)
    } finally {
      writeDb.close(false)
    }

    // 3) startUsageService drains remaining freelist across bounded slices without blocking queries.
    let resolveIdle = (): void => {}
    const idle = new Promise<void>((resolve) => {
      resolveIdle = resolve
    })
    const replies: unknown[] = []
    const handle = startUsageService(
      file,
      [],
      (reply) => {
        replies.push(reply)
      },
      undefined,
      {
        startDelayMs: 5,
        sliceRestMs: 2,
        pagesPerSlice: 30,
        onIdle: resolveIdle,
      },
    )

    // Queries remain immediately responsive while background slices run.
    handle({ id: 1, op: 'stats' })
    expect(replies.some((r) => (r as { type?: string; id?: number }).id === 1)).toBe(true)

    await idle
    handle({ id: 2, op: 'close' })

    const after = new DatabaseSync(file)
    const finalFreelist = Number(after.prepare('PRAGMA freelist_count').get()!.freelist_count)
    const remainingKettu = Number(
      after.prepare("SELECT COUNT(*) AS n FROM usage WHERE source = 'kettu'").get()!.n,
    )
    after.close()

    expect(finalFreelist).toBe(0)
    expect(remainingKettu).toBe(600)
    expect(statSync(file).size).toBeLessThan(bloatedBytes * 0.6)
  })
})

describe('usage pricing, incremental import, and aggregation accuracy', () => {
  it('counts gemini-4-helium and gemini-helium as one priced model, stored rows included (#8571)', () => {
    const price = priceFor('gemini-helium')
    expect(price).not.toBeNull()
    for (const name of ['gemini-4-helium', 'google/gemini-4-helium', 'Gemini-4-Helium (high)']) {
      expect(normalizeModel(name), name).toBe('gemini-helium')
      expect(priceFor(name), name).toEqual(price)
    }
    expect(priceFor('gemini-4-helium-high')).toEqual(price)
    expect(normalizeModel('gemini-4-helium-eap')).toBe('gemini-4-helium-eap')
    expect(normalizeModel('gemini-4-hydrogen')).toBe('gemini-4-hydrogen')

    const dayStart = Date.UTC(2026, 11, 20)
    const dayEnd = Date.UTC(2026, 11, 21)
    // Rows as earlier versions stored them, under both names.
    const row = (model: string, input: number): UsageRow => ({
      key: `ob:s1:e:1:${model}`,
      source: 'kettu',
      agentId: 'omp',
      sessionId: 'acp-1',
      project: '/repo',
      model,
      at: dayStart + 3_600_000,
      input,
      output: 0,
      reasoning: null,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      turn: 0,
    })
    const file = tempFile()
    const writer = UsageDb.open(file, () => {})
    writer.write([
      row('gemini-4-helium', 1_000),
      row('gemini-helium', 200),
      row('gemini-4-neon', 30),
    ])
    writer.close()

    const db = UsageDb.open(file, () => {})
    try {
      const summary = (model?: string) =>
        db.summary(
          [dayStart, dayEnd],
          dayStart,
          dayEnd,
          { omp: 'kettu' },
          undefined,
          model === undefined ? undefined : { model },
        )
      const helium = summary().models.filter((m) => m.model.includes('helium'))
      expect(helium).toHaveLength(1)
      expect(helium[0]).toMatchObject({ model: 'gemini-helium', input: 1_200, unpricedTokens: 0 })
      expect(helium[0]!.cost).toBeCloseTo(1_200 * price!.input, 12)
      for (const name of ['gemini-helium', 'gemini-4-helium']) {
        expect(summary(name).days[0]?.input, name).toBe(1_200)
        expect(summary(name).models, name).toHaveLength(1)
      }
      const turn = db.sessionTurnUsage('s1')['e:1']
      expect(turn?.models.map((m) => [m.model, m.input]).sort()).toEqual([
        ['gemini-4-neon', 30],
        ['gemini-helium', 1_200],
      ])
    } finally {
      db.close()
    }
  })

  it('prices suffixed variant models in SQL summary and totals via priceFor (#7246)', () => {
    const file = tempFile()
    const at = Date.UTC(2026, 11, 18, 8, 0, 0)
    const dayStart = Date.UTC(2026, 11, 18, 0, 0, 0)
    const dayEnd = Date.UTC(2026, 11, 19, 0, 0, 0)
    const variantModel = 'claude-opus-5-5-high'
    const resolved = priceFor(variantModel)
    expect(resolved).not.toBeNull()

    const db = UsageDb.open(file, () => {})
    try {
      db.write([
        {
          key: 'k:variant:1',
          source: 'log',
          agentId: 'antigravity~work',
          sessionId: 's1',
          project: '/repo',
          model: variantModel,
          at,
          input: 100_000,
          output: 20_000,
          reasoning: null,
          cacheRead: 500_000,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 0,
        },
      ])
      const liveSummary = db.summary([dayStart, dayEnd], dayStart, dayEnd, {
        'antigravity~work': 'log',
      })
      expect(liveSummary.models[0]?.cost).toBeGreaterThan(0)
      expect(liveSummary.models[0]?.unpricedTokens).toBe(0)
      expect(liveSummary.models[0]?.cacheSaved).toBeGreaterThan(0)
    } finally {
      db.close()
    }

    // Reopening from disk must also resolve stored variant models from buckets into temp.prices.
    const reopened = UsageDb.open(file, () => {})
    try {
      const totals = reopened.totals(dayStart, dayEnd, { 'antigravity~work': 'log' })
      expect(totals[0]?.cost).toBeGreaterThan(0)
      expect(totals[0]?.unpricedTokens).toBe(0)
      expect(totals[0]?.cacheSaved).toBeGreaterThan(0)
    } finally {
      reopened.close()
    }
  })

  it('preserves final cacheWrite1h breakdown across incremental Claude log imports (#7565)', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'kettu-claude-1h-'))
    dirs.push(root)
    const projectDir = path.join(root, 'projects', 'demo')
    mkdirSync(projectDir, { recursive: true })
    const logFile = path.join(projectDir, 'sess.jsonl')
    const line1 = JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-18T10:00:00.000Z',
      sessionId: 's1',
      cwd: '/repo',
      message: {
        id: 'msg-1h',
        model: 'claude-sonnet-5-5',
        stop_reason: null,
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_creation_input_tokens: 1200,
          cache_creation: { ephemeral_1h_input_tokens: 0 },
        },
      },
    })
    const line2 = JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-18T10:00:01.000Z',
      sessionId: 's1',
      cwd: '/repo',
      message: {
        id: 'msg-1h',
        model: 'claude-sonnet-5-5',
        stop_reason: 'end_turn',
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_creation_input_tokens: 1200,
          cache_creation: { ephemeral_1h_input_tokens: 1200 },
        },
      },
    })

    const splitFile = tempFile()
    const freshFile = tempFile()
    const scanOnce = async (db: UsageDb): Promise<void> => {
      await claudeReader.scan({
        env: { CLAUDE_CONFIG_DIR: root },
        home: root,
        platform: process.platform,
        signal: new AbortController().signal,
        cursor: (id) => db.cursor(id),
        commit: (rows, cursor) => {
          db.write(rows, cursor)
        },
        plan: () => {},
        done: () => {},
        log: () => {},
      })
    }

    const splitDb = UsageDb.open(splitFile, () => {})
    const freshDb = UsageDb.open(freshFile, () => {})
    try {
      writeFileSync(logFile, `${line1}\n`)
      await scanOnce(splitDb)
      writeFileSync(logFile, `${line1}\n${line2}\n`)
      await scanOnce(splitDb)
      await scanOnce(freshDb)

      const from = Date.UTC(2026, 11, 18, 0, 0, 0)
      const to = Date.UTC(2026, 11, 19, 0, 0, 0)
      const splitTotals = splitDb.totals(from, to, { 'claude-code': 'log' })
      const freshTotals = freshDb.totals(from, to, { 'claude-code': 'log' })
      expect(splitTotals[0]?.cost).toBeCloseTo(freshTotals[0]?.cost ?? -1, 10)
    } finally {
      splitDb.close()
      freshDb.close()
    }

    const baseRow: UsageRow = {
      key: 'claude:m',
      source: 'log',
      agentId: 'claude-code',
      sessionId: 's1',
      project: '/repo',
      model: 'claude-sonnet-5-5',
      at: 1000,
      input: 10,
      output: 5,
      reasoning: null,
      cacheRead: 0,
      cacheWrite: 1200,
      cacheWrite1h: 0,
      turn: 0,
    }
    expect(keepsNewer(baseRow, { ...baseRow, cacheWrite1h: 1200 })).toBe(true)
    expect(keepsNewer({ ...baseRow, cacheWrite1h: 1200 }, baseRow)).toBe(false)
  })

  it('eachLine avoids quadratic buffer copying, catches split needles, and preserves incomplete tail offset (#7564)', async () => {
    const chunkBytes = 1024 * 64
    const chunkCount = 32
    const chunks: Buffer[] = Array.from({ length: chunkCount }, () =>
      Buffer.alloc(chunkBytes, 0x61),
    )
    chunks.push(Buffer.from('\n'))
    const source: ByteSource = {
      length: chunkBytes * chunkCount + 1,
      read: async () => Buffer.alloc(0),
      async *chunks() {
        for (const chunk of chunks) yield chunk
      },
    }

    let copiedBytes = 0
    const origConcat = Buffer.concat
    const spy = vi.spyOn(Buffer, 'concat').mockImplementation((list, totalLength) => {
      const res = origConcat(list, totalLength)
      copiedBytes += res.length
      return res
    })
    const seen: string[] = []
    try {
      const end = await eachLine(source, 0, (text) => seen.push(text), { contains: '"usage"' })
      expect(seen).toHaveLength(0)
      expect(end).toBe(chunkBytes * chunkCount + 1)
      // Unmatched multi-chunk lines only inspect small needle overlaps, never quadratic copies.
      expect(copiedBytes).toBeLessThan(chunkBytes)
    } finally {
      spy.mockRestore()
    }

    // Needle spanning a chunk boundary and an incomplete trailing line without newline.
    const splitParts = [Buffer.from('{"a":"xx"us'), Buffer.from('age":1}\n{"partial":true')]
    const splitSource: ByteSource = {
      length: splitParts[0]!.length + splitParts[1]!.length,
      read: async () => Buffer.alloc(0),
      async *chunks() {
        for (const part of splitParts) yield part
      },
    }
    const matched: { text: string; end: number }[] = []
    const offset = await eachLine(splitSource, 0, (text, end) => matched.push({ text, end }), {
      contains: '"usage"',
    })
    expect(matched).toEqual([{ text: '{"a":"xx"usage":1}', end: 19 }])
    expect(offset).toBe(19)
  })

  it('eachLine caps single-line retention, skips oversized lines to newline, and advances offset for unterminated giants (#12462)', async () => {
    const maxLineBytes = 128

    // 1. Oversized multi-chunk line (even matching contains) is dropped and skipped, then normal
    // subsequent lines are delivered with exact byte offsets.
    const okLine1 = '{"usage":1}\n'
    const giantChunkA = Buffer.alloc(100, 0x61)
    const giantChunkB = Buffer.from('"usage"' + 'b'.repeat(100))
    const giantEndAndOk2 = Buffer.from('ccc\n{"usage":2}\n')
    const chunks1 = [Buffer.from(okLine1), giantChunkA, giantChunkB, giantEndAndOk2]
    const total1 = chunks1.reduce((n, b) => n + b.length, 0)
    const source1: ByteSource = {
      length: total1,
      read: async () => Buffer.alloc(0),
      async *chunks() {
        for (const c of chunks1) yield c
      },
    }
    const seen1: { text: string; end: number }[] = []
    const end1 = await eachLine(source1, 0, (text, end) => seen1.push({ text, end }), {
      contains: '"usage"',
      maxLineBytes,
    })
    expect(seen1).toEqual([
      { text: '{"usage":1}', end: okLine1.length },
      { text: '{"usage":2}', end: total1 },
    ])
    expect(end1).toBe(total1)

    // 2. Oversized line without newline advances offset to EOF so the next poll does not re-read.
    const unterminatedChunks = Array.from({ length: 16 }, () => Buffer.alloc(64, 0x78))
    const total2 = unterminatedChunks.reduce((n, b) => n + b.length, 0)
    let readCount = 0
    const source2: ByteSource = {
      length: total2,
      read: async () => Buffer.alloc(0),
      async *chunks(start) {
        if (start >= total2) return
        readCount += 1
        for (const c of unterminatedChunks) yield c
      },
    }
    const seen2: string[] = []
    const end2 = await eachLine(source2, 0, (text) => seen2.push(text), {
      contains: '"usage"',
      maxLineBytes,
    })
    expect(seen2).toEqual([])
    expect(end2).toBe(total2)
    expect(readCount).toBe(1)

    // Next poll starting at returned offset reads nothing.
    const end2Again = await eachLine(source2, end2, (text) => seen2.push(text), {
      contains: '"usage"',
      maxLineBytes,
    })
    expect(end2Again).toBe(total2)
    expect(readCount).toBe(1)

    // 3. Single-chunk oversized line followed by a normal line skips the giant and keeps the rest.
    const singleChunk = Buffer.from(`${'z'.repeat(200)}\n{"usage":3}\n{"partial":true`)
    const source3: ByteSource = {
      length: singleChunk.length,
      read: async () => Buffer.alloc(0),
      async *chunks() {
        yield singleChunk
      },
    }
    const seen3: { text: string; end: number }[] = []
    const end3 = await eachLine(source3, 0, (text, end) => seen3.push({ text, end }), {
      contains: '"usage"',
      maxLineBytes,
    })
    const expectedEnd3 = 201 + '{"usage":3}\n'.length
    expect(seen3).toEqual([{ text: '{"usage":3}', end: expectedEnd3 }])
    // Short incomplete trailing line (under maxLineBytes) still preserves pre-tail offset.
    expect(end3).toBe(expectedEnd3)
  })

  it('merges worktree cacheSaved in UsageManager.summary and counts reasoning apart for opencode~* (#7415)', async () => {
    const file = tempFile()
    const at = Date.UTC(2026, 11, 18, 9, 0, 0)
    const dayStart = Date.UTC(2026, 11, 18, 0, 0, 0)
    const dayEnd = Date.UTC(2026, 11, 19, 0, 0, 0)

    const directDb = UsageDb.open(file, () => {})
    try {
      directDb.write([
        {
          key: 'k:wt:1',
          source: 'kettu',
          agentId: 'claude-code',
          sessionId: 's1',
          project: '/repo-wt-1',
          model: 'claude-sonnet-5-5',
          at,
          input: 1000,
          output: 200,
          reasoning: null,
          cacheRead: 100_000,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 1,
        },
        {
          key: 'k:wt:2',
          source: 'kettu',
          agentId: 'claude-code',
          sessionId: 's2',
          project: '/repo-wt-2',
          model: 'claude-sonnet-5-5',
          at,
          input: 1000,
          output: 200,
          reasoning: null,
          cacheRead: 200_000,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 1,
        },
      ])
    } finally {
      directDb.close()
    }

    const store = new UsageStore({
      file,
      createWorker: (dbFile) => inUsageWorker(dbFile, []),
      log: () => {},
      onChanged: () => {},
      onProgress: () => {},
      onStatus: () => {},
    })
    let statsLoaded!: () => void
    const ready = new Promise<void>((resolve) => {
      statsLoaded = resolve
    })
    const manager = new UsageManager({
      store,
      readers: [],
      fromComputer: false,
      platform: 'darwin',
      home: '/home/u',
      env: async () => ({}),
      isScratch: () => false,
      worktreeProject: (folder) => (folder.startsWith('/repo-wt-') ? '/repo' : null),
      log: () => {},
      changed: () => {},
      status: (st) => {
        if (st.recordSince !== null) statsLoaded()
      },
      timings: { firstScanMs: 60_000, intervalMs: 60_000 },
    })
    try {
      manager.start()
      await ready
      const summary = await manager.summary([dayStart, dayEnd], dayStart, dayEnd, 'kettu')
      expect(summary.projects).toHaveLength(1)
      expect(summary.projects[0]?.project).toBe('/repo')
      expect(summary.projects[0]?.cacheSaved).toBeCloseTo(summary.days[0]?.cacheSaved ?? -1, 10)
    } finally {
      await manager.close()
    }

    const rows = recordRows({
      sessionId: 's-oc',
      acpSessionId: 'acp-oc',
      agentId: 'opencode~work',
      project: '/repo',
      turnEntryId: 'e1',
      at,
      tokens: {
        total: 1500,
        input: 1000,
        output: 300,
        thought: 200,
        cacheRead: null,
        cacheWrite: null,
      },
      models: [],
      model: 'claude-sonnet-5-5',
    })
    expect(rows[0]?.reasoning).toBe(200)
  })
})

describe('UsageDb.buckets', () => {
  it('pages whole quarter hours, each row once, by agent, source and folder', () => {
    const db = UsageDb.open(tempFile(), () => {})
    const usage = (key: string, quarter: number, extra: Partial<UsageRow> = {}): UsageRow => ({
      key,
      source: 'kettu',
      agentId: 'claude-code',
      sessionId: 's',
      project: '/work/alpha',
      model: 'claude-opus-4-6',
      at: quarter * QUARTER_MS + 60_000,
      input: 100,
      output: 10,
      reasoning: null,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      turn: 1,
      ...extra,
    })
    try {
      db.write([
        usage('a', 10),
        usage('b', 10, { input: 50 }),
        usage('c', 10, { project: null }),
        usage('d', 10, { agentId: 'codex', model: 'gpt-5.4' }),
        usage('e', 11, { source: 'log' }),
        usage('f', 13, { model: 'no-such-model' }),
      ])
      const range = { from: 0, to: 100 }
      const all = db.buckets({ ...range, limit: 100 })
      expect(all.next).toBeNull()
      expect(all.rows.map((row) => [row.quarter, row.agentId, row.project, row.input])).toEqual([
        [10, 'claude-code', '', 100],
        [10, 'claude-code', '/work/alpha', 150],
        [10, 'codex', '/work/alpha', 100],
        [11, 'claude-code', '/work/alpha', 100],
        [13, 'claude-code', '/work/alpha', 100],
      ])
      expect(all.rows[0]!.cost).toBeGreaterThan(0)
      expect(all.rows.at(-1)!.cost).toBeNull()

      // A page never ends inside a quarter hour, even when one alone is more than was asked for.
      for (const limit of [1, 2, 3, 4]) {
        const rows = []
        let from: number | null = range.from
        while (from !== null) {
          const page = db.buckets({ ...range, from, limit })
          const last = page.rows.at(-1)?.quarter
          expect(page.next === null || page.next > last!).toBe(true)
          rows.push(...page.rows)
          from = page.next
        }
        expect(rows, `limit ${limit}`).toEqual(all.rows)
      }

      const quarters = (query: Partial<Parameters<UsageDb['buckets']>[0]>) =>
        db.buckets({ ...range, limit: 100, ...query }).rows.map((row) => row.quarter)
      expect(quarters({ from: 11, to: 13 })).toEqual([11])
      expect(quarters({ agentId: 'codex' })).toEqual([10])
      expect(quarters({ source: 'log' })).toEqual([11])
      expect(quarters({ projects: [''] })).toEqual([10])
      expect(quarters({ projects: [] })).toEqual([])
    } finally {
      db.close()
    }
  })
})
