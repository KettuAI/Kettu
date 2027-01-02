// A session that opens as it is stored, without its agent. Whether a program outside Kettu has it
// or wrote to it cannot be told while the host still starts, nor while the login shell is read,
// which says where the agent keeps its files. The stored page is shown all the same, and the
// session is opened again as ever once it can be told. Until then it is not live, so all that
// writes to it waits as well.

import type { SessionSnapshot } from '@shared/thread'
import type { SessionRecord } from '../storage'
import type { ImageMode, ThreadPage } from '../threads/model'
import type { BotTargetCards } from './bot-target-cards'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import type { ProjectGate } from './project-gate'
import { isEmptyStoredThread } from './stored-entries'
import type { StoredReads } from './stored-reads'
import type { ThreadPages } from './thread-pages'

/** What it needs of the session manager. */
export interface StoredOpensHost {
  readonly deps: Pick<SessionManagerDeps, 'diagnostics'>
  readonly live: ReadonlyMap<string, Live>
  readonly storedReads: StoredReads
  readonly botTargets: BotTargetCards
  readonly threadPages: ThreadPages
  readonly projectGate: ProjectGate
  stopped(): boolean
  has(sessionId: string): boolean
  recordOf(sessionId: string): SessionRecord
  /** Whether the thread stays as it is stored: nothing to take back, no queue to go on with. */
  staysStored(record: SessionRecord): boolean
  /** What telling `outsideState` waits for; null when it can be told now. */
  outsideWaiting(record: SessionRecord): Promise<unknown> | null
  outsideState(record: SessionRecord): Promise<'held' | 'written' | 'current'>
  open(sessionId: string): Promise<SessionSnapshot>
}

export class StoredOpens {
  /** The sessions shown before it could be told who else has them. */
  private readonly unchecked = new Set<string>()

  constructor(private readonly host: StoredOpensHost) {}

  /** The view of a session from its stored page; null when it went live, or away, meanwhile. */
  async answer(record: SessionRecord, page: ThreadPage): Promise<SessionSnapshot | null> {
    const { host } = this
    const hydrated = await host.storedReads.hydratePage(record.id, page)
    await host.botTargets.persistStaleBotTargetCards(record, hydrated?.entries)
    if (host.live.has(record.id) || !host.has(record.id)) return null
    const snapshot = host.threadPages.storedSnapshot(record, hydrated)
    if (host.projectGate.hasAnySkippedProjectConfig()) {
      const skipped = await host.projectGate.computeProjectConfigSkipped(record)
      if (skipped) snapshot.session = { ...snapshot.session, projectConfigSkipped: skipped }
    }
    return snapshot
  }

  /**
   * Opens a session before it can be told who else has it; null when that can be told, or when
   * its stored page is not all there is to show, and the session opens as ever.
   */
  async openUnchecked(
    sessionId: string,
    images: ImageMode,
    digest: boolean,
  ): Promise<SessionSnapshot | null> {
    const { host } = this
    if (host.live.has(sessionId)) return null
    const record = host.recordOf(sessionId)
    const waiting = host.outsideWaiting(record)
    if (!waiting || !host.staysStored(record)) return null
    const page = await host.storedReads.readPage(record, (store) =>
      store.page(sessionId, null, null, images, digest),
    )
    if (!page || isEmptyStoredThread(record, page.entries, page.from, page.older)) return null
    const snapshot = await this.answer(record, page)
    if (snapshot) this.checkLater(sessionId, waiting)
    return snapshot
  }

  /** What an open would have brought in reaches those who show the session as patches. */
  private checkLater(sessionId: string, waiting: Promise<unknown>): void {
    if (this.unchecked.has(sessionId)) return
    this.unchecked.add(sessionId)
    void waiting
      .catch(() => {})
      .then(() => {
        this.unchecked.delete(sessionId)
        return this.check(sessionId)
      })
      .catch((error: unknown) => {
        this.host.deps.diagnostics.log(
          'warn',
          `Could not look for changes of session ${sessionId} outside Kettu: ${(error as Error).message}`,
        )
      })
  }

  private async check(sessionId: string): Promise<void> {
    const { host } = this
    if (host.stopped() || !host.has(sessionId)) return
    // One that is live came back on a way that looks for the other program itself.
    if (!host.live.has(sessionId)) {
      const state = await host.outsideState(host.recordOf(sessionId))
      if (host.stopped() || !host.has(sessionId)) return
      if (state === 'current' && !host.live.has(sessionId)) return
    }
    await host.open(sessionId)
  }
}
