import { append } from '@shared/append'
import {
  DEFAULT_IMPORT_BATCH_CONCURRENCY,
  MAX_IMPORT_BATCH_CONCURRENCY,
  canonicalConfigDirKey,
  noProjectImportTier,
  sessionImportDedupeKey,
  type DiscoverImportableParams,
  type DiscoverImportableResult,
  type ImportableTitlesParams,
  type ImportableTitlesResult,
  type PreviewImportableParams,
  type SessionImportBatchItemResult,
  type SessionImportBatchParams,
  type SessionImportBatchResult,
  type SessionImportInfo,
  type SessionImportParams,
  type SessionImportPreview,
  type SessionImportTier,
} from '@shared/session-import'
import { supportsDiskDiscovery } from '../session-import/config-dirs'
import {
  currentSessionImportBatch,
  SessionImportCancelledError,
  withSessionImportBatch,
  type SessionImportBatchState,
} from '../session-import/batch-cache'
import type { ImportedLookupMatch, ImportSource } from '../session-import/discovery-service'
import type { DiskReplicaTurn } from '../session-import/reader-types'
import { attributeDirectory } from '../session-import/worktree-attribution'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import type { ImportableSession, SessionSummary } from '@shared/agent-host'
import type { HarnessId } from '@shared/agents'
import {
  harnessOf,
  type AgentId,
  type PromptCache,
  type SessionView,
  type ThreadEntry,
} from '@shared/thread'
import { agentError } from '../agent-manager/errors'
import { withHiddenSession } from '../agent-manager/hidden-activity'
import type { ListedSession } from '../connection'
import { HostError, invalidParams, notFound } from '../errors'
import { t } from '../i18n'
import { normalizeLocalPath, pathKey, samePath } from '../paths'
import type { LastRequest } from '../outside-sessions'
import { mapLimit } from '../map-limit'
import type { JsonFileSaveOptions, SessionRecord, WorktreeRecord } from '../storage'
import { storedSession, type PositionedEntry } from '../threads/model'
import type { Live, ResolvedImport } from './live'
import { resolveImportedZCodeProvider } from './zcode-import'
import type { SessionManagerDeps } from './deps'
import { OUTSIDE_WINDOW_MS, LISTED_SESSIONS } from './constants'
import { sanitizedTitle, isIgnoredUpstreamTitle } from './titles'
import { isListAllFallbackError, classifyImportBatchError } from './notices'
import { outsideValuesOf } from './config-values'
import { readImportedKimiGoal } from './kimi-goal'
import { refuseMovedChat } from './moved-bot-chats'

/** An import with the title its caller knows, as a migration's plan does; clients send none. */
export interface TitledImportParams extends SessionImportParams {
  title?: string | null
}

/** What it needs of the session manager. */
export interface SessionImportsHost {
  readonly deps: SessionManagerDeps
  readonly records: Map<string, SessionRecord>
  readonly live: Map<string, Live>
  readonly releasing: Map<string, Promise<void>>
  readonly now: () => number
  findByAcp(agentId: AgentId, acpSessionId: string): SessionRecord | undefined
  recordOf(sessionId: string): SessionRecord
  syncRecordWaitingDecision(record: SessionRecord): void
  syncSessionBusy(sessionId: string, now?: number): void
  indexRecordLinks(record: SessionRecord): void
  summary(sessionId: string): SessionSummary
  projectOwnerOf(projectPath: string): string | undefined
  allRecords(): IterableIterator<SessionRecord>
  touch(sessionId: string): void
  update(live: Live, changes: Partial<SessionView>): void
  checkpoint(live: Live, options?: { afterShutdown?: boolean; final?: boolean }): void
  closedView(record: SessionRecord): SessionView
  saveIndex(dirtyIds?: string | readonly string[], options?: JsonFileSaveOptions): void
  writeIndexNow(): void
  release(live: Live, why: string): void
  stampConfig(record: SessionRecord): void
  takeBackSubSessions(record: SessionRecord): void
  syncUpstreamArchive(items: readonly SessionRecord[], archive: boolean): Promise<void>
  removeThreads(sessionIds: string[]): void
  refuseHeld(agentId: AgentId, acpSessionId: string, configDir: string | null): Promise<void>
  syncLiveOutside?(sessionId: string): Promise<Live | null>
}

/** Bringing in sessions that other apps on this computer hold. */
export class SessionImports {
  /** The last import under each source key, settled once it ends either way; see `inImportOrder`. */
  private readonly importsInFlight = new Map<string, Promise<void>>()
  private readonly listed = new Map<
    string,
    { title: string | null; updatedAt: string | null; cwd: string | null }
  >()

  constructor(private readonly host: SessionImportsHost) {}

  /** Whether a session lists the agent's own session as an earlier agent's, which it may take back. */
  private takenEarlier(agentId: AgentId, acpSessionId: string): boolean {
    const holds = (record: SessionRecord): boolean =>
      record.earlier?.some(
        (item) => item.agentId === agentId && item.acpSessionId === acpSessionId,
      ) === true
    for (const live of this.host.live.values()) if (holds(live.record)) return true
    for (const record of this.host.records.values()) if (holds(record)) return true
    return false
  }

  /**
   * The Kettu session that already holds an external session, as its own native session, an earlier
   * agent's, or the source it was imported from (Tier A, B or C). Two sessions are the same only
   * with the same harness, config directory and native id: a profile copied to another directory
   * keeps its ids. `agentId` is the agent that owns the source directory, null when none does.
   */
  findImportedSession(lookup: {
    harnessId: HarnessId
    agentId: AgentId | null
    canonicalConfigDir: string
    nativeSessionId: string
    remoteSessionId?: string | null
    /** Only a session this agent runs counts, for "Continue with another agent". */
    targetAgentId?: AgentId
  }): ImportedLookupMatch | null {
    const { harnessId, targetAgentId } = lookup
    const { platform } = this.host.deps
    const ids = new Set<string>([lookup.nativeSessionId])
    if (lookup.remoteSessionId) ids.add(lookup.remoteSessionId)
    const dirKey = canonicalConfigDirKey(lookup.canonicalConfigDir, platform)
    // A source with no directory named is in the harness's default one, its default agent's.
    const owner = lookup.agentId ?? (dirKey === '' ? harnessId : null)

    const holds = (record: SessionRecord): boolean => {
      const holders = [record, ...(record.earlier ?? [])].filter(
        (item) =>
          item.acpSessionId !== '' &&
          ids.has(item.acpSessionId) &&
          harnessOf(item.agentId) === harnessId,
      )
      if (holders.some((item) => item.agentId === owner)) return true
      const info = record.importInfo
      if (info?.sourceHarness !== harnessId || info.forked) return false
      if (!info.sourceSessionId || !ids.has(info.sourceSessionId)) return false
      const storedKey = canonicalConfigDirKey(info.sourceConfigDir, platform)
      if (storedKey !== '' && dirKey !== '') return storedKey === dirKey
      if (owner !== harnessId) return false
      // One that another of the harness's agents holds is from that agent's directory instead.
      if (storedKey === '') return holders.length === 0
      return (
        storedKey === canonicalConfigDirKey(this.host.deps.agents.configFolder(harnessId), platform)
      )
    }

    for (const record of this.host.allRecords()) {
      if (targetAgentId !== undefined && record.agentId !== targetAgentId) continue
      if (holds(record)) return { sessionId: record.id, projectPath: record.projectPath }
    }
    return null
  }

  /** Unified Session Import 2.0 dual-channel discovery across harnesses and config directories. */
  async discoverImportable(
    params: DiscoverImportableParams = {},
  ): Promise<DiscoverImportableResult> {
    if (!this.host.deps.importDiscovery) {
      return {
        sessions: [],
        projects: [],
        unregisteredConfigDirs: [],
        warnings: [],
        total: 0,
        nextCursor: null,
      }
    }
    return this.host.deps.importDiscovery.discover(params)
  }

  /** Reads on for the titles a listing left pending. */
  async importableTitles({ dedupeKeys }: ImportableTitlesParams): Promise<ImportableTitlesResult> {
    return { titles: (await this.host.deps.importDiscovery?.readTitles(dedupeKeys)) ?? [] }
  }

  /** Ephemeral on-demand preview for a candidate session (never persisted or logged). */
  async previewImportable(params: PreviewImportableParams): Promise<SessionImportPreview> {
    if (!this.host.deps.importDiscovery) {
      throw notFound(t('session.notInAgent', { agent: params.harnessId }))
    }
    const preview = await this.host.deps.importDiscovery.preview(params)
    if (!preview) {
      const label =
        params.agentId && this.host.deps.agents.has(params.agentId)
          ? this.host.deps.agents.name(params.agentId)
          : params.harnessId
      throw notFound(t('session.notInAgent', { agent: label }))
    }
    return preview
  }

  async listImportable(
    agentId: AgentId,
    projectPath: string,
    cursor: string | null,
    allFolders = false,
  ): Promise<{ sessions: ImportableSession[]; nextCursor: string | null }> {
    const canonical = await this.host.deps.projects.resolveDirectory(projectPath)
    const harness = harnessOf(agentId)

    // Primary channel: read-only disk discovery (no agent process spawn, unlocks allFolders & ZCode).
    if (this.host.deps.importDiscovery && supportsDiskDiscovery(harness)) {
      const diskPage = await this.host.deps.importDiscovery.listForAgent({
        agentId,
        projectPath: canonical,
        allFolders,
        cursor,
      })
      const runtime = this.host.deps.agents.runtime(agentId)
      const protocolOnlyFallbackNeeded =
        diskPage.sessions.length === 0 &&
        cursor === null &&
        harness !== 'zcode' &&
        harness !== 'cline' &&
        harness !== 'cursor' &&
        (!runtime || runtime.init.capabilities.listSessions)

      if (!protocolOnlyFallbackNeeded) {
        for (const item of diskPage.sessions) {
          this.remember(agentId, {
            sessionId: item.acpSessionId,
            title: item.title,
            updatedAt: item.updatedAt,
            cwd: item.cwd ?? canonical,
          })
        }
        return {
          sessions: diskPage.sessions.map((item): ImportableSession => ({
            acpSessionId: item.acpSessionId,
            title: isIgnoredUpstreamTitle(agentId, item.title) ? null : sanitizedTitle(item.title),
            updatedAt: item.updatedAt,
            imported: item.imported,
            ...(item.cwd ? { cwd: item.cwd } : {}),
            ...(item.importedProjectPath ? { importedProjectPath: item.importedProjectPath } : {}),
            ...(item.cache !== undefined ? { cache: item.cache } : {}),
            ...(item.held !== undefined ? { held: item.held } : {}),
            harnessId: item.harnessId,
            ...(item.createdAt !== null ? { createdAt: item.createdAt } : {}),
            ...(item.firstPrompt !== null ? { firstPrompt: item.firstPrompt } : {}),
            ...(item.model !== null ? { model: item.model } : {}),
            ...(item.messageCount !== null ? { messageCount: item.messageCount } : {}),
            ...(item.configDir !== null ? { configDir: item.configDir } : {}),
            canonicalConfigDir: item.canonicalConfigDir,
            ...(item.unregisteredConfigDir ? { unregisteredConfigDir: true } : {}),
            ...(item.attributedProjectPath
              ? { attributedProjectPath: item.attributedProjectPath }
              : {}),
            ...(item.worktreePath ? { worktreePath: item.worktreePath } : {}),
            ...(item.worktreeBranch ? { worktreeBranch: item.worktreeBranch } : {}),
            ...(item.externalWorktree ? { externalWorktree: true } : {}),
            tier: item.tier,
            ...(item.historyInOriginalTool ? { historyInOriginalTool: true } : {}),
            ...(item.remoteSessionId ? { remoteSessionId: item.remoteSessionId } : {}),
            channel: item.channel,
            dedupeKey: item.dedupeKey,
            ...(!item.cwdExists && item.cwd ? { cwdMissing: true } : {}),
          })),
          nextCursor: diskPage.nextCursor,
        }
      }
    }

    const runtime = await this.host.deps.agents.ensureReady(agentId)
    if (!runtime.init.capabilities.listSessions) {
      throw new HostError(
        'agent_unavailable',
        t('session.cannotList', { agent: this.host.deps.agents.name(agentId) }),
      )
    }
    let listAll = allFolders && runtime.init.capabilities.listAllSessions === true
    const matched: ListedSession[] = []
    const seenCursors = new Set<string | null>()
    let nextCursor: string | null = cursor
    // 某些 ACP Agent（如 agy acp）会忽略 session/list 的 params.cwd 而返回所有目录会话，
    // 在「当前项目」模式下按规范化 cwd 严格过滤，若整页为空则继续向后翻页避免出现空分页。
    const MAX_FILTER_PAGES = 20
    await withHiddenSession(runtime, async () => {
      for (let step = 0; step < MAX_FILTER_PAGES; step++) {
        if (seenCursors.has(nextCursor)) {
          nextCursor = null
          break
        }
        seenCursors.add(nextCursor)
        let page: { sessions: ListedSession[]; nextCursor: string | null }
        try {
          page = await runtime.connection.listSessions(listAll ? null : canonical, nextCursor)
        } catch (error) {
          if (listAll && step === 0 && nextCursor === null && isListAllFallbackError(error)) {
            try {
              page = await runtime.connection.listSessions(canonical, null)
            } catch {
              throw agentError(error)
            }
            listAll = false
            runtime.init.capabilities.listAllSessions = false
            this.host.deps.agents.markListAllSessionsUnsupported?.(agentId)
            this.host.deps.diagnostics?.log(
              'warn',
              `${this.host.deps.agents.name(agentId)}: session/list without cwd failed (${(error as Error)?.message ?? String(error)}); falling back to current project folder`,
            )
          } else {
            throw agentError(error)
          }
        }
        const sessions = page.sessions.map((item) => {
          const cwd = item.cwd ? normalizeLocalPath(item.cwd, this.host.deps.platform) : item.cwd
          return cwd === item.cwd ? item : { ...item, cwd }
        })
        for (const item of sessions) this.remember(agentId, item)
        nextCursor = page.nextCursor || null
        if (nextCursor !== null && seenCursors.has(nextCursor)) {
          nextCursor = null
        }
        if (listAll) {
          append(matched, sessions)
          break
        }
        for (const item of sessions) {
          if (!item.cwd || samePath(item.cwd, canonical, this.host.deps.platform)) {
            matched.push(item)
          }
        }
        if (matched.length > 0 || nextCursor === null) break
      }
    })
    const recent = listAll
      ? new Map<string, { cache: PromptCache | null; held: boolean; last: LastRequest | null }>()
      : await this.outsideStates(
          agentId,
          canonical,
          matched.filter((item) => this.isRecent(item.updatedAt)).map((item) => item.sessionId),
        )
    return {
      sessions: matched.map((item) => {
        const state = recent.get(item.sessionId)
        const existing = this.host.findByAcp(agentId, item.sessionId)
        const earlier = existing === undefined && this.takenEarlier(agentId, item.sessionId)
        return {
          acpSessionId: item.sessionId,
          title: isIgnoredUpstreamTitle(agentId, item.title) ? null : sanitizedTitle(item.title),
          updatedAt: item.updatedAt,
          imported: existing !== undefined || earlier,
          ...(item.cwd ? { cwd: item.cwd } : {}),
          ...(existing ? { importedProjectPath: existing.projectPath } : {}),
          ...(state ? { cache: state.cache, held: state.held } : {}),
        }
      }),
      nextCursor,
    }
  }

  /** Whether a listed session changed recently enough to have a prompt cache left. */
  private isRecent(updatedAt: string | null): boolean {
    const at = updatedAt ? Date.parse(updatedAt) : NaN
    return Number.isFinite(at) && this.host.now() - at < OUTSIDE_WINDOW_MS
  }

  /**
   * For Claude Code sessions of `cwd`, the cache their last request left and whether a process
   * outside Kettu still has them open; nothing for another agent's.
   */
  private async outsideStates(
    agentId: AgentId,
    cwd: string,
    ids: readonly string[],
  ): Promise<Map<string, { cache: PromptCache | null; held: boolean; last: LastRequest | null }>> {
    const reader = this.host.deps.outside
    const states = new Map<
      string,
      { cache: PromptCache | null; held: boolean; last: LastRequest | null }
    >()
    if (!reader || harnessOf(agentId) !== 'claude-code') return states
    const configDir = this.host.deps.agents.runningConfig(agentId)?.chosen ?? null
    await Promise.all(
      ids.map(async (id) => {
        const [last, holder] = await Promise.all([
          reader.lastRequest(agentId, cwd, id, configDir).catch(() => null),
          reader.holder(agentId, id, configDir).catch(() => null),
        ])
        states.set(id, {
          cache: last ? { lastRequestAt: last.at, ttl: last.ttl } : null,
          held: holder !== null,
          last,
        })
      }),
    )
    return states
  }

  /** Keeps a listed session's title, time and original folder for its import. */
  private remember(agentId: AgentId, item: ListedSession): void {
    const key = `${agentId}\n${item.sessionId}`
    this.listed.delete(key)
    const cwd = item.cwd ? normalizeLocalPath(item.cwd, this.host.deps.platform) : null
    this.listed.set(key, {
      title: isIgnoredUpstreamTitle(agentId, item.title) ? null : item.title,
      updatedAt: item.updatedAt,
      cwd,
    })
    if (this.listed.size > LISTED_SESSIONS) {
      this.listed.delete(this.listed.keys().next().value!)
    }
  }

  /**
   * Seeds persisted thread entries for Tier B resumable placeholders and Tier C transcript
   * replicas so opening displays immediately without spawning an agent process.
   */
  private async seedImportedThread(
    record: SessionRecord,
    turns: readonly DiskReplicaTurn[],
    options: {
      tier: 'resumable' | 'replica'
      sourceLabel: string
      takeoverEntryId?: string
    },
  ): Promise<void> {
    const store = this.host.deps.threads
    if (!store) return
    const entries: PositionedEntry[] = []
    let seq = 1
    const push = (entry: ThreadEntry): void => {
      entries.push({ pos: seq++, entry })
    }

    if (options.tier === 'resumable') {
      push({
        kind: 'notice',
        id: `imp-n-${seq}`,
        severity: 'info',
        title: t('session.importedResumableTitle', { agent: options.sourceLabel }),
        description: t('session.importedResumableDescription', { agent: options.sourceLabel }),
        cause: 'imported_resumable',
      })
    } else {
      push({
        kind: 'notice',
        id: `imp-n-${seq}`,
        severity: 'info',
        title: t('session.importedReplicaTitle', { agent: options.sourceLabel }),
        description: t('session.importedReplicaDescription', { agent: options.sourceLabel }),
        cause: 'imported_replica',
      })
    }
    if (turns[0]?.olderOmitted) {
      push({
        kind: 'notice',
        id: `imp-n-${seq}`,
        severity: 'info',
        title: t('session.importedOlderOmittedTitle'),
        description: t('session.importedOlderOmittedDescription', {
          count: turns.length,
          agent: options.sourceLabel,
        }),
      })
    }

    for (const turn of turns) {
      const text = turn.text.trim()
      if (!text) continue
      if (turn.role === 'user') {
        push({
          kind: 'user',
          id: `imp-u-${seq}`,
          content: [{ type: 'text', text }],
          ...(turn.at !== undefined ? { at: turn.at } : {}),
        })
      } else {
        push({
          kind: 'agent',
          id: `imp-a-${seq}`,
          markdown: text,
          attachments: [],
          streaming: false,
          ...(turn.at !== undefined ? { at: turn.at } : {}),
        })
      }
    }

    if (options.tier === 'replica' && options.takeoverEntryId) {
      const lastEntryId = entries[entries.length - 1]?.entry.id ?? null
      const turnCount = turns.filter((turn) => turn.role === 'user').length
      push({
        kind: 'takeover',
        id: options.takeoverEntryId,
        agentId: record.agentId,
        turns: turnCount,
        omitted: 0,
        carried: '',
        after: lastEntryId,
      })
    }

    const view = this.host.closedView(record)
    await store.write(record.id, {
      head: { agentId: record.agentId, acpSessionId: record.acpSessionId },
      entries,
      session: storedSession(view, null),
      replace: true,
      checkpoint: true,
    })
  }

  async importSession(params: TitledImportParams): Promise<SessionSummary> {
    const targetAgentId: AgentId = params.continueWithAgentId ?? params.agentId
    if (!this.host.deps.agents.has(targetAgentId)) {
      throw invalidParams(t('agent.unknown', { agent: targetAgentId }))
    }
    this.host.deps.agents.assertEnabled(targetAgentId)
    if (!this.host.deps.agents.has(params.agentId) && params.continueWithAgentId === undefined) {
      throw invalidParams(t('agent.unknown', { agent: params.agentId }))
    }

    const sourceHarnessId: HarnessId = params.sourceHarnessId ?? harnessOf(params.agentId)
    const source = await this.importSourceOf({
      harnessId: sourceHarnessId,
      agentId: params.agentId,
      configDir: params.configDir ?? null,
    })
    const switchingAgent =
      params.continueWithAgentId !== undefined &&
      (params.continueWithAgentId !== params.agentId ||
        harnessOf(params.continueWithAgentId) !== sourceHarnessId ||
        source.canonicalConfigDir !==
          (await this.importSourceOf({ harnessId: sourceHarnessId, agentId: targetAgentId }))
            .canonicalConfigDir)

    // Resolve candidate from disk/cache first (no protocol re-pagination per item).
    const candidate = this.host.deps.importDiscovery
      ? await this.host.deps.importDiscovery.resolveCandidate({
          harnessId: sourceHarnessId,
          agentId: params.agentId,
          configDir: source.configDir,
          nativeSessionId: params.acpSessionId,
        })
      : null
    const remoteResumeId =
      params.remoteSessionId?.trim() ||
      candidate?.session.remoteSessionId?.trim() ||
      params.acpSessionId
    const resolved: ResolvedImport = {
      targetAgentId,
      sourceHarnessId,
      source: { ...source, agentId: source.agentId ?? candidate?.session.agentId ?? null },
      switchingAgent,
      candidate,
      remoteResumeId,
    }
    // A fork makes a copy each time it is asked, so it neither waits for others nor reuses them.
    if (params.fork) return this.importResolved(params, resolved)
    const keys = [params.acpSessionId, remoteResumeId].flatMap((id) => [
      sessionImportDedupeKey(
        sourceHarnessId,
        source.canonicalConfigDir,
        id,
        this.host.deps.platform,
      ),
      // The agent's own native session, which one row of the list may name by another directory.
      `${targetAgentId}\n${id}`,
    ])
    return this.inImportOrder(keys, () => this.importResolved(params, resolved))
  }

  /** The directory a session is imported from, by the rules discovery keys its results with. */
  private async importSourceOf(input: {
    harnessId: HarnessId
    agentId: AgentId
    configDir?: string | null
  }): Promise<ImportSource> {
    if (this.host.deps.importDiscovery) return this.host.deps.importDiscovery.resolveSource(input)
    const configDir = input.configDir?.trim() || null
    return {
      configDir,
      canonicalConfigDir: canonicalConfigDirKey(configDir, this.host.deps.platform),
      agentId:
        configDir !== null
          ? null
          : harnessOf(input.agentId) === input.harnessId
            ? input.agentId
            : input.harnessId,
    }
  }

  /**
   * Runs imports that share a key one after another, so a later one finds what an earlier one
   * made, or imports the session itself after a failure.
   */
  private async inImportOrder<T>(keys: readonly string[], run: () => Promise<T>): Promise<T> {
    // Every key is taken at once, before anything is awaited, so two imports never wait on each other.
    const earlier = keys.map((key) => this.importsInFlight.get(key))
    const current = Promise.all(earlier).then(run)
    const settled = current.then(
      () => undefined,
      () => undefined,
    )
    for (const key of keys) this.importsInFlight.set(key, settled)
    try {
      return await current
    } finally {
      for (const key of keys) {
        if (this.importsInFlight.get(key) === settled) this.importsInFlight.delete(key)
      }
    }
  }

  /** Imports into the asked project, or into No project when none is named or known. */
  private async importResolved(
    params: TitledImportParams,
    resolved: ResolvedImport,
  ): Promise<SessionSummary> {
    const session = resolved.candidate?.session
    const noProject =
      params.projectPath === null || !(params.overrideCwd ?? session?.cwd ?? params.projectPath)
    if (!noProject) return this.importInto(params, resolved, false)
    const { scratch } = this.host.deps
    const folder = await scratch.create()
    const copied =
      session && !session.unregisteredConfigDir && noProjectImportTier(session) === 'replica'
    let used = false
    try {
      const summary = await this.importInto(
        {
          ...params,
          projectPath: folder,
          overrideCwd: folder,
          externalWorktree: false,
          autoAddProject: false,
          ...(copied ? { tier: 'replica' as const } : {}),
        },
        resolved,
        true,
      )
      used = samePath(summary.projectPath, folder, this.host.deps.platform)
      return summary
    } finally {
      if (!used) await scratch.removeIfEmpty(folder)
    }
  }

  private async importInto(
    params: TitledImportParams,
    resolved: ResolvedImport,
    noProject: boolean,
  ): Promise<SessionSummary> {
    const { targetAgentId, sourceHarnessId, source, switchingAgent, candidate, remoteResumeId } =
      resolved
    const autoAddProject = params.autoAddProject !== false

    if (candidate?.session.tooLarge && !params.replica) {
      throw invalidParams(t('session.importTooLarge'))
    }

    // Guard unregistered isolated config directories unless continuing as a Tier C replica.
    if (
      candidate?.session.unregisteredConfigDir &&
      params.tier !== 'replica' &&
      !switchingAgent &&
      !params.replica
    ) {
      throw new HostError(
        'restricted',
        t('session.unregisteredConfigDir', {
          agent: sourceHarnessId,
          path: candidate.session.configDir ?? '',
        }),
        {
          importCode: 'unregistered_config_dir',
          configDir: candidate.session.configDir,
        },
      )
    }

    // Decide effective import tier: Tier A (native), Tier B (resumable), or Tier C (replica).
    const requestedTier: SessionImportTier | null = params.tier ?? null
    let effectiveTier: SessionImportTier
    if (requestedTier) {
      effectiveTier = requestedTier
    } else if (
      switchingAgent ||
      params.replica !== undefined ||
      candidate?.session.unregisteredConfigDir
    ) {
      effectiveTier = 'replica'
    } else if (
      sourceHarnessId === 'zcode' ||
      candidate?.session.tier === 'resumable' ||
      params.remoteSessionId !== undefined
    ) {
      effectiveTier = 'resumable'
    } else if (candidate?.session.tier === 'replica') {
      effectiveTier = 'replica'
    } else {
      effectiveTier = 'native'
    }

    // Resolve execution directory & main project attribution (strictly read-only `.git` check).
    const rawExecCwd = params.overrideCwd ?? candidate?.session.cwd ?? params.projectPath ?? null
    if (!rawExecCwd) {
      throw invalidParams('projectPath or overrideCwd is required')
    }

    let execCwd: string
    let attributedProjectPath: string
    let externalWorktreeRecord: WorktreeRecord | undefined

    const execAttr = await attributeDirectory(rawExecCwd, this.host.deps.platform)
    if (!execAttr.cwdExists) {
      if (candidate === null && params.overrideCwd === undefined) {
        // Classic v1 `sessions.import` (or unit tests with mocked project directories): let
        // `projects.resolveDirectory` own existence checks and canonicalization.
        execCwd = await this.host.deps.projects.resolveDirectory(rawExecCwd)
        attributedProjectPath = params.projectPath
          ? await this.host.deps.projects.resolveDirectory(params.projectPath)
          : execCwd
      } else if (params.projectPath && params.overrideCwd === undefined) {
        // If caller passed an explicit existing `projectPath` while discovered `cwd` is gone,
        // allow Tier C replica import under `projectPath`, otherwise report structured `cwd_missing`.
        const fallbackAttr = await attributeDirectory(params.projectPath, this.host.deps.platform)
        if (
          fallbackAttr.cwdExists &&
          (effectiveTier === 'replica' || params.replica !== undefined)
        ) {
          execCwd = await this.host.deps.projects.resolveDirectory(params.projectPath)
          attributedProjectPath = fallbackAttr.externalWorktree
            ? fallbackAttr.attributedProjectPath
            : execCwd
        } else {
          throw new HostError('not_found', t('session.importCwdMissing', { path: rawExecCwd }), {
            importCode: 'cwd_missing',
            needsOverrideCwd: true,
            missingCwd: rawExecCwd,
          })
        }
      } else {
        throw new HostError('not_found', t('session.importCwdMissing', { path: rawExecCwd }), {
          importCode: 'cwd_missing',
          needsOverrideCwd: true,
          missingCwd: rawExecCwd,
        })
      }
    } else {
      execCwd = await this.host.deps.projects.resolveDirectory(rawExecCwd)
      if (execAttr.externalWorktree && execAttr.worktreePath && !noProject) {
        const worktreeRoot = await this.host.deps.projects.resolveDirectory(execAttr.worktreePath)
        const mainRoot = await this.host.deps.projects
          .resolveDirectory(execAttr.attributedProjectPath)
          .catch(() => execAttr.attributedProjectPath)
        attributedProjectPath =
          params.projectPath && !samePath(params.projectPath, worktreeRoot, this.host.deps.platform)
            ? await this.host.deps.projects.resolveDirectory(params.projectPath)
            : mainRoot
        externalWorktreeRecord = {
          path: worktreeRoot,
          ...(samePath(execCwd, worktreeRoot, this.host.deps.platform) ? {} : { cwd: execCwd }),
          branch: execAttr.branch ?? 'HEAD',
          base: '',
          baseOid: execAttr.headOid ?? '',
          externalWorktree: true,
        }
      } else {
        attributedProjectPath = params.projectPath
          ? await this.host.deps.projects.resolveDirectory(params.projectPath)
          : execCwd
        if (params.externalWorktree === true) {
          externalWorktreeRecord = {
            path: execCwd,
            branch: execAttr.branch ?? 'HEAD',
            base: '',
            baseOid: execAttr.headOid ?? '',
            externalWorktree: true,
          }
        }
      }
    }

    const projectPath = attributedProjectPath
    const lookupSessionId = effectiveTier === 'resumable' ? remoteResumeId : params.acpSessionId

    // Deduplicate against already-imported sessions (unless forking a copy).
    // A replica has no native session, and the target agent's ids say nothing about its source.
    const own =
      effectiveTier === 'replica' ? undefined : this.host.findByAcp(targetAgentId, lookupSessionId)
    const match =
      own === undefined
        ? this.findImportedSession({
            harnessId: sourceHarnessId,
            agentId: source.agentId,
            canonicalConfigDir: source.canonicalConfigDir,
            nativeSessionId: params.acpSessionId,
            remoteSessionId: remoteResumeId,
            targetAgentId: params.continueWithAgentId,
          })
        : null
    const existing = own ?? (match ? this.host.recordOf(match.sessionId) : undefined)

    if (existing && !params.fork) {
      refuseMovedChat(existing)
      let changed = false
      const live = this.host.live.get(existing.id)
      const targetChanged =
        !noProject && !samePath(existing.projectPath, projectPath, this.host.deps.platform)
      if (targetChanged) {
        if (existing.origin === 'user' && existing.parentId === null && !existing.worktree) {
          const status = live?.thread.session.status
          if (status === 'running' || status === 'awaiting_permission') {
            throw new HostError(
              'busy',
              t('session.busy', { status: t(`session.status.${status}`) }),
            )
          }
          // Release any live connection tied to the old folder so the next open/turn uses the new cwd.
          if (live) {
            this.host.release(live, 'reimported')
            await this.host.releasing.get(existing.id)
          }
          existing.projectPath = projectPath
          delete existing.scratch
          const stillLive = this.host.live.get(existing.id)
          if (stillLive) {
            stillLive.record.projectPath = projectPath
            this.host.update(stillLive, { projectPath })
            this.host.checkpoint(stillLive)
          }
          changed = true
        }
      }
      if (existing.archivedAt !== undefined && existing.parentId === null) {
        await this.host.syncUpstreamArchive([existing], false)
        delete existing.archivedAt
        this.host.syncRecordWaitingDecision(existing)
        this.host.syncSessionBusy(existing.id)
        this.host.takeBackSubSessions(existing)
        changed = true
      }
      const isIgnoredImportTitle = (title: string): boolean =>
        isIgnoredUpstreamTitle(targetAgentId, title) ||
        isIgnoredUpstreamTitle(sourceHarnessId, title)
      const listed = this.listed.get(`${targetAgentId}\n${lookupSessionId}`)
      const listedImportTitle =
        sanitizedTitle(params.title ?? null) ??
        (listed?.title && !isIgnoredImportTitle(listed.title)
          ? listed.title
          : candidate?.session.title && !isIgnoredImportTitle(candidate.session.title)
            ? candidate.session.title
            : null)
      if (existing.title === null && listedImportTitle) {
        existing.title = listedImportTitle
        existing.titleSource = 'agent'
        const stillLive = this.host.live.get(existing.id)
        if (stillLive) {
          stillLive.record.title = listedImportTitle
          stillLive.record.titleSource = 'agent'
          this.host.update(stillLive, { title: listedImportTitle })
        }
        changed = true
      }
      if (changed) {
        if (autoAddProject) await this.host.deps.projects.add(existing.projectPath)
        this.host.saveIndex(existing.id)
        this.host.writeIndexNow()
        this.host.touch(existing.id)
      }
      if (this.host.syncLiveOutside) {
        await this.host.syncLiveOutside(existing.id).catch((error: unknown) => {
          this.host.deps.diagnostics?.log(
            'warn',
            `Could not sync external updates for re-imported session ${existing.id}: ${(error as Error).message}`,
          )
        })
      }
      return this.host.summary(existing.id)
    }

    if (
      effectiveTier !== 'replica' &&
      this.takenEarlier(targetAgentId, lookupSessionId) &&
      !params.fork
    ) {
      throw new HostError('busy', t('session.alreadyInSession'))
    }

    const now = this.host.now()
    const sourceLabel =
      this.host.deps.agents.has(params.agentId) && typeof this.host.deps.agents.name === 'function'
        ? this.host.deps.agents.name(params.agentId)
        : sourceHarnessId
    const sourceConfigDir = source.canonicalConfigDir || undefined
    const importedGoal =
      sourceHarnessId === 'kimi'
        ? await readImportedKimiGoal({
            acpSessionId: params.acpSessionId,
            cwd: execCwd,
            configDir: candidate?.session.configDir ?? source.configDir,
            sourceFile: candidate?.sourceFile ?? null,
            pauseOnDisk: effectiveTier !== 'replica' && !params.fork,
            env: process.env,
            home: os.homedir(),
            platform: this.host.deps.platform,
            now,
          }).catch(() => null)
        : null

    // --- Tier C: Transcript Replica + Switch-Agent Continuation ---
    if (effectiveTier === 'replica') {
      const turns: DiskReplicaTurn[] = params.replica
        ? params.replica.turns
        : this.host.deps.importDiscovery
          ? await this.host.deps.importDiscovery.extractTurns({
              harnessId: sourceHarnessId,
              configDir: candidate?.session.configDir ?? source.configDir,
              nativeSessionId: params.acpSessionId,
              sourceFile: candidate?.sourceFile,
            })
          : []
      const rawTitle =
        params.replica?.title ??
        candidate?.session.title ??
        this.listed.get(`${params.agentId}\n${params.acpSessionId}`)?.title ??
        null
      const importedTitle =
        rawTitle &&
        !isIgnoredUpstreamTitle(targetAgentId, rawTitle) &&
        !isIgnoredUpstreamTitle(sourceHarnessId, rawTitle)
          ? sanitizedTitle(rawTitle)
          : null
      const createdAt =
        params.replica?.createdAt ??
        (candidate?.session.createdAt ? Date.parse(candidate.session.createdAt) : NaN)
      const updatedAt =
        params.replica?.updatedAt ??
        (candidate?.session.updatedAt ? Date.parse(candidate.session.updatedAt) : NaN)
      const model = params.replica?.model ?? candidate?.session.model ?? undefined
      const takeoverId = `imp-to-${randomUUID().slice(0, 8)}`
      const importInfo: SessionImportInfo = {
        tier: 'replica',
        sourceHarness: sourceHarnessId,
        sourceSessionId: params.acpSessionId,
        ...(params.fork ? { forked: true as const } : {}),
        ...(sourceConfigDir ? { sourceConfigDir } : {}),
        ...(externalWorktreeRecord ? { externalWorktree: true as const } : {}),
      }
      const record: SessionRecord = {
        id: randomUUID(),
        agentId: targetAgentId,
        acpSessionId: '',
        projectPath,
        title: importedTitle,
        ...(importedTitle ? { titleSource: 'agent' as const } : {}),
        createdAt: Number.isFinite(createdAt) ? createdAt : now,
        updatedAt: Number.isFinite(updatedAt) ? updatedAt : now,
        lastViewedAt: now,
        parentId: null,
        origin: 'user',
        description: null,
        branch: externalWorktreeRecord?.branch ?? execAttr.branch ?? null,
        ...(model ? { model } : {}),
        ...(externalWorktreeRecord
          ? { worktree: externalWorktreeRecord, externalWorktree: true as const }
          : {}),
        earlier: [{ agentId: sourceHarnessId, acpSessionId: '', endedAt: takeoverId }],
        ...(turns.length > 0
          ? { carry: { entryId: takeoverId, fromTurn: 1 }, hasMessages: true as const }
          : {}),
        imported: true,
        importInfo,
        ...(importedGoal ? { goal: importedGoal } : {}),
      }
      return this.addImported(record, autoAddProject, noProject, () =>
        this.seedImportedThread(record, turns, {
          tier: 'replica',
          sourceLabel,
          ...(turns.length > 0 ? { takeoverEntryId: takeoverId } : {}),
        }),
      )
    }

    // --- Tier B: Resumable Placeholder (e.g. ZCode via `--resume <zcodeSid>`) ---
    if (effectiveTier === 'resumable') {
      const listed = this.listed.get(`${targetAgentId}\n${params.acpSessionId}`)
      const rawTitle =
        sanitizedTitle(params.title ?? null) ?? candidate?.session.title ?? listed?.title ?? null
      const importedTitle =
        rawTitle &&
        !isIgnoredUpstreamTitle(targetAgentId, rawTitle) &&
        !isIgnoredUpstreamTitle(sourceHarnessId, rawTitle)
          ? sanitizedTitle(rawTitle)
          : null
      const createdAt = candidate?.session.createdAt ? Date.parse(candidate.session.createdAt) : NaN
      const updatedAt = candidate?.session.updatedAt
        ? Date.parse(candidate.session.updatedAt)
        : listed?.updatedAt
          ? Date.parse(listed.updatedAt)
          : NaN
      const localTurns = this.host.deps.importDiscovery
        ? await this.host.deps.importDiscovery.extractTurns({
            harnessId: sourceHarnessId,
            configDir: candidate?.session.configDir ?? source.configDir,
            nativeSessionId: remoteResumeId,
            sourceFile: candidate?.sourceFile,
          })
        : []
      const historyInOriginalTool =
        candidate?.session.historyInOriginalTool ?? localTurns.length === 0
      const importInfo: SessionImportInfo = {
        tier: 'resumable',
        sourceHarness: sourceHarnessId,
        sourceSessionId: params.acpSessionId,
        ...(sourceConfigDir ? { sourceConfigDir } : {}),
        ...(historyInOriginalTool ? { historyInOriginalTool: true as const } : {}),
        ...(externalWorktreeRecord ? { externalWorktree: true as const } : {}),
      }
      const importedZCodeProvider = resolveImportedZCodeProvider(
        this.host.deps,
        targetAgentId,
        candidate?.session.model ?? null,
      )
      const record: SessionRecord = {
        id: randomUUID(),
        agentId: targetAgentId,
        acpSessionId: remoteResumeId,
        projectPath,
        title: importedTitle,
        ...(importedTitle ? { titleSource: 'agent' as const } : {}),
        createdAt: Number.isFinite(createdAt) ? createdAt : now,
        updatedAt: Number.isFinite(updatedAt) ? updatedAt : now,
        lastViewedAt: now,
        parentId: null,
        origin: 'user',
        description: null,
        branch: externalWorktreeRecord?.branch ?? execAttr.branch ?? null,
        ...(importedZCodeProvider ? { provider: importedZCodeProvider } : {}),
        ...(importedZCodeProvider?.model
          ? { model: importedZCodeProvider.model }
          : candidate?.session.model
            ? { model: candidate.session.model }
            : {}),
        ...(externalWorktreeRecord
          ? { worktree: externalWorktreeRecord, externalWorktree: true as const }
          : {}),
        ...(localTurns.length > 0 ? { hasMessages: true as const } : {}),
        imported: true,
        importInfo,
        ...(importedGoal ? { goal: importedGoal } : {}),
      }
      return this.addImported(record, autoAddProject, noProject, () =>
        this.seedImportedThread(record, localTurns, { tier: 'resumable', sourceLabel }),
      )
    }

    // --- Tier A: Native Hot Resume (with optional Fork Copy & Claude Prompt-Cache Preservation) ---
    // Internal/subagent rollouts confirmed on disk are never natively resumable; reject them
    // immediately without spawning the agent or paginating listSessions.
    if (
      !params.fork &&
      candidate === null &&
      this.host.deps.importDiscovery?.isKnownInternal?.({
        harnessId: sourceHarnessId,
        canonicalConfigDir: source.canonicalConfigDir,
        nativeSessionId: params.acpSessionId,
      })
    ) {
      throw notFound(
        t('session.internalNotResumable', { agent: this.host.deps.agents.name(targetAgentId) }),
      )
    }
    // Skip re-paginating protocol `listSessions` when already confirmed via disk discovery or cache.
    const found: ListedSession | null =
      params.fork || candidate !== null
        ? null
        : await this.assertListed(targetAgentId, execCwd, params.acpSessionId)
    const claude = harnessOf(targetAgentId) === 'claude-code'
    const configDir =
      this.host.deps.agents.runningConfig(targetAgentId)?.chosen ??
      candidate?.session.configDir ??
      null
    let acpSessionId = params.acpSessionId
    if (params.fork) {
      const runtime = await this.host.deps.agents.ensureReady(targetAgentId)
      if (!runtime.connection.copySession) {
        throw new HostError(
          'agent_unavailable',
          t('session.cannotFork', { agent: this.host.deps.agents.name(targetAgentId) }),
        )
      }
      try {
        acpSessionId = await runtime.connection.copySession(params.acpSessionId, execCwd)
      } catch (error) {
        throw agentError(error)
      }
    } else if (claude) {
      await this.host.refuseHeld(targetAgentId, acpSessionId, configDir)
    }
    // Read from the original: a copy has its history but not its settings rows.
    const last = claude
      ? await this.host.deps.outside
          ?.lastRequest(targetAgentId, execCwd, params.acpSessionId, configDir)
          .catch(() => null)
      : null
    const listed = found ?? this.listed.get(`${targetAgentId}\n${params.acpSessionId}`)
    const rawTitle =
      sanitizedTitle(params.title ?? null) ?? listed?.title ?? candidate?.session.title ?? null
    const importedTitle =
      rawTitle &&
      !isIgnoredUpstreamTitle(targetAgentId, rawTitle) &&
      !isIgnoredUpstreamTitle(sourceHarnessId, rawTitle)
        ? rawTitle
        : null
    const createdAt = candidate?.session.createdAt ? Date.parse(candidate.session.createdAt) : NaN
    const updatedAt = listed?.updatedAt
      ? Date.parse(listed.updatedAt)
      : candidate?.session.updatedAt
        ? Date.parse(candidate.session.updatedAt)
        : NaN
    const outside = last ? outsideValuesOf(last) : null
    const cache = last
      ? { lastRequestAt: last.at, ttl: last.ttl }
      : (candidate?.session.cache ?? null)
    const importInfo: SessionImportInfo = {
      tier: 'native',
      sourceHarness: sourceHarnessId,
      sourceSessionId: params.acpSessionId,
      ...(params.fork ? { forked: true as const } : {}),
      ...(sourceConfigDir ? { sourceConfigDir } : {}),
      ...(externalWorktreeRecord ? { externalWorktree: true as const } : {}),
    }
    const record: SessionRecord = {
      id: randomUUID(),
      agentId: targetAgentId,
      acpSessionId,
      projectPath,
      title: importedTitle,
      ...(importedTitle ? { titleSource: 'agent' as const } : {}),
      createdAt: Number.isFinite(createdAt) ? createdAt : now,
      updatedAt: Number.isFinite(updatedAt) ? updatedAt : now,
      lastViewedAt: now,
      parentId: null,
      origin: 'user',
      description: null,
      branch: externalWorktreeRecord?.branch ?? execAttr.branch ?? null,
      ...(candidate?.session.model ? { model: candidate.session.model } : {}),
      ...(cache ? { cache } : {}),
      ...(outside ? { outside } : {}),
      // Claude Code keeps the instructions it recorded outside Kettu, which have nothing of Kettu's.
      ...(claude ? { instructionsAhead: true as const } : {}),
      ...(externalWorktreeRecord
        ? { worktree: externalWorktreeRecord, externalWorktree: true as const }
        : {}),
      imported: true,
      importInfo,
      ...(importedGoal ? { goal: importedGoal } : {}),
    }
    return this.addImported(record, autoAddProject, noProject)
  }

  /**
   * Lists an imported session, only once its thread and project are saved: a session listed before
   * a failed write would stay without a thread and count as already imported.
   */
  private async addImported(
    record: SessionRecord,
    autoAddProject: boolean,
    noProject: boolean,
    seed?: () => Promise<void>,
  ): Promise<SessionSummary> {
    if (noProject) record.scratch = true
    // It keeps the times of its source, and one just imported is no session left without activity.
    record.unarchivedAt = this.host.now()
    record.importTimeKept = true
    record.importTitleChecked = true
    this.host.stampConfig(record)
    try {
      await seed?.()
      if (autoAddProject) await this.host.deps.projects.add(record.projectPath)
    } catch (error) {
      if (seed) this.host.removeThreads([record.id])
      throw error
    }
    const projectOwner = this.host.projectOwnerOf(record.projectPath)
    if (projectOwner) record.projectOwner = projectOwner
    this.host.records.set(record.id, record)
    this.host.indexRecordLinks(record)
    this.host.saveIndex(record.id)
    this.host.writeIndexNow()
    this.host.touch(record.id)
    return this.host.summary(record.id)
  }

  /**
   * Bounded concurrent batch import (default concurrency = 4) without re-paginating
   * `listSessions` per item, with per-item error classification and optional project registration.
   */
  async importBatch(
    params: SessionImportBatchParams,
  ): Promise<SessionImportBatchResult<SessionSummary>> {
    const concurrency = Math.max(
      1,
      Math.min(
        params.concurrency ?? DEFAULT_IMPORT_BATCH_CONCURRENCY,
        MAX_IMPORT_BATCH_CONCURRENCY,
      ),
    )
    const defaultAutoAdd = params.autoAddProject === true
    const registeredBefore = new Set(
      this.host.deps.projects.list().map((p) => pathKey(p.path, this.host.deps.platform)),
    )
    const addedProjects = new Map<string, string>()

    const results = await withSessionImportBatch(() =>
      mapLimit(
        params.items,
        concurrency,
        async (item, index): Promise<SessionImportBatchItemResult<SessionSummary>> => {
          const autoAddProject = item.autoAddProject ?? defaultAutoAdd
          const effectiveAgentId: AgentId | undefined =
            item.agentId ?? item.harnessId ?? item.continueWithAgentId
          if (!effectiveAgentId) {
            return {
              index,
              ...(item.clientKey !== undefined ? { clientKey: item.clientKey } : {}),
              acpSessionId: item.acpSessionId,
              ok: false,
              error: {
                code: 'invalid_params',
                message: 'agentId, continueWithAgentId, or harnessId is required',
              },
            }
          }
          try {
            const summary = await this.importSession({
              agentId: effectiveAgentId,
              acpSessionId: item.acpSessionId,
              ...(item.projectPath !== undefined ? { projectPath: item.projectPath } : {}),
              ...(item.overrideCwd !== undefined ? { overrideCwd: item.overrideCwd } : {}),
              ...(item.harnessId !== undefined ? { sourceHarnessId: item.harnessId } : {}),
              ...(item.configDir !== undefined ? { configDir: item.configDir } : {}),
              ...(item.fork === true ? { fork: true } : {}),
              ...(item.tier !== undefined ? { tier: item.tier } : {}),
              ...(item.continueWithAgentId !== undefined
                ? { continueWithAgentId: item.continueWithAgentId }
                : {}),
              ...(item.remoteSessionId !== undefined
                ? { remoteSessionId: item.remoteSessionId }
                : {}),
              ...(item.replica !== undefined ? { replica: item.replica } : {}),
              autoAddProject,
            })
            if (autoAddProject && !summary.scratch) {
              const pKey = pathKey(summary.projectPath, this.host.deps.platform)
              if (!registeredBefore.has(pKey) && !addedProjects.has(pKey)) {
                addedProjects.set(pKey, summary.projectPath)
              }
            }
            return {
              index,
              ...(item.clientKey !== undefined ? { clientKey: item.clientKey } : {}),
              acpSessionId: item.acpSessionId,
              ok: true,
              session: summary,
              tier: summary.importInfo?.tier ?? 'native',
            }
          } catch (error) {
            return {
              index,
              ...(item.clientKey !== undefined ? { clientKey: item.clientKey } : {}),
              acpSessionId: item.acpSessionId,
              ok: false,
              error: classifyImportBatchError(error),
            }
          }
        },
      ),
    )

    let importedCount = 0
    let failedCount = 0
    for (const r of results) {
      if (r.ok) importedCount++
      else failedCount++
    }
    return {
      results,
      importedCount,
      failedCount,
      addedProjects: [...addedProjects.values()],
    }
  }

  /**
   * Fails unless the agent lists the session. Agents that can list across folders accept sessions
   * from moved or worktree paths as well as the target project folder.
   */
  private async assertListed(
    agentId: AgentId,
    projectPath: string,
    acpSessionId: string,
  ): Promise<ListedSession> {
    const batch = currentSessionImportBatch()
    if (batch?.signal?.aborted) {
      throw new SessionImportCancelledError()
    }

    const listKey = (cwd: string | null): string =>
      `${agentId}\0${cwd === null ? '*' : pathKey(cwd, this.host.deps.platform)}`
    const allKey = listKey(null)

    // Reuse an already-populated global session list for this agent inside a bulk batch without
    // waking the agent again for missing items.
    if (batch && !batch.listAllUnsupported.has(agentId)) {
      const existingAll = batch.protocolLists.get(allKey)
      if (existingAll) {
        const allMap = await existingAll
        const hit = allMap.get(acpSessionId)
        if (hit) {
          this.remember(agentId, hit)
          return hit
        }
        throw notFound(t('session.notInAgent', { agent: this.host.deps.agents.name(agentId) }))
      }
    }

    const runtime = await this.host.deps.agents.ensureReady(agentId)
    if (!runtime.init.capabilities.listSessions) {
      throw new HostError(
        'agent_unavailable',
        t('session.cannotList', { agent: this.host.deps.agents.name(agentId) }),
      )
    }

    const paginateAll = (
      cwd: string | null,
      activeBatch: SessionImportBatchState,
    ): Promise<Map<string, ListedSession>> => {
      const key = listKey(cwd)
      const existing = activeBatch.protocolLists.get(key)
      if (existing) return existing
      const load = withHiddenSession(runtime, async () => {
        const collected = new Map<string, ListedSession>()
        const asked = new Set<string | null>()
        let cursor: string | null = null
        while (!asked.has(cursor)) {
          if (activeBatch.signal?.aborted) {
            throw new SessionImportCancelledError()
          }
          asked.add(cursor)
          const page = await runtime.connection.listSessions(cwd, cursor)
          for (const item of page.sessions) {
            collected.set(item.sessionId, item)
            this.remember(agentId, item)
          }
          if (page.nextCursor === null) break
          cursor = page.nextCursor
        }
        return collected
      }).catch((error) => {
        activeBatch.protocolLists.delete(key)
        throw error
      })
      activeBatch.protocolLists.set(key, load)
      return load
    }

    const search = async (cwd: string | null): Promise<ListedSession | null> => {
      if (batch) {
        const listedMap = await paginateAll(cwd, batch)
        return listedMap.get(acpSessionId) ?? null
      }
      return withHiddenSession(runtime, async () => {
        const asked = new Set<string | null>()
        let cursor: string | null = null
        // A cursor the agent gives twice would never end.
        while (!asked.has(cursor)) {
          asked.add(cursor)
          const page = await runtime.connection.listSessions(cwd, cursor)
          const found = page.sessions.find((item) => item.sessionId === acpSessionId)
          if (found) return found
          if (page.nextCursor === null) break
          cursor = page.nextCursor
        }
        return null
      })
    }

    try {
      const canListAll =
        runtime.init.capabilities.listAllSessions === true &&
        !(batch?.listAllUnsupported.has(agentId) ?? false)
      const cachedCwd = this.listed.get(`${agentId}\n${acpSessionId}`)?.cwd ?? null
      if (canListAll && cachedCwd && !samePath(cachedCwd, projectPath, this.host.deps.platform)) {
        try {
          const fromOriginal = await search(cachedCwd)
          if (fromOriginal) {
            this.remember(agentId, fromOriginal)
            return fromOriginal
          }
        } catch (error) {
          if (batch?.signal?.aborted) throw error
          // Original folder may have moved or been deleted; fall back to project and global lists.
          if (!isListAllFallbackError(error)) throw error
        }
      }
      const fromProject = await search(projectPath)
      if (fromProject) {
        this.remember(agentId, fromProject)
        return fromProject
      }
      if (canListAll) {
        try {
          const fromAny = await search(null)
          if (fromAny) {
            this.remember(agentId, fromAny)
            return fromAny
          }
        } catch (error) {
          if (batch?.signal?.aborted) throw error
          // Folder-scoped listing succeeded, so failing on cwd=null means global listing is unsupported.
          if (!isListAllFallbackError(error)) throw error
          runtime.init.capabilities.listAllSessions = false
          batch?.listAllUnsupported.add(agentId)
          this.host.deps.agents.markListAllSessionsUnsupported?.(agentId)
        }
      }
    } catch (error) {
      if (error instanceof SessionImportCancelledError) throw error
      throw agentError(error)
    }
    throw notFound(t('session.notInAgent', { agent: this.host.deps.agents.name(agentId) }))
  }
}
