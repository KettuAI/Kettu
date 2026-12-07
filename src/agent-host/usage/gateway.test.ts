import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { GatewayRequestRecord } from '@shared/gateway'
import { inUsageWorker } from '../testing/usage-worker'
import { SCHEMA_VERSION, UsageDb } from './db'
import { UsageManager } from './manager'
import type { UsageRow } from './model'
import type { ProviderPricingInfo } from './provider-pricing'
import { scanGatewayLogs } from './readers/gateway'
import { UsageStore } from './store'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-gw-usage-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const PRICING: ProviderPricingInfo[] = [
  {
    id: 'deepseek',
    currency: 'CNY',
    models: [
      {
        model: 'deepseek-reasoner',
        currency: 'CNY',
        input: 4 / 1_000_000,
        output: 16 / 1_000_000,
        cacheRead: 1 / 1_000_000,
        cacheWrite: 4 / 1_000_000,
      },
      {
        model: 'deepseek-chat',
        currency: 'CNY',
        input: 2 / 1_000_000,
        output: 8 / 1_000_000,
        cacheRead: 0.5 / 1_000_000,
        cacheWrite: 2 / 1_000_000,
      },
    ],
  },
  {
    id: 'openrouter',
    currency: 'USD',
    models: [
      {
        model: 'qwen/qwen3-coder',
        currency: 'USD',
        input: 0.5 / 1_000_000,
        output: 2 / 1_000_000,
        cacheRead: 0.1 / 1_000_000,
        cacheWrite: 0.5 / 1_000_000,
      },
    ],
  },
  {
    id: 'magpie',
    local: true,
    models: [],
  },
]

const DAY_START = Date.UTC(2026, 11, 7, 0, 0, 0)
const DAY_END = Date.UTC(2026, 11, 8, 0, 0, 0)
const AT = Date.UTC(2026, 11, 7, 10, 0, 0)

function gwRecord(overrides: Partial<GatewayRequestRecord> = {}): GatewayRequestRecord {
  return {
    id: 'req_1',
    start: AT,
    ttft_ms: 700,
    total_ms: 6400,
    source: {
      kind: 'session',
      agent: 'claude-code',
      session: 'sess-kettu-1',
      project: '/work/app',
    },
    provider: 'deepseek',
    protocol: 'anthropic',
    model: 'deepseek-reasoner',
    served_model: null,
    stream: true,
    max_tokens: 32000,
    stop_reason: 'tool_use',
    status: 200,
    error_kind: null,
    error_text: null,
    response_id: 'msg_01H8xKq2',
    input: 1300,
    output: 812,
    cache_read: 46900,
    cache_write: 0,
    reasoning: 0,
    ...overrides,
  }
}

describe('schema v6 -> v7 migration', () => {
  it('adds provider/response_id/matched_gateway, backfills response_id, and preserves buckets', () => {
    const dir = tempDir()
    const file = path.join(dir, 'usage.db')
    const raw = new DatabaseSync(file)
    raw.exec(`
      PRAGMA journal_mode = WAL;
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
        cost REAL
      ) STRICT, WITHOUT ROWID;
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
        PRIMARY KEY (quarter, source, agent_id, model, project, reported)
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE cursors (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        size INTEGER NOT NULL,
        mtime_ns INTEGER NOT NULL,
        offset INTEGER NOT NULL,
        tail INTEGER,
        state TEXT,
        seen_at INTEGER NOT NULL
      ) STRICT;
      INSERT INTO usage VALUES (
        'claude:msg_legacy_1', 'log', 'claude-code', 's1', '/p', 'claude-sonnet-4-5',
        ${AT}, 1000, 200, NULL, 500, 0, 0, 0, NULL
      );
      INSERT INTO usage VALUES (
        'codex:usage:resp_legacy_2', 'log', 'codex', 's2', '/p', 'gpt-5',
        ${AT}, 2000, 300, NULL, 0, 0, 0, 0, NULL
      );
      INSERT INTO buckets VALUES (
        ${Math.floor(AT / 900_000)}, 'log', 'claude-code', 'claude-sonnet-4-5', '/p', 0,
        1, 1000, 200, 0, 500, 0, 0, 0, 0
      );
      PRAGMA user_version = 6;
    `)
    raw.close()

    const db = UsageDb.open(file, () => {})
    expect(db.status).toBe('ok')
    db.close()

    const check = new DatabaseSync(file)
    expect(check.prepare('PRAGMA user_version').get()!.user_version).toBe(SCHEMA_VERSION)
    const claude = check
      .prepare("SELECT provider, response_id FROM usage WHERE key = 'claude:msg_legacy_1'")
      .get() as { provider: string; response_id: string }
    expect(claude).toEqual({ provider: '', response_id: 'msg_legacy_1' })

    const codex = check
      .prepare("SELECT provider, response_id FROM usage WHERE key = 'codex:usage:resp_legacy_2'")
      .get() as { provider: string; response_id: string }
    expect(codex).toEqual({ provider: '', response_id: 'resp_legacy_2' })

    const bucket = check
      .prepare("SELECT provider, input, output FROM buckets WHERE agent_id = 'claude-code'")
      .get() as { provider: string; input: number; output: number }
    expect(bucket).toEqual({ provider: '', input: 1000, output: 200 })

    const gwTable = check
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'gateway_requests'")
      .get()
    expect(gwTable).toBeTruthy()
    check.close()
  })
})

describe('gateway JSONL cursor import idempotence', () => {
  it('imports complete lines incrementally, skips partial tail, and stays idempotent on rescan', async () => {
    const dir = tempDir()
    const gwDir = path.join(dir, 'gateway')
    mkdirSync(gwDir, { recursive: true })
    const logFile = path.join(gwDir, 'requests-2026-12-07.jsonl')
    const r1 = gwRecord({
      id: 'req_a',
      response_id: 'msg_a',
      input: 1000,
      output: 200,
      cache_read: 0,
    })
    const r2 = gwRecord({
      id: 'req_b',
      response_id: 'msg_b',
      input: 2000,
      output: 300,
      cache_read: 0,
    })
    const r2Json = JSON.stringify(r2)
    // Write one complete line plus a half-written second line without trailing newline.
    writeFileSync(logFile, `${JSON.stringify(r1)}\n${r2Json.slice(0, 30)}`)

    const db = UsageDb.open(path.join(dir, 'usage.db'), () => {})
    try {
      const scan = () =>
        scanGatewayLogs({
          gatewayDir: gwDir,
          signal: new AbortController().signal,
          cursor: (id) => db.cursor(id),
          commit: (records, cursor) => db.writeGateway(records, cursor),
          log: () => {},
        })

      expect(await scan()).toBe(true)
      expect(db.gatewayRequests({ from: DAY_START, to: DAY_END }).total).toBe(1)

      // Rescan with no file change is a no-op.
      expect(await scan()).toBe(true)
      expect(db.gatewayRequests({ from: DAY_START, to: DAY_END }).total).toBe(1)

      // Complete the second line and add a third line.
      const r3 = gwRecord({
        id: 'req_c',
        response_id: 'msg_c',
        input: 500,
        output: 50,
        cache_read: 0,
      })
      appendFileSync(logFile, `${r2Json.slice(30)}\n${JSON.stringify(r3)}\n`)
      expect(await scan()).toBe(true)

      const page = db.gatewayRequests({ from: DAY_START, to: DAY_END })
      expect(page.total).toBe(3)

      // Force a full re-read by rewriting the file; totals must not double-count.
      writeFileSync(
        logFile,
        `${JSON.stringify(r1)}\n${JSON.stringify(r2)}\n${JSON.stringify(r3)}\n`,
      )
      expect(await scan()).toBe(true)
      const summary = db.summary([DAY_START, DAY_END], DAY_START, DAY_END, {})
      expect(summary.days).toHaveLength(1)
      expect(summary.days[0]!.requests).toBe(3)
      expect(summary.days[0]!.input).toBe(3500)
    } finally {
      db.close()
    }
  })
})

describe('gateway deduplication', () => {
  it('deduplicates by response_id regardless of arrival order and keeps gateway provider', () => {
    for (const order of ['log-first', 'gateway-first'] as const) {
      const dir = tempDir()
      const db = UsageDb.open(path.join(dir, 'usage.db'), () => {})
      try {
        const logRow: UsageRow = {
          key: 'claude:msg_dup_1',
          source: 'log',
          agentId: 'claude-code',
          responseId: 'msg_dup_1',
          sessionId: 'agent-sess-1',
          project: '/work/app',
          model: 'deepseek-reasoner',
          at: AT + 1200,
          input: 1300,
          output: 812,
          reasoning: null,
          cacheRead: 46900,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 0,
        }
        const record = gwRecord({ id: 'gw_dup_1', response_id: 'msg_dup_1' })

        if (order === 'log-first') {
          db.write([logRow])
          db.writeGateway([record])
        } else {
          db.writeGateway([record])
          db.write([logRow])
        }

        const sum = db.summary([DAY_START, DAY_END], DAY_START, DAY_END, { 'claude-code': 'log' })
        expect(sum.days).toHaveLength(1)
        expect(sum.days[0]!.requests).toBe(1)
        expect(sum.days[0]!.input).toBe(1300)
        expect(sum.days[0]!.output).toBe(812)
        expect(sum.providers).toEqual(['deepseek'])

        // Filtering by provider=deepseek retains the single deduplicated request.
        const filtered = db.summary(
          [DAY_START, DAY_END],
          DAY_START,
          DAY_END,
          { 'claude-code': 'log' },
          undefined,
          { provider: 'deepseek' },
        )
        expect(filtered.days).toHaveLength(1)
        expect(filtered.days[0]!.requests).toBe(1)
      } finally {
        db.close()
      }
    }
  })

  it('matches OpenCode logs without response_id conservatively and never merges unsure matches', () => {
    const dir = tempDir()
    const db = UsageDb.open(path.join(dir, 'usage.db'), () => {})
    try {
      // Gateway request without response_id matching OpenCode log on session + model + time + tokens.
      const rec = gwRecord({
        id: 'gw_oc_1',
        response_id: null,
        source: { kind: 'session', agent: 'opencode', session: 'oc-sess-1', project: '/work/app' },
        provider: 'deepseek',
        protocol: 'chat',
        model: 'deepseek-chat',
        input: 4000,
        output: 600,
        reasoning: 100,
        cache_read: 2000,
        cache_write: 0,
      })
      const ocMatch: UsageRow = {
        key: 'opencode:oc-sess-1:msg_1',
        source: 'log',
        agentId: 'opencode',
        sessionId: 'oc-sess-1',
        project: '/work/app',
        model: 'deepseek-chat',
        at: AT + 1500,
        input: 4000,
        output: 600,
        reasoning: 100,
        cacheRead: 2000,
        cacheWrite: 0,
        cacheWrite1h: 0,
        turn: 0,
      }
      // Different token count -> unsure, must NOT be merged.
      const ocDifferent: UsageRow = {
        ...ocMatch,
        key: 'opencode:oc-sess-1:msg_2',
        at: AT + 3000,
        output: 605,
      }
      db.write([ocMatch, ocDifferent])
      db.writeGateway([rec])

      const sum = db.summary([DAY_START, DAY_END], DAY_START, DAY_END, { opencode: 'log' })
      expect(sum.days).toHaveLength(1)
      // 1 deduplicated gateway request + 1 unmatched OpenCode request = 2.
      expect(sum.days[0]!.requests).toBe(2)
      expect(sum.days[0]!.output).toBe(1205)
    } finally {
      db.close()
    }
  })

  it('never merges ambiguous duplicate fallback candidates when two gateway rows look identical', () => {
    const dir = tempDir()
    const db = UsageDb.open(path.join(dir, 'usage.db'), () => {})
    try {
      const base = {
        response_id: null,
        source: {
          kind: 'session' as const,
          agent: 'opencode' as const,
          session: 's-amb',
          project: '/p',
        },
        provider: 'deepseek',
        protocol: 'chat' as const,
        model: 'deepseek-chat',
        input: 500,
        output: 100,
        reasoning: 0,
        cache_read: 0,
        cache_write: 0,
      }
      db.writeGateway([
        gwRecord({ ...base, id: 'gw_amb_1', start: AT }),
        gwRecord({ ...base, id: 'gw_amb_2', start: AT + 1000 }),
      ])
      db.write([
        {
          key: 'opencode:s-amb:m1',
          source: 'log',
          agentId: 'opencode',
          sessionId: 's-amb',
          project: '/p',
          model: 'deepseek-chat',
          at: AT + 500,
          input: 500,
          output: 100,
          reasoning: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 0,
        },
      ])

      const sum = db.summary([DAY_START, DAY_END], DAY_START, DAY_END, { opencode: 'log' })
      // Both gateway rows + the ambiguous log row remain unmerged (3 total).
      expect(sum.days[0]!.requests).toBe(3)
    } finally {
      db.close()
    }
  })

  it('deduplicates multi-request Kettu turns against summed gateway requests', () => {
    const dir = tempDir()
    const db = UsageDb.open(path.join(dir, 'usage.db'), () => {})
    try {
      const g1 = gwRecord({
        id: 'gw_turn_1',
        start: AT,
        response_id: 'msg_t1',
        input: 1000,
        output: 200,
        cache_read: 5000,
      })
      const g2 = gwRecord({
        id: 'gw_turn_2',
        start: AT + 4000,
        response_id: 'msg_t2',
        input: 1500,
        output: 300,
        cache_read: 7000,
      })
      const kettuTurn: UsageRow = {
        key: 'ob:sess-kettu-1:e1:deepseek-reasoner',
        source: 'kettu',
        agentId: 'claude-code',
        sessionId: 'acp-sess-1',
        project: '/work/app',
        model: 'deepseek-reasoner',
        at: AT + 8000,
        input: 2500,
        output: 500,
        reasoning: null,
        cacheRead: 12000,
        cacheWrite: 0,
        cacheWrite1h: 0,
        turn: 1,
      }

      db.write([kettuTurn])
      db.writeGateway([g1, g2])

      const sum = db.summary([DAY_START, DAY_END], DAY_START, DAY_END, { 'claude-code': 'kettu' })
      expect(sum.days).toHaveLength(1)
      expect(sum.days[0]!.requests).toBe(2)
      expect(sum.days[0]!.input).toBe(2500)
      expect(sum.days[0]!.output).toBe(500)
      expect(sum.days[0]!.cacheRead).toBe(12000)

      // Session turn usage still reads Kettu's raw row intact.
      expect(db.sessionTurnUsage('sess-kettu-1')).toHaveProperty('e1')
    } finally {
      db.close()
    }
  })
})

describe('multi-currency pricing, gateway analytics, retries, and retention', () => {
  it('separates currencies without FX conversion, keeps local gateways unpriced, and computes gateway views', () => {
    const dir = tempDir()
    const db = UsageDb.open(
      path.join(dir, 'usage.db'),
      () => {},
      () => AT + 60_000,
    )
    db.setProviderPricing(PRICING)
    try {
      db.writeGateway([
        gwRecord({
          id: 'gw_ds',
          provider: 'deepseek',
          model: 'deepseek-reasoner',
          input: 1_000_000,
          output: 500_000,
          cache_read: 1_000_000,
          ttft_ms: 800,
          total_ms: 5000,
        }),
        gwRecord({
          id: 'gw_or',
          start: AT + 1000,
          source: { kind: 'key', key: 'k-nightly' },
          provider: 'openrouter',
          protocol: 'chat',
          model: 'qwen/qwen3-coder',
          input: 1_000_000,
          output: 500_000,
          cache_read: 0,
          ttft_ms: 1600,
          total_ms: 4000,
        }),
        gwRecord({
          id: 'gw_mg',
          start: AT + 2000,
          provider: 'magpie',
          model: 'auto',
          served_model: 'claude-sonnet-4-5',
          input: 100_000,
          output: 20_000,
          cache_read: 0,
          ttft_ms: 400,
          total_ms: 1000,
        }),
        // Retry sequence: two 429 failures followed by a 200 success.
        gwRecord({
          id: 'gw_err_1',
          start: AT + 10_000,
          provider: 'deepseek',
          model: 'deepseek-chat',
          status: 429,
          error_kind: 'rate_limit',
          error_text: '{"error":{"type":"rate_limit_reached_error"}}',
          input: 5000,
          output: 0,
          cache_read: 0,
          ttft_ms: null,
          total_ms: 300,
        }),
        gwRecord({
          id: 'gw_err_2',
          start: AT + 12_000,
          provider: 'deepseek',
          model: 'deepseek-chat',
          status: 429,
          error_kind: 'rate_limit',
          error_text: '{"error":{"type":"rate_limit_reached_error"}}',
          input: 5000,
          output: 0,
          cache_read: 0,
          ttft_ms: null,
          total_ms: 300,
        }),
        gwRecord({
          id: 'gw_ok_3',
          start: AT + 15_000,
          provider: 'deepseek',
          model: 'deepseek-chat',
          status: 200,
          error_kind: null,
          input: 5000,
          output: 200,
          cache_read: 0,
          ttft_ms: 900,
          total_ms: 2100,
        }),
      ])

      const summary = db.summary([DAY_START, DAY_END], DAY_START, DAY_END, {})
      expect(summary.hasGatewayTraffic).toBe(true)
      expect(summary.providers).toEqual(['deepseek', 'magpie', 'openrouter'])
      expect(summary.unpricedByProvider).toEqual({ magpie: 120_000 })

      // DeepSeek: 1M*4 + 0.5M*16 + 1M*1 = 13 CNY (+ tiny ok_3: 5000*2/1e6 + 200*8/1e6 = 0.0116)
      // OpenRouter: 1M*0.5 + 0.5M*2 = 1.5 USD
      const totalCosts: Record<string, number> = {}
      for (const d of summary.days) {
        for (const [cur, amt] of Object.entries(d.costs ?? {})) {
          totalCosts[cur] = (totalCosts[cur] ?? 0) + amt!
        }
      }
      expect(totalCosts.CNY).toBeCloseTo(13.0116, 4)
      expect(totalCosts.USD).toBeCloseTo(1.5, 4)

      const gwSum = db.gatewaySummary({
        dayStarts: [DAY_START, DAY_END],
        from: DAY_START,
        to: DAY_END,
      })
      expect(gwSum.totals.requests).toBe(6)
      expect(gwSum.totals.errors).toBe(2)
      expect(gwSum.totals.errorsByKind.rate_limit).toBe(2)
      expect(gwSum.totals.costs.CNY).toBeCloseTo(13.0116, 4)
      expect(gwSum.totals.costs.USD).toBeCloseTo(1.5, 4)
      expect(gwSum.totals.unpricedByProvider).toEqual({ magpie: 120_000 })
      // TTFT values: 400, 800, 900, 1600 -> median 850.
      expect(gwSum.totals.ttftP50Ms).toBe(850)
      expect(gwSum.bySource.some((s) => s.kind === 'key' && s.keyId === 'k-nightly')).toBe(true)

      const errPage = db.gatewayRequests({
        from: DAY_START,
        to: DAY_END,
        errorsOnly: true,
      })
      expect(errPage.errorTotal).toBe(2)
      const secondErr = errPage.items.find((i) => i.id === 'gw_err_2')!
      expect(secondErr.retryAttempt).toBe(2)
      expect(secondErr.retryFollowUp).toEqual({
        at: AT + 15_000,
        attempt: 3,
        status: 200,
        ttftMs: 900,
      })

      // Pruning past 90 days drops detail rows while quarter-hour buckets stay.
      expect(db.pruneGatewayRequests(AT + 1_000_000)).toBe(6)
      expect(db.gatewayRequests({ from: DAY_START, to: DAY_END }).total).toBe(0)
      const afterPrune = db.summary([DAY_START, DAY_END], DAY_START, DAY_END, {})
      expect(afterPrune.hasGatewayTraffic).toBe(true)
      expect(afterPrune.days.reduce((n, d) => n + d.requests, 0)).toBe(4)
    } finally {
      db.close()
    }
  })

  it('surfaces live in-flight gateway requests and persists request.end through UsageManager', async () => {
    const dir = tempDir()
    const store = new UsageStore({
      file: path.join(dir, 'usage.db'),
      createWorker: (file) => inUsageWorker(file, []),
      log: () => {},
      onChanged: () => {},
      onProgress: () => {},
      onStatus: () => {},
    })
    const manager = new UsageManager({
      store,
      readers: [],
      fromComputer: false,
      platform: 'darwin',
      home: dir,
      gatewayDir: path.join(dir, 'gateway'),
      gatewayKeyName: (keyId) => (keyId === 'k-term' ? 'Terminal' : null),
      env: async () => ({}),
      isScratch: () => false,
      log: () => {},
      changed: () => {},
      status: () => {},
      now: () => AT + 1000,
    })
    try {
      await store.ready
      manager.recordGatewayStart({
        id: 'live_1',
        start: AT,
        source: { kind: 'key', key: 'k-term' },
        provider: 'deepseek',
        protocol: 'anthropic',
        model: 'deepseek-chat',
      })
      const livePage = await manager.gatewayRequests({ from: DAY_START, to: DAY_END })
      expect(livePage.items).toHaveLength(1)
      expect(livePage.items[0]!.running).toBe(true)
      expect(livePage.items[0]!.keyName).toBe('Terminal')

      manager.recordGatewayEnd(
        gwRecord({
          id: 'live_1',
          source: { kind: 'key', key: 'k-term' },
          model: 'deepseek-chat',
        }),
      )
      // Wait for queued worker write to settle.
      await store.stats()
      const donePage = await manager.gatewayRequests({ from: DAY_START, to: DAY_END })
      expect(donePage.items).toHaveLength(1)
      expect(donePage.items[0]!.running).toBeUndefined()
      expect(donePage.items[0]!.status).toBe(200)
    } finally {
      await manager.close()
    }
  })
})
