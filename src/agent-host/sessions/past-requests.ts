// Requests in the history of an imported session. The work that asked ended elsewhere, so nothing
// waits on an answer, although an agent may ask again as it loads the history (#10806).

import type { PermissionRequest } from '../connection'
import type { SessionRecord } from '../storage'
import type { Live } from './live'

const working = (live: Live): boolean =>
  live.turn !== null || live.agentTurn || live.childRunning || live.background

/**
 * Whether a request is about a call from an imported session's history, or its subagent's, while
 * nothing runs in either. Any sign of work makes it one that waits for the user.
 */
export function isPastRequest(
  live: Live,
  request: PermissionRequest,
  lives: ReadonlyMap<string, Live>,
  records: ReadonlyMap<string, SessionRecord>,
): boolean {
  if (request.running || working(live)) return false
  let root = live.record
  const seen = new Set([root.id])
  while (root.origin === 'subagent' && root.parentId !== null && !seen.has(root.parentId)) {
    seen.add(root.parentId)
    const above = lives.get(root.parentId)
    if (above && working(above)) return false
    const record = above?.record ?? records.get(root.parentId)
    if (!record) return false
    root = record
  }
  if (!root.imported) return false
  if (live.replaying) return true
  // An agent that sends an old call again may have it mapped to an entry of its own.
  return [request.toolEntryId, `t:${request.toolCallId}`].some((id) => {
    const position = live.positions.get(id)
    return position !== undefined && position < live.historyTo
  })
}

/** Whether an imported session was never used in Kettu: all of its thread is history. */
export const isUnusedImport = (record: SessionRecord, live: Live | undefined): boolean =>
  record.imported === true &&
  record.lastTurn === undefined &&
  record.turnOrigin === undefined &&
  !live?.turn
