// Coalesces same-tick session summary/removal follow-up work (folder sync, reminder archive sync,
// Bot working state sync) so burst updates run each follow-up once for only the changed sessions.

import type { SessionSummary } from '@shared/agent-host'

export interface SessionChangeBatch {
  /** Session IDs whose summaries changed in this tick. */
  readonly changedIds: ReadonlySet<string>
  /** True when at least one session's archived status changed (descendants may inherit it). */
  readonly archiveStateChanged: boolean
  /** True when the set of session folders may have changed. */
  readonly folders: boolean
  /** True when a bot_work session changed or was removed. */
  readonly botWorking: boolean
}

export interface SessionChangeBatcherOptions {
  onFlush(batch: SessionChangeBatch): void
  /** Scheduling primitive; defaults to `queueMicrotask`. */
  schedule?: (run: () => void) => void
}

export class SessionChangeBatcher {
  private readonly knownArchived = new Map<string, boolean>()
  private readonly changedIds = new Set<string>()
  private archiveStateChanged = false
  private folders = false
  private botWorking = false
  private scheduled = false
  private disposed = false
  private readonly schedule: (run: () => void) => void

  constructor(private readonly options: SessionChangeBatcherOptions) {
    this.schedule = options.schedule ?? ((run) => queueMicrotask(run))
  }

  noteSummary(
    summary: Pick<SessionSummary, 'id' | 'archivedAt' | 'projectPath' | 'origin'>,
    foldersDirty: boolean,
    sentFolders: ReadonlySet<string>,
  ): void {
    if (this.disposed) return
    const isArchived = summary.archivedAt !== null
    const prevArchived = this.knownArchived.get(summary.id)
    this.knownArchived.set(summary.id, isArchived)
    // Treat the first observation in this host run conservatively so restoring a pre-existing
    // archived parent still re-checks descendant reminders.
    if (prevArchived === undefined || prevArchived !== isArchived) {
      this.archiveStateChanged = true
    }
    this.changedIds.add(summary.id)
    if (foldersDirty || (summary.projectPath !== '' && !sentFolders.has(summary.projectPath))) {
      this.folders = true
    }
    if (summary.origin === 'bot_work') this.botWorking = true
    this.arm()
  }

  noteRemoved(sessionId: string, foldersDirty: boolean): void {
    if (this.disposed) return
    this.knownArchived.delete(sessionId)
    if (foldersDirty) this.folders = true
    this.botWorking = true
    this.arm()
  }

  /** Flushes any coalesced changes immediately (no-op when nothing is pending). */
  flush(): void {
    this.scheduled = false
    if (this.disposed) return
    if (
      this.changedIds.size === 0 &&
      !this.archiveStateChanged &&
      !this.folders &&
      !this.botWorking
    ) {
      return
    }
    const batch: SessionChangeBatch = {
      changedIds: new Set(this.changedIds),
      archiveStateChanged: this.archiveStateChanged,
      folders: this.folders,
      botWorking: this.botWorking,
    }
    this.changedIds.clear()
    this.archiveStateChanged = false
    this.folders = false
    this.botWorking = false
    this.options.onFlush(batch)
  }

  dispose(): void {
    this.disposed = true
    this.scheduled = false
    this.knownArchived.clear()
    this.changedIds.clear()
    this.archiveStateChanged = false
    this.folders = false
    this.botWorking = false
  }

  private arm(): void {
    if (this.scheduled) return
    this.scheduled = true
    this.schedule(() => this.flush())
  }
}
