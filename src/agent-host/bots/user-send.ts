// The user sends a Bot's work session on: work that had ended starts again and reports as any other,
// whichever way the message came in. Every request that can start a turn for the user goes through
// here; what a Bot or another session sends has its own rules in the manager.

import type { SessionManager } from '../sessions'
import type { BotManager } from './manager'

interface PendingSends {
  rearm: ReturnType<BotManager['rearmForRework']>
  mark: string | number | null
  sending: number
  started: boolean
}

export class BotWorkUserSends {
  private readonly pending = new Map<string, PendingSends>()

  constructor(
    private readonly sessions: Pick<
      SessionManager,
      'isBotWork' | 'isSessionArchived' | 'turnMark' | 'wentOnSince' | 'noteUserResumed'
    >,
    private readonly bots: Pick<BotManager, 'rearmForRework'>,
    private readonly now: () => number = Date.now,
  ) {}

  /** The same for an answer from the inbox, which an archived session gets only with `unarchive`. */
  answer<T>(
    sessionId: string,
    options: { unarchive?: boolean } | undefined,
    send: () => Promise<T>,
  ): Promise<T> {
    const reaches = options?.unarchive === true || !this.sessions.isSessionArchived(sessionId)
    return reaches ? this.run(sessionId, send) : send()
  }

  /**
   * Runs `send` with the session's work counted as running again. Unless that sets the session to
   * work, the request goes back to how it was. Messages sent together share one restart, so they
   * keep their order and none of them takes it back while another one runs.
   */
  async run<T>(sessionId: string, send: () => T | Promise<T>): Promise<T> {
    if (!this.sessions.isBotWork(sessionId)) return send()
    let sends = this.pending.get(sessionId)
    if (!sends) {
      sends = {
        rearm: this.bots.rearmForRework(null, sessionId, { byUser: true }),
        mark: this.sessions.turnMark(sessionId),
        sending: 0,
        started: false,
      }
      this.pending.set(sessionId, sends)
    }
    sends.sending += 1
    const at = this.now()
    try {
      await sends.rearm
      return await send()
    } finally {
      sends.sending -= 1
      if (this.sessions.wentOnSince(sessionId, sends.mark)) {
        sends.started = true
        this.sessions.noteUserResumed(sessionId, at)
      }
      if (sends.sending === 0) {
        this.pending.delete(sessionId)
        if (!sends.started) await (await sends.rearm.catch(() => null))?.rollback()
      }
    }
  }
}
