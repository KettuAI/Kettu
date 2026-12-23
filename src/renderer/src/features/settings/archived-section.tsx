import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  Archive03Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  Delete02Icon,
  Search01Icon,
  Undo02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { Project, SessionSummary } from '@shared/agent-host'
import {
  createArchivedActionGuard,
  createKeyedSingleFlight,
  runArchivedRestore,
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
  canUserDeleteBotWorkSession,
  findBotWorkRequest,
  isBotWorkSession,
  type BotRequest,
} from '@shared/bots'
import type { AgentId } from '@shared/thread'
import type { TaskSummary } from '@shared/workflow'
import { unarchiveProject, unarchiveSession } from '@renderer/app/actions'
import { popupOpen } from '@renderer/app/shortcuts'
import { Icon } from '@renderer/components/affect/app-shell'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { toast } from '@renderer/components/ui/toast'
import { observeNearView } from '@renderer/features/session/media/near-view'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { RemoveProjectDialog } from '@renderer/features/sidebar/remove-project'
import { setTaskArchived } from '@renderer/features/tasks/actions'
import { basename } from '@renderer/lib/format'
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
import { clearArchivedFilter, openSearch, openSession, useViewStore } from '@renderer/stores/view'
import {
  agentFacets,
  buildArchivedEntries,
  buildArchivedEntriesFromItems,
  buildArchivedProjects,
  buildServerAgentFacets,
  buildServerProjectFacets,
  filterArchivedEntries,
  formatMonthHeading,
  groupArchivedEntries,
  NO_PROJECT_KEY,
  projectFacets,
  queryWords,
  readArchivedGroupBy,
  saveArchivedGroupBy,
  type ArchivedEntry,
  type ArchivedGroup,
  type ArchivedGroupBy,
} from './archived-model'
import { ControlError, IconAction, LoadingDots, Segmented, SetButton } from './controls'
import { EmptyCard } from './rows'
import { attachArchivedGlide } from './settings-glide'
import { ArchivedProjectCard, ArchivedTaskRow, ArchivedRow } from './archived-rows'
import { ProjectFilterMenu, AgentFilterMenu } from './archived-filters'
import { DeleteArchivedDialog } from './archived-delete-dialog'

/** Rows drawn in full on first paint; the rest upgrade as they near the viewport or when idle. */
const ARCHIVED_EAGER = 30
/** Page size for cursor-paginated `sessions.listArchived` calls on capable hosts. */
const ARCHIVED_PAGE_SIZE = 50
/** Debounce delay before issuing a server-side search query on capable hosts. */
const ARCHIVED_QUERY_DEBOUNCE_MS = 150
const EMPTY_LOADED_PROJECTS: ReadonlyMap<string, ArchivedProjectLoadedState> = new Map()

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
                <Icon icon={Archive03Icon} size={20} />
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
