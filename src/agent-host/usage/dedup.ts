// Deduplication between gateway records, agent logs, and Kettu's own turn records.
// Prefers exact provider response_id matching; falls back to conservative session/model/time/token
// matching only when response_id is unavailable, and never merges ambiguous candidates.

import { normalizeModel, rowTotal, type UsageRow } from './model'

/** Maximum clock skew for a session-confirmed fallback match between a log row and a gateway row. */
export const FALLBACK_WINDOW_MS = 30_000

/** Tighter clock skew when session ids cannot be linked directly (must also match project). */
export const UNLINKED_WINDOW_MS = 15_000

/** Window before a Kettu turn end to search for multi-request gateway turns. */
export const TURN_AGG_WINDOW_MS = 10 * 60_000

/** Slack after a Kettu turn end for late gateway timestamps. */
export const TURN_END_SLACK_MS = 30_000

export interface GatewayMatchCandidate {
  key: string
  agentId: string
  sessionId: string | null
  project: string | null
  /** Normalized requested model. */
  model: string
  /** Normalized served model when different from requested model. */
  servedModel: string | null
  at: number
  endAt: number
  responseId: string | null
  input: number
  output: number
  reasoning: number | null
  cacheRead: number
  cacheWrite: number
}

export interface SessionLinkLookup {
  /** Whether a Kettu session id (from gateway) links to an agent's own session id (from logs). */
  areSessionsLinked(gatewaySessionId: string, logSessionId: string): boolean
  /** Whether the gateway session has any known link to an agent session id. */
  hasSessionLink(gatewaySessionId: string): boolean
}

export function normalizeResponseId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/** Extracts Kettu's session id from a Kettu usage key (`ob:<sessionId>:<turnEntryId>:<model>`). */
export function parseKettuSessionId(key: string): string | null {
  if (!key.startsWith('ob:')) return null
  const nextColon = key.indexOf(':', 3)
  if (nextColon <= 3) return null
  return key.slice(3, nextColon)
}

export function gatewayModelsMatch(
  targetNormalizedModel: string,
  candidate: Pick<GatewayMatchCandidate, 'model' | 'servedModel'>,
): boolean {
  if (!targetNormalizedModel) return false
  if (candidate.model && candidate.model === targetNormalizedModel) return true
  if (candidate.servedModel && normalizeModel(candidate.servedModel) === targetNormalizedModel) {
    return true
  }
  return false
}

/** Exact token comparison for fallback deduplication (handles reasoning split vs folded output). */
export function tokensMatchExact(
  row: Pick<UsageRow, 'input' | 'output' | 'reasoning' | 'cacheRead' | 'cacheWrite'>,
  gw: Pick<GatewayMatchCandidate, 'input' | 'output' | 'reasoning' | 'cacheRead' | 'cacheWrite'>,
): boolean {
  if (rowTotal(row) <= 0) return false
  if (row.input !== gw.input) return false
  if (row.cacheRead !== gw.cacheRead) return false
  if (row.cacheWrite !== gw.cacheWrite) return false
  const rowReason = row.reasoning ?? 0
  const gwReason = gw.reasoning ?? 0
  if (row.output === gw.output && rowReason === gwReason) return true
  // One side folds reasoning into output while the other reports it apart (e.g. OpenCode).
  return row.output + rowReason === gw.output + gwReason && (rowReason > 0 || gwReason > 0)
}

function withinWindow(at: number, start: number, end: number, slackMs: number): boolean {
  const lo = Math.min(start, end) - slackMs
  const hi = Math.max(start, end) + slackMs
  return at >= lo && at <= hi
}

/**
 * Matches one agent log row against unclaimed gateway candidates.
 * Returns the unique matched gateway key, or null when no confident match exists.
 */
export function matchLogToGateway(
  logRow: UsageRow,
  candidates: readonly GatewayMatchCandidate[],
  links: SessionLinkLookup,
): string | null {
  if (logRow.source !== 'log' || !logRow.agentId) return null
  const logRespId = normalizeResponseId(logRow.responseId)

  // 1. Exact response_id match across any candidate.
  if (logRespId) {
    const exact = candidates.filter((c) => normalizeResponseId(c.responseId) === logRespId)
    if (exact.length === 1) return exact[0]!.key
    if (exact.length > 1) return null
  }

  // 2. Conservative fallback when response_id did not match (e.g. OpenCode or legacy Codex).
  // Never match two rows that both carry different response_ids.
  if (rowTotal(logRow) <= 0 || !logRow.model) return null
  const matches: GatewayMatchCandidate[] = []
  for (const gw of candidates) {
    if (gw.agentId !== logRow.agentId) continue
    const gwRespId = normalizeResponseId(gw.responseId)
    if (logRespId && gwRespId && logRespId !== gwRespId) continue
    if (!gatewayModelsMatch(logRow.model, gw)) continue
    if (!tokensMatchExact(logRow, gw)) continue

    const sessionConfirmed =
      (logRow.sessionId !== null && gw.sessionId !== null && logRow.sessionId === gw.sessionId) ||
      (logRow.sessionId !== null &&
        gw.sessionId !== null &&
        links.areSessionsLinked(gw.sessionId, logRow.sessionId))

    if (sessionConfirmed) {
      if (withinWindow(logRow.at, gw.at, gw.endAt, FALLBACK_WINDOW_MS)) {
        matches.push(gw)
      }
      continue
    }

    // If the gateway session is already linked to a different agent session, never cross-match.
    if (gw.sessionId && logRow.sessionId && links.hasSessionLink(gw.sessionId)) continue

    // Without a session link, require the same non-empty project and a tighter time window.
    if (
      logRow.project &&
      gw.project &&
      logRow.project === gw.project &&
      withinWindow(logRow.at, gw.at, gw.endAt, UNLINKED_WINDOW_MS)
    ) {
      matches.push(gw)
    }
  }

  return matches.length === 1 ? matches[0]!.key : null
}

/**
 * Matches one Kettu turn row (`source === 'kettu'`) against unclaimed gateway rows for the same
 * agent, session, and model. Supports both single-request turns (1:1) and multi-request turns
 * whose summed token counts match the Kettu turn row exactly.
 */
export function matchKettuToGateways(
  kettuRow: UsageRow,
  candidates: readonly GatewayMatchCandidate[],
): string[] | null {
  if (kettuRow.source !== 'kettu' || !kettuRow.agentId || rowTotal(kettuRow) <= 0) return null
  const kettuRespId = normalizeResponseId(kettuRow.responseId)
  if (kettuRespId) {
    const exact = candidates.filter((c) => normalizeResponseId(c.responseId) === kettuRespId)
    if (exact.length === 1) return [exact[0]!.key]
    if (exact.length > 1) return null
  }

  const kettuSessionId = parseKettuSessionId(kettuRow.key)
  const acpSessionId = kettuRow.sessionId
  const sameSession = (gw: GatewayMatchCandidate): boolean => {
    if (!gw.sessionId) return false
    return (
      gw.sessionId === kettuSessionId || (acpSessionId !== null && gw.sessionId === acpSessionId)
    )
  }

  const scoped = candidates.filter(
    (gw) =>
      gw.agentId === kettuRow.agentId &&
      sameSession(gw) &&
      gatewayModelsMatch(kettuRow.model, gw) &&
      gw.at >= kettuRow.at - TURN_AGG_WINDOW_MS &&
      gw.at <= kettuRow.at + TURN_END_SLACK_MS,
  )
  if (scoped.length === 0) return null

  // 1. Single-request 1:1 exact match.
  const singles = scoped.filter(
    (gw) => withinWindow(kettuRow.at, gw.at, gw.endAt, 120_000) && tokensMatchExact(kettuRow, gw),
  )
  if (singles.length === 1) return [singles[0]!.key]
  if (singles.length > 1) return null

  // 2. Multi-request turn aggregation: walk backwards from the turn end and check whether a
  // contiguous suffix of unclaimed gateway requests sums to the exact Kettu turn token vector.
  const ordered = [...scoped].sort((a, b) => b.at - a.at || b.key.localeCompare(a.key))
  let input = 0
  let output = 0
  let reasoning = 0
  let cacheRead = 0
  let cacheWrite = 0
  const picked: string[] = []
  const targetReason = kettuRow.reasoning ?? 0
  const targetOutPlusReason = kettuRow.output + targetReason

  for (const gw of ordered) {
    input += gw.input
    output += gw.output
    reasoning += gw.reasoning ?? 0
    cacheRead += gw.cacheRead
    cacheWrite += gw.cacheWrite
    picked.push(gw.key)

    if (
      input > kettuRow.input ||
      cacheRead > kettuRow.cacheRead ||
      cacheWrite > kettuRow.cacheWrite ||
      output + reasoning > targetOutPlusReason
    ) {
      break
    }

    if (
      picked.length >= 2 &&
      input === kettuRow.input &&
      cacheRead === kettuRow.cacheRead &&
      cacheWrite === kettuRow.cacheWrite &&
      ((output === kettuRow.output && reasoning === targetReason) ||
        (output + reasoning === targetOutPlusReason && (reasoning > 0 || targetReason > 0)))
    ) {
      return picked
    }
  }

  return null
}
