// Sessions nobody has used for long, and archiving them.

import type { SessionSummary } from '@shared/agent-host'
import type { SessionIndexes } from './indexes'
import { worktreeUnsettled } from '../worktrees/held-work'
import type { SessionRecord, ReturnedFile } from '../storage'
import { INACTIVE_CHECKS, type IdleArchiveHold, idleArchiveHold } from './idle-archive'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { isFolder } from './worktree-records'
import type { SessionWorktrees } from './session-worktrees'
import type { BotWorktrees } from './bot-worktrees'

/** What it needs of the session manager. */
export interface InactiveSessionsHost {
  readonly sessionIndexes: SessionIndexes
  readonly live: Map<string, Live>
  readonly records: Map<string, SessionRecord>
  readonly now: () => number
  readonly watchers: Map<string, Set<string>>
  readonly reviving: Map<string, Promise<Live>>
  readonly releasing: Map<string, Promise<void>>
  readonly deps: SessionManagerDeps
  readonly botWorktrees: BotWorktrees
  readonly worktrees: SessionWorktrees
  stopped(): boolean
  archive(
    sessionId: string,
    subSessions?: boolean,
    options?: { autoArchive?: { inboxItemId?: string } },
  ): Promise<void>
  descendants(sessionId: string, origin?: SessionRecord['origin']): SessionRecord[]
  isArchived(record: SessionRecord): boolean
  isProjectArchived(
    record: Pick<SessionRecord, 'projectPath' | 'projectOwner' | 'scratch'>,
  ): boolean
  summary(sessionId: string): SessionSummary
  inFront(sessionId: string): boolean
  isTeardownPending(sessionId: string): boolean
  familyBusy(sessionId: string, ownTurn: boolean): boolean
  returned(): (ReturnedFile['messages'][number] & { portId?: string })[]
  children(parentId: string): SessionRecord[]
  indexRecordLinks(record: SessionRecord): void
  saveRecord(sessionId: string): void
  /** A session that moved under a parent, which is never settled itself. */
  unsettle(record: SessionRecord): void
}

/** Finds inactive sessions and what keeps them. */
export class InactiveSessions {
  constructor(private readonly host: InactiveSessionsHost) {}

  /** Top-level sessions without activity for `idleMs` that nothing known right now holds back. */
  inactiveSessions(idleMs: number): string[] {
    return this.host.sessionIndexes
      .unarchivedTopLevelIds()
      .filter((id) => this.inactiveHold(id, idleMs) === null)
  }

  /** How many top-level sessions archiving after `idleMs` would take now. */
  async countInactive(idleMs: number): Promise<number> {
    const waiting = this.inactiveSessions(idleMs)
    let count = 0
    const next = async (): Promise<void> => {
      for (let id = waiting.pop(); id !== undefined; id = waiting.pop()) {
        if ((await this.inactiveWorkHold(id)) === null) count++
      }
    }
    await Promise.all(Array.from({ length: INACTIVE_CHECKS }, next))
    return count
  }

  /**
   * Archives a session without activity for `idleMs`, with its sub-sessions, unless something came
   * up since it was found; resolves to what holds it, null once archived. Its worktree stays.
   */
  async archiveInactive(
    sessionId: string,
    idleMs: number,
    wanted: () => boolean = () => true,
  ): Promise<IdleArchiveHold | null> {
    const held =
      this.inactiveHold(sessionId, idleMs) ??
      (await this.inactiveWorkHold(sessionId)) ??
      // The look at its terminals and worktree took a while; nothing is awaited from here on.
      this.inactiveHold(sessionId, idleMs)
    if (held !== null) return held
    if (this.host.stopped() || !wanted()) return 'gone'
    await this.host.archive(sessionId)
    return null
  }

  /** The sub-sessions and subagents that would go with a session, not those archived already. */
  private inactiveFamily(sessionId: string): SessionRecord[] {
    return this.host.descendants(sessionId).filter((item) => !this.host.isArchived(item))
  }

  private inactiveHold(sessionId: string, idleMs: number): IdleArchiveHold | null {
    const record = this.host.live.get(sessionId)?.record ?? this.host.records.get(sessionId)
    if (!record || !this.host.records.has(sessionId) || this.host.isProjectArchived(record))
      return 'gone'
    const now = this.host.now()
    // Most sessions are too recent, so their families are not looked up.
    if (now - record.updatedAt < idleMs) return 'active'
    return idleArchiveHold(record, this.inactiveFamily(sessionId), {
      now,
      idleMs,
      inUse: (item) => this.heldInUse(item),
      needsAttention: (item) => {
        const { attention, permissionCount } = this.host.summary(item.id)
        return attention !== 'none' || permissionCount > 0
      },
    })
  }

  heldInUse(record: SessionRecord): boolean {
    const { id } = record
    if (this.host.inFront(id) || (this.host.watchers.get(id)?.size ?? 0) > 0) return true
    if (
      this.host.reviving.has(id) ||
      this.host.releasing.has(id) ||
      this.host.isTeardownPending(id)
    )
      return true
    if (
      this.host.familyBusy(id, true) ||
      this.host.returned().some((item) => item.sessionId === id)
    ) {
      return true
    }
    if (this.host.deps.sessionInUse?.(id) === true) return true
    const live = this.host.live.get(id)
    if (!live) return false
    const { queue } = live.thread.session
    return (
      live.prepared !== null ||
      queue.length > 0 ||
      live.pendingInterSession.length > 0 ||
      this.host.botWorktrees.activeSessionHoldReason(live) !== null
    )
  }

  /** What only asking elsewhere tells: open terminals, which archiving ends, and unmerged work. */
  private async inactiveWorkHold(sessionId: string): Promise<IdleArchiveHold | null> {
    const root = this.host.live.get(sessionId)?.record ?? this.host.records.get(sessionId)
    if (!root) return 'gone'
    return this.familyWorkHold([root, ...this.inactiveFamily(sessionId)])
  }

  async familyWorkHold(family: readonly SessionRecord[]): Promise<IdleArchiveHold | null> {
    const seen = new Set<string>()
    for (const { id, worktree, agentWorktree } of family) {
      if (agentWorktree && (await isFolder(agentWorktree.path))) return 'worktree'
      // One whose record could not be read says nothing of what is on disk.
      if (worktree?.path === '') return 'worktree'
      if (!worktree || worktree.removed !== undefined || seen.has(worktree.path)) continue
      seen.add(worktree.path)
      const state = await this.host.worktrees.inspectWorktree(id).catch(() => null)
      if (!state || worktreeUnsettled(state) !== null) return 'worktree'
    }
    for (const { id, origin } of family) {
      if (origin === 'subagent') continue
      const open = await this.host.deps.terminalsOpen?.(id).catch(() => true)
      if (open) return 'terminal'
    }
    return null
  }

  /**
   * The sub-sessions right under a session that the list shows, reached through its subagents,
   * which belong to it: not one archived on its own, nor one a window prepared and never sent.
   */
  listedSubSessions(sessionId: string): SessionRecord[] {
    return this.host.children(sessionId).flatMap((child) => {
      if (child.origin === 'subagent') return this.listedSubSessions(child.id)
      if (child.side) return []
      const listed = child.archivedAt === undefined && !this.host.live.get(child.id)?.prepared
      return listed ? [child] : []
    })
  }

  /** Puts the sub-sessions a session left in the list when archived back under it. */
  takeBackSubSessions(record: SessionRecord): void {
    const left = record.leftSubSessions
    if (!left) return
    delete record.leftSubSessions
    const expectedParent = record.parentId
    for (const id of left) {
      const child = this.host.live.get(id)?.record ?? this.host.records.get(id)
      // One deleted since stays gone, and one another tree took stays there.
      if (!child || child.parentId !== expectedParent) continue
      child.parentId = record.id
      this.host.indexRecordLinks(child)
      // Only a top-level session is pinned or settled.
      delete child.pinnedAt
      delete child.pinScope
      if (child.settledAt !== undefined) this.host.unsettle(child)
      this.host.saveRecord(id)
    }
  }
}
