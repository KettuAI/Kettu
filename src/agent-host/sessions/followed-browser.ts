import type { FromSession } from '@shared/thread'
import type { SessionRecord } from '../storage'
import type { Live, TurnSender } from './live'

export interface FollowedBrowserManager {
  /** The record of the session whose page a session's browser calls drive. */
  pageRecord(sessionId: string): SessionRecord | null
  cameThroughChannel(sessionId: string): boolean
  /** The paired desktop app whose browser a session uses now; null when it uses none. */
  browserInUse?(sessionId: string): TurnSender | null
}

/**
 * The desktop app a session started with `start_session` opens its own tabs in: the one its
 * starter used when it handed the work over, since nobody at a desktop app sent the first turn.
 * It names only the app. Tabs and the sites the user allowed stay each session's own.
 */
export class FollowedBrowser {
  constructor(private readonly manager: FollowedBrowserManager) {}

  /** What a session `starterId` starts now follows. Only the user's own sessions hand one on. */
  of(starterId: string): TurnSender | null {
    const record = this.manager.pageRecord(starterId)
    if (record?.origin !== 'user' || this.manager.cameThroughChannel(starterId)) return null
    return this.manager.browserInUse?.(record.id) ?? null
  }

  /** The starter wrote to the session it started, perhaps from another desktop app by now. */
  refresh(live: Live, from: FromSession | undefined): void {
    if (!from || from.hostId || live.record.origin !== 'user') return
    if (live.record.startedBy !== from.sessionId) return
    live.followedBrowser = this.of(from.sessionId)
  }
}
