// Host housekeeping coordinator: wires the idle memory reclaimer (B-Mem), the same-tick session
// change batcher (B-Events), and deduplicated terminal folder sync without bloating `host.ts`.

import type { SessionSummary } from '@shared/agent-host'
import { IdleReclaimer } from '../idle-reclaim'
import { SessionChangeBatcher } from '../sessions/change-batcher'
import type { LogFn } from '../storage'

export interface HostHousekeepingDeps {
  isBusy(): boolean
  shrinkDatabases(): Promise<void>
  sessionsChanged(changedIds: ReadonlySet<string>, archiveStateChanged: boolean): void
  collectFolders(): string[]
  emitFolders(paths: string[]): void
  syncBotWorking(): void
  log: LogFn
}

export interface HostHousekeepingSource {
  isStartupLoading(): boolean
  hub: { readonly activeRequestCount: number }
  sessions: { hasActiveTurn(): boolean; sessionFolders(): string[] }
  threads: { shrinkMemory(): Promise<void> } | null
  usage: { shrinkMemory(): Promise<void> }
  reminders: { store: { sessionsChanged(ids: ReadonlySet<string>, archiveChanged: boolean): void } }
  projects: { terminalPaths(): string[] }
  bots?: { workspacePaths(): string[] }
  emitFolders(paths: string[]): void
  syncBotWorking(): void
  log: LogFn
}

export function createHostHousekeeping(source: HostHousekeepingSource): HostHousekeeping {
  return new HostHousekeeping({
    isBusy: () =>
      source.isStartupLoading() ||
      source.hub.activeRequestCount > 0 ||
      source.sessions.hasActiveTurn(),
    shrinkDatabases: () =>
      Promise.all([source.threads?.shrinkMemory(), source.usage.shrinkMemory()]).then(() => {}),
    sessionsChanged: (ids, archiveChanged) =>
      source.reminders.store.sessionsChanged(ids, archiveChanged),
    collectFolders: () => [
      ...new Set([
        ...source.projects.terminalPaths(),
        ...(source.bots?.workspacePaths() ?? []),
        ...source.sessions.sessionFolders(),
      ]),
    ],
    emitFolders: source.emitFolders,
    syncBotWorking: source.syncBotWorking,
    log: source.log,
  })
}

export class HostHousekeeping {
  readonly idleReclaim: IdleReclaimer
  readonly sessionChanges: SessionChangeBatcher
  private sentFolders: string | null = null
  private sentFolderSet = new Set<string>()

  constructor(private readonly deps: HostHousekeepingDeps) {
    this.idleReclaim = new IdleReclaimer({
      isBusy: deps.isBusy,
      shrinkDatabases: deps.shrinkDatabases,
      log: deps.log,
    })
    this.sessionChanges = new SessionChangeBatcher({
      onFlush: (batch) => {
        if (batch.changedIds.size > 0) {
          deps.sessionsChanged(batch.changedIds, batch.archiveStateChanged)
        }
        if (batch.folders) this.sendFolders()
        if (batch.botWorking) deps.syncBotWorking()
      },
    })
  }

  /** Sends unique terminal-eligible folders whenever the set changes. */
  sendFolders(): void {
    const paths = this.deps.collectFolders()
    const key = paths.join('\n')
    if (key === this.sentFolders) return
    this.sentFolders = key
    this.sentFolderSet = new Set(paths)
    this.deps.emitFolders(paths)
  }

  noteRequestActivity(activeRequests: number): void {
    if (activeRequests > 0) this.idleReclaim.noteActivity()
    else this.idleReclaim.checkIdle()
  }

  noteBusyCounts(running: number): void {
    if (running > 0) this.idleReclaim.noteActivity()
    else this.idleReclaim.checkIdle()
  }

  noteSummary(
    summary: Pick<SessionSummary, 'id' | 'archivedAt' | 'projectPath' | 'origin'>,
    foldersDirty: boolean,
  ): void {
    this.sessionChanges.noteSummary(summary, foldersDirty, this.sentFolderSet)
  }

  noteRemoved(sessionId: string, foldersDirty: boolean): void {
    this.sessionChanges.noteRemoved(sessionId, foldersDirty)
  }

  checkIdle(): void {
    this.idleReclaim.checkIdle()
  }

  dispose(): void {
    this.sessionChanges.dispose()
    this.idleReclaim.stop()
  }
}
