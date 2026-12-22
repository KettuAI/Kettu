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
import type { Project, SessionSummary } from '@shared/agent-host'
import {
  createArchivedActionGuard,
  createConfirmOnceGuard,
  createKeyedSingleFlight,
  resolveArchivedBotName,
  resolveDeleteArchivedDialogState,
  runArchivedRestore,
  type ArchivedAsyncAction,
} from '@shared/archived-actions'
import {
  reconcileArchivedSectionFilter,
  resolveInitialArchivedFilter,
} from '@shared/archived-filter'
import {
  buildArchivedProjectDesiredKey,
  createArchivedProjectPagination,
  type ArchivedProjectLoadedState,
} from '@shared/archived-project-pages'
import { archivedTasks } from '@shared/archived-tasks'
import {
  canDeleteBotRequest,
  canUserDeleteBotWorkSession,
  findBotWorkRequest,
  isBotWorkSession,
  type BotRequest,
} from '@shared/bots'
import type { AgentId } from '@shared/thread'
import type { TaskSummary } from '@shared/workflow'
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
import { setTaskArchived } from '@renderer/features/tasks/actions'
import { TaskRing } from '@renderer/features/tasks/task-ring'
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
import { archivedProjects, findProjectForPath, useProjectsStore } from '@renderer/stores/projects'
import {
  archivedSessions,
  projectGroupSummaries,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import {
  clearArchivedFilter,
  openBot,
  openSearch,
  openSession,
  openTask,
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
import { attachArchivedBotsGlide, attachArchivedGlide } from './settings-glide'

/** Rows drawn in full on first paint; the rest upgrade as they near the viewport or when idle. */
const ARCHIVED_EAGER = 30
const IDLE_BATCH = 30
const IDLE_WAIT_MS = 50
/** Maximum rows shown inside the bulk delete list before it scrolls. */
const DELETE_LIST_CAP = 8
/** Page size for cursor-paginated `sessions.listArchived` calls on capable hosts. */
const ARCHIVED_PAGE_SIZE = 50
/** Debounce delay before issuing a server-side search query on capable hosts. */
const ARCHIVED_QUERY_DEBOUNCE_MS = 150
const EMPTY_LOADED_PROJECTS: ReadonlyMap<string, ArchivedProjectLoadedState> = new Map()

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
  const [bulkRestoreAction] = useState(createArchivedActionGuard)
  const busyRestore = useSyncExternalStore(bulkRestoreAction.subscribe, bulkRestoreAction.isPending)
  const [sessionUnarchiveFlight] = useState(() => createKeyedSingleFlight<string>())
  const [sessionRestoreFlight] = useState(() => createKeyedSingleFlight<string>())
  const [projectRestoreFlight] = useState(() => createKeyedSingleFlight<string>())
  const [taskRestoreFlight] = useState(() => createKeyedSingleFlight<string>())
  const [lazyPagination] = useState(() => createLazyArchivedPagination(hostId))
  const lazyState = useSyncExternalStore(lazyPagination.subscribe, lazyPagination.getState)
  const [projectPagination] = useState(() =>
    createArchivedProjectPagination({
      initialHostId: hostId,
      fetchPage: (targetHostId, params) => hostAt(targetHostId, 'sessions.listArchived', params),
      formatError: errorMessage,
    }),
  )
  const projectState = useSyncExternalStore(projectPagination.subscribe, projectPagination.getState)
  const sameHostProjects = projectState.hostId === hostId
  const loadedProjectStates = sameHostProjects
    ? projectState.loadedByProject
    : EMPTY_LOADED_PROJECTS

  const archivedProjectList = useMemo(() => archivedProjects(projects, hostId), [projects, hostId])
  const taskList = useTasksStore(useShallow((s) => archivedTasks(s.summaries, s.hosts, hostId)))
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
      for (const state of loadedProjectStates.values()) {
        for (const item of state.items) {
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
    projectPagination.sync({
      hostId,
      hostKey,
      supportsLazy,
      away,
      statsVersion,
      expandedProjects,
    })
  }, [projectPagination, hostId, hostKey, supportsLazy, away, statsVersion, expandedProjects])

  useEffect(() => {
    return () => {
      projectPagination.cancel()
    }
  }, [projectPagination])

  const pruneLazyIds = useCallback(
    (removedIds: readonly string[]) => {
      if (removedIds.length === 0) return
      lazyPagination.pruneIds(removedIds)
      projectPagination.pruneIds(removedIds)
    },
    [lazyPagination, projectPagination],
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

  const useLazyProjectData = supportsLazy || archivedStats !== null || loadedProjectStates.size > 0
  const archivedProjectEntries = useMemo(
    () =>
      buildArchivedProjects(
        projects,
        byId,
        hostId,
        useLazyProjectData ? { archivedStats, loadedByProject: loadedProjectStates } : undefined,
      ),
    [projects, byId, hostId, useLazyProjectData, archivedStats, loadedProjectStates],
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

  const restoreOne = (entry: ArchivedEntry): Promise<void> =>
    runArchivedRestore({
      key: entry.summary.id,
      restoreFlight: sessionRestoreFlight,
      rpcFlight: sessionUnarchiveFlight,
      run: () => unarchiveSession(entry.summary.id),
      onRestored: () => {
        if (supportsLazy) {
          pruneLazyIds([entry.summary.id])
          void refreshArchivedStats(hostId)
        }
        toast(
          entry.parentTitle === null
            ? t('archived.restored', { project: entry.projectLabel })
            : t('archived.restoredUnder', { title: entry.parentTitle }),
        )
      },
      onError: (error) => {
        toast(errorMessage(error))
      },
    })

  const restoreSelected = (): Promise<boolean> => {
    const ids = [...activeSelected]
    if (ids.length === 0) return Promise.resolve(false)
    return bulkRestoreAction.run(
      async () => {
        const restoredIds: string[] = []
        const failed = new Set<string>()
        let firstError: string | null = null
        for (const id of ids) {
          try {
            await sessionUnarchiveFlight.run(id, () => unarchiveSession(id))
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
      },
      {
        onError: (error) => {
          toast(errorMessage(error))
        },
      },
    )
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
    setExpandedProjects((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const retryProjectLoad = useCallback(
    (path: string) => {
      projectPagination.retry(path)
    },
    [projectPagination],
  )

  const loadMoreProject = useCallback(
    (path: string) => {
      projectPagination.loadMore(path)
    },
    [projectPagination],
  )

  const restoreProject = (project: Project): Promise<void> =>
    runArchivedRestore({
      key: project.path,
      restoreFlight: projectRestoreFlight,
      run: () => unarchiveProject(project.path),
      onRestored: () => {
        toast(t('archived.projectRestored', { name: project.name }))
      },
      onError: (error) => {
        toast(errorMessage(error))
      },
    })

  const taskProjectLabel = (task: TaskSummary): string =>
    findProjectForPath(projects, task.projectPath)?.name ?? basename(hostPath(task.projectPath))

  const restoreTask = (task: TaskSummary): Promise<void> =>
    runArchivedRestore({
      key: task.id,
      restoreFlight: taskRestoreFlight,
      run: () => setTaskArchived(task.id, false),
      onRestored: () => {
        toast(t('archived.restored', { project: taskProjectLabel(task) }))
      },
      onError: (error) => {
        toast(errorMessage(error))
      },
    })

  const hostItemsCount = sameHostLazy ? lazyState.items.length : 0
  const hostLoaded = sameHostLazy && lazyState.loaded
  const initialLoading =
    supportsLazy && !away && loadingPage && hostItemsCount === 0 && (!hostLoaded || retryingPage)
  const showSessionsSection = supportsLazy
    ? totalArchivedCount > 0 || hasFilters || initialLoading || loadError !== null
    : entries.length > 0 || hasFilters

  if (archivedProjectEntries.length === 0 && taskList.length === 0 && !showSessionsSection) {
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
              const hasLoaded = loadedProjectStates.has(path)
              const retryCount = sameHostProjects ? (projectState.retryCounts.get(path) ?? 0) : 0
              const desiredKey = buildArchivedProjectDesiredKey(hostKey, statsVersion, retryCount)
              const settled = sameHostProjects && projectState.settledKeys.get(path) === desiredKey
              const projectLoading =
                expanded &&
                ((supportsLazy && !away && !settled) ||
                  (connecting && !hasLoaded && archivedStatsEntry !== null))
              const projectRetrying = projectLoading && retryCount > 0
              const rawError = sameHostProjects ? (projectState.errors.get(path) ?? null) : null
              const projectError =
                away && !hasLoaded && archivedStatsEntry !== null
                  ? t('common:errors.hostOffline')
                  : projectLoading
                    ? null
                    : rawError?.kind === 'initial'
                      ? rawError.message
                      : null
              const projectLoadingMore =
                expanded &&
                supportsLazy &&
                !away &&
                !projectLoading &&
                sameHostProjects &&
                projectState.loadingMore.has(path)
              const projectLoadMoreError =
                projectLoading || projectLoadingMore
                  ? null
                  : rawError?.kind === 'more'
                    ? rawError.message
                    : null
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
                  loadingMore={projectLoadingMore}
                  loadMoreError={projectLoadMoreError}
                  onToggle={() => toggleProjectExpand(path)}
                  onRetry={() => retryProjectLoad(path)}
                  onLoadMore={() => loadMoreProject(path)}
                  onOpenSession={openArchivedEntry}
                  onRestore={() => restoreProject(entry.project)}
                  onRemove={() => setRemovingProject({ project: entry.project, open: true })}
                />
              )
            })}
          </div>
        </section>
      )}

      {taskList.length > 0 && (
        <section className="k-ar-proj-sec" aria-label={t('archived.workflowsHeading')}>
          <div className="k-ar-gh">
            <h2 className="k-ar-gh__title">{t('archived.workflowsHeading')}</h2>
            <span className="k-ar-gh__count k-num">{taskList.length}</span>
          </div>
          <div ref={attachArchivedGlide} className="k-ar-rows">
            {taskList.map((task, idx) => (
              <ArchivedTaskRow
                key={task.id}
                task={task}
                projectLabel={taskProjectLabel(task)}
                now={now}
                away={away}
                eager={idx < ARCHIVED_EAGER}
                onRestore={() => restoreTask(task)}
              />
            ))}
          </div>
        </section>
      )}

      {showSessionsSection && (
        <>
          {(archivedProjectEntries.length > 0 || taskList.length > 0) && (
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
                        <div ref={attachArchivedGlide} className="k-ar-rows">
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
                              onRestore={() => restoreOne(entry)}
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
              if (bulkRestoreAction.isPending()) return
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
  loadingMore,
  loadMoreError,
  onToggle,
  onRetry,
  onLoadMore,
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
  loadingMore: boolean
  loadMoreError: string | null
  onToggle: () => void
  onRetry: () => void
  onLoadMore: () => void
  onOpenSession: (summary: SessionSummary, hasSubSessions: boolean) => void
  onRestore: ArchivedAsyncAction
  onRemove: () => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  const [restoreAction] = useState(createArchivedActionGuard)
  const restoring = useSyncExternalStore(restoreAction.subscribe, restoreAction.isPending)
  const { project, sessions } = entry
  const folderTitle = entry.folders.map(hostPath).join('\n')

  const moreFooter = entry.hasMore ? (
    <div className="k-ar-proj__more" data-archived-project-more={project.path}>
      <span className="k-ar-proj__more-info">
        <span className="k-num">
          {entry.sessionCount > sessions.length
            ? t('archived.projectShowingOf', {
                shown: sessions.length,
                total: entry.sessionCount,
              })
            : t('archived.projectShowingMore', { count: sessions.length })}
        </span>
        {loadMoreError !== null && !loadingMore && <ControlError error={loadMoreError} wrap />}
      </span>
      {loadMoreError !== null && !loadingMore ? (
        !away && (
          <SetButton size="sm" disabled={loading} onClick={onLoadMore}>
            {t('common:actions.retry')}
          </SetButton>
        )
      ) : (
        <SetButton size="sm" disabled={away || loading} loading={loadingMore} onClick={onLoadMore}>
          {t('archived.projectLoadMore')}
        </SetButton>
      )}
    </div>
  ) : null

  const handleRestore = () =>
    restoreAction.run(onRestore, {
      canRun: () => !away,
      onError: (error) => toast(errorMessage(error)),
    })

  return (
    <div ref={attachArchivedGlide} className="k-ar-proj" data-archived-project={project.path}>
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
            disabled={away || restoring}
            onClick={() => {
              if (away || restoreAction.isPending()) return
              onRemove()
            }}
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
              ) : (
                moreFooter
              )}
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
          ) : moreFooter ? (
            moreFooter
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
  onRestore: ArchivedAsyncAction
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
  onRestore: ArchivedAsyncAction
  deletable: boolean
  onDelete: () => void
}) {
  const { t } = useTranslation('settings')
  const [restoreAction] = useState(createArchivedActionGuard)
  const restoring = useSyncExternalStore(restoreAction.subscribe, restoreAction.isPending)
  const when = formatArchivedWhen(entry.archivedAt, mode, bucket, now)

  const handleRestore = () =>
    restoreAction.run(onRestore, {
      onError: (error) => toast(errorMessage(error)),
    })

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
            disabled={!deletable || restoring}
            onClick={() => {
              if (!deletable || restoreAction.isPending()) return
              onDelete()
            }}
          />
        </span>
      )}
    </div>
  )
}

/** An archived workflow task: a click opens its page, and Restore puts it back in the sidebar. */
function ArchivedTaskRow({
  task,
  projectLabel,
  now,
  away,
  eager,
  onRestore,
}: {
  task: TaskSummary
  projectLabel: string
  now: number
  away: boolean
  eager: boolean
  onRestore: ArchivedAsyncAction
}) {
  const { t } = useTranslation('settings')
  const ref = useRef<HTMLDivElement>(null)
  const near = useNearView(ref, !eager, '.kettu-settings__page')
  const [idle, setIdle] = useState(false)
  useEffect(() => (eager ? undefined : drawWhenIdle(() => setIdle(true))), [eager])
  const [restoreAction] = useState(createArchivedActionGuard)
  const restoring = useSyncExternalStore(restoreAction.subscribe, restoreAction.isPending)
  const full = eager || near || idle
  const archivedAt = task.archivedAt ?? task.updatedAt

  const handleRestore = () =>
    restoreAction.run(onRestore, {
      canRun: () => !away,
      onError: (error) => toast(errorMessage(error)),
    })

  return (
    <div ref={ref} className="k-ar-row" data-archived-task={task.id}>
      {full && (
        <button
          type="button"
          className="k-ar-hit"
          aria-label={t('archived.openRow', { title: task.title })}
          onClick={() => openTask(task.id)}
        />
      )}
      <span className="k-ar-lead">
        <TaskRing task={task} size={16} />
      </span>
      <span className="k-ar-title" title={task.title}>
        {task.title}
      </span>
      <span className="k-ar-sp" />
      <span className="k-ar-pj" title={projectLabel}>
        {projectLabel}
      </span>
      <span className="k-ar-when k-num" title={fullTime(archivedAt)}>
        {mediumAgo(archivedAt, now)}
      </span>
      {full && (
        <span className="k-ar-acts">
          <SetButton
            size="sm"
            disabled={away}
            loading={restoring}
            icon={<Icon icon={Undo02Icon} size={13} />}
            onClick={() => void handleRestore()}
          >
            {t('archived.restore')}
          </SetButton>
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
  const {
    first,
    several,
    subTotal,
    liveOwningBots,
    singleBotWork,
    singleBotName,
    description: dialogDescription,
  } = useMemo(() => resolveDeleteArchivedDialogState(shown, botsById), [shown, botsById])

  const description = (() => {
    switch (dialogDescription.kind) {
      case 'many':
        return t('archived.deleteManyBody')
      case 'manyBotWorkSingleBot':
        return t('archived.deleteManyBotWorkSingleBotBody', { bot: dialogDescription.bot })
      case 'manyBotWorkMixed':
        return t('archived.deleteManyBotWorkMixedBody', {
          count: dialogDescription.count,
          bots: dialogDescription.botNames.join(t('archived.botOwnerListSep')),
        })
      case 'oneBotWork':
        return t('archived.deleteOneBotWorkBody', { bot: dialogDescription.bot })
      case 'oneWithSubs':
        return t('archived.deleteOneBodyWithSubs', { count: dialogDescription.count })
      case 'one':
        return t('archived.deleteOneBody')
    }
  })()

  const openBotWorkRecord = (botId: string) => {
    onOpenChange(false)
    openBot(botId)
    setBotRecord(botId, true)
  }

  const [confirmGuard] = useState(() => createConfirmOnceGuard<ArchivedEntry[]>())
  useEffect(() => {
    if (targets === null) confirmGuard.reset()
  }, [targets, confirmGuard])

  const confirmDelete = async () => {
    if (!confirmGuard.claim(targets)) return
    const list = targets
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
    <AlertDialog protected surface="confirm" open={open} onOpenChange={onOpenChange}>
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
                  ? resolveArchivedBotName(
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
          <div ref={attachArchivedBotsGlide} className="k-ar-dlg-bots">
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
