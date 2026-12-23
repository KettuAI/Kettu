import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { AgentStatus, SessionSummary } from '@shared/agent-host'
import type { HarnessId } from '@shared/agents'
import {
  DEFAULT_IMPORT_BATCH_CONCURRENCY,
  MAX_DISCOVER_LIMIT,
  noProjectImportTier,
  sessionImportDedupeKey,
  type DiscoveredImportProject,
  type DiscoveredImportSession,
  type DiscoverImportableResult,
  type SessionImportBatchItem,
  type SessionImportItemErrorCode,
  type SessionImportPreview,
  type UnreadableHistories,
} from '@shared/session-import'
import type { AgentId } from '@shared/thread'
import { useRefresh } from '@renderer/components/refresh'
import { toast } from '@renderer/components/ui/toast'
import { readiness } from '@renderer/features/agents/readiness'
import { basename } from '@renderer/lib/format'
import { errorCode, errorMessage, hostAt } from '@renderer/lib/host'
import { hostOfPath, hostPath, onHost } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { agentsOn, menuAgents, usableAgents, useAgentsStore } from '@renderer/stores/agents'
import { useHostsStore } from '@renderer/stores/hosts'
import { activeProjects, useProjectsStore } from '@renderer/stores/projects'
import { noProjectGroup, useSessionsStore } from '@renderer/stores/sessions'
import { closeSettings, openSession, openSettings, useViewStore } from '@renderer/stores/view'
import { homeStart } from '@renderer/web/host-path'
import { askHostPath } from '@renderer/web/host-path-request'
import {
  attributedPathOf,
  changePicks,
  computeHarnessChips,
  countUnreadable,
  countUnaddedSelectedProjects,
  filterDiscoveredSessions,
  foldEarlierVersions,
  groupDiscoveredByProject,
  importSessionTitle,
  isSessionPickable,
  mergeDiscoveredSessions,
  refreshPicks,
  resolveImportDialogViewState,
  sameHostFolder,
  scopeDiscoveredSessions,
  selectRowRange,
  sharePicks,
  toggleRowSelection,
  type BatchImportItemState,
  type ImportScope,
  type ImportSessionRow,
  type SessionPicks,
} from './import-sessions-model'
import { useImportTitles } from './use-import-titles'

interface ScopeDiscoveryCache {
  sessions: DiscoveredImportSession[]
  projects: DiscoveredImportProject[]
  unreadable: readonly UnreadableHistories[]
  total: number
  nextCursor: string | null
  loaded: boolean
  error: string | null
}

function emptyScopeCache(): ScopeDiscoveryCache {
  return {
    sessions: [],
    projects: [],
    unreadable: [],
    total: 0,
    nextCursor: null,
    loaded: false,
    error: null,
  }
}

/** How many older pages a search reads by itself while the agent filter leaves nothing to show. */
const PAGES_READ_ON = 3

const NOT_LOADING: Record<ImportScope, boolean> = { all: false, project: false }

function isUnsupportedV2Error(error: unknown): boolean {
  const code = errorCode(error)
  if (code === 'method_not_found' || code === 'not_implemented' || code === 'unsupported') {
    return true
  }
  const msg = errorMessage(error).toLowerCase()
  return (
    msg.includes('unknown method') ||
    msg.includes('method not found') ||
    msg.includes('discoverimportable')
  )
}

function isCwdMissingError(error: unknown): { missingCwd?: string } | null {
  const data = (error as { data?: { importCode?: unknown; missingCwd?: unknown } } | null)?.data
  if (data?.importCode === 'cwd_missing') {
    return {
      ...(typeof data.missingCwd === 'string' ? { missingCwd: data.missingCwd } : {}),
    }
  }
  return null
}

/** Expands an imported session's group in the sidebar so the session is immediately visible. */
function expandSidebarGroup(summary: SessionSummary, hostId: string | null): void {
  const group = summary.scratch
    ? noProjectGroup(hostId)
    : hostId !== null && hostOfPath(summary.projectPath) === null
      ? onHost(hostId, summary.projectPath)
      : summary.projectPath
  useViewStore.setState((s) => {
    if (!s.collapsedProjects[group]) return s
    const collapsedProjects = { ...s.collapsedProjects }
    delete collapsedProjects[group]
    return { collapsedProjects }
  })
}

/** Re-reads one host's projects after an import added some, null being this computer. */
async function refreshHostProjects(hostId: string | null): Promise<void> {
  if (hostId === null) return useProjectsStore.getState().refresh()
  const projects = await hostAt(hostId, 'projects.list', undefined)
  useProjectsStore.getState().setAll(projects, hostId)
}

/**
 * Stateful controller for Session Import 2.0 (`ImportSessionsDialog`):
 * - Unified dual-channel discovery (`sessions.discoverImportable`) with legacy v1 fallback
 * - Strictly ephemeral on-demand preview (`sessions.previewImportable`)
 * - Click-to-toggle + Shift-range multi-select, one-click Import & open, Fork copy,
 *   Continue with another Agent (Tier C replica), and isolated config-dir registration
 * - Bounded-concurrency batch import (`sessions.importBatch`, concurrency = 4) with
 *   Stop remaining and per-row Choose folder & retry (`overrideCwd`)
 */
export function useImportSessions({
  open,
  requestId = 0,
  initialScope = 'all',
  initialProjectPath = null,
  noProject = false,
  hostId = null,
  onOpenChange,
}: {
  open: boolean
  requestId?: number
  initialScope?: ImportScope
  initialProjectPath?: string | null
  /** Imports everything into No project instead of each session's own. */
  noProject?: boolean
  hostId?: string | null
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation(['sidebar', 'common'])
  const allProjects = useProjectsStore((s) => s.projects)
  const registeredProjects = useMemo(
    () => activeProjects(allProjects).filter((p) => hostOfPath(p.path) === hostId && !p.missing),
    [allProjects, hostId],
  )
  const localOrder = useAgentsStore((s) => s.order)
  const localById = useAgentsStore((s) => s.byId)
  const remoteHostsAgents = useAgentsStore((s) => s.hosts)
  const hostAgents = useMemo(
    () => agentsOn({ order: localOrder, byId: localById, hosts: remoteHostsAgents }, hostId),
    [localOrder, localById, remoteHostsAgents, hostId],
  )
  const continueAgents = useMemo(() => menuAgents(hostAgents.order, hostAgents.byId), [hostAgents])
  const listableV1Agents = useMemo(
    () =>
      usableAgents(hostAgents.order, hostAgents.byId).filter(
        (a) =>
          !a.disabled &&
          (a.capabilities.listSessions || a.capabilities.diskDiscovery === true) &&
          readiness(a).kind !== 'missing',
      ),
    [hostAgents],
  )
  const remoteHosts = useHostsStore((s) => s.status?.hosts)
  const remoteHost = useMemo(
    () => (hostId === null ? null : (remoteHosts?.find((h) => h.id === hostId) ?? null)),
    [hostId, remoteHosts],
  )

  const scopedProjectPath = useMemo(() => {
    if (initialProjectPath && hostOfPath(initialProjectPath) === hostId) return initialProjectPath
    return null
  }, [initialProjectPath, hostId])
  const canScopeToProject = scopedProjectPath !== null
  const effectiveInitialScope: ImportScope =
    initialScope === 'project' && canScopeToProject ? 'project' : 'all'

  const [scope, setScope] = useState<ImportScope>(effectiveInitialScope)
  const [query, setQuery] = useState('')
  const [selectedHarnesses, setSelectedHarnesses] = useState<ReadonlySet<HarnessId>>(
    () => new Set(),
  )
  const [scopeCache, setScopeCache] = useState<Record<ImportScope, ScopeDiscoveryCache>>(() => ({
    all: emptyScopeCache(),
    project: emptyScopeCache(),
  }))
  const [loading, setLoading] = useState<Record<ImportScope, boolean>>(NOT_LOADING)
  const [loadingMore, setLoadingMore] = useState<Record<ImportScope, boolean>>(NOT_LOADING)
  // Counts the discoveries started, since each one drops the search it overtakes.
  const [searchRound, setSearchRound] = useState(0)
  // What the host found for `queryKey` so far, and why it could not go on.
  const [serverSearchResult, setServerSearchResult] = useState<{
    queryKey: string
    sessions: DiscoveredImportSession[]
    projects: DiscoveredImportProject[]
    nextCursor: string | null
    loadingMore: boolean
    error: string | null
    /** The pages read without being asked for, since the last one that was. */
    readOn: number
  } | null>(null)
  const [focusedKey, setFocusedKey] = useState<string | null>(null)
  const [picks, setPicks] = useState<SessionPicks>(() => new Map())
  // Conversations whose earlier versions are shown, by `versionGroup`.
  const [expandedVersions, setExpandedVersions] = useState<ReadonlySet<string>>(() => new Set())
  const [busyRowKey, setBusyRowKey] = useState<string | null>(null)
  const [registeringConfigDir, setRegisteringConfigDir] = useState(false)
  const [continuingAgent, setContinuingAgent] = useState(false)

  // Strictly ephemeral on-demand preview state (never persisted or logged).
  const [preview, setPreview] = useState<SessionImportPreview | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)

  // Batch import state (bounded concurrency = 4 + Stop remaining + Choose folder & retry).
  const [batchActive, setBatchActive] = useState(false)
  const [batchRunning, setBatchRunning] = useState(false)
  const [batchItems, setBatchItems] = useState<BatchImportItemState[]>([])

  // Generation guards & ephemeral caches.
  const run = useRef(0)
  const discoverSeq = useRef<Record<ImportScope, number>>({ all: 0, project: 0 })
  const searchSeq = useRef(0)
  const previewSeq = useRef(0)
  // The row the preview pane is for.
  const previewKeyRef = useRef<string | null>(null)
  const previewCacheRef = useRef<Map<string, SessionImportPreview>>(new Map())
  const lastClickedKeyRef = useRef<string | null>(null)
  const batchStopRef = useRef(false)
  const scopeCacheRef = useRef<Record<ImportScope, ScopeDiscoveryCache>>({
    all: emptyScopeCache(),
    project: emptyScopeCache(),
  })

  // The scope on screen, for answers that arrive after a switch.
  const scopeRef = useRef<ImportScope>(effectiveInitialScope)

  const refreshAll = useRefresh({ busy: loading.all })
  const refreshProject = useRefresh({ busy: loading.project })
  const refreshControl = scope === 'project' ? refreshProject : refreshAll

  const resetAllState = useCallback((nextScope: ImportScope) => {
    const empty = { all: emptyScopeCache(), project: emptyScopeCache() }
    scopeCacheRef.current = empty
    previewCacheRef.current.clear()
    lastClickedKeyRef.current = null
    batchStopRef.current = false
    scopeRef.current = nextScope
    setScope(nextScope)
    setQuery('')
    setSelectedHarnesses(new Set())
    setScopeCache(empty)
    setLoading(NOT_LOADING)
    setLoadingMore(NOT_LOADING)
    setServerSearchResult(null)
    setFocusedKey(null)
    setPicks(new Map())
    setExpandedVersions(new Set())
    setBusyRowKey(null)
    setRegisteringConfigDir(false)
    setContinuingAgent(false)
    setPreview(null)
    setPreviewLoading(false)
    setPreviewError(null)
    setBatchActive(false)
    setBatchRunning(false)
    setBatchItems([])
  }, [])

  /** The project to import into: null is No project, where the host puts one without a folder too. */
  const importTarget = useCallback(
    (session: DiscoveredImportSession, overrideCwd?: string): { projectPath?: string | null } => {
      if (noProject) return { projectPath: null }
      const projectPath =
        overrideCwd ??
        (scope === 'project' && scopedProjectPath ? scopedProjectPath : attributedPathOf(session))
      return projectPath ? { projectPath } : {}
    },
    [noProject, scope, scopedProjectPath],
  )
  const importTier = useCallback(
    (session: DiscoveredImportSession) => (noProject ? noProjectImportTier(session) : session.tier),
    [noProject],
  )

  // Sync reset when opening a new dialog request.
  const openToken = open
    ? `${requestId}:${hostId ?? ''}:${scopedProjectPath ?? ''}:${effectiveInitialScope}`
    : null
  const [seenToken, setSeenToken] = useState<string | null>(null)
  if (openToken !== seenToken) {
    setSeenToken(openToken)
    if (open) {
      resetAllState(effectiveInitialScope)
    }
  }

  /** Legacy v1 fallback when connected to an older remote host without `sessions.discoverImportable`. */
  const discoverLegacyV1 = useCallback(
    async (
      targetScope: ImportScope,
      targetProjectPath: string | null,
      agentsToQuery: readonly AgentStatus[],
    ): Promise<DiscoverImportableResult> => {
      const fallbackProject = targetProjectPath ?? registeredProjects[0]?.path ?? null
      if (!fallbackProject || agentsToQuery.length === 0) {
        return {
          sessions: [],
          projects: [],
          unregisteredConfigDirs: [],
          warnings: [],
          total: 0,
          nextCursor: null,
        }
      }
      const sessions: DiscoveredImportSession[] = []
      const settled = await Promise.allSettled(
        agentsToQuery.map(async (agent) => {
          const allowAll =
            targetScope === 'all' &&
            (agent.capabilities.listAllSessions === true ||
              agent.capabilities.diskListAllSessions === true)
          const page = await hostAt(hostId, 'agents.listSessions', {
            agentId: agent.id,
            projectPath: fallbackProject,
            ...(allowAll ? { allFolders: true } : {}),
          })
          return { agent, items: page.sessions }
        }),
      )
      for (const entry of settled) {
        if (entry.status !== 'fulfilled') continue
        const { agent, items } = entry.value
        for (const item of items) {
          const rawCwd = item.cwd ?? hostPath(fallbackProject)
          const harnessId = item.harnessId ?? agent.harnessId
          const canonicalConfigDir = item.canonicalConfigDir ?? ''
          sessions.push({
            dedupeKey:
              item.dedupeKey ??
              sessionImportDedupeKey(harnessId, canonicalConfigDir, item.acpSessionId),
            harnessId,
            agentId: agent.id,
            acpSessionId: item.acpSessionId,
            remoteSessionId: item.remoteSessionId ?? null,
            title: item.title,
            firstPrompt: item.firstPrompt ?? null,
            createdAt: item.createdAt ?? null,
            updatedAt: item.updatedAt,
            model: item.model ?? null,
            messageCount: item.messageCount ?? null,
            cwd: rawCwd,
            cwdExists: !item.cwdMissing,
            attributedProjectPath: item.attributedProjectPath ?? rawCwd,
            worktreePath: item.worktreePath ?? null,
            worktreeBranch: item.worktreeBranch ?? null,
            externalWorktree: item.externalWorktree === true,
            configDir: item.configDir ?? null,
            canonicalConfigDir,
            unregisteredConfigDir: item.unregisteredConfigDir === true,
            canRegisterConfigDir: false,
            tier: item.tier ?? 'native',
            historyInOriginalTool: item.historyInOriginalTool === true,
            channel: item.channel ?? 'protocol',
            cache: item.cache ?? null,
            held: item.held === true,
            imported: item.imported,
            importedSessionId: null,
            importedProjectPath: item.importedProjectPath ?? null,
          })
        }
      }
      sessions.sort((a, b) => {
        const ta = a.updatedAt ? Date.parse(a.updatedAt) : 0
        const tb = b.updatedAt ? Date.parse(b.updatedAt) : 0
        return tb - ta
      })
      return {
        sessions,
        projects: [],
        unregisteredConfigDirs: [],
        warnings: [],
        total: sessions.length,
        nextCursor: null,
      }
    },
    [hostId, registeredProjects],
  )

  const runDiscover = useCallback(
    async (
      targetScope: ImportScope,
      options?: {
        force?: boolean
        searchQuery?: string
        more?: boolean
        searchCursor?: string
        /** The page follows one with nothing to show, and nobody asked for it. */
        readOn?: boolean
      },
    ): Promise<void> => {
      const atRun = run.current
      const trimmedQuery = options?.searchQuery?.trim() ?? ''
      const isServerSearch = trimmedQuery.length > 0
      const isMore = options?.more === true
      const queryKey = `${targetScope}\0${trimmedQuery}`
      const cursor = !isMore
        ? null
        : isServerSearch
          ? (options?.searchCursor ?? null)
          : scopeCacheRef.current[targetScope].nextCursor
      if (isMore && cursor === null) return
      if (
        !isServerSearch &&
        !isMore &&
        !options?.force &&
        scopeCacheRef.current[targetScope].loaded
      ) {
        return
      }
      // A search must not supersede a running discovery, which alone clears `loading`; a new
      // discovery does supersede a running search, but its further pages do not.
      if (!isMore) searchSeq.current += 1
      const search = searchSeq.current
      if (!isServerSearch) discoverSeq.current[targetScope] += 1
      const discover = discoverSeq.current[targetScope]
      const isStale = (): boolean =>
        run.current !== atRun ||
        (isServerSearch
          ? searchSeq.current !== search
          : discoverSeq.current[targetScope] !== discover)
      if (isMore && isServerSearch) {
        setServerSearchResult((prev) =>
          prev?.queryKey === queryKey
            ? {
                ...prev,
                loadingMore: true,
                error: null,
                readOn: options.readOn ? prev.readOn + 1 : 0,
              }
            : prev,
        )
      } else if (isMore) {
        setLoadingMore((prev) => ({ ...prev, [targetScope]: true }))
      } else if (!isServerSearch) {
        setLoading((prev) => ({ ...prev, [targetScope]: true }))
        setLoadingMore((prev) => ({ ...prev, [targetScope]: false }))
        setSearchRound((round) => round + 1)
      }
      try {
        let result: DiscoverImportableResult
        try {
          result = await hostAt(hostId, 'sessions.discoverImportable', {
            ...(targetScope === 'project' && scopedProjectPath
              ? { projectPath: scopedProjectPath }
              : {}),
            // Imported sessions would fill the pages, while a search still finds them.
            ...(isServerSearch ? { query: trimmedQuery } : { hideImported: true }),
            ...(cursor !== null ? { cursor } : {}),
            includeUnregistered: true,
            includeProtocol: true,
            limit: MAX_DISCOVER_LIMIT,
          })
        } catch (error) {
          if (isUnsupportedV2Error(error)) {
            result = await discoverLegacyV1(targetScope, scopedProjectPath, listableV1Agents)
          } else {
            throw error
          }
        }
        if (isStale()) return
        if (isServerSearch) {
          setServerSearchResult((prev) => ({
            queryKey,
            sessions:
              isMore && prev?.queryKey === queryKey
                ? mergeDiscoveredSessions(result.sessions, prev.sessions)
                : result.sessions,
            projects: result.projects,
            nextCursor: result.nextCursor,
            loadingMore: false,
            error: null,
            readOn: isMore && prev?.queryKey === queryKey ? prev.readOn : 0,
          }))
          if (scopeRef.current === targetScope) {
            setPicks((prev) => refreshPicks(prev, targetScope, result.sessions, () => false))
          }
          return
        }
        const sessions = isMore
          ? mergeDiscoveredSessions(result.sessions, scopeCacheRef.current[targetScope].sessions)
          : result.sessions
        const entry: ScopeDiscoveryCache = {
          sessions,
          projects: result.projects,
          unreadable: result.unreadable ?? [],
          total: result.total,
          nextCursor: result.nextCursor,
          loaded: true,
          error: null,
        }
        const nextCache = { ...scopeCacheRef.current, [targetScope]: entry }
        scopeCacheRef.current = nextCache
        setScopeCache(nextCache)
        if (scopeRef.current === targetScope) {
          // Only a whole listing shows that a session is gone; picks of the other scope do not
          // outlive a listing without them.
          const whole = !isMore && result.nextCursor === null && result.warnings.length === 0
          setPicks((prev) =>
            refreshPicks(
              prev,
              targetScope,
              result.sessions,
              (pick) => whole || !pick.scopes.has(targetScope),
            ),
          )
        }
        const setDone = isMore ? setLoadingMore : setLoading
        setDone((prev) => ({ ...prev, [targetScope]: false }))
      } catch (error) {
        if (isStale()) return
        if (isServerSearch) {
          // What an earlier page found stays, and so does the cursor of the page that failed.
          setServerSearchResult((prev) => ({
            ...(isMore && prev?.queryKey === queryKey
              ? prev
              : { queryKey, sessions: [], projects: [], nextCursor: null, readOn: 0 }),
            loadingMore: false,
            error: errorMessage(error),
          }))
          return
        }
        if (isMore) {
          setLoadingMore((prev) => ({ ...prev, [targetScope]: false }))
          toast(i18n.t('sidebar:import.discoveryErrorTitle'), undefined, {
            tone: 'warning',
            description: errorMessage(error),
          })
          return
        }
        const entry: ScopeDiscoveryCache = {
          ...scopeCacheRef.current[targetScope],
          loaded: true,
          error: errorMessage(error),
        }
        const nextCache = { ...scopeCacheRef.current, [targetScope]: entry }
        scopeCacheRef.current = nextCache
        setScopeCache(nextCache)
        setLoading((prev) => ({ ...prev, [targetScope]: false }))
      }
    },
    [discoverLegacyV1, hostId, listableV1Agents, scopedProjectPath],
  )

  /** Forgets both scopes' lists and drops their running requests, before a fresh discovery. */
  const dropScopes = useCallback(() => {
    scopeCacheRef.current = { all: emptyScopeCache(), project: emptyScopeCache() }
    discoverSeq.current.all += 1
    discoverSeq.current.project += 1
    setLoading(NOT_LOADING)
    setLoadingMore(NOT_LOADING)
  }, [])

  // Initial open effect + cleanup generation bump.
  useEffect(() => {
    const previewCache = previewCacheRef.current
    run.current += 1
    previewSeq.current += 1
    batchStopRef.current = false
    if (!open) {
      previewCache.clear()
      return
    }
    void runDiscover(effectiveInitialScope, { force: true })
    return () => {
      run.current += 1
      previewSeq.current += 1
      batchStopRef.current = true
      previewCache.clear()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once per dialog open token
  }, [openToken])

  // A search reads every history folder again, so only what it asks for may start one, not each
  // change of the agents or projects `runDiscover` is made from.
  const runDiscoverRef = useRef(runDiscover)
  useEffect(() => {
    runDiscoverRef.current = runDiscover
  }, [runDiscover])

  // The loaded pages have no imported session and may not be all, so a search always asks the host.
  const activeScopeData = scopeCache[scope]
  const trimmedQuery = query.trim()
  useEffect(() => {
    if (!open || !trimmedQuery) {
      setServerSearchResult(null)
      return
    }
    const timer = setTimeout(() => {
      void runDiscoverRef.current(scope, { searchQuery: trimmedQuery })
    }, 180)
    return () => {
      clearTimeout(timer)
      // Whatever still runs for this query is for an older one now.
      searchSeq.current += 1
    }
  }, [open, scope, trimmedQuery, searchRound])

  const useServerSearch =
    trimmedQuery.length > 0 &&
    serverSearchResult !== null &&
    serverSearchResult.queryKey === `${scope}\0${trimmedQuery}`

  const searching = trimmedQuery.length > 0 && !useServerSearch

  // The host matches fewer fields than the search here, so loaded sessions stay candidates.
  const listedSessions = useMemo(
    () =>
      useServerSearch
        ? mergeDiscoveredSessions(serverSearchResult.sessions, activeScopeData.sessions)
        : activeScopeData.sessions,
    [useServerSearch, serverSearchResult, activeScopeData.sessions],
  )
  const withTitle = useImportTitles({ openToken, hostId, sessions: listedSessions })
  const rawSessions = useMemo(() => listedSessions.map(withTitle), [listedSessions, withTitle])
  const rawProjects = useMemo(
    () =>
      useServerSearch
        ? [...activeScopeData.projects, ...serverSearchResult.projects]
        : activeScopeData.projects,
    [useServerSearch, serverSearchResult, activeScopeData.projects],
  )

  // Scoped sessions before search/harness chip filtering (drives Agent filter chip counts).
  const scopedSessions = useMemo(
    () =>
      scopeDiscoveredSessions(rawSessions, {
        scope,
        projectPath: scopedProjectPath,
        includeImported: trimmedQuery.length > 0,
      }),
    [rawSessions, scope, scopedProjectPath, trimmedQuery.length],
  )

  const harnessSummary = useMemo(
    () => computeHarnessChips(foldEarlierVersions(scopedSessions).map((row) => row.session)),
    [scopedSessions],
  )

  const visibleSessions = useMemo(
    () =>
      filterDiscoveredSessions(scopedSessions, {
        query,
        selectedHarnesses,
      }),
    [scopedSessions, query, selectedHarnesses],
  )

  const fallbackGroupName = t('project.noProject')
  const projectGroups = useMemo(
    () =>
      groupDiscoveredByProject(
        visibleSessions,
        rawProjects,
        registeredProjects,
        hostId,
        fallbackGroupName,
      ),
    [visibleSessions, rawProjects, registeredProjects, hostId, fallbackGroupName],
  )

  // Flat visible list in exact displayed (grouped) order for Shift-click range & keyboard nav.
  // Folded versions are not in it, so a range never picks what is not on screen.
  const orderedVisibleSessions = useMemo(
    () =>
      projectGroups.flatMap((group) =>
        group.rows.flatMap(({ session, earlier }) =>
          session.versionGroup !== undefined && expandedVersions.has(session.versionGroup)
            ? [session, ...earlier]
            : [session],
        ),
      ),
    [projectGroups, expandedVersions],
  )

  const focusedSession = useMemo(() => {
    if (orderedVisibleSessions.length === 0) return null
    if (focusedKey) {
      const found = orderedVisibleSessions.find((s) => s.dedupeKey === focusedKey)
      if (found) return found
    }
    return orderedVisibleSessions[0] ?? null
  }, [orderedVisibleSessions, focusedKey])

  const effectiveFocusedKey = focusedSession?.dedupeKey ?? null
  // The focused session as listed, so that a title read later does not ask for its preview again.
  const previewSession = useMemo(
    () => listedSessions.find((s) => s.dedupeKey === effectiveFocusedKey) ?? null,
    [listedSessions, effectiveFocusedKey],
  )

  // The picks of the scope on screen: the count, the batch and the marked rows all come from here.
  const selectedKeys = useMemo<ReadonlySet<string>>(
    () => new Set([...picks].filter(([, pick]) => pick.scopes.has(scope)).map(([key]) => key)),
    [picks, scope],
  )

  // Strictly on-demand ephemeral preview whenever the focused session changes.
  const loadPreview = useCallback(
    async (session: DiscoveredImportSession, force = false) => {
      const key = session.dedupeKey
      const cache = previewCacheRef.current
      previewKeyRef.current = key
      if (!force) {
        const cached = cache.get(key)
        if (cached) {
          setPreview(cached)
          setPreviewLoading(false)
          setPreviewError(null)
          return
        }
      }
      const atRun = run.current
      const seq = ++previewSeq.current
      // Each answer is kept for its own row, and shown only while that row has the focus.
      const isStale = (): boolean => run.current !== atRun || previewCacheRef.current !== cache
      const keep = (result: SessionImportPreview): void => {
        cache.set(key, result)
        if (previewKeyRef.current !== key) return
        setPreview(result)
        setPreviewLoading(false)
        setPreviewError(null)
      }
      setPreviewLoading(true)
      setPreviewError(null)
      try {
        const result = await hostAt(hostId, 'sessions.previewImportable', {
          harnessId: session.harnessId,
          nativeSessionId: session.acpSessionId,
          ...(session.agentId ? { agentId: session.agentId } : {}),
          ...(session.configDir ? { configDir: session.configDir } : {}),
          ...(session.cwd ? { cwd: session.cwd } : {}),
        })
        if (!isStale()) keep(result)
      } catch (error) {
        if (isStale()) return
        // Fall back to lightweight discovery metadata if preview RPC is unavailable on an older host.
        if (isUnsupportedV2Error(error)) {
          const fallback: SessionImportPreview = {
            dedupeKey: session.dedupeKey,
            harnessId: session.harnessId,
            agentId: session.agentId,
            nativeSessionId: session.acpSessionId,
            title: session.title,
            firstPrompt: session.firstPrompt,
            latestReply: null,
            recentTurns: [],
            turnCount: session.messageCount,
            messageCount: session.messageCount,
            createdAt: session.createdAt,
            updatedAt: session.updatedAt,
            model: session.model,
            cwd: session.cwd,
            cwdExists: session.cwdExists,
            attributedProjectPath: session.attributedProjectPath,
            worktreePath: session.worktreePath,
            worktreeBranch: session.worktreeBranch,
            externalWorktree: session.externalWorktree,
            configDir: session.configDir,
            unregisteredConfigDir: session.unregisteredConfigDir,
            canRegisterConfigDir: session.canRegisterConfigDir,
            suggestedAgentName: session.suggestedAgentName,
            tier: session.tier,
            historyInOriginalTool: session.historyInOriginalTool,
            remoteSessionId: session.remoteSessionId ?? null,
            cache: session.cache ?? null,
            held: session.held === true,
            imported: session.imported,
            importedSessionId: session.importedSessionId ?? null,
            importedProjectPath: session.importedProjectPath ?? null,
          }
          keep(fallback)
          return
        }
        // A newer request for the row decides, and an answer it already has stays.
        if (previewKeyRef.current !== key || previewSeq.current !== seq) return
        if (cache.has(key)) {
          setPreviewLoading(false)
          return
        }
        setPreview(null)
        setPreviewLoading(false)
        setPreviewError(errorMessage(error))
      }
    },
    [hostId],
  )

  useEffect(() => {
    if (!open || batchActive || !previewSession) {
      if (!previewSession) {
        previewKeyRef.current = null
        setPreview(null)
        setPreviewLoading(false)
        setPreviewError(null)
      }
      return
    }
    void loadPreview(previewSession)
  }, [open, batchActive, previewSession, loadPreview])

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        run.current += 1
        previewSeq.current += 1
        batchStopRef.current = true
        previewCacheRef.current.clear()
      }
      onOpenChange(nextOpen)
    },
    [onOpenChange],
  )

  const changeScope = useCallback(
    (next: ImportScope) => {
      if (next === scope || batchRunning) return
      if (next === 'project' && !canScopeToProject) return
      scopeRef.current = next
      setScope(next)
      setSelectedHarnesses(new Set())
      setServerSearchResult(null)
      setPicks((prev) => sharePicks(prev, next, scopeCacheRef.current[next].sessions))
      if (!scopeCacheRef.current[next].loaded && !loading[next]) {
        void runDiscover(next)
      }
    },
    [scope, batchRunning, canScopeToProject, loading, runDiscover],
  )

  const toggleHarness = useCallback((harnessId: HarnessId | null) => {
    setServerSearchResult((prev) => (prev ? { ...prev, readOn: 0 } : prev))
    if (harnessId === null) {
      setSelectedHarnesses(new Set())
      return
    }
    setSelectedHarnesses((prev) => {
      const next = new Set(prev)
      if (next.has(harnessId)) next.delete(harnessId)
      else next.add(harnessId)
      return next
    })
  }, [])

  const rescan = useCallback(() => {
    if (batchRunning) return
    previewCacheRef.current = new Map()
    dropScopes()
    setServerSearchResult(null)
    void refreshControl.run(() => runDiscover(scope, { force: true }))
  }, [batchRunning, dropScopes, refreshControl, runDiscover, scope])

  const searchResult = useServerSearch ? serverSearchResult : null
  const showMore = useCallback(() => {
    if (batchRunning) return
    if (trimmedQuery) {
      if (!searchResult || searchResult.nextCursor === null || searchResult.loadingMore) return
      void runDiscover(scope, {
        searchQuery: trimmedQuery,
        more: true,
        searchCursor: searchResult.nextCursor,
      })
      return
    }
    if (loading[scope] || loadingMore[scope]) return
    void runDiscover(scope, { more: true })
  }, [batchRunning, loading, loadingMore, runDiscover, scope, searchResult, trimmedQuery])

  /** Asks the host again for what the search failed at: a further page, or all of it. */
  const retrySearch = useCallback(() => {
    if (!searchResult?.error) return
    if (searchResult.nextCursor !== null) return showMore()
    setServerSearchResult(null)
    void runDiscover(scope, { searchQuery: trimmedQuery })
  }, [runDiscover, scope, searchResult, showMore, trimmedQuery])

  // The agent filter applies to pages of all agents, so one can have nothing that it shows.
  const readsOn =
    searchResult !== null &&
    searchResult.nextCursor !== null &&
    searchResult.error === null &&
    searchResult.readOn < PAGES_READ_ON &&
    selectedHarnesses.size > 0 &&
    visibleSessions.length === 0
  useEffect(() => {
    if (!open || batchActive || !readsOn || searchResult.loadingMore) return
    void runDiscoverRef.current(scope, {
      searchQuery: trimmedQuery,
      more: true,
      searchCursor: searchResult.nextCursor ?? undefined,
      readOn: true,
    })
  }, [open, batchActive, readsOn, searchResult, scope, trimmedQuery])

  const clearFilters = useCallback(() => {
    setQuery('')
    setSelectedHarnesses(new Set())
    setServerSearchResult(null)
  }, [])

  const handleRowClick = useCallback(
    (session: DiscoveredImportSession, options?: { shiftKey?: boolean; focusOnly?: boolean }) => {
      const key = session.dedupeKey
      setFocusedKey(key)
      if (options?.focusOnly || !isSessionPickable(session)) return
      if (options?.shiftKey) {
        const anchor = lastClickedKeyRef.current
        setPicks((prev) =>
          changePicks(prev, scope, orderedVisibleSessions, (keys) =>
            selectRowRange(keys, orderedVisibleSessions, anchor, key),
          ),
        )
      } else {
        setPicks((prev) =>
          changePicks(prev, scope, [session], (keys) => toggleRowSelection(keys, key)),
        )
        lastClickedKeyRef.current = key
      }
    },
    [orderedVisibleSessions, scope],
  )

  const moveFocusBy = useCallback(
    (delta: 1 | -1) => {
      if (orderedVisibleSessions.length === 0) return
      const currentIdx = effectiveFocusedKey
        ? orderedVisibleSessions.findIndex((s) => s.dedupeKey === effectiveFocusedKey)
        : -1
      const nextIdx =
        currentIdx < 0
          ? delta > 0
            ? 0
            : orderedVisibleSessions.length - 1
          : Math.max(0, Math.min(orderedVisibleSessions.length - 1, currentIdx + delta))
      const target = orderedVisibleSessions[nextIdx]
      if (target) setFocusedKey(target.dedupeKey)
    },
    [orderedVisibleSessions, effectiveFocusedKey],
  )

  const toggleVersions = useCallback(
    ({ session, earlier }: ImportSessionRow, expand?: boolean) => {
      const group = session.versionGroup
      if (group === undefined || earlier.length === 0) return
      const shown = expandedVersions.has(group)
      if ((expand ?? !shown) === shown) return
      setExpandedVersions((prev) => {
        const next = new Set(prev)
        if (shown) next.delete(group)
        else next.add(group)
        return next
      })
      if (shown && earlier.some((s) => s.dedupeKey === effectiveFocusedKey)) {
        setFocusedKey(session.dedupeKey)
      }
    },
    [expandedVersions, effectiveFocusedKey],
  )

  /** Shows or folds the earlier versions of the focused session's conversation. */
  const expandFocused = useCallback(
    (expand: boolean) => {
      const row = projectGroups
        .flatMap((group) => group.rows)
        .find((r) => [r.session, ...r.earlier].some((s) => s.dedupeKey === effectiveFocusedKey))
      if (row) toggleVersions(row, expand)
    },
    [projectGroups, effectiveFocusedKey, toggleVersions],
  )

  const toggleFocusedSelection = useCallback(() => {
    if (!focusedSession || !isSessionPickable(focusedSession)) return
    const key = focusedSession.dedupeKey
    setPicks((prev) =>
      changePicks(prev, scope, [focusedSession], (keys) => toggleRowSelection(keys, key)),
    )
    lastClickedKeyRef.current = key
  }, [focusedSession, scope])

  /** Picks a replacement folder on the target host for `cwd_missing` retry flows. */
  const pickFolderForHost = useCallback(async (): Promise<string | null> => {
    if (hostId === null && !isWeb) {
      return window.kettu.dialogs.openProject()
    }
    const platform = remoteHost?.platform ?? 'darwin'
    return askHostPath({
      purpose: 'project',
      initial: homeStart(platform),
      ...(remoteHost
        ? { on: { hostId: remoteHost.id, name: remoteHost.name, platform: remoteHost.platform } }
        : {}),
    })
  }, [hostId, remoteHost])

  const markSessionImportedLocally = useCallback(
    (dedupeKey: string, importedSessionId: string, importedProjectPath: string) => {
      const patchList = (list: DiscoveredImportSession[]) =>
        list.map((item) =>
          item.dedupeKey === dedupeKey
            ? { ...item, imported: true, importedSessionId, importedProjectPath }
            : item,
        )
      const nextCache: Record<ImportScope, ScopeDiscoveryCache> = {
        all: {
          ...scopeCacheRef.current.all,
          sessions: patchList(scopeCacheRef.current.all.sessions),
        },
        project: {
          ...scopeCacheRef.current.project,
          sessions: patchList(scopeCacheRef.current.project.sessions),
        },
      }
      scopeCacheRef.current = nextCache
      setScopeCache(nextCache)
      setPicks((prev) => {
        if (!prev.has(dedupeKey)) return prev
        const next = new Map(prev)
        next.delete(dedupeKey)
        return next
      })
    },
    [],
  )

  const syncAfterImport = useCallback(
    (summary: SessionSummary, shouldOpen: boolean, token: number) => {
      useSessionsStore.getState().upsert(summary)
      const qualifiedPath =
        hostId !== null && hostOfPath(summary.projectPath) === null
          ? onHost(hostId, summary.projectPath)
          : summary.projectPath
      expandSidebarGroup(summary, hostId)
      if (run.current !== token) return
      if (shouldOpen) {
        closeSettings()
        handleOpenChange(false)
        openSession(summary.id, qualifiedPath)
      }
    },
    [handleOpenChange, hostId],
  )

  const buildBatchItem = useCallback(
    (session: DiscoveredImportSession, overrideCwd?: string): SessionImportBatchItem => {
      return {
        clientKey: session.dedupeKey,
        harnessId: session.harnessId,
        ...(session.agentId ? { agentId: session.agentId } : {}),
        acpSessionId: session.acpSessionId,
        ...importTarget(session, overrideCwd),
        ...(overrideCwd ? { overrideCwd } : {}),
        ...(session.configDir ? { configDir: session.configDir } : {}),
        tier: importTier(session),
        ...(session.remoteSessionId ? { remoteSessionId: session.remoteSessionId } : {}),
        autoAddProject: true,
      }
    },
    [importTarget, importTier],
  )

  /** Hover one-click `Import & open` for a single pickable session. */
  const importAndOpen = useCallback(
    async (session: DiscoveredImportSession) => {
      if (busyRowKey !== null || batchRunning) return
      const token = run.current
      const key = session.dedupeKey
      setBusyRowKey(key)
      try {
        let overrideCwd: string | undefined
        if (!session.cwdExists && session.cwd && !noProject) {
          const picked = await pickFolderForHost()
          if (run.current !== token) return
          if (!picked) {
            setBusyRowKey(null)
            return
          }
          overrideCwd = picked
        }
        const params = {
          agentId: (session.agentId ?? session.harnessId) as AgentId,
          acpSessionId: session.acpSessionId,
          sourceHarnessId: session.harnessId,
          ...importTarget(session, overrideCwd),
          ...(overrideCwd ? { overrideCwd } : {}),
          ...(session.configDir ? { configDir: session.configDir } : {}),
          ...(session.remoteSessionId ? { remoteSessionId: session.remoteSessionId } : {}),
          tier: importTier(session),
          autoAddProject: true,
        }
        let summary: SessionSummary
        try {
          summary = await hostAt(hostId, 'sessions.import', params)
        } catch (error) {
          if (run.current !== token) return
          if (isCwdMissingError(error) && !overrideCwd) {
            const picked = await pickFolderForHost()
            if (run.current !== token) return
            if (!picked) {
              setBusyRowKey(null)
              return
            }
            summary = await hostAt(hostId, 'sessions.import', {
              ...params,
              projectPath: picked,
              overrideCwd: picked,
            })
          } else {
            throw error
          }
        }
        markSessionImportedLocally(key, summary.id, summary.projectPath)
        setBusyRowKey(null)
        syncAfterImport(summary, true, token)
      } catch (error) {
        if (run.current !== token) return
        setBusyRowKey(null)
        toast(t('import.importFailed'), undefined, {
          tone: 'warning',
          description: errorMessage(error),
        })
      }
    },
    [
      batchRunning,
      busyRowKey,
      hostId,
      importTarget,
      importTier,
      markSessionImportedLocally,
      noProject,
      pickFolderForHost,
      syncAfterImport,
      t,
    ],
  )

  /** Inline `Fork copy` for a session currently held open by an external terminal. */
  const forkSession = useCallback(
    async (session: DiscoveredImportSession) => {
      if (busyRowKey !== null || batchRunning) return
      const token = run.current
      const key = session.dedupeKey
      setBusyRowKey(key)
      try {
        const summary = await hostAt(hostId, 'sessions.import', {
          agentId: (session.agentId ?? session.harnessId) as AgentId,
          acpSessionId: session.acpSessionId,
          sourceHarnessId: session.harnessId,
          ...importTarget(session),
          ...(session.configDir ? { configDir: session.configDir } : {}),
          fork: true,
          autoAddProject: true,
        })
        setBusyRowKey(null)
        syncAfterImport(summary, true, token)
      } catch (error) {
        if (run.current !== token) return
        setBusyRowKey(null)
        toast(t('import.forkFailed'), undefined, {
          tone: 'warning',
          description: errorMessage(error),
        })
      }
    },
    [batchRunning, busyRowKey, hostId, importTarget, syncAfterImport, t],
  )

  /** Tier C seed-replica handoff (`Continue with another Agent…`) from the preview pane. */
  const continueWithAgent = useCallback(
    async (session: DiscoveredImportSession, targetAgentId: AgentId) => {
      if (continuingAgent || batchRunning) return
      const token = run.current
      setContinuingAgent(true)
      try {
        let overrideCwd: string | undefined
        if (!session.cwdExists && session.cwd && !scopedProjectPath && !noProject) {
          const picked = await pickFolderForHost()
          if (run.current !== token) return
          if (!picked) {
            setContinuingAgent(false)
            return
          }
          overrideCwd = picked
        }
        const summary = await hostAt(hostId, 'sessions.import', {
          agentId: (session.agentId ?? targetAgentId) as AgentId,
          continueWithAgentId: targetAgentId,
          sourceHarnessId: session.harnessId,
          acpSessionId: session.acpSessionId,
          tier: 'replica',
          ...importTarget(session, overrideCwd),
          ...(overrideCwd ? { overrideCwd } : {}),
          ...(session.configDir ? { configDir: session.configDir } : {}),
          autoAddProject: true,
        })
        setContinuingAgent(false)
        syncAfterImport(summary, true, token)
      } catch (error) {
        if (run.current !== token) return
        setContinuingAgent(false)
        toast(t('import.continueFailed'), undefined, {
          tone: 'warning',
          description: errorMessage(error),
        })
      }
    },
    [
      batchRunning,
      continuingAgent,
      hostId,
      importTarget,
      noProject,
      pickFolderForHost,
      scopedProjectPath,
      syncAfterImport,
      t,
    ],
  )

  /** Registers an unregistered isolated CLI config directory as an independent Kettu Agent. */
  const registerConfigDir = useCallback(
    async (session: DiscoveredImportSession) => {
      if (!session.configDir || !session.canRegisterConfigDir || registeringConfigDir) return
      const token = run.current
      setRegisteringConfigDir(true)
      try {
        const result = await hostAt(hostId, 'sessions.registerImportConfigDir', {
          harnessId: session.harnessId,
          configDir: session.configDir,
          ...(session.suggestedAgentName ? { name: session.suggestedAgentName } : {}),
        })
        if (run.current !== token) return
        toast(t('import.registeredConfigDir', { name: result.name }), undefined, {
          tone: 'success',
        })
        if (hostId === null) {
          void useAgentsStore
            .getState()
            .refresh()
            .catch(() => undefined)
        }
        previewCacheRef.current = new Map()
        dropScopes()
        await runDiscover(scopeRef.current, { force: true })
        if (run.current === token) setRegisteringConfigDir(false)
      } catch (error) {
        if (run.current !== token) return
        setRegisteringConfigDir(false)
        toast(t('import.registerConfigDirFailed'), undefined, {
          tone: 'warning',
          description: errorMessage(error),
        })
      }
    },
    [dropScopes, hostId, registeringConfigDir, runDiscover, t],
  )

  /** Opens a session that is already imported into Kettu. */
  const openImportedSession = useCallback(
    (session: DiscoveredImportSession) => {
      if (!session.importedSessionId) return
      const targetPath = session.importedProjectPath ?? attributedPathOf(session) ?? ''
      const qualifiedPath =
        targetPath && hostId !== null && hostOfPath(targetPath) === null
          ? onHost(hostId, targetPath)
          : targetPath
      closeSettings()
      handleOpenChange(false)
      openSession(session.importedSessionId, qualifiedPath)
    },
    [handleOpenChange, hostId],
  )

  // The picked sessions: those on screen in their order there, then the others, newest first.
  const selectedPickableSessions = useMemo(() => {
    if (selectedKeys.size === 0) return []
    const left = new Map<string, DiscoveredImportSession>()
    for (const [key, pick] of picks) if (selectedKeys.has(key)) left.set(key, pick.session)
    const onScreen: DiscoveredImportSession[] = []
    for (const { dedupeKey } of orderedVisibleSessions) {
      const session = left.get(dedupeKey)
      if (!session) continue
      onScreen.push(session)
      left.delete(dedupeKey)
    }
    return [...onScreen, ...mergeDiscoveredSessions([...left.values()], [])]
  }, [picks, selectedKeys, orderedVisibleSessions])

  const unaddedSelectedProjectCount = useMemo(
    () =>
      noProject
        ? 0
        : countUnaddedSelectedProjects(
            selectedKeys,
            selectedPickableSessions,
            rawProjects,
            registeredProjects,
            hostId,
          ),
    [noProject, selectedKeys, selectedPickableSessions, rawProjects, registeredProjects, hostId],
  )

  /** Bounded-concurrency batch import (`concurrency = 4`) via `sessions.importBatch`. */
  const startBatchImport = useCallback(async () => {
    if (batchRunning || selectedPickableSessions.length === 0) return
    const token = run.current
    const queue = [...selectedPickableSessions]
    const initialItems: BatchImportItemState[] = queue.map((session) => ({
      key: session.dedupeKey,
      session,
      status: 'pending',
    }))
    batchStopRef.current = false
    setBatchItems(initialItems)
    setBatchActive(true)
    setBatchRunning(true)

    const chunkSize = DEFAULT_IMPORT_BATCH_CONCURRENCY
    let addedAnyProject = false

    for (let offset = 0; offset < queue.length; offset += chunkSize) {
      if (batchStopRef.current || run.current !== token) {
        if (run.current === token) {
          setBatchItems((prev) =>
            prev.map((item) => (item.status === 'pending' ? { ...item, status: 'stopped' } : item)),
          )
        }
        break
      }
      const chunk = queue.slice(offset, offset + chunkSize)
      const chunkKeys = new Set(chunk.map((s) => s.dedupeKey))
      setBatchItems((prev) =>
        prev.map((item) => (chunkKeys.has(item.key) ? { ...item, status: 'running' } : item)),
      )
      try {
        const result = await hostAt(hostId, 'sessions.importBatch', {
          items: chunk.map((session) => buildBatchItem(session)),
          concurrency: DEFAULT_IMPORT_BATCH_CONCURRENCY,
          autoAddProject: true,
        })
        if (result.addedProjects.length > 0) addedAnyProject = true
        const byClientKey = new Map(
          result.results.map((r, i) => [r.clientKey ?? chunk[i]?.dedupeKey ?? String(i), r]),
        )
        for (const r of result.results) {
          if (r.ok && r.session) {
            useSessionsStore.getState().upsert(r.session)
            expandSidebarGroup(r.session, hostId)
          }
        }
        if (run.current !== token) return
        setBatchItems((prev) =>
          prev.map((item) => {
            const res = byClientKey.get(item.key)
            if (!res) return item
            if (res.ok && res.session) {
              markSessionImportedLocally(item.key, res.session.id, res.session.projectPath)
              return {
                ...item,
                status: 'imported',
                importedSessionId: res.session.id,
                importedProjectPath: res.session.projectPath,
                error: undefined,
              }
            }
            return {
              ...item,
              status: 'error',
              error: res.error ?? {
                code: 'internal' as SessionImportItemErrorCode,
                message: t('import.importFailed'),
              },
            }
          }),
        )
      } catch (error) {
        if (run.current !== token) return
        const message = errorMessage(error)
        setBatchItems((prev) =>
          prev.map((item) =>
            chunkKeys.has(item.key)
              ? { ...item, status: 'error', error: { code: 'internal', message } }
              : item,
          ),
        )
      }
    }

    if (run.current !== token) return
    if (addedAnyProject) void refreshHostProjects(hostId).catch(() => undefined)
    setBatchRunning(false)
  }, [
    batchRunning,
    buildBatchItem,
    hostId,
    markSessionImportedLocally,
    selectedPickableSessions,
    t,
  ])

  const stopRemainingBatch = useCallback(() => {
    batchStopRef.current = true
    setBatchItems((prev) =>
      prev.map((item) => (item.status === 'pending' ? { ...item, status: 'stopped' } : item)),
    )
  }, [])

  /** Retries a single failed batch row, optionally prompting for a replacement directory (`overrideCwd`). */
  const retryBatchItem = useCallback(
    async (key: string, explicitOverrideCwd?: string) => {
      const target = batchItems.find((item) => item.key === key)
      if (!target || target.status === 'running') return
      const token = run.current
      let overrideCwd = explicitOverrideCwd
      if (!overrideCwd && target.error?.needsOverrideCwd) {
        const picked = await pickFolderForHost()
        if (run.current !== token || !picked) return
        overrideCwd = picked
      }
      setBatchItems((prev) =>
        prev.map((item) =>
          item.key === key ? { ...item, status: 'running', error: undefined } : item,
        ),
      )
      try {
        const result = await hostAt(hostId, 'sessions.importBatch', {
          items: [buildBatchItem(target.session, overrideCwd)],
          concurrency: 1,
          autoAddProject: true,
        })
        const first = result.results[0]
        if (first?.ok && first.session) {
          useSessionsStore.getState().upsert(first.session)
          expandSidebarGroup(first.session, hostId)
          if (result.addedProjects.length > 0) {
            void refreshHostProjects(hostId).catch(() => undefined)
          }
          if (run.current !== token) return
          markSessionImportedLocally(key, first.session.id, first.session.projectPath)
          setBatchItems((prev) =>
            prev.map((item) =>
              item.key === key
                ? {
                    ...item,
                    status: 'imported',
                    importedSessionId: first.session!.id,
                    importedProjectPath: first.session!.projectPath,
                    error: undefined,
                  }
                : item,
            ),
          )
        } else {
          if (run.current !== token) return
          setBatchItems((prev) =>
            prev.map((item) =>
              item.key === key
                ? {
                    ...item,
                    status: 'error',
                    error: first?.error ?? { code: 'internal', message: t('import.importFailed') },
                  }
                : item,
            ),
          )
        }
      } catch (error) {
        if (run.current !== token) return
        setBatchItems((prev) =>
          prev.map((item) =>
            item.key === key
              ? {
                  ...item,
                  status: 'error',
                  error: { code: 'internal', message: errorMessage(error) },
                }
              : item,
          ),
        )
      }
    },
    [batchItems, buildBatchItem, hostId, markSessionImportedLocally, pickFolderForHost, t],
  )

  const openBatchImportedSession = useCallback(
    (item: BatchImportItemState) => {
      if (item.status !== 'imported' || !item.importedSessionId) return
      const targetPath = item.importedProjectPath ?? ''
      const qualifiedPath =
        targetPath && hostId !== null && hostOfPath(targetPath) === null
          ? onHost(hostId, targetPath)
          : targetPath
      closeSettings()
      handleOpenChange(false)
      openSession(item.importedSessionId, qualifiedPath)
    },
    [handleOpenChange, hostId],
  )

  /** Navigates from Empty state to Settings › Storage › Import (`#3451`). */
  const openMigrationSettings = useCallback(() => {
    handleOpenChange(false)
    openSettings('migration')
  }, [handleOpenChange])

  const projectDisplayName = useCallback(
    (rawPath: string | null): string => {
      if (!rawPath) return t('project.noProject')
      const matched = registeredProjects.find((p) => sameHostFolder(p.path, rawPath))
      return matched?.name ?? basename(hostPath(rawPath))
    },
    [registeredProjects, t],
  )

  const sessionTitle = useCallback(
    (listed: DiscoveredImportSession): string => {
      const folder = attributedPathOf(listed)
      return importSessionTitle(withTitle(listed), folder ? projectDisplayName(folder) : null)
    },
    [projectDisplayName, withTitle],
  )

  const hasActiveFilter = trimmedQuery.length > 0 || selectedHarnesses.size > 0
  const loadingOlder = trimmedQuery ? searchResult?.loadingMore === true : loadingMore[scope]
  const viewState = resolveImportDialogViewState({
    batchActive,
    loading: loading[scope] || !activeScopeData.loaded || searching,
    error: activeScopeData.error,
    scopedCount: scopedSessions.length,
    visibleCount: orderedVisibleSessions.length,
    hasActiveFilter,
    searchError: searchResult?.error ?? null,
    readingMore: loadingOlder || readsOn,
  })

  return {
    scope,
    canScopeToProject,
    scopedProjectPath,
    scopedProjectName: scopedProjectPath ? projectDisplayName(scopedProjectPath) : null,
    remoteHostName: remoteHost?.name ?? null,
    query,
    setQuery,
    selectedHarnesses,
    harnessSummary,
    projectGroups,
    orderedVisibleSessions,
    focusedSession,
    effectiveFocusedKey,
    selectedKeys,
    expandedVersions,
    toggleVersions,
    expandFocused,
    selectedCount: selectedPickableSessions.length,
    unaddedSelectedProjectCount,
    busyRowKey,
    registeringConfigDir,
    continuingAgent,
    continueAgents,
    preview,
    previewLoading,
    previewError,
    retryPreview: () => {
      if (focusedSession) void loadPreview(focusedSession, true)
    },
    batchActive,
    batchRunning,
    batchItems,
    viewState,
    hasMore: (trimmedQuery ? searchResult : activeScopeData)?.nextCursor != null,
    loadingMore: loadingOlder,
    showMore,
    searchError: searchResult?.error ?? null,
    retrySearch,
    unreadableCount: countUnreadable(activeScopeData.unreadable, selectedHarnesses),
    discoveryError: activeScopeData.error,
    refreshPhase: refreshControl.phase,
    importTier,
    handleOpenChange,
    changeScope,
    toggleHarness,
    rescan,
    clearFilters,
    handleRowClick,
    moveFocusBy,
    toggleFocusedSelection,
    importAndOpen,
    forkSession,
    continueWithAgent,
    registerConfigDir,
    openImportedSession,
    startBatchImport,
    stopRemainingBatch,
    retryBatchItem,
    openBatchImportedSession,
    openMigrationSettings,
    projectDisplayName,
    sessionTitle,
  }
}
