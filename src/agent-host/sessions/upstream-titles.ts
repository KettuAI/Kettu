// Keeping an agent's own title and archive state in step with the session's.

import { type AgentId, harnessOf } from '@shared/thread'
import { agentError } from '../agent-manager/errors'
import type { AgentRuntime } from '../agent-manager/deps'
import { AgentRequestError } from '../connection'
import type { SessionRecord } from '../storage'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { unknownSession } from './notices'
import { noteMissingUpstream } from './missing-upstream'

/** What it needs of the session manager. */
export interface UpstreamTitlesHost {
  readonly deps: SessionManagerDeps
  readonly live: Map<string, Live>
  readonly records: Map<string, SessionRecord>
  readonly lastSyncedUpstreamTitles: Map<string, string>
  readonly upstreamTitleSyncs: Map<string, { pending: string | null; running: Promise<void> }>
  children(parentId: string): SessionRecord[]
  effectiveRecordTitle(
    record: Pick<SessionRecord, 'origin' | 'task' | 'title' | 'routine'>,
    rawTitle?: string | null,
  ): string | null
  stopped(): boolean
  isArchived(record: SessionRecord): boolean
  isTeardownPending(sessionId: string): boolean
}

/** Tells the agents a session's title and whether it is archived. */
export class UpstreamTitles {
  constructor(private readonly host: UpstreamTitlesHost) {}

  /** Non-subagent records belonging to `root`'s archive tree, skipping individually-archived subtrees. */
  activeArchiveTree(root: SessionRecord, staying?: ReadonlySet<string>): SessionRecord[] {
    const out: SessionRecord[] = []
    const walk = (parentId: string): void => {
      for (const child of this.host.children(parentId)) {
        if (staying?.has(child.id)) continue
        if (child.archivedAt !== undefined) continue
        walk(child.id)
        if (child.origin !== 'subagent') out.push(child)
      }
    }
    walk(root.id)
    out.push(root)
    return out
  }

  /** Syncs archive/unarchive state upstream for agents that declare `capabilities.archiveSession`. */
  async syncUpstreamArchive(items: readonly SessionRecord[], archive: boolean): Promise<void> {
    const targets: {
      item: SessionRecord
      agentId: AgentId
      acpSessionId: string
      runtime: AgentRuntime
    }[] = []
    for (const item of items) {
      if (item.origin === 'subagent') continue
      const owned = [
        { agentId: item.agentId, acpSessionId: item.acpSessionId },
        ...(item.earlier ?? []),
      ].filter((owner) => owner.acpSessionId !== '')
      for (const { agentId, acpSessionId } of owned) {
        if (!this.host.deps.agents.has(agentId) || this.host.deps.agents.isDisabled?.(agentId))
          continue
        let runtime = this.host.deps.agents.runtime(agentId)
        if (
          !runtime &&
          harnessOf(agentId) === 'codex' &&
          typeof this.host.deps.agents.ensureReady === 'function'
        ) {
          try {
            runtime = await this.host.deps.agents.ensureReady(agentId)
          } catch (error) {
            this.host.deps.diagnostics.log(
              'warn',
              `session/${archive ? 'archive skipped' : 'unarchive failed'} for ${item.id}: ${(error as Error).message}`,
            )
            if (!archive) throw agentError(error)
            continue
          }
        }
        if (!runtime?.init.capabilities.archiveSession) continue
        const method = archive
          ? runtime.connection.archiveSession
          : runtime.connection.unarchiveSession
        if (typeof method === 'function') {
          targets.push({ item, agentId, acpSessionId, runtime })
        }
      }
    }
    const synced: typeof targets = []
    for (const target of targets) {
      try {
        const { connection } = target.runtime
        const outcome = archive
          ? await connection.archiveSession!(target.acpSessionId)
          : await connection.unarchiveSession!(target.acpSessionId)
        if (outcome === 'missing') noteMissingUpstream(this.host.deps.agents.name(target.agentId))
        else synced.push(target)
      } catch (error) {
        if (error instanceof AgentRequestError && unknownSession(error)) continue
        this.host.deps.diagnostics.log(
          'warn',
          `session/${archive ? 'archive' : 'unarchive'} failed for ${target.item.id}: ${(error as Error).message}`,
        )
        for (const prev of [...synced].reverse()) {
          const undo = archive
            ? prev.runtime.connection.unarchiveSession
            : prev.runtime.connection.archiveSession
          await undo?.call(prev.runtime.connection, prev.acpSessionId).catch(() => {})
        }
        throw agentError(error)
      }
    }
  }

  /**
   * Returns a Kettu-owned title to push when a session binds to a fresh upstream thread, skipping
   * temporary first-message fallback placeholders (`titleSource === undefined`).
   */
  private initialUpstreamTitle(
    record: SessionRecord,
    live?: Live,
    options?: { includeAgent?: boolean },
  ): string | null {
    if (record.customTitle !== undefined) return record.customTitle
    const hasOwnedTitle =
      record.titleSource === 'written' ||
      record.titleSource === 'given' ||
      (options?.includeAgent === true && record.titleSource === 'agent')
    if (!hasOwnedTitle) return null
    return this.host.effectiveRecordTitle(record, live ? live.thread.session.title : record.title)
  }

  syncInitialUpstreamTitle(live: Live, options?: { includeAgent?: boolean }): void {
    const title = this.initialUpstreamTitle(live.record, live, options)
    if (title) this.syncUpstreamTitle(live.id, title, { dedupe: true })
  }

  private upstreamTitleTargets(
    record: SessionRecord,
  ): { agentId: AgentId; acpSessionId: string }[] {
    const owned = [
      { agentId: record.agentId, acpSessionId: record.acpSessionId },
      ...(record.earlier ?? []),
    ]
    const seen = new Set<string>()
    const targets: { agentId: AgentId; acpSessionId: string }[] = []
    for (const owner of owned) {
      if (owner.acpSessionId === '') continue
      if (
        !this.host.deps.agents.has(owner.agentId) ||
        this.host.deps.agents.isDisabled?.(owner.agentId)
      ) {
        continue
      }
      const runtime = this.host.deps.agents.runtime(owner.agentId)
      if (runtime) {
        if (
          !runtime.init.capabilities.renameSession ||
          typeof runtime.connection.renameSession !== 'function'
        ) {
          continue
        }
      } else if (
        harnessOf(owner.agentId) !== 'codex' ||
        typeof this.host.deps.agents.ensureReady !== 'function'
      ) {
        continue
      }
      const key = `${owner.agentId}\0${owner.acpSessionId}`
      if (seen.has(key)) continue
      seen.add(key)
      targets.push({ agentId: owner.agentId, acpSessionId: owner.acpSessionId })
    }
    return targets
  }

  /**
   * Best-effort, per-session serialized sync of Kettu session titles back to upstream agents that
   * declare `capabilities.renameSession` (such as Codex `thread/name/set`).
   */
  syncUpstreamTitle(sessionId: string, title: string, options?: { dedupe?: boolean }): void {
    if (this.host.stopped()) return
    const normalized = title.trim().replace(/\s+/g, ' ')
    if (!normalized) return
    const live = this.host.live.get(sessionId)
    const record = live?.record ?? this.host.records.get(sessionId)
    if (!record || record.origin === 'subagent' || live?.prepared || this.host.isArchived(record)) {
      return
    }
    if (this.upstreamTitleTargets(record).length === 0) return
    if (options?.dedupe) {
      const key = `${record.agentId}\0${record.acpSessionId}\0${normalized}`
      if (this.host.lastSyncedUpstreamTitles.get(sessionId) === key) return
    }
    const existing = this.host.upstreamTitleSyncs.get(sessionId)
    if (existing) {
      existing.pending = normalized
      return
    }
    const state: { pending: string | null; running: Promise<void> } = {
      pending: normalized,
      running: Promise.resolve(),
    }
    state.running = this.runUpstreamTitleSync(sessionId, state).finally(() => {
      if (this.host.upstreamTitleSyncs.get(sessionId) === state) {
        this.host.upstreamTitleSyncs.delete(sessionId)
      }
    })
    this.host.upstreamTitleSyncs.set(sessionId, state)
  }

  private async runUpstreamTitleSync(
    sessionId: string,
    state: { pending: string | null; running: Promise<void> },
  ): Promise<void> {
    while (state.pending !== null && !this.host.stopped()) {
      const nextTitle = state.pending
      state.pending = null
      const live = this.host.live.get(sessionId)
      const record = live?.record ?? this.host.records.get(sessionId)
      if (
        !record ||
        record.origin === 'subagent' ||
        live?.prepared ||
        this.host.isArchived(record) ||
        this.host.isTeardownPending(sessionId)
      ) {
        return
      }
      const targets = this.upstreamTitleTargets(record)
      if (targets.length === 0) return
      for (const target of targets) {
        if (this.host.stopped() || state.pending !== null) break
        let runtime = this.host.deps.agents.runtime(target.agentId)
        if (
          !runtime &&
          harnessOf(target.agentId) === 'codex' &&
          typeof this.host.deps.agents.ensureReady === 'function'
        ) {
          try {
            runtime = await this.host.deps.agents.ensureReady(target.agentId)
          } catch (error) {
            this.host.deps.diagnostics.log(
              'warn',
              `session/rename sync skipped for ${sessionId}: ${(error as Error).message}`,
            )
            continue
          }
        }
        if (this.host.stopped() || state.pending !== null) break
        const currentLive = this.host.live.get(sessionId)
        const currentRecord = currentLive?.record ?? this.host.records.get(sessionId)
        if (
          !currentRecord ||
          currentRecord.origin === 'subagent' ||
          currentLive?.prepared ||
          this.host.isArchived(currentRecord) ||
          this.host.isTeardownPending(sessionId)
        ) {
          return
        }
        const stillOwned =
          (currentRecord.agentId === target.agentId &&
            currentRecord.acpSessionId === target.acpSessionId) ||
          (currentRecord.earlier?.some(
            (owner) =>
              owner.agentId === target.agentId && owner.acpSessionId === target.acpSessionId,
          ) ??
            false)
        if (!stillOwned) continue
        if (
          !runtime?.init.capabilities.renameSession ||
          typeof runtime.connection.renameSession !== 'function' ||
          runtime.connection.isClosed
        ) {
          continue
        }
        try {
          await runtime.connection.renameSession(target.acpSessionId, nextTitle)
          if (
            target.agentId === currentRecord.agentId &&
            target.acpSessionId === currentRecord.acpSessionId
          ) {
            this.host.lastSyncedUpstreamTitles.set(
              sessionId,
              `${target.agentId}\0${target.acpSessionId}\0${nextTitle}`,
            )
          }
        } catch (error) {
          if (error instanceof AgentRequestError && unknownSession(error)) continue
          this.host.deps.diagnostics.log(
            'warn',
            `session/rename sync failed for ${sessionId}: ${(error as Error).message}`,
          )
        }
      }
    }
  }
}
