// The start of a step on a paired computer whose answer has not come. It may have arrived there,
// so it is sent again with the same id, which that computer runs once.

import { randomUUID } from 'node:crypto'
import {
  ACTIVE_DISPATCH_STATUSES,
  type HostBridgeAnswer,
  type RemoteSessionSummary,
} from '@shared/host-dispatch'
import type { RoundRecord } from './model'

export interface RemoteLaunch {
  requestId: string
  hostId: string
  /** The session the step goes on in, or null for one made for it. */
  sessionId: string | null
  /** When that session's last turn before the step ended. */
  baseLastTurnAt: number | null
  /** The person's note the prompt carries. */
  note: string | null
}

/**
 * Puts the start on its round, the one before where it is repeated, and gives the round as its
 * prompt tells of it: a repeat has the note of the first, since that prompt may be there already.
 */
export function beginLaunch(
  round: RoundRecord,
  again: RemoteLaunch | null,
  sessionId: string | null,
  baseLastTurnAt: number | null,
): { asked: RoundRecord; requestId: string } {
  const launch = again ?? {
    requestId: randomUUID(),
    hostId: round.hostId!,
    sessionId,
    baseLastTurnAt,
    note: round.retryNote,
  }
  round.launch = launch
  return {
    asked: again ? { ...round, retryNote: again.note } : round,
    requestId: launch.requestId,
  }
}

export function isRemoteLaunch(value: unknown): value is RemoteLaunch {
  if (typeof value !== 'object' || value === null) return false
  const { requestId, hostId, sessionId, baseLastTurnAt, note } = value as Record<string, unknown>
  return (
    typeof requestId === 'string' &&
    requestId.trim() !== '' &&
    typeof hostId === 'string' &&
    (sessionId === null || typeof sessionId === 'string') &&
    (baseLastTurnAt === null || Number.isFinite(baseLastTurnAt)) &&
    (note === null || typeof note === 'string')
  )
}

/** Codes of a call that went and got no answer; `host_offline` never left this computer. */
const LOST = new Set<string | undefined>(['timeout', 'host_restarted', 'unavailable'])

/**
 * Whether a failed launch stays unanswered, so the next one repeats it. One that never left stays
 * so only when an earlier try of it may have arrived.
 */
export function launchUnanswered(
  answer: Extract<HostBridgeAnswer, { ok: false }>,
  repeated: boolean,
): boolean {
  return answer.code === 'offline' && (repeated || LOST.has(answer.remoteCode))
}

/** Whether a repeated start already runs or is over, which no event tells any more. */
export function startMissed(
  summary: RemoteSessionSummary | null,
  created: boolean,
  baseLastTurnAt: number | null,
): boolean {
  if (!summary) return false
  return (
    created ||
    ACTIVE_DISPATCH_STATUSES.has(summary.status) ||
    (summary.lastTurn?.endedAt ?? null) !== baseLastTurnAt
  )
}
