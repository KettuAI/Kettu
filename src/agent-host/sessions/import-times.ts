// Gives imported sessions back the time that opening them took: up to 0.1.100 the first load of
// one's history counted as activity, which moved it to the top of the lists.

import { harnessOf } from '@shared/thread'
import type { SessionView } from '@shared/thread'
import type { SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'

/** What it needs of the session manager. */
export interface ImportTimesHost {
  readonly deps: Pick<SessionManagerDeps, 'importDiscovery'>
  readonly records: Map<string, SessionRecord>
  readonly live: Map<string, Live>
  update(live: Live, changes: Partial<SessionView>): void
  saveIndex(sessionId: string): void
  touch(sessionId: string): void
}

/** Whether nothing was sent in the session since its import, as far as its record tells. */
function unused(record: SessionRecord, live: Live | undefined): boolean {
  const { importInfo: info } = record
  // Only a session that goes on in its source has the history the source shows.
  if (info && (info.tier !== 'native' || info.forked)) return false
  if (info?.sourceSessionId && info.sourceSessionId !== record.acpSessionId) return false
  return (
    !live?.turn &&
    record.acpSessionId !== '' &&
    record.lastTurn === undefined &&
    record.turnOrigin === undefined &&
    record.interrupted === undefined &&
    record.rewound === undefined &&
    record.carry === undefined &&
    record.carried === undefined &&
    !record.earlier?.length &&
    !record.queue?.length &&
    !record.pendingInterSession?.length
  )
}

export class ImportTimes {
  private readonly checking = new Set<string>()

  constructor(private readonly host: ImportTimesHost) {}

  /** Checks an imported session that is opened, once for good; the opening does not wait for it. */
  check(sessionId: string): void {
    const record = this.host.records.get(sessionId)
    if (!record?.imported || record.importTimeKept || this.checking.has(sessionId)) return
    if (!this.host.deps.importDiscovery) return
    this.checking.add(sessionId)
    void this.restore(record)
      .catch(() => {}) // Read again the next time it is opened.
      .finally(() => this.checking.delete(sessionId))
  }

  private async restore(record: SessionRecord): Promise<void> {
    const { host } = this
    const isUnused = (): boolean => unused(record, host.live.get(record.id))
    const at = isUnused() ? await this.lastMessageAt(record) : null
    if (host.records.get(record.id) !== record) return
    record.importTimeKept = true
    // One written to after its import was used, if only outside Kettu.
    const importedAt = record.unarchivedAt ?? Infinity
    if (at !== null && at <= importedAt && at < record.updatedAt && isUnused()) {
      record.updatedAt = at
      const live = host.live.get(record.id)
      if (live) host.update(live, { updatedAt: at })
      host.touch(record.id)
    }
    host.saveIndex(record.id)
  }

  /** When the last message of the session's source was written; null when nothing there says. */
  private async lastMessageAt(record: SessionRecord): Promise<number | null> {
    const preview = await this.host.deps.importDiscovery!.preview({
      harnessId: record.importInfo?.sourceHarness ?? harnessOf(record.agentId),
      agentId: record.agentId,
      nativeSessionId: record.acpSessionId,
      configDir: record.importInfo?.sourceConfigDir ?? record.configDir ?? null,
    })
    // Not the preview's own time, which can be that of a file the agent touches as it loads it.
    const last = preview?.recentTurns.at(-1)?.at
    const at = last ? Date.parse(last) : NaN
    return Number.isFinite(at) && at > 0 ? at : null
  }
}
