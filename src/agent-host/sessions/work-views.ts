// When the user last looked at each Bot work session here, which the computer the Bot is on asks
// for, so that a failure seen here counts as seen there.

import type { SessionRecord } from '../storage'

export class WorkViews {
  private readonly viewed = new Map<string, number>()

  constructor(private readonly host: { now(): number; inFront(sessionId: string): boolean }) {}

  /** Notes that the user looked; false for a session that is no Bot's work. */
  note(record: SessionRecord): boolean {
    if (record.origin !== 'bot_work') return false
    this.viewed.set(record.id, Math.max(this.host.now(), record.updatedAt))
    return true
  }

  /** Whether the user looked at a Bot's work session after its last change. */
  seen(record: SessionRecord): boolean {
    if (record.origin !== 'bot_work') return false
    const changed = Math.max(record.updatedAt, record.lastTurn?.endedAt ?? 0)
    return this.host.inFront(record.id) || (this.viewed.get(record.id) ?? 0) >= changed
  }

  forget(sessionId: string): void {
    this.viewed.delete(sessionId)
  }
}
