// Tells viewers that the computer is locked, which nobody can see past or undo from there.

import type { RemoteDesktopNoticeCode } from '@shared/remote-desktop'

// Shown as they are by viewers that do not know the two codes.
const LOCKED_MESSAGE = 'The computer is locked. Unlock it at the computer itself.'
const UNLOCKED_MESSAGE = 'The computer is unlocked again.'

/** How long after one answer the system is asked again, while a viewer was told of a lock. */
export const LOCK_RECHECK_MS = 5_000

export interface ScreenLockViewer {
  viewerId: string
  closing: boolean
}

export interface ScreenLockNoticesHost<V extends ScreenLockViewer> {
  /** Whether the OS session is locked now; null when that cannot be told. */
  isScreenLocked?: () => Promise<boolean | null>
  viewers(): readonly V[]
  notice(viewer: V, code: RemoteDesktopNoticeCode, message: string): void
  /** Ends the wait of an agent for a picture that will not come. */
  rejectFrameWaiters(viewerId: string, message: string): void
}

export class ScreenLockNotices<V extends ScreenLockViewer> {
  private changes = 0
  /** The viewers whose last word was that the computer is locked. */
  private readonly told = new Set<V>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private asking = false

  constructor(private readonly host: ScreenLockNoticesHost<V>) {}

  /** The OS session was locked, or unlocked, while viewers are connected. */
  changed(locked: boolean): void {
    this.changes += 1
    // A viewer that a recheck told of the unlock already does not hear of it twice.
    const viewers = locked ? this.host.viewers() : [...this.told]
    for (const viewer of viewers) this.tell(viewer, locked)
  }

  /** Tells a viewer that just connected, when the computer has been locked since before. */
  async connected(viewer: V): Promise<void> {
    const { changes } = this
    const locked = await this.host.isScreenLocked?.()
    // A change while the system was asked is newer than its answer, and every viewer heard of it.
    if (locked && changes === this.changes) this.tell(viewer, true)
  }

  /** Viewers left: with none told of a lock, the system is not asked any more. */
  left(): void {
    const viewers = this.host.viewers()
    for (const viewer of this.told) if (!viewers.includes(viewer)) this.told.delete(viewer)
    if (this.told.size === 0) this.stop()
  }

  /** The system does not always say that it was unlocked, so it is asked until it is. */
  private watch(): void {
    if (this.timer || this.asking || !this.host.isScreenLocked) return
    this.timer = setTimeout(() => void this.recheck(), LOCK_RECHECK_MS)
    this.timer.unref?.()
  }

  private stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private async recheck(): Promise<void> {
    this.timer = null
    this.asking = true
    const { changes } = this
    const locked = await this.host.isScreenLocked?.().catch(() => null)
    this.asking = false
    // No answer is no unlock: the next one may tell, and the system's own event still does.
    if (locked === false && changes === this.changes) {
      for (const viewer of [...this.told]) this.tell(viewer, false)
    }
    if (this.told.size > 0) this.watch()
  }

  private tell(viewer: V, locked: boolean): void {
    if (viewer.closing || !this.host.viewers().includes(viewer)) return
    if (!locked) {
      this.told.delete(viewer)
      if (this.told.size === 0) this.stop()
      this.host.notice(viewer, 'screen_unlocked', UNLOCKED_MESSAGE)
      return
    }
    this.told.add(viewer)
    this.watch()
    this.host.notice(viewer, 'screen_locked', LOCKED_MESSAGE)
    this.host.rejectFrameWaiters(viewer.viewerId, LOCKED_MESSAGE)
  }
}
