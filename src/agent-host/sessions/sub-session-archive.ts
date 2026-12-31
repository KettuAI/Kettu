// Archiving the sessions an agent started.

import type { RunningWork } from '@shared/agent-host'
import type { SessionView, SessionStatus, QueuedPrompt } from '@shared/thread'
import type { ToolSession } from '../session-tools/types'
import type { SessionRecord, JsonFileSaveOptions } from '../storage'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'

/** What it needs of the session manager. */
export interface SubSessionArchiveHost {
  readonly live: Map<string, Live>
  readonly deps: SessionManagerDeps
  readonly now: () => number
  readonly records: Map<string, SessionRecord>
  recordOf(sessionId: string): SessionRecord
  archiveByAgent(
    sessionId: string,
    byAgent: string,
    options?: { autoArchiveInboxItemId?: string },
  ): Promise<void>
  assertRegistered(sessionId: string): void
  waitingCountOf(live: Live, now?: number): number
  descendants(sessionId: string, origin?: SessionRecord['origin']): SessionRecord[]
  isArchived(record: SessionRecord): boolean
  toolSession(record: SessionRecord): ToolSession
  runningWork(sessionIds: readonly string[]): RunningWork[]
  startedBy(callerId: string): ToolSession[]
  children(parentId: string): SessionRecord[]
  archive(
    sessionId: string,
    subSessions?: boolean,
    options?: { autoArchive?: { inboxItemId?: string } },
  ): Promise<void>
  saveIndex(dirtyIds?: string | readonly string[], options?: JsonFileSaveOptions): void
  syncPendingInterSessionView(live: Live): void
  update(live: Live, changes: Partial<SessionView>): void
  persist(live: Live): void
  touch(sessionId: string): void
}

/** Archives finished sub-sessions and drops the reports they owe. */
export class SubSessionArchive {
  constructor(private readonly host: SubSessionArchiveHost) {}

  /**
   * Archives a session for the session that started it, which is done with it, so the reports of
   * its turns still waiting in that session's inter-session channel (or legacy queue) go too. A
   * session that archives itself, or one the user archives, still reports: its starter may be
   * waiting for that.
   */
  async archiveStarted(sessionId: string, byAgent: string): Promise<void> {
    const starterId = this.host.recordOf(sessionId).startedBy
    await this.host.archiveByAgent(sessionId, byAgent)
    if (!starterId) return
    this.dropPendingReports(starterId, new Set([sessionId]), null)
  }

  /**
   * Archives every idle/finished sub-session under `parentId` without touching running
   * sub-sessions, sessions with active background work, excluded sessions (or their ancestors),
   * failed/auth-required sessions (or their ancestors) when `includeFailed` is false,
   * or unrelated user sessions. When `options.by` is set (agent tool caller), scope stays
   * restricted to direct `startedBy` children.
   */
  async archiveCompletedSubsessions(
    parentId: string,
    options: { includeFailed?: boolean; excludeIds?: readonly string[]; by?: string } = {},
  ): Promise<{
    archived: Array<{ id: string; title: string }>
    skipped: Array<{ id: string; title: string; reason: string }>
  }> {
    const rootRecord = this.host.recordOf(parentId)
    if (options.by) this.host.assertRegistered(parentId)
    const includeFailed = options.includeFailed ?? true
    const excluded = new Set(options.excludeIds ?? [])
    const working: ReadonlySet<SessionStatus> = new Set([
      'starting',
      'running',
      'awaiting_permission',
    ])
    const isFailed = (status: SessionStatus): boolean =>
      status === 'failed' || status === 'auth_required'
    const hasWaiting = (rec: SessionRecord): boolean => {
      const live = this.host.live.get(rec.id)
      const persisted =
        !live && rec.archivedAt === undefined ? (rec.waitingDecisions?.length ?? 0) : 0
      const cards = this.host.deps.cards?.waiting(rec.id) ?? 0
      return (live ? this.host.waitingCountOf(live, this.host.now()) : persisted) + cards > 0
    }
    const skipReason = (record: SessionRecord, child: ToolSession): string | null => {
      if (excluded.has(child.id)) return 'excluded'
      if (child.origin === 'bot_main') return 'bot main conversation'
      if (working.has(child.status) || hasWaiting(record)) {
        const reason = working.has(child.status) ? child.status : 'awaiting_permission'
        return `still running (${reason})`
      }
      if (!includeFailed && isFailed(child.status)) return 'failed'
      const descendants = this.host
        .descendants(child.id)
        .filter((desc) => !this.host.isArchived(desc) && !this.host.live.get(desc.id)?.prepared)
      if (descendants.some((desc) => excluded.has(desc.id))) return 'excluded'
      if (descendants.some((desc) => desc.origin === 'bot_main')) return 'bot main conversation'
      if (
        descendants.some(
          (desc) => working.has(this.host.toolSession(desc).status) || hasWaiting(desc),
        )
      ) {
        return 'still running (descendant)'
      }
      if (
        !includeFailed &&
        descendants.some(
          (desc) => desc.origin !== 'subagent' && isFailed(this.host.toolSession(desc).status),
        )
      ) {
        return 'failed (descendant)'
      }
      if (this.host.runningWork([child.id]).length > 0) return 'has running background work'
      return null
    }
    const archived: Array<{ id: string; title: string }> = []
    const skipped: Array<{ id: string; title: string; reason: string }> = []

    if (options.by) {
      const children = this.host
        .startedBy(parentId)
        .filter(
          (child) => child.startedBy === parentId && child.origin !== 'subagent' && !child.archived,
        )
      for (const child of children) {
        const title = child.title ?? 'Untitled session'
        const record = this.host.live.get(child.id)?.record ?? this.host.records.get(child.id)
        if (!record || this.host.isArchived(record) || this.host.live.get(record.id)?.prepared)
          continue
        const reason = skipReason(record, child)
        if (reason !== null) {
          skipped.push({ id: child.id, title, reason })
          continue
        }
        try {
          await this.archiveStarted(child.id, options.by)
          archived.push({ id: child.id, title })
        } catch (error) {
          skipped.push({
            id: child.id,
            title,
            reason: error instanceof Error ? error.message : String(error),
          })
        }
      }
      return { archived, skipped }
    }

    if (this.host.isArchived(rootRecord)) {
      return { archived, skipped }
    }

    const visited = new Set<string>([parentId])
    const collectDirectRecords = (nodeId: string, includeStarted: boolean): SessionRecord[] => {
      const out: SessionRecord[] = []
      const seen = new Set<string>()
      for (const record of this.host.children(nodeId)) {
        if (seen.has(record.id)) continue
        seen.add(record.id)
        out.push(record)
      }
      if (includeStarted) {
        for (const started of this.host.startedBy(nodeId)) {
          if (seen.has(started.id)) continue
          const record = this.host.live.get(started.id)?.record ?? this.host.records.get(started.id)
          if (!record) continue
          seen.add(record.id)
          out.push(record)
        }
      }
      return out
    }

    const visit = async (nodeId: string, includeStarted: boolean): Promise<void> => {
      for (const record of collectDirectRecords(nodeId, includeStarted)) {
        if (visited.has(record.id)) continue
        visited.add(record.id)
        if (this.host.isArchived(record) || this.host.live.get(record.id)?.prepared) continue
        if (record.origin === 'subagent') {
          await visit(record.id, false)
          continue
        }

        const child = this.host.toolSession(record)
        const title = child.title ?? 'Untitled session'
        const reason = skipReason(record, child)
        if (reason !== null) {
          skipped.push({ id: child.id, title, reason })
          await visit(child.id, false)
          continue
        }
        try {
          await this.host.archive(child.id, true)
          this.dropPendingReports(parentId, new Set([child.id]), null)
          archived.push({ id: child.id, title })
        } catch (error) {
          skipped.push({
            id: child.id,
            title,
            reason: error instanceof Error ? error.message : String(error),
          })
        }
      }
    }

    await visit(parentId, true)
    return { archived, skipped }
  }

  /**
   * Removes pending completion reports originating from `stoppedSessionIds` (scoped to `hostId`,
   * or local reports when null) waiting in `targetSessionId`'s inter-session channel or queue.
   */
  dropPendingReports(
    targetSessionId: string,
    stoppedSessionIds: ReadonlySet<string>,
    hostId: string | null = null,
  ): number {
    if (stoppedSessionIds.size === 0) return 0
    const shouldDrop = (item: QueuedPrompt): boolean => {
      const from = item.from
      if (!from?.ended) return false
      if (!stoppedSessionIds.has(from.sessionId)) return false
      if (hostId !== null) return from.hostId === hostId
      return from.hostId === undefined || from.hostId === null
    }
    const target = this.host.live.get(targetSessionId)
    if (!target) {
      const record = this.host.records.get(targetSessionId)
      if (!record?.pendingInterSession?.length) return 0
      const rest = record.pendingInterSession.filter((item) => !shouldDrop(item))
      const dropped = record.pendingInterSession.length - rest.length
      if (dropped === 0) return 0
      if (rest.length > 0) record.pendingInterSession = rest
      else delete record.pendingInterSession
      this.host.saveIndex(targetSessionId)
      return dropped
    }
    let dropped = 0
    const nextPending = target.pendingInterSession.filter((item) => !shouldDrop(item))
    if (nextPending.length !== target.pendingInterSession.length) {
      dropped += target.pendingInterSession.length - nextPending.length
      target.pendingInterSession = nextPending
      this.host.syncPendingInterSessionView(target)
      if (nextPending.length === 0 && target.interSessionTimer) {
        clearTimeout(target.interSessionTimer)
        target.interSessionTimer = null
      }
    }
    const { queue } = target.thread.session
    const rest = queue.filter((item) => !shouldDrop(item))
    if (rest.length !== queue.length) {
      dropped += queue.length - rest.length
      this.host.update(target, {
        queue: rest,
        ...(rest.length === 0 ? { queuePaused: false } : {}),
      })
    }
    if (dropped > 0) {
      this.host.persist(target)
      this.host.touch(target.id)
    }
    return dropped
  }
}
