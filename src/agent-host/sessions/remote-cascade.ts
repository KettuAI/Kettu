// Stopping a session with what it and the sessions under it started on paired computers.

import type { RemoteStopFailure, RemoteStoppedSession } from '@shared/host-dispatch'
import { formatPortErrorMessage } from '@shared/port-rpc'
import type { ToolStopResult } from '../session-tools/types'

/** What a stop did on other computers. */
export interface RemoteStops {
  stopped: RemoteStoppedSession[]
  failed: RemoteStopFailure[]
}

/** Why the caller may not stop a session on another computer; null when it may. */
export type RemoteStopRefusal = (session: RemoteStoppedSession) => Promise<string | null>

interface StoppableSessions {
  stopFromTool(sessionId: string, cascade: boolean): Promise<ToolStopResult>
  cascadeDescendants(sessionId: string): { id: string }[]
  dropPendingReports(
    targetSessionId: string,
    stoppedSessionIds: ReadonlySet<string>,
    hostId: string | null,
  ): number
}

interface RemoteStopper {
  openSessionsStartedBy(
    originSessionIds: ReadonlySet<string>,
  ): Promise<(RemoteStoppedSession & { originSessionId: string })[]>
  stopRemoteSession(
    hostId: string,
    sessionId: string,
    cascade: boolean,
    originSessionId?: string,
  ): Promise<ToolStopResult>
}

/** Adds what was stopped on other computers to a stop's result. */
export function withRemoteStops(outcome: ToolStopResult, remote: RemoteStops): ToolStopResult {
  if (remote.stopped.length === 0 && remote.failed.length === 0) return outcome
  const remoteStopped = [...(outcome.remoteStopped ?? []), ...remote.stopped]
  const remoteFailed = [...(outcome.remoteFailed ?? []), ...remote.failed]
  return {
    ...outcome,
    ...(remoteStopped.length > 0 ? { remoteStopped } : {}),
    ...(remoteFailed.length > 0 ? { remoteFailed } : {}),
    alreadyIdle: false,
  }
}

/**
 * Stops a session and, with `cascade`, the unfinished sessions it or one under it started on
 * paired computers, each of which cascades there in turn. One that cannot be stopped is listed
 * with the reason and never tried again later: the user may have taken it over by then.
 */
export async function stopSessionTree(
  sessions: StoppableSessions,
  dispatcher: RemoteStopper,
  sessionId: string,
  cascade: boolean,
  refusal?: RemoteStopRefusal,
): Promise<ToolStopResult> {
  if (!cascade) return sessions.stopFromTool(sessionId, false)
  const origins = new Set([
    sessionId,
    ...sessions.cascadeDescendants(sessionId).map((item) => item.id),
  ])
  // The local ones first, so none of them starts more work meanwhile.
  const outcome = await sessions.stopFromTool(sessionId, true)
  const remote: RemoteStops = { stopped: [], failed: [] }
  const open = await dispatcher.openSessionsStartedBy(origins)
  await Promise.all(
    open.map(async ({ originSessionId, ...ref }) => {
      try {
        const refused = (await refusal?.(ref)) ?? null
        if (refused !== null) {
          remote.failed.push({ ...ref, reason: refused })
          return
        }
        const done = await dispatcher.stopRemoteSession(ref.hostId, ref.id, true, originSessionId)
        sessions.dropPendingReports(originSessionId, new Set([ref.id]), ref.hostId)
        if (done.stoppedTurn || done.clearedQueue > 0 || done.stoppedTasks.length > 0) {
          remote.stopped.push(ref)
        }
        const { hostId, hostName } = ref
        remote.stopped.push(...done.stoppedSessions.map((item) => ({ ...item, hostId, hostName })))
        remote.stopped.push(...(done.remoteStopped ?? []))
        remote.failed.push(...(done.remoteFailed ?? []))
      } catch (error) {
        remote.failed.push({ ...ref, reason: formatPortErrorMessage(error) })
      }
    }),
  )
  return withRemoteStops(outcome, remote)
}
