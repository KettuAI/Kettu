// Reading entries and usage of a stored thread.

import type { ThreadEntry, AgentId } from '@shared/thread'
import { logText } from '../localized-error'
import type { SessionRecord } from '../storage'
import {
  type StoredThread,
  type ThreadPage,
  splitLinks,
  type ThreadHead,
  type StoredSession,
  type PositionedEntry,
  type StoredEntry,
} from '../threads/model'
import type { TurnUsage } from '@shared/turn-usage'
import type { ThreadStore } from '../threads/store'
import type {
  AntigravitySessionUsageTarget,
  AntigravitySessionUsageSnapshot,
} from '../usage/antigravity-subagents'
import type { SessionManagerDeps } from './deps'
import { hasReadableStoredThread, sanitizeEntries } from './stored-entries'
import type { AgentModels } from './agent-models'

/** What it needs of the session manager. */
export interface StoredReadsHost {
  readonly deps: SessionManagerDeps
  readonly agentModels: AgentModels
  isCurrent(record: SessionRecord, head: StoredThread['head']): boolean
  readThread(record: SessionRecord, window?: boolean): Promise<StoredThread | null>
  hydrateTurnEntries(sessionId: string, entries: ThreadEntry[]): Promise<ThreadEntry[]>
}

/** Reads parts of a thread from the store. */
export class StoredReads {
  constructor(private readonly host: StoredReadsHost) {}

  // Snapshots and pages: a session's view with the latest page of its thread, from memory while
  // it is live and from the thread store otherwise.

  /** The stored thread's page, or null when there is none for the session's current ACP session. */
  async readPage<T extends ThreadPage>(
    record: SessionRecord,
    read: (store: ThreadStore) => Promise<T | null>,
    options?: { anyHead?: boolean },
  ): Promise<T | null> {
    const store = this.host.deps.threads
    if (!store || (!options?.anyHead && !hasReadableStoredThread(record))) return null
    let page: T | null
    try {
      page = await read(store)
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not read the thread of session ${record.id}: ${(error as Error).message}`,
      )
      return null
    }
    if (!page || (!options?.anyHead && !this.host.isCurrent(record, page.head))) return null
    const split = splitLinks(page.entries)
    const entries = sanitizeEntries(split ?? page.entries)
    return {
      ...page,
      ...(entries !== page.entries ? { entries } : {}),
      session: {
        ...page.session,
        config: this.host.agentModels.mergeDetachedCatalogModels(
          record,
          this.host.deps.agents.restoreConfig(record.agentId, page.session.config, record),
        ),
      },
    }
  }

  /** 仅读取单条会话头与 StoredSession（走 reader 单行查表），避免为配置或存在性判断加载整段长会话。 */
  async readHead(record: SessionRecord): Promise<(ThreadHead & { session: StoredSession }) | null> {
    const store = this.host.deps.threads
    if (!store || !hasReadableStoredThread(record)) return null
    if (typeof store.head !== 'function') {
      const full = await this.host.readThread(record)
      return full ? { ...full.head, session: full.session } : null
    }
    try {
      const stored = await store.head(record.id)
      return stored && this.host.isCurrent(record, stored) ? stored : null
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not read the thread head of session ${record.id}: ${(error as Error).message}`,
      )
      return null
    }
  }

  /** A session's stored entries of one kind, without loading the rest of its thread. */
  async readKind(
    record: SessionRecord,
    kind: ThreadEntry['kind'],
  ): Promise<{ head: ThreadHead; entries: PositionedEntry[] } | null> {
    const store = this.host.deps.threads
    if (!store || !hasReadableStoredThread(record)) return null
    if (typeof store.byKind !== 'function') {
      const full = await this.host.readThread(record)
      return full
        ? { head: full.head, entries: full.entries.filter((item) => item.entry.kind === kind) }
        : null
    }
    try {
      const stored = await store.byKind(record.id, kind)
      return stored && this.host.isCurrent(record, stored.head) ? stored : null
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not read the ${kind} entries of session ${record.id}: ${(error as Error).message}`,
      )
      return null
    }
  }

  /** 仅按唯一索引读取单条条目（走 reader），用于精确校验某条目是否存在而无需加载整条会话。 */
  async readEntry(record: SessionRecord, entryId: string): Promise<StoredEntry | null> {
    const store = this.host.deps.threads
    if (!store || !hasReadableStoredThread(record)) return null
    if (typeof store.entry !== 'function') {
      const full = await this.host.readThread(record)
      const hit = full?.entries.find((item) => item.entry.id === entryId)
      return full && hit ? { head: full.head, entry: hit.entry } : null
    }
    try {
      const stored = await store.entry(record.id, entryId)
      return stored && this.host.isCurrent(record, stored.head) ? stored : null
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not read entry ${entryId} of session ${record.id}: ${(error as Error).message}`,
      )
      return null
    }
  }

  async readSessionTurnUsage(
    sessionId: string,
    turnEntryIds?: readonly string[],
  ): Promise<Record<string, TurnUsage>> {
    const usage = this.host.deps.usage
    if (!usage?.sessionTurnUsage) return {}
    try {
      return turnEntryIds === undefined
        ? await usage.sessionTurnUsage(sessionId)
        : await usage.sessionTurnUsage(sessionId, turnEntryIds)
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not read per-turn usage for session ${sessionId}: ${logText(error)}`,
      )
      return {}
    }
  }

  async readSubagentTurnUsage(agentId: AgentId, acpSessionId: string): Promise<TurnUsage | null> {
    const usage = this.host.deps.usage
    if (!usage?.subagentTurnUsage) return null
    try {
      return await usage.subagentTurnUsage(agentId, acpSessionId)
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not read subagent usage for ${agentId}/${acpSessionId}: ${logText(error)}`,
      )
      return null
    }
  }

  async readAntigravitySessionSnapshot(
    target: AntigravitySessionUsageTarget,
  ): Promise<AntigravitySessionUsageSnapshot | null> {
    const usage = this.host.deps.usage
    if (!usage?.readAntigravitySessionSnapshot) return null
    try {
      return await usage.readAntigravitySessionSnapshot(target)
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not read Antigravity session snapshot for ${target.acpSessionId}: ${logText(error)}`,
      )
      return null
    }
  }

  async hydratePage<T extends ThreadPage>(sessionId: string, page: T | null): Promise<T | null> {
    if (!page) return null
    const entries = await this.host.hydrateTurnEntries(sessionId, page.entries)
    return entries === page.entries ? page : { ...page, entries }
  }
}
