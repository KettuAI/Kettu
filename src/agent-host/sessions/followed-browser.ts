import type { FromSession } from '@shared/thread'
import type { SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live, TurnSender } from './live'

export interface FollowedBrowserManager {
  /** The record of the session whose page a session's browser calls drive. */
  pageRecord(sessionId: string): SessionRecord | null
  cameThroughChannel(sessionId: string): boolean
  deps: Pick<SessionManagerDeps, 'browserInUse' | 'portDevice' | 'hasOwnBrowser'>
}

/** Who set work off: the user, with a button in the app at a port, or a session's agent. */
export type WorkStarter = { portId: string } | { sessionId: string }

/** How much work is remembered; the oldest is forgotten first. */
const MAX_WORK = 1_000

/**
 * The desktop app a session opens its own tabs in while nobody at one wrote to it: the one whoever
 * set it off was at. That is, for
 * - a session of `start_session`, the app its starter used when it handed the work over;
 * - a Bot's work, the app used by the session the work was asked for in;
 * - every step of a workflow, the app its task was started from;
 * - a Routine's run, the app Run now came from, and none for a run on its schedule.
 *
 * It names only the app. Tabs and the sites the user allowed stay each session's own. The last
 * three follow one only on a host without a browser of its own.
 */
export class FollowedBrowser {
  /** By the id of a task, a Bot's request or a Routine's run. */
  private readonly work = new Map<string, TurnSender>()

  constructor(private readonly manager: FollowedBrowserManager) {}

  /** What a session `starterId` starts now follows. Only the user's own sessions hand one on. */
  of(starterId: string): TurnSender | null {
    return this.usedBy(starterId, ['user'])
  }

  /** The starter wrote to the session it started, perhaps from another desktop app by now. */
  refresh(live: Live, from: FromSession | undefined): void {
    if (!from || from.hostId || live.record.origin !== 'user') return
    if (live.record.startedBy !== from.sessionId) return
    live.followedBrowser = this.of(from.sessionId)
  }

  /** Keeps the desktop app `by` is at for the work's sessions, which may start much later. */
  workStarted(workId: string, by: WorkStarter): void {
    if (this.manager.deps.hasOwnBrowser) return
    const sender =
      'portId' in by ? this.browserAt(by.portId) : this.usedBy(by.sessionId, ['user', 'bot_main'])
    if (!sender) return
    this.work.set(workId, sender)
    for (const oldest of this.work.keys()) {
      if (this.work.size <= MAX_WORK) break
      this.work.delete(oldest)
    }
  }

  /** The desktop app a session follows now; null for none. */
  by(live: Live): TurnSender | null {
    if (live.followedBrowser) return live.followedBrowser
    const { task, routine, bot } = live.record
    const sender = this.work.get(task?.taskId ?? routine?.runId ?? bot?.requestId ?? '')
    return sender && !this.manager.cameThroughChannel(live.id) ? sender : null
  }

  private usedBy(starterId: string, origins: SessionRecord['origin'][]): TurnSender | null {
    const record = this.manager.pageRecord(starterId)
    if (!record || !origins.includes(record.origin)) return null
    if (this.manager.cameThroughChannel(starterId)) return null
    return this.manager.deps.browserInUse?.(record.id) ?? null
  }

  /** The desktop app at a port; null for a window of the host's or a device without a browser. */
  private browserAt(portId: string): TurnSender | null {
    const device = this.manager.deps.portDevice?.(portId)
    return device?.browser ? { portId, device, followed: true } : null
  }
}
