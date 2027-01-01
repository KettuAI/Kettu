// Host housekeeping coordinator: wires the idle memory reclaimer (B-Mem), the same-tick session
// change batcher (B-Events), and deduplicated terminal folder sync without bloating `host.ts`.

import type { SessionSummary } from '@shared/agent-host'
import { isReadMethod } from '@shared/log/requests'
import { anyHiddenSession } from '../agent-manager/hidden-activity'
import { IdleReclaimer } from '../idle-reclaim'
import { SessionChangeBatcher } from '../sessions/change-batcher'
import type { LogFn } from '../storage'

/** An agent heard from this recently may be in the middle of an answer. */
const AGENT_QUIET_MS = 5_000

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
  diagnostics: { readonly heardAt: number }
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
  const agentSpeaks = (): boolean => {
    const quietMs = Date.now() - source.diagnostics.heardAt
    // Below zero the computer's clock was set back.
    return quietMs >= 0 && quietMs < AGENT_QUIET_MS
  }
  return new HostHousekeeping({
    isBusy: () =>
      source.isStartupLoading() ||
      source.hub.activeRequestCount > 0 ||
      source.sessions.hasActiveTurn() ||
      anyHiddenSession() ||
      agentSpeaks(),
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

  /** A request was answered; one that only reads does not keep the host in use. */
  noteRequest(method: string): void {
    if (isReadMethod(method)) this.idleReclaim.noteRead()
    else this.idleReclaim.noteUse()
  }

  /** A turn began or ended, or a question came or went. */
  noteTurns(): void {
    this.idleReclaim.noteUse()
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

  /** The start is over: what it left behind is the first to go. */
  checkIdle(): void {
    this.idleReclaim.arm()
  }

  dispose(): void {
    this.sessionChanges.dispose()
    this.idleReclaim.stop()
  }
}
