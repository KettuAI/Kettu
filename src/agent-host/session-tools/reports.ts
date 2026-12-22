// What a session is told of one that worked for it.

import type { ReportPendingWork } from '@shared/host-dispatch'
import {
  formatRetryAtIso,
  sanitizeSessionEndedFailure,
  type SessionEndedFailure,
} from '@shared/session-failure'
import type { StopReason } from '@shared/thread'
import { count } from './text'
import { listed } from './errors'

/**
 * Formats the allowlisted failure-reason and explicit-source retry-after suffix appended to a
 * failed sub-session report (`stopReason === null`). Returns an empty string when the failure is
 * absent or not in the strict allowlist, ensuring raw error prose never crosses to parent prompts.
 */
export function formatReportFailureSuffix(
  failure?: SessionEndedFailure | null,
  options?: { timeZone?: string; now?: number },
): string {
  const sanitized = sanitizeSessionEndedFailure(failure, options?.now)
  if (!sanitized) return ''
  const retryText =
    sanitized.retryAt !== undefined ? formatRetryAtIso(sanitized.retryAt, options?.timeZone) : null
  return retryText !== null
    ? ` (reason: ${sanitized.reason}; retry after ${retryText})`
    : ` (reason: ${sanitized.reason})`
}

/**
 * Formats a count-only `ReportPendingWork` snapshot into a safe plain-English clause for parent
 * wake-up reports (never interpolating untrusted titles, commands, or agent prose).
 */
function formatReportPendingWork(pending?: ReportPendingWork | null): string {
  if (!pending) return ''
  const parts: string[] = []
  if (pending.waitingRequests > 0) {
    parts.push(`${count(pending.waitingRequests, 'request', 'requests')} waiting for the user`)
  }
  if ((pending.descendantTurns ?? 0) > 0) {
    parts.push(`${count(pending.descendantTurns!, 'child turn', 'child turns')} still running`)
  }
  if ((pending.commands ?? 0) > 0) {
    parts.push(count(pending.commands!, 'background command', 'background commands'))
  }
  if ((pending.tasks ?? 0) > 0) {
    parts.push(count(pending.tasks!, 'background task', 'background tasks'))
  }
  if ((pending.monitors ?? 0) > 0) {
    parts.push(count(pending.monitors!, 'background monitor', 'background monitors'))
  }
  if ((pending.subagents ?? 0) > 0) {
    parts.push(count(pending.subagents!, 'running subagent', 'running subagents'))
  }
  if ((pending.scheduled ?? 0) > 0) {
    parts.push(count(pending.scheduled!, 'scheduled job', 'scheduled jobs'))
  }
  if (pending.unnamed) {
    parts.push('background work')
  }
  return listed(parts)
}

/**
 * What a session is told when a turn it asked a started session for ends. It goes in as a user
 * message, so it holds nothing another agent wrote, not even the title it may give its session:
 * the reply is read through get_session. When a turn fails with a reliably classified allowlisted
 * reason, only that enum category and an explicit-source RFC 3339 retry-after timestamp are added.
 * When pending user requests or active background work remain, only count-based summaries are
 * added so the parent never mistakes a waiting session for an idle one.
 */
export function reportText(
  agent: string,
  sessionId: string,
  stopReason: StopReason | null,
  round?: number,
  failure?: SessionEndedFailure | null,
  options?: { timeZone?: string; now?: number; pendingWork?: ReportPendingWork | null },
): string {
  const turnLabel =
    typeof round === 'number' && Number.isSafeInteger(round) && round >= 1
      ? `the turn (round ${round})`
      : 'the turn'
  const pendingSummary = formatReportPendingWork(options?.pendingWork)
  if (stopReason === 'cancelled') {
    if (pendingSummary !== '') {
      return (
        `Kettu: ${turnLabel} you asked the ${agent} session ${sessionId} for was stopped (cancelled; partial/incomplete), ` +
        `and it is not idle: it still has ${pendingSummary}. ` +
        'Do not treat it as completed or modify shared files until remaining work ends or you stop it with stop_session (cascade: true); ' +
        'inspect with get_session if relevant.'
      )
    }
    return (
      `Kettu: ${turnLabel} you asked the ${agent} session ${sessionId} for was stopped (cancelled; partial/incomplete). ` +
      'Do not treat it as completed or start duplicate follow-up work unless needed; inspect with get_session if relevant.'
    )
  }
  const how =
    stopReason === 'end_turn'
      ? 'has ended'
      : stopReason === 'refusal'
        ? 'ended in a refusal'
        : stopReason === null
          ? `failed${formatReportFailureSuffix(failure, options)}`
          : 'ended at a limit'
  if (pendingSummary !== '') {
    return (
      `Kettu: ${turnLabel} you asked the ${agent} session ${sessionId} for ${how}, ` +
      `but it is not idle: it still has ${pendingSummary}. ` +
      'Do not assume it is finished or modify shared files until that resolves or you stop it with stop_session (cascade: true). ' +
      'Read its reply with get_session.'
    )
  }
  return (
    `Kettu: ${turnLabel} you asked the ${agent} session ${sessionId} for ${how}. ` +
    'Read its reply with get_session.'
  )
}

/**
 * Formats a cross-host sub-session completion or failure report using the same allowlisted failure
 * and count-only pending-work summary rules as local `reportText`.
 */
export function crossHostReportText(
  params: {
    targetAgentName: string
    targetSessionId: string
    targetHostId: string
    targetHostName: string
    stopReason: StopReason | null
    round?: number
    failure?: SessionEndedFailure | null
    pendingWork?: ReportPendingWork | null
  },
  options?: { timeZone?: string; now?: number },
): string {
  const turnLabel =
    typeof params.round === 'number' && Number.isSafeInteger(params.round) && params.round >= 1
      ? `the turn (round ${params.round})`
      : 'the turn'
  const pendingSummary = formatReportPendingWork(params.pendingWork)
  if (params.stopReason === 'cancelled') {
    if (pendingSummary !== '') {
      return (
        `Kettu: ${turnLabel} you asked the ${params.targetAgentName} session ${params.targetSessionId} ` +
        `on host "${params.targetHostName}" (${params.targetHostId}) for was stopped (cancelled; partial/incomplete), ` +
        `and it is not idle: it still has ${pendingSummary}. ` +
        'Do not treat it as completed or modify shared files until remaining work ends or you stop it with ' +
        `stop_session(host: "${params.targetHostId}", id: "${params.targetSessionId}", cascade: true); ` +
        `inspect with get_session(host: "${params.targetHostId}", id: "${params.targetSessionId}") if relevant.`
      )
    }
    return (
      `Kettu: ${turnLabel} you asked the ${params.targetAgentName} session ${params.targetSessionId} ` +
      `on host "${params.targetHostName}" (${params.targetHostId}) for was stopped (cancelled; partial/incomplete). ` +
      'Do not treat it as completed or start duplicate follow-up work unless needed; inspect with ' +
      `get_session(host: "${params.targetHostId}", id: "${params.targetSessionId}") if relevant.`
    )
  }
  const how =
    params.stopReason === 'end_turn'
      ? 'has ended'
      : params.stopReason === 'refusal'
        ? 'ended in a refusal'
        : params.stopReason === null
          ? `failed${formatReportFailureSuffix(params.failure, options)}`
          : 'ended at a limit'
  if (pendingSummary !== '') {
    return (
      `Kettu: ${turnLabel} you asked the ${params.targetAgentName} session ${params.targetSessionId} ` +
      `on host "${params.targetHostName}" (${params.targetHostId}) for ${how}, ` +
      `but it is not idle: it still has ${pendingSummary}. ` +
      'Do not assume it is finished or modify shared files until that resolves or you stop it with ' +
      `stop_session(host: "${params.targetHostId}", id: "${params.targetSessionId}", cascade: true). ` +
      `Read its reply with get_session(host: "${params.targetHostId}", id: "${params.targetSessionId}").`
    )
  }
  return (
    `Kettu: ${turnLabel} you asked the ${params.targetAgentName} session ${params.targetSessionId} ` +
    `on host "${params.targetHostName}" (${params.targetHostId}) for ${how}. ` +
    `Read its reply with get_session(host: "${params.targetHostId}", id: "${params.targetSessionId}").`
  )
}

/**
 * Combines multiple child-session completion reports into one prompt delivered in a single
 * turn or steering injection instead of serializing N separate model round-trips.
 */
export function combineReportTexts(texts: readonly string[]): string {
  if (texts.length <= 1) return texts[0] ?? ''
  return [
    `Kettu: ${texts.length} sessions you started have finished. Read their replies with get_session:`,
    ...texts.map((text, index) => `${index + 1}. ${text}`),
  ].join('\n')
}
