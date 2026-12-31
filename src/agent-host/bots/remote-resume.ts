// Kettu's prompt that has work on another computer go on. One whose answer is lost may have arrived,
// so the work keeps its session, and the prompt goes again with the same id, which runs once there.

import { randomUUID } from 'node:crypto'
import type { BotRemoteAnswer, BotRemoteCall, BotRequest, BotWorkSessionState } from '@shared/bots'
import type { FromSession } from '@shared/thread'
import { HostError } from '../errors'
import { remoteError } from './outside-reasons'

/** How long after a lost answer the session is looked at again, when its computer stays online. */
export const RESUME_AGAIN_MS = 30_000
/** The same once that computer said that the prompt had arrived. */
export const RESUME_ARRIVED_MS = 1_000

export interface RemoteResumeHost {
  callRemote(call: BotRemoteCall): Promise<BotRemoteAnswer>
  /** The session's state, or null when it could not be read. */
  readState(request: BotRequest): Promise<BotWorkSessionState | null>
  persist(): Promise<void>
}

/** The computer cannot tell whether the prompt arrived, so the user decides how to go on. */
export class ResumeUnsure extends Error {}

/** The computer answered that it does not take the prompt. */
export class ResumeRefused extends HostError {}

/**
 * Sends the prompt, or sends again the one that waits for its answer. False when the answer was
 * lost, or when the prompt turns out to have arrived before: its session's state says the rest.
 */
export async function sendRemoteResume(
  host: RemoteResumeHost,
  request: BotRequest,
  text: string,
  from: FromSession,
): Promise<boolean> {
  const again = request.resume !== undefined && request.resume.arrived !== true
  if (!again) {
    const state = await host.readState(request)
    request.resume = {
      requestId: randomUUID(),
      ...(state ? { baseLastTurnAt: state.lastTurnEndedAt ?? null } : {}),
    }
  }
  const resume = request.resume!
  // Kept before it goes, so that it is known as sent when this computer restarts meanwhile.
  await host.persist()
  const answer = await host.callRemote({
    kind: 'send_session',
    hostId: request.targetHostId!,
    sessionId: request.sessionId!,
    text,
    from,
    requestId: resume.requestId,
    ...(again ? { again: true as const } : {}),
  })
  // Its session was seen to go on while the answer was awaited.
  if (request.resume !== resume) return true
  if (answer.ok) {
    if (again && (answer.data as { arrived?: unknown } | null)?.arrived === true) {
      resume.arrived = true
      return false
    }
    delete request.resume
    return true
  }
  if (answer.code === 'offline' || answer.code === 'timeout') {
    if (!again && answer.unsent) delete request.resume
    return false
  }
  delete request.resume
  if (answer.code === 'unsure') throw new ResumeUnsure(answer.message)
  const { code, message, data } = remoteError(answer)
  throw new ResumeRefused(code, message, data)
}

/**
 * Whether the session's state shows that the prompt waiting for its answer arrived, which it then
 * no longer does. A turn that ended since is not one that was cut off.
 */
export function resumeArrived(
  request: BotRequest,
  state: { status: string; lastTurnEndedAt?: number | null },
): boolean {
  const { resume } = request
  if (!resume) return false
  const ended = state.lastTurnEndedAt
  const endedSince =
    typeof ended === 'number' &&
    resume.baseLastTurnAt !== undefined &&
    ended !== resume.baseLastTurnAt
  const works =
    state.status === 'running' ||
    state.status === 'starting' ||
    state.status === 'awaiting_permission'
  if (!works && !endedSince) return false
  delete request.resume
  if (endedSince && request.cutAt !== undefined) request.cutAt = Math.min(request.cutAt, ended)
  return true
}

/** A stored prompt read from untrusted input. */
export function parseResume(raw: unknown): Pick<BotRequest, 'resume'> {
  if (typeof raw !== 'object' || raw === null) return {}
  const { requestId, baseLastTurnAt, arrived } = raw as Record<string, unknown>
  if (typeof requestId !== 'string' || requestId.trim() === '') return {}
  return {
    resume: {
      requestId,
      ...(baseLastTurnAt === null ||
      (typeof baseLastTurnAt === 'number' && Number.isFinite(baseLastTurnAt))
        ? { baseLastTurnAt }
        : {}),
      ...(arrived === true ? { arrived: true as const } : {}),
    },
  }
}
