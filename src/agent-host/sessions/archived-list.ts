import path from 'node:path'
import {
  DEFAULT_ARCHIVED_LIST_LIMIT,
  MAX_ARCHIVED_LIST_LIMIT,
  type ArchivedSessionItem,
  type ArchivedSessionsPage,
  type ArchivedSessionsStats,
  type HostParams,
  type SessionSummary,
} from '@shared/agent-host'
import type { BotWorkVisibility } from '@shared/bots'
import { foldBulk, queryWords } from '@shared/search-fold'
import type { AgentId } from '@shared/thread'
import { pathKey } from '../paths'
import type { SessionRecord } from '../storage'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'

/** What it needs of the session manager. */
export interface ArchivedListHost {
  readonly deps: SessionManagerDeps
  readonly records: Map<string, SessionRecord>
  readonly live: Map<string, Live>
  readonly missing: Set<string>
  effectiveRecordTitle(
    record: Pick<SessionRecord, 'origin' | 'task' | 'title' | 'routine'>,
    rawTitle?: string | null,
  ): string | null
  children(parentId: string): SessionRecord[]
  summary(sessionId: string): SessionSummary
  findProjectByPath(
    folderPath: string,
  ):
    | { path: string; name: string; folders?: readonly string[]; archivedAt?: number | null }
    | undefined
  owningProjectOf(
    record: Pick<SessionRecord, 'projectPath' | 'projectOwner' | 'scratch'>,
  ):
    | { path: string; name: string; folders?: readonly string[]; archivedAt?: number | null }
    | undefined
  isListedOrigin(origin: SessionSummary['origin'] | undefined): boolean
  isNonEmptyBotMain(record: SessionRecord): boolean
  isArchived(record: SessionRecord): boolean
  botWorkVisibilityOf(record: SessionRecord): BotWorkVisibility
  isScratchRecord(record: Pick<SessionRecord, 'projectPath' | 'scratch'>): boolean
}

/** The list of archived sessions and its counts. */
export class ArchivedList {
  constructor(private readonly host: ArchivedListHost) {}

  /** Counts non-subagent, non-prepared user sub-sessions archived under `rootId`. */
  private countArchivedSubSessions(rootId: string): number {
    const visited = new Set<string>([rootId])
    const walk = (id: string): number => {
      let total = 0
      for (const child of this.host.children(id)) {
        if (visited.has(child.id)) continue
        visited.add(child.id)
        if (this.host.live.get(child.id)?.prepared) continue
        if (
          child.origin === 'routine' ||
          child.origin === 'task' ||
          child.origin === 'bot_main' ||
          child.origin === 'bot_work'
        ) {
          continue
        }
        if (child.origin === 'subagent') {
          total += walk(child.id)
        } else {
          total += 1 + walk(child.id)
        }
      }
      return total
    }
    return walk(rootId)
  }

  /** Whether the parent is private Bot work, which a search must not name. */
  private hasPrivateParent(record: SessionRecord): boolean {
    if (record.parentId === null) return false
    const parent =
      this.host.live.get(record.parentId)?.record ?? this.host.records.get(record.parentId)
    return parent?.origin === 'bot_work' && this.host.botWorkVisibilityOf(parent) !== 'project'
  }

  /** Whether a record's origin is eligible for Settings > Archived and archived search. */
  private isArchivedListOrigin(record: SessionRecord): boolean {
    if (record.origin === 'subagent' || record.origin === 'routine' || record.origin === 'task') {
      return false
    }
    if (record.origin === 'bot_main') return this.host.isNonEmptyBotMain(record)
    return true
  }

  /**
   * Cursor-paginated archived session listing with filtering and full-corpus facet counts.
   * By default returns top-level archived entries and sub-sessions archived on their own while
   * their parent stays active (matching Settings > Archived). When `includeDescendants` is true,
   * returns all searchable archived sessions including sub-sessions archived under an archived
   * parent (used by global Cmd+K search).
   */
  listArchived(params: HostParams<'sessions.listArchived'> = {}): ArchivedSessionsPage {
    const limit = Math.min(
      MAX_ARCHIVED_LIST_LIMIT,
      Math.max(1, params.limit ?? DEFAULT_ARCHIVED_LIST_LIMIT),
    )
    const includeDescendants = params.includeDescendants === true
    const words = params.query ? queryWords(params.query) : []
    const { platform } = this.host.deps
    let projectFilterKey: string | null | undefined = undefined
    if (params.projectPath === null) {
      projectFilterKey = null
    } else if (params.projectPath !== undefined) {
      const owner = this.host.findProjectByPath(params.projectPath)
      projectFilterKey = pathKey(owner?.path ?? params.projectPath, platform)
    }

    let cursorAt: number | null = null
    let cursorId: string | null = null
    if (params.cursor) {
      const sep = params.cursor.indexOf(':')
      if (sep > 0) {
        const parsedAt = Number(params.cursor.slice(0, sep))
        const parsedId = params.cursor.slice(sep + 1)
        if (Number.isSafeInteger(parsedAt) && parsedAt >= 0 && parsedId.length > 0) {
          cursorAt = parsedAt
          cursorId = parsedId
        }
      }
    }

    interface Candidate {
      record: SessionRecord
      projectPath: string | null
      projectKey: string | null
      projectLabel: string
      parentTitle: string | null
      sortAt: number
    }

    const ids = new Set<string>([...this.host.records.keys(), ...this.host.live.keys()])
    const candidates: Candidate[] = []
    for (const id of ids) {
      const live = this.host.live.get(id)
      if (live?.prepared) continue
      const record = live?.record ?? this.host.records.get(id)
      if (!record || !this.isArchivedListOrigin(record)) continue
      const parentRecord =
        record.parentId !== null
          ? (this.host.live.get(record.parentId)?.record ?? this.host.records.get(record.parentId))
          : undefined
      if (includeDescendants) {
        if (this.host.missing.has(id) || !this.host.isArchived(record)) continue
      } else {
        if (record.archivedAt === undefined) continue
        if (parentRecord && this.host.isArchived(parentRecord)) continue
      }
      const isProjectless = this.host.isScratchRecord(record) || record.origin === 'bot_main'
      const owner = isProjectless ? undefined : this.host.owningProjectOf(record)
      const resolvedProjectPath = isProjectless ? null : (owner?.path ?? record.projectPath)
      const resolvedProjectKey =
        resolvedProjectPath === null ? null : pathKey(resolvedProjectPath, platform)
      const projectLabel = isProjectless
        ? ''
        : (owner?.name ?? path.basename(record.projectPath.replace(/[\\/]+$/, '')))
      let parentTitle: string | null = null
      if (parentRecord) {
        const parentLive = this.host.live.get(parentRecord.id)
        const rawTitle =
          parentRecord.customTitle ??
          this.host.effectiveRecordTitle(
            parentRecord,
            parentLive ? parentLive.thread.session.title : parentRecord.title,
          )
        parentTitle = rawTitle?.trim() || ''
      }
      const sortAt = includeDescendants
        ? (live?.thread.session.updatedAt ?? record.updatedAt)
        : (record.archivedAt ?? record.updatedAt)
      candidates.push({
        record,
        projectPath: resolvedProjectPath,
        projectKey: resolvedProjectKey,
        projectLabel,
        parentTitle,
        sortAt,
      })
    }

    const totalArchived = candidates.length
    const matchesQuery = (candidate: Candidate): boolean => {
      if (words.length === 0) return true
      const { record } = candidate
      const live = this.host.live.get(record.id)
      const title =
        record.customTitle ??
        this.host.effectiveRecordTitle(record, live ? live.thread.session.title : record.title) ??
        ''
      const botText = record.bot
        ? `${record.bot.botName ?? ''}\n${record.bot.botHandle ? `@${record.bot.botHandle}` : ''}`
        : ''
      const branch = record.worktree?.branch ?? record.branch ?? ''
      const haystack = foldBulk(
        `${title}\n${candidate.projectLabel}\n${branch}\n${candidate.parentTitle ?? ''}\n${record.description ?? ''}\n${botText}`,
      )
      return words.every((word) => haystack.includes(word))
    }

    const projectFacetCounts = new Map<
      string | null,
      { projectPath: string | null; count: number }
    >()
    const agentFacetCounts = new Map<AgentId, number>()
    const matched: Candidate[] = []

    for (const candidate of candidates) {
      if (!matchesQuery(candidate)) continue
      const matchesProject =
        projectFilterKey === undefined
          ? true
          : projectFilterKey === null
            ? candidate.projectKey === null
            : candidate.projectKey === projectFilterKey
      const matchesAgent =
        params.agentId === undefined || candidate.record.agentId === params.agentId

      if (matchesAgent) {
        const bucketKey = candidate.projectKey
        const existing = projectFacetCounts.get(bucketKey)
        if (existing) existing.count += 1
        else projectFacetCounts.set(bucketKey, { projectPath: candidate.projectPath, count: 1 })
      }
      if (matchesProject) {
        agentFacetCounts.set(
          candidate.record.agentId,
          (agentFacetCounts.get(candidate.record.agentId) ?? 0) + 1,
        )
      }
      if (matchesProject && matchesAgent) {
        matched.push(candidate)
      }
    }

    matched.sort((a, b) => {
      if (b.sortAt !== a.sortAt) return b.sortAt - a.sortAt
      return b.record.id > a.record.id ? 1 : b.record.id < a.record.id ? -1 : 0
    })

    const total = matched.length
    const afterCursor =
      cursorAt !== null && cursorId !== null
        ? matched.filter(
            (item) =>
              item.sortAt < cursorAt! || (item.sortAt === cursorAt! && item.record.id < cursorId!),
          )
        : matched

    const pageCandidates = afterCursor.slice(0, limit)
    const hasMore = afterCursor.length > limit
    const last = pageCandidates.at(-1)
    const nextCursor = hasMore && last ? `${last.sortAt}:${last.record.id}` : null

    const items: ArchivedSessionItem[] = pageCandidates.map((candidate) => ({
      summary: this.host.summary(candidate.record.id),
      parentTitle:
        includeDescendants && this.hasPrivateParent(candidate.record)
          ? null
          : candidate.parentTitle,
      subSessionCount: this.countArchivedSubSessions(candidate.record.id),
    }))

    const projectFacets = [...projectFacetCounts.values()].sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count
      if ((a.projectPath === null) !== (b.projectPath === null)) {
        return a.projectPath === null ? 1 : -1
      }
      return (a.projectPath ?? '').localeCompare(b.projectPath ?? '')
    })
    const agentFacets = [...agentFacetCounts.entries()]
      .map(([id, count]) => ({ agentId: id, count }))
      .sort((a, b) => b.count - a.count || a.agentId.localeCompare(b.agentId))

    return {
      items,
      nextCursor,
      total,
      totalArchived,
      projectFacets,
      agentFacets,
    }
  }

  /** Lightweight host-wide aggregate stats over archived sessions for greeting and dialogs. */
  archivedStats(): ArchivedSessionsStats {
    const ids = new Set<string>([...this.host.records.keys(), ...this.host.live.keys()])
    let total = 0
    let topLevel = 0
    let lastUserStartedAt: number | null = null
    const byProject: Record<string, number> = {}
    const byProjectTopLevel: Record<string, number> = {}
    const byBot: Record<string, { mainChats: number; workSessions: number }> = {}

    for (const id of ids) {
      const live = this.host.live.get(id)
      if (live?.prepared) continue
      const record = live?.record ?? this.host.records.get(id)
      if (!record || !this.host.isListedOrigin(record.origin)) continue
      if (!this.host.isArchived(record)) continue

      total += 1
      if (record.origin === 'user') {
        if (lastUserStartedAt === null || record.createdAt > lastUserStartedAt) {
          lastUserStartedAt = record.createdAt
        }
      }

      const parentRecord =
        record.parentId !== null
          ? (this.host.live.get(record.parentId)?.record ?? this.host.records.get(record.parentId))
          : undefined
      if (
        this.isArchivedListOrigin(record) &&
        record.archivedAt !== undefined &&
        !(parentRecord && this.host.isArchived(parentRecord))
      ) {
        topLevel += 1
      }

      if (!this.host.isScratchRecord(record) && record.origin !== 'subagent') {
        const owner = this.host.owningProjectOf(record)
        if (owner) {
          byProject[owner.path] = (byProject[owner.path] ?? 0) + 1
          if (record.origin !== 'bot_main') {
            const parentOwner =
              parentRecord && !this.host.isScratchRecord(parentRecord)
                ? this.host.owningProjectOf(parentRecord)
                : undefined
            if (parentOwner?.path !== owner.path) {
              byProjectTopLevel[owner.path] = (byProjectTopLevel[owner.path] ?? 0) + 1
            }
          }
        }
      }

      const botId = record.bot?.botId
      if (botId) {
        if (record.origin === 'bot_main' && this.host.isNonEmptyBotMain(record)) {
          const entry = (byBot[botId] ??= { mainChats: 0, workSessions: 0 })
          entry.mainChats += 1
        } else if (record.origin === 'bot_work') {
          const entry = (byBot[botId] ??= { mainChats: 0, workSessions: 0 })
          entry.workSessions += 1
        }
      }
    }

    return {
      total,
      topLevel,
      lastUserStartedAt,
      byProject,
      byProjectTopLevel,
      byBot,
    }
  }
}
