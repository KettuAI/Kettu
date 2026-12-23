// Archives sessions the user has not touched for the days they chose. It only ever archives: it
// deletes nothing, never touches a worktree, and passes over anything that may still be in use.

import type { IdleArchiveDays } from '@shared/idle-archive'
import type { SessionRecord } from '../storage'

export const IDLE_DAY_MS = 24 * 60 * 60 * 1000

/** A session opened this recently stays, however old its last turn is. */
export const RECENTLY_OPENED_MS = IDLE_DAY_MS

/** The key under which this computer's own windows note their drafts. */
export const LOCAL_DRAFTS = 'local'

/** Inactive sessions whose worktrees and terminals are looked at side by side. */
export const INACTIVE_CHECKS = 6

/** Why a session stays in the list. */
export type IdleArchiveHold =
  | 'gone'
  | 'origin'
  | 'time'
  | 'active'
  | 'opened'
  | 'pinned'
  | 'draft'
  | 'pending'
  | 'in-use'
  | 'attention'
  | 'terminal'
  | 'worktree'

export interface IdleArchiveContext {
  now: number
  idleMs: number
  /** Shown, watched, working, or waited on by something else the host runs. */
  inUse(record: SessionRecord): boolean
  /** It waits for the user, failed unseen, or is unread. */
  needsAttention(record: SessionRecord): boolean
}

export function hasPendingState(record: SessionRecord): boolean {
  return (
    (record.queue?.length ?? 0) > 0 ||
    (record.pendingInterSession?.length ?? 0) > 0 ||
    (record.waitingDecisions?.length ?? 0) > 0 ||
    record.interrupted !== undefined ||
    record.carry !== undefined ||
    record.rewound !== undefined ||
    record.lastTurn?.continuesAt != null
  )
}

function timeHold(record: SessionRecord, ctx: IdleArchiveContext): IdleArchiveHold | null {
  const { now, idleMs } = ctx
  const opened = record.lastViewedAt ?? 0
  const restored = record.unarchivedAt ?? 0
  // A time ahead of the clock means the clock was changed, so no age can be told from it.
  if (!(record.updatedAt > 0) || Math.max(record.updatedAt, opened, restored) > now) return 'time'
  if (now - Math.max(record.updatedAt, restored) < idleMs) return 'active'
  return now - opened < RECENTLY_OPENED_MS ? 'opened' : null
}

/**
 * Why a top-level session and everything under it stay, or null when all of them may go: one that
 * has to stay keeps the whole family.
 */
export function idleArchiveHold(
  root: SessionRecord,
  family: readonly SessionRecord[],
  ctx: IdleArchiveContext,
): IdleArchiveHold | null {
  if (root.archivedAt !== undefined || root.parentId !== null) return 'gone'
  const all = [root, ...family]
  for (const record of all) {
    // A Bot's chats and work have rules of their own, and archived Bot work is deleted in time.
    // A workflow step belongs to its task.
    const { origin } = record
    const plain =
      origin === 'user' || origin === 'routine' || (origin === 'subagent' && record !== root)
    if (!plain || record.bot !== undefined) return 'origin'
    const time = timeHold(record, ctx)
    if (time) return time
    if (record.pinnedAt !== undefined) return 'pinned'
    if ((record.draftedOn?.length ?? 0) > 0) return 'draft'
    if (hasPendingState(record)) return 'pending'
  }
  // Asked last, since these look at what runs.
  for (const record of all) {
    if (ctx.inUse(record)) return 'in-use'
    if (ctx.needsAttention(record)) return 'attention'
  }
  return null
}

export interface IdleArchiverDeps {
  now(): number
  /** The days to archive by, null while off or not confirmed on this computer. */
  days(): IdleArchiveDays | null
  /** Whether a window or a paired device is connected. */
  connected(): boolean
  /** The sessions that may go now, as far as can be told without waiting. */
  candidates(idleMs: number): string[]
  /** Checks one again and archives it; resolves to why it stayed. `wanted` is asked last. */
  archive(sessionId: string, idleMs: number, wanted: () => boolean): Promise<IdleArchiveHold | null>
  log(level: 'info' | 'warn', message: string): void
}

export const IDLE_ARCHIVE_TICK_MS = 60_000
/** A tick this late means the computer slept or its clock was changed. */
export const IDLE_ARCHIVE_GAP_MS = 5 * 60_000
/**
 * How long the user has after a start or a wake, once a window or device is there, to go on with
 * what aged meanwhile.
 */
export const IDLE_ARCHIVE_SETTLE_MS = 30 * 60_000
export const IDLE_ARCHIVE_SWEEP_MS = 60 * 60_000
/** Sessions looked at per tick, so a long list goes in small steps. */
export const IDLE_ARCHIVE_BATCH = 10

export class IdleArchiver {
  private timer: ReturnType<typeof setInterval> | null = null
  private stopped = false
  private running = false
  private lastTick: number | null = null
  /** When the settle time began; null until someone is connected after a start or a wake. */
  private settlingSince: number | null = null
  private queue: string[] = []
  private nextSweepAt = 0
  private sweptDays: IdleArchiveDays | null = null

  constructor(private readonly deps: IdleArchiverDeps) {}

  start(): void {
    if (this.stopped || this.timer) return
    void this.tick()
    this.timer = setInterval(() => void this.tick(), IDLE_ARCHIVE_TICK_MS)
    this.timer.unref?.()
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  async tick(): Promise<void> {
    if (this.stopped) return
    const now = this.deps.now()
    const since = this.lastTick === null ? 0 : now - this.lastTick
    this.lastTick = now
    if (since < 0 || since > IDLE_ARCHIVE_GAP_MS) {
      this.settlingSince = null
      this.restart()
    }
    if (this.settlingSince === null) {
      if (this.deps.connected()) this.settlingSince = now
      return
    }
    if (now - this.settlingSince < IDLE_ARCHIVE_SETTLE_MS || this.running) return
    const days = this.deps.days()
    if (days !== this.sweptDays) this.restart()
    this.sweptDays = days
    if (days === null) return
    this.running = true
    try {
      await this.batch(days, now)
    } catch (error) {
      this.deps.log('warn', `Could not look for inactive sessions: ${String(error)}`)
    } finally {
      this.running = false
    }
  }

  private restart(): void {
    this.queue = []
    this.nextSweepAt = 0
  }

  private async batch(days: IdleArchiveDays, now: number): Promise<void> {
    const idleMs = days * IDLE_DAY_MS
    if (this.queue.length === 0) {
      if (now < this.nextSweepAt) return
      this.nextSweepAt = now + IDLE_ARCHIVE_SWEEP_MS
      this.queue = this.deps.candidates(idleMs)
    }
    const settledAt = this.settlingSince
    // Turned off, a shorter time put back, the computer slept, or Kettu quits: the rest stays.
    const wanted = (): boolean =>
      !this.stopped && this.deps.days() === days && this.settlingSince === settledAt
    let archived = 0
    for (const sessionId of this.queue.splice(0, IDLE_ARCHIVE_BATCH)) {
      if (!wanted()) break
      try {
        if ((await this.deps.archive(sessionId, idleMs, wanted)) === null) archived++
      } catch (error) {
        this.deps.log('warn', `Could not archive inactive session ${sessionId}: ${String(error)}`)
      }
    }
    if (archived > 0) {
      this.deps.log('info', `Archived ${archived} session(s) inactive for ${days} days`)
    }
  }
}
