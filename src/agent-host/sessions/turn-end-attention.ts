// Decides whether a session's `turn-ended` attention event stays quiet while it still waits for
// work it handed out (local reporting sub-sessions, paired-host dispatches, or Bot work/handoffs).

import { isExternalStarter } from '@shared/external-mcp'
import { isPluginStarter } from '@shared/plugins'
import type { FromSession, StopReason, ThreadState } from '@shared/thread'
import type { SessionRecord } from '../storage'
import type { Live, Turn } from './live'
import { hasReportableWorkForStarter } from './routine-children'

export interface TurnEndAttentionHost {
  getLive(sessionId: string): Live | undefined
  allLive(): Iterable<Live>
  allRecords(): Iterable<SessionRecord>
  isArchived(record: SessionRecord): boolean
  hasOwedReports(sessionId: string): boolean
  reportsPaused(sessionId: string): boolean
  workOpen(live: Live, ownTurn: boolean): boolean
  reportableCallerOf(live: Live, entryId: string): { starterId: string; senderKey: string } | null
  hasOpenReportingDispatchFrom?(sessionId: string): boolean
  hasOpenReportingBotWorkFrom?(sessionId: string): boolean
}

/**
 * Resolves the local caller session id when `from` represents an agent delegation (`start_session`,
 * `send_message`, or `switch_session_agent` follow-up) that requested a completion report, or null
 * when `report: false`, cross-host, report-triggered, synthetic event, or non-session caller.
 */
export function delegatedWorkCallerOf(
  from: FromSession | undefined,
  targetSessionId: string,
): string | null {
  if (!from) return null
  if (from.report === false) return null
  if (from.ended !== undefined || from.event !== undefined || from.hostId) return null
  const starterId = from.sessionId
  if (!starterId || starterId === targetSessionId) return null
  if (isExternalStarter(starterId) || isPluginStarter(starterId)) return null
  return starterId
}

/** Whether `turn` began from a completion report (`from.ended` set) and was not taken over by a direct user steer. */
export function turnStartedByReport(
  thread: Pick<ThreadState, 'byId'>,
  turn: Pick<Turn, 'entryId' | 'userSteered'>,
): boolean {
  if (turn.userSteered === true) return false
  const entry = turn.entryId ? thread.byId[turn.entryId] : undefined
  return entry?.kind === 'user' && entry.from?.ended !== undefined
}

/**
 * Whether `turn` is eligible to stay quiet on `turn-ended` while delegated work remains open:
 * either the turn itself handed reporting work out, a completion report started it, or it resumed
 * an interrupted turn that already satisfied one of those two conditions before a restart.
 */
export function turnIsQuietWhileWaiting(
  thread: Pick<ThreadState, 'byId'>,
  turn: Pick<Turn, 'entryId' | 'delegatedWork' | 'resumedQuietWhileWaiting' | 'userSteered'>,
): boolean {
  if (turn.delegatedWork === true) return true
  if (turn.userSteered === true) return false
  if (turn.resumedQuietWhileWaiting === true) return true
  return turnStartedByReport(thread, turn)
}

/** Whether `live` already has a completion report queued locally to wake its next turn. */
export function hasQueuedCompletionReport(
  live: Pick<Live, 'pendingInterSession' | 'thread'>,
): boolean {
  if (live.pendingInterSession.some((item) => item.from?.ended !== undefined)) return true
  if (
    !live.thread.session.queuePaused &&
    live.thread.session.queue.some((item) => item.from?.ended !== undefined)
  ) {
    return true
  }
  return false
}

/**
 * Whether `sessionId` still waits for at least one reporting piece of delegated work or a queued /
 * in-flight completion report:
 * - queued or in-flight completion reports (`reportsOwed`, `pendingInterSession`, unpaused `queue`)
 * - local reporting sub-sessions and local sessions messaged with `report: true` (plus deferred idle reports)
 * - paired-host reporting dispatches (`SessionDispatcher.hasOpenDispatchFrom(..., { reportingOnly: true })`)
 * - Bot work sessions and outgoing handoffs (`BotManager.hasOpenWorkFrom(..., { reportingOnly: true })`)
 */
export function hasOpenDelegatedWork(host: TurnEndAttentionHost, sessionId: string): boolean {
  return hasOpenSessionReports(host, sessionId) || !!host.hasOpenReportingBotWorkFrom?.(sessionId)
}

export function hasOpenSessionReports(host: TurnEndAttentionHost, sessionId: string): boolean {
  if (host.hasOwedReports(sessionId)) return true
  const own = host.getLive(sessionId)
  if (own && hasQueuedCompletionReport(own)) return true

  if (!host.reportsPaused(sessionId)) {
    for (const record of host.allRecords()) {
      if (record.id === sessionId || record.origin === 'subagent') continue
      if (host.isArchived(record)) continue
      if (record.pendingIdleReports?.some((item) => item.starterId === sessionId)) return true
    }
    for (const childLive of host.allLive()) {
      if (childLive.id === sessionId || childLive.record.origin === 'subagent') continue
      if (childLive.closing || childLive.removing) continue
      if (host.isArchived(childLive.record)) continue
      if (
        host.workOpen(childLive, true) &&
        hasReportableWorkForStarter(host, childLive, sessionId)
      ) {
        return true
      }
    }
    if (host.hasOpenReportingDispatchFrom?.(sessionId)) return true
  }

  return false
}

/**
 * Whether `turn-ended` attention (desktop notification, sound, mobile push) should stay quiet at
 * the end of `turn` (or when entering background wait). Does not affect unread dots, failures,
 * approvals, questions, or non-`end_turn` stops.
 */
export function shouldSuppressTurnEndedAttention(
  host: TurnEndAttentionHost,
  live: Pick<Live, 'id' | 'record' | 'thread'>,
  turn: Pick<Turn, 'entryId' | 'delegatedWork' | 'resumedQuietWhileWaiting' | 'userSteered'>,
  stopReason: StopReason,
): boolean {
  if (stopReason !== 'end_turn') return false
  if (live.record.origin === 'subagent') return false
  if (!turnIsQuietWhileWaiting(live.thread, turn)) return false
  return hasOpenDelegatedWork(host, live.id)
}
