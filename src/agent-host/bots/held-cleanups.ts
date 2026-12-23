// Cleanups of ended work's worktrees that something held up, such as its context being read. Each
// is tried again once the hold ends, for as long as delivered work is watched, and a hold that
// never ends keeps the worktree. They are saved, so a restart, which ends most holds, goes on.

import { BOT_TERMINAL_STATUSES, type BotRequest } from '@shared/bots'
import { DELIVERY_WATCH_MS, HELD_CLEANUP_CHECK_MS, HELD_CLEANUP_MAX_MS } from './manager-timings'
import type { RequestLedger } from './request-ledger'

/** What it needs of the Bot manager and its delivery actions. */
export interface HeldCleanupsHost {
  readonly requests: Pick<RequestLedger, 'get' | 'recall'>
  now(): number
  disposed(): boolean
  log(message: string): void
  /** Why the work's worktree is in use as far as can be told without looking at it. */
  inUse(request: BotRequest): string | null
  /** Tries the cleanup, with every check of a first try; it calls `wait` or `drop`, or leaves it for later. */
  cleanUp(request: BotRequest): Promise<void>
  /** The list changed and is to be saved. */
  changed(): void
}

export class HeldCleanups {
  private readonly waiting = new Map<string, { nextAt: number; tries: number }>()
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly host: HeldCleanupsHost) {}

  restore(ids: readonly string[]): void {
    this.waiting.clear()
    for (const id of ids) {
      this.waiting.set(id, { nextAt: this.host.now() + HELD_CLEANUP_CHECK_MS, tries: 0 })
    }
    this.arm()
  }

  snapshot(): string[] {
    return [...this.waiting.keys()]
  }

  has(requestId: string): boolean {
    return this.waiting.has(requestId)
  }

  /**
   * Has a cleanup tried again. With `looked`, a try came to nothing, so each such try waits longer
   * for the next. It never comes sooner than an earlier try set it.
   */
  wait(requestId: string, looked: boolean): void {
    const before = this.waiting.get(requestId)
    const tries = (before?.tries ?? 0) + (looked ? 1 : 0)
    const delay = looked
      ? Math.min(HELD_CLEANUP_CHECK_MS * 2 ** (tries - 1), HELD_CLEANUP_MAX_MS)
      : HELD_CLEANUP_CHECK_MS
    this.waiting.set(requestId, {
      nextAt: Math.max(before?.nextAt ?? 0, this.host.now() + delay),
      tries,
    })
    if (!before) this.host.changed()
    this.arm()
  }

  drop(requestId: string): void {
    if (this.waiting.delete(requestId)) this.host.changed()
  }

  /** Stops trying; what waits stays listed for the next start. */
  stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private arm(): void {
    if (this.timer || this.waiting.size === 0 || this.host.disposed()) return
    this.timer = setTimeout(() => {
      void this.check().finally(() => {
        this.timer = null
        this.arm()
      })
    }, HELD_CLEANUP_CHECK_MS)
    this.timer.unref?.()
  }

  private async check(): Promise<void> {
    for (const [id, entry] of [...this.waiting]) {
      if (this.host.disposed()) return
      if (this.waiting.get(id) !== entry || this.host.now() < entry.nextAt) continue
      try {
        await this.checkOne(id)
      } catch (error) {
        this.host.log(`Could not look again at the worktree of ${id}: ${String(error)}`)
      }
      // Whatever left it as it was, the next look comes later rather than at every check.
      if (this.waiting.get(id) === entry && !this.host.disposed()) this.wait(id, true)
    }
  }

  private async checkOne(id: string): Promise<void> {
    if (!this.host.requests.get(id)) await this.host.requests.recall([id])
    if (this.host.disposed()) return
    const request = this.host.requests.get(id)
    // Work that goes on is cleaned up after once it ends, and a delivery has a sweep of its own.
    if (!request || request.delivery || !BOT_TERMINAL_STATUSES.has(request.status)) {
      this.drop(id)
      return
    }
    if (this.host.now() - (request.endedAt ?? request.updatedAt) > DELIVERY_WATCH_MS) {
      this.host.log(`Kept the worktree of ${id}: it was in use for too long after the work ended`)
      this.drop(id)
      return
    }
    if (this.host.inUse(request) === null) await this.host.cleanUp(request)
  }
}
