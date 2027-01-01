// Deletes the sessions of a routine's runs beyond the number it keeps. Sessions that have to stay
// do not count toward that number.

import type { KeptRuns } from '@shared/kept-runs'
import type { RoutineCalls } from './calls'
import type { RoutineSessions } from './hooks'

/** Runs whose messages and worktrees are looked at side by side. */
const CHECKS = 6

type RunSession = RoutineCalls['beyond']['result'][number]

export interface OldRunsDeps {
  sessions: Pick<RoutineSessions, 'has' | 'isUnreadable' | 'delete' | 'runHold' | 'settledRunHold'>
  /** The routine's runs that have a session, oldest first. */
  runs(routineId: string): Promise<RunSession[]>
  /** What the routine keeps now; null once it is gone or the host stops. */
  kept(routineId: string): KeptRuns | null
  /** Takes a session that is no longer there off its run. */
  clear(sessionId: string): Promise<void>
  /** Whether a routine is bound to the session, which no trim ever deletes. */
  bound?(sessionId: string): boolean
  failed(routineId: string, error: unknown): void
}

export class OldRuns {
  private readonly trims = new Map<string, Promise<void>>()

  constructor(private readonly deps: OldRunsDeps) {}

  /** The sessions that keeping `kept` runs deletes now, oldest first. */
  async beyond(routineId: string, kept: KeptRuns): Promise<string[]> {
    if (kept === 'all') return []
    const { sessions } = this.deps
    let left = (await this.deps.runs(routineId))
      .map((run) => run.sessionId)
      .filter((id) => this.deps.bound?.(id) !== true)
    if (left.length <= kept) return []
    // One whose entry in the session list did not read is not gone: it stays with its run.
    left = left.filter((id) =>
      sessions.has(id) ? sessions.runHold(id) === null : !sessions.isUnreadable?.(id),
    )
    if (left.length <= kept) return []
    const held = new Set<string>()
    const waiting = left.filter((id) => sessions.has(id))
    const next = async (): Promise<void> => {
      for (let id = waiting.pop(); id !== undefined; id = waiting.pop()) {
        if ((await this.settledHold(id)) !== null) held.add(id)
      }
    }
    await Promise.all(Array.from({ length: CHECKS }, next))
    left = left.filter((id) => !held.has(id))
    return left.slice(0, Math.max(0, left.length - kept))
  }

  /** Deletes them, one trim of a routine at a time. */
  trim(routineId: string): Promise<void> {
    const trimmed = (this.trims.get(routineId) ?? Promise.resolve()).then(() =>
      this.trimNow(routineId),
    )
    this.trims.set(routineId, trimmed)
    void trimmed.finally(() => {
      if (this.trims.get(routineId) === trimmed) this.trims.delete(routineId)
    })
    return trimmed
  }

  private async trimNow(routineId: string): Promise<void> {
    try {
      const kept = this.deps.kept(routineId)
      if (kept === null) return
      for (const sessionId of await this.beyond(routineId, kept)) {
        if (!this.deps.sessions.has(sessionId)) {
          await this.deps.clear(sessionId).catch(() => {})
          continue
        }
        // Pinned, written in or changed since, bound to since, or kept by the user's choice.
        if ((await this.settledHold(sessionId)) !== null || this.deps.bound?.(sessionId)) continue
        if (this.deps.kept(routineId) !== kept) return
        try {
          await this.deps.sessions.delete(sessionId)
        } catch (error) {
          this.deps.failed(routineId, error)
        }
      }
    } catch (error) {
      // The thread store may be closing, as at quit; the next run trims again.
      this.deps.failed(routineId, error)
    }
  }

  private settledHold(sessionId: string): Promise<string | null> {
    return this.deps.sessions.settledRunHold(sessionId).catch(() => 'unknown')
  }
}
