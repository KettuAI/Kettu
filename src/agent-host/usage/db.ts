// The usage database: Kettu's record, imported log rows, and gateway records, summed per quarter hour.
// node:sqlite is synchronous, so this runs in the usage worker, never on the host's event loop.

import { existsSync, mkdirSync, renameSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync, type SQLOutputValue, type StatementSync } from 'node:sqlite'
import type { AgentId, TurnUsage } from '@shared/thread'
import {
  addCurrencyAmounts,
  type ClockRequest,
  type CurrencyAmounts,
  type DayUsage,
  type GatewayRequestLogItem,
  type GatewayRequestLogPage,
  type GatewaySourceOption,
  type GatewayUsageErrorKind,
  type GatewayUsageProtocol,
  type GatewayUsageSummary,
  type HourUsage,
  type ProviderUsageCardStats,
  type TokenParts,
  type UsageAgentId,
  type UsageScope,
  type UsageSource,
  type UsageSummary,
} from '@shared/usage'
import { isAgyPlaceholderModel, resolveAgyModelName } from '../acp/agy-proto'
import { transaction } from '../sqlite'
import {
  FALLBACK_WINDOW_MS,
  matchKettuToGateways,
  matchLogToGateway,
  normalizeResponseId,
  TURN_AGG_WINDOW_MS,
  TURN_END_SLACK_MS,
  type GatewayMatchCandidate,
  type SessionLinkLookup,
} from './dedup'
import {
  annotateGatewayRetries,
  buildGatewaySummary,
  computeGatewayRowCost,
  isGatewayError,
  type LegacyGatewayBucketRow,
  type StoredGatewayRequest,
} from './gateway-query'
import type { GatewayRequestRecord } from '@shared/gateway'
import type { ProviderPricingInfo } from './provider-pricing'
import {
  computeTokenCost,
  normalizeModel,
  PRICES,
  resolveModelPricing,
  rowTotal,
  type FileCursor,
  type UsageRow,
} from './model'
import { buildTurnUsage, parseTurnEntryId } from './record'
import { keepsNewer } from './rows'

export const SCHEMA_VERSION = 9

/** Every time zone's offset is a multiple of 15 minutes, so a local day is a range of these. */
export const QUARTER_MS = 900_000

/** Gateway per-request rows are kept for 90 days; quarter-hour buckets stay permanently. */
export const GATEWAY_RETENTION_MS = 90 * 86_400_000

const SCHEMA = `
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
    id             TEXT PRIMARY KEY,
    start          INTEGER NOT NULL,
    ttft_ms        INTEGER,
    total_ms       INTEGER,
    queue_ms       INTEGER,
    source_kind    TEXT NOT NULL,
    agent_id       TEXT NOT NULL,
    session_id     TEXT,
    project        TEXT,
    key_id         TEXT,
    key_name       TEXT,
    provider       TEXT NOT NULL,
    protocol       TEXT NOT NULL,
    model          TEXT NOT NULL,
    norm_model     TEXT NOT NULL,
    served_model   TEXT,
    stream         INTEGER,
    max_tokens     INTEGER,
    stop_reason    TEXT,
    status         INTEGER,
    error_kind     TEXT,
    error_text     TEXT,
    response_id    TEXT,
    input          INTEGER NOT NULL,
    output         INTEGER NOT NULL,
    reasoning      INTEGER,
    cache_read     INTEGER NOT NULL,
    cache_write    INTEGER NOT NULL,
    cache_write_1h INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX gateway_requests_by_start ON gateway_requests (start DESC);
  CREATE INDEX gateway_requests_by_provider ON gateway_requests (provider, start DESC);
  CREATE INDEX gateway_requests_by_error ON gateway_requests (error_kind, start DESC)
    WHERE error_kind IS NOT NULL;
`

/** Kettu's buckets summed again from its rows on the pre-v4 schema (used by upgrades 1 and 2). */
const KETTU_BUCKETS_V3 = `
  DELETE FROM buckets WHERE source = 'kettu';
  INSERT INTO buckets (quarter, source, agent_id, model, project, rows, input, output, reasoning,
    cache_read, cache_write, cache_write_1h, turns)
  SELECT CAST(at / ${QUARTER_MS} AS INTEGER), source, agent_id, model, COALESCE(project, ''),
    COUNT(*), SUM(input), SUM(output), COALESCE(SUM(reasoning), 0), SUM(cache_read),
    SUM(cache_write), SUM(cache_write_1h), SUM(turn)
  FROM usage WHERE source = 'kettu'
  GROUP BY CAST(at / ${QUARTER_MS} AS INTEGER), source, agent_id, model, COALESCE(project, '');
`

// Version 1 kept no split of the cache writes and no turns. Claude Code's rows are dropped, since
// its reader is the one that fills the hour's cache writes, and Kettu's buckets are rebuilt
// from its rows so their turns match.
const UPGRADE_1 = `
  ALTER TABLE usage ADD COLUMN cache_write_1h INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE usage ADD COLUMN turn INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE buckets ADD COLUMN cache_write_1h INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE buckets ADD COLUMN turns INTEGER NOT NULL DEFAULT 0;
  DELETE FROM usage WHERE source = 'log' AND agent_id = 'claude-code';
  DELETE FROM buckets WHERE source = 'log' AND agent_id = 'claude-code';
  DELETE FROM cursors WHERE agent_id = 'claude-code';
  UPDATE usage SET turn = 1 WHERE key IN (
    SELECT MIN(key) FROM usage WHERE source = 'kettu'
    GROUP BY substr(key, 1, length(key) - length(model))
  );
  ${KETTU_BUCKETS_V3}
`

const CACHE_IN_INPUT = ['pi', 'deepseek', 'cline', 'gemini', 'mistral-vibe', 'qoder', 'qoder-cn']

const UPGRADE_2 = `
  UPDATE usage SET input = input - cache_read - cache_write
  WHERE source = 'kettu'
    AND substr(agent_id, 1, instr(agent_id || '~', '~') - 1)
      IN (${CACHE_IN_INPUT.map((harness) => `'${harness}'`).join(', ')})
    AND cache_read + cache_write > 0 AND input >= cache_read + cache_write;
  ${KETTU_BUCKETS_V3}
`

const UPGRADE_3 = `
  ALTER TABLE usage ADD COLUMN cost REAL;
  CREATE TABLE buckets_v4 (
    quarter     INTEGER NOT NULL,
    source      TEXT NOT NULL,
    agent_id    TEXT NOT NULL,
    model       TEXT NOT NULL,
    project     TEXT NOT NULL,
    reported    INTEGER NOT NULL DEFAULT 0,
    rows        INTEGER NOT NULL,
    input       INTEGER NOT NULL,
    output      INTEGER NOT NULL,
    reasoning   INTEGER NOT NULL,
    cache_read  INTEGER NOT NULL,
    cache_write INTEGER NOT NULL,
    cache_write_1h INTEGER NOT NULL,
    turns       INTEGER NOT NULL,
    cost        REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (quarter, source, agent_id, model, project, reported)
  ) STRICT, WITHOUT ROWID;
  INSERT INTO buckets_v4 (quarter, source, agent_id, model, project, reported, rows, input, output,
    reasoning, cache_read, cache_write, cache_write_1h, turns, cost)
  SELECT quarter, source, agent_id, model, project, 0, rows, input, output,
    reasoning, cache_read, cache_write, cache_write_1h, turns, 0
  FROM buckets;
  DROP TABLE buckets;
  ALTER TABLE buckets_v4 RENAME TO buckets;
`

function upgradeToV5(db: DatabaseSync): void {
  const placeholderRows = db
    .prepare(
      `SELECT key, agent_id, session_id, model, at
       FROM usage
       WHERE source = 'log' AND LOWER(model) LIKE 'model_placeholder_%'`,
    )
    .all() as {
    key?: unknown
    agent_id?: unknown
    session_id?: unknown
    model?: unknown
    at?: unknown
  }[]

  const updateModel = db.prepare('UPDATE usage SET model = ? WHERE key = ?')
  const affectedAgents = new Set<string>()
  const pendingNeighbor: { key: string; agentId: string; sessionId: string; at: number }[] = []

  for (const row of placeholderRows) {
    const key = typeof row.key === 'string' ? row.key : ''
    const agentId = typeof row.agent_id === 'string' ? row.agent_id : ''
    const rawModel = typeof row.model === 'string' ? row.model : ''
    if (!key || !agentId || !isAgyPlaceholderModel(rawModel)) continue
    const resolved = resolveAgyModelName({ model: rawModel })
    if (resolved && !isAgyPlaceholderModel(resolved)) {
      const normalized = normalizeModel(resolved)
      if (normalized && !isAgyPlaceholderModel(normalized)) {
        updateModel.run(normalized, key)
        affectedAgents.add(agentId)
        continue
      }
    }
    const sessionId = typeof row.session_id === 'string' ? row.session_id : ''
    if (sessionId) {
      pendingNeighbor.push({ key, agentId, sessionId, at: num(row.at as SQLOutputValue) })
    }
  }

  if (pendingNeighbor.length > 0) {
    const prevNeighbor = db.prepare(`
      SELECT model FROM usage
      WHERE source = 'log' AND agent_id = ? AND session_id = ?
        AND model != '' AND LOWER(model) NOT LIKE 'model_placeholder_%'
        AND at <= ?
      ORDER BY at DESC, key DESC
      LIMIT 1
    `)
    const nextNeighbor = db.prepare(`
      SELECT model FROM usage
      WHERE source = 'log' AND agent_id = ? AND session_id = ?
        AND model != '' AND LOWER(model) NOT LIKE 'model_placeholder_%'
        AND at > ?
      ORDER BY at ASC, key ASC
      LIMIT 1
    `)
    for (const item of pendingNeighbor) {
      const match =
        (prevNeighbor.get(item.agentId, item.sessionId, item.at) as
          { model?: unknown } | undefined) ??
        (nextNeighbor.get(item.agentId, item.sessionId, item.at) as { model?: unknown } | undefined)
      const model = typeof match?.model === 'string' ? match.model : ''
      if (model && !isAgyPlaceholderModel(model)) {
        updateModel.run(model, item.key)
        affectedAgents.add(item.agentId)
      }
    }
  }

  if (affectedAgents.size > 0) {
    const deleteAgentBuckets = db.prepare(
      "DELETE FROM buckets WHERE source = 'log' AND agent_id = ?",
    )
    const rebuildAgentBuckets = db.prepare(`
      INSERT INTO buckets (quarter, source, agent_id, model, project, reported, rows, input,
        output, reasoning, cache_read, cache_write, cache_write_1h, turns, cost)
      SELECT
        CASE WHEN at >= 0 THEN CAST(at / ${QUARTER_MS} AS INTEGER)
             ELSE CAST((at - ${QUARTER_MS - 1}) / ${QUARTER_MS} AS INTEGER) END,
        source,
        agent_id,
        model,
        COALESCE(project, ''),
        CASE WHEN cost IS NULL THEN 0 ELSE 1 END,
        COUNT(*),
        SUM(input),
        SUM(output),
        COALESCE(SUM(reasoning), 0),
        SUM(cache_read),
        SUM(cache_write),
        SUM(cache_write_1h),
        SUM(turn),
        COALESCE(SUM(cost), 0)
      FROM usage
      WHERE source = 'log' AND agent_id = ?
      GROUP BY
        CASE WHEN at >= 0 THEN CAST(at / ${QUARTER_MS} AS INTEGER)
             ELSE CAST((at - ${QUARTER_MS - 1}) / ${QUARTER_MS} AS INTEGER) END,
        source,
        agent_id,
        model,
        COALESCE(project, ''),
        CASE WHEN cost IS NULL THEN 0 ELSE 1 END
    `)
    for (const agentId of affectedAgents) {
      deleteAgentBuckets.run(agentId)
      rebuildAgentBuckets.run(agentId)
    }
  }

  db.exec("DELETE FROM cursors WHERE agent_id = 'antigravity' OR agent_id LIKE 'antigravity~%'")
}

function upgradeToV6(db: DatabaseSync): void {
  const misattributed = db
    .prepare(
      `SELECT LOWER(k.session_id) AS session_id, MIN(k.agent_id) AS target_agent
       FROM usage k
       WHERE k.source = 'kettu'
         AND k.agent_id LIKE 'antigravity~%'
         AND k.session_id IS NOT NULL
         AND k.session_id != ''
         AND EXISTS (
           SELECT 1 FROM usage l
           WHERE l.source = 'log' AND l.agent_id = 'antigravity' AND LOWER(l.session_id) = LOWER(k.session_id)
         )
       GROUP BY LOWER(k.session_id)
       HAVING COUNT(DISTINCT k.agent_id) = 1`,
    )
    .all() as { session_id?: unknown; target_agent?: unknown }[]

  const affectedAgents = new Set<string>()
  if (misattributed.length > 0) {
    const moveRows = db.prepare(
      "UPDATE usage SET agent_id = ? WHERE source = 'log' AND agent_id = 'antigravity' AND LOWER(session_id) = ?",
    )
    for (const row of misattributed) {
      const sessionId = typeof row.session_id === 'string' ? row.session_id : ''
      const targetAgent = typeof row.target_agent === 'string' ? row.target_agent : ''
      if (!sessionId || !targetAgent) continue
      moveRows.run(targetAgent, sessionId)
      affectedAgents.add('antigravity')
      affectedAgents.add(targetAgent)
    }
  }

  if (affectedAgents.size > 0) {
    const deleteAgentBuckets = db.prepare(
      "DELETE FROM buckets WHERE source = 'log' AND agent_id = ?",
    )
    const rebuildAgentBuckets = db.prepare(`
      INSERT INTO buckets (quarter, source, agent_id, model, project, reported, rows, input,
        output, reasoning, cache_read, cache_write, cache_write_1h, turns, cost)
      SELECT
        CASE WHEN at >= 0 THEN CAST(at / ${QUARTER_MS} AS INTEGER)
             ELSE CAST((at - ${QUARTER_MS - 1}) / ${QUARTER_MS} AS INTEGER) END,
        source,
        agent_id,
        model,
        COALESCE(project, ''),
        CASE WHEN cost IS NULL THEN 0 ELSE 1 END,
        COUNT(*),
        SUM(input),
        SUM(output),
        COALESCE(SUM(reasoning), 0),
        SUM(cache_read),
        SUM(cache_write),
        SUM(cache_write_1h),
        SUM(turn),
        COALESCE(SUM(cost), 0)
      FROM usage
      WHERE source = 'log' AND agent_id = ?
      GROUP BY
        CASE WHEN at >= 0 THEN CAST(at / ${QUARTER_MS} AS INTEGER)
             ELSE CAST((at - ${QUARTER_MS - 1}) / ${QUARTER_MS} AS INTEGER) END,
        source,
        agent_id,
        model,
        COALESCE(project, ''),
        CASE WHEN cost IS NULL THEN 0 ELSE 1 END
    `)
    for (const agentId of affectedAgents) {
      deleteAgentBuckets.run(agentId)
      rebuildAgentBuckets.run(agentId)
    }
  }

  db.exec("DELETE FROM cursors WHERE agent_id = 'antigravity' OR agent_id LIKE 'antigravity~%'")
}

/**
 * Version 7 (shipped briefly in v0.1.57) added gateway_requests, extra columns on usage
 * (provider, response_id, matched_gateway), and provider in buckets' primary key.
 * Version 8 drops gateway tables/rows and restores the clean schema while preserving all
 * kettu/log rows and rebuilding buckets (including rows previously deduped against gateway).
 */
function upgradeToV8(db: DatabaseSync): void {
  const hasTable = (name: string): boolean =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
    undefined
  const hasColumn = (table: string, column: string): boolean =>
    db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .some((info) => info.name === column)

  const needsGatewayCleanup =
    hasTable('gateway_requests') ||
    hasColumn('usage', 'provider') ||
    hasColumn('usage', 'response_id') ||
    hasColumn('usage', 'matched_gateway') ||
    hasColumn('buckets', 'provider')

  if (!needsGatewayCleanup) return

  db.exec(`
    DROP TABLE IF EXISTS gateway_requests;
    DELETE FROM cursors WHERE agent_id = 'gateway' OR id LIKE 'gateway:%';
    CREATE TABLE usage_v8 (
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
      turn        INTEGER NOT NULL,
      cost        REAL
    ) STRICT, WITHOUT ROWID;
    INSERT INTO usage_v8 (key, source, agent_id, session_id, project, model, at, input, output,
      reasoning, cache_read, cache_write, cache_write_1h, turn, cost)
    SELECT key, source, agent_id, session_id, project, model, at, input, output,
      reasoning, cache_read, cache_write, cache_write_1h, turn, cost
    FROM usage
    WHERE source IN ('kettu', 'log');
    DROP TABLE usage;
    ALTER TABLE usage_v8 RENAME TO usage;
    CREATE INDEX usage_by_agent ON usage (source, agent_id);
    CREATE TABLE buckets_v8 (
      quarter     INTEGER NOT NULL,
      source      TEXT NOT NULL,
      agent_id    TEXT NOT NULL,
      model       TEXT NOT NULL,
      project     TEXT NOT NULL,
      reported    INTEGER NOT NULL DEFAULT 0,
      rows        INTEGER NOT NULL,
      input       INTEGER NOT NULL,
      output      INTEGER NOT NULL,
      reasoning   INTEGER NOT NULL,
      cache_read  INTEGER NOT NULL,
      cache_write INTEGER NOT NULL,
      cache_write_1h INTEGER NOT NULL,
      turns       INTEGER NOT NULL,
      cost        REAL NOT NULL DEFAULT 0,
      PRIMARY KEY (quarter, source, agent_id, model, project, reported)
    ) STRICT, WITHOUT ROWID;
    INSERT INTO buckets_v8 (quarter, source, agent_id, model, project, reported, rows, input,
      output, reasoning, cache_read, cache_write, cache_write_1h, turns, cost)
    SELECT
      CASE WHEN at >= 0 THEN CAST(at / ${QUARTER_MS} AS INTEGER)
           ELSE CAST((at - ${QUARTER_MS - 1}) / ${QUARTER_MS} AS INTEGER) END,
      source,
      agent_id,
      model,
      COALESCE(project, ''),
      CASE WHEN cost IS NULL THEN 0 ELSE 1 END,
      COUNT(*),
      SUM(input),
      SUM(output),
      COALESCE(SUM(reasoning), 0),
      SUM(cache_read),
      SUM(cache_write),
      SUM(cache_write_1h),
      SUM(turn),
      COALESCE(SUM(cost), 0)
    FROM usage
    GROUP BY
      CASE WHEN at >= 0 THEN CAST(at / ${QUARTER_MS} AS INTEGER)
           ELSE CAST((at - ${QUARTER_MS - 1}) / ${QUARTER_MS} AS INTEGER) END,
      source,
      agent_id,
      model,
      COALESCE(project, ''),
      CASE WHEN cost IS NULL THEN 0 ELSE 1 END;
    DROP TABLE buckets;
    ALTER TABLE buckets_v8 RENAME TO buckets;
  `)
}

/**
 * Version 9 restores provider attribution (`provider`), upstream `response_id`, deduplication link
 * (`matched_gateway`), rebuilds `buckets` with `provider` in its primary key, and creates
 * `gateway_requests` for per-request gateway analytics and logs (upgrading cleanly from v8).
 */
function upgradeToV9(db: DatabaseSync): void {
  const hasColumn = (table: string, column: string): boolean =>
    db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .some((info) => info.name === column)

  if (!hasColumn('usage', 'provider')) {
    db.exec("ALTER TABLE usage ADD COLUMN provider TEXT NOT NULL DEFAULT ''")
  }
  if (!hasColumn('usage', 'response_id')) {
    db.exec('ALTER TABLE usage ADD COLUMN response_id TEXT')
  }
  if (!hasColumn('usage', 'matched_gateway')) {
    db.exec('ALTER TABLE usage ADD COLUMN matched_gateway TEXT')
  }

  // Backfill response_id for previously imported Claude Code and Codex response-keyed rows.
  db.exec(`
    UPDATE usage SET response_id = substr(key, 8)
    WHERE source = 'log' AND key LIKE 'claude:%' AND length(key) > 7 AND response_id IS NULL;
    UPDATE usage SET response_id = substr(key, 13)
    WHERE source = 'log' AND key LIKE 'codex:usage:%'
      AND length(key) > 12 AND instr(substr(key, 13), ':') = 0 AND response_id IS NULL;
    CREATE INDEX IF NOT EXISTS usage_by_response_id ON usage (response_id) WHERE response_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS usage_by_dedup ON usage (source, agent_id, at) WHERE matched_gateway IS NULL;
  `)

  if (!hasColumn('buckets', 'provider')) {
    db.exec(`
      CREATE TABLE buckets_v7 (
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
      INSERT INTO buckets_v7 (quarter, source, agent_id, provider, model, project, reported, rows,
        input, output, reasoning, cache_read, cache_write, cache_write_1h, turns, cost)
      SELECT quarter, source, agent_id, '', model, project, reported, rows,
        input, output, reasoning, cache_read, cache_write, cache_write_1h, turns, cost
      FROM buckets;
      DROP TABLE buckets;
      ALTER TABLE buckets_v7 RENAME TO buckets;
    `)
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_requests (
      id             TEXT PRIMARY KEY,
      start          INTEGER NOT NULL,
      ttft_ms        INTEGER,
      total_ms       INTEGER,
      queue_ms       INTEGER,
      source_kind    TEXT NOT NULL,
      agent_id       TEXT NOT NULL,
      session_id     TEXT,
      project        TEXT,
      key_id         TEXT,
      key_name       TEXT,
      provider       TEXT NOT NULL,
      protocol       TEXT NOT NULL,
      model          TEXT NOT NULL,
      norm_model     TEXT NOT NULL,
      served_model   TEXT,
      stream         INTEGER,
      max_tokens     INTEGER,
      stop_reason    TEXT,
      status         INTEGER,
      error_kind     TEXT,
      error_text     TEXT,
      response_id    TEXT,
      input          INTEGER NOT NULL,
      output         INTEGER NOT NULL,
      reasoning      INTEGER,
      cache_read     INTEGER NOT NULL,
      cache_write    INTEGER NOT NULL,
      cache_write_1h INTEGER NOT NULL
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS gateway_requests_by_start ON gateway_requests (start DESC);
    CREATE INDEX IF NOT EXISTS gateway_requests_by_provider ON gateway_requests (provider, start DESC);
    CREATE INDEX IF NOT EXISTS gateway_requests_by_error ON gateway_requests (error_kind, start DESC)
      WHERE error_kind IS NOT NULL;
  `)
}

// SQLite's primary result codes, the low byte of node:sqlite's `errcode`.
const SQLITE_CORRUPT = 11
const SQLITE_NOTADB = 26

export type UsageDbStatus = 'ok' | 'created' | 'recovered' | 'newer' | 'unavailable'
export type UsageDbLog = (level: 'info' | 'warn' | 'error', message: string) => void

/** Which source counts for each agent; an agent left out counts nothing. */
export type SourceMap = Partial<Record<AgentId, UsageSource>>

export type DbSummary = Omit<UsageSummary, 'sources' | 'first' | 'agents' | 'projects'> & {
  projects: Omit<UsageSummary['projects'][number], 'scratch'>[]
}

/** Optional drill-down filters applied by `UsageDb.summary`. */
export interface DbSummaryFilter {
  /** Exact model id, or '' for rows without a model. */
  model?: string
  /** Raw `buckets.project` values to include ('' stands for no project). */
  projects?: readonly string[]
  /** Provider id, or '' for subscription / non-provider usage. */
  provider?: string
}

/** What one agent's rows from one source hold, for Settings and the page's first day. */
export interface SourceStats {
  agentId: UsageAgentId
  source: UsageSource
  rows: number
  first: number
  last: number
}

export interface GatewaySummaryParams {
  dayStarts: readonly number[]
  from: number
  to: number
  compareFrom?: number
  compareTo?: number
  miniBarStarts?: readonly number[]
  provider?: string
  sourceKey?: string
}

export interface GatewayRequestsQuery {
  from: number
  to: number
  provider?: string
  sourceKey?: string
  errorsOnly?: boolean
  limit?: number
  beforeStart?: number
  beforeId?: string
}

function resultCode(error: unknown): number | null {
  const errcode = (error as { errcode?: unknown } | null)?.errcode
  return typeof errcode === 'number' ? errcode & 0xff : null
}

const isCorrupt = (error: unknown): boolean => {
  const code = resultCode(error)
  return code === SQLITE_CORRUPT || code === SQLITE_NOTADB
}

type Row = Record<string, SQLOutputValue>

const num = (value: SQLOutputValue | undefined): number => Number(value ?? 0)
const optNum = (value: SQLOutputValue | undefined): number | null =>
  value === null || value === undefined ? null : Number(value)
const optStr = (value: SQLOutputValue | undefined): string | null =>
  value === null || value === undefined ? null : String(value)
const quarterOf = (at: number): number => Math.floor(at / QUARTER_MS)
const QUARTERS_A_DAY = 96

const RAW_SUMS = `
  SUM(b.rows) AS requests,
  SUM(b.turns) AS turns,
  SUM(b.input) AS input,
  SUM(b.output) AS output,
  SUM(b.reasoning) AS reasoning,
  SUM(b.cache_read) AS cache_read,
  SUM(b.cache_write) AS cache_write,
  SUM(b.cache_write_1h) AS cache_write_1h,
  SUM(b.cost) AS reported_cost`

const FILTER_WHERE = `
  WHERE b.quarter >= ? AND b.quarter < ?
    AND (? IS NULL OR b.model = ?)
    AND (? IS NULL OR b.project IN (SELECT value FROM json_each(?)))
    AND (? IS NULL OR b.provider = ?)`

function prepareAll(db: DatabaseSync) {
  const sql = (text: string): StatementSync => db.prepare(text)
  const cursor = sql('SELECT * FROM cursors WHERE id = ?')
  // mtime_ns is past 2^53.
  cursor.setReadBigInts(true)
  return {
    cursor,
    row: sql('SELECT * FROM usage WHERE key = ?'),
    insertRow: sql(`
      INSERT INTO usage (key, source, agent_id, provider, response_id, matched_gateway, session_id,
        project, model, at, input, output, reasoning, cache_read, cache_write, cache_write_1h, turn, cost)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    updateRow: sql(`
      UPDATE usage SET agent_id = ?, provider = ?, response_id = ?, matched_gateway = ?,
        session_id = ?, project = ?, model = ?, at = ?, input = ?, output = ?, reasoning = ?,
        cache_read = ?, cache_write = ?, cache_write_1h = ?, turn = ?, cost = ?
      WHERE key = ?`),
    markMatched: sql('UPDATE usage SET matched_gateway = ? WHERE key = ?'),
    addBucket: sql(`
      INSERT INTO buckets (quarter, source, agent_id, provider, model, project, reported, rows,
        input, output, reasoning, cache_read, cache_write, cache_write_1h, turns, cost)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (quarter, source, agent_id, provider, model, project, reported) DO UPDATE SET
        rows = rows + excluded.rows,
        input = input + excluded.input,
        output = output + excluded.output,
        reasoning = reasoning + excluded.reasoning,
        cache_read = cache_read + excluded.cache_read,
        cache_write = cache_write + excluded.cache_write,
        cache_write_1h = cache_write_1h + excluded.cache_write_1h,
        turns = turns + excluded.turns,
        cost = cost + excluded.cost`),
    dropEmptyBucket: sql(
      `DELETE FROM buckets
      WHERE quarter = ? AND source = ? AND agent_id = ? AND provider = ? AND model = ?
        AND project = ? AND reported = ? AND rows <= 0`,
    ),
    putCursor: sql(`
      INSERT INTO cursors (id, agent_id, size, mtime_ns, offset, tail, state, seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        agent_id = excluded.agent_id,
        size = excluded.size,
        mtime_ns = excluded.mtime_ns,
        offset = excluded.offset,
        tail = excluded.tail,
        state = excluded.state,
        seen_at = excluded.seen_at`),
    // Deduplication queries
    gatewayByResponseId: sql(`
      SELECT u.key, u.agent_id, u.session_id, u.project, u.model, u.at, u.response_id,
        u.input, u.output, u.reasoning, u.cache_read, u.cache_write,
        g.served_model, g.total_ms
      FROM usage u
      LEFT JOIN gateway_requests g ON 'gw:' || g.id = u.key
      WHERE u.source = 'gateway' AND u.response_id = ?`),
    gatewayByAgentWindow: sql(`
      SELECT u.key, u.agent_id, u.session_id, u.project, u.model, u.at, u.response_id,
        u.input, u.output, u.reasoning, u.cache_read, u.cache_write,
        g.served_model, g.total_ms
      FROM usage u
      LEFT JOIN gateway_requests g ON 'gw:' || g.id = u.key
      WHERE u.source = 'gateway' AND u.agent_id = ? AND u.at >= ? AND u.at <= ?`),
    claimedGatewaysInWindow: sql(`
      SELECT matched_gateway FROM usage
      WHERE source = ? AND matched_gateway IS NOT NULL AND at >= ? AND at <= ?`),
    unmatchedByResponseId: sql(`
      SELECT * FROM usage
      WHERE source = ? AND matched_gateway IS NULL AND response_id = ?`),
    unmatchedByAgentWindow: sql(`
      SELECT * FROM usage
      WHERE source = ? AND matched_gateway IS NULL AND agent_id = ? AND at >= ? AND at <= ?`),
    hasKettuSessionLink: sql(`
      SELECT 1 FROM usage
      WHERE key >= ? AND key < ? AND +source = 'kettu' AND session_id IS NOT NULL AND session_id != ''
      LIMIT 1`),
    matchesKettuSessionLink: sql(`
      SELECT 1 FROM usage
      WHERE key >= ? AND key < ? AND +source = 'kettu' AND session_id = ?
      LIMIT 1`),
    // Gateway request storage and analytics
    hasGatewayRequest: sql('SELECT id FROM gateway_requests WHERE id = ?'),
    upsertGatewayRequest: sql(`
      INSERT INTO gateway_requests (
        id, start, ttft_ms, total_ms, queue_ms, source_kind, agent_id, session_id, project,
        key_id, key_name, provider, protocol, model, norm_model, served_model, stream, max_tokens,
        stop_reason, status, error_kind, error_text, response_id, input, output, reasoning,
        cache_read, cache_write, cache_write_1h
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        start = excluded.start,
        ttft_ms = excluded.ttft_ms,
        total_ms = excluded.total_ms,
        queue_ms = excluded.queue_ms,
        source_kind = excluded.source_kind,
        agent_id = excluded.agent_id,
        session_id = excluded.session_id,
        project = excluded.project,
        key_id = excluded.key_id,
        key_name = COALESCE(excluded.key_name, gateway_requests.key_name),
        provider = excluded.provider,
        protocol = excluded.protocol,
        model = excluded.model,
        norm_model = excluded.norm_model,
        served_model = excluded.served_model,
        stream = excluded.stream,
        max_tokens = excluded.max_tokens,
        stop_reason = excluded.stop_reason,
        status = excluded.status,
        error_kind = excluded.error_kind,
        error_text = excluded.error_text,
        response_id = excluded.response_id,
        input = excluded.input,
        output = excluded.output,
        reasoning = excluded.reasoning,
        cache_read = excluded.cache_read,
        cache_write = excluded.cache_write,
        cache_write_1h = excluded.cache_write_1h`),
    pruneGatewayRequests: sql('DELETE FROM gateway_requests WHERE start < ?'),
    gatewayAnyTraffic: sql(`
      SELECT 1 AS has_traffic
      WHERE EXISTS (SELECT 1 FROM gateway_requests)
         OR EXISTS (SELECT 1 FROM buckets WHERE source = 'gateway')`),
    gatewayFirstDetail: sql('SELECT MIN(start) AS first FROM gateway_requests'),
    gatewayFirstBucket: sql("SELECT MIN(quarter) AS first FROM buckets WHERE source = 'gateway'"),
    distinctProviders: sql(`
      SELECT DISTINCT provider FROM buckets WHERE provider != ''
      UNION
      SELECT DISTINCT provider FROM gateway_requests WHERE provider != ''`),
    gatewayDistinctSources: sql(`
      SELECT source_kind, agent_id, key_id,
        MAX(key_name) AS key_name,
        COUNT(DISTINCT session_id) AS sessions
      FROM gateway_requests
      GROUP BY source_kind, agent_id, key_id`),
    gatewayRangeRows: sql(`
      SELECT * FROM gateway_requests
      WHERE start >= ? AND start < ?
        AND (? IS NULL OR provider = ?)
        AND (? IS NULL OR (source_kind = 'session' AND agent_id = ?) OR (source_kind = 'key' AND key_id = ?))`),
    gatewayLegacyBuckets: sql(`
      SELECT quarter, agent_id, provider, model,
        SUM(rows) AS rows, SUM(input) AS input, SUM(output) AS output,
        SUM(reasoning) AS reasoning, SUM(cache_read) AS cache_read,
        SUM(cache_write) AS cache_write, SUM(cache_write_1h) AS cache_write_1h
      FROM buckets
      WHERE source = 'gateway' AND quarter >= ? AND quarter < ?
        AND (? IS NULL OR provider = ?)
        AND (? IS NULL OR (? = 'session' AND agent_id = ?) OR (? = 'key' AND agent_id = ''))
      GROUP BY quarter, agent_id, provider, model`),
    gatewayRequestsPage: sql(`
      SELECT * FROM gateway_requests
      WHERE start >= ? AND start < ?
        AND (? IS NULL OR provider = ?)
        AND (? IS NULL OR (source_kind = 'session' AND agent_id = ?) OR (source_kind = 'key' AND key_id = ?))
        AND (? = 0 OR error_kind IS NOT NULL OR (status IS NOT NULL AND status >= 400))
        AND (? IS NULL OR start < ? OR (start = ? AND id < ?))
      ORDER BY start DESC, id DESC
      LIMIT ?`),
    gatewayRequestsCount: sql(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN error_kind IS NOT NULL OR (status IS NOT NULL AND status >= 400) THEN 1 ELSE 0 END) AS errors
      FROM gateway_requests
      WHERE start >= ? AND start < ?
        AND (? IS NULL OR provider = ?)
        AND (? IS NULL OR (source_kind = 'session' AND agent_id = ?) OR (source_kind = 'key' AND key_id = ?))`),
    gatewayErrorKinds: sql(`
      SELECT COALESCE(error_kind, 'upstream') AS kind, COUNT(*) AS cnt
      FROM gateway_requests
      WHERE start >= ? AND start < ?
        AND (? IS NULL OR provider = ?)
        AND (? IS NULL OR (source_kind = 'session' AND agent_id = ?) OR (source_kind = 'key' AND key_id = ?))
        AND (error_kind IS NOT NULL OR (status IS NOT NULL AND status >= 400))
      GROUP BY COALESCE(error_kind, 'upstream')`),
    gatewayRetryNeighbors: sql(`
      SELECT * FROM gateway_requests
      WHERE start >= ? AND start <= ?`),
    providerBuckets: sql(`
      SELECT b.provider, b.model, b.reported, ${RAW_SUMS}
      FROM buckets b
      WHERE b.source = 'gateway' AND b.provider != '' AND b.quarter >= ? AND b.quarter < ?
      GROUP BY b.provider, b.model, b.reported`),
    // Main usage summary queries
    dayBuckets: sql(`
      SELECT b.quarter, b.agent_id, b.source, b.provider, b.model, b.reported, ${RAW_SUMS}
      FROM buckets b
      WHERE b.quarter >= ? AND b.quarter < ?
      GROUP BY b.quarter, b.agent_id, b.source, b.provider, b.model, b.reported`),
    filteredDayBuckets: sql(`
      SELECT b.quarter, b.agent_id, b.source, b.provider, b.model, b.reported, ${RAW_SUMS}
      FROM buckets b
      ${FILTER_WHERE}
      GROUP BY b.quarter, b.agent_id, b.source, b.provider, b.model, b.reported`),
    clockBuckets: sql(`
      SELECT ((b.quarter + CAST(? AS INTEGER)) % ${QUARTERS_A_DAY}) / 4 AS hour,
        b.agent_id, b.source, b.provider, b.model, b.reported, ${RAW_SUMS}
      FROM buckets b
      WHERE b.quarter >= ? AND b.quarter < ?
      GROUP BY hour, b.agent_id, b.source, b.provider, b.model, b.reported`),
    filteredClockBuckets: sql(`
      SELECT ((b.quarter + CAST(? AS INTEGER)) % ${QUARTERS_A_DAY}) / 4 AS hour,
        b.agent_id, b.source, b.provider, b.model, b.reported, ${RAW_SUMS}
      FROM buckets b
      ${FILTER_WHERE}
      GROUP BY hour, b.agent_id, b.source, b.provider, b.model, b.reported`),
    modelBuckets: sql(`
      SELECT b.agent_id, b.source, b.provider, b.model, b.reported, ${RAW_SUMS}
      FROM buckets b
      WHERE b.quarter >= ? AND b.quarter < ?
      GROUP BY b.agent_id, b.source, b.provider, b.model, b.reported`),
    filteredModelBuckets: sql(`
      SELECT b.agent_id, b.source, b.provider, b.model, b.reported, ${RAW_SUMS}
      FROM buckets b
      ${FILTER_WHERE}
      GROUP BY b.agent_id, b.source, b.provider, b.model, b.reported`),
    projectBuckets: sql(`
      SELECT b.agent_id, b.source, b.provider, b.project, b.model, b.reported, ${RAW_SUMS}
      FROM buckets b
      WHERE b.quarter >= ? AND b.quarter < ?
      GROUP BY b.agent_id, b.source, b.provider, b.project, b.model, b.reported`),
    filteredProjectBuckets: sql(`
      SELECT b.agent_id, b.source, b.provider, b.project, b.model, b.reported, ${RAW_SUMS}
      FROM buckets b
      ${FILTER_WHERE}
      GROUP BY b.agent_id, b.source, b.provider, b.project, b.model, b.reported`),
    distinctProjects: sql('SELECT DISTINCT project FROM buckets'),
    totals: sql(`
      SELECT b.agent_id, b.source, b.provider, b.model, b.reported, ${RAW_SUMS}
      FROM buckets b
      WHERE b.quarter >= ? AND b.quarter < ?
      GROUP BY b.agent_id, b.source, b.provider, b.model, b.reported`),
    stats: sql(`
      SELECT agent_id, source, SUM(rows) AS rows, MIN(quarter) AS first, MAX(quarter) AS last
      FROM buckets GROUP BY agent_id, source`),
    sessionKettuRows: sql(`
      SELECT key, model, input, output, reasoning, cache_read, cache_write, cache_write_1h, cost
      FROM usage
      WHERE key >= ? AND key < ? AND +source = 'kettu'`),
    sessionKettuRowsByTurns: sql(`
      SELECT u.key, u.model, u.input, u.output, u.reasoning, u.cache_read, u.cache_write, u.cache_write_1h, u.cost
      FROM json_each(?) AS t
      CROSS JOIN usage AS u
      WHERE u.key >= ? || t.value || ':'
        AND u.key < ? || t.value || ';'
        AND +u.source = 'kettu'
        AND length(u.key) > length(?) + length(u.model) + 1
        AND substr(u.key, length(u.key) - length(u.model)) = ':' || u.model
        AND substr(u.key, length(?) + 1, length(u.key) - length(?) - length(u.model) - 1) = t.value`),
    deleteRows: sql('DELETE FROM usage WHERE source = ? AND agent_id = ?'),
    deleteRowsLike: sql('DELETE FROM usage WHERE source = ? AND agent_id LIKE ?'),
    deleteBuckets: sql('DELETE FROM buckets WHERE source = ? AND agent_id = ?'),
    deleteBucketsLike: sql('DELETE FROM buckets WHERE source = ? AND agent_id LIKE ?'),
    deleteCursors: sql('DELETE FROM cursors WHERE agent_id = ?'),
    deleteCursorsLike: sql('DELETE FROM cursors WHERE agent_id LIKE ?'),
    deleteSourceRows: sql('DELETE FROM usage WHERE source = ?'),
    deleteSourceBuckets: sql('DELETE FROM buckets WHERE source = ?'),
  }
}

type Statements = ReturnType<typeof prepareAll>

export class UsageDb {
  private db: DatabaseSync | null = null
  private sql: Statements | null = null
  private providerPricing = new Map<string, ProviderPricingInfo>()
  status: UsageDbStatus = 'ok'

  private constructor(
    private readonly file: string,
    private readonly log: UsageDbLog,
    private readonly now: () => number,
  ) {}

  /** Opens the file, creating it, or moving a damaged one aside and starting empty. */
  static open(file: string, log: UsageDbLog, now: () => number = Date.now): UsageDb {
    const store = new UsageDb(file, log, now)
    mkdirSync(path.dirname(file), { recursive: true })
    try {
      store.connect()
    } catch (error) {
      if (!isCorrupt(error)) throw error
      store.recover(error)
    }
    return store
  }

  get open(): boolean {
    return this.db !== null
  }

  /** Replaces the in-memory provider pricing table used for cost estimation. */
  setProviderPricing(providers: readonly ProviderPricingInfo[]): void {
    this.providerPricing = new Map(providers.map((item) => [item.id, item]))
  }

  private connect(): void {
    const db = new DatabaseSync(this.file)
    try {
      const version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
      if (version > SCHEMA_VERSION) {
        db.close()
        this.status = 'newer'
        this.log(
          'warn',
          `${path.basename(this.file)} has schema version ${version}, newer than this app understands (${SCHEMA_VERSION}); usage is neither read nor written this run`,
        )
        return
      }
      if (version === 0) {
        db.exec('PRAGMA auto_vacuum = INCREMENTAL')
        db.exec('PRAGMA journal_mode = WAL')
        db.exec(`BEGIN; ${SCHEMA} PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT;`)
        if (this.status === 'ok') this.status = 'created'
      } else if (version < SCHEMA_VERSION) {
        this.upgrade(db, version)
      }
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;')
      this.sql = prepareAll(db)
      this.db = db
    } catch (error) {
      try {
        db.close()
      } catch {
        // Closing a handle that failed to read anything can fail too; the first error matters.
      }
      throw error
    }
  }

  /** Brings an older file to `SCHEMA_VERSION` in one transaction. */
  private upgrade(db: DatabaseSync, from: number): void {
    const hasColumn = (table: string, column: string): boolean =>
      db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .some((info) => info.name === column)
    transaction(db, () => {
      if (from === 1) db.exec(UPGRADE_1)
      if (from <= 2) db.exec(UPGRADE_2)
      if (from <= 3 && !hasColumn('usage', 'cost')) db.exec(UPGRADE_3)
      if (from <= 4) upgradeToV5(db)
      if (from <= 5) upgradeToV6(db)
      if (from <= 7) upgradeToV8(db)
      if (from <= 8) upgradeToV9(db)
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    })
  }

  private recover(error: unknown): void {
    try {
      this.close(false)
    } catch {
      // A damaged file may refuse to close cleanly; it is moved aside either way.
    }
    const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-')
    const target = `${this.file}.corrupt-${stamp}`
    for (const suffix of ['', '-wal', '-shm']) {
      if (existsSync(this.file + suffix)) renameSync(this.file + suffix, target + suffix)
    }
    this.log(
      'error',
      `${path.basename(this.file)} is damaged (${(error as Error).message}); it was moved to ${path.basename(target)} and usage starts empty`,
    )
    this.status = 'recovered'
    this.connect()
  }

  private guard<T>(run: (sql: Statements, db: DatabaseSync) => T, fallback: T): T {
    const { sql, db } = this
    if (!sql || !db) return fallback
    try {
      return run(sql, db)
    } catch (error) {
      if (isCorrupt(error)) this.recover(error)
      throw error
    }
  }

  private transaction(db: DatabaseSync, run: () => void): void {
    transaction(db, run)
  }

  private bucket(sql: Statements, row: UsageRow, sign: 1 | -1): void {
    const quarter = quarterOf(row.at)
    const provider = row.provider ?? ''
    const project = row.project ?? ''
    const cost = rowCost(row.cost)
    const reported = cost === null ? 0 : 1
    sql.addBucket.run(
      quarter,
      row.source,
      row.agentId,
      provider,
      row.model,
      project,
      reported,
      sign,
      sign * row.input,
      sign * row.output,
      sign * (row.reasoning ?? 0),
      sign * row.cacheRead,
      sign * row.cacheWrite,
      sign * row.cacheWrite1h,
      sign * row.turn,
      sign * (cost ?? 0),
    )
    if (sign < 0) {
      sql.dropEmptyBucket.run(
        quarter,
        row.source,
        row.agentId,
        provider,
        row.model,
        project,
        reported,
      )
    }
  }

  private sessionLinks(sql: Statements): SessionLinkLookup {
    return {
      areSessionsLinked: (gatewaySessionId: string, logSessionId: string): boolean => {
        const from = `ob:${gatewaySessionId}:`
        const to = `ob:${gatewaySessionId};`
        return sql.matchesKettuSessionLink.get(from, to, logSessionId) !== undefined
      },
      hasSessionLink: (gatewaySessionId: string): boolean => {
        const from = `ob:${gatewaySessionId}:`
        const to = `ob:${gatewaySessionId};`
        return sql.hasKettuSessionLink.get(from, to) !== undefined
      },
    }
  }

  private claimedGatewayKeys(
    sql: Statements,
    source: 'log' | 'kettu',
    fromAt: number,
    toAt: number,
  ): Set<string> {
    const claimed = new Set<string>()
    for (const row of sql.claimedGatewaysInWindow.all(source, fromAt, toAt)) {
      const value = optStr(row.matched_gateway)
      if (!value) continue
      for (const part of value.split(',')) {
        if (part) claimed.add(part)
      }
    }
    return claimed
  }

  private findGatewayCandidatesForLog(sql: Statements, row: UsageRow): GatewayMatchCandidate[] {
    const byKey = new Map<string, GatewayMatchCandidate>()
    const respId = normalizeResponseId(row.responseId)
    if (respId) {
      for (const raw of sql.gatewayByResponseId.all(respId)) {
        const candidate = toGatewayCandidate(raw)
        byKey.set(candidate.key, candidate)
      }
    }
    if (row.agentId) {
      for (const raw of sql.gatewayByAgentWindow.all(
        row.agentId,
        row.at - FALLBACK_WINDOW_MS - 300_000,
        row.at + FALLBACK_WINDOW_MS,
      )) {
        const candidate = toGatewayCandidate(raw)
        if (!byKey.has(candidate.key)) byKey.set(candidate.key, candidate)
      }
    }
    if (byKey.size === 0) return []
    const claimed = this.claimedGatewayKeys(
      sql,
      'log',
      row.at - FALLBACK_WINDOW_MS - 300_000,
      row.at + FALLBACK_WINDOW_MS + 300_000,
    )
    return [...byKey.values()].filter((c) => !claimed.has(c.key))
  }

  private findGatewayCandidatesForKettu(sql: Statements, row: UsageRow): GatewayMatchCandidate[] {
    if (!row.agentId) return []
    const byKey = new Map<string, GatewayMatchCandidate>()
    const respId = normalizeResponseId(row.responseId)
    if (respId) {
      for (const raw of sql.gatewayByResponseId.all(respId)) {
        const candidate = toGatewayCandidate(raw)
        byKey.set(candidate.key, candidate)
      }
    }
    for (const raw of sql.gatewayByAgentWindow.all(
      row.agentId,
      row.at - TURN_AGG_WINDOW_MS,
      row.at + TURN_END_SLACK_MS,
    )) {
      const candidate = toGatewayCandidate(raw)
      if (!byKey.has(candidate.key)) byKey.set(candidate.key, candidate)
    }
    if (byKey.size === 0) return []
    const claimed = this.claimedGatewayKeys(
      sql,
      'kettu',
      row.at - TURN_AGG_WINDOW_MS - 60_000,
      row.at + TURN_AGG_WINDOW_MS + 60_000,
    )
    return [...byKey.values()].filter((c) => !claimed.has(c.key))
  }

  private matchIncomingNonGateway(sql: Statements, row: UsageRow): string | null {
    if (row.source === 'log') {
      const candidates = this.findGatewayCandidatesForLog(sql, row)
      return matchLogToGateway(row, candidates, this.sessionLinks(sql))
    }
    if (row.source === 'kettu') {
      const candidates = this.findGatewayCandidatesForKettu(sql, row)
      const matched = matchKettuToGateways(row, candidates)
      return matched ? matched.join(',') : null
    }
    return null
  }

  /**
   * Re-evaluates existing unmatched `log` and `kettu` rows after a new `gateway` row is inserted,
   * removing superseded rows from their source buckets so each request counts once.
   */
  private reconcileAfterGatewayInsert(sql: Statements, gwRow: UsageRow, gwEndAt: number): void {
    const respId = normalizeResponseId(gwRow.responseId)
    const links = this.sessionLinks(sql)

    // 1. Reconcile unmatched log rows.
    const logCandidates = new Map<string, UsageRow>()
    if (respId) {
      for (const raw of sql.unmatchedByResponseId.all('log', respId)) {
        const logRow = fromRow(raw)
        logCandidates.set(logRow.key, logRow)
      }
    }
    if (gwRow.agentId) {
      for (const raw of sql.unmatchedByAgentWindow.all(
        'log',
        gwRow.agentId,
        gwRow.at - FALLBACK_WINDOW_MS,
        gwEndAt + FALLBACK_WINDOW_MS,
      )) {
        const logRow = fromRow(raw)
        if (!logCandidates.has(logRow.key)) logCandidates.set(logRow.key, logRow)
      }
    }
    for (const logRow of logCandidates.values()) {
      const gwOptions = this.findGatewayCandidatesForLog(sql, logRow)
      const matchedKey = matchLogToGateway(logRow, gwOptions, links)
      if (matchedKey === gwRow.key) {
        sql.markMatched.run(matchedKey, logRow.key)
        this.bucket(sql, logRow, -1)
        break
      }
    }

    // 2. Reconcile unmatched Kettu turn rows (single-request or multi-request turns).
    if (!gwRow.agentId) return
    const kettuCandidates = new Map<string, UsageRow>()
    if (respId) {
      for (const raw of sql.unmatchedByResponseId.all('kettu', respId)) {
        const kRow = fromRow(raw)
        kettuCandidates.set(kRow.key, kRow)
      }
    }
    for (const raw of sql.unmatchedByAgentWindow.all(
      'kettu',
      gwRow.agentId,
      gwRow.at - TURN_END_SLACK_MS,
      gwEndAt + TURN_AGG_WINDOW_MS,
    )) {
      const kRow = fromRow(raw)
      if (!kettuCandidates.has(kRow.key)) kettuCandidates.set(kRow.key, kRow)
    }
    for (const kRow of kettuCandidates.values()) {
      const gwOptions = this.findGatewayCandidatesForKettu(sql, kRow)
      const matchedKeys = matchKettuToGateways(kRow, gwOptions)
      if (matchedKeys && matchedKeys.includes(gwRow.key)) {
        sql.markMatched.run(matchedKeys.join(','), kRow.key)
        this.bucket(sql, kRow, -1)
        break
      }
    }
  }

  /**
   * Stores rows, adding each new one to its bucket and moving a grown one by the difference,
   * and the cursor they were read up to, in one transaction. Returns how many rows changed.
   */
  write(rows: readonly UsageRow[], cursor: FileCursor | null = null): number {
    return this.guard((sql, db) => {
      let changed = 0
      this.transaction(db, () => {
        for (const row of rows) {
          const cost = rowCost(row.cost)
          const provider = row.provider ?? ''
          const responseId = normalizeResponseId(row.responseId)
          const stored = sql.row.get(row.key)
          if (!stored) {
            const nextRow: UsageRow = { ...row, provider, responseId, cost }
            const matchedGateway =
              nextRow.source === 'gateway' ? null : this.matchIncomingNonGateway(sql, nextRow)
            sql.insertRow.run(
              nextRow.key,
              nextRow.source,
              nextRow.agentId,
              provider,
              responseId,
              matchedGateway,
              nextRow.sessionId,
              nextRow.project,
              nextRow.model,
              nextRow.at,
              nextRow.input,
              nextRow.output,
              nextRow.reasoning,
              nextRow.cacheRead,
              nextRow.cacheWrite,
              nextRow.cacheWrite1h,
              nextRow.turn,
              cost,
            )
            if (!matchedGateway) this.bucket(sql, nextRow, 1)
            changed++
            continue
          }
          const previous = fromRow(stored)
          const nextRow: UsageRow = {
            ...row,
            provider: provider || previous.provider || '',
            responseId: responseId ?? previous.responseId ?? null,
            cost,
          }
          const nextAgentId =
            previous.source === 'log' && nextRow.source === 'log' ? row.agentId : previous.agentId
          const agentChanged = nextAgentId !== previous.agentId
          if (!agentChanged && !keepsNewer(previous, nextRow)) continue

          const updated: UsageRow = {
            ...nextRow,
            source: previous.source,
            agentId: nextAgentId,
          }
          const matchedGateway =
            previous.matchedGateway ??
            (updated.source === 'gateway' ? null : this.matchIncomingNonGateway(sql, updated))

          sql.updateRow.run(
            updated.agentId,
            updated.provider ?? '',
            updated.responseId ?? null,
            matchedGateway,
            updated.sessionId,
            updated.project,
            updated.model,
            updated.at,
            updated.input,
            updated.output,
            updated.reasoning,
            updated.cacheRead,
            updated.cacheWrite,
            updated.cacheWrite1h,
            updated.turn,
            cost,
            updated.key,
          )
          if (!previous.matchedGateway) this.bucket(sql, previous, -1)
          if (!matchedGateway) this.bucket(sql, updated, 1)
          changed++
        }
        if (cursor) {
          sql.putCursor.run(
            cursor.id,
            cursor.agentId,
            cursor.size,
            cursor.mtimeNs,
            cursor.offset,
            cursor.tail,
            cursor.state,
            this.now(),
          )
        }
      })
      return changed
    }, 0)
  }

  /**
   * Stores local gateway request records into `gateway_requests`, counts non-error requests into
   * `usage` + `buckets` under `source = 'gateway'` with `provider`, deduplicates against existing
   * `log` / `kettu` rows, and commits the optional file cursor in one transaction.
   */
  writeGateway(records: readonly GatewayRequestRecord[], cursor: FileCursor | null = null): number {
    return this.guard((sql, db) => {
      let changed = 0
      this.transaction(db, () => {
        for (const rec of records) {
          const existed = sql.hasGatewayRequest.get(rec.id) !== undefined
          const sourceKind = rec.source.kind
          const agentId: UsageAgentId =
            rec.source.kind === 'session' ? (rec.source.agent as UsageAgentId) : ''
          const sessionId = rec.source.kind === 'session' ? rec.source.session : null
          const project =
            rec.source.kind === 'session' && rec.source.project ? rec.source.project : null
          const keyId = rec.source.kind === 'key' ? rec.source.key : null
          const keyName: string | null = null
          const normModel = normalizeModel(rec.served_model || rec.model)
          const responseId = normalizeResponseId(rec.response_id)
          const input = rec.input
          const output = rec.output
          const reasoning = rec.reasoning > 0 ? rec.reasoning : null
          const cacheRead = rec.cache_read
          const cacheWrite = rec.cache_write
          const cacheWrite1h = 0

          sql.upsertGatewayRequest.run(
            rec.id,
            rec.start,
            rec.ttft_ms,
            rec.total_ms,
            null,
            sourceKind,
            agentId,
            sessionId,
            project,
            keyId,
            keyName,
            rec.provider,
            rec.protocol,
            rec.model,
            normModel,
            rec.served_model,
            rec.stream === undefined ? null : rec.stream ? 1 : 0,
            rec.max_tokens ?? null,
            rec.stop_reason ?? null,
            rec.status,
            rec.error_kind,
            rec.error_text,
            responseId,
            input,
            output,
            reasoning,
            cacheRead,
            cacheWrite,
            cacheWrite1h,
          )
          if (!existed) changed++

          // Failed gateway requests stay in `gateway_requests` for error stats and logs only.
          const failed = isGatewayError({ status: rec.status, errorKind: rec.error_kind })
          if (failed) continue

          const usageKey = `gw:${rec.id}`
          const gwRow: UsageRow = {
            key: usageKey,
            source: 'gateway',
            agentId,
            provider: rec.provider,
            responseId,
            matchedGateway: null,
            sessionId: sourceKind === 'session' ? sessionId : keyId,
            project,
            model: normModel,
            at: rec.start,
            input,
            output,
            reasoning,
            cacheRead,
            cacheWrite,
            cacheWrite1h,
            turn: 0,
            cost: null,
          }
          const storedUsage = sql.row.get(usageKey)
          if (!storedUsage) {
            sql.insertRow.run(
              gwRow.key,
              gwRow.source,
              gwRow.agentId,
              gwRow.provider ?? '',
              gwRow.responseId ?? null,
              null,
              gwRow.sessionId,
              gwRow.project,
              gwRow.model,
              gwRow.at,
              gwRow.input,
              gwRow.output,
              gwRow.reasoning,
              gwRow.cacheRead,
              gwRow.cacheWrite,
              gwRow.cacheWrite1h,
              0,
              null,
            )
            this.bucket(sql, gwRow, 1)
            const gwEndAt = rec.start + (rec.total_ms ?? 0)
            this.reconcileAfterGatewayInsert(sql, gwRow, gwEndAt)
            if (existed) changed++
          } else {
            const prev = fromRow(storedUsage)
            if (keepsNewer(prev, gwRow)) {
              sql.updateRow.run(
                gwRow.agentId,
                gwRow.provider ?? '',
                gwRow.responseId ?? null,
                null,
                gwRow.sessionId,
                gwRow.project,
                gwRow.model,
                gwRow.at,
                gwRow.input,
                gwRow.output,
                gwRow.reasoning,
                gwRow.cacheRead,
                gwRow.cacheWrite,
                gwRow.cacheWrite1h,
                0,
                null,
                gwRow.key,
              )
              this.bucket(sql, prev, -1)
              this.bucket(sql, gwRow, 1)
              changed++
            }
          }
        }
        if (cursor) {
          sql.putCursor.run(
            cursor.id,
            cursor.agentId,
            cursor.size,
            cursor.mtimeNs,
            cursor.offset,
            cursor.tail,
            cursor.state,
            this.now(),
          )
        }
      })
      return changed
    }, 0)
  }

  /** Drops per-request gateway details older than the 90-day retention window; buckets remain. */
  pruneGatewayRequests(beforeMs = this.now() - GATEWAY_RETENTION_MS): number {
    return this.guard((sql) => Number(sql.pruneGatewayRequests.run(beforeMs).changes ?? 0), 0)
  }

  cursor(id: string): FileCursor | null {
    return this.guard((sql) => {
      const row = sql.cursor.get(id)
      if (!row) return null
      return {
        id: String(row.id),
        agentId: String(row.agent_id) as AgentId | 'gateway',
        size: num(row.size),
        mtimeNs: BigInt(row.mtime_ns as bigint),
        offset: num(row.offset),
        tail: row.tail === null ? null : num(row.tail),
        state: row.state === null ? null : String(row.state),
      }
    }, null)
  }

  projects(): string[] {
    return this.guard((sql) => sql.distinctProjects.all().map((row) => String(row.project)), [])
  }

  providers(): string[] {
    return this.guard(
      (sql) =>
        sql.distinctProviders
          .all()
          .map((row) => String(row.provider))
          .filter(Boolean)
          .sort(),
      [],
    )
  }

  hasGatewayTraffic(): boolean {
    return this.guard((sql) => sql.gatewayAnyTraffic.get() !== undefined, false)
  }

  /** Computes priced `TokenParts` for one aggregated bucket row. */
  private bucketRowToParts(row: Row, unpricedByProvider?: Record<string, number>): TokenParts {
    const input = num(row.input)
    const output = num(row.output)
    const reasoning = num(row.reasoning)
    const cacheRead = num(row.cache_read)
    const cacheWrite = num(row.cache_write)
    const cacheWrite1h = num(row.cache_write_1h)
    const requests = num(row.requests)
    const turns = num(row.turns)
    const totalTokens = input + output + reasoning + cacheRead + cacheWrite
    const provider = String(row.provider ?? '')
    const model = String(row.model ?? '')
    const source = String(row.source ?? '') as UsageSource
    const reported = num(row.reported) === 1

    const costs: CurrencyAmounts = {}
    const gatewayCosts: CurrencyAmounts = {}
    const subscriptionCosts: CurrencyAmounts = {}
    const cacheSavedByCurrency: CurrencyAmounts = {}

    let usdCost: number | null = null
    let unpricedTokens = 0
    let usdCacheSaved = 0

    const resolved = resolveModelPricing(model, provider, this.providerPricing)

    if (reported) {
      const rep = num(row.reported_cost)
      usdCost = rep
      costs.USD = rep
      if (source === 'gateway') gatewayCosts.USD = rep
      else subscriptionCosts.USD = rep
      if (resolved) {
        const { cacheSaved } = computeTokenCost(
          { input, output, reasoning, cacheRead, cacheWrite, cacheWrite1h },
          resolved.price,
        )
        if (cacheSaved > 0) {
          cacheSavedByCurrency[resolved.currency] = cacheSaved
          if (resolved.currency === 'USD') usdCacheSaved = cacheSaved
        }
      }
    } else if (resolved) {
      const { cost, cacheSaved } = computeTokenCost(
        { input, output, reasoning, cacheRead, cacheWrite, cacheWrite1h },
        resolved.price,
      )
      costs[resolved.currency] = cost
      if (source === 'gateway') gatewayCosts[resolved.currency] = cost
      else subscriptionCosts[resolved.currency] = cost
      if (resolved.currency === 'USD') {
        usdCost = cost
        usdCacheSaved = cacheSaved
      }
      if (cacheSaved > 0) {
        cacheSavedByCurrency[resolved.currency] = cacheSaved
      }
    } else {
      unpricedTokens = totalTokens
      if (unpricedByProvider && totalTokens > 0) {
        unpricedByProvider[provider] = (unpricedByProvider[provider] ?? 0) + totalTokens
      }
    }

    return {
      input,
      output,
      reasoning,
      cacheRead,
      cacheWrite,
      requests,
      turns,
      cost: usdCost,
      ...(Object.keys(costs).length > 0 ? { costs } : {}),
      ...(Object.keys(gatewayCosts).length > 0 ? { gatewayCosts } : {}),
      ...(Object.keys(subscriptionCosts).length > 0 ? { subscriptionCosts } : {}),
      unpricedTokens,
      cacheSaved: usdCacheSaved,
      ...(Object.keys(cacheSavedByCurrency).length > 0 ? { cacheSavedByCurrency } : {}),
    }
  }

  summary(
    dayStarts: readonly number[],
    from: number,
    to: number,
    sources: SourceMap,
    clock?: ClockRequest,
    filter?: DbSummaryFilter,
    scope: UsageScope = 'computer',
  ): DbSummary {
    return this.guard(
      (sql) => {
        const providers = this.providers()
        const hasGatewayTraffic = this.hasGatewayTraffic()
        if (filter?.projects !== undefined && filter.projects.length === 0) {
          return {
            days: [],
            clock: [],
            models: [],
            projects: [],
            providers,
            hasGatewayTraffic,
            pricesAsOf: PRICES.asOf,
          }
        }
        const filtered =
          filter !== undefined &&
          (filter.model !== undefined ||
            filter.projects !== undefined ||
            filter.provider !== undefined)
        const modelParam = filter?.model ?? null
        const projectsFlag = filter?.projects !== undefined ? 1 : null
        const projectsJson = filter?.projects !== undefined ? JSON.stringify(filter.projects) : null
        const providerParam = filter?.provider ?? null

        const queryDays = (a: number, b: number) =>
          filtered
            ? sql.filteredDayBuckets.all(
                a,
                b,
                modelParam,
                modelParam,
                projectsFlag,
                projectsJson,
                providerParam,
                providerParam,
              )
            : sql.dayBuckets.all(a, b)
        const queryModels = (a: number, b: number) =>
          filtered
            ? sql.filteredModelBuckets.all(
                a,
                b,
                modelParam,
                modelParam,
                projectsFlag,
                projectsJson,
                providerParam,
                providerParam,
              )
            : sql.modelBuckets.all(a, b)
        const queryProjects = (a: number, b: number) =>
          filtered
            ? sql.filteredProjectBuckets.all(
                a,
                b,
                modelParam,
                modelParam,
                projectsFlag,
                projectsJson,
                providerParam,
                providerParam,
              )
            : sql.projectBuckets.all(a, b)
        const queryClock = (offsetQuarters: number, a: number, b: number) =>
          filtered
            ? sql.filteredClockBuckets.all(
                offsetQuarters,
                a,
                b,
                modelParam,
                modelParam,
                projectsFlag,
                projectsJson,
                providerParam,
                providerParam,
              )
            : sql.clockBuckets.all(offsetQuarters, a, b)

        const counts = (row: Row): boolean => {
          const source = String(row.source) as UsageSource
          const agentId = String(row.agent_id) as UsageAgentId
          if (source === 'gateway') {
            return scope === 'kettu' ? agentId !== '' : true
          }
          return agentId !== '' && sources[agentId] === source
        }

        const days = new Map<string, DayUsage>()
        if (dayStarts.length > 1) {
          const quarters = dayStarts.map(quarterOf)
          let day = 0
          const rows = queryDays(quarters[0]!, quarters[quarters.length - 1]!)
          rows.sort((a, b) => num(a.quarter) - num(b.quarter))
          for (const row of rows) {
            if (!counts(row)) continue
            const quarter = num(row.quarter)
            while (day < quarters.length - 2 && quarter >= quarters[day + 1]!) day++
            const agentId = String(row.agent_id) as UsageAgentId
            const key = `${day}\n${agentId}`
            const computed = this.bucketRowToParts(row)
            const sum = days.get(key)
            if (sum) addParts(sum, computed)
            else days.set(key, { day, agentId, ...computed })
          }
        }

        const unpricedByProvider: Record<string, number> = {}
        const modelMap = new Map<string, DbSummary['models'][number]>()
        for (const row of queryModels(quarterOf(from), quarterOf(to))) {
          if (!counts(row)) continue
          const agentId = String(row.agent_id) as UsageAgentId
          const model = String(row.model)
          const key = `${agentId}\n${model}`
          const computed = this.bucketRowToParts(row, unpricedByProvider)
          const sum = modelMap.get(key)
          if (sum) addParts(sum, computed)
          else modelMap.set(key, { agentId, model, ...computed })
        }

        const projects = new Map<string, Omit<DbSummary['projects'][number], 'scratch'>>()
        for (const row of queryProjects(quarterOf(from), quarterOf(to))) {
          if (!counts(row)) continue
          const agentId = String(row.agent_id) as UsageAgentId
          const project = row.project === '' ? null : String(row.project)
          const key = `${agentId}\n${project ?? ''}`
          const computed = this.bucketRowToParts(row)
          const sum = projects.get(key)
          if (sum) addParts(sum, computed)
          else projects.set(key, { agentId, project, ...computed })
        }

        const hours = new Map<string, HourUsage>()
        if (clock) {
          const end = quarterOf(clock.to)
          clock.zones.forEach((zone, i) => {
            const next = clock.zones[i + 1]
            const a = Math.max(quarterOf(clock.from), quarterOf(zone.from))
            const b = Math.min(end, next ? quarterOf(next.from) : end)
            if (a >= b) return
            for (const row of queryClock(zone.offset / 15, a, b)) {
              if (!counts(row)) continue
              const hour = num(row.hour)
              const agentId = String(row.agent_id) as UsageAgentId
              const key = `${hour}\n${agentId}`
              const computed = this.bucketRowToParts(row)
              const sum = hours.get(key)
              if (sum) addParts(sum, computed)
              else hours.set(key, { hour, agentId, ...computed })
            }
          })
        }

        return {
          days: [...days.values()],
          clock: [...hours.values()],
          models: [...modelMap.values()],
          projects: [...projects.values()],
          providers,
          hasGatewayTraffic,
          ...(Object.keys(unpricedByProvider).length > 0 ? { unpricedByProvider } : {}),
          pricesAsOf: PRICES.asOf,
        }
      },
      {
        days: [],
        clock: [],
        models: [],
        projects: [],
        providers: [],
        hasGatewayTraffic: false,
        pricesAsOf: PRICES.asOf,
      },
    )
  }

  /** Monthly and daily totals per provider, for the Usage view's provider cards. */
  providersOverview(
    monthFrom: number,
    monthTo: number,
    todayFrom: number,
    todayTo: number,
  ): ProviderUsageCardStats[] {
    return this.guard((sql) => {
      const byProvider = new Map<string, ProviderUsageCardStats>()
      const ensure = (provider: string): ProviderUsageCardStats => {
        let item = byProvider.get(provider)
        if (!item) {
          item = {
            provider,
            monthTokens: 0,
            monthRequests: 0,
            monthCosts: {},
            monthUnpricedTokens: 0,
            todayTokens: 0,
            todayRequests: 0,
            todayCosts: {},
            todayUnpricedTokens: 0,
          }
          byProvider.set(provider, item)
        }
        return item
      }
      for (const row of sql.providerBuckets.all(quarterOf(monthFrom), quarterOf(monthTo))) {
        const provider = String(row.provider)
        const item = ensure(provider)
        const p = this.bucketRowToParts(row)
        item.monthTokens += p.input + p.output + p.reasoning + p.cacheRead + p.cacheWrite
        item.monthRequests += p.requests
        addCurrencyAmounts(item.monthCosts, p.costs)
        item.monthUnpricedTokens += p.unpricedTokens
      }
      for (const row of sql.providerBuckets.all(quarterOf(todayFrom), quarterOf(todayTo))) {
        const provider = String(row.provider)
        const item = ensure(provider)
        const p = this.bucketRowToParts(row)
        item.todayTokens += p.input + p.output + p.reasoning + p.cacheRead + p.cacheWrite
        item.todayRequests += p.requests
        addCurrencyAmounts(item.todayCosts, p.costs)
        item.todayUnpricedTokens += p.unpricedTokens
      }
      return [...byProvider.values()].sort(
        (a, b) => b.monthRequests - a.monthRequests || b.monthTokens - a.monthTokens,
      )
    }, [])
  }

  /** Aggregated analytics for the Kettu gateway view. */
  gatewaySummary(params: GatewaySummaryParams): GatewayUsageSummary {
    return this.guard(
      (sql) => {
        const hasTraffic = this.hasGatewayTraffic()
        const allProviders = this.providers()
        const allSources: GatewaySourceOption[] = sql.gatewayDistinctSources.all().map((row) => {
          const kind = String(row.source_kind) === 'key' ? ('key' as const) : ('session' as const)
          const agentId = String(row.agent_id) as AgentId
          const keyId = optStr(row.key_id)
          const keyName = optStr(row.key_name)
          return {
            key: kind === 'session' ? `session:${agentId}` : `key:${keyId ?? ''}`,
            kind,
            ...(kind === 'session' && agentId ? { agentId } : {}),
            ...(kind === 'key' && keyId ? { keyId } : {}),
            ...(keyName ? { keyName } : {}),
            ...(kind === 'session' ? { sessionCount: num(row.sessions) } : {}),
          }
        })

        const firstDetail = optNum(sql.gatewayFirstDetail.get()?.first)
        const firstBucketQ = optNum(sql.gatewayFirstBucket.get()?.first)
        const firstBucket = firstBucketQ !== null ? firstBucketQ * QUARTER_MS : null
        const first =
          firstDetail !== null && firstBucket !== null
            ? Math.min(firstDetail, firstBucket)
            : (firstDetail ?? firstBucket)

        const provParam = params.provider ?? null
        const parsedSource = parseSourceFilter(params.sourceKey)
        const queryRows = (from: number, to: number): StoredGatewayRequest[] =>
          sql.gatewayRangeRows
            .all(
              from,
              to,
              provParam,
              provParam,
              parsedSource.flag,
              parsedSource.agentId,
              parsedSource.keyId,
            )
            .map(toStoredGatewayRequest)

        const queryLegacy = (from: number, to: number): LegacyGatewayBucketRow[] => {
          if (firstDetail !== null && from >= firstDetail) return []
          const cutoff = firstDetail !== null ? Math.min(to, firstDetail) : to
          if (from >= cutoff) return []
          return sql.gatewayLegacyBuckets
            .all(
              quarterOf(from),
              quarterOf(cutoff),
              provParam,
              provParam,
              parsedSource.flag,
              parsedSource.kind,
              parsedSource.agentId,
              parsedSource.kind,
            )
            .map((row) => ({
              quarter: num(row.quarter),
              agentId: String(row.agent_id) as UsageAgentId,
              provider: String(row.provider),
              model: String(row.model),
              rows: num(row.rows),
              input: num(row.input),
              output: num(row.output),
              reasoning: num(row.reasoning),
              cacheRead: num(row.cache_read),
              cacheWrite: num(row.cache_write),
              cacheWrite1h: num(row.cache_write_1h),
            }))
        }

        const rows = queryRows(params.from, params.to)
        const legacyBuckets = queryLegacy(params.from, params.to)
        const compareRows =
          params.compareFrom !== undefined && params.compareTo !== undefined
            ? queryRows(params.compareFrom, params.compareTo)
            : []
        const compareLegacyBuckets =
          params.compareFrom !== undefined && params.compareTo !== undefined
            ? queryLegacy(params.compareFrom, params.compareTo)
            : []
        const miniBarStarts = params.miniBarStarts ?? []
        const miniBarRows =
          miniBarStarts.length >= 2
            ? queryRows(miniBarStarts[0]!, miniBarStarts[miniBarStarts.length - 1]!)
            : []

        return buildGatewaySummary({
          rows,
          legacyBuckets,
          compareRows,
          compareLegacyBuckets,
          miniBarRows,
          miniBarStarts,
          dayStarts: params.dayStarts,
          allProviders,
          allSources,
          hasTraffic,
          first,
          pricing: this.providerPricing,
          now: this.now(),
        })
      },
      buildGatewaySummary({
        rows: [],
        legacyBuckets: [],
        compareRows: [],
        compareLegacyBuckets: [],
        miniBarRows: [],
        miniBarStarts: [],
        dayStarts: params.dayStarts,
        allProviders: [],
        allSources: [],
        hasTraffic: false,
        first: null,
        pricing: this.providerPricing,
        now: this.now(),
      }),
    )
  }

  /** Paginated request log for the Kettu gateway view, newest first, with retry context. */
  gatewayRequests(query: GatewayRequestsQuery): GatewayRequestLogPage {
    return this.guard(
      (sql) => {
        const limit = Math.max(1, Math.min(query.limit ?? 50, 200))
        const provParam = query.provider ?? null
        const parsedSource = parseSourceFilter(query.sourceKey)
        const errorsOnly = query.errorsOnly ? 1 : 0
        const beforeStart = query.beforeStart ?? null
        const beforeId = query.beforeId ?? ''

        const rawPage = sql.gatewayRequestsPage
          .all(
            query.from,
            query.to,
            provParam,
            provParam,
            parsedSource.flag,
            parsedSource.agentId,
            parsedSource.keyId,
            errorsOnly,
            beforeStart,
            beforeStart,
            beforeStart,
            beforeId,
            limit + 1,
          )
          .map(toStoredGatewayRequest)

        const hasMore = rawPage.length > limit
        const sliced = hasMore ? rawPage.slice(0, limit) : rawPage

        let items: GatewayRequestLogItem[] = sliced.map((row) => {
          const { cost, currency } = computeGatewayRowCost(row, this.providerPricing)
          return {
            id: row.id,
            start: row.start,
            ttftMs: row.ttftMs,
            totalMs: row.totalMs,
            queueMs: row.queueMs,
            sourceKind: row.sourceKind,
            agentId: row.agentId,
            sessionId: row.sessionId,
            project: row.project,
            keyId: row.keyId,
            keyName: row.keyName,
            provider: row.provider,
            protocol: row.protocol,
            model: row.model,
            servedModel: row.servedModel,
            stream: row.stream,
            maxTokens: row.maxTokens,
            stopReason: row.stopReason,
            status: row.status,
            errorKind: row.errorKind,
            errorText: row.errorText,
            responseId: row.responseId,
            input: row.input,
            output: row.output,
            reasoning: row.reasoning,
            cacheRead: row.cacheRead,
            cacheWrite: row.cacheWrite,
            cacheWrite1h: row.cacheWrite1h,
            cost,
            currency,
          }
        })

        // Enrich failed rows with retry attempt index and subsequent retry outcome.
        const errorItems = items.filter((item) => isGatewayError(item))
        if (errorItems.length > 0) {
          const minStart = Math.min(...errorItems.map((i) => i.start)) - 240_000
          const maxStart = Math.max(...errorItems.map((i) => i.start)) + 240_000
          const neighbors = sql.gatewayRetryNeighbors
            .all(minStart, maxStart)
            .map(toStoredGatewayRequest)
          items = annotateGatewayRetries(items, neighbors)
        }

        const countsRow = sql.gatewayRequestsCount.get(
          query.from,
          query.to,
          provParam,
          provParam,
          parsedSource.flag,
          parsedSource.agentId,
          parsedSource.keyId,
        )
        const errorsByKind: Partial<Record<GatewayUsageErrorKind, number>> = {}
        for (const r of sql.gatewayErrorKinds.all(
          query.from,
          query.to,
          provParam,
          provParam,
          parsedSource.flag,
          parsedSource.agentId,
          parsedSource.keyId,
        )) {
          const kind = String(r.kind) as GatewayUsageErrorKind
          errorsByKind[kind] = num(r.cnt)
        }

        return {
          items,
          hasMore,
          total: num(countsRow?.total),
          errorTotal: num(countsRow?.errors),
          errorsByKind,
        }
      },
      { items: [], hasMore: false, total: 0, errorTotal: 0, errorsByKind: {} },
    )
  }

  /** Each agent's sums over [from, to), for the counted sources (plus gateway). */
  totals(from: number, to: number, sources: SourceMap): (TokenParts & { agentId: UsageAgentId })[] {
    return this.guard((sql) => {
      const agents = new Map<UsageAgentId, TokenParts & { agentId: UsageAgentId }>()
      for (const row of sql.totals.all(quarterOf(from), quarterOf(to))) {
        const source = String(row.source) as UsageSource
        const agentId = String(row.agent_id) as UsageAgentId
        const counted = source === 'gateway' || (agentId !== '' && sources[agentId] === source)
        if (!counted) continue
        const computed = this.bucketRowToParts(row)
        const sum = agents.get(agentId)
        if (sum) addParts(sum, computed)
        else agents.set(agentId, { agentId, ...computed })
      }
      return [...agents.values()]
    }, [])
  }

  stats(): SourceStats[] {
    return this.guard(
      (sql) =>
        sql.stats.all().map((row) => ({
          agentId: String(row.agent_id) as UsageAgentId,
          source: String(row.source) as UsageSource,
          rows: num(row.rows),
          first: num(row.first) * QUARTER_MS,
          last: (num(row.last) + 1) * QUARTER_MS,
        })),
      [],
    )
  }

  sessionTurnUsage(sessionId: string, turnEntryIds?: readonly string[]): Record<string, TurnUsage> {
    if (!sessionId) return {}
    let wanted: Set<string> | null = null
    if (turnEntryIds !== undefined) {
      wanted = new Set<string>()
      for (const id of turnEntryIds) {
        if (id) wanted.add(id)
      }
      if (wanted.size === 0) return {}
    }
    return this.guard((sql) => {
      const from = `ob:${sessionId}:`
      const to = `ob:${sessionId};`
      const rows = wanted
        ? sql.sessionKettuRowsByTurns.all(JSON.stringify([...wanted]), from, from, from, from, from)
        : sql.sessionKettuRows.all(from, to)
      const byTurn = new Map<
        string,
        Pick<
          UsageRow,
          | 'model'
          | 'input'
          | 'output'
          | 'reasoning'
          | 'cacheRead'
          | 'cacheWrite'
          | 'cacheWrite1h'
          | 'cost'
        >[]
      >()
      for (const row of rows) {
        const key = String(row.key)
        const model = String(row.model)
        const turnEntryId = parseTurnEntryId(key, sessionId, model)
        if (!turnEntryId || (wanted && !wanted.has(turnEntryId))) continue
        const list = byTurn.get(turnEntryId) ?? []
        list.push({
          model,
          input: num(row.input),
          output: num(row.output),
          reasoning: row.reasoning === null ? null : num(row.reasoning),
          cacheRead: num(row.cache_read),
          cacheWrite: num(row.cache_write),
          cacheWrite1h: num(row.cache_write_1h),
          cost: row.cost === null || row.cost === undefined ? null : num(row.cost),
        })
        byTurn.set(turnEntryId, list)
      }
      const result: Record<string, TurnUsage> = {}
      for (const [turnEntryId, turnRows] of byTurn) {
        const built = buildTurnUsage(turnRows)
        if (built) result[turnEntryId] = built
      }
      return result
    }, {})
  }

  removeLogs(agentId: AgentId): void {
    this.guard((sql, db) => {
      this.transaction(db, () => {
        sql.deleteRows.run('log', agentId)
        sql.deleteBuckets.run('log', agentId)
        sql.deleteCursors.run(agentId)
        if (!agentId.includes('~')) {
          const prefix = `${agentId}~%`
          sql.deleteRowsLike.run('log', prefix)
          sql.deleteBucketsLike.run('log', prefix)
          sql.deleteCursorsLike.run(prefix)
        }
      })
    }, undefined)
  }

  clearRecord(): void {
    this.guard((sql, db) => {
      this.transaction(db, () => {
        sql.deleteSourceRows.run('kettu')
        sql.deleteSourceBuckets.run('kettu')
      })
    }, undefined)
  }

  close(checkpoint = true): void {
    const db = this.db
    this.db = null
    this.sql = null
    if (!db) return
    try {
      if (checkpoint) db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } finally {
      db.close()
    }
  }
}

function parseSourceFilter(sourceKey?: string): {
  flag: number | null
  kind: 'session' | 'key' | null
  agentId: string
  keyId: string
} {
  if (!sourceKey) return { flag: null, kind: null, agentId: '', keyId: '' }
  if (sourceKey.startsWith('session:')) {
    return { flag: 1, kind: 'session', agentId: sourceKey.slice('session:'.length), keyId: '' }
  }
  if (sourceKey.startsWith('key:')) {
    return { flag: 1, kind: 'key', agentId: '', keyId: sourceKey.slice('key:'.length) }
  }
  return { flag: null, kind: null, agentId: '', keyId: '' }
}

function addParts(sum: TokenParts, add: TokenParts): void {
  sum.input += add.input
  sum.output += add.output
  sum.reasoning += add.reasoning
  sum.cacheRead += add.cacheRead
  sum.cacheWrite += add.cacheWrite
  sum.requests += add.requests
  sum.turns += add.turns
  sum.unpricedTokens += add.unpricedTokens
  sum.cacheSaved += add.cacheSaved
  if (add.cost !== null) sum.cost = (sum.cost ?? 0) + add.cost
  if (add.costs) {
    sum.costs ??= {}
    addCurrencyAmounts(sum.costs, add.costs)
  }
  if (add.gatewayCosts) {
    sum.gatewayCosts ??= {}
    addCurrencyAmounts(sum.gatewayCosts, add.gatewayCosts)
  }
  if (add.subscriptionCosts) {
    sum.subscriptionCosts ??= {}
    addCurrencyAmounts(sum.subscriptionCosts, add.subscriptionCosts)
  }
  if (add.cacheSavedByCurrency) {
    sum.cacheSavedByCurrency ??= {}
    addCurrencyAmounts(sum.cacheSavedByCurrency, add.cacheSavedByCurrency)
  }
}

function rowCost(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function fromRow(row: Row): UsageRow {
  return {
    key: String(row.key),
    source: String(row.source) as UsageSource,
    agentId: String(row.agent_id) as UsageAgentId,
    provider: String(row.provider ?? ''),
    responseId: optStr(row.response_id),
    matchedGateway: optStr(row.matched_gateway),
    sessionId: optStr(row.session_id),
    project: optStr(row.project),
    model: String(row.model),
    at: num(row.at),
    input: num(row.input),
    output: num(row.output),
    reasoning: row.reasoning === null ? null : num(row.reasoning),
    cacheRead: num(row.cache_read),
    cacheWrite: num(row.cache_write),
    cacheWrite1h: num(row.cache_write_1h),
    turn: num(row.turn),
    cost: row.cost === null || row.cost === undefined ? null : num(row.cost),
  }
}

function toGatewayCandidate(row: Row): GatewayMatchCandidate {
  const at = num(row.at)
  const totalMs = optNum(row.total_ms) ?? 0
  return {
    key: String(row.key),
    agentId: String(row.agent_id),
    sessionId: optStr(row.session_id),
    project: optStr(row.project),
    model: String(row.model),
    servedModel: optStr(row.served_model),
    at,
    endAt: at + totalMs,
    responseId: optStr(row.response_id),
    input: num(row.input),
    output: num(row.output),
    reasoning: row.reasoning === null ? null : num(row.reasoning),
    cacheRead: num(row.cache_read),
    cacheWrite: num(row.cache_write),
  }
}

function toStoredGatewayRequest(row: Row): StoredGatewayRequest {
  return {
    id: String(row.id),
    start: num(row.start),
    ttftMs: optNum(row.ttft_ms),
    totalMs: optNum(row.total_ms),
    queueMs: optNum(row.queue_ms),
    sourceKind: String(row.source_kind) === 'key' ? 'key' : 'session',
    agentId: String(row.agent_id) as UsageAgentId,
    sessionId: optStr(row.session_id),
    project: optStr(row.project),
    keyId: optStr(row.key_id),
    keyName: optStr(row.key_name),
    provider: String(row.provider),
    protocol: String(row.protocol) as GatewayUsageProtocol,
    model: String(row.model),
    normModel: String(row.norm_model),
    servedModel: optStr(row.served_model),
    stream: row.stream === null || row.stream === undefined ? null : num(row.stream) === 1,
    maxTokens: optNum(row.max_tokens),
    stopReason: optStr(row.stop_reason),
    status: optNum(row.status),
    errorKind: optStr(row.error_kind) as GatewayUsageErrorKind | null,
    errorText: optStr(row.error_text),
    responseId: optStr(row.response_id),
    input: num(row.input),
    output: num(row.output),
    reasoning: optNum(row.reasoning),
    cacheRead: num(row.cache_read),
    cacheWrite: num(row.cache_write),
    cacheWrite1h: num(row.cache_write_1h),
  }
}

export { rowTotal }
