import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react'
import { ArrowDown01Icon, MoreHorizontalIcon } from '@hugeicons/core-free-icons'
import { AnimatePresence } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { Project, ProjectGroup as ProjectGroupModel } from '@shared/agent-host'
import { getProjectOwnershipIndex, normalizeProjectPathKey } from '@shared/project-ownership'
import { projectGroupCollapseKey } from '@shared/project-groups'
import { collectSidebarCollapsibleScope, hasAnyOpenSidebarGroup } from '@shared/sidebar-collapsed'
import {
  ACTIVITY_VIEW_HEADER_HEIGHT,
  computeActivitySashDrag,
  resetActivityViewHeights,
  resolveActivityViewLayouts,
  type ActivityViewHeightsMap,
  type ActivityViewId,
  type ActivityViewSizingMode,
} from '@shared/sidebar-activity-layout'
import { needsYou, userWaitingCount } from '@shared/session-groups'
import { isGloballyPinned } from '@shared/session-pin'
import { retryHostState } from '@renderer/app/bootstrap'
import { Button } from '@renderer/components/ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { HostSwitchBar } from '@renderer/features/account/host-switch'
import { HostFootBar } from '@renderer/features/account/host-foot-bar'
import { HostSwitcher } from '@renderer/features/account/host-switcher'
import { projectNameHints } from '@renderer/features/session/project-names'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isHosted } from '@renderer/lib/platform'
import { uiScale } from '@renderer/lib/ui-scale'
import { cn } from '@renderer/lib/utils'
import { parseShownProjectBotIds, shownProjectBotIdsKey, useBotsStore } from '@renderer/stores/bots'
import {
  flatHostOrder,
  isAway,
  shownHosts,
  useOtherHost,
  useOtherHosts,
} from '@renderer/stores/hosts'
import {
  activeProjects,
  canManageProjectGroups,
  canSortPinnedSessions,
  hostProjectGroups,
  noProjectKey,
  noProjectPinned,
  useProjectsStore,
} from '@renderer/stores/projects'
import {
  hostGroup,
  hostOfSession,
  noProjectGroup,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { useTasksStore } from '@renderer/stores/tasks'
import {
  isBotsGroupOpen,
  isGlobalBotsGroupOpen,
  setActivityViewCollapsed,
  setActivityViewHeights,
  THIS_COMPUTER,
  toggleBotsGroup,
  toggleGlobalBotsGroup,
  useViewStore,
} from '@renderer/stores/view'
import { ActivityView } from './activity-view'
import {
  AutoFollowActiveSession,
  FlatHostProjects,
  HostSection,
  ProjectGroup,
  ProjectList,
  SidebarNotices,
  SidebarTabStopSync,
} from './app-sidebar'
import { PinnedDropSlot, PinnedSectionBody, PinnedSectionMenuItems } from './pinned-section'
import { usePinnedSectionModel } from './use-pinned-section-model'
import { CompletedSelectionBar } from './completed-pick'
import { useFlatCollapsibleScope } from './flat-scope'
import { useHasPinnedRows, useHeadingSortScope } from './heading-sort-scope'
import { ArchiveProjectDialog } from './archive-project'
import { archiveProjectWithCheck, type ProjectArchiveWorkState } from './archive-project-actions'
import { BotList, GlobalBotList } from './bot-group'
import { useBotsSectionSummary, useNewBotTarget } from './bot-group-hooks'
import { useBotViewHead } from './bot-view-head'
import { NewBotSlot } from './new-bot-button'
import { HostEmpty, HostStateText } from './host-groups'
import { HostHover } from './host-hover'
import { openSessionImportDialog } from '@renderer/stores/session-import'
import { CreateProjectGroupDialog } from './project-group-dialog'
import { RemoveProjectDialog } from './remove-project'
import {
  readRememberedSidebarScrollTop,
  rememberSidebarScrollTop,
  useSidebarGlide,
} from './sidebar-glide'
import { moveHost, moveRowFocus, toggleGroup, useHasNoProjectRow } from './sidebar-group-actions'
import { useShownRows } from './shown-rows'
import { SidebarFilterBar } from './sidebar-view-controls'
import { FilterChip, ProjectsHeadingMenuItems, ProjectsHeadingTools } from './projects-heading'
import { SortableList } from './sortable-list'
import { useSidebarStatusMatches } from './use-sidebar-status-matches'
import { useViewFold } from './view-fold'
import { UnreadHosts } from './unread-hosts'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { RequestBar } from '@renderer/features/inbox/request-bar'

const LazyInboxSenderList = lazyPart(() => import('@renderer/features/inbox/inbox-sidebar-list'))

// Not among the code that every start reads.

const EMPTY_PROJECT_GROUPS: readonly ProjectGroupModel[] = []

/** Folded section header signal: orange waiting dot and/or TurnDots, matching folded project rows. */
function FoldedViewSignals({
  hasWaiting,
  hasRunning,
}: {
  hasWaiting: boolean
  hasRunning: boolean
}) {
  if (!hasWaiting && !hasRunning) return null
  return (
    <span className="kettu-ab-view__sum" aria-hidden="true">
      {hasWaiting && <span className="kettu-ab-view-dot" data-tone="fox" />}
      {hasRunning && <TurnDots phase="working" />}
    </span>
  )
}

/** Independently scrollable explorer view body with glide-fill hover and header scroll hairline. */
function ExplorerViewBody({
  closing,
  syncScroll,
  onScrolledChange,
  children,
}: {
  closing: boolean
  syncScroll?: boolean
  onScrolledChange: (scrolled: boolean) => void
  children: ReactNode
}) {
  const bodyRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  useSidebarGlide(contentRef)

  useLayoutEffect(() => {
    const el = bodyRef.current
    if (!el) return
    if (syncScroll) {
      const saved = readRememberedSidebarScrollTop()
      if (saved > 0 && el.scrollTop === 0) el.scrollTop = saved
    }
    onScrolledChange(el.scrollTop > 0)
    const onScroll = () => {
      const top = el.scrollTop
      onScrolledChange(top > 0)
      if (syncScroll) rememberSidebarScrollTop(top)
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      if (syncScroll) rememberSidebarScrollTop(el.scrollTop)
      el.removeEventListener('scroll', onScroll)
    }
  }, [onScrolledChange, syncScroll])

  return (
    <div ref={bodyRef} inert={closing} className="kettu-ab-view__body">
      <div ref={contentRef} className="flex min-h-0 flex-col">
        {children}
      </div>
    </div>
  )
}

/** Collapsible explorer view section with 30 px sticky header, hover tools, and optional top sash. */
function ExplorerViewSection({
  id,
  name,
  headless = false,
  count,
  open,
  closing,
  sizing,
  height,
  sashDraggable,
  sashActive,
  menuOpen,
  chip,
  headerEnd,
  tools,
  headerContextMenu,
  foldedSummary,
  subHeader,
  syncScroll,
  sectionRef,
  onToggle,
  onSashPointerDown,
  onSashDoubleClick,
  onSashKeyDown,
  children,
}: {
  id: ActivityViewId
  name: string
  /** A view with no heading of its own, such as the computers By computer, each with its own. */
  headless?: boolean
  count?: number | null
  open: boolean
  /** Folded, with its list still gliding shut. */
  closing: boolean
  sizing: ActivityViewSizingMode
  height?: number
  sashDraggable?: boolean
  sashActive?: boolean
  menuOpen?: boolean
  /** Shown after the count, such as the Show only filter chip. */
  chip?: ReactNode
  headerEnd?: ReactNode
  tools?: ReactNode
  headerContextMenu?: ReactNode
  foldedSummary?: ReactNode
  subHeader?: ReactNode
  syncScroll?: boolean
  sectionRef: (el: HTMLElement | null) => void
  onToggle: () => void
  onSashPointerDown?: (event: PointerEvent<HTMLDivElement>) => void
  onSashDoubleClick?: () => void
  onSashKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void
  children: ReactNode
}) {
  const { t } = useTranslation('sidebar')
  const [scrolled, setScrolled] = useState(false)
  const [ctxOpen, setCtxOpen] = useState(false)
  const [ctxMounted, setCtxMounted] = useState(false)
  const isHot = Boolean(menuOpen || ctxOpen)

  const style: CSSProperties | undefined =
    open && sizing === 'fixed' && height !== undefined ? { flex: `0 1 ${height}px` } : undefined

  const headContent = (
    <div
      data-kettu-slot="sidebar-group"
      className="kettu-ab-view__head"
      data-has-filter-chip={chip ? '' : undefined}
      data-menu={isHot ? '' : undefined}
    >
      <button
        type="button"
        data-sidebar-row=""
        aria-expanded={open}
        onClick={onToggle}
        onKeyDown={(event) => {
          if (event.key === 'ArrowRight' && !open) onToggle()
          else if (event.key === 'ArrowLeft' && open) onToggle()
        }}
        className="kettu-ab-view__toggle"
      >
        <span className="kettu-ab-view__chev" aria-hidden="true">
          <Glyph icon={ArrowDown01Icon} size={13} />
        </span>
        <span className="kettu-ab-view__name">{name}</span>
        {count != null && <span className="kettu-ab-view__count">{count}</span>}
      </button>
      {chip}
      <AnimatePresence initial={false}>{!open && foldedSummary}</AnimatePresence>
      {headerEnd}
      {tools && <span className="kettu-ab-view__tools">{tools}</span>}
    </div>
  )

  return (
    <section
      ref={sectionRef}
      aria-label={name}
      data-view={id}
      data-headless={headless || undefined}
      data-open={open ? '' : undefined}
      data-grow={open && sizing === 'grow' ? '' : undefined}
      data-fit={open && sizing === 'fit' ? '' : undefined}
      data-natural={open && sizing === 'natural' ? '' : undefined}
      data-scrolled={open && scrolled ? '' : undefined}
      data-hot={isHot ? '' : undefined}
      data-sash={sashActive ? '' : undefined}
      style={style}
      className="kettu-ab-view"
    >
      {sashDraggable && (
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="horizontal"
          aria-label={t('activityBar.resizeView')}
          data-dragging={sashActive ? '' : undefined}
          onPointerDown={onSashPointerDown}
          onDoubleClick={onSashDoubleClick}
          onKeyDown={onSashKeyDown}
          className="kettu-ab-sash"
        />
      )}
      {headless ? null : headerContextMenu ? (
        <ContextMenu
          onOpenChange={(next) => {
            setCtxOpen(next)
            if (next) setCtxMounted(true)
          }}
          onOpenChangeComplete={(next) => {
            if (!next) setCtxMounted(false)
          }}
        >
          <ContextMenuTrigger render={headContent} />
          {ctxMounted && <ContextMenuContent>{headerContextMenu}</ContextMenuContent>}
        </ContextMenu>
      ) : (
        headContent
      )}
      {open && subHeader}
      {(open || closing) && (
        <ExplorerViewBody closing={closing} syncScroll={syncScroll} onScrolledChange={setScrolled}>
          {children}
        </ExplorerViewBody>
      )}
    </section>
  )
}

function useProjectsFoldedSignals({
  active,
  hosts,
  away,
  projects,
  allProjects,
  includePins,
}: {
  active: boolean
  hosts: readonly (string | null)[]
  away: readonly string[]
  projects: readonly Project[]
  allProjects: readonly Project[]
  includePins: boolean
}): { hasWaiting: boolean; hasRunning: boolean } {
  const awaySet = useMemo(() => new Set(away), [away])
  const hostSet = useMemo(() => new Set(hosts), [hosts])
  const scopedProjectKeys = useMemo(() => {
    const out = new Set<string>()
    for (const project of projects) {
      if (!includePins && project.pinnedAt != null) continue
      const h = hostOfPath(project.path)
      if (!hostSet.has(h) || (h !== null && awaySet.has(h))) continue
      out.add(normalizeProjectPathKey(project.path))
    }
    return out
  }, [projects, includePins, hostSet, awaySet])

  const noProjects = useProjectsStore((s) => s.noProjects)
  const taskSignals = useTasksStore(
    useShallow((s): [boolean, boolean] => {
      if (!active) return [false, false]
      const ownership = getProjectOwnershipIndex(allProjects)
      let waiting = false
      let running = false
      for (const task of Object.values(s.summaries)) {
        if (isGloballyPinned(task) || task.archivedAt) continue
        const owner = ownership.ownerForPath(task.projectPath)
        if (!owner || !scopedProjectKeys.has(normalizeProjectPathKey(owner.path))) continue
        if (task.status !== 'running') continue
        // One that only waits for the user, as after a merge that failed, does not run.
        if (task.needsYou) waiting = true
        if (task.running || !task.needsYou) running = true
        if (waiting && running) break
      }
      return [waiting, running]
    }),
  )

  const sessionSignals = useSessionsStore(
    useShallow((s): [boolean, boolean] => {
      if (!active) return [false, false]
      const ownership = getProjectOwnershipIndex(allProjects)
      let waiting = false
      let running = false
      for (const summary of Object.values(s.byId)) {
        if (summary.archivedAt !== null || summary.side) continue
        if (summary.origin === 'bot_main' || summary.origin === 'routine') continue
        const h = hostOfSession(summary)
        if (!hostSet.has(h) || (h !== null && awaySet.has(h))) continue
        if (!includePins && isGloballyPinned(summary)) continue
        const owner = summary.scratch ? undefined : ownership.ownerForSession(summary)
        const inScope = summary.scratch
          ? includePins || !noProjectPinned(noProjects, h)
          : owner !== undefined && scopedProjectKeys.has(normalizeProjectPathKey(owner.path))
        if (!inScope) continue
        if (needsYou(summary) || userWaitingCount(summary) > 0 || summary.folderAsk) {
          waiting = true
        } else if (summary.status === 'awaiting_permission' || summary.permissionCount > 0) {
          // A Bot answers for its work session.
          running = true
        }
        if (summary.status === 'running' || summary.status === 'starting') {
          running = true
        }
        if (waiting && running) break
      }
      return [waiting, running]
    }),
  )

  return {
    hasWaiting: taskSignals[0] || sessionSignals[0],
    hasRunning: taskSignals[1] || sessionSignals[1],
  }
}

/**
 * Explorer panel displayed beside the Activity bar: collapsible Bot and Projects views (one
 * Projects view holding every computer's heading in the By computer arrangement) separated by
 * draggable sashes with independent scroll regions, and notices plus the computer bar at the foot.
 */
export function ActivityPanel() {
  const { t } = useTranslation(['sidebar', 'bots', 'common'])
  const panelRef = useRef<HTMLDivElement>(null)
  useShownRows(panelRef)
  const viewsRef = useRef<HTMLDivElement>(null)
  const viewElsRef = useRef<Partial<Record<ActivityViewId, HTMLElement | null>>>({})

  const projects = useProjectsStore((s) => s.projects)
  const visibleProjects = useMemo(() => activeProjects(projects), [projects])
  const nameHints = useMemo(() => projectNameHints(visibleProjects), [visibleProjects])
  const projectsLoaded = useProjectsStore((s) => s.loaded)
  const sessionsLoaded = useSessionsStore((s) => s.loaded)
  const loaded = projectsLoaded && sessionsLoaded
  const loadError = useProjectsStore((s) => s.error)
  const sessionsError = useSessionsStore((s) => s.error)
  const sidebarView = useViewStore((s) => s.sidebarView)
  const others = useOtherHosts()
  const hostFilter = useViewStore((s) => s.hostFilter)
  const hostOrder = useViewStore((s) => s.hostOrder)
  const hostWorkspaces = useSettingsStore((s) => s.settings.hostWorkspaces)
  const hosts = useMemo(
    () => (others.length > 0 ? shownHosts(others, hostFilter, hostOrder, hostWorkspaces) : null),
    [others, hostFilter, hostOrder, hostWorkspaces],
  )
  const arrangement = useSettingsStore((s) => s.settings.appearance.sidebarArrangement)
  const isAllComputers = hosts !== null && hosts.length > 1
  const flat = isAllComputers && arrangement === 'flat'
  const byHost = isAllComputers && !flat
  const flatHosts = useMemo(
    () => (flat && hosts ? flatHostOrder(hosts, others) : null),
    [flat, hosts, others],
  )
  const shownHostList = useMemo(() => flatHosts ?? hosts ?? [null], [flatHosts, hosts])
  const singleHostId = hosts ? (hosts[0] ?? null) : null
  const singleRemoteHost = useOtherHost(isAllComputers ? null : singleHostId)
  const singleHostAway = !isAllComputers && isAway(singleRemoteHost?.connection ?? null)

  const away = useMemo(
    () => others.filter((host) => isAway(host.connection)).map((host) => host.id),
    [others],
  )
  const shownBotKey = useBotsStore((s) => shownProjectBotIdsKey(s.byId))
  const shownBotIds = useMemo(() => parseShownProjectBotIds(shownBotKey), [shownBotKey])

  // Reset independent view scroll containers when switching host filter.
  const prevHostFilterRef = useRef(hostFilter)
  useLayoutEffect(() => {
    if (prevHostFilterRef.current === hostFilter) return
    prevHostFilterRef.current = hostFilter
    const bodies = panelRef.current?.querySelectorAll<HTMLElement>('.kettu-ab-view__body')
    bodies?.forEach((el) => {
      el.scrollTop = 0
    })
  }, [hostFilter])

  // Fold states: share single-host and Flat Bots with Classic; persist Projects per client.
  const activityCollapsed = useViewStore((s) => s.activityViewCollapsed)
  const singleBotsOpen = useViewStore((s) => isBotsGroupOpen(s.collapsedProjects, singleHostId))
  const globalBotsOpen = useViewStore((s) => isGlobalBotsGroupOpen(s.collapsedProjects))

  const statusMatches = useSidebarStatusMatches({
    projects: visibleProjects,
    allProjects: projects,
    hosts: shownHostList,
    away,
    shownBotIds,
  })
  const awaySet = useMemo(() => new Set(away), [away])
  const botsSummary = useBotsSectionSummary(shownHostList, away, byHost)
  const canCreateBot = useNewBotTarget(shownHostList).kind !== 'none'
  const showBots = botsSummary.loaded && (botsSummary.hasAnyBots || canCreateBot) && !byHost
  const botsOpen = flat ? globalBotsOpen : singleBotsOpen
  const projectsOpen = byHost || !activityCollapsed.projects
  const pinnedOpen = !activityCollapsed.pinned
  const [pinnedMenuOpen, setPinnedMenuOpen] = useState(false)
  const [pinnedMenuMounted, setPinnedMenuMounted] = useState(false)
  const pinnedModel = usePinnedSectionModel({
    hosts: shownHostList,
    away,
    projects: visibleProjects,
    allProjects: projects,
    statusMatches,
    hasHostLayer: byHost,
  })
  const showPinnedView = pinnedModel.count > 0 || pinnedModel.showDropSlot

  // Projects header count, collapse-all scope, and folded signals.
  const projectSort = useViewStore((s) => s.projectSort)
  const [projectsViewOpen, setProjectsViewOpen] = useState(false)
  const toggleBots = () => {
    if (flat) toggleGlobalBotsGroup()
    else toggleBotsGroup(singleHostId)
  }
  const botsHead = useBotViewHead({
    hosts: shownHostList,
    away,
    merged: flat,
    pickHost: flat,
    hostAway: singleHostAway,
    slotShown: !botsSummary.hasAnyBots && botsOpen,
    onUnfold: toggleBots,
  })

  const projectGroupsMap = useProjectsStore((s) => s.projectGroups)
  const noProjects = useProjectsStore((s) => s.noProjects)
  const singleScratch = useHasNoProjectRow(isAllComputers ? null : singleHostId)
  const singleNoProjPinned = useProjectsStore((s) =>
    noProjectPinned(s.noProjects, isAllComputers ? null : singleHostId),
  )

  const shownProjects = useMemo(() => {
    const hostSet = new Set(shownHostList)
    const pinnedGroupKeys = new Set<string>()
    for (const h of shownHostList) {
      for (const g of hostProjectGroups(projectGroupsMap, h)) {
        if (g.pinnedAt != null) pinnedGroupKeys.add(`${h ?? ''}:${g.id}`)
      }
    }
    return visibleProjects.filter((project) => {
      const h = hostOfPath(project.path)
      if (!hostSet.has(h)) return false
      if (project.pinnedAt != null && (!byHost || project.pinScope === 'sidebar')) return false
      if (project.groupId && pinnedGroupKeys.has(`${h ?? ''}:${project.groupId}`)) return false
      if (statusMatches && !statusMatches.projectPaths.has(project.path)) return false
      return true
    })
  }, [visibleProjects, shownHostList, projectGroupsMap, byHost, statusMatches])

  const projectsCollapseScope = useMemo(() => {
    const projectKeys: string[] = []
    const customGroupKeys: string[] = []
    const nestedProjectKeys = new Set<string>()
    for (const h of shownHostList) {
      const own = visibleProjects.filter(
        (p) =>
          hostOfPath(p.path) === h && (!statusMatches || statusMatches.projectPaths.has(p.path)),
      )
      const groups = hostProjectGroups(projectGroupsMap, h)
      const activeGroupIds = statusMatches
        ? new Set(own.filter((p) => p.pinnedAt == null).map((p) => p.groupId))
        : null
      const visibleGroups = activeGroupIds ? groups.filter((g) => activeGroupIds.has(g.id)) : groups
      const groupIds = new Set(visibleGroups.map((g) => g.id))
      for (const g of visibleGroups) customGroupKeys.push(projectGroupCollapseKey(h, g.id))
      for (const p of own) {
        projectKeys.push(p.path)
        if (p.pinnedAt == null && p.groupId && groupIds.has(p.groupId)) {
          nestedProjectKeys.add(p.path)
        }
      }
    }
    const singleScratchVisible =
      !isAllComputers &&
      singleScratch &&
      !singleNoProjPinned &&
      (!statusMatches || statusMatches.scratchHosts.has(singleHostId))
    return collectSidebarCollapsibleScope({
      projectKeys,
      customGroupKeys,
      nestedProjectKeys,
      pinnedGroupKey: null,
      noProjectGroupKey: singleScratchVisible ? noProjectGroup(singleHostId) : null,
      noProjectNestedInPinned: false,
    })
  }, [
    shownHostList,
    visibleProjects,
    projectGroupsMap,
    isAllComputers,
    singleScratch,
    singleNoProjPinned,
    singleHostId,
    statusMatches,
  ])
  const flatScope = useFlatCollapsibleScope(flatHosts, visibleProjects, statusMatches)
  const singleProjectOpen = useViewStore((s) =>
    hasAnyOpenSidebarGroup(s.collapsedProjects, projectsCollapseScope),
  )
  const projectsScope = flat ? flatScope.scope : projectsCollapseScope
  const anyProjectOpen = flat ? flatScope.anyOpen : singleProjectOpen
  const projectsFoldedSignals = useProjectsFoldedSignals({
    active: !projectsOpen,
    hosts: shownHostList,
    away,
    projects: visibleProjects,
    allProjects: projects,
    includePins: false,
  })

  // Shared project dialogs (same single-instance pattern as SidebarList).
  const [archiving, setArchiving] = useState<{
    project: Project
    initialWork?: ProjectArchiveWorkState
    open: boolean
  } | null>(null)
  const [removing, setRemoving] = useState<{ project: Project; open: boolean } | null>(null)
  const [creatingGroup, setCreatingGroup] = useState<{
    hostId: string | null
    assignProject?: Project
    open: boolean
  } | null>(null)
  const importSessions = useCallback(
    (project: Project) =>
      openSessionImportDialog({
        scope: 'project',
        projectPath: project.path,
        hostId: hostOfPath(project.path),
      }),
    [],
  )
  const archiveProject = useCallback((project: Project) => {
    void archiveProjectWithCheck(project, (target, initialWork) =>
      setArchiving({ project: target, initialWork, open: true }),
    )
  }, [])
  const removeProject = useCallback((project: Project) => setRemoving({ project, open: true }), [])
  const createGroup = useCallback(
    (hostId: string | null, assignProject?: Project) =>
      setCreatingGroup({ hostId, assignProject, open: true }),
    [],
  )
  const handleMoveHost = useCallback(
    (from: number, to: number) => {
      if (hosts) moveHost(hosts, from, to)
    },
    [hosts],
  )

  const canSortPinned = canSortPinnedSessions(noProjects[noProjectKey(null)])
  const hasPinnedRows = useHasPinnedRows(shownHostList, projects)
  const showPinnedSortControl = canSortPinned && hasPinnedRows

  // Ordered visible views for flex distribution & sash dragging. Pinned always comes first when
  // present; By computer has the computers below it, otherwise Bot over Projects.
  const orderedViews = useMemo((): { id: ActivityViewId; open: boolean }[] => {
    const pinnedEntry = showPinnedView
      ? [{ id: 'pinned' as const, open: pinnedModel.count > 0 ? pinnedOpen : true }]
      : []
    if (byHost) return [...pinnedEntry, { id: 'projects', open: true }]
    return [
      ...pinnedEntry,
      ...(showBots ? [{ id: 'bots' as const, open: botsOpen }] : []),
      { id: 'projects', open: projectsOpen },
    ]
  }, [showPinnedView, pinnedModel.count, pinnedOpen, byHost, showBots, botsOpen, projectsOpen])

  const listed = useViewFold(viewsRef, orderedViews, loaded && sidebarView !== 'activity')

  // Sash resize state (live drag preview + persisted client heights).
  const storedHeights = useViewStore((s) => s.activityViewHeights)
  const [dragHeights, setDragHeights] = useState<ActivityViewHeightsMap | null>(null)
  const [activeSashIndex, setActiveSashIndex] = useState<number | null>(null)
  const activeHeights = dragHeights ?? storedHeights

  const viewLayouts = useMemo(
    () => resolveActivityViewLayouts(orderedViews, activeHeights),
    [orderedViews, activeHeights],
  )

  const measureOpenHeights = useCallback((): Partial<Record<ActivityViewId, number>> => {
    const measured: Partial<Record<ActivityViewId, number>> = {}
    for (const view of orderedViews) {
      if (!view.open) continue
      const el = viewElsRef.current[view.id]
      if (el) measured[view.id] = el.offsetHeight
    }
    return measured
  }, [orderedViews])

  const startSashDrag = useCallback(
    (sashIndex: number, event: PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      const container = viewsRef.current
      if (!container) return
      event.preventDefault()
      const target = event.currentTarget
      target.setPointerCapture(event.pointerId)
      const startY = event.clientY
      const containerHeight = container.clientHeight
      const startHeights = measureOpenHeights()
      const initialHeights = useViewStore.getState().activityViewHeights
      let latestHeights = initialHeights
      setActiveSashIndex(sashIndex)

      const onMove = (moveEvent: globalThis.PointerEvent) => {
        const result = computeActivitySashDrag({
          views: orderedViews,
          sashIndex,
          startHeights,
          containerHeight,
          deltaY: moveEvent.clientY - startY,
          currentCustomHeights: initialHeights,
          headerHeight: ACTIVITY_VIEW_HEADER_HEIGHT * uiScale(),
        })
        latestHeights = result.heights
        setDragHeights(result.heights)
      }
      const finish = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', finish)
        window.removeEventListener('pointercancel', finish)
        setActiveSashIndex(null)
        setDragHeights(null)
        setActivityViewHeights(latestHeights)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', finish)
      window.addEventListener('pointercancel', finish)
    },
    [measureOpenHeights, orderedViews],
  )

  const resetSashHeights = useCallback(() => {
    setDragHeights(null)
    setActiveSashIndex(null)
    setActivityViewHeights(resetActivityViewHeights(useViewStore.getState().activityViewHeights))
  }, [])

  const handleSashKeyDown = useCallback(
    (sashIndex: number, event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Home' || event.key === 'Enter') {
        event.preventDefault()
        resetSashHeights()
        return
      }
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
      const container = viewsRef.current
      if (!container) return
      event.preventDefault()
      const deltaY = event.key === 'ArrowDown' ? 16 : -16
      const result = computeActivitySashDrag({
        views: orderedViews,
        sashIndex,
        startHeights: measureOpenHeights(),
        containerHeight: container.clientHeight,
        deltaY,
        currentCustomHeights: useViewStore.getState().activityViewHeights,
        headerHeight: ACTIVITY_VIEW_HEADER_HEIGHT * uiScale(),
      })
      setActivityViewHeights(result.heights)
    },
    [measureOpenHeights, orderedViews, resetSashHeights],
  )

  const canDragSash = (sashIndex: number): boolean => {
    if (sashIndex <= 0) return false
    const hasOpenAbove = orderedViews.slice(0, sashIndex).some((v) => v.open)
    const hasOpenBelow = orderedViews.slice(sashIndex).some((v) => v.open)
    return hasOpenAbove && hasOpenBelow
  }

  const singleHostProjects = useMemo(
    () =>
      isAllComputers
        ? []
        : visibleProjects.filter((project) => hostOfPath(project.path) === singleHostId),
    [isAllComputers, visibleProjects, singleHostId],
  )
  const singleHostGroups = useProjectsStore((s) =>
    isAllComputers ? EMPTY_PROJECT_GROUPS : hostProjectGroups(s.projectGroups, singleHostId),
  )
  const canManageSingleGroups = useProjectsStore(
    (s) =>
      !isAllComputers && !singleHostAway && canManageProjectGroups(s.projectGroups, singleHostId),
  )
  const showSingleHostState =
    !isAllComputers && singleRemoteHost !== null && singleRemoteHost.connection.state !== 'online'
  const hasProjectsViewMatches =
    statusMatches === null ||
    shownProjects.length > 0 ||
    (isAllComputers
      ? shownHostList.some((h) => statusMatches.scratchHosts.has(h)) || hasPinnedRows
      : !singleNoProjPinned && singleScratch && statusMatches.scratchHosts.has(singleHostId))

  const projectsOpenHosts = flatHosts
    ? flatHosts.filter((hostId) => hostId === null || !awaySet.has(hostId))
    : singleHostAway
      ? []
      : [singleHostId]
  const sortScope = useHeadingSortScope({
    hosts: shownHostList,
    projects: visibleProjects,
    statusMatches,
    pinned: byHost && showPinnedSortControl,
  })
  const renderPinnedProject = useCallback(
    (
      project: Project | null,
      folderHost: string | null,
      folderAway: boolean,
      handleRef?: (element: Element | null) => void,
    ) => (
      <ProjectGroup
        project={project}
        hint={project ? nameHints.get(project.path) : undefined}
        shownBotIds={shownBotIds}
        onImport={importSessions}
        onArchive={archiveProject}
        onRemove={removeProject}
        onCreateGroup={createGroup}
        hostId={folderHost}
        away={folderAway}
        inPins
        handleRef={handleRef}
      />
    ),
    [nameHints, shownBotIds, importSessions, archiveProject, removeProject, createGroup],
  )
  const projectsHeadingMenu = () => (
    <ProjectsHeadingMenuItems
      sort={sortScope}
      collapse={{ keys: projectsScope.allKeys, anyOpen: anyProjectOpen }}
      onNewGroup={canManageSingleGroups ? () => createGroup(singleHostId) : undefined}
      importHostId={singleHostAway ? undefined : flat ? null : singleHostId}
    />
  )

  const isInboxOpen = useViewStore((s) => s.main.kind === 'overview')

  return (
    <div
      ref={panelRef}
      className="kettu-ab-panel kettu-side-list"
      role="presentation"
      onKeyDown={isInboxOpen ? undefined : moveRowFocus}
    >
      <AutoFollowActiveSession />
      {loaded && sidebarView !== 'activity' && !isInboxOpen && (
        <SidebarTabStopSync
          projects={projects}
          hosts={flatHosts ?? hosts}
          away={away}
          shownBotIds={shownBotIds}
          flat={flat}
        />
      )}
      {isInboxOpen ? (
        <PartBoundary>
          <LazyInboxSenderList variant="activity" />
        </PartBoundary>
      ) : (
        <>
          {isHosted && (
            <div className="ui-as-side__ws">
              <HostSwitcher />
            </div>
          )}
          <HostSwitchBar />
          {loaded && <UnreadHosts hosts={shownHostList} />}

          {!loaded && (loadError || sessionsError) ? (
            <div className="ui-as-side__empty mt-4 flex flex-col items-start gap-2">
              <p>{loadError ? t('nav.unavailable') : t('nav.sessionsUnavailable')}</p>
              <Button variant="outline" size="xs" onClick={() => void retryHostState()}>
                {t('common:actions.retry')}
              </Button>
            </div>
          ) : !loaded ? (
            <div className="ui-as-side__group">
              <span data-kettu-slot="sidebar-group" className="ui-as-side__label">
                <Skeleton className="h-3 w-16" />
              </span>
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="flex h-(--sidebar-row-height) items-center gap-2 px-1.5">
                  <Skeleton className="size-4 rounded-sm" />
                  <Skeleton className="h-3" style={{ width: `${55 + ((i * 17) % 30)}%` }} />
                </div>
              ))}
            </div>
          ) : sidebarView === 'activity' ? (
            <div className="kettu-ab-activity-wrap">
              <ActivityView />
            </div>
          ) : (
            <div
              ref={viewsRef}
              className={cn(
                'kettu-ab-views',
                'motion-safe:animate-in motion-safe:fade-in motion-safe:animation-duration-(--duration-base)',
              )}
              role="group"
              aria-label={t('nav.sessions')}
            >
              <HostHover flat={flat} hosts={shownHostList}>
                {viewLayouts.map((layout, viewIndex) => {
                  const sashDraggable = canDragSash(viewIndex)
                  const sashActive = activeSashIndex === viewIndex

                  if (layout.id === 'pinned') {
                    const togglePinned = () => setActivityViewCollapsed('pinned', pinnedOpen)
                    const pinnedMenu = (
                      <PinnedSectionMenuItems open={pinnedOpen} onToggle={togglePinned} />
                    )
                    return (
                      <ExplorerViewSection
                        key="pinned"
                        id="pinned"
                        name={t('pinned.label')}
                        headless={pinnedModel.count === 0}
                        count={pinnedModel.count > 0 ? pinnedModel.count : null}
                        open={pinnedModel.count > 0 ? pinnedOpen : true}
                        closing={pinnedModel.count > 0 && !pinnedOpen && listed.has('pinned')}
                        sizing={layout.mode}
                        height={layout.height}
                        sashDraggable={sashDraggable}
                        sashActive={sashActive}
                        menuOpen={pinnedMenuOpen}
                        foldedSummary={
                          <FoldedViewSignals
                            hasWaiting={pinnedModel.foldedState === 'waiting'}
                            hasRunning={pinnedModel.foldedState === 'running'}
                          />
                        }
                        headerContextMenu={pinnedMenu}
                        tools={
                          <DropdownMenu
                            open={pinnedMenuOpen}
                            onOpenChange={(next) => {
                              setPinnedMenuOpen(next)
                              if (next) setPinnedMenuMounted(true)
                            }}
                            onOpenChangeComplete={(next) => {
                              if (!next) setPinnedMenuMounted(false)
                            }}
                          >
                            <DropdownMenuTrigger
                              render={
                                <button
                                  type="button"
                                  tabIndex={-1}
                                  aria-label={t('rowMenu.more')}
                                  title={t('rowMenu.more')}
                                  className="ui-as-chat-row__tool kettu-ab-tool"
                                />
                              }
                            >
                              <Glyph icon={MoreHorizontalIcon} size={15} />
                            </DropdownMenuTrigger>
                            {pinnedMenuMounted && (
                              <DropdownMenuContent align="start">{pinnedMenu}</DropdownMenuContent>
                            )}
                          </DropdownMenu>
                        }
                        sectionRef={(el) => {
                          viewElsRef.current.pinned = el
                        }}
                        onToggle={togglePinned}
                        onSashPointerDown={(e) => startSashDrag(viewIndex, e)}
                        onSashDoubleClick={resetSashHeights}
                        onSashKeyDown={(e) => handleSashKeyDown(viewIndex, e)}
                      >
                        <div
                          className="ui-as-side__group kettu-pins-section"
                          data-pins=""
                          data-drop-hot={
                            pinnedModel.count > 0 && pinnedModel.dropHot ? '' : undefined
                          }
                        >
                          {pinnedModel.showDropSlot && <PinnedDropSlot hot={pinnedModel.dropHot} />}
                          {pinnedModel.count > 0 && (
                            <PinnedSectionBody
                              model={pinnedModel}
                              allProjects={projects}
                              away={away}
                              renderProject={renderPinnedProject}
                            />
                          )}
                        </div>
                      </ExplorerViewSection>
                    )
                  }

                  if (layout.id === 'bots') {
                    return (
                      <ExplorerViewSection
                        key="bots"
                        id="bots"
                        name={t('bots:sidebar.section')}
                        count={botsSummary.totalCount > 0 ? botsSummary.totalCount : null}
                        open={botsOpen}
                        closing={!botsOpen && listed.has('bots')}
                        sizing={layout.mode}
                        height={layout.height}
                        sashDraggable={sashDraggable}
                        sashActive={sashActive}
                        menuOpen={botsHead.menuOpen}
                        foldedSummary={botsHead.foldedSummary}
                        headerContextMenu={botsHead.headerContextMenu}
                        tools={botsHead.tools}
                        sectionRef={(el) => {
                          viewElsRef.current.bots = el
                        }}
                        onToggle={toggleBots}
                        onSashPointerDown={(e) => startSashDrag(viewIndex, e)}
                        onSashDoubleClick={resetSashHeights}
                        onSashKeyDown={(e) => handleSashKeyDown(viewIndex, e)}
                      >
                        <div className="ui-as-side__group">
                          {!botsSummary.hasAnyBots ? (
                            <NewBotSlot hosts={shownHostList} />
                          ) : flatHosts ? (
                            <GlobalBotList hosts={flatHosts} away={away} />
                          ) : (
                            <BotList hostId={singleHostId} away={singleHostAway} />
                          )}
                        </div>
                      </ExplorerViewSection>
                    )
                  }

                  // Projects explorer view (always present; takes remaining space when open).
                  return (
                    <ExplorerViewSection
                      key="projects"
                      id="projects"
                      name={t('nav.projects')}
                      headless={byHost}
                      count={shownProjects.length > 0 ? shownProjects.length : null}
                      open={projectsOpen}
                      closing={!projectsOpen && listed.has('projects')}
                      sizing={layout.mode}
                      height={layout.height}
                      sashDraggable={sashDraggable}
                      sashActive={sashActive}
                      menuOpen={projectsViewOpen}
                      syncScroll
                      chip={<FilterChip />}
                      foldedSummary={
                        <FoldedViewSignals
                          hasWaiting={projectsFoldedSignals.hasWaiting}
                          hasRunning={projectsFoldedSignals.hasRunning}
                        />
                      }
                      headerContextMenu={byHost ? undefined : projectsHeadingMenu()}
                      headerEnd={
                        showSingleHostState && singleRemoteHost ? (
                          <span className="kettu-projects-state ml-auto">
                            <HostStateText host={singleRemoteHost} />
                          </span>
                        ) : undefined
                      }
                      tools={
                        showSingleHostState ? undefined : (
                          <ProjectsHeadingTools
                            hosts={projectsOpenHosts}
                            menu={projectsHeadingMenu}
                            onOpenChange={setProjectsViewOpen}
                            toolClassName="kettu-ab-tool"
                          />
                        )
                      }
                      sectionRef={(el) => {
                        viewElsRef.current.projects = el
                      }}
                      onToggle={() => setActivityViewCollapsed('projects', projectsOpen)}
                      onSashPointerDown={(e) => startSashDrag(viewIndex, e)}
                      onSashDoubleClick={resetSashHeights}
                      onSashKeyDown={(e) => handleSashKeyDown(viewIndex, e)}
                    >
                      {byHost && hosts ? (
                        <div className="ui-as-side__group">
                          <SidebarFilterBar className="kettu-filter-bar--multi" />
                          {!hasProjectsViewMatches && (
                            <span className="ui-as-side__empty">{t('view.noMatches')}</span>
                          )}
                          <SortableList
                            className="kettu-side-hosts"
                            onMove={handleMoveHost}
                            onPress={toggleGroup}
                          >
                            {hosts.map((h, index) => (
                              <HostSection
                                key={h ?? THIS_COMPUTER}
                                hostId={h}
                                index={index}
                                projects={visibleProjects}
                                allProjects={projects}
                                nameHints={nameHints}
                                shownBotIds={shownBotIds}
                                statusMatches={statusMatches}
                                onImport={importSessions}
                                onArchive={archiveProject}
                                onRemove={removeProject}
                                onCreateGroup={createGroup}
                              />
                            ))}
                          </SortableList>
                        </div>
                      ) : (
                        <div
                          className="ui-as-side__group"
                          role="group"
                          aria-label={t('nav.projects')}
                        >
                          {flatHosts ? (
                            <>
                              {!hasProjectsViewMatches && (
                                <span className="ui-as-side__empty">{t('view.noMatches')}</span>
                              )}
                              {flatHosts.map((h) => (
                                <FlatHostProjects
                                  key={h ?? THIS_COMPUTER}
                                  hostId={h}
                                  projects={visibleProjects}
                                  nameHints={nameHints}
                                  shownBotIds={shownBotIds}
                                  statusMatches={statusMatches}
                                  onImport={importSessions}
                                  onArchive={archiveProject}
                                  onRemove={removeProject}
                                  onCreateGroup={createGroup}
                                />
                              ))}
                            </>
                          ) : (
                            <>
                              {statusMatches
                                ? !hasProjectsViewMatches && (
                                    <span className="ui-as-side__empty">{t('view.noMatches')}</span>
                                  )
                                : singleHostProjects.length === 0 &&
                                  singleHostGroups.length === 0 &&
                                  !singleScratch &&
                                  (singleHostId === null ? (
                                    <span className="ui-as-side__empty">{t('nav.empty')}</span>
                                  ) : (
                                    <HostEmpty hostId={singleHostId} />
                                  ))}
                              <div data-row-host={hostGroup(singleHostId)}>
                                <ProjectList
                                  projects={singleHostProjects}
                                  noProjectPinned={singleNoProjPinned}
                                  projectSort={projectSort}
                                  nameHints={nameHints}
                                  shownBotIds={shownBotIds}
                                  statusMatches={statusMatches}
                                  onImport={importSessions}
                                  onArchive={archiveProject}
                                  onRemove={removeProject}
                                  onCreateGroup={createGroup}
                                  hostId={singleHostId}
                                  away={singleHostAway}
                                />
                              </div>
                            </>
                          )}
                        </div>
                      )}
                    </ExplorerViewSection>
                  )
                })}
              </HostHover>
            </div>
          )}
        </>
      )}

      <div className="kettu-ab-panel__foot">
        <RequestBar variant="activity" />
        <CompletedSelectionBar />
        <SidebarNotices />
        <HostFootBar />
      </div>

      {archiving && (
        <ArchiveProjectDialog
          project={archiving.project}
          initialWork={archiving.initialWork}
          open={archiving.open}
          onOpenChange={(open) => setArchiving({ ...archiving, open })}
        />
      )}
      {removing && (
        <RemoveProjectDialog
          project={removing.project}
          open={removing.open}
          onOpenChange={(open) => setRemoving({ ...removing, open })}
        />
      )}
      {creatingGroup && (
        <CreateProjectGroupDialog
          hostId={creatingGroup.hostId}
          assignProject={creatingGroup.assignProject}
          open={creatingGroup.open}
          onOpenChange={(open) => setCreatingGroup({ ...creatingGroup, open })}
        />
      )}
    </div>
  )
}
