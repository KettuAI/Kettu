import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import {
  Archive01Icon,
  ArrowDown01Icon,
  ArrowMoveDownRightIcon,
  ArrowRight01Icon,
  Cancel01Icon,
  Delete02Icon,
  FolderMinusIcon,
  GitBranchIcon,
  Search01Icon,
  Tick02Icon,
  Undo02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type {
  ArchivedSessionItem,
  ArchivedSessionsPage,
  Project,
  SessionSummary,
} from '@shared/agent-host'
import {
  reconcileArchivedSectionFilter,
  resolveInitialArchivedFilter,
} from '@shared/archived-filter'
import {
  canDeleteBotRequest,
  canUserDeleteBotWorkSession,
  findBotWorkRequest,
  isBotWorkSession,
  type BotRequest,
  type BotView,
} from '@shared/bots'
import type { AgentId } from '@shared/thread'
import { deleteSession, unarchiveProject, unarchiveSession } from '@renderer/app/actions'
import { popupOpen } from '@renderer/app/shortcuts'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { toast } from '@renderer/components/ui/toast'
import { observeNearView, useNearView } from '@renderer/features/session/media/near-view'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { RemoveProjectDialog } from '@renderer/features/sidebar/remove-project'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { offerWorktreeRemoval } from '@renderer/features/worktrees/remove-worktree-model'
import { basename, fullTime, mediumAgo } from '@renderer/lib/format'
import { attachGlideFill, supportsFineHover, type GlideFillOptions } from '@renderer/lib/glide-fill'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { hostPath } from '@renderer/lib/host-paths'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { agentName } from '@renderer/stores/agents'
import {
  archivedHostKey,
  buildLazyArchivedPageKey,
  buildLazyArchivedPageParams,
  canPaginateLazyArchived,
  createLazyArchivedPagination,
  hydrateSessionSummary,
  refreshArchivedStats,
  useArchivedStatsStore,
  useHostSupportsArchivedLazy,
} from '@renderer/stores/archived-sessions'
import { setBotRecord } from '@renderer/stores/bot-panel'
import { useBotsStore } from '@renderer/stores/bots'
import { isAway, useOtherHost } from '@renderer/stores/hosts'
import { useHostScope } from '@renderer/stores/host-scope'
import { archivedProjects, useProjectsStore } from '@renderer/stores/projects'
import {
  archivedSessions,
  projectGroupSummaries,
  useSessionsStore,
} from '@renderer/stores/sessions'
import {
  clearArchivedFilter,
  openBot,
  openSearch,
  openSession,
  useViewStore,
} from '@renderer/stores/view'
import {
  agentFacets,
  buildArchivedEntries,
  buildArchivedEntriesFromItems,
  buildArchivedProjects,
  buildServerAgentFacets,
  buildServerProjectFacets,
  filterArchivedEntries,
  formatArchivedWhen,
  formatMonthHeading,
  groupArchivedEntries,
  highlightMatches,
  NO_PROJECT_KEY,
  projectFacets,
  queryWords,
  readArchivedGroupBy,
  saveArchivedGroupBy,
  type ArchivedDateBucket,
  type ArchivedEntry,
  type ArchivedGroup,
  type ArchivedGroupBy,
  type ArchivedProjectEntry,
  type FacetOption,
} from './archived-model'
import { DialogLedger, DialogNote } from '@renderer/components/ui/dialog-parts'
import { ControlError, IconAction, LoadingDots, Segmented, SetButton } from './controls'
import { EmptyCard } from './rows'

/** Rows drawn in full on first paint; the rest upgrade as they near the viewport or when idle. */
const ARCHIVED_EAGER = 30
const IDLE_BATCH = 30
const IDLE_WAIT_MS = 50
/** Maximum rows shown inside the bulk delete list before it scrolls. */
const DELETE_LIST_CAP = 8
/** Page size for cursor-paginated `sessions.listArchived` calls on capable hosts. */
const ARCHIVED_PAGE_SIZE = 50
/** Page size when expanding an archived project card on capable hosts. */
const ARCHIVED_PROJECT_PAGE_SIZE = 200
/** Maximum pages loaded for a single expanded archived project card. */
const ARCHIVED_PROJECT_MAX_PAGES = 10
/** Debounce delay before issuing a server-side search query on capable hosts. */
const ARCHIVED_QUERY_DEBOUNCE_MS = 150

type ArchivedProjectLoadResult =
  | { status: 'loaded'; items: ArchivedSessionItem[] }
  | { status: 'error'; error: string }
  | { status: 'cancelled' }

async function loadArchivedProjectItems(
  hostId: string | null,
  projectPath: string,
  cancelled: () => boolean,
): Promise<ArchivedProjectLoadResult> {
  try {
    const collected: ArchivedSessionItem[] = []
    const seen = new Set<string>()
    let cursor: string | undefined = undefined
    for (let pageIndex = 0; pageIndex < ARCHIVED_PROJECT_MAX_PAGES; pageIndex++) {
      const page: ArchivedSessionsPage = await hostAt(hostId, 'sessions.listArchived', {
        projectPath,
        limit: ARCHIVED_PROJECT_PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
      })
      if (cancelled()) return { status: 'cancelled' }
      for (const item of page.items) {
        if (!seen.has(item.summary.id)) {
          seen.add(item.summary.id)
          collected.push(item)
        }
      }
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }
    return cancelled() ? { status: 'cancelled' } : { status: 'loaded', items: collected }
  } catch (error) {
    if (cancelled()) return { status: 'cancelled' }
    return { status: 'error', error: errorMessage(error) }
  }
}

const toDraw = new Set<() => void>()
let drawing = false

function whenIdle(run: () => void): void {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: IDLE_WAIT_MS })
  else setTimeout(run, IDLE_WAIT_MS)
}

function drawWhenIdle(draw: () => void): () => void {
  toDraw.add(draw)
  if (!drawing) {
    drawing = true
    whenIdle(drawBatch)
  }
  return () => toDraw.delete(draw)
}

function drawBatch(): void {
  let drawn = 0
  for (const draw of toDraw) {
    if (drawn++ === IDLE_BATCH) break
    toDraw.delete(draw)
    draw()
  }
  drawing = toDraw.size > 0
  if (drawing) whenIdle(drawBatch)
}

function Highlight({ text, query }: { text: string; query: string }) {
  const parts = highlightMatches(text, query)
  if (parts.length === 1 && !parts[0]!.match) return <>{text}</>
  return (
    <>
      {parts.map((part, i) =>
        part.match ? <mark key={i}>{part.text}</mark> : <Fragment key={i}>{part.text}</Fragment>,
      )}
    </>
  )
}

/**
 * Settings > Archived sessions: toolbar (search, Project and Agent filter menus, By date / By
 * project switch), grouped single-line rows, read-only open on click, and multi-select restore and
 * delete. Grouping is remembered per computer; search and filters clear each time the page opens
 * directly, while opening from a project's sidebar menu pre-filters to that project.
 */
export function ArchivedSection() {
  const { t } = useTranslation(['settings', 'sidebar', 'common'])
  const { hostId } = useHostScope()
  const archivedFilterNav = useViewStore((s) => s.archivedFilter)
  const otherHost = useOtherHost(hostId)
  const away = isAway(otherHost?.connection ?? null)
  const connecting = otherHost?.connection.state === 'connecting'
  const supportsLazy = useHostSupportsArchivedLazy(hostId)
  const hostKey = archivedHostKey(hostId)
  const archivedStatsEntry = useArchivedStatsStore((s) => s.byHost[hostKey])
  const archivedStats = archivedStatsEntry ?? null
  const statsVersion = useArchivedStatsStore((s) => s.version[hostKey] ?? 0)
  const now = useNow()
  const projects = useProjectsStore((s) => s.projects)
  const requestsById = useBotsStore((s) => s.requestsById)

  const [initialFilter] = useState(() => resolveInitialArchivedFilter(archivedFilterNav, hostId))
  const [groupBy, setGroupBy] = useState<ArchivedGroupBy>(readArchivedGroupBy)
  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [projectFilter, setProjectFilter] = useState<string | null>(initialFilter.projectFilter)
  const [appliedFilterSeq, setAppliedFilterSeq] = useState(initialFilter.appliedSeq)
  const [agentFilter, setAgentFilter] = useState<AgentId | null>(null)
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set())
  const [expandedProjects, setExpandedProjects] = useState<ReadonlySet<string>>(() => new Set())
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set())
  const [busyRestore, setBusyRestore] = useState(false)
  const [lazyPagination] = useState(() => createLazyArchivedPagination(hostId))
  const lazyState = useSyncExternalStore(lazyPagination.subscribe, lazyPagination.getState)
  const [loadedProjectItems, setLoadedProjectItems] = useState<
    ReadonlyMap<string, ArchivedSessionItem[]>
  >(() => new Map())
  const [projectLoadErrors, setProjectLoadErrors] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  )
  const [projectRetryCounts, setProjectRetryCounts] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  )
  const [projectSettledKeys, setProjectSettledKeys] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  )
  const projectInFlightRef = useRef(new Map<string, { key: string; token: number }>())
  const projectLoadTokenRef = useRef(1)

  const archivedProjectList = useMemo(() => archivedProjects(projects, hostId), [projects, hostId])
  const byId = useSessionsStore(
    useShallow((s) => {
      const map: Record<string, SessionSummary> = {}
      const addWithAncestors = (summary: SessionSummary) => {
        let cur: SessionSummary | undefined = summary
        while (cur && !map[cur.id]) {
          map[cur.id] = cur
          cur = cur.parentId ? s.byId[cur.parentId] : undefined
        }
      }
      if (!supportsLazy) {
        for (const summary of archivedSessions(s.byId, hostId)) {
          addWithAncestors(summary)
        }
      }
      for (const project of archivedProjectList) {
        for (const summary of projectGroupSummaries(s.byId, project, hostId, projects)) {
          addWithAncestors(summary)
        }
      }
      for (const items of loadedProjectItems.values()) {
        for (const item of items) {
          const live = s.byId[item.summary.id]
          if (live) addWithAncestors(live)
        }
      }
      if (Object.keys(map).length > 0) {
        let grew = true
        while (grew) {
          grew = false
          for (const summary of Object.values(s.byId)) {
            if (!map[summary.id] && summary.parentId && map[summary.parentId]) {
              map[summary.id] = summary
              grew = true
            }
          }
        }
      }
      return map
    }),
  )
  const legacyArchived = useMemo(
    () => (supportsLazy ? [] : archivedSessions(byId, hostId)),
    [supportsLazy, byId, hostId],
  )
  const [deleteDialog, setDeleteDialog] = useState<{
    entries: ArchivedEntry[]
    skippedRunning: number
  } | null>(null)
  const [removingProject, setRemovingProject] = useState<{
    project: Project
    open: boolean
  } | null>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const loadMoreRef = useRef<HTMLDivElement>(null)

  const noProjectLabel = t('sidebar:project.noProject')

  // Apply fresh project-menu / direct Archived navigations while mounted, and reset host-scoped
  // filters, selection, and paginated caches when switching hosts.
  const [prevHostId, setPrevHostId] = useState(hostId)
  const filterSync = reconcileArchivedSectionFilter({
    prevHostId,
    hostId,
    appliedSeq: appliedFilterSeq,
    navigation: archivedFilterNav,
    currentProjectFilter: projectFilter,
  })
  if (filterSync.hostChanged || filterSync.navigationApplied) {
    if (filterSync.hostChanged) {
      setPrevHostId(hostId)
      setCollapsed(new Set())
      setExpandedProjects(new Set())
      setLoadedProjectItems(new Map())
      setProjectLoadErrors(new Map())
      setProjectRetryCounts(new Map())
      setProjectSettledKeys(new Map())
    }
    if (filterSync.nextAppliedSeq !== appliedFilterSeq) {
      setAppliedFilterSeq(filterSync.nextAppliedSeq)
    }
    if (filterSync.nextProjectFilter !== projectFilter) {
      setProjectFilter(filterSync.nextProjectFilter)
    }
    if (filterSync.resetAuxFilters) {
      setQuery('')
      setDebouncedQuery('')
      setAgentFilter(null)
      setSelected(new Set())
    }
  }

  // Clear stale project detail errors once an offline host reconnects so expanded cards retry.
  const [prevAway, setPrevAway] = useState(away)
  if (prevAway !== away) {
    setPrevAway(away)
    if (!away && projectLoadErrors.size > 0) {
      const failedPaths = new Set(projectLoadErrors.keys())
      setProjectLoadErrors(new Map())
      setProjectSettledKeys((prev) => {
        let changed = false
        const next = new Map(prev)
        for (const path of failedPaths) {
          if (next.delete(path)) changed = true
        }
        return changed ? next : prev
      })
    }
  }

  const trimmedQuery = query.trim()
  const effectiveQuery = !supportsLazy || trimmedQuery === '' ? trimmedQuery : debouncedQuery

  // Debounce server-side query updates while keeping clears immediate.
  useEffect(() => {
    if (!supportsLazy || trimmedQuery === '') return
    const timer = setTimeout(() => setDebouncedQuery(trimmedQuery), ARCHIVED_QUERY_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [trimmedQuery, supportsLazy])

  const pageKey = buildLazyArchivedPageKey(
    hostId,
    projectFilter,
    agentFilter,
    effectiveQuery,
    statsVersion,
  )
  const pageParams = useMemo(
    () =>
      buildLazyArchivedPageParams(
        projectFilter,
        agentFilter,
        effectiveQuery,
        NO_PROJECT_KEY,
        ARCHIVED_PAGE_SIZE,
      ),
    [projectFilter, agentFilter, effectiveQuery],
  )

  const sameHostLazy = lazyState.hostId === hostId
  const loadingPage =
    supportsLazy &&
    !away &&
    (!sameHostLazy || lazyState.loadingPage || lazyState.settledPageKey !== pageKey)
  const loadingMore = supportsLazy && sameHostLazy && lazyState.loadingMore
  const retryingPage = supportsLazy && sameHostLazy && lazyState.retryingPage
  const canPaginate = supportsLazy && !away && canPaginateLazyArchived(lazyState, hostId, pageKey)
  const loadError =
    supportsLazy && sameHostLazy && lazyState.errorPageKey === pageKey ? lazyState.error : null

  // Fetch page 1 whenever host, filters, debounced query, or archived stats change on capable hosts.
  useEffect(() => {
    if (!supportsLazy || away) {
      lazyPagination.pause(hostId)
      return
    }
    lazyPagination.loadPage({ hostId, pageKey, params: pageParams })
    return () => {
      lazyPagination.cancel()
    }
  }, [supportsLazy, away, hostId, pageKey, pageParams, lazyPagination])

  const loadMore = useCallback(() => {
    if (!supportsLazy || away) return
    lazyPagination.loadMore()
  }, [supportsLazy, away, lazyPagination])

  const retryLazy = useCallback(() => {
    if (!supportsLazy || away) return
    lazyPagination.retry()
  }, [supportsLazy, away, lazyPagination])

  // Trigger next page load as the bottom sentinel approaches the settings viewport.
  useEffect(() => {
    const element = loadMoreRef.current
    if (!element || !canPaginate || loadingPage || loadingMore || loadError !== null) {
      return
    }
    const root = element.closest('.kettu-settings__page')
    return observeNearView(element, root, loadMore)
  }, [canPaginate, loadingPage, loadingMore, loadError, loadMore])

  // Load or refresh expanded archived project cards without clobbering sibling cards or prior data.
  useEffect(() => {
    const inFlight = projectInFlightRef.current
    if (!supportsLazy || away) {
      inFlight.clear()
      return
    }
    for (const [path, active] of inFlight) {
      const retryCount = projectRetryCounts.get(path) ?? 0
      const desiredKey = `${hostKey}\0${statsVersion}\0${retryCount}`
      if (!expandedProjects.has(path) || active.key !== desiredKey) {
        inFlight.delete(path)
      }
    }
    for (const path of expandedProjects) {
      const retryCount = projectRetryCounts.get(path) ?? 0
      const desiredKey = `${hostKey}\0${statsVersion}\0${retryCount}`
      if (projectSettledKeys.get(path) === desiredKey) continue
      if (inFlight.get(path)?.key === desiredKey) continue
      const token = projectLoadTokenRef.current++
      inFlight.set(path, { key: desiredKey, token })
      const isStale = () => {
        const current = inFlight.get(path)
        return !current || current.token !== token
      }
      void loadArchivedProjectItems(hostId, path, isStale).then((result) => {
        if (isStale()) return
        inFlight.delete(path)
        if (result.status === 'cancelled') return
        setProjectSettledKeys((prev) => {
          if (prev.get(path) === desiredKey) return prev
          const next = new Map(prev)
          next.set(path, desiredKey)
          return next
        })
        if (result.status === 'loaded') {
          setLoadedProjectItems((prev) => {
            const next = new Map(prev)
            next.set(path, result.items)
            return next
          })
          setProjectLoadErrors((prev) => {
            if (!prev.has(path)) return prev
            const next = new Map(prev)
            next.delete(path)
            return next
          })
        } else {
          setProjectLoadErrors((prev) => {
            const next = new Map(prev)
            next.set(path, result.error)
            return next
          })
        }
      })
    }
  }, [
    supportsLazy,
    away,
    hostId,
    hostKey,
    statsVersion,
    expandedProjects,
    projectRetryCounts,
    projectSettledKeys,
  ])

  useEffect(() => {
    const inFlight = projectInFlightRef.current
    return () => {
      inFlight.clear()
    }
  }, [])

  const pruneLazyIds = useCallback(
    (removedIds: readonly string[]) => {
      if (removedIds.length === 0) return
      lazyPagination.pruneIds(removedIds)
      const drop = new Set(removedIds)
      setLoadedProjectItems((prev) => {
        if (prev.size === 0) return prev
        let changed = false
        const next = new Map<string, ArchivedSessionItem[]>()
        for (const [path, items] of prev) {
          const kept = items.filter((item) => !drop.has(item.summary.id))
          if (kept.length !== items.length) changed = true
          next.set(path, kept)
        }
        return changed ? next : prev
      })
    },
    [lazyPagination],
  )

  const openArchivedEntry = useCallback(
    (summary: SessionSummary, hasSubSessions: boolean) => {
      if (!useSessionsStore.getState().byId[summary.id]) {
        useSessionsStore.getState().upsert(summary, { hydrated: true })
      }
      openSession(summary.id, summary.projectPath)
      if (supportsLazy && (hasSubSessions || summary.parentId !== null)) {
        void hydrateSessionSummary(summary.id, hostId, { includeFamily: true, force: true })
      }
    },
    [supportsLazy, hostId],
  )

  const useLazyProjectData = supportsLazy || archivedStats !== null || loadedProjectItems.size > 0
  const archivedProjectEntries = useMemo(
    () =>
      buildArchivedProjects(
        projects,
        byId,
        hostId,
        useLazyProjectData ? { archivedStats, loadedByProject: loadedProjectItems } : undefined,
      ),
    [projects, byId, hostId, useLazyProjectData, archivedStats, loadedProjectItems],
  )
  const entries = useMemo(
    () =>
      supportsLazy
        ? buildArchivedEntriesFromItems(
            lazyState.hostId === hostId ? lazyState.items : [],
            projects,
            hostId,
            noProjectLabel,
          )
        : buildArchivedEntries(legacyArchived, byId, projects, hostId, noProjectLabel),
    [
      supportsLazy,
      lazyState.hostId,
      lazyState.items,
      legacyArchived,
      byId,
      projects,
      hostId,
      noProjectLabel,
    ],
  )
  const entryById = useMemo(
    () => new Map(entries.map((entry) => [entry.summary.id, entry])),
    [entries],
  )
  const linkedBotRequestBySession = useMemo(() => {
    const grouped = new Map<string, BotRequest[]>()
    for (const req of Object.values(requestsById)) {
      if (!req.sessionId) continue
      const list = grouped.get(req.sessionId)
      if (list) list.push(req)
      else grouped.set(req.sessionId, [req])
    }
    const latest = new Map<string, BotRequest>()
    for (const [sid, list] of grouped) {
      const matched = findBotWorkRequest(list, sid)
      if (matched) latest.set(sid, matched)
    }
    return latest
  }, [requestsById])

  const canDeleteEntry = (entry: ArchivedEntry): boolean => {
    const linked = isBotWorkSession(entry.summary)
      ? (linkedBotRequestBySession.get(entry.summary.id) ?? null)
      : null
    return canUserDeleteBotWorkSession(entry.summary, linked)
  }

  const words = useMemo(() => queryWords(query), [query])
  const projectMenu = useMemo(
    () =>
      supportsLazy
        ? buildServerProjectFacets(
            lazyState.hostId === hostId ? lazyState.projectFacets : [],
            projects,
            noProjectLabel,
          )
        : projectFacets(entries, words, agentFilter),
    [
      supportsLazy,
      lazyState.hostId,
      lazyState.projectFacets,
      projects,
      noProjectLabel,
      entries,
      words,
      agentFilter,
      hostId,
    ],
  )
  const agentMenu = useMemo(
    () =>
      supportsLazy
        ? buildServerAgentFacets(lazyState.hostId === hostId ? lazyState.agentFacets : [], hostId)
        : agentFacets(entries, words, projectFilter),
    [supportsLazy, lazyState.hostId, lazyState.agentFacets, hostId, entries, words, projectFilter],
  )

  const activeProjectLabel = useMemo(() => {
    if (projectFilter === null) return null
    const fromMenu = projectMenu.options.find((opt) => opt.id === projectFilter)?.label
    if (fromMenu) return fromMenu
    const fromEntries = entries.find((e) => e.projectKey === projectFilter)?.projectLabel
    if (fromEntries) return fromEntries
    if (projectFilter === NO_PROJECT_KEY) return noProjectLabel
    return (
      projects.find((project) => project.path === projectFilter)?.name ??
      basename(hostPath(projectFilter))
    )
  }, [projectFilter, projectMenu.options, entries, noProjectLabel, projects])

  const activeAgentLabel = useMemo(() => {
    if (agentFilter === null) return null
    return (
      agentMenu.options.find((opt) => opt.agentId === agentFilter)?.label ??
      entries.find((e) => e.agentId === agentFilter)?.agentLabel ??
      agentName(agentFilter, hostId)
    )
  }, [agentFilter, agentMenu.options, entries, hostId])

  const filtered = useMemo(
    () =>
      supportsLazy ? entries : filterArchivedEntries(entries, words, projectFilter, agentFilter),
    [supportsLazy, entries, words, projectFilter, agentFilter],
  )
  const groups = useMemo(
    () => groupArchivedEntries(filtered, groupBy, now),
    [filtered, groupBy, now],
  )
  const groupOffsets = useMemo(() => {
    const offsets: number[] = []
    let acc = 0
    for (const group of groups) {
      offsets.push(acc)
      if (!(group.kind === 'project' && collapsed.has(group.id))) acc += group.entries.length
    }
    return offsets
  }, [groups, collapsed])
  const totalArchivedCount = supportsLazy
    ? lazyState.hostId === hostId && lazyState.loaded
      ? lazyState.totalArchived
      : (archivedStats?.topLevel ?? 0)
    : entries.length
  const filteredCount = supportsLazy
    ? lazyState.hostId === hostId && lazyState.loaded
      ? lazyState.total
      : filtered.length
    : filtered.length
  const totalProjects = useMemo(
    () =>
      supportsLazy ? projectMenu.options.length : new Set(entries.map((e) => e.projectKey)).size,
    [supportsLazy, projectMenu.options.length, entries],
  )

  // Keep selection narrowed to entries that still exist in the current host's archived list.
  const activeSelected = useMemo(() => {
    if (selected.size === 0) return selected
    const kept = new Set<string>()
    for (const id of selected) {
      if (entryById.has(id)) kept.add(id)
    }
    return kept
  }, [selected, entryById])

  const selecting = activeSelected.size > 0
  const hasFilters = words.length > 0 || projectFilter !== null || agentFilter !== null

  // Esc clears the multi-selection before it closes Settings.
  useEffect(() => {
    if (!selecting) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || popupOpen()) return
      const target = event.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return
      event.preventDefault()
      event.stopImmediatePropagation()
      setSelected(new Set())
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [selecting])

  const changeGroupBy = (next: ArchivedGroupBy) => {
    setGroupBy(next)
    saveArchivedGroupBy(next)
  }

  const handleProjectFilterChange = (next: string | null) => {
    clearArchivedFilter()
    setProjectFilter(next)
  }

  const clearFilters = () => {
    clearArchivedFilter()
    setQuery('')
    setProjectFilter(null)
    setAgentFilter(null)
  }

  const toggleSelect = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleGroupSelection = (group: ArchivedGroup) => {
    setSelected((prev) => {
      const next = new Set(prev)
      const allOn = group.entries.every((e) => next.has(e.summary.id))
      for (const e of group.entries) {
        if (allOn) next.delete(e.summary.id)
        else next.add(e.summary.id)
      }
      return next
    })
  }

  const toggleCollapse = (id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const restoreOne = async (entry: ArchivedEntry) => {
    try {
      await unarchiveSession(entry.summary.id)
      if (supportsLazy) {
        pruneLazyIds([entry.summary.id])
        void refreshArchivedStats(hostId)
      }
      toast(
        entry.parentTitle === null
          ? t('archived.restored', { project: entry.projectLabel })
          : t('archived.restoredUnder', { title: entry.parentTitle }),
      )
    } catch (error) {
      toast(errorMessage(error))
    }
  }

  const restoreSelected = async () => {
    const ids = [...activeSelected]
    if (ids.length === 0 || busyRestore) return
    setBusyRestore(true)
    const restoredIds: string[] = []
    const failed = new Set<string>()
    let firstError: string | null = null
    for (const id of ids) {
      try {
        await unarchiveSession(id)
        restoredIds.push(id)
      } catch (error) {
        failed.add(id)
        if (firstError === null) firstError = errorMessage(error)
      }
    }
    const done = restoredIds.length
    if (supportsLazy && done > 0) {
      pruneLazyIds(restoredIds)
      void refreshArchivedStats(hostId)
    }
    setBusyRestore(false)
    setSelected(failed)
    if (firstError !== null) {
      toast(
        done > 0
          ? t('archived.restoredSome', { done, total: ids.length, error: firstError })
          : firstError,
      )
    } else if (done === 1) {
      const entry = entryById.get(ids[0]!)
      if (entry) {
        toast(
          entry.parentTitle === null
            ? t('archived.restored', { project: entry.projectLabel })
            : t('archived.restoredUnder', { title: entry.parentTitle }),
        )
      }
    } else if (done > 1) {
      toast(t('archived.restoredCount', { count: done }))
    }
  }

  const openConversationsSearch = () => {
    const trimmed = query.trim()
    openSearch({
      scope: 'conversations',
      includeArchived: true,
      ...(trimmed ? { query: trimmed } : {}),
    })
  }

  const headingLabel = (group: ArchivedGroup): string => {
    if (group.kind === 'project') return group.projectLabel ?? noProjectLabel
    const bucket = group.bucket!
    switch (bucket.kind) {
      case 'today':
        return t('archived.date.today')
      case 'yesterday':
        return t('archived.date.yesterday')
      case 'earlierThisWeek':
        return t('archived.date.earlierThisWeek')
      case 'earlierThisMonth':
        return t('archived.date.earlierThisMonth')
      case 'month':
        return formatMonthHeading(bucket.year, bucket.month, bucket.currentYear)
    }
  }

  const toggleProjectExpand = (path: string) => {
    const collapsing = expandedProjects.has(path)
    setExpandedProjects((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
    if (collapsing && projectLoadErrors.has(path)) {
      setProjectLoadErrors((prev) => {
        if (!prev.has(path)) return prev
        const next = new Map(prev)
        next.delete(path)
        return next
      })
      setProjectSettledKeys((prev) => {
        if (!prev.has(path)) return prev
        const next = new Map(prev)
        next.delete(path)
        return next
      })
    }
  }

  const retryProjectLoad = (path: string) => {
    if (!supportsLazy || away) return
    setProjectLoadErrors((prev) => {
      if (!prev.has(path)) return prev
      const next = new Map(prev)
      next.delete(path)
      return next
    })
    setProjectRetryCounts((prev) => {
      const next = new Map(prev)
      next.set(path, (prev.get(path) ?? 0) + 1)
      return next
    })
  }

  const restoreProject = async (project: Project) => {
    try {
      await unarchiveProject(project.path)
      toast(t('archived.projectRestored', { name: project.name }))
    } catch (error) {
      toast(errorMessage(error))
    }
  }

  const hostItemsCount = sameHostLazy ? lazyState.items.length : 0
  const hostLoaded = sameHostLazy && lazyState.loaded
  const initialLoading =
    supportsLazy && !away && loadingPage && hostItemsCount === 0 && (!hostLoaded || retryingPage)
  const showSessionsSection = supportsLazy
    ? totalArchivedCount > 0 || hasFilters || initialLoading || loadError !== null
    : entries.length > 0 || hasFilters

  if (archivedProjectEntries.length === 0 && !showSessionsSection) {
    return <EmptyCard title={t('archived.emptyTitle')} hint={t('archived.emptyHint')} />
  }

  // Quick-select action for the floating bar: either the single group being picked from, or all
  // currently visible filtered entries.
  const selectedGroups = groups.filter((g) =>
    g.entries.some((e) => activeSelected.has(e.summary.id)),
  )
  const singleGroup = selectedGroups.length === 1 ? selectedGroups[0]! : null
  const singleGroupIncomplete =
    singleGroup !== null && singleGroup.entries.some((e) => !activeSelected.has(e.summary.id))
  const allVisibleSelected =
    filtered.length > 0 && filtered.every((e) => activeSelected.has(e.summary.id))

  return (
    <div className="k-ar">
      {archivedProjectEntries.length > 0 && (
        <section className="k-ar-proj-sec" aria-label={t('archived.projectsHeading')}>
          <div className="k-ar-gh">
            <h2 className="k-ar-gh__title">{t('archived.projectsHeading')}</h2>
            <span className="k-ar-gh__count k-num">{archivedProjectEntries.length}</span>
          </div>
          <div className="k-ar-proj-list">
            {archivedProjectEntries.map((entry) => {
              const path = entry.project.path
              const expanded = expandedProjects.has(path)
              const hasLoaded = loadedProjectItems.has(path)
              const retryCount = projectRetryCounts.get(path) ?? 0
              const desiredKey = `${hostKey}\0${statsVersion}\0${retryCount}`
              const settled = projectSettledKeys.get(path) === desiredKey
              const projectLoading =
                expanded &&
                ((supportsLazy && !away && !settled) ||
                  (connecting && !hasLoaded && archivedStatsEntry !== null))
              const projectRetrying = projectLoading && retryCount > 0
              const projectError =
                away && !hasLoaded && archivedStatsEntry !== null
                  ? t('common:errors.hostOffline')
                  : projectLoading
                    ? null
                    : (projectLoadErrors.get(path) ?? null)
              return (
                <ArchivedProjectCard
                  key={path}
                  entry={entry}
                  hostId={hostId}
                  now={now}
                  away={away}
                  expanded={expanded}
                  loaded={hasLoaded}
                  loading={projectLoading}
                  retrying={projectRetrying}
                  loadError={projectError}
                  onToggle={() => toggleProjectExpand(path)}
                  onRetry={() => retryProjectLoad(path)}
                  onOpenSession={openArchivedEntry}
                  onRestore={() => restoreProject(entry.project)}
                  onRemove={() => setRemovingProject({ project: entry.project, open: true })}
                />
              )
            })}
          </div>
        </section>
      )}

      {showSessionsSection && (
        <>
          {archivedProjectEntries.length > 0 && (
            <div className="k-ar-gh k-ar-sess-head">
              <h2 className="k-ar-gh__title">{t('archived.sessionsHeading')}</h2>
              <span className="k-ar-gh__count k-num">{totalArchivedCount}</span>
            </div>
          )}
          <div className="k-ar-tb">
            <label className={cn('k-ar-search', query.length > 0 && 'is-has')}>
              <Icon icon={Search01Icon} size={14} />
              <input
                ref={searchInputRef}
                type="text"
                value={query}
                autoComplete="off"
                spellCheck={false}
                placeholder={t('archived.searchPlaceholder')}
                aria-label={t('archived.searchPlaceholder')}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
                  event.stopPropagation()
                  if (query) setQuery('')
                  else event.currentTarget.blur()
                }}
              />
              {query && (
                <button
                  type="button"
                  className="k-ar-search__clear"
                  aria-label={t('page.clearSearch')}
                  onClick={() => {
                    setQuery('')
                    searchInputRef.current?.focus()
                  }}
                >
                  <Icon icon={Cancel01Icon} size={12} />
                </button>
              )}
            </label>

            <ProjectFilterMenu
              value={projectFilter}
              selectedLabel={activeProjectLabel}
              total={projectMenu.total}
              options={projectMenu.options}
              onChange={handleProjectFilterChange}
            />

            <AgentFilterMenu
              value={agentFilter}
              selectedLabel={activeAgentLabel}
              total={agentMenu.total}
              options={agentMenu.options}
              hostId={hostId}
              onChange={setAgentFilter}
            />

            <Segmented<ArchivedGroupBy>
              label={t('archived.groupBy')}
              value={groupBy}
              options={[
                { value: 'date', label: t('archived.byDate') },
                { value: 'project', label: t('archived.byProject') },
              ]}
              onChange={changeGroupBy}
            />
          </div>

          <div className="k-ar-count">
            {hasFilters ? (
              <>
                <span className="k-num">
                  {t('archived.filteredCount', {
                    shown: filteredCount,
                    total: totalArchivedCount,
                  })}
                </span>
                <span aria-hidden="true">·</span>
                <button type="button" className="k-ar-link" onClick={clearFilters}>
                  {t('archived.clearFilters')}
                </button>
              </>
            ) : groupBy === 'project' ? (
              <span className="k-num">
                {t('archived.countInProjects', {
                  sessions: t('archived.count', { count: totalArchivedCount }),
                  projects: t('archived.projectCount', { count: totalProjects }),
                })}
              </span>
            ) : (
              <span className="k-num">{t('archived.count', { count: totalArchivedCount })}</span>
            )}
          </div>

          {initialLoading ? (
            <div className="k-ar-empty">
              <LoadingDots />
            </div>
          ) : loadError !== null && filtered.length === 0 ? (
            <div className="k-ar-empty">
              <ControlError error={loadError} wrap />
              <div className="k-ar-empty__actions">
                <SetButton size="sm" onClick={retryLazy}>
                  {t('common:actions.retry')}
                </SetButton>
              </div>
            </div>
          ) : filtered.length === 0 ? (
            <div className="k-ar-empty">
              <div className="k-ar-empty__ico" aria-hidden="true">
                <Icon icon={Archive01Icon} size={20} />
              </div>
              <p className="k-ar-empty__title">{t('archived.noMatchTitle')}</p>
              <p className="k-ar-empty__sub">
                {noMatchDescription(t, query.trim(), activeProjectLabel, activeAgentLabel)}
              </p>
              <div className="k-ar-empty__actions">
                <SetButton size="sm" onClick={clearFilters}>
                  {t('archived.clearFilters')}
                </SetButton>
                <SetButton
                  size="sm"
                  variant="ghost"
                  iconRight={<Icon icon={ArrowRight01Icon} size={13} />}
                  onClick={openConversationsSearch}
                >
                  {t('archived.searchConversations')}
                </SetButton>
              </div>
            </div>
          ) : (
            <>
              <div className="k-ar-groups">
                {groups.map((group, groupIndex) => {
                  const title = headingLabel(group)
                  const startOffset = groupOffsets[groupIndex] ?? 0
                  const isCollapsed = group.kind === 'project' && collapsed.has(group.id)
                  const selectedInGroup = group.entries.filter((e) =>
                    activeSelected.has(e.summary.id),
                  ).length
                  const allInGroup = selectedInGroup === group.entries.length && selectedInGroup > 0
                  const someInGroup = selectedInGroup > 0 && selectedInGroup < group.entries.length

                  return (
                    <section key={group.id} aria-label={title} className="k-ar-group">
                      <div className={cn('k-ar-gh', selecting && 'is-selecting')}>
                        {selecting && (
                          <Checkbox
                            checked={allInGroup}
                            indeterminate={someInGroup}
                            aria-label={t('archived.selectGroup', { group: title })}
                            onCheckedChange={() => toggleGroupSelection(group)}
                          />
                        )}
                        {group.kind === 'project' ? (
                          <button
                            type="button"
                            className="k-ar-gh__toggle"
                            aria-expanded={!isCollapsed}
                            onClick={() => toggleCollapse(group.id)}
                          >
                            <span className="k-ar-gh__fold" aria-hidden="true">
                              <Icon
                                icon={isCollapsed ? ArrowRight01Icon : ArrowDown01Icon}
                                size={12}
                              />
                            </span>
                            <ProjectMark
                              icon={group.projectIcon}
                              size={14}
                              fallback="folder-glyph"
                            />
                            <span className="k-ar-gh__title">{title}</span>
                            <span className="k-ar-gh__count k-num">{group.entries.length}</span>
                          </button>
                        ) : (
                          <>
                            <h2 className="k-ar-gh__title">{title}</h2>
                            <span className="k-ar-gh__count k-num">{group.entries.length}</span>
                          </>
                        )}
                      </div>

                      {!isCollapsed && (
                        <div className="k-ar-rows">
                          {group.entries.map((entry, idx) => (
                            <ArchivedRow
                              key={entry.summary.id}
                              entry={entry}
                              mode={groupBy}
                              bucket={group.bucket}
                              query={query}
                              hostId={hostId}
                              now={now}
                              eager={startOffset + idx < ARCHIVED_EAGER}
                              selecting={selecting}
                              checked={activeSelected.has(entry.summary.id)}
                              onToggle={() => toggleSelect(entry.summary.id)}
                              onOpen={() =>
                                openArchivedEntry(entry.summary, entry.subSessionCount > 0)
                              }
                              onRestore={() => void restoreOne(entry)}
                              deletable={canDeleteEntry(entry)}
                              onDelete={() => {
                                if (!canDeleteEntry(entry)) {
                                  toast(t('archived.deleteBotWorkRunning'))
                                  return
                                }
                                setDeleteDialog({ entries: [entry], skippedRunning: 0 })
                              }}
                            />
                          ))}
                        </div>
                      )}
                    </section>
                  )
                })}
              </div>

              {supportsLazy &&
                (canPaginate || loadingMore || retryingPage || loadError !== null) && (
                  <div ref={loadMoreRef} className="k-ar-conv-hint">
                    {loadingMore || retryingPage ? (
                      <LoadingDots />
                    ) : loadError !== null ? (
                      <>
                        <ControlError error={loadError} />
                        <SetButton size="sm" onClick={retryLazy}>
                          {t('common:actions.retry')}
                        </SetButton>
                      </>
                    ) : null}
                  </div>
                )}

              {words.length > 0 && (
                <div className="k-ar-conv-hint">
                  <span>{t('archived.searchConversationsPrompt')}</span>
                  <button type="button" className="k-ar-link" onClick={openConversationsSearch}>
                    {t('archived.searchConversations')}
                    <Icon icon={ArrowRight01Icon} size={12} />
                  </button>
                </div>
              )}
            </>
          )}
        </>
      )}

      {selecting && (
        <div className="k-ar-selbar" role="region" aria-label={t('archived.selectionBar')}>
          <span className="k-ar-selbar__n k-num">
            {t('archived.selectedCount', { count: activeSelected.size })}
          </span>
          {singleGroupIncomplete && singleGroup ? (
            <button
              type="button"
              className="k-ar-link k-ar-selbar__all"
              onClick={() => toggleGroupSelection(singleGroup)}
            >
              {t('archived.selectAllInGroup', {
                count: singleGroup.entries.length,
                group: headingLabel(singleGroup),
              })}
            </button>
          ) : (
            !allVisibleSelected &&
            filtered.length > activeSelected.size && (
              <button
                type="button"
                className="k-ar-link k-ar-selbar__all"
                onClick={() => setSelected(new Set(filtered.map((e) => e.summary.id)))}
              >
                {t('archived.selectAll', { count: filtered.length })}
              </button>
            )
          )}
          <span className="k-ar-selbar__sep" aria-hidden="true" />
          <SetButton
            size="sm"
            loading={busyRestore}
            icon={<Icon icon={Undo02Icon} size={14} />}
            onClick={() => void restoreSelected()}
          >
            {t('archived.restore')}
          </SetButton>
          <SetButton
            size="sm"
            variant="secondary"
            className="k-ar-selbar__del"
            icon={<Icon icon={Delete02Icon} size={14} />}
            disabled={busyRestore}
            onClick={() => {
              const items = [...activeSelected]
                .map((id) => entryById.get(id))
                .filter((e): e is ArchivedEntry => !!e)
              if (items.length === 0) return
              const deletableItems = items.filter(canDeleteEntry)
              const skippedRunning = items.length - deletableItems.length
              if (deletableItems.length === 0) {
                toast(t('archived.deleteBotWorkRunning'))
                return
              }
              setDeleteDialog({ entries: deletableItems, skippedRunning })
            }}
          >
            {t('archived.delete')}
          </SetButton>
          <IconAction
            label={t('archived.clearSelection')}
            icon={Cancel01Icon}
            onClick={() => setSelected(new Set())}
          />
        </div>
      )}

      <DeleteArchivedDialog
        targets={deleteDialog?.entries ?? null}
        skippedRunning={deleteDialog?.skippedRunning ?? 0}
        hostId={hostId}
        onOpenChange={(open) => {
          if (!open) setDeleteDialog(null)
        }}
        onDeleted={(removedIds) => {
          if (supportsLazy) {
            pruneLazyIds(removedIds)
            void refreshArchivedStats(hostId)
          }
          setSelected((prev) => {
            if (prev.size === 0) return prev
            const next = new Set(prev)
            for (const id of removedIds) next.delete(id)
            return next
          })
        }}
      />

      {removingProject && (
        <RemoveProjectDialog
          project={removingProject.project}
          open={removingProject.open}
          onOpenChange={(open) => setRemovingProject({ ...removingProject, open })}
        />
      )}
    </div>
  )
}

function ArchivedProjectCard({
  entry,
  hostId,
  now,
  away,
  expanded,
  loaded,
  loading,
  retrying,
  loadError,
  onToggle,
  onRetry,
  onOpenSession,
  onRestore,
  onRemove,
}: {
  entry: ArchivedProjectEntry
  hostId: string | null
  now: number
  away: boolean
  expanded: boolean
  loaded: boolean
  loading: boolean
  retrying: boolean
  loadError: string | null
  onToggle: () => void
  onRetry: () => void
  onOpenSession: (summary: SessionSummary, hasSubSessions: boolean) => void
  onRestore: () => Promise<void>
  onRemove: () => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  const [restoring, setRestoring] = useState(false)
  const { project, sessions } = entry
  const folderTitle = entry.folders.map(hostPath).join('\n')

  const handleRestore = async () => {
    if (restoring || away) return
    setRestoring(true)
    try {
      await onRestore()
    } finally {
      setRestoring(false)
    }
  }

  return (
    <div className="k-ar-proj" data-archived-project={project.path}>
      <div className="k-ar-proj__head">
        <button
          type="button"
          className="k-ar-proj__toggle"
          aria-expanded={expanded}
          aria-label={t(expanded ? 'archived.collapseProject' : 'archived.expandProject', {
            name: project.name,
          })}
          onClick={onToggle}
        >
          <span className="k-ar-gh__fold" aria-hidden="true">
            <Icon icon={expanded ? ArrowDown01Icon : ArrowRight01Icon} size={12} />
          </span>
          <ProjectMark icon={project.icon} size={16} fallback="folder-glyph" />
          <span className="k-ar-proj__meta">
            <span className="k-ar-proj__name-line">
              <span className="k-ar-proj__name">{project.name}</span>
              {project.missing && <span className="k-ar-kids">{t('archived.projectMissing')}</span>}
            </span>
            <span className="k-ar-proj__path" title={folderTitle}>
              {hostPath(project.path)}
            </span>
          </span>
          <span className="k-ar-kids k-num">
            {t('archived.count', { count: entry.sessionCount })}
          </span>
        </button>

        <span
          className="k-ar-when k-num"
          title={t('archived.projectArchivedAt', { when: fullTime(entry.archivedAt) })}
        >
          {mediumAgo(entry.archivedAt, now)}
        </span>

        <span className="k-ar-proj__acts">
          <SetButton
            size="sm"
            disabled={away}
            loading={restoring}
            icon={<Icon icon={Undo02Icon} size={13} />}
            onClick={() => void handleRestore()}
          >
            {t('archived.restoreProject')}
          </SetButton>
          <IconAction
            label={t('archived.removeProject')}
            icon={FolderMinusIcon}
            danger
            disabled={away}
            onClick={onRemove}
          />
        </span>
      </div>

      {expanded && (
        <div className="k-ar-proj__sessions">
          {sessions.length > 0 ? (
            <>
              {sessions.map((item) => (
                <div
                  key={item.summary.id}
                  className="k-ar-row"
                  data-archived-project-session={item.summary.id}
                >
                  <button
                    type="button"
                    className="k-ar-hit"
                    aria-label={t('archived.openRow', { title: item.title })}
                    onClick={() => onOpenSession(item.summary, item.subSessionCount > 0)}
                  />
                  <span className="k-ar-lead">
                    <AgentMark agent={item.agentId} size={16} hostId={hostId} />
                  </span>
                  <span className="k-ar-title" title={item.title}>
                    {item.title}
                  </span>
                  {item.summary.bot && <ArchivedBotBadge bot={item.summary.bot} />}
                  {item.subSessionCount > 0 && (
                    <span className="k-ar-kids">
                      <Icon icon={ArrowRight01Icon} size={11} />
                      {t('archived.subSessions', { count: item.subSessionCount })}
                    </span>
                  )}
                  {item.sessionArchived && (
                    <span className="k-ar-kids">{t('archived.projectSessionArchived')}</span>
                  )}
                  <span className="k-ar-sp" />
                  {item.branch !== null && (
                    <span className="k-ar-br" title={item.branch}>
                      <Icon icon={GitBranchIcon} size={12} />
                      <span className="k-ar-br__t">{item.branch}</span>
                    </span>
                  )}
                  <span className="k-ar-when k-num" title={fullTime(item.updatedAt)}>
                    {mediumAgo(item.updatedAt, now)}
                  </span>
                </div>
              ))}
              {loading && (!loaded || retrying) ? (
                <div className="k-ar-proj__empty">
                  <LoadingDots />
                </div>
              ) : loadError !== null ? (
                <div className="k-ar-proj__empty">
                  <ControlError error={loadError} wrap />
                  {!away && (
                    <SetButton size="sm" onClick={onRetry}>
                      {t('common:actions.retry')}
                    </SetButton>
                  )}
                </div>
              ) : null}
            </>
          ) : loading ? (
            <div className="k-ar-proj__empty">
              <LoadingDots />
            </div>
          ) : loadError !== null ? (
            <div className="k-ar-proj__empty">
              <ControlError error={loadError} wrap />
              {!away && (
                <SetButton size="sm" onClick={onRetry}>
                  {t('common:actions.retry')}
                </SetButton>
              )}
            </div>
          ) : (
            <div className="k-ar-proj__empty">{t('archived.projectNoSessions')}</div>
          )}
        </div>
      )}
    </div>
  )
}

function noMatchDescription(
  t: ReturnType<typeof useTranslation<'settings'>>['t'],
  query: string,
  project: string | null,
  agent: string | null,
): string {
  if (query && project && agent) {
    return t('archived.noMatchQueryProjectAgent', { query, project, agent })
  }
  if (query && project) return t('archived.noMatchQueryProject', { query, project })
  if (query && agent) return t('archived.noMatchQueryAgent', { query, agent })
  if (query) return t('archived.noMatchQuery', { query })
  if (project && agent) return t('archived.noMatchProjectAgent', { project, agent })
  return t('archived.noMatchGeneric')
}

const ARCHIVED_FILTER_GLIDE: GlideFillOptions = {
  resolve: (target) => {
    const row = target.closest('.k-ar-mi')
    if (row) return row.matches(':disabled') ? null : row
    if (target.closest('.k-ar-pop__empty')) return null
    return undefined
  },
  followFocus: true,
}

function attachArchivedFilterGlide(el: HTMLDivElement | null): (() => void) | void {
  if (!el || !supportsFineHover()) return
  return attachGlideFill(el, ARCHIVED_FILTER_GLIDE)
}

function ProjectFilterMenu({
  value,
  selectedLabel,
  total,
  options,
  onChange,
}: {
  value: string | null
  selectedLabel: string | null
  total: number
  options: readonly FacetOption[]
  onChange: (next: string | null) => void
}) {
  const { t } = useTranslation('settings')
  const [open, setOpen] = useState(false)
  const [find, setFind] = useState('')
  const needle = find.trim().toLowerCase()
  const shown = needle ? options.filter((o) => o.label.toLowerCase().includes(needle)) : options

  const pick = (next: string | null) => {
    onChange(next)
    setOpen(false)
    setFind('')
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) setFind('')
      }}
    >
      <PopoverTrigger
        render={
          <button
            type="button"
            className={cn('k-ar-fb', value !== null && 'is-set')}
            aria-label={t('archived.filterProject')}
          />
        }
      >
        <span className="k-ar-fb__label">
          {t('archived.project')}
          {selectedLabel !== null && (
            <>
              {': '}
              <span className="k-ar-fb__val">{selectedLabel}</span>
            </>
          )}
        </span>
        <Icon icon={ArrowDown01Icon} size={12} />
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={6} className="k-ar-pop">
        {options.length > 1 && (
          <label className="k-ar-pop__search">
            <Icon icon={Search01Icon} size={14} />
            <input
              type="text"
              value={find}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              placeholder={t('archived.findProject')}
              aria-label={t('archived.findProject')}
              onChange={(e) => setFind(e.target.value)}
            />
          </label>
        )}
        <div
          ref={attachArchivedFilterGlide}
          className="k-ar-pop__list"
          role="listbox"
          aria-label={t('archived.filterProject')}
        >
          {needle === '' && (
            <>
              <button
                type="button"
                role="option"
                aria-selected={value === null}
                className={cn('k-ar-mi', value === null && 'is-on')}
                onClick={() => pick(null)}
              >
                <span className="k-ar-mi__ck">
                  {value === null && <Icon icon={Tick02Icon} size={14} />}
                </span>
                <span className="k-ar-mi__t">{t('archived.allProjects')}</span>
                <span className="k-ar-mi__k k-num">{total}</span>
              </button>
              {options.length > 0 && <div className="k-ar-pop__div" />}
            </>
          )}
          {shown.map((opt) => (
            <button
              key={opt.id}
              type="button"
              role="option"
              aria-selected={value === opt.id}
              className={cn('k-ar-mi', value === opt.id && 'is-on')}
              onClick={() => pick(opt.id)}
            >
              <span className="k-ar-mi__ck">
                {value === opt.id && <Icon icon={Tick02Icon} size={14} />}
              </span>
              <span className="k-ar-mi__ico" aria-hidden="true">
                <ProjectMark icon={opt.icon} size={14} fallback="folder-glyph" />
              </span>
              <span className="k-ar-mi__t">{opt.label}</span>
              <span className="k-ar-mi__k k-num">{opt.count}</span>
            </button>
          ))}
          {shown.length === 0 && (
            <div className="k-ar-pop__empty">{t('archived.noProjectMatch')}</div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}

function AgentFilterMenu({
  value,
  selectedLabel,
  total,
  options,
  hostId,
  onChange,
}: {
  value: AgentId | null
  selectedLabel: string | null
  total: number
  options: readonly (FacetOption & { agentId: AgentId })[]
  hostId: string | null
  onChange: (next: AgentId | null) => void
}) {
  const { t } = useTranslation('settings')
  const [open, setOpen] = useState(false)

  const pick = (next: AgentId | null) => {
    onChange(next)
    setOpen(false)
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            className={cn('k-ar-fb', value !== null && 'is-set')}
            aria-label={t('archived.filterAgent')}
          />
        }
      >
        <span className="k-ar-fb__label">
          {t('archived.agent')}
          {selectedLabel !== null && (
            <>
              {': '}
              <span className="k-ar-fb__val">{selectedLabel}</span>
            </>
          )}
        </span>
        <Icon icon={ArrowDown01Icon} size={12} />
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={6} className="k-ar-pop">
        <div
          ref={attachArchivedFilterGlide}
          className="k-ar-pop__list"
          role="listbox"
          aria-label={t('archived.filterAgent')}
        >
          <button
            type="button"
            role="option"
            aria-selected={value === null}
            className={cn('k-ar-mi', value === null && 'is-on')}
            onClick={() => pick(null)}
          >
            <span className="k-ar-mi__ck">
              {value === null && <Icon icon={Tick02Icon} size={14} />}
            </span>
            <span className="k-ar-mi__t">{t('archived.allAgents')}</span>
            <span className="k-ar-mi__k k-num">{total}</span>
          </button>
          {options.length > 0 && <div className="k-ar-pop__div" />}
          {options.map((opt) => (
            <button
              key={opt.id}
              type="button"
              role="option"
              aria-selected={value === opt.agentId}
              className={cn('k-ar-mi', value === opt.agentId && 'is-on')}
              onClick={() => pick(opt.agentId)}
            >
              <span className="k-ar-mi__ck">
                {value === opt.agentId && <Icon icon={Tick02Icon} size={14} />}
              </span>
              <span className="k-ar-mi__ico" aria-hidden="true">
                <AgentMark agent={opt.agentId} size={15} hostId={hostId} />
              </span>
              <span className="k-ar-mi__t">{opt.label}</span>
              <span className="k-ar-mi__k k-num">{opt.count}</span>
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  )
}

function ArchivedRow({
  entry,
  mode,
  bucket,
  query,
  hostId,
  now,
  eager,
  selecting,
  checked,
  onToggle,
  onOpen,
  onRestore,
  deletable,
  onDelete,
}: {
  entry: ArchivedEntry
  mode: ArchivedGroupBy
  bucket: ArchivedDateBucket | undefined
  query: string
  hostId: string | null
  now: number
  eager: boolean
  selecting: boolean
  checked: boolean
  onToggle: () => void
  onOpen: () => void
  onRestore: () => void
  deletable: boolean
  onDelete: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const near = useNearView(ref, !eager, '.kettu-settings__page')
  const [idle, setIdle] = useState(false)
  useEffect(() => (eager ? undefined : drawWhenIdle(() => setIdle(true))), [eager])

  if (eager || near || idle || selecting || checked) {
    return (
      <FullArchivedRow
        entry={entry}
        mode={mode}
        bucket={bucket}
        query={query}
        hostId={hostId}
        now={now}
        selecting={selecting}
        checked={checked}
        onToggle={onToggle}
        onOpen={onOpen}
        onRestore={onRestore}
        deletable={deletable}
        onDelete={onDelete}
      />
    )
  }

  const when = formatArchivedWhen(entry.archivedAt, mode, bucket, now)
  return (
    <div ref={ref} className="k-ar-row">
      <span className="k-ar-lead">
        <AgentMark agent={entry.agentId} size={16} hostId={hostId} />
      </span>
      <span className="k-ar-title">{entry.title}</span>
      <span className="k-ar-sp" />
      {mode === 'date' && <span className="k-ar-pj">{entry.projectLabel}</span>}
      <span className="k-ar-when k-num">{when}</span>
    </div>
  )
}

function FullArchivedRow({
  entry,
  mode,
  bucket,
  query,
  hostId,
  now,
  selecting,
  checked,
  onToggle,
  onOpen,
  onRestore,
  deletable,
  onDelete,
}: {
  entry: ArchivedEntry
  mode: ArchivedGroupBy
  bucket: ArchivedDateBucket | undefined
  query: string
  hostId: string | null
  now: number
  selecting: boolean
  checked: boolean
  onToggle: () => void
  onOpen: () => void
  onRestore: () => void
  deletable: boolean
  onDelete: () => void
}) {
  const { t } = useTranslation('settings')
  const [restoring, setRestoring] = useState(false)
  const when = formatArchivedWhen(entry.archivedAt, mode, bucket, now)

  const handleRestore = async () => {
    if (restoring) return
    setRestoring(true)
    try {
      await onRestore()
    } finally {
      setRestoring(false)
    }
  }

  return (
    <div
      className={cn('k-ar-row', selecting && 'is-selecting', checked && 'is-sel')}
      data-archived-row={entry.summary.id}
    >
      {/* Full-row hit target behind interactive controls so clicks open the session read-only (or
          toggle selection while multi-selecting) without nesting interactive elements. */}
      <button
        type="button"
        className="k-ar-hit"
        aria-label={
          selecting
            ? t('archived.toggleRow', { title: entry.title })
            : t('archived.openRow', { title: entry.title })
        }
        onClick={selecting ? onToggle : onOpen}
      />

      <span className="k-ar-lead">
        <span className="k-ar-lead__mark" aria-hidden="true">
          <AgentMark agent={entry.agentId} size={16} hostId={hostId} />
        </span>
        <span className="k-ar-lead__cbx">
          <Checkbox
            checked={checked}
            aria-label={t('archived.selectRow', { title: entry.title })}
            onCheckedChange={onToggle}
          />
        </span>
      </span>

      <span className="k-ar-title" title={entry.title}>
        <Highlight text={entry.title} query={query} />
      </span>

      {entry.summary.bot && <ArchivedBotBadge bot={entry.summary.bot} />}

      {entry.parentTitle !== null && (
        <span className="k-ar-sub" title={t('archived.parent', { title: entry.parentTitle })}>
          <Icon icon={ArrowMoveDownRightIcon} size={12} />
          <span className="k-ar-sub__t">
            <Highlight text={entry.parentTitle} query={query} />
          </span>
        </span>
      )}

      {entry.subSessionCount > 0 && (
        <span className="k-ar-kids">
          <Icon icon={ArrowRight01Icon} size={11} />
          {t('archived.subSessions', { count: entry.subSessionCount })}
        </span>
      )}

      <span className="k-ar-sp" />

      {entry.branch !== null && (
        <span className="k-ar-br" title={entry.branch}>
          <Icon icon={GitBranchIcon} size={12} />
          <span className="k-ar-br__t">
            <Highlight text={entry.branch} query={query} />
          </span>
        </span>
      )}

      {mode === 'date' && (
        <span className="k-ar-pj" title={entry.projectLabel}>
          <Highlight text={entry.projectLabel} query={query} />
        </span>
      )}

      <span className="k-ar-when k-num" title={fullTime(entry.archivedAt)}>
        {when}
      </span>

      {!selecting && (
        <span className="k-ar-acts">
          <SetButton
            size="sm"
            loading={restoring}
            icon={<Icon icon={Undo02Icon} size={13} />}
            onClick={() => void handleRestore()}
          >
            {t('archived.restore')}
          </SetButton>
          <IconAction
            label={deletable ? t('archived.delete') : t('archived.deleteBotWorkRunning')}
            icon={Delete02Icon}
            danger
            disabled={!deletable}
            onClick={onDelete}
          />
        </span>
      )}
    </div>
  )
}

function ArchivedBotBadge({ bot }: { bot: NonNullable<ArchivedEntry['summary']['bot']> }) {
  const { t } = useTranslation('bots')
  const live = useBotsStore((s) => s.byId[bot.botId])
  const name = live?.name ?? bot.botName ?? (bot.botHandle ? `@${bot.botHandle}` : 'Bot')
  const label = bot.role === 'main' ? `${name} · ${t('sourceShort.main')}` : name
  return (
    <span
      className="k-ar-kids inline-flex items-center gap-1"
      title={bot.botHandle ? `@${bot.botHandle}` : name}
    >
      {live && <BotAvatar avatar={live.avatar} name={live.name} botId={live.id} size={14} />}
      <span>{label}</span>
    </span>
  )
}

function resolveBotName(
  bot: NonNullable<ArchivedEntry['summary']['bot']>,
  live: BotView | undefined,
): string {
  return live?.name ?? bot.botName ?? (bot.botHandle ? `@${bot.botHandle}` : 'Bot')
}

function DeleteArchivedDialog({
  targets,
  skippedRunning,
  hostId,
  onOpenChange,
  onDeleted,
}: {
  targets: ArchivedEntry[] | null
  skippedRunning: number
  hostId: string | null
  onOpenChange: (open: boolean) => void
  onDeleted: (removedIds: string[]) => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  const botsById = useBotsStore((s) => s.byId)
  // Keep the last targets while the dialog animates out so its title and list do not flash empty.
  const [shown, setShown] = useState<ArchivedEntry[]>([])
  const [shownSkipped, setShownSkipped] = useState(0)
  if (targets !== null && (targets !== shown || skippedRunning !== shownSkipped)) {
    setShown(targets)
    setShownSkipped(skippedRunning)
  }
  const open = targets !== null
  const several = shown.length > 1
  const subTotal = shown.reduce((sum, e) => sum + e.subSessionCount, 0)
  const first = shown[0]

  const botWorkEntries = useMemo(
    () => shown.filter((entry) => isBotWorkSession(entry.summary)),
    [shown],
  )
  const owningBots = useMemo(() => {
    const out: { botId: string; name: string; live: BotView | undefined }[] = []
    const seen = new Set<string>()
    for (const entry of botWorkEntries) {
      const bot = entry.summary.bot
      if (!bot) continue
      const key = bot.botId || bot.botHandle || bot.botName || 'bot'
      if (seen.has(key)) continue
      seen.add(key)
      const live = bot.botId ? botsById[bot.botId] : undefined
      out.push({ botId: bot.botId, name: resolveBotName(bot, live), live })
    }
    return out
  }, [botWorkEntries, botsById])
  const liveOwningBots = owningBots.filter(
    (item): item is { botId: string; name: string; live: BotView } => Boolean(item.live),
  )

  const singleBotWork = !several && first !== null && isBotWorkSession(first.summary)
  const singleBotName = owningBots[0]?.name ?? 'Bot'

  const description = (() => {
    if (several) {
      if (botWorkEntries.length === 0) return t('archived.deleteManyBody')
      if (botWorkEntries.length === shown.length && owningBots.length === 1) {
        return t('archived.deleteManyBotWorkSingleBotBody', { bot: owningBots[0]!.name })
      }
      const botsText = owningBots.map((item) => item.name).join(t('archived.botOwnerListSep'))
      return t('archived.deleteManyBotWorkMixedBody', {
        count: botWorkEntries.length,
        bots: botsText,
      })
    }
    if (singleBotWork) {
      return t('archived.deleteOneBotWorkBody', { bot: singleBotName })
    }
    return subTotal > 0
      ? t('archived.deleteOneBodyWithSubs', { count: subTotal })
      : t('archived.deleteOneBody')
  })()

  const openBotWorkRecord = (botId: string) => {
    onOpenChange(false)
    openBot(botId)
    setBotRecord(botId, true)
  }

  const confirmDelete = async () => {
    const list = shown
    onOpenChange(false)
    if (list.length === 0) return
    await offerWorktreeRemoval(
      list.map((e) => e.summary),
      'deleting',
    )
    const removed: string[] = []
    const crossHostRequestCleanup = new Map<string, string[]>()
    let firstError: string | null = null
    for (const entry of list) {
      try {
        await deleteSession(entry.summary.id)
        removed.push(entry.summary.id)
        // Same-host sessions sync Bot work records atomically on the backend; for cross-host
        // Bot work sessions whose owning Bot lives on another host, clean matching ended records.
        const botId = entry.summary.bot?.botId
        if (botId && isBotWorkSession(entry.summary)) {
          const botsState = useBotsStore.getState()
          const home = botsState.homes[botId] ?? null
          if (home !== hostId) {
            const matchedIds = Object.values(botsState.requestsById)
              .filter(
                (req) =>
                  req.botId === botId &&
                  req.sessionId === entry.summary.id &&
                  (canDeleteBotRequest(req) || Boolean(req.supersededBy)),
              )
              .map((req) => req.id)
            if (matchedIds.length > 0) {
              const bucket = crossHostRequestCleanup.get(botId)
              if (bucket) bucket.push(...matchedIds)
              else crossHostRequestCleanup.set(botId, matchedIds)
            }
          }
        }
      } catch (error) {
        if (firstError === null) firstError = errorMessage(error)
      }
    }
    if (crossHostRequestCleanup.size > 0) {
      const { deleteRequests } = useBotsStore.getState()
      for (const [botId, ids] of crossHostRequestCleanup) {
        await deleteRequests(botId, ids).catch(() => {})
      }
    }
    if (removed.length > 0) onDeleted(removed)
    if (firstError !== null) {
      toast(
        removed.length > 0
          ? t('archived.deletedSome', {
              done: removed.length,
              total: list.length,
              error: firstError,
            })
          : firstError,
      )
    } else if (list.length === 1) {
      toast(t('archived.deleted'))
    } else {
      toast(t('archived.deletedCount', { count: removed.length }))
    }
  }

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {several
              ? t('archived.deleteManyTitle', { count: shown.length })
              : t('archived.deleteOneTitle', { title: first?.title ?? '' })}
          </AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        {singleBotWork && (
          <DialogLedger
            rows={[
              {
                label: t('common:dialog.goes'),
                tone: 'gone',
                items: [
                  t('archived.deleteOneBotWorkGoesChat'),
                  ...(subTotal > 0
                    ? [t('archived.deleteOneBotWorkGoesSubs', { count: subTotal })]
                    : []),
                  t('archived.deleteOneBotWorkGoesRecord', { bot: singleBotName }),
                ],
              },
            ]}
          />
        )}
        {several && (
          <div
            className="k-ar-dlg-list"
            data-scrollable={shown.length > DELETE_LIST_CAP || undefined}
          >
            {shown.map((entry) => {
              const botOwner =
                isBotWorkSession(entry.summary) && entry.summary.bot
                  ? resolveBotName(
                      entry.summary.bot,
                      entry.summary.bot.botId ? botsById[entry.summary.bot.botId] : undefined,
                    )
                  : null
              return (
                <div key={entry.summary.id} className="k-ar-dlg-row">
                  <AgentMark agent={entry.agentId} size={15} hostId={hostId} />
                  <span className="k-ar-dlg-row__t" title={entry.title}>
                    {entry.title}
                  </span>
                  {botOwner && (
                    <span className="k-ar-dlg-row__subs" title={botOwner}>
                      {botOwner}
                    </span>
                  )}
                  {entry.subSessionCount > 0 && (
                    <span className="k-ar-dlg-row__subs k-num">
                      {t('archived.subSessions', { count: entry.subSessionCount })}
                    </span>
                  )}
                </div>
              )
            })}
          </div>
        )}
        {shownSkipped > 0 && (
          <DialogNote tone="info">
            {t('archived.deleteBotWorkRunningSkipped', { count: shownSkipped })}
          </DialogNote>
        )}
        {liveOwningBots.length > 0 && (
          <div className="k-ar-dlg-bots">
            {liveOwningBots.map((item) => (
              <button
                key={item.botId}
                type="button"
                className="k-ar-dlg-bot"
                aria-label={t('archived.openBotRecordAria', { bot: item.name })}
                onClick={() => openBotWorkRecord(item.botId)}
              >
                <BotAvatar
                  avatar={item.live.avatar}
                  name={item.live.name}
                  botId={item.live.id}
                  size={20}
                />
                <span className="k-ar-dlg-bot__name" title={item.name}>
                  {item.name}
                </span>
                <span className="k-ar-dlg-bot__go">
                  {t('archived.openBotRecord')}
                  <Icon icon={ArrowRight01Icon} size={13} />
                </span>
              </button>
            ))}
          </div>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => void confirmDelete()}>
            {several
              ? t('archived.deleteManyConfirm', { count: shown.length })
              : t('archived.deleteOneConfirm')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
