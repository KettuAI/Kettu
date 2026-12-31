// Kettu's prompt that has work on another computer go on. One whose answer is lost may have arrived,
// so the work keeps its session, and the prompt goes again with the same id, which runs once there.

import { randomUUID } from 'node:crypto'
import {
  BOT_TERMINAL_STATUSES,
  type BotRemoteAnswer,
  type BotRemoteCall,
  type BotRequest,
  type BotWorkSessionState,
} from '@shared/bots'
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
  /** Whether the session is being stopped, or was since the work was to go on. */
  stopped(): boolean
}

/** What happened to work since it was to go on. */
export interface ResumeWatch {
  stopped(): boolean
  /** It was stopped and then started again by a message, which counts from then on. */
  restarted(): boolean
}

/** Watches how often its session was stopped, and the mark a message leaves that starts it again. */
export function watchResume(stops: () => number, rearmed: () => symbol | undefined): ResumeWatch {
  const before = { stops: stops(), rearmed: rearmed() }
  const stopped = () => stops() !== before.stops
  const restarted = () => {
    const mark = rearmed()
    return stopped() && mark !== undefined && mark !== before.rearmed
  }
  return { stopped, restarted }
}

/** The computer cannot tell whether the prompt arrived, so the user decides how to go on. */
export class ResumeUnsure extends Error {}

/** The computer answered that it does not take the prompt. */
export class ResumeRefused extends HostError {}

/** Whether the work was cancelled or paused, or ended, while it was about to go on. */
export function calledOff(request: BotRequest): boolean {
  return request.status === 'paused' || BOT_TERMINAL_STATUSES.has(request.status)
}

/**
 * Sends the prompt, or sends again the one that waits for its answer. False when the answer was
 * lost, or when the prompt turns out to have arrived before: its session's state says the rest.
 * Work called off before it goes is sent nothing. Called off later, a refusal no longer matters.
 */
export async function sendRemoteResume(
  host: RemoteResumeHost,
  request: BotRequest,
  text: string,
  from: FromSession,
): Promise<boolean> {
  const isOff = () => calledOff(request) || host.stopped()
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
  if (isOff()) {
    if (!again) delete request.resume
    return false
  }
  const { requestId } = resume
  const to = { hostId: request.targetHostId!, sessionId: request.sessionId!, requestId }
  let answer: BotRemoteAnswer | null = null
  if (again) {
    // Asked on its own, so that work called off meanwhile is not sent the prompt after all.
    answer = await host.callRemote({ kind: 'check_send', ...to })
    if (request.resume !== resume) return true
    if (answer.ok && (answer.data as { sent?: unknown } | null)?.sent === true) {
      resume.arrived = true
      return false
    }
    if (answer.ok && isOff()) return false
  }
  if (!answer || answer.ok) {
    answer = await host.callRemote({ kind: 'send_session', ...to, text, from })
    // Its session was seen to go on while the answer was awaited.
    if (request.resume !== resume) return true
  }
  if (answer.ok) {
    delete request.resume
    return true
  }
  if (answer.code === 'offline' || answer.code === 'timeout') {
    if (!again && answer.unsent) delete request.resume
    return false
  }
  delete request.resume
  if (isOff()) return false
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
