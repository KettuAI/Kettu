// Checks whether an `allowSubsessions: true` routine session still has active `report: true`
// local child sessions or queued/in-flight completion reports waiting to wake a summary turn.

import type { FromSession } from '@shared/thread'
import type { SessionRecord } from '../storage'
import type { Live } from './live'
import { workedOn } from './resume'

export interface RoutineChildCheckHost {
  getLive(sessionId: string): Live | undefined
  outcomeOwed(sessionId: string): boolean
  cascadeDescendants(sessionId: string): SessionRecord[]
  workOpen(live: Live, ownTurn: boolean): boolean
  reportableCallerOf(live: Live, entryId: string): { starterId: string; senderKey: string } | null
}

function isReportableFrom(from: FromSession | undefined, starterId: string): boolean {
  if (!from) return false
  if (from.ended !== undefined || from.event !== undefined || from.hostId) return false
  if (from.report === false) return false
  return from.sessionId === starterId
}

function hasReportableWorkForStarter(
  host: RoutineChildCheckHost,
  childLive: Live,
  starterId: string,
): boolean {
  if (childLive.turn && !childLive.turn.ended) {
    const { entryId, reportEntryIds = [] } = childLive.turn
    const ids = new Set(entryId ? workedOn(childLive.thread, entryId) : [])
    for (const id of reportEntryIds) ids.add(id)
    for (const id of ids) {
      if (host.reportableCallerOf(childLive, id)?.starterId === starterId) return true
    }
  }
  if (
    childLive.first &&
    host.reportableCallerOf(childLive, childLive.first.entryId)?.starterId === starterId
  ) {
    return true
  }
  if (
    childLive.heldFirst &&
    host.reportableCallerOf(childLive, childLive.heldFirst.entryId)?.starterId === starterId
  ) {
    return true
  }
  for (const item of childLive.thread.session.queue) {
    if (isReportableFrom(item.from, starterId)) return true
  }
  for (const item of childLive.pendingInterSession) {
    if (isReportableFrom(item.from, starterId)) return true
  }
  return false
}

/**
 * Whether `sessionId` still has local `report: true` child sessions working or a completion report
 * already queued or in flight to wake its next summary turn.
 */
export function hasOpenReportingChildSessions(
  host: RoutineChildCheckHost,
  sessionId: string,
): boolean {
  if (host.outcomeOwed(sessionId)) return true
  const own = host.getLive(sessionId)
  if (
    own &&
    (own.pendingInterSession.length > 0 ||
      own.deliveringInterSession ||
      own.thread.session.queue.some((item) => item.from !== undefined))
  ) {
    return true
  }
  for (const record of host.cascadeDescendants(sessionId)) {
    if (record.origin === 'subagent') continue
    if (record.pendingIdleReports?.some((item) => item.starterId === sessionId)) return true
    if (record.archivedAt !== undefined) continue
    const childLive = host.getLive(record.id)
    if (childLive && host.workOpen(childLive, true)) {
      if (hasReportableWorkForStarter(host, childLive, sessionId)) return true
    }
  }
  return false
}
