// Generic detection of estimated or unknown gateway usage in Claude Code transcripts, session
// gap rows, and stored historical records. Never reads or couples to third-party gateway logs.

import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { canonicalModel, QUARTER_MS, type UsageRow } from './model'

/** Minimum uncached input tokens for a zero-output gap or stored row without transcript content. */
export const UNKNOWN_ZERO_OUTPUT_MIN_INPUT = 10_000
/** Minimum uncached input tokens for a session context-spike anomaly (catches non-zero output too). */
export const UNKNOWN_SPIKE_MIN_INPUT = 20_000
/** Minimum cached prefix shared across turns to prove the conversation was not compacted/reset. */
export const UNKNOWN_SPIKE_MIN_CACHE_READ = 10_000
/** Minimum uncached input tokens for a trailing anomaly continuing an unknown-usage run. */
export const UNKNOWN_TRAILING_MIN_INPUT = 50_000

const TERMINAL_OUTPUT_STOP_REASONS = new Set(['tool_use', 'max_tokens', 'stop_sequence'])
const OUTPUT_CONTENT_BLOCK_TYPES = new Set(['tool_use', 'server_tool_use', 'mcp_tool_use'])

/** Minimal row projection needed to evaluate session-level context-spike heuristics. */
export interface UnknownUsageCandidate {
  key: string
  model: string
  at: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  usageUnknown?: boolean
}

function contextTokensOf(
  row: Pick<UnknownUsageCandidate, 'input' | 'cacheRead' | 'cacheWrite'>,
): number {
  return row.input + row.cacheRead + row.cacheWrite
}

/** Whether a message or usage payload carries an explicit unknown/estimated usage flag. */
export function hasExplicitUnknownUsage(
  message: { usage_unknown?: unknown } | null | undefined,
  usage: { usage_unknown?: unknown; unknown?: unknown; estimated?: unknown } | null | undefined,
): boolean {
  return (
    usage?.usage_unknown === true ||
    usage?.unknown === true ||
    usage?.estimated === true ||
    message?.usage_unknown === true
  )
}

/** Whether an assistant `message.content` field contains actual generated output. */
export function hasGeneratedOutputContent(content: unknown): boolean {
  if (typeof content === 'string') return content.trim().length > 0
  if (!Array.isArray(content)) return false
  for (const item of content) {
    if (!item || typeof item !== 'object') continue
    const block = item as {
      type?: unknown
      text?: unknown
      thinking?: unknown
      data?: unknown
    }
    if (typeof block.type === 'string' && OUTPUT_CONTENT_BLOCK_TYPES.has(block.type)) return true
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0) {
      return true
    }
    if (
      block.type === 'thinking' &&
      typeof block.thinking === 'string' &&
      block.thinking.trim().length > 0
    ) {
      return true
    }
    if (
      block.type === 'redacted_thinking' &&
      typeof block.data === 'string' &&
      block.data.trim().length > 0
    ) {
      return true
    }
  }
  return false
}

/** Whether `stop_reason` mathematically requires non-zero generated output tokens. */
export function isTerminalOutputStopReason(stopReason: string | null): boolean {
  return stopReason !== null && TERMINAL_OUTPUT_STOP_REASONS.has(stopReason)
}

/**
 * Whether an assistant message reporting zero output tokens is actually unknown/estimated gateway
 * usage because it returned generated output content or a terminal output stop reason.
 */
export function isZeroOutputUnknownUsage(input: {
  output: number
  stopReason: string | null
  hasOutputContent: boolean
  isApiError?: boolean
  isSyntheticModel?: boolean
}): boolean {
  if (input.isApiError || input.isSyntheticModel || input.output > 0) return false
  return input.hasOutputContent || isTerminalOutputStopReason(input.stopReason)
}

/**
 * Detects requests with estimated/unknown gateway usage within one session's chronological
 * messages, including requests with non-zero output whose uncached `input_tokens` spikes far above
 * the next turn's total context while the same prompt-cache prefix survives across turns.
 */
export function detectSessionUnknownUsage(
  rows: readonly UnknownUsageCandidate[],
  options?: { forStoredRows?: boolean },
): Set<string> {
  const unknown = new Set<string>()
  const byModel = new Map<string, UnknownUsageCandidate[]>()
  for (const row of rows) {
    if (row.usageUnknown) unknown.add(row.key)
    const model = canonicalModel(row.model)
    const list = byModel.get(model)
    if (list) list.push(row)
    else byModel.set(model, [row])
  }

  for (const group of byModel.values()) {
    const ordered = [...group].sort((a, b) => a.at - b.at)
    if (options?.forStoredRows) {
      for (const row of ordered) {
        if (row.output === 0 && row.input >= UNKNOWN_ZERO_OUTPUT_MIN_INPUT) {
          unknown.add(row.key)
        }
      }
    }

    // Track the most recent known-normal cache read before each index.
    const prevNormalCache: number[] = new Array<number>(ordered.length).fill(0)
    let seenCache = 0
    for (let i = 0; i < ordered.length; i++) {
      prevNormalCache[i] = seenCache
      const row = ordered[i]!
      if (!unknown.has(row.key)) seenCache = row.cacheRead
    }

    // Backward pass catches arbitrary-length consecutive runs of estimated-input spikes followed
    // by a normal request whose prompt cache prefix survived intact.
    let nextNormal: UnknownUsageCandidate | null = null
    for (let i = ordered.length - 1; i >= 0; i--) {
      const row = ordered[i]!
      if (unknown.has(row.key)) continue
      if (nextNormal !== null) {
        const nextCtx = contextTokensOf(nextNormal)
        const cachePreserved =
          (row.cacheRead >= UNKNOWN_SPIKE_MIN_CACHE_READ &&
            nextNormal.cacheRead >= row.cacheRead * 0.8) ||
          (prevNormalCache[i]! >= UNKNOWN_SPIKE_MIN_CACHE_READ &&
            nextNormal.cacheRead >= prevNormalCache[i]! * 0.8)
        if (
          cachePreserved &&
          row.input >= UNKNOWN_SPIKE_MIN_INPUT &&
          row.input > nextCtx * 1.5 &&
          row.input > nextNormal.input * 4
        ) {
          unknown.add(row.key)
          continue
        }
      }
      nextNormal = row
    }

    // Forward pass catches a trailing estimated-input request (with non-zero output) immediately
    // continuing an unknown-usage run at the end of a session.
    let lastNormal: UnknownUsageCandidate | null = null
    let prevWasUnknown = false
    for (const row of ordered) {
      if (unknown.has(row.key)) {
        prevWasUnknown = true
        continue
      }
      if (
        prevWasUnknown &&
        lastNormal !== null &&
        row.input >= UNKNOWN_TRAILING_MIN_INPUT &&
        row.input > contextTokensOf(lastNormal) * 2 &&
        row.cacheRead >= UNKNOWN_SPIKE_MIN_CACHE_READ &&
        row.cacheRead >= lastNormal.cacheRead * 0.8 &&
        row.cacheRead <= Math.max(contextTokensOf(lastNormal), 1) * 1.25
      ) {
        unknown.add(row.key)
        prevWasUnknown = true
        continue
      }
      lastNormal = row
      prevWasUnknown = false
    }
  }

  return unknown
}

/**
 * Whether a computed `claude-gap:` row represents estimated/unknown gateway usage rather than real
 * unlogged requests (such as permission checks).
 */
export function isUnknownGapRow(
  tokens: Pick<UsageRow, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>,
  context: { hasUnknownInSpan: boolean; baselineContext: number | null },
): boolean {
  if (tokens.output === 0) {
    if (tokens.input >= UNKNOWN_ZERO_OUTPUT_MIN_INPUT) return true
    if (context.hasUnknownInSpan && (tokens.input > 0 || tokens.cacheRead > 0)) return true
  }
  if (
    context.hasUnknownInSpan &&
    context.baselineContext !== null &&
    tokens.input >= UNKNOWN_SPIKE_MIN_INPUT &&
    tokens.input > context.baselineContext * 2 &&
    tokens.cacheRead === 0 &&
    tokens.cacheWrite === 0
  ) {
    return true
  }
  return false
}

/** Baseline known-normal context tokens across a session's messages (preferring matching model). */
export function baselineSessionContext(
  messages: readonly Pick<
    UsageRow,
    'model' | 'input' | 'cacheRead' | 'cacheWrite' | 'usageUnknown'
  >[],
  model: string,
): number | null {
  const target = canonicalModel(model)
  let sameModelMax = 0
  let anyModelMax = 0
  for (const row of messages) {
    if (row.usageUnknown) continue
    const ctx = contextTokensOf(row)
    if (ctx <= 0) continue
    if (ctx > anyModelMax) anyModelMax = ctx
    if (canonicalModel(row.model) === target && ctx > sameModelMax) sameModelMax = ctx
  }
  if (sameModelMax > 0) return sameModelMax
  return anyModelMax > 0 ? anyModelMax : null
}

type SqlRow = Record<string, SQLOutputValue>
const num = (value: SQLOutputValue | undefined): number => Number(value ?? 0)

/**
 * Version 11 tracks requests whose reported gateway usage is unknown/estimated separately from
 * token, cost, and cache totals:
 * - Adds `usage.usage_unknown` and `buckets.unknown_requests`.
 * - Recalculates previously imported Claude Code rows and gap rows in place so history whose log
 *   files were already removed is cleaned immediately.
 * - Resets Claude Code log cursors and marks Claude Code sessions unsettled so remaining logs
 *   re-scan with full transcript fields and recompute gaps cleanly.
 */
export function upgradeUsageDbToV11(db: DatabaseSync): void {
  for (const [table, column] of [
    ['usage', 'usage_unknown'],
    ['buckets', 'unknown_requests'],
  ]) {
    const columns = db.prepare('SELECT name FROM pragma_table_info(?)').all(table!)
    if (columns.some((info) => info.name === column)) continue
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`)
  }

  const rows = db
    .prepare(
      `SELECT key, agent_id, session_id, model, at, input, output, cache_read, cache_write, usage_unknown
       FROM usage
       WHERE source = 'log' AND key >= 'claude' AND key < 'claudf'
       ORDER BY agent_id, session_id, at, key`,
    )
    .all() as SqlRow[]

  interface StoredGroup {
    agentId: string
    messages: UnknownUsageCandidate[]
    gaps: UnknownUsageCandidate[]
  }

  const groups = new Map<string, StoredGroup>()
  for (const row of rows) {
    const key = String(row.key)
    const agentId = String(row.agent_id)
    const sessionId = row.session_id === null ? '' : String(row.session_id)
    const groupKey = `${agentId}\0${sessionId}`
    let group = groups.get(groupKey)
    if (!group) {
      group = { agentId, messages: [], gaps: [] }
      groups.set(groupKey, group)
    }
    const candidate: UnknownUsageCandidate = {
      key,
      model: String(row.model),
      at: num(row.at),
      input: num(row.input),
      output: num(row.output),
      cacheRead: num(row.cache_read),
      cacheWrite: num(row.cache_write),
      usageUnknown: num(row.usage_unknown) === 1,
    }
    if (key.startsWith('claude-gap:')) group.gaps.push(candidate)
    else group.messages.push(candidate)
  }

  const markUnknown = db.prepare('UPDATE usage SET usage_unknown = 1 WHERE key = ?')
  const affectedAgents = new Set<string>()

  for (const group of groups.values()) {
    const unknownMsgs = detectSessionUnknownUsage(group.messages, { forStoredRows: true })
    const messagesWithFlag = group.messages.map((msg) => ({
      ...msg,
      usageUnknown: unknownMsgs.has(msg.key),
    }))
    const hasUnknownMsg = unknownMsgs.size > 0
    for (const msg of group.messages) {
      if (!msg.usageUnknown && unknownMsgs.has(msg.key)) {
        markUnknown.run(msg.key)
        affectedAgents.add(group.agentId)
      }
    }
    for (const gap of group.gaps) {
      if (gap.usageUnknown) continue
      const baseline = baselineSessionContext(messagesWithFlag, gap.model)
      if (isUnknownGapRow(gap, { hasUnknownInSpan: hasUnknownMsg, baselineContext: baseline })) {
        markUnknown.run(gap.key)
        affectedAgents.add(group.agentId)
      }
    }
  }

  if (affectedAgents.size > 0) {
    const deleteAgentBuckets = db.prepare(
      "DELETE FROM buckets WHERE source = 'log' AND agent_id = ?",
    )
    const rebuildAgentBuckets = db.prepare(`
      INSERT INTO buckets (quarter, source, agent_id, model, project, reported, rows, input,
        output, reasoning, cache_read, cache_write, cache_write_1h, turns, cost, model_turns,
        unknown_requests)
      SELECT
        CASE WHEN at >= 0 THEN CAST(at / ${QUARTER_MS} AS INTEGER)
             ELSE CAST((at - ${QUARTER_MS - 1}) / ${QUARTER_MS} AS INTEGER) END,
        source,
        agent_id,
        model,
        COALESCE(project, ''),
        CASE WHEN usage_unknown = 1 OR cost IS NULL THEN 0 ELSE 1 END,
        SUM(CASE WHEN usage_unknown = 1 THEN 0 ELSE 1 END),
        SUM(CASE WHEN usage_unknown = 1 THEN 0 ELSE input END),
        SUM(CASE WHEN usage_unknown = 1 THEN 0 ELSE output END),
        SUM(CASE WHEN usage_unknown = 1 THEN 0 ELSE COALESCE(reasoning, 0) END),
        SUM(CASE WHEN usage_unknown = 1 THEN 0 ELSE cache_read END),
        SUM(CASE WHEN usage_unknown = 1 THEN 0 ELSE cache_write END),
        SUM(CASE WHEN usage_unknown = 1 THEN 0 ELSE cache_write_1h END),
        SUM(CASE WHEN usage_unknown = 1 THEN 0 ELSE turn END),
        SUM(CASE WHEN usage_unknown = 1 THEN 0 ELSE COALESCE(cost, 0) END),
        SUM(CASE WHEN usage_unknown = 1 THEN 0 ELSE model_turn END),
        SUM(CASE WHEN usage_unknown = 1 THEN 1 ELSE 0 END)
      FROM usage
      WHERE source = 'log' AND agent_id = ?
      GROUP BY
        CASE WHEN at >= 0 THEN CAST(at / ${QUARTER_MS} AS INTEGER)
             ELSE CAST((at - ${QUARTER_MS - 1}) / ${QUARTER_MS} AS INTEGER) END,
        source,
        agent_id,
        model,
        COALESCE(project, ''),
        CASE WHEN usage_unknown = 1 OR cost IS NULL THEN 0 ELSE 1 END
    `)
    for (const agentId of affectedAgents) {
      deleteAgentBuckets.run(agentId)
      rebuildAgentBuckets.run(agentId)
    }
  }

  db.exec(`
    DELETE FROM cursors WHERE agent_id = 'claude-code' OR agent_id LIKE 'claude-code~%';
    INSERT OR IGNORE INTO unsettled (session_id, agent_id)
      SELECT session_id, MIN(agent_id) FROM usage
      WHERE session_id IS NOT NULL
        AND (agent_id = 'claude-code' OR agent_id LIKE 'claude-code~%')
      GROUP BY session_id;
  `)
}
