// Read-only lookups over the local Bot work requests that own a `bot_work` session, and the
// on-demand ledger recall used when a session's request may sit outside the startup window.

import { canDeleteBotRequest, isBotRequestWaitingLimit, type BotRequest } from '@shared/bots'

/** Whether a local Bot work session's owning request is still active, ended, or not known yet. */
export type BotWorkRequestState = 'active' | 'terminal' | 'unknown'

/**
 * Whether `sessionId` is a local `bot_work` session owned by an active unfinished `BotRequest`
 * (`received`, `running`, or `waiting_user`), used by SessionManager to prevent premature
 * `out of view` idle release before the work finishes or transitions to a terminal state.
 */
export function hasActiveRequestForWorkSession(
  requests: Iterable<BotRequest>,
  sessionId: string,
): boolean {
  for (const req of requests) {
    if (
      req.targetHostId !== null ||
      req.sessionId !== sessionId ||
      req.archivedAt !== null ||
      req.supersededBy
    ) {
      continue
    }
    if (
      (req.status === 'received' || req.status === 'running' || req.status === 'waiting_user') &&
      !isBotRequestWaitingLimit(req)
    ) {
      return true
    }
  }
  return false
}

/**
 * Whether `sessionId` is linked to any non-superseded local `BotRequest` that has not finished
 * yet (including queued, waiting, approval-pending, or actively delivering work).
 */
export function hasUnfinishedRequestForWorkSession(
  requests: Iterable<BotRequest>,
  sessionId: string,
): boolean {
  for (const req of requests) {
    if (req.targetHostId !== null || req.sessionId !== sessionId || req.supersededBy) {
      continue
    }
    if (!canDeleteBotRequest(req)) return true
  }
  return false
}

/**
 * Returns an explicit request state for startup-safe cleanup of stale folder questions. Before
 * BotManager has loaded its ledger, or when the session belongs to no known local request, the
 * state is unknown rather than terminal so a transient false cannot discard a live ask. Archived
 * and superseded requests still count as linked, while any non-superseded active request
 * (including one waiting on a plan limit or still delivering) takes priority over them.
 */
export function botWorkRequestStateForSession(
  requests: Iterable<BotRequest>,
  loaded: boolean,
  sessionId: string,
): BotWorkRequestState {
  if (!loaded) return 'unknown'
  let found = false
  for (const req of requests) {
    if (req.targetHostId !== null || req.sessionId !== sessionId) continue
    found = true
    if (req.supersededBy) continue
    if (!canDeleteBotRequest(req) || isBotRequestWaitingLimit(req)) return 'active'
  }
  return found ? 'terminal' : 'unknown'
}

/**
 * Recalls from storage the requests of pending Bot folder-question sessions that memory does not
 * know, so their state can be decided without loading the whole ledger. Unloaded managers skip
 * the lookup and a failed lookup leaves the session unknown.
 */
export async function recallBotWorkRequestsForSessions(
  ledger: { recallSession(sessionId: string): Promise<void> },
  loaded: boolean,
  stateOf: (sessionId: string) => BotWorkRequestState,
  sessionIds: readonly string[],
  stopping?: () => boolean,
): Promise<void> {
  if (!loaded) return
  for (const sessionId of new Set(sessionIds)) {
    if (stopping?.()) return
    if (stateOf(sessionId) !== 'unknown') continue
    try {
      await ledger.recallSession(sessionId)
    } catch {
      // A failed lookup stays unknown, so the pending question is not discarded by mistake.
    }
  }
}

/**
 * Whether a local `bot_work` session is linked only to superseded `BotRequest` attempts, so
 * plan-limit auto-continuation never wakes an older attempt after a retry replaced it.
 */
export function isWorkSessionSuperseded(
  requests: Iterable<BotRequest>,
  sessionId: string,
): boolean {
  let found = false
  for (const req of requests) {
    if (req.targetHostId !== null || req.sessionId !== sessionId) continue
    found = true
    if (!req.supersededBy) return false
  }
  return found
}
