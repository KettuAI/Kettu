// Tells viewers that the computer is locked, which nobody can see past or undo from there.

import type { RemoteDesktopNoticeCode } from '@shared/remote-desktop'

// Shown as they are by viewers that do not know the two codes.
const LOCKED_MESSAGE = 'The computer is locked. Unlock it at the computer itself.'
const UNLOCKED_MESSAGE = 'The computer is unlocked again.'

export interface ScreenLockViewer {
  viewerId: string
  closing: boolean
}

export interface ScreenLockNoticesHost<V extends ScreenLockViewer> {
  /** Whether the OS session is locked now. */
  isScreenLocked?: () => Promise<boolean>
  viewers(): readonly V[]
  notice(viewer: V, code: RemoteDesktopNoticeCode, message: string): void
  /** Ends the wait of an agent for a picture that will not come. */
  rejectFrameWaiters(viewerId: string, message: string): void
}

export class ScreenLockNotices<V extends ScreenLockViewer> {
  private changes = 0

  constructor(private readonly host: ScreenLockNoticesHost<V>) {}

  /** The OS session was locked, or unlocked, while viewers are connected. */
  changed(locked: boolean): void {
    this.changes += 1
    for (const viewer of this.host.viewers()) this.tell(viewer, locked)
  }

  /** Tells a viewer that just connected, when the computer has been locked since before. */
  async connected(viewer: V): Promise<void> {
    const { changes } = this
    const locked = await this.host.isScreenLocked?.()
    // A change while the system was asked is newer than its answer, and every viewer heard of it.
    if (locked && changes === this.changes) this.tell(viewer, true)
  }

  private tell(viewer: V, locked: boolean): void {
    if (viewer.closing) return
    if (!locked) {
      this.host.notice(viewer, 'screen_unlocked', UNLOCKED_MESSAGE)
      return
    }
    this.host.notice(viewer, 'screen_locked', LOCKED_MESSAGE)
    this.host.rejectFrameWaiters(viewer.viewerId, LOCKED_MESSAGE)
  }
}
