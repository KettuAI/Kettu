// Has work that was cut off, or gave its slot up, go on in its session.

import type { BotRequest } from '@shared/bots'
import type { FromSession } from '@shared/thread'
import type { WorkStateProbe } from './remote-work-reconcile'
import {
  RESUME_AGAIN_MS,
  RESUME_ARRIVED_MS,
  sendRemoteResume,
  watchResume,
  type RemoteResumeHost,
  type ResumeWatch,
} from './remote-resume'
import type { SessionStops } from './session-stops'

export interface WorkResumesHost extends Pick<RemoteResumeHost, 'callRemote' | 'persist'> {
  disposed(): boolean
  now(): number
  /** When the last turn of its session here ended, as far as that is known. */
  lastTurnEndedAt(request: BotRequest): number | null | undefined
  readonly wakeBoundaries: Map<string, { wokeAt: number; priorTurnEndedAt: number | null }>
  readonly stops: SessionStops
  /** The mark a message leaves that starts the work again. */
  rearmed(request: BotRequest): symbol | undefined
  isStoppingSession(hostId: string | null, sessionId: string): boolean
  readState(request: BotRequest): Promise<WorkStateProbe>
  settleCutWork(hostId: string | null): Promise<void>
}

export class WorkResumes {
  constructor(private readonly host: WorkResumesHost) {}

  /** Notes the turn before the one that resumes `request`, and watches what happens meanwhile. */
  begin(request: BotRequest): ResumeWatch {
    const { id, targetHostId, sessionId, updatedAt } = request
    const priorTurnEndedAt =
      targetHostId === null && sessionId ? (this.host.lastTurnEndedAt(request) ?? null) : null
    this.host.wakeBoundaries.set(id, { wokeAt: updatedAt, priorTurnEndedAt })
    return watchResume(
      () => this.host.stops.of(targetHostId, sessionId ?? ''),
      () => this.host.rearmed(request),
    )
  }

  /**
   * Has the session on another computer go on. False without its answer: the work keeps its
   * session, whose state is looked at when that computer is back, or in a while.
   */
  async sendRemote(
    request: BotRequest,
    text: string,
    from: FromSession,
    watch: ResumeWatch,
  ): Promise<boolean> {
    const { host } = this
    const sent = await sendRemoteResume(
      {
        callRemote: (call) => host.callRemote(call),
        readState: async (item) => {
          const probe = await host.readState(item)
          return probe.kind === 'found' ? probe.state : null
        },
        persist: () => host.persist(),
        stopped: () =>
          watch.stopped() || host.isStoppingSession(request.targetHostId, request.sessionId!),
      },
      request,
      text,
      from,
    )
    if (sent || host.disposed() || request.status !== 'running') return sent
    if (watch.restarted()) {
      // Nothing is left to try again, and `cutAt` would keep a message that fails from being undone.
      delete request.resume
      return false
    }
    host.wakeBoundaries.delete(request.id)
    request.cutAt = host.now()
    const waitMs = request.resume?.arrived ? RESUME_ARRIVED_MS : RESUME_AGAIN_MS
    setTimeout(() => void host.settleCutWork(request.targetHostId), waitMs).unref?.()
    return false
  }
}
