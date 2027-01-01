// The usage database: Kettu's record and the imported log rows, summed per quarter hour.
// node:sqlite is synchronous, so this runs in the usage worker, never on the host's event loop.

import { existsSync, mkdirSync, renameSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync, type SQLOutputValue, type StatementSync } from 'node:sqlite'
import type { AgentId, TurnUsage } from '@shared/thread'
import type {
  ClockRequest,
  DayUsage,
  HourUsage,
  TokenParts,
  UsageSource,
  UsageSummary,
} from '@shared/usage'
import { harnessOf } from '@shared/agents'
import { isAgyPlaceholderModel, resolveAgyModelName } from '../acp/agy-proto'
import { transaction } from '../sqlite'
import { foldWal, foldWalToClose } from '../wal'
import {
  GAP_PREFIX,
  HIDDEN_PREFIX,
  isHiddenKey,
  leavesNoLog,
  sessionGaps,
  type SessionUsage,
} from './gaps'
import {
  canonicalModel,
  normalizeModel,
  priceFor,
  PRICES,
  QUARTER_MS,
  type FileCursor,
  type ModelTotal,
  type RunningTotal,
  type SessionTotals,
  type UsageRow,
} from './model'
import { buildTurnUsage, parseTurnEntryId } from './record'
import { keepsNewer } from './rows'
import { detectSessionUnknownUsage, upgradeUsageDbToV11 } from './unknown-usage'

export const SCHEMA_VERSION = 11

/** Claude Code's rows, whose sessions are looked up one by one; `claudf` is the next key after them. */
const CLAUDE_KEYS = "source = 'log' AND key >= 'claude' AND key < 'claudf'"

/** What version 9 adds, to find what Claude Code's messages leave out of a session's usage. */
const GAP_SCHEMA = `
  CREATE INDEX IF NOT EXISTS usage_claude_session ON usage (session_id) WHERE ${CLAUDE_KEYS};
  CREATE INDEX IF NOT EXISTS usage_kettu_session ON usage (session_id) WHERE source = 'kettu';
  -- The running totals in a session's log.
  CREATE TABLE IF NOT EXISTS totals (
    session_id TEXT NOT NULL,
    seq        INTEGER NOT NULL,
    agent_id   TEXT NOT NULL,
    project    TEXT,
    at         INTEGER NOT NULL,
    until      INTEGER,
    start      INTEGER,
    base       INTEGER NOT NULL,
    models     TEXT NOT NULL,
    PRIMARY KEY (session_id, seq)
  ) STRICT, WITHOUT ROWID;
  -- Sessions with messages stored under another one, which a fork copied them to.
  CREATE TABLE IF NOT EXISTS kin (
    session_id TEXT NOT NULL,
    other      TEXT NOT NULL,
    PRIMARY KEY (session_id, other)
  ) STRICT, WITHOUT ROWID;
  -- Sessions whose usage changed since their gaps were last worked out.
  CREATE TABLE IF NOT EXISTS unsettled (
    session_id TEXT PRIMARY KEY,
    agent_id   TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;
`

const SCHEMA = `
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
    turn        INTEGER NOT NULL,
    cost        REAL,
    model_turn  INTEGER NOT NULL DEFAULT 0,
    usage_unknown INTEGER NOT NULL DEFAULT 0
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX usage_by_agent ON usage (source, agent_id);
  CREATE TABLE buckets (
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
    model_turns INTEGER NOT NULL DEFAULT 0,
    unknown_requests INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (quarter, source, agent_id, model, project, reported)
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
  ${GAP_SCHEMA}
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

/**
 * The harnesses whose input held the cache in Kettu's record before version 3: Pi, DeepSeek
 * Harness and Cline through their own interfaces, and the ACP agents that count it in their input.
 */
const CACHE_IN_INPUT = ['pi', 'deepseek', 'cline', 'gemini', 'mistral-vibe', 'qoder', 'qoder-cn']

// Version 2 took the input of these harnesses' rows as it was reported, cache included, while
// every other row and the page count the cache apart from it.
const UPGRADE_2 = `
  UPDATE usage SET input = input - cache_read - cache_write
  WHERE source = 'kettu'
    AND substr(agent_id, 1, instr(agent_id || '~', '~') - 1)
      IN (${CACHE_IN_INPUT.map((harness) => `'${harness}'`).join(', ')})
    AND cache_read + cache_write > 0 AND input >= cache_read + cache_write;
  ${KETTU_BUCKETS_V3}
`

// Version 3 stored no log-reported USD cost; every existing row and bucket continues to be priced
// from the model price list (reported = 0, cost = 0).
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

/**
 * Version 4 could persist unresolved `model_placeholder_*` rows from Antigravity logs when
 * CHECKPOINT steps lacked a matching `gen_metadata` row or used newer placeholder enums.
 * Resolves known static placeholders and same-session neighbor models in place, rebuilds
 * affected log buckets, and resets Antigravity cursors so local conversation DBs re-scan once
 * with validated step/gen_metadata matching.
 */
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

  // Pass 1: resolve placeholders covered by the static fallback table.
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

  // Pass 2: inherit resolved models from neighboring rows in the same session.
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

  // Reset Antigravity cursors so still-present conversation DBs re-scan with validated matching.
  db.exec("DELETE FROM cursors WHERE agent_id = 'antigravity' OR agent_id LIKE 'antigravity~%'")
}

/**
 * Version 5 曾把附加 Antigravity 账号（`antigravity~*`）的本地日志一律写入主账号 `antigravity`，
 * 导致 `scope='computer'` 下主账号 `log` 与附加账号 `kettu` 双倍统计。
 * 升级时先根据同 `session_id` 的 `kettu` 记录原地纠正已入库历史 `log` 行的 `agent_id` 并重建受影响的
 * `log` buckets，再重置 Antigravity 游标使仍在磁盘上的附加账号日志按准确归属重扫。
 */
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
 * Version 9 reads Claude Code's running totals, which earlier versions skipped: its logs are read
 * again from their start. The rows stay, since a session's log may be gone by now.
 */
function upgradeToV9(db: DatabaseSync): void {
  db.exec(`
    ${GAP_SCHEMA}
    DELETE FROM cursors WHERE agent_id = 'claude-code' OR agent_id LIKE 'claude-code~%';
    INSERT OR IGNORE INTO unsettled (session_id, agent_id)
      SELECT session_id, MIN(agent_id) FROM usage
      WHERE source = 'kettu' AND session_id IS NOT NULL
        AND (agent_id = 'claude-code' OR agent_id LIKE 'claude-code~%')
      GROUP BY session_id;
  `)
}

/**
 * Version 10 counts a turn for every model it used, not only the first one reported. The rows of a
 * turn share the start of their key, so the turns already recorded are filled in; a row whose key
 * does not tell its turn keeps what it had. Buckets are added to, not summed again.
 */
function upgradeToV10(db: DatabaseSync): void {
  for (const [table, column] of [
    ['usage', 'model_turn'],
    ['buckets', 'model_turns'],
  ]) {
    const columns = db.prepare('SELECT name FROM pragma_table_info(?)').all(table!)
    if (columns.some((info) => info.name === column)) continue
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`)
  }
  db.exec(`
    UPDATE usage SET model_turn = turn WHERE turn <> 0;
    UPDATE buckets SET model_turns = turns WHERE turns <> 0;
  `)
  // What Kettu asked for itself has no turn, so its rows add up to none.
  const rows = db
    .prepare(
      `WITH recorded AS (
         SELECT *, substr(key, 1, length(key) - length(model)) AS turn_key FROM usage
         WHERE source = 'kettu' AND key GLOB 'ob:*'
           AND substr(key, length(key) - length(model)) = ':' || model
       )
       SELECT key, turn_key, model, agent_id, COALESCE(project, '') AS project, at,
         CASE WHEN cost IS NULL THEN 0 ELSE 1 END AS reported
       FROM recorded
       WHERE turn_key IN (
         SELECT turn_key FROM recorded GROUP BY turn_key HAVING COUNT(*) > 1 AND SUM(turn) = 1
       )
       ORDER BY turn_key, turn DESC, key`,
    )
    .all() as Row[]
  const mark = db.prepare('UPDATE usage SET model_turn = 1 WHERE key = ?')
  const count = db.prepare(`
    UPDATE buckets SET model_turns = model_turns + 1
    WHERE quarter = ? AND source = 'kettu' AND agent_id = ? AND model = ? AND project = ?
      AND reported = ?`)
  let turn: SQLOutputValue | undefined
  const models = new Set<string>()
  for (const row of rows) {
    if (row.turn_key !== turn) models.clear()
    turn = row.turn_key
    // Older rows may name one model in two ways. The first row is the one already counted.
    const model = canonicalModel(String(row.model))
    if (!models.has(model) && models.size > 0) {
      mark.run(String(row.key))
      count.run(
        quarterOf(num(row.at)),
        String(row.agent_id),
        String(row.model),
        String(row.project),
        num(row.reported),
      )
    }
    models.add(model)
  }
}

/** The price list the queries join, in a temporary table of this connection. */
function fillPrices(db: DatabaseSync): Set<string> {
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS prices (
    model TEXT PRIMARY KEY,
    input REAL NOT NULL,
    output REAL NOT NULL,
    cache_read REAL NOT NULL,
    cache_write REAL NOT NULL,
    cache_write_1h REAL
  )`)
  const insert = db.prepare(`
    INSERT OR REPLACE INTO temp.prices (model, input, output, cache_read, cache_write, cache_write_1h)
    VALUES (?, ?, ?, ?, ?, ?)`)
  const known = new Set<string>()
  for (const [model, price] of Object.entries(PRICES.models)) {
    known.add(model)
    insert.run(
      model,
      price.input,
      price.output,
      price.cacheRead,
      price.cacheWrite,
      price.cacheWrite1h ?? null,
    )
  }
  // Resolve stored variant model names (e.g. -medium, -high, -tiered-high, -preview) via priceFor.
  const storedModels = db.prepare('SELECT DISTINCT model FROM buckets').all() as Row[]
  for (const row of storedModels) {
    const model = String(row.model)
    if (!model || known.has(model)) continue
    known.add(model)
    const resolved = priceFor(model)
    if (!resolved) continue
    insert.run(
      model,
      resolved.input,
      resolved.output,
      resolved.cacheRead,
      resolved.cacheWrite,
      resolved.cacheWrite1h ?? null,
    )
  }
  return known
}

// SQLite's primary result codes, the low byte of node:sqlite's `errcode`.
const SQLITE_CORRUPT = 11
const SQLITE_NOTADB = 26
// SQLite PRAGMA auto_vacuum value for INCREMENTAL mode.
const AUTO_VACUUM_INCREMENTAL = 2
// Bounded pages moved per incremental_vacuum step so worker queries stay responsive.
const INCREMENTAL_VACUUM_PAGES = 500
// Steady-state write cadence before checking whether accumulated freelist pages should be reclaimed.
const WRITE_RECLAIM_ROW_INTERVAL = 500
const WRITE_RECLAIM_MIN_FREELIST = 64

export type UsageDbStatus = 'ok' | 'created' | 'recovered' | 'newer' | 'unavailable'
export type UsageDbLog = (level: 'info' | 'warn' | 'error', message: string) => void

export interface UsageReclaimResult {
  autoVacuum: number
  before: number
  after: number
}

/** Which source counts for each agent; an agent left out counts nothing. */
export type SourceMap = Partial<Record<AgentId, UsageSource>>

export type DbSummary = Omit<UsageSummary, 'sources' | 'first' | 'agents' | 'projects'> & {
  projects: Omit<UsageSummary['projects'][number], 'scratch'>[]
}

/** Optional drill-down filters applied by `UsageDb.summary`. */
export interface DbSummaryFilter {
  /** Model id, matching rows stored under its aliases too, or '' for rows without a model. */
  model?: string
  /** Raw `buckets.project` values to include ('' stands for no project). */
  projects?: readonly string[]
}

/** Which quarter hours to read, by their number since the epoch, and of what. */
export interface BucketQuery {
  /** The first quarter hour. */
  from: number
  /** The first one after them. */
  to: number
  agentId?: AgentId
  source?: UsageSource
  /** Raw `buckets.project` values to include ('' stands for no project). */
  projects?: readonly string[]
  limit: number
}

/** The use of one model by one agent in one folder within a quarter hour. */
export interface BucketRow {
  quarter: number
  source: UsageSource
  agentId: AgentId
  model: string
  /** As it was stored; '' for none. */
  project: string
  requests: number
  turns: number
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  cacheWrite1h: number
  /** In USD; null when no price is known. */
  cost: number | null
}

export interface BucketPage {
  rows: BucketRow[]
  /** The quarter hour the next page starts at; null after the last. */
  next: number | null
}

/** What one agent's rows from one source hold, for Settings and the page's first day. */
export interface SourceStats {
  agentId: AgentId
  source: UsageSource
  rows: number
  first: number
  last: number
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
const quarterOf = (at: number): number => Math.floor(at / QUARTER_MS)
const QUARTERS_A_DAY = 96

/** A row's sums; `byModel` counts the turns that used its model, which other models may share. */
function parts(row: Row, byModel = false): TokenParts {
  const unknownRequests = num(row.unknown_requests)
  return {
    input: num(row.input),
    output: num(row.output),
    reasoning: num(row.reasoning),
    cacheRead: num(row.cache_read),
    cacheWrite: num(row.cache_write),
    requests: num(row.requests),
    ...(unknownRequests > 0 ? { unknownRequests } : {}),
    turns: num(byModel ? row.model_turns : row.turns),
    // A sum over unpriced rows only is NULL: no model in it had a price.
    cost: row.cost === null || row.cost === undefined ? null : num(row.cost),
    unpricedTokens: num(row.unpriced_tokens),
    cacheSaved: num(row.cache_saved),
  }
}

/** A price matches a row's model by its name, or by the name without a stored trailing date. */
const PRICE_JOIN = `
  LEFT JOIN temp.prices AS p ON p.model = b.model
  LEFT JOIN temp.prices AS pd ON p.model IS NULL
    AND pd.model = CASE
      WHEN b.model GLOB '*-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]'
      THEN substr(b.model, 1, length(b.model) - 9)
    END`
const INPUT_PRICE = 'COALESCE(p.input, pd.input)'
const OUTPUT_PRICE = 'COALESCE(p.output, pd.output)'
const READ_PRICE = 'COALESCE(p.cache_read, pd.cache_read)'
const WRITE_PRICE = 'COALESCE(p.cache_write, pd.cache_write)'
const HOUR_PRICE = `COALESCE(p.cache_write_1h, pd.cache_write_1h, ${WRITE_PRICE})`
const PRICED = 'COALESCE(p.model, pd.model) IS NOT NULL'

const SUMS = `
  SUM(b.rows) AS requests,
  SUM(b.unknown_requests) AS unknown_requests,
  SUM(b.turns) AS turns,
  SUM(b.model_turns) AS model_turns,
  SUM(b.input) AS input,
  SUM(b.output) AS output,
  SUM(b.reasoning) AS reasoning,
  SUM(b.cache_read) AS cache_read,
  SUM(b.cache_write) AS cache_write,
  SUM(CASE WHEN b.reported = 1 THEN b.cost
    WHEN ${PRICED} AND b.rows > 0 THEN
      b.input * ${INPUT_PRICE}
      + (b.output + b.reasoning) * ${OUTPUT_PRICE}
      + b.cache_read * ${READ_PRICE}
      + (b.cache_write - b.cache_write_1h) * ${WRITE_PRICE}
      + b.cache_write_1h * ${HOUR_PRICE}
    ELSE NULL END) AS cost,
  SUM(CASE WHEN b.reported = 1 OR ${PRICED} THEN 0
    ELSE b.input + b.output + b.reasoning + b.cache_read + b.cache_write END) AS unpriced_tokens,
  SUM(CASE WHEN ${PRICED} THEN b.cache_read * (${INPUT_PRICE} - ${READ_PRICE}) ELSE 0 END)
    AS cache_saved`

const FILTER_WHERE = `
  WHERE b.quarter >= ? AND b.quarter < ?
    AND (? IS NULL OR b.model IN (SELECT value FROM json_each(?)))
    AND (? IS NULL OR b.project IN (SELECT value FROM json_each(?)))`

// Euclidean modulo into [0, 95] before dividing by 4 so negative quarters or UTC offsets stay in [0, 23].
const CLOCK_HOUR = `((((b.quarter + CAST(? AS INTEGER)) % ${QUARTERS_A_DAY}) + ${QUARTERS_A_DAY}) % ${QUARTERS_A_DAY}) / 4`

function prepareAll(db: DatabaseSync) {
  const sql = (text: string): StatementSync => db.prepare(text)
  const cursor = sql('SELECT * FROM cursors WHERE id = ?')
  // mtime_ns is past 2^53.
  cursor.setReadBigInts(true)
  return {
    cursor,
    row: sql('SELECT * FROM usage WHERE key = ?'),
    insertRow: sql(`
      INSERT INTO usage (key, source, agent_id, session_id, project, model, at, input, output,
        reasoning, cache_read, cache_write, cache_write_1h, turn, cost, model_turn, usage_unknown)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    updateRow: sql(`
      UPDATE usage SET agent_id = ?, session_id = ?, project = ?, model = ?, at = ?, input = ?, output = ?,
        reasoning = ?, cache_read = ?, cache_write = ?, cache_write_1h = ?, turn = ?, cost = ?,
        model_turn = ?, usage_unknown = ?
      WHERE key = ?`),
    markUnknown: sql('UPDATE usage SET usage_unknown = 1 WHERE key = ?'),
    addBucket: sql(`
      INSERT INTO buckets (quarter, source, agent_id, model, project, reported, rows, input, output,
        reasoning, cache_read, cache_write, cache_write_1h, turns, cost, model_turns,
        unknown_requests)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (quarter, source, agent_id, model, project, reported) DO UPDATE SET
        rows = rows + excluded.rows,
        input = input + excluded.input,
        output = output + excluded.output,
        reasoning = reasoning + excluded.reasoning,
        cache_read = cache_read + excluded.cache_read,
        cache_write = cache_write + excluded.cache_write,
        cache_write_1h = cache_write_1h + excluded.cache_write_1h,
        turns = turns + excluded.turns,
        cost = cost + excluded.cost,
        model_turns = model_turns + excluded.model_turns,
        unknown_requests = unknown_requests + excluded.unknown_requests`),
    dropEmptyBucket: sql(
      `DELETE FROM buckets
      WHERE quarter = ? AND source = ? AND agent_id = ? AND model = ? AND project = ? AND reported = ?
        AND rows <= 0 AND unknown_requests <= 0`,
    ),
    putPrice: sql(`
      INSERT OR REPLACE INTO temp.prices (model, input, output, cache_read, cache_write, cache_write_1h)
      VALUES (?, ?, ?, ?, ?, ?)`),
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
    dayBuckets: sql(`
      SELECT b.quarter, b.agent_id, b.source, b.model, ${SUMS} FROM buckets b ${PRICE_JOIN}
      WHERE b.quarter >= ? AND b.quarter < ?
      GROUP BY b.quarter, b.agent_id, b.source, b.model`),
    bucketPage: sql(`
      SELECT b.quarter, b.source, b.agent_id, b.model, b.project,
        SUM(b.cache_write_1h) AS cache_write_1h, ${SUMS}
      FROM buckets b ${PRICE_JOIN}
      WHERE b.quarter >= ? AND b.quarter < ?
        AND b.rows > 0
        AND (? IS NULL OR b.agent_id = ?)
        AND (? IS NULL OR b.source = ?)
        AND (? IS NULL OR b.project IN (SELECT value FROM json_each(?)))
      GROUP BY b.quarter, b.source, b.agent_id, b.model, b.project
      ORDER BY b.quarter, b.source, b.agent_id, b.model, b.project
      LIMIT ?`),
    filteredDayBuckets: sql(`
      SELECT b.quarter, b.agent_id, b.source, b.model, ${SUMS} FROM buckets b ${PRICE_JOIN}
      ${FILTER_WHERE}
      GROUP BY b.quarter, b.agent_id, b.source, b.model`),
    // The local hour each bucket began in: its quarter moved by the offset, normalized to [0, 23].
    clockBuckets: sql(`
      SELECT ${CLOCK_HOUR} AS hour, b.agent_id, b.source, ${SUMS}
      FROM buckets b ${PRICE_JOIN}
      WHERE b.quarter >= ? AND b.quarter < ?
      GROUP BY hour, b.agent_id, b.source`),
    filteredClockBuckets: sql(`
      SELECT ${CLOCK_HOUR} AS hour, b.agent_id, b.source, ${SUMS}
      FROM buckets b ${PRICE_JOIN}
      ${FILTER_WHERE}
      GROUP BY hour, b.agent_id, b.source`),
    modelBuckets: sql(`
      SELECT b.agent_id, b.source, b.model, ${SUMS} FROM buckets b ${PRICE_JOIN}
      WHERE b.quarter >= ? AND b.quarter < ?
      GROUP BY b.agent_id, b.source, b.model`),
    filteredModelBuckets: sql(`
      SELECT b.agent_id, b.source, b.model, ${SUMS} FROM buckets b ${PRICE_JOIN}
      ${FILTER_WHERE}
      GROUP BY b.agent_id, b.source, b.model`),
    projectBuckets: sql(`
      SELECT b.agent_id, b.source, b.project, b.model, ${SUMS} FROM buckets b ${PRICE_JOIN}
      WHERE b.quarter >= ? AND b.quarter < ?
      GROUP BY b.agent_id, b.source, b.project, b.model`),
    filteredProjectBuckets: sql(`
      SELECT b.agent_id, b.source, b.project, b.model, ${SUMS} FROM buckets b ${PRICE_JOIN}
      ${FILTER_WHERE}
      GROUP BY b.agent_id, b.source, b.project, b.model`),
    distinctProjects: sql('SELECT DISTINCT project FROM buckets'),
    totals: sql(`
      SELECT b.agent_id, b.source, b.model, ${SUMS} FROM buckets b ${PRICE_JOIN}
      WHERE b.quarter >= ? AND b.quarter < ?
      GROUP BY b.agent_id, b.source, b.model`),
    stats: sql(`
      SELECT agent_id, source, SUM(rows + unknown_requests) AS rows, MIN(quarter) AS first,
        MAX(quarter) AS last
      FROM buckets GROUP BY agent_id, source`),
    // 使用 `+source` 屏蔽二级索引 `usage_by_agent`，强制命中 WITHOUT ROWID 主键 `key` 范围 B-Tree 索引。
    sessionKettuRows: sql(`
      SELECT key, model, input, output, reasoning, cache_read, cache_write, cache_write_1h, cost
      FROM usage
      WHERE key >= ? AND key < ? AND +source = 'kettu'`),
    // 按指定 turnEntryId 列表下推到主键前缀范围查询，CROSS JOIN + `+u.source` 确保逐 turn 命中主键 B-Tree 索引。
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
    moveRow: sql('UPDATE usage SET session_id = ? WHERE key = ?'),
    claudeRows: sql(`SELECT * FROM usage WHERE ${CLAUDE_KEYS} AND session_id = ?`),
    kettuRows: sql("SELECT * FROM usage WHERE source = 'kettu' AND session_id = ?"),
    // Those `isHiddenKey` holds for, each with whether it is shown among the logs already.
    hiddenRequests: sql(`
      SELECT key, session_id,
        EXISTS (SELECT 1 FROM usage AS s WHERE s.key = '${HIDDEN_PREFIX}' || u.key) AS shown
      FROM usage AS u WHERE source = 'kettu' AND agent_id = ?
        AND (key GLOB 'ob:*:suggest-*' OR key GLOB 'ob:*:side-*' OR key GLOB 'ob:*:task-*')`),
    // A row an agent's log gave, not one worked out beside it.
    logRow: sql(`
      SELECT 1 FROM usage WHERE source = 'log' AND agent_id = ?
        AND key NOT GLOB '${GAP_PREFIX}*' AND key NOT GLOB '${HIDDEN_PREFIX}*' LIMIT 1`),
    // The sessions Kettu has a record of that the agent's own log holds as well.
    recordedLogSessions: sql(`
      SELECT DISTINCT session_id FROM usage WHERE source = 'log' AND agent_id = ?
        AND key NOT GLOB '${HIDDEN_PREFIX}*'
        AND session_id IN (SELECT session_id FROM usage WHERE source = 'kettu' AND agent_id = ?)`),
    hiddenRows: sql(`SELECT * FROM usage WHERE key GLOB '${HIDDEN_PREFIX}*'`),
    addKin: sql('INSERT OR IGNORE INTO kin (session_id, other) VALUES (?, ?)'),
    dropKin: sql('DELETE FROM kin WHERE session_id = ? AND other = ?'),
    kin: sql('SELECT other FROM kin WHERE session_id = ?'),
    unsettle: sql('INSERT OR IGNORE INTO unsettled (session_id, agent_id) VALUES (?, ?)'),
    unsettledAgents: sql('SELECT DISTINCT agent_id FROM unsettled'),
    unsettled: sql('SELECT session_id FROM unsettled WHERE agent_id = ? LIMIT ?'),
    settled: sql('DELETE FROM unsettled WHERE session_id = ?'),
    totalsOf: sql('SELECT * FROM totals WHERE session_id = ?'),
    putTotal: sql(`
      INSERT OR REPLACE INTO totals (session_id, seq, agent_id, project, at, until, start, base, models)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    closeTotals: sql('UPDATE totals SET until = ? WHERE session_id = ? AND until IS NULL'),
    dropTotals: sql('DELETE FROM totals WHERE session_id = ?'),
    deleteTotals: sql('DELETE FROM totals WHERE agent_id = ?'),
    deleteTotalsLike: sql('DELETE FROM totals WHERE agent_id LIKE ?'),
    unsettleRecord: sql(`
      INSERT OR IGNORE INTO unsettled (session_id, agent_id)
      SELECT DISTINCT session_id, agent_id FROM usage
      WHERE source = 'kettu' AND agent_id = ? AND session_id IS NOT NULL`),
    unsettleRecordLike: sql(`
      INSERT OR IGNORE INTO unsettled (session_id, agent_id)
      SELECT DISTINCT session_id, agent_id FROM usage
      WHERE source = 'kettu' AND agent_id LIKE ? AND session_id IS NOT NULL`),
    unsettleGaps: sql(`
      INSERT OR IGNORE INTO unsettled (session_id, agent_id)
      SELECT DISTINCT session_id, agent_id FROM usage
      WHERE ${CLAUDE_KEYS} AND key GLOB '${GAP_PREFIX}*'`),
    deleteRows: sql('DELETE FROM usage WHERE source = ? AND agent_id = ?'),
    deleteRowsLike: sql('DELETE FROM usage WHERE source = ? AND agent_id LIKE ?'),
    deleteBuckets: sql('DELETE FROM buckets WHERE source = ? AND agent_id = ?'),
    deleteBucketsLike: sql('DELETE FROM buckets WHERE source = ? AND agent_id LIKE ?'),
    deleteRow: sql('DELETE FROM usage WHERE key = ?'),
    deleteCursor: sql('DELETE FROM cursors WHERE id = ?'),
    harnessCursors: sql('SELECT id, agent_id FROM cursors WHERE agent_id = ? OR agent_id LIKE ?'),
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
  private knownModels = new Set<string>()
  private writesSinceReclaim = 0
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
        // auto_vacuum takes effect only before the first table exists.
        db.exec('PRAGMA auto_vacuum = INCREMENTAL')
        db.exec('PRAGMA journal_mode = WAL')
        db.exec(`BEGIN; ${SCHEMA} PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT;`)
        if (this.status === 'ok') this.status = 'created'
      } else if (version < SCHEMA_VERSION) {
        this.upgrade(db, version)
        this.reclaimDb(db)
      }
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;')
      this.knownModels = fillPrices(db)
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
      if (from <= 9) upgradeToV10(db)
      if (from <= 10) upgradeUsageDbToV11(db)
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    })
  }

  /** Moves the damaged file and its WAL aside, keeping them together, and starts empty. */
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

  /** Runs `run`, turning damage into a fresh database; null while the database is not open. */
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
    // A key column cannot be null; '' stands for no project.
    const project = row.project ?? ''
    const unknown = row.usageUnknown === true
    const cost = unknown ? null : rowCost(row.cost)
    const reported = cost === null ? 0 : 1
    // Avoid -0, which node:sqlite binds as REAL and STRICT INTEGER columns reject.
    const delta = (value: number): number => (value === 0 ? 0 : sign * value)
    sql.addBucket.run(
      quarter,
      row.source,
      row.agentId,
      row.model,
      project,
      reported,
      unknown ? 0 : sign,
      unknown ? 0 : delta(row.input),
      unknown ? 0 : delta(row.output),
      unknown ? 0 : delta(row.reasoning ?? 0),
      unknown ? 0 : delta(row.cacheRead),
      unknown ? 0 : delta(row.cacheWrite),
      unknown ? 0 : delta(row.cacheWrite1h),
      unknown ? 0 : delta(row.turn),
      unknown ? 0 : delta(cost ?? 0),
      unknown ? 0 : delta(row.modelTurn ?? row.turn),
      unknown ? sign : 0,
    )
    if (sign < 0) {
      sql.dropEmptyBucket.run(quarter, row.source, row.agentId, row.model, project, reported)
    }
  }

  /** Every name `model`'s rows may be stored under; `knownModels` holds all stored names. */
  private storedNames(model: string): string[] {
    const canonical = canonicalModel(model)
    const names = [...this.knownModels].filter((name) => canonicalModel(name) === canonical)
    return [...new Set([model, canonical, ...names])]
  }

  private ensureModelPrice(sql: Statements, model: string): void {
    if (!model || this.knownModels.has(model)) return
    this.knownModels.add(model)
    const resolved = priceFor(model)
    if (!resolved) return
    sql.putPrice.run(
      model,
      resolved.input,
      resolved.output,
      resolved.cacheRead,
      resolved.cacheWrite,
      resolved.cacheWrite1h ?? null,
    )
  }

  private insert(sql: Statements, row: UsageRow): void {
    this.ensureModelPrice(sql, row.model)
    const cost = rowCost(row.cost)
    sql.insertRow.run(
      row.key,
      row.source,
      row.agentId,
      row.sessionId,
      row.project,
      row.model,
      row.at,
      row.input,
      row.output,
      row.reasoning,
      row.cacheRead,
      row.cacheWrite,
      row.cacheWrite1h,
      row.turn,
      cost,
      row.modelTurn ?? row.turn,
      row.usageUnknown ? 1 : 0,
    )
    this.bucket(sql, { ...row, cost }, 1)
  }

  private remove(sql: Statements, row: UsageRow): void {
    sql.deleteRow.run(row.key)
    this.bucket(sql, row, -1)
  }

  /** Marks a Claude Code session whose usage changed, so what its messages leave out is worked out again. */
  private unsettle(sql: Statements, row: UsageRow): void {
    if (!row.sessionId || harnessOf(row.agentId) !== 'claude-code' || isHiddenKey(row.key)) return
    sql.unsettle.run(row.sessionId, row.agentId)
  }

  /**
   * Keeps a message two logs hold, which a fork's copy makes, with the session it came from. Where
   * the copy does not say, the session it is missing from remembers which one has it.
   */
  private placeCopy(sql: Statements, stored: UsageRow, row: UsageRow): void {
    if (row.source !== 'log' || !row.sessionId || !stored.sessionId) return
    if (row.sessionId === stored.sessionId || harnessOf(row.agentId) !== 'claude-code') return
    if (row.copied) {
      sql.moveRow.run(row.sessionId, row.key)
      sql.dropKin.run(row.sessionId, stored.sessionId)
      this.unsettle(sql, stored)
    } else {
      sql.addKin.run(row.sessionId, stored.sessionId)
    }
    this.unsettle(sql, row)
  }

  private writeTotals(sql: Statements, read: SessionTotals): void {
    const { sessionId, agentId, project } = read
    if (read.whole) sql.dropTotals.run(sessionId)
    else if (read.next !== null) sql.closeTotals.run(read.next, sessionId)
    for (const total of read.totals) {
      sql.putTotal.run(
        sessionId,
        total.seq,
        agentId,
        project,
        total.at,
        total.until,
        total.start,
        total.base ? 1 : 0,
        JSON.stringify(total.models),
      )
    }
    sql.unsettle.run(sessionId, agentId)
  }

  /**
   * Stores rows, adding each new one to its bucket and moving a grown one by the difference, with
   * the running totals read beside them and the cursor they were read up to, in one transaction.
   * Returns how many rows changed.
   */
  write(
    rows: readonly UsageRow[],
    cursor: FileCursor | null = null,
    totals: SessionTotals | null = null,
  ): number {
    return this.guard((sql, db) => {
      let changed = 0
      this.transaction(db, () => {
        if (totals) this.writeTotals(sql, totals)
        for (const row of rows) {
          this.ensureModelPrice(sql, row.model)
          const cost = rowCost(row.cost)
          const stored = sql.row.get(row.key)
          if (!stored) {
            this.insert(sql, row)
            this.unsettle(sql, row)
            changed++
            continue
          }
          if (row.insertOnly) continue
          const previous = fromRow(stored)
          this.placeCopy(sql, previous, row)
          const nextRow = { ...row, cost }
          const nextAgentId =
            previous.source === 'log' && nextRow.source === 'log' ? row.agentId : previous.agentId
          const agentChanged = nextAgentId !== previous.agentId
          if (!agentChanged && !keepsNewer(previous, nextRow)) continue
          this.unsettle(sql, row)
          sql.updateRow.run(
            nextAgentId,
            row.copied || row.source !== 'log'
              ? row.sessionId
              : (previous.sessionId ?? row.sessionId),
            row.project,
            row.model,
            row.at,
            row.input,
            row.output,
            row.reasoning,
            row.cacheRead,
            row.cacheWrite,
            row.cacheWrite1h,
            row.turn,
            cost,
            row.modelTurn ?? row.turn,
            row.usageUnknown ? 1 : 0,
            row.key,
          )
          this.bucket(sql, previous, -1)
          this.bucket(sql, { ...nextRow, source: previous.source, agentId: nextAgentId }, 1)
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
      if (changed > 0) {
        this.writesSinceReclaim += changed
        if (this.writesSinceReclaim >= WRITE_RECLAIM_ROW_INTERVAL) {
          this.writesSinceReclaim = 0
          const freelist = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0)
          if (freelist >= WRITE_RECLAIM_MIN_FREELIST) {
            this.reclaimDb(db)
          }
        }
      }
      return changed
    }, 0)
  }

  cursor(id: string): FileCursor | null {
    return this.guard((sql) => {
      const row = sql.cursor.get(id)
      if (!row) return null
      return {
        id: String(row.id),
        agentId: String(row.agent_id) as AgentId,
        size: num(row.size),
        mtimeNs: BigInt(row.mtime_ns as bigint),
        offset: num(row.offset),
        tail: row.tail === null ? null : num(row.tail),
        state: row.state === null ? null : String(row.state),
      }
    }, null)
  }

  /** Distinct raw project paths stored in buckets ('' stands for no project). */
  projects(): string[] {
    return this.guard((sql) => sql.distinctProjects.all().map((row) => String(row.project)), [])
  }

  /**
   * The stored quarter hours of a range, oldest first. A page never ends inside one, so what it
   * holds of a quarter hour is all of it; it is larger than `limit` only when a single one is.
   */
  buckets(query: BucketQuery): BucketPage {
    const agentId = query.agentId ?? null
    const source = query.source ?? null
    const projects = query.projects ? JSON.stringify(query.projects) : null
    return this.guard(
      (sql) => {
        const read = (from: number, to: number, limit: number): BucketRow[] =>
          sql.bucketPage
            .all(from, to, agentId, agentId, source, source, projects, projects, limit)
            .map((row) => {
              const sums = parts(row)
              return {
                quarter: num(row.quarter),
                source: row.source === 'log' ? 'log' : 'kettu',
                agentId: String(row.agent_id) as AgentId,
                model: String(row.model),
                project: String(row.project),
                requests: sums.requests,
                turns: sums.turns,
                input: sums.input,
                output: sums.output,
                reasoning: sums.reasoning,
                cacheRead: sums.cacheRead,
                cacheWrite: sums.cacheWrite,
                cacheWrite1h: num(row.cache_write_1h),
                cost: sums.cost,
              }
            })
        const rows = read(query.from, query.to, query.limit + 1)
        if (rows.length <= query.limit) return { rows, next: null }
        const cut = rows[rows.length - 1]!.quarter
        const whole = rows.filter((row) => row.quarter < cut)
        if (whole.length > 0) return { rows: whole, next: cut }
        return { rows: read(cut, cut + 1, -1), next: cut + 1 < query.to ? cut + 1 : null }
      },
      { rows: [], next: null },
    )
  }

  /**
   * Sums per period and agent over `dayStarts`, local days or a day's hours (n periods take n + 1
   * ascending boundaries, each on a quarter hour), per model and per project over [from, to), and
   * with `clock`, per local hour of the day and agent over its range.
   */
  summary(
    dayStarts: readonly number[],
    from: number,
    to: number,
    sources: SourceMap,
    clock?: ClockRequest,
    filter?: DbSummaryFilter,
  ): DbSummary {
    return this.guard(
      (sql) => {
        if (filter?.projects !== undefined && filter.projects.length === 0) {
          return { days: [], clock: [], models: [], projects: [], pricesAsOf: PRICES.asOf }
        }
        const filtered =
          filter !== undefined && (filter.model !== undefined || filter.projects !== undefined)
        const modelFlag = filter?.model !== undefined ? 1 : null
        const modelsJson =
          filter?.model !== undefined ? JSON.stringify(this.storedNames(filter.model)) : null
        const projectsFlag = filter?.projects !== undefined ? 1 : null
        const projectsJson = filter?.projects !== undefined ? JSON.stringify(filter.projects) : null
        const queryDays = (a: number, b: number) =>
          filtered
            ? sql.filteredDayBuckets.all(a, b, modelFlag, modelsJson, projectsFlag, projectsJson)
            : sql.dayBuckets.all(a, b)
        const queryModels = (a: number, b: number) =>
          filtered
            ? sql.filteredModelBuckets.all(a, b, modelFlag, modelsJson, projectsFlag, projectsJson)
            : sql.modelBuckets.all(a, b)
        const queryProjects = (a: number, b: number) =>
          filtered
            ? sql.filteredProjectBuckets.all(
                a,
                b,
                modelFlag,
                modelsJson,
                projectsFlag,
                projectsJson,
              )
            : sql.projectBuckets.all(a, b)
        const queryClock = (offsetQuarters: number, a: number, b: number) =>
          filtered
            ? sql.filteredClockBuckets.all(
                offsetQuarters,
                a,
                b,
                modelFlag,
                modelsJson,
                projectsFlag,
                projectsJson,
              )
            : sql.clockBuckets.all(offsetQuarters, a, b)

        const byModel = filter?.model !== undefined
        const counts = (row: Row): boolean =>
          sources[String(row.agent_id) as AgentId] === String(row.source)
        const days = new Map<string, DayUsage>()
        if (dayStarts.length > 1) {
          const quarters = dayStarts.map(quarterOf)
          let day = 0
          const rows = queryDays(quarters[0]!, quarters[quarters.length - 1]!)
          // Rows come grouped, not ordered; sorting keeps the walk over the days forward only.
          rows.sort((a, b) => num(a.quarter) - num(b.quarter))
          for (const row of rows) {
            if (!counts(row)) continue
            const quarter = num(row.quarter)
            while (day < quarters.length - 2 && quarter >= quarters[day + 1]!) day++
            const agentId = String(row.agent_id) as AgentId
            const key = `${day}\n${agentId}`
            const sum = days.get(key)
            if (sum) addParts(sum, parts(row, byModel))
            else days.set(key, { day, agentId, ...parts(row, byModel) })
          }
        }
        const models = new Map<string, DbSummary['models'][number]>()
        for (const row of queryModels(quarterOf(from), quarterOf(to)).filter(counts)) {
          const agentId = String(row.agent_id) as AgentId
          const model = canonicalModel(String(row.model))
          const key = `${agentId}\n${model}`
          const sum = models.get(key)
          if (sum) addParts(sum, parts(row, true))
          else models.set(key, { agentId, model, ...parts(row, true) })
        }
        const projects = new Map<string, Omit<DbSummary['projects'][number], 'scratch'>>()
        for (const row of queryProjects(quarterOf(from), quarterOf(to)).filter(counts)) {
          const agentId = String(row.agent_id) as AgentId
          const project = row.project === '' ? null : String(row.project)
          const key = `${agentId}\n${project ?? ''}`
          const sum = projects.get(key)
          if (sum) addParts(sum, parts(row, byModel))
          else projects.set(key, { agentId, project, ...parts(row, byModel) })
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
              const agentId = String(row.agent_id) as AgentId
              const key = `${hour}\n${agentId}`
              const sum = hours.get(key)
              if (sum) addParts(sum, parts(row, byModel))
              else hours.set(key, { hour, agentId, ...parts(row, byModel) })
            }
          })
        }
        return {
          days: [...days.values()],
          clock: [...hours.values()],
          models: [...models.values()],
          projects: [...projects.values()],
          pricesAsOf: PRICES.asOf,
        }
      },
      { days: [], clock: [], models: [], projects: [], pricesAsOf: PRICES.asOf },
    )
  }

  /** Each agent's sums over [from, to), for the counted sources. */
  totals(from: number, to: number, sources: SourceMap): (TokenParts & { agentId: AgentId })[] {
    return this.guard((sql) => {
      const agents = new Map<AgentId, TokenParts & { agentId: AgentId }>()
      for (const row of sql.totals
        .all(quarterOf(from), quarterOf(to))
        .filter((row) => sources[String(row.agent_id) as AgentId] === String(row.source))) {
        const agentId = String(row.agent_id) as AgentId
        const sum = agents.get(agentId)
        if (sum) addParts(sum, parts(row))
        else agents.set(agentId, { agentId, ...parts(row) })
      }
      return [...agents.values()]
    }, [])
  }

  stats(): SourceStats[] {
    return this.guard(
      (sql) =>
        sql.stats.all().map((row) => ({
          agentId: String(row.agent_id) as AgentId,
          source: String(row.source) as UsageSource,
          rows: num(row.rows),
          first: num(row.first) * QUARTER_MS,
          last: (num(row.last) + 1) * QUARTER_MS,
        })),
      [],
    )
  }

  /**
   * Returns per-turn usage breakdowns recorded by Kettu for one session, keyed by `turnEntryId`.
   * Uses a primary-key prefix range scan (`ob:<sessionId>:`) for fast hydration of legacy threads.
   * 传入可选 `turnEntryIds` 时在 SQL 层按对应主键范围精准裁剪，不传则保持全量查询行为。
   */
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

  /**
   * Returns aggregated Kettu-recorded usage for an Antigravity subagent stored under
   * `ob-sub:<agentId>:<acpSessionId>:` keys, enabling cost estimation in `sessions.usages()`.
   */
  subagentTurnUsage(agentId: AgentId, acpSessionId: string): TurnUsage | null {
    const norm = acpSessionId.trim().toLowerCase()
    if (!agentId || !norm) return null
    return this.guard((sql) => {
      const from = `ob-sub:${agentId}:${norm}:`
      const to = `ob-sub:${agentId}:${norm};`
      const rows = sql.sessionKettuRows.all(from, to)
      if (rows.length === 0) return null
      return buildTurnUsage(
        rows.map((row) => ({
          model: String(row.model),
          input: num(row.input),
          output: num(row.output),
          reasoning: row.reasoning === null ? null : num(row.reasoning),
          cacheRead: num(row.cache_read),
          cacheWrite: num(row.cache_write),
          cacheWrite1h: num(row.cache_write_1h),
          cost: row.cost === null || row.cost === undefined ? null : num(row.cost),
        })),
      )
    }, null)
  }

  /**
   * Works out what the messages of up to `limit` changed sessions leave out of their usage, and
   * brings the rows that hold it up to date. Returns how many rows changed and whether more
   * sessions wait. An agent no log was read for is left alone: Kettu's own record counts for it.
   */
  settle(limit: number): { changed: number; more: boolean } {
    return this.guard(
      (sql, db) => {
        let changed = 0
        let done = 0
        this.transaction(db, () => {
          for (const { agent_id } of sql.unsettledAgents.all()) {
            if (done >= limit) break
            const agentId = String(agent_id) as AgentId
            if (!sql.logRow.get(agentId)) continue
            for (const { session_id } of sql.unsettled.all(agentId, limit - done)) {
              changed += this.settleSession(sql, String(session_id), agentId)
              sql.settled.run(String(session_id))
              done++
            }
          }
        })
        return { changed, more: done >= limit }
      },
      { changed: 0, more: false },
    )
  }

  private settleSession(sql: Statements, sessionId: string, agentId: AgentId): number {
    const stored = new Map<string, UsageRow>()
    const messages: UsageRow[] = []
    for (const row of sql.claudeRows.all(sessionId).map(fromRow)) {
      if (row.key.startsWith(GAP_PREFIX)) stored.set(row.key, row)
      else messages.push(row)
    }
    const kin = sql.kin.all(sessionId).map((row) => String(row.other))
    for (const other of kin) {
      for (const row of sql.claudeRows.all(other).map(fromRow)) {
        if (!row.key.startsWith(GAP_PREFIX)) messages.push(row)
      }
    }
    let changed = 0
    const detectedUnknown = detectSessionUnknownUsage(messages)
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i]!
      if (msg.usageUnknown || !detectedUnknown.has(msg.key)) continue
      const next: UsageRow = { ...msg, usageUnknown: true }
      sql.markUnknown.run(msg.key)
      this.bucket(sql, msg, -1)
      this.bucket(sql, next, 1)
      messages[i] = next
      changed++
    }
    const totals = sql.totalsOf.all(sessionId)
    const session: SessionUsage = {
      sessionId,
      messages,
      turns: sql.kettuRows
        .all(sessionId)
        .map(fromRow)
        .filter((row) => harnessOf(row.agentId) === 'claude-code' && !isHiddenKey(row.key)),
      agentId: totals[0] ? (String(totals[0].agent_id) as AgentId) : agentId,
      project: totals[0]?.project ? String(totals[0].project) : null,
      totals: totals.map((row): RunningTotal => ({
        seq: num(row.seq),
        at: num(row.at),
        until: row.until === null ? null : num(row.until),
        start: row.start === null ? null : num(row.start),
        base: num(row.base) === 1,
        models: JSON.parse(String(row.models)) as ModelTotal[],
      })),
      shared: kin.length > 0,
    }
    for (const row of sessionGaps(session)) {
      const old = stored.get(row.key)
      stored.delete(row.key)
      if (old && sameUsage(old, row)) continue
      if (old) this.remove(sql, old)
      this.insert(sql, row)
      changed++
    }
    for (const row of stored.values()) {
      this.remove(sql, row)
      changed++
    }
    return changed
  }

  /**
   * Shows the requests Kettu made of an agent for itself among the agent's logs, where those do not
   * hold them. An agent that keeps such a session until Kettu removes it may have it read before or
   * after the record is shown; its log counts then. Returns how many rows changed.
   */
  settleHidden(agentId: AgentId): number {
    return this.guard((sql, db) => {
      if (!sql.logRow.get(agentId)) return 0
      const hidden = sql.hiddenRequests.all(agentId).filter((row) => isHiddenKey(String(row.key)))
      if (hidden.length === 0) return 0
      const logged = new Set(
        leavesNoLog(agentId)
          ? []
          : sql.recordedLogSessions.all(agentId, agentId).map((row) => String(row.session_id)),
      )
      let changed = 0
      this.transaction(db, () => {
        for (const row of hidden) {
          const shown = num(row.shown) === 1
          const inLog = row.session_id !== null && logged.has(String(row.session_id))
          if (inLog !== shown) continue
          const key = `${HIDDEN_PREFIX}${row.key}`
          const stored = fromRow(sql.row.get(shown ? key : String(row.key))!)
          if (shown) this.remove(sql, stored)
          else this.insert(sql, { ...stored, key, source: 'log', turn: 0, modelTurn: 0 })
          changed++
        }
      })
      return changed
    }, 0)
  }

  /** Forgets an agent's imported rows and cursors, so the next scan reads its logs afresh. */
  removeLogs(agentId: AgentId, includeAdded = !agentId.includes('~')): void {
    this.guard((sql, db) => {
      let deleted = 0
      this.transaction(db, () => {
        deleted += Number(sql.deleteRows.run('log', agentId).changes ?? 0)
        deleted += Number(sql.deleteBuckets.run('log', agentId).changes ?? 0)
        deleted += Number(sql.deleteCursors.run(agentId).changes ?? 0)
        sql.deleteTotals.run(agentId)
        if (harnessOf(agentId) === 'claude-code') sql.unsettleRecord.run(agentId)
        // Shared base readers (e.g. antigravity) also clear their added instances' rows and cursors.
        if (includeAdded && !agentId.includes('~')) {
          const prefix = `${agentId}~%`
          deleted += Number(sql.deleteRowsLike.run('log', prefix).changes ?? 0)
          deleted += Number(sql.deleteBucketsLike.run('log', prefix).changes ?? 0)
          deleted += Number(sql.deleteCursorsLike.run(prefix).changes ?? 0)
          sql.deleteTotalsLike.run(prefix)
          if (agentId === 'claude-code') sql.unsettleRecordLike.run(prefix)
        }
      })
      if (deleted > 0) this.reclaimDb(db)
    }, undefined)
  }

  /** The files a harness has read, its added instances' included. */
  cursorsOf(harness: string): { id: string; agentId: AgentId }[] {
    return this.guard(
      (sql) =>
        sql.harnessCursors
          .all(harness, `${harness}~%`)
          .map((row) => ({ id: String(row.id), agentId: String(row.agent_id) as AgentId })),
      [],
    )
  }

  /**
   * Removes the rows an agent stored from `files`, which belong to another now, and returns how
   * many. A row can stand for a request copied into a file the agent keeps, so all its files but
   * the `unread` ones are read again, which restores such a row.
   */
  releaseLogs(
    agentId: AgentId,
    files: readonly string[],
    keys: Iterable<string>,
    unread: ReadonlySet<string>,
  ): number {
    return this.guard((sql, db) => {
      let removed = 0
      this.transaction(db, () => {
        for (const key of keys) {
          const stored = sql.row.get(key)
          if (!stored) continue
          const row = fromRow(stored)
          if (row.source !== 'log' || row.agentId !== agentId) continue
          sql.deleteRow.run(key)
          this.bucket(sql, row, -1)
          removed++
        }
        const again = removed > 0 ? this.cursorsOf(agentId) : []
        for (const cursor of again) {
          if (cursor.agentId === agentId && !unread.has(cursor.id)) sql.deleteCursor.run(cursor.id)
        }
        for (const file of files) sql.deleteCursor.run(file)
      })
      return removed
    }, 0)
  }

  /** Deletes Kettu's own record; the imported logs stay. */
  clearRecord(): void {
    this.guard((sql, db) => {
      let deleted = 0
      this.transaction(db, () => {
        // What was worked out from the record goes with it.
        sql.unsettleGaps.run()
        for (const row of sql.hiddenRows.all().map(fromRow)) this.remove(sql, row)
        deleted += Number(sql.deleteSourceRows.run('kettu').changes ?? 0)
        deleted += Number(sql.deleteSourceBuckets.run('kettu').changes ?? 0)
      })
      if (deleted > 0) this.reclaimDb(db)
    }, undefined)
  }

  /**
   * Reclaims up to `pages` freelist pages incrementally when `auto_vacuum = INCREMENTAL` (2),
   * returning the auto_vacuum mode and freelist page counts before and after.
   */
  reclaim(pages = INCREMENTAL_VACUUM_PAGES): UsageReclaimResult {
    const noop: UsageReclaimResult = { autoVacuum: 0, before: 0, after: 0 }
    return this.guard((_sql, db) => this.reclaimDb(db, pages), noop)
  }

  /** Runs a non-blocking passive WAL checkpoint so reclaimed pages can truncate on disk. */
  checkpointPassive(): void {
    this.guard((_sql, db) => {
      db.exec('PRAGMA wal_checkpoint(PASSIVE)')
    }, undefined)
  }

  /** Folds the WAL into the file once it is over `minBytes`; false when a reader is in the way. */
  foldWal(minBytes?: number): boolean {
    return this.guard((_sql, db) => foldWal(db, this.file, minBytes), true)
  }

  /** Reads SQLite page and auto_vacuum metrics for diagnostics and tests. */
  pragmas(): { autoVacuum: number; pageCount: number; freelistCount: number } {
    return this.guard(
      (_sql, db) => ({
        autoVacuum: Number(db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum ?? 0),
        pageCount: Number(db.prepare('PRAGMA page_count').get()?.page_count ?? 0),
        freelistCount: Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0),
      }),
      { autoVacuum: 0, pageCount: 0, freelistCount: 0 },
    )
  }

  private reclaimDb(db: DatabaseSync, pages = INCREMENTAL_VACUUM_PAGES): UsageReclaimResult {
    const autoVacuum = Number(db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum ?? 0)
    const before = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0)
    if (autoVacuum !== AUTO_VACUUM_INCREMENTAL || before <= 0) {
      return { autoVacuum, before, after: before }
    }
    const count = Math.max(1, Math.trunc(pages))
    db.exec(`PRAGMA incremental_vacuum(${count})`)
    const after = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0)
    return { autoVacuum, before, after }
  }

  /** Releases unused SQLite page cache memory while idle; safe no-op if closed. */
  shrinkMemory(): void {
    if (!this.db) return
    try {
      this.db.exec('PRAGMA shrink_memory')
    } catch {
      // Ignore closed or unavailable handles during idle memory shrink.
    }
  }

  close(checkpoint = true): void {
    const db = this.db
    this.db = null
    this.sql = null
    if (!db) return
    try {
      if (checkpoint) {
        this.reclaimDb(db)
        foldWalToClose(db)
      }
    } finally {
      db.close()
    }
  }
}

function addParts(sum: TokenParts, add: TokenParts): void {
  sum.input += add.input
  sum.output += add.output
  sum.reasoning += add.reasoning
  sum.cacheRead += add.cacheRead
  sum.cacheWrite += add.cacheWrite
  sum.requests += add.requests
  const unknown = (sum.unknownRequests ?? 0) + (add.unknownRequests ?? 0)
  if (unknown > 0) sum.unknownRequests = unknown
  sum.turns += add.turns
  sum.unpricedTokens += add.unpricedTokens
  sum.cacheSaved += add.cacheSaved
  // Priced groups add up; the sum stays null while every group it holds is unpriced.
  if (add.cost !== null) sum.cost = (sum.cost ?? 0) + add.cost
}

/** Whether a worked-out row still says the same. */
function sameUsage(a: UsageRow, b: UsageRow): boolean {
  return (
    a.at === b.at &&
    a.agentId === b.agentId &&
    a.project === b.project &&
    a.input === b.input &&
    a.output === b.output &&
    a.cacheRead === b.cacheRead &&
    a.cacheWrite === b.cacheWrite &&
    a.cacheWrite1h === b.cacheWrite1h &&
    Boolean(a.usageUnknown) === Boolean(b.usageUnknown)
  )
}

function rowCost(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function fromRow(row: Row): UsageRow {
  return {
    key: String(row.key),
    source: String(row.source) as UsageSource,
    agentId: String(row.agent_id) as AgentId,
    sessionId: row.session_id === null ? null : String(row.session_id),
    project: row.project === null ? null : String(row.project),
    model: String(row.model),
    at: num(row.at),
    input: num(row.input),
    output: num(row.output),
    reasoning: row.reasoning === null ? null : num(row.reasoning),
    cacheRead: num(row.cache_read),
    cacheWrite: num(row.cache_write),
    cacheWrite1h: num(row.cache_write_1h),
    turn: num(row.turn),
    modelTurn: num(row.model_turn),
    cost: row.cost === null || row.cost === undefined ? null : num(row.cost),
    ...(num(row.usage_unknown) === 1 ? { usageUnknown: true } : {}),
  }
}
