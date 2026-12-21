import {
  memo,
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
import {
  Add01Icon,
  ArrowDown01Icon,
  ArrowUpDownIcon,
  FolderAddIcon,
  Layers01Icon,
  MinusSignSquareIcon,
  MoreHorizontalIcon,
  PencilEdit02Icon,
  PlusSignSquareIcon,
  RoboticIcon,
  Settings02Icon,
  UnfoldLessIcon,
  UnfoldMoreIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { PinnedSessionSortMode, Project, ProjectGroup } from '@shared/agent-host'
import { getProjectOwnershipIndex, normalizeProjectPathKey } from '@shared/project-ownership'
import { projectGroupCollapseKey } from '@shared/project-groups'
import {
  collectSidebarCollapsibleScope,
  hasAnyCollapsedSidebarGroup,
  hasAnyOpenSidebarGroup,
} from '@shared/sidebar-collapsed'
import {
  computeActivitySashDrag,
  resetActivityViewHeights,
  resolveActivityViewLayouts,
  type ActivityViewHeightsMap,
  type ActivityViewId,
  type ActivityViewSizingMode,
} from '@shared/sidebar-activity-layout'
import { resolveActivityExplorerViewOrder, resolveSidebarBotsPlacement } from '@shared/sidebar-bots'
import { resolveSidebarPinsPlacement } from '@shared/sidebar-pins'
import { filterSidebarRowsByStatus } from '@shared/sidebar-view'
import { collectScopedProjectRoutineSignals } from '@shared/sidebar-project-routines'
import { newSession } from '@renderer/app/actions'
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
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { HostSwitchBar } from '@renderer/features/account/host-switch'
import { HostSwitcher } from '@renderer/features/account/host-switcher'
import { RemoteDesktopMenuItem } from '@renderer/features/remote-desktop/remote-desktop-entry'
import { newSessionDraftId, useDraftedSelector } from '@renderer/features/session/composer/drafts'
import { projectNameHints } from '@renderer/features/session/project-names'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { errorMessage, routineHost } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import { parseShownProjectBotIds, shownProjectBotIdsKey, useBotsStore } from '@renderer/stores/bots'
import { isAway, shownHosts, useOtherHost, useOtherHosts } from '@renderer/stores/hosts'
import {
  activeProjects,
  canManageProjectGroups,
  canSortPinnedSessions,
  findProjectForPath,
  hostProjectGroups,
  isProjectArchived,
  isSessionInArchivedProject,
  noProjectKey,
  noProjectPinned,
  pinnedFolders,
  useProjectsStore,
} from '@renderer/stores/projects'
import { useRoutinesStore } from '@renderer/stores/routines'
import {
  hostGroup,
  hostOfSession,
  hostsWithNoProjectSessions,
  noProjectGroup,
  pinnedSummaries,
  pinnedTree,
  type SidebarRow,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { pinnedTasks, useTasksStore } from '@renderer/stores/tasks'
import {
  isBotsGroupOpen,
  isGlobalBotsGroupOpen,
  openBotEditor,
  openSettings,
  openSettingsItem,
  PINNED_GROUP,
  selectHasActiveSidebarViewOptions,
  setActivityViewCollapsed,
  setActivityViewHeights,
  setBotDensity,
  setProjectSort,
  THIS_COMPUTER,
  toggleBotsGroup,
  toggleGlobalBotsGroup,
  useViewStore,
  type BotSidebarDensity,
} from '@renderer/stores/view'
import { ActivityView } from './activity-view'
import { AddProjectButton } from './add-project'
import {
  AutoFollowActiveSession,
  FoldedHostStatus,
  HostPinnedSortMenuItems,
  LocateSessionMenuItem,
  PinnedGroup,
  ProjectList,
  SidebarNotices,
  SidebarPinsMenu,
  SidebarTabStopSync,
} from './app-sidebar'
import { ArchiveProjectDialog } from './archive-project'
import { archiveProjectWithCheck, type ProjectArchiveWorkState } from './archive-project-actions'
import { BotList, GlobalBotList, HostBots, NewBotHostPickerButton } from './bot-group'
import { useBotsSectionSummary, useHostBots } from './bot-group-hooks'
import { BotSizeMenuItems, SidebarBotsMenu } from './bot-menu'
import { EditProjectDialog } from './edit-project'
import { collapsedFolderStatus } from './folder-status'
import { HostEmpty, HostHeading, HostStateText, NeedsYouRows } from './host-groups'
import { useNeedsYouRows } from './needs-you-hooks'
import { useHostLabel } from './host-label'
import { showsHostAcrossHosts } from './host-pill-model'
import { ImportSessionsDialog } from './import-sessions'
import { LocateCurrentSessionButton } from './locate-session'
import { CreateProjectGroupDialog } from './project-group-dialog'
import { PinnedSortMenuItems, ProjectSortMenuItems } from './project-menu'
import { RemoveProjectDialog } from './remove-project'
import {
  readRememberedSidebarScrollTop,
  rememberSidebarScrollTop,
  useSidebarGlide,
} from './sidebar-glide'
import {
  moveHost,
  moveRowFocus,
  setAllGroupsCollapsed,
  toggleGroup,
  useHasNoProjectRow,
} from './sidebar-group-actions'
import { SidebarFilterBar, SidebarViewButton, SidebarViewMenuItems } from './sidebar-view-controls'
import { SortableGroup, SortableList } from './sortable-list'
import { useOpenProject } from './use-open-project'
import { useSidebarStatusMatches, type SidebarStatusMatches } from './use-sidebar-status-matches'

const EMPTY_PROJECT_GROUPS: readonly ProjectGroup[] = []

const NEXT_DENSITY: Record<BotSidebarDensity, BotSidebarDensity> = {
  compact: 'comfortable',
  comfortable: 'detailed',
  detailed: 'compact',
}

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
  syncScroll,
  onScrolledChange,
  children,
}: {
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
    <div ref={bodyRef} className="kettu-ab-view__body">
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
  count,
  open,
  sizing,
  height,
  sashDraggable,
  sashActive,
  menuOpen,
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
  count?: number | null
  open: boolean
  sizing: ActivityViewSizingMode
  height?: number
  sashDraggable?: boolean
  sashActive?: boolean
  menuOpen?: boolean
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
    <div className="kettu-ab-view__head" data-menu={isHot ? '' : undefined}>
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
      {!open && foldedSummary}
      {headerEnd}
      {tools && <span className="kettu-ab-view__tools">{tools}</span>}
    </div>
  )

  return (
    <section
      ref={sectionRef}
      aria-label={name}
      data-view={id}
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
      {headerContextMenu ? (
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
      {open && (
        <ExplorerViewBody syncScroll={syncScroll} onScrolledChange={setScrolled}>
          {children}
        </ExplorerViewBody>
      )}
    </section>
  )
}

/** One computer's Bot subsection inside the all-computers Bot explorer view. */
const ActivityBotHostGroup = memo(function ActivityBotHostGroup({
  hostId,
  away,
}: {
  hostId: string | null
  away: boolean
}) {
  const { t } = useTranslation(['sidebar', 'bots'])
  const bots = useHostBots(hostId, away)
  const key = `activity-bots:${hostGroup(hostId)}`
  const open = useViewStore((s) => !s.collapsedProjects[key])
  const label = useHostLabel(hostId)
  const hasWaiting = !away && bots.some((bot) => bot.needsYouCount > 0)
  const hasRunning = !away && bots.some((bot) => bot.status === 'running' || bot.activeCount > 0)
  if (bots.length === 0) return null

  const menu = () => (
    <>
      {!away && (
        <>
          <DropdownMenuItem onClick={() => openBotEditor(null, { hostId })}>
            <MenuGlyph icon={RoboticIcon} />
            {t('bots:sidebar.newOn')}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
        </>
      )}
      <SidebarBotsMenu />
      <DropdownMenuSeparator />
      <DropdownMenuItem
        onClick={() =>
          hostId === null ? openSettings('hosts') : openSettingsItem('hosts', hostId)
        }
      >
        <MenuGlyph icon={Settings02Icon} />
        {t('hosts.settings')}
      </DropdownMenuItem>
    </>
  )
  const addMenu = away
    ? undefined
    : () => (
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('hosts.newOn', { name: label })}</DropdownMenuLabel>
          <DropdownMenuItem onClick={() => openBotEditor(null, { hostId })}>
            <MenuGlyph icon={RoboticIcon} />
            {t('bots:sidebar.newOn')}
          </DropdownMenuItem>
        </DropdownMenuGroup>
      )

  return (
    <div className="kettu-ab-sub" data-off={away ? '' : undefined}>
      <HostHeading
        hostId={hostId}
        open={open}
        onToggle={() => toggleGroup(key)}
        status={
          !open && (hasWaiting || hasRunning) ? (
            <span className="inline-flex items-center gap-1.5" aria-hidden="true">
              {hasWaiting && <span className="kettu-ab-view-dot" data-tone="fox" />}
              {hasRunning && <TurnDots phase="working" />}
            </span>
          ) : undefined
        }
        menu={menu}
        addMenu={addMenu}
      />
      {open && (
        <div className={cn('kettu-host-body', away && 'kettu-ab-off')}>
          <HostBots hostId={hostId} away={away} />
        </div>
      )}
    </div>
  )
})

/** One computer's Projects (and optional per-host Pinned) subsection inside the Projects explorer view. */
const ActivityProjectHostGroup = memo(function ActivityProjectHostGroup({
  hostId,
  index,
  projects,
  allProjects,
  nameHints,
  shownBotIds,
  statusMatches,
  includePins,
  onEdit,
  onImport,
  onArchive,
  onRemove,
  onCreateGroup,
}: {
  hostId: string | null
  index: number
  projects: readonly Project[]
  allProjects: readonly Project[]
  nameHints: ReadonlyMap<string, string>
  shownBotIds: ReadonlySet<string> | undefined
  statusMatches?: SidebarStatusMatches | null
  includePins: boolean
  onEdit: (project: Project) => void
  onImport: (project: Project) => void
  onArchive: (project: Project) => void
  onRemove: (project: Project) => void
  onCreateGroup: (hostId: string | null, assignProject?: Project) => void
}) {
  const { t } = useTranslation(['sidebar', 'bots', 'settings'])
  const otherHost = useOtherHost(hostId)
  const away = isAway(otherHost?.connection ?? null)
  const wslHost = otherHost?.wsl ? otherHost : null
  const own = useMemo(
    () => projects.filter((project) => hostOfPath(project.path) === hostId),
    [projects, hostId],
  )
  const groups = useProjectsStore((s) => hostProjectGroups(s.projectGroups, hostId))
  const canCreateGroup = useProjectsStore(
    (s) => !away && canManageProjectGroups(s.projectGroups, hostId),
  )
  const canSortPinned = useProjectsStore((s) =>
    canSortPinnedSessions(s.noProjects[noProjectKey(null)]),
  )
  const projectSort = useViewStore((s) => s.projectSort)
  const sessionStatusFilters = useViewStore((s) => s.sessionStatusFilters)
  const scratch = useHasNoProjectRow(hostId)
  const noProjPinned = useProjectsStore((s) => noProjectPinned(s.noProjects, hostId))
  const pinnedRows = useSessionsStore((s) => {
    const nodes = pinnedTree(s.byId).filter(
      (node) =>
        hostOfSession(node.summary) === hostId &&
        !isSessionInArchivedProject(node.summary, allProjects),
    )
    if (sessionStatusFilters.length === 0) return nodes.length > 0
    return (
      filterSidebarRowsByStatus(
        nodes.map((node): SidebarRow => ({ kind: 'session', id: node.summary.id, node })),
        sessionStatusFilters,
        { away },
      ).length > 0
    )
  })
  const pinnedTaskRows = useTasksStore((s) => {
    const list = pinnedTasks(s.summaries).filter((task) => {
      if (hostOfPath(task.projectPath) !== hostId) return false
      const owner = findProjectForPath(allProjects, task.projectPath)
      return !(owner && isProjectArchived(owner))
    })
    if (sessionStatusFilters.length === 0) return list.length > 0
    return (
      filterSidebarRowsByStatus(
        list.map((task): SidebarRow => ({ kind: 'task', id: task.id, task })),
        sessionStatusFilters,
        { away },
      ).length > 0
    )
  })
  const key = hostGroup(hostId)
  const open = useViewStore((s) => !s.collapsedProjects[key])
  const label = useHostLabel(hostId)
  const { open: openProject, dialog: projectDialog } = useOpenProject(hostId)
  const handleToggle = useCallback(() => toggleGroup(key), [key])
  const hostAwayList = useMemo(
    () => (hostId !== null && away ? [hostId] : undefined),
    [hostId, away],
  )
  const visibleOwn = useMemo(
    () =>
      statusMatches ? own.filter((project) => statusMatches.projectPaths.has(project.path)) : own,
    [own, statusMatches],
  )
  const visibleGroups = useMemo(() => {
    if (!statusMatches) return groups
    const activeGroupIds = new Set(
      visibleOwn.filter((project) => project.pinnedAt == null).map((project) => project.groupId),
    )
    return groups.filter((group) => activeGroupIds.has(group.id))
  }, [groups, statusMatches, visibleOwn])
  const visibleScratch = scratch && (!statusMatches || statusMatches.scratchHosts.has(hostId))
  const hasPinnedRows = pinnedRows || pinnedTaskRows
  const hasPins =
    visibleOwn.some((project) => project.pinnedAt != null) ||
    (visibleScratch && noProjPinned) ||
    hasPinnedRows
  const hasShownPins = includePins && hasPins
  const hasProjects =
    visibleOwn.some((project) => project.pinnedAt == null) ||
    visibleGroups.length > 0 ||
    (visibleScratch && !noProjPinned)

  const hostGroupScope = useMemo(() => {
    const groupIds = new Set(visibleGroups.map((group) => group.id))
    const customGroupKeys = visibleGroups.map((group) => projectGroupCollapseKey(hostId, group.id))
    const scopedProjects = includePins
      ? visibleOwn
      : visibleOwn.filter((project) => project.pinnedAt == null)
    const nestedProjectKeys = new Set<string>()
    for (const project of scopedProjects) {
      if (project.pinnedAt == null && project.groupId && groupIds.has(project.groupId)) {
        nestedProjectKeys.add(project.path)
      }
    }
    const includeNoProject = visibleScratch && (includePins || !noProjPinned)
    return collectSidebarCollapsibleScope({
      projectKeys: scopedProjects.map((project) => project.path),
      customGroupKeys,
      nestedProjectKeys,
      pinnedGroupKey: null,
      noProjectGroupKey: includeNoProject ? noProjectGroup(hostId) : null,
      noProjectNestedInPinned: false,
    })
  }, [visibleGroups, hostId, includePins, noProjPinned, visibleOwn, visibleScratch])
  const anyHostGroupOpen = useViewStore((s) =>
    hasAnyOpenSidebarGroup(s.collapsedProjects, hostGroupScope),
  )
  const anyHostGroupCollapsed = useViewStore((s) =>
    hasAnyCollapsedSidebarGroup(s.collapsedProjects, hostGroupScope),
  )

  const startSession = () => {
    const first = own.find((project) => !project.missing)
    if (first) newSession(first.path, false, hostId)
    else newSession(null, true, hostId)
  }

  const menu = () => (
    <>
      <LocateSessionMenuItem />
      <DropdownMenuSeparator />
      <ProjectSortMenuItems value={projectSort} onChange={setProjectSort} />
      <SidebarViewMenuItems />
      {includePins && canSortPinned && hasPinnedRows && (
        <>
          <DropdownMenuSeparator />
          <HostPinnedSortMenuItems />
        </>
      )}
      <DropdownMenuSeparator />
      <SidebarPinsMenu />
      <DropdownMenuSeparator />
      <SidebarBotsMenu />
      <DropdownMenuSeparator />
      {canCreateGroup && (
        <DropdownMenuItem onClick={() => onCreateGroup(hostId)}>
          <MenuGlyph icon={Layers01Icon} />
          {t('projectGroup.menu.newGroup')}
        </DropdownMenuItem>
      )}
      <DropdownMenuItem
        disabled={hostGroupScope.allKeys.length === 0 || !anyHostGroupOpen}
        onClick={() => setAllGroupsCollapsed(hostGroupScope.allKeys, true)}
      >
        <MenuGlyph icon={UnfoldLessIcon} />
        {t('nav.collapseAllGroups')}
      </DropdownMenuItem>
      <DropdownMenuItem
        disabled={hostGroupScope.allKeys.length === 0 || !anyHostGroupCollapsed}
        onClick={() => setAllGroupsCollapsed(hostGroupScope.allKeys, false)}
      >
        <MenuGlyph icon={UnfoldMoreIcon} />
        {t('nav.expandAllGroups')}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      {wslHost && wslHost.connection.state !== 'stopped' && (
        <DropdownMenuItem
          onClick={() =>
            void (wslHost.connection.state === 'offline'
              ? window.kettu.hosts.wakeWsl(wslHost.id)
              : window.kettu.hosts.disconnectWsl(wslHost.id))
          }
        >
          <MenuGlyph icon={Settings02Icon} />
          {wslHost.connection.state === 'offline'
            ? t('settings:hosts.page.wsl.wake')
            : t('settings:hosts.page.wsl.disconnect')}
        </DropdownMenuItem>
      )}
      {hostId !== null && <RemoteDesktopMenuItem hostId={hostId} hostName={label} online={!away} />}
      <DropdownMenuItem
        onClick={() =>
          hostId === null ? openSettings('hosts') : openSettingsItem('hosts', hostId)
        }
      >
        <MenuGlyph icon={Settings02Icon} />
        {t('hosts.settings')}
      </DropdownMenuItem>
    </>
  )
  const addMenu = away
    ? undefined
    : () => (
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('hosts.newOn', { name: label })}</DropdownMenuLabel>
          <DropdownMenuItem onClick={startSession}>
            <MenuGlyph icon={PencilEdit02Icon} />
            {t('nav.newSession')}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => openBotEditor(null, { hostId })}>
            <MenuGlyph icon={RoboticIcon} />
            {t('bots:sidebar.newOn')}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={openProject}>
            <MenuGlyph icon={FolderAddIcon} />
            {t('nav.openProject')}
          </DropdownMenuItem>
        </DropdownMenuGroup>
      )

  if (statusMatches && !hasShownPins && !hasProjects) {
    return null
  }

  return (
    <SortableGroup
      id={key}
      index={index}
      disabled={Boolean(statusMatches)}
      as="section"
      label={label}
      className="kettu-ab-sub"
    >
      {(handleRef) => (
        <div data-off={away ? '' : undefined}>
          <HostHeading
            hostId={hostId}
            open={open}
            onToggle={handleToggle}
            handleRef={handleRef}
            status={
              !open && (
                <FoldedHostStatus
                  hostId={hostId}
                  projects={own}
                  away={away}
                  includePins={includePins}
                />
              )
            }
            menu={menu}
            addMenu={addMenu}
          />
          {open && (
            <div className={cn('kettu-host-body', away && 'kettu-ab-off')}>
              {includePins && (
                <PinnedGroup
                  projects={own}
                  allProjects={allProjects}
                  nameHints={nameHints}
                  shownBotIds={shownBotIds}
                  hostId={hostId}
                  away={hostAwayList}
                  statusMatches={statusMatches}
                  onEdit={onEdit}
                  onImport={onImport}
                  onArchive={onArchive}
                  onRemove={onRemove}
                  onCreateGroup={onCreateGroup}
                />
              )}
              {hasProjects && (
                <div className="kettu-host-projects" role="group" aria-label={t('nav.projects')}>
                  <ProjectList
                    projects={own}
                    noProjectPinned={noProjPinned}
                    projectSort={projectSort}
                    nameHints={nameHints}
                    shownBotIds={shownBotIds}
                    statusMatches={statusMatches}
                    onEdit={onEdit}
                    onImport={onImport}
                    onArchive={onArchive}
                    onRemove={onRemove}
                    onCreateGroup={onCreateGroup}
                    hostId={hostId}
                    away={away}
                  />
                </div>
              )}
              {!statusMatches && !hasShownPins && !hasProjects && <HostEmpty />}
            </div>
          )}
          {projectDialog}
        </div>
      )}
    </SortableGroup>
  )
})

/** Summary metadata (count and folded status signals) for the top-level Pinned explorer view. */
function useTopPinnedSummary({
  enabled,
  folded,
  projects,
  allProjects,
  hosts,
  away,
  statusMatches,
}: {
  enabled: boolean
  folded: boolean
  projects: readonly Project[]
  allProjects: readonly Project[]
  hosts: readonly (string | null)[] | null
  away: readonly string[]
  statusMatches: SidebarStatusMatches | null
}) {
  const noProjects = useProjectsStore((s) => s.noProjects)
  const sessionStatusFilters = useViewStore((s) => s.sessionStatusFilters)
  const hostScope = useMemo(() => hosts ?? [null], [hosts])
  const awaySet = useMemo(() => new Set(away), [away])
  const scratchHosts = useSessionsStore(
    useShallow((s) => (enabled ? hostsWithNoProjectSessions(s.byId, hostScope) : [])),
  )
  const scratchDraftHostsKey = useDraftedSelector(
    (ids) =>
      enabled
        ? hostScope
            .filter((h) => ids.has(newSessionDraftId({ noProject: true, hostId: h })))
            .map((h) => h ?? 'local')
            .join('\0')
        : '',
    '',
  )
  const folders = useMemo(() => {
    if (!enabled) return []
    const draftedHostKeys = scratchDraftHostsKey ? new Set(scratchDraftHostsKey.split('\0')) : null
    const base = pinnedFolders(projects, noProjects, hosts ?? undefined).filter(
      (folder) =>
        folder.project ||
        scratchHosts.includes(folder.hostId) ||
        Boolean(draftedHostKeys?.has(folder.hostId ?? 'local')),
    )
    if (!statusMatches) return base
    return base.filter((folder) =>
      folder.project
        ? statusMatches.projectPaths.has(folder.project.path)
        : statusMatches.scratchHosts.has(folder.hostId),
    )
  }, [enabled, projects, noProjects, hosts, scratchHosts, scratchDraftHostsKey, statusMatches])

  const summaries = useSessionsStore(useShallow((s) => (enabled ? pinnedSummaries(s.byId) : [])))
  const pinnedSessions = useMemo(() => {
    if (!enabled) return []
    const nodes = pinnedTree(Object.fromEntries(summaries.map((x) => [x.id, x]))).filter(
      (node) =>
        (!hosts || hosts.includes(hostOfSession(node.summary))) &&
        !isSessionInArchivedProject(node.summary, allProjects),
    )
    if (sessionStatusFilters.length === 0) return nodes
    return filterSidebarRowsByStatus(
      nodes.map((node): SidebarRow => ({ kind: 'session', id: node.summary.id, node })),
      sessionStatusFilters,
      {
        away: (row) => {
          const h = row.kind === 'session' ? hostOfSession(row.node.summary) : null
          return h !== null && awaySet.has(h)
        },
      },
    ).flatMap((row) => (row.kind === 'session' ? [row.node] : []))
  }, [enabled, summaries, hosts, allProjects, sessionStatusFilters, awaySet])

  const tasks = useTasksStore(
    useShallow((s) => {
      if (!enabled) return []
      const list = pinnedTasks(s.summaries).filter((task) => {
        if (hosts && !hosts.includes(hostOfPath(task.projectPath))) return false
        const owner = findProjectForPath(allProjects, task.projectPath)
        return !(owner && isProjectArchived(owner))
      })
      if (sessionStatusFilters.length === 0) return list
      return filterSidebarRowsByStatus(
        list.map((task): SidebarRow => ({ kind: 'task', id: task.id, task })),
        sessionStatusFilters,
        {
          away: (row) => {
            const h = row.kind === 'task' ? hostOfPath(row.task.projectPath) : null
            return h !== null && awaySet.has(h)
          },
        },
      ).flatMap((row) => (row.kind === 'task' ? [row.task] : []))
    }),
  )

  const pinnedProjectKeys = useMemo(
    () =>
      new Set(
        folders
          .filter(
            (folder) => folder.project && !(folder.hostId !== null && awaySet.has(folder.hostId)),
          )
          .map((folder) => normalizeProjectPathKey(folder.project!.path)),
      ),
    [folders, awaySet],
  )
  const pinnedScratchHostSet = useMemo(
    () =>
      new Set(
        folders
          .filter((f) => !f.project && !(f.hostId !== null && awaySet.has(f.hostId)))
          .map((f) => f.hostId),
      ),
    [folders, awaySet],
  )

  const signalsActive = enabled && folded
  const routineSignals = useRoutinesStore(
    useShallow((s): [boolean, boolean] => {
      if (!signalsActive) return [false, false]
      const { hasWaiting, hasRunning } = collectScopedProjectRoutineSignals({
        order: s.order,
        byId: s.byId,
        projects,
        allProjects,
        hosts: hostScope,
        away,
        pinScope: 'pinned',
        hostOfRoutine: routineHost,
        hostOfPath,
      })
      return [hasWaiting, hasRunning]
    }),
  )

  const [sessionHasWaiting, sessionHasRunning] = useSessionsStore(
    useShallow((s): [boolean, boolean] => {
      if (!signalsActive) return [false, false]
      let waiting = false
      let running = false
      for (const node of pinnedSessions) {
        const h = hostOfSession(node.summary)
        if (h !== null && awaySet.has(h)) continue
        const status = collapsedFolderStatus([node], { collapsed: true })
        if (status?.hasWaiting) waiting = true
        if (status?.hasRunning) running = true
      }
      for (const task of tasks) {
        const h = hostOfPath(task.projectPath)
        if (h !== null && awaySet.has(h)) continue
        if (task.status === 'running' && task.needsYou && !task.error) waiting = true
        if (task.status === 'running') running = true
      }
      if (!waiting || !running) {
        const ownership = getProjectOwnershipIndex(allProjects)
        for (const summary of Object.values(s.byId)) {
          if (summary.archivedAt !== null || summary.settledAt != null) continue
          if (summary.origin === 'bot_main' || summary.origin === 'routine') continue
          const owner = summary.scratch ? undefined : ownership.ownerForSession(summary)
          const inPinnedProject =
            owner !== undefined && pinnedProjectKeys.has(normalizeProjectPathKey(owner.path))
          const inPinnedScratch =
            summary.scratch && pinnedScratchHostSet.has(hostOfSession(summary))
          if (!inPinnedProject && !inPinnedScratch) continue
          if (summary.status === 'awaiting_permission' || summary.permissionCount > 0) {
            waiting = true
          }
          if (summary.status === 'running' || summary.status === 'starting') {
            running = true
          }
          if (waiting && running) break
        }
      }
      return [waiting, running]
    }),
  )

  return {
    count: folders.length + pinnedSessions.length + tasks.length,
    rowCount: pinnedSessions.length + tasks.length,
    hasWaiting: sessionHasWaiting || routineSignals[0],
    hasRunning: sessionHasRunning || routineSignals[1],
  }
}

/** Folded status signals (waiting / running) across all projects rendered inside the Projects view. */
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
        if (task.pinnedAt || task.archivedAt) continue
        const owner = ownership.ownerForPath(task.projectPath)
        if (!owner || !scopedProjectKeys.has(normalizeProjectPathKey(owner.path))) continue
        if (task.status === 'running' && task.needsYou && !task.error) waiting = true
        if (task.status === 'running') running = true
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
        if (summary.archivedAt !== null || summary.settledAt != null) continue
        if (summary.origin === 'bot_main' || summary.origin === 'routine') continue
        const h = hostOfSession(summary)
        if (!hostSet.has(h) || (h !== null && awaySet.has(h))) continue
        const owner = summary.scratch ? undefined : ownership.ownerForSession(summary)
        const inScope = summary.scratch
          ? includePins || !noProjectPinned(noProjects, h)
          : owner !== undefined && scopedProjectKeys.has(normalizeProjectPathKey(owner.path))
        if (!inScope) continue
        if (summary.status === 'awaiting_permission' || summary.permissionCount > 0) {
          waiting = true
        }
        if (summary.status === 'running' || summary.status === 'starting') {
          running = true
        }
        if (waiting && running) break
      }
      return [waiting, running]
    }),
  )

  const routineSignals = useRoutinesStore(
    useShallow((s): [boolean, boolean] => {
      if (!active) return [false, false]
      const { hasWaiting, hasRunning } = collectScopedProjectRoutineSignals({
        order: s.order,
        byId: s.byId,
        projects,
        allProjects,
        hosts,
        away,
        pinScope: includePins ? 'all' : 'unpinned',
        hostOfRoutine: routineHost,
        hostOfPath,
      })
      return [hasWaiting, hasRunning]
    }),
  )

  return {
    hasWaiting: taskSignals[0] || sessionSignals[0] || routineSignals[0],
    hasRunning: taskSignals[1] || sessionSignals[1] || routineSignals[1],
  }
}

/**
 * Explorer panel displayed beside the Activity bar: computer switcher on top, collapsible views
 * (Needs you, Bot, Pinned, Projects) separated by draggable 1 px / 3 px sashes with independent
 * scroll regions, and notice/update cards at full panel width at the foot.
 */
export function ActivityPanel() {
  const { t } = useTranslation(['sidebar', 'bots', 'common'])
  const panelRef = useRef<HTMLDivElement>(null)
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
  const shownHostList = useMemo(() => hosts ?? [null], [hosts])
  const isAllComputers = hosts !== null && hosts.length > 1
  const singleHostId = hosts ? (hosts[0] ?? null) : null
  const singleRemoteHost = useOtherHost(isAllComputers ? null : singleHostId)
  const singleHostAway = !isAllComputers && isAway(singleRemoteHost?.connection ?? null)

  const away = useMemo(
    () => others.filter((host) => isAway(host.connection)).map((host) => host.id),
    [others],
  )
  const shownBotKey = useBotsStore((s) => shownProjectBotIdsKey(s.byId))
  const shownBotIds = useMemo(() => parseShownProjectBotIds(shownBotKey), [shownBotKey])
  const sidebarPins = useSettingsStore((s) => s.settings.appearance.sidebarPins)
  const sidebarBots = useSettingsStore((s) => s.settings.appearance.sidebarBots)
  const pinsPlacement = resolveSidebarPinsPlacement({ hosts, sidebarPins })
  const botsPlacement = resolveSidebarBotsPlacement({ hosts, sidebarBots })
  const globalPins = sidebarPins === 'global'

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

  // Fold states: share single-host Bots, global Bots and top Pinned with Classic; persist others per client.
  const activityCollapsed = useViewStore((s) => s.activityViewCollapsed)
  const singleBotsOpen = useViewStore((s) => isBotsGroupOpen(s.collapsedProjects, singleHostId))
  const globalBotsOpen = useViewStore((s) => isGlobalBotsGroupOpen(s.collapsedProjects))
  const pinnedOpen = useViewStore((s) => !s.collapsedProjects[PINNED_GROUP])

  const statusMatches = useSidebarStatusMatches({
    projects: visibleProjects,
    allProjects: projects,
    hosts: shownHostList,
    away,
    shownBotIds,
  })
  const sessionStatusFilters = useViewStore((s) => s.sessionStatusFilters)
  const hasActiveViewOptions = useViewStore(selectHasActiveSidebarViewOptions)
  const awaySet = useMemo(() => new Set(away), [away])
  const needsYouRows = useNeedsYouRows(hosts ?? [], away)
  const showNeedsYou = hosts !== null && needsYouRows.length > 0
  const botsSummary = useBotsSectionSummary(shownHostList, away)
  const showBots = botsSummary.loaded
  const topPinnedSummary = useTopPinnedSummary({
    enabled: pinsPlacement === 'top',
    folded: !pinnedOpen,
    projects: visibleProjects,
    allProjects: projects,
    hosts,
    away,
    statusMatches,
  })
  const showTopPinned = pinsPlacement === 'top' && topPinnedSummary.count > 0

  const needsYouOpen = !activityCollapsed.needsYou
  const botsOpen =
    botsPlacement === 'global'
      ? globalBotsOpen
      : isAllComputers
        ? !activityCollapsed.bots
        : singleBotsOpen
  const projectsOpen = !activityCollapsed.projects

  // Projects header count, collapse-all scope, and folded signals.
  const projectSort = useViewStore((s) => s.projectSort)
  const [projectsViewOpen, setProjectsViewOpen] = useState(false)
  const [pinnedMenuOpen, setPinnedMenuOpen] = useState(false)
  const [pinnedMenuMounted, setPinnedMenuMounted] = useState(false)
  if (pinnedMenuOpen && !pinnedMenuMounted) setPinnedMenuMounted(true)
  const [botsMenuOpen, setBotsMenuOpen] = useState(false)
  const [botsMenuMounted, setBotsMenuMounted] = useState(false)
  if (botsMenuOpen && !botsMenuMounted) setBotsMenuMounted(true)
  const [botsAddOpen, setBotsAddOpen] = useState(false)

  const projectGroupsMap = useProjectsStore((s) => s.projectGroups)
  const noProjects = useProjectsStore((s) => s.noProjects)
  const singleScratch = useHasNoProjectRow(isAllComputers ? null : singleHostId)
  const singleNoProjPinned = useProjectsStore((s) =>
    noProjectPinned(s.noProjects, isAllComputers ? null : singleHostId),
  )

  const shownProjects = useMemo(() => {
    const hostSet = new Set(shownHostList)
    return visibleProjects.filter((project) => {
      if (!hostSet.has(hostOfPath(project.path))) return false
      if (pinsPlacement === 'top' && project.pinnedAt != null) return false
      if (statusMatches && !statusMatches.projectPaths.has(project.path)) return false
      return true
    })
  }, [visibleProjects, shownHostList, pinsPlacement, statusMatches])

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
        if (pinsPlacement === 'top' && p.pinnedAt != null) continue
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
    pinsPlacement,
    isAllComputers,
    singleScratch,
    singleNoProjPinned,
    singleHostId,
    statusMatches,
  ])
  const anyProjectOpen = useViewStore((s) =>
    hasAnyOpenSidebarGroup(s.collapsedProjects, projectsCollapseScope),
  )
  const anyProjectCollapsed = useViewStore((s) =>
    hasAnyCollapsedSidebarGroup(s.collapsedProjects, projectsCollapseScope),
  )
  const projectsFoldedSignals = useProjectsFoldedSignals({
    active: !projectsOpen,
    hosts: shownHostList,
    away,
    projects: visibleProjects,
    allProjects: projects,
    includePins: pinsPlacement === 'byHost',
  })

  // Shared project dialogs (same single-instance pattern as SidebarList).
  const [importing, setImporting] = useState<{ project: Project; open: boolean } | null>(null)
  const [editing, setEditing] = useState<{ path: string; open: boolean } | null>(null)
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
    (project: Project) => setImporting({ project, open: true }),
    [],
  )
  const editProject = useCallback(
    (project: Project) => setEditing({ path: project.path, open: true }),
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
  const editingProject = editing
    ? (projects.find((item) => item.path === editing.path) ?? null)
    : null

  // Bot header controls.
  const botDensity = useViewStore((s) => s.botDensity)
  const canSortPinned = canSortPinnedSessions(noProjects[noProjectKey(null)])
  const pinnedSortMode: PinnedSessionSortMode =
    noProjects[noProjectKey(null)]?.pinnedSessionSort ?? 'pin'
  const showPinnedSortControl = canSortPinned && topPinnedSummary.rowCount > 0
  const showPinnedPlacementControl = isAllComputers
  const showPinnedHeaderMenu = showPinnedSortControl || showPinnedPlacementControl

  // Ordered visible views for flex distribution & sash dragging.
  const orderedViews = useMemo(() => {
    const openMap: Record<ActivityViewId, boolean> = {
      needsYou: needsYouOpen,
      bots: botsOpen,
      pinned: pinnedOpen,
      projects: projectsOpen,
    }
    return resolveActivityExplorerViewOrder({
      showNeedsYou,
      showBots,
      showTopPinned,
      botsAboveNeedsYou: botsPlacement === 'global',
    }).map((id) => ({ id, open: openMap[id] }))
  }, [
    showNeedsYou,
    needsYouOpen,
    showBots,
    botsOpen,
    showTopPinned,
    pinnedOpen,
    projectsOpen,
    botsPlacement,
  ])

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
  const showProjectsViewControl =
    shownProjects.length > 0 ||
    visibleProjects.length > 0 ||
    singleScratch ||
    singleHostGroups.length > 0 ||
    hasActiveViewOptions
  const hasMatchingByHostPinnedRow = useSessionsStore((s) => {
    if (!isAllComputers || pinsPlacement !== 'byHost' || sessionStatusFilters.length === 0) {
      return false
    }
    const nodes = pinnedTree(s.byId).filter(
      (node) =>
        shownHostList.includes(hostOfSession(node.summary)) &&
        !isSessionInArchivedProject(node.summary, projects),
    )
    return (
      filterSidebarRowsByStatus(
        nodes.map((node): SidebarRow => ({ kind: 'session', id: node.summary.id, node })),
        sessionStatusFilters,
        {
          away: (row) => {
            const h = row.kind === 'session' ? hostOfSession(row.node.summary) : null
            return h !== null && awaySet.has(h)
          },
        },
      ).length > 0
    )
  })
  const hasMatchingByHostPinnedTask = useTasksStore((s) => {
    if (!isAllComputers || pinsPlacement !== 'byHost' || sessionStatusFilters.length === 0) {
      return false
    }
    const list = pinnedTasks(s.summaries).filter((task) => {
      if (!shownHostList.includes(hostOfPath(task.projectPath))) return false
      const owner = findProjectForPath(projects, task.projectPath)
      return !(owner && isProjectArchived(owner))
    })
    return (
      filterSidebarRowsByStatus(
        list.map((task): SidebarRow => ({ kind: 'task', id: task.id, task })),
        sessionStatusFilters,
        {
          away: (row) => {
            const h = row.kind === 'task' ? hostOfPath(row.task.projectPath) : null
            return h !== null && awaySet.has(h)
          },
        },
      ).length > 0
    )
  })
  const hasProjectsViewMatches =
    statusMatches === null ||
    shownProjects.length > 0 ||
    (isAllComputers
      ? shownHostList.some(
          (h) =>
            statusMatches.scratchHosts.has(h) &&
            (pinsPlacement === 'byHost' || !noProjectPinned(noProjects, h)),
        ) ||
        hasMatchingByHostPinnedRow ||
        hasMatchingByHostPinnedTask
      : !singleNoProjPinned && singleScratch && statusMatches.scratchHosts.has(singleHostId))

  const pinnedHeaderMenuItems =
    pinnedMenuMounted || showPinnedHeaderMenu ? (
      <>
        {showPinnedSortControl && (
          <PinnedSortMenuItems
            value={pinnedSortMode}
            onChange={(next) =>
              useProjectsStore
                .getState()
                .setPinnedSessionSort(next)
                .catch((error: unknown) =>
                  toast(errorMessage(error), undefined, { tone: 'warning' }),
                )
            }
          />
        )}
        {showPinnedSortControl && showPinnedPlacementControl && <DropdownMenuSeparator />}
        {showPinnedPlacementControl && <SidebarPinsMenu />}
      </>
    ) : null

  const densityShort = t(`activityBar.densityShort.${botDensity}`)
  const densityLabel = t('activityBar.densityTooltip', {
    label: t(`bots:sidebar.density.${botDensity}`),
  })
  const toggleAllProjectsLabel = anyProjectOpen
    ? t('activityBar.collapseAllProjects')
    : t('activityBar.expandAllProjects')

  return (
    <div
      ref={panelRef}
      className="kettu-ab-panel kettu-side-list"
      role="presentation"
      onKeyDown={moveRowFocus}
    >
      <AutoFollowActiveSession />
      {loaded && sidebarView !== 'activity' && (
        <SidebarTabStopSync
          projects={projects}
          hosts={hosts}
          away={away}
          shownBotIds={shownBotIds}
          globalPins={globalPins}
        />
      )}
      <div className="ui-as-side__ws">
        <HostSwitcher />
      </div>
      <HostSwitchBar />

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
          {viewLayouts.map((layout, viewIndex) => {
            const sashDraggable = canDragSash(viewIndex)
            const sashActive = activeSashIndex === viewIndex

            if (layout.id === 'needsYou') {
              return (
                <ExplorerViewSection
                  key="needsYou"
                  id="needsYou"
                  name={t('needsYou.label')}
                  count={needsYouRows.length}
                  open={needsYouOpen}
                  sizing={layout.mode}
                  height={layout.height}
                  sashDraggable={sashDraggable}
                  sashActive={sashActive}
                  foldedSummary={<FoldedViewSignals hasWaiting hasRunning={false} />}
                  sectionRef={(el) => {
                    viewElsRef.current.needsYou = el
                  }}
                  onToggle={() => setActivityViewCollapsed('needsYou', needsYouOpen)}
                  onSashPointerDown={(e) => startSashDrag(viewIndex, e)}
                  onSashDoubleClick={resetSashHeights}
                  onSashKeyDown={(e) => handleSashKeyDown(viewIndex, e)}
                >
                  <NeedsYouRows rows={needsYouRows} showHost={showsHostAcrossHosts(hosts)} />
                </ExplorerViewSection>
              )
            }

            if (layout.id === 'bots') {
              const showBotsSizeControl = botsSummary.totalCount > 0
              const showBotsHeaderMenu = showBotsSizeControl || isAllComputers
              const botsHeaderMenuItems = showBotsHeaderMenu ? (
                <>
                  {showBotsSizeControl && (
                    <BotSizeMenuItems value={botDensity} onChange={setBotDensity} />
                  )}
                  {showBotsSizeControl && isAllComputers && <DropdownMenuSeparator />}
                  {isAllComputers && <SidebarBotsMenu />}
                </>
              ) : null
              return (
                <ExplorerViewSection
                  key="bots"
                  id="bots"
                  name={t('bots:sidebar.section')}
                  count={botsSummary.totalCount > 0 ? botsSummary.totalCount : null}
                  open={botsOpen}
                  sizing={layout.mode}
                  height={layout.height}
                  sashDraggable={sashDraggable}
                  sashActive={sashActive}
                  menuOpen={botsMenuOpen || botsAddOpen}
                  foldedSummary={
                    <FoldedViewSignals
                      hasWaiting={botsSummary.hasWaiting}
                      hasRunning={botsSummary.hasRunning}
                    />
                  }
                  headerContextMenu={botsHeaderMenuItems ?? undefined}
                  tools={
                    <>
                      {showBotsSizeControl && (
                        <Tooltip>
                          <TooltipTrigger
                            delay={400}
                            render={
                              <button
                                type="button"
                                tabIndex={-1}
                                aria-label={densityLabel}
                                onClick={() => setBotDensity(NEXT_DENSITY[botDensity])}
                                className="kettu-ab-dens"
                              />
                            }
                          >
                            {densityShort}
                          </TooltipTrigger>
                          <TooltipContent side="bottom">{densityLabel}</TooltipContent>
                        </Tooltip>
                      )}
                      {isAllComputers && (
                        <DropdownMenu
                          open={botsMenuOpen}
                          onOpenChange={setBotsMenuOpen}
                          onOpenChangeComplete={(next) => {
                            if (!next) setBotsMenuMounted(false)
                          }}
                        >
                          <DropdownMenuTrigger
                            render={
                              <button
                                type="button"
                                tabIndex={-1}
                                aria-label={t('bots:sidebar.placementLabel')}
                                title={t('bots:sidebar.placementLabel')}
                                className="kettu-ab-tool"
                              />
                            }
                          >
                            <Glyph icon={MoreHorizontalIcon} size={13.5} />
                          </DropdownMenuTrigger>
                          {botsMenuMounted && (
                            <DropdownMenuContent align="end">
                              {botsHeaderMenuItems}
                            </DropdownMenuContent>
                          )}
                        </DropdownMenu>
                      )}
                      {isAllComputers && hosts ? (
                        <NewBotHostPickerButton
                          hosts={hosts}
                          buttonClassName="kettu-ab-tool"
                          align="end"
                          withTooltip
                          onOpenChange={setBotsAddOpen}
                        />
                      ) : (
                        !singleHostAway && (
                          <Tooltip>
                            <TooltipTrigger
                              delay={400}
                              render={
                                <button
                                  type="button"
                                  tabIndex={-1}
                                  aria-label={t('bots:sidebar.add')}
                                  onClick={() => openBotEditor(null, { hostId: singleHostId })}
                                  className="kettu-ab-tool"
                                />
                              }
                            >
                              <Glyph icon={Add01Icon} size={14} />
                            </TooltipTrigger>
                            <TooltipContent side="bottom">{t('bots:sidebar.add')}</TooltipContent>
                          </Tooltip>
                        )
                      )}
                    </>
                  }
                  sectionRef={(el) => {
                    viewElsRef.current.bots = el
                  }}
                  onToggle={() => {
                    if (botsPlacement === 'global') toggleGlobalBotsGroup()
                    else if (isAllComputers) setActivityViewCollapsed('bots', botsOpen)
                    else toggleBotsGroup(singleHostId)
                  }}
                  onSashPointerDown={(e) => startSashDrag(viewIndex, e)}
                  onSashDoubleClick={resetSashHeights}
                  onSashKeyDown={(e) => handleSashKeyDown(viewIndex, e)}
                >
                  <div className="ui-as-side__group">
                    {botsPlacement === 'global' && hosts ? (
                      <GlobalBotList hosts={hosts} away={away} />
                    ) : isAllComputers && hosts ? (
                      <div className="kettu-ab-hosts">
                        {hosts.map((h) => (
                          <ActivityBotHostGroup
                            key={h ?? THIS_COMPUTER}
                            hostId={h}
                            away={h !== null && away.includes(h)}
                          />
                        ))}
                      </div>
                    ) : (
                      <BotList hostId={singleHostId} away={singleHostAway} />
                    )}
                  </div>
                </ExplorerViewSection>
              )
            }

            if (layout.id === 'pinned') {
              return (
                <ExplorerViewSection
                  key="pinned"
                  id="pinned"
                  name={t('pinned.label')}
                  count={topPinnedSummary.count}
                  open={pinnedOpen}
                  sizing={layout.mode}
                  height={layout.height}
                  sashDraggable={sashDraggable}
                  sashActive={sashActive}
                  menuOpen={pinnedMenuOpen}
                  foldedSummary={
                    <FoldedViewSignals
                      hasWaiting={topPinnedSummary.hasWaiting}
                      hasRunning={topPinnedSummary.hasRunning}
                    />
                  }
                  headerContextMenu={showPinnedHeaderMenu ? pinnedHeaderMenuItems : undefined}
                  tools={
                    showPinnedHeaderMenu ? (
                      <DropdownMenu
                        open={pinnedMenuOpen}
                        onOpenChange={setPinnedMenuOpen}
                        onOpenChangeComplete={(next) => {
                          if (!next) setPinnedMenuMounted(false)
                        }}
                      >
                        <DropdownMenuTrigger
                          render={
                            <button
                              type="button"
                              tabIndex={-1}
                              aria-label={
                                showPinnedSortControl
                                  ? t('pinned.sortLabel')
                                  : t('pinned.placementLabel')
                              }
                              title={
                                showPinnedSortControl
                                  ? t('pinned.sortLabel')
                                  : t('pinned.placementLabel')
                              }
                              className="kettu-ab-tool"
                            />
                          }
                        >
                          <Glyph
                            icon={showPinnedSortControl ? ArrowUpDownIcon : MoreHorizontalIcon}
                            size={13.5}
                          />
                        </DropdownMenuTrigger>
                        {pinnedMenuMounted && (
                          <DropdownMenuContent align="end">
                            {pinnedHeaderMenuItems}
                          </DropdownMenuContent>
                        )}
                      </DropdownMenu>
                    ) : undefined
                  }
                  sectionRef={(el) => {
                    viewElsRef.current.pinned = el
                  }}
                  onToggle={() => toggleGroup(PINNED_GROUP)}
                  onSashPointerDown={(e) => startSashDrag(viewIndex, e)}
                  onSashDoubleClick={resetSashHeights}
                  onSashKeyDown={(e) => handleSashKeyDown(viewIndex, e)}
                >
                  <PinnedGroup
                    headless
                    projects={visibleProjects}
                    allProjects={projects}
                    nameHints={nameHints}
                    shownBotIds={shownBotIds}
                    hosts={hosts ?? undefined}
                    away={away}
                    statusMatches={statusMatches}
                    onEdit={editProject}
                    onImport={importSessions}
                    onArchive={archiveProject}
                    onRemove={removeProject}
                    onCreateGroup={createGroup}
                  />
                </ExplorerViewSection>
              )
            }

            // Projects explorer view (always present; takes remaining space when open).
            return (
              <ExplorerViewSection
                key="projects"
                id="projects"
                name={t('nav.projects')}
                count={shownProjects.length > 0 ? shownProjects.length : null}
                open={projectsOpen}
                sizing={layout.mode}
                height={layout.height}
                sashDraggable={sashDraggable}
                sashActive={sashActive}
                menuOpen={projectsViewOpen}
                syncScroll
                subHeader={
                  sessionStatusFilters.length > 0 ? (
                    <SidebarFilterBar className="kettu-filter-bar--activity" />
                  ) : undefined
                }
                foldedSummary={
                  <FoldedViewSignals
                    hasWaiting={projectsFoldedSignals.hasWaiting}
                    hasRunning={projectsFoldedSignals.hasRunning}
                  />
                }
                headerContextMenu={
                  showProjectsViewControl ||
                  canManageSingleGroups ||
                  projectsCollapseScope.allKeys.length > 0 ? (
                    <>
                      {showProjectsViewControl && (
                        <ProjectSortMenuItems value={projectSort} onChange={setProjectSort} />
                      )}
                      {showProjectsViewControl &&
                        (canManageSingleGroups || projectsCollapseScope.allKeys.length > 0) && (
                          <DropdownMenuSeparator />
                        )}
                      {canManageSingleGroups && (
                        <DropdownMenuItem onClick={() => createGroup(singleHostId)}>
                          <MenuGlyph icon={Layers01Icon} />
                          {t('projectGroup.menu.newGroup')}
                        </DropdownMenuItem>
                      )}
                      {projectsCollapseScope.allKeys.length > 0 && (
                        <>
                          <DropdownMenuItem
                            disabled={!anyProjectOpen}
                            onClick={() =>
                              setAllGroupsCollapsed(projectsCollapseScope.allKeys, true)
                            }
                          >
                            <MenuGlyph icon={UnfoldLessIcon} />
                            {t('nav.collapseAllGroups')}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            disabled={!anyProjectCollapsed}
                            onClick={() =>
                              setAllGroupsCollapsed(projectsCollapseScope.allKeys, false)
                            }
                          >
                            <MenuGlyph icon={UnfoldMoreIcon} />
                            {t('nav.expandAllGroups')}
                          </DropdownMenuItem>
                        </>
                      )}
                    </>
                  ) : undefined
                }
                headerEnd={
                  showSingleHostState && singleRemoteHost ? (
                    <span className="kettu-projects-state ml-auto">
                      <HostStateText host={singleRemoteHost} />
                    </span>
                  ) : undefined
                }
                tools={
                  showSingleHostState ? undefined : (
                    <>
                      {showProjectsViewControl && (
                        <SidebarViewButton
                          onOpenChange={setProjectsViewOpen}
                          className="kettu-ab-tool"
                        />
                      )}
                      <LocateCurrentSessionButton className="kettu-ab-tool" />
                      {projectsCollapseScope.allKeys.length > 0 && (
                        <Tooltip>
                          <TooltipTrigger
                            delay={400}
                            render={
                              <button
                                type="button"
                                tabIndex={-1}
                                data-toggle-all-groups=""
                                aria-label={toggleAllProjectsLabel}
                                onClick={() =>
                                  setAllGroupsCollapsed(
                                    projectsCollapseScope.allKeys,
                                    anyProjectOpen,
                                  )
                                }
                                className="kettu-ab-tool"
                              />
                            }
                          >
                            <Glyph
                              icon={anyProjectOpen ? MinusSignSquareIcon : PlusSignSquareIcon}
                              size={14}
                            />
                          </TooltipTrigger>
                          <TooltipContent side="bottom">{toggleAllProjectsLabel}</TooltipContent>
                        </Tooltip>
                      )}
                      {!singleHostAway && (
                        <AddProjectButton hostId={isAllComputers ? null : singleHostId} />
                      )}
                    </>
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
                <div className="ui-as-side__group" role="group" aria-label={t('nav.projects')}>
                  {isAllComputers && hosts ? (
                    <>
                      {!hasProjectsViewMatches && (
                        <span className="ui-as-side__empty">{t('view.noMatches')}</span>
                      )}
                      <SortableList
                        className="kettu-ab-hosts"
                        onMove={handleMoveHost}
                        onPress={toggleGroup}
                      >
                        {hosts.map((h, index) => (
                          <ActivityProjectHostGroup
                            key={h ?? THIS_COMPUTER}
                            hostId={h}
                            index={index}
                            projects={visibleProjects}
                            allProjects={projects}
                            nameHints={nameHints}
                            shownBotIds={shownBotIds}
                            statusMatches={statusMatches}
                            includePins={pinsPlacement === 'byHost'}
                            onEdit={editProject}
                            onImport={importSessions}
                            onArchive={archiveProject}
                            onRemove={removeProject}
                            onCreateGroup={createGroup}
                          />
                        ))}
                      </SortableList>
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
                            <HostEmpty />
                          ))}
                      <ProjectList
                        projects={singleHostProjects}
                        noProjectPinned={singleNoProjPinned}
                        projectSort={projectSort}
                        nameHints={nameHints}
                        shownBotIds={shownBotIds}
                        statusMatches={statusMatches}
                        onEdit={editProject}
                        onImport={importSessions}
                        onArchive={archiveProject}
                        onRemove={removeProject}
                        onCreateGroup={createGroup}
                        hostId={singleHostId}
                        away={singleHostAway}
                      />
                    </>
                  )}
                </div>
              </ExplorerViewSection>
            )
          })}
        </div>
      )}

      <div className="kettu-ab-panel__foot">
        <SidebarNotices />
      </div>

      {importing && (
        <ImportSessionsDialog
          project={importing.project}
          open={importing.open}
          onOpenChange={(open) => setImporting((prev) => (prev ? { ...prev, open } : prev))}
        />
      )}
      {editing && editingProject && (
        <EditProjectDialog
          project={editingProject}
          open={editing.open}
          onOpenChange={(open) => setEditing(open ? editing : { ...editing, open: false })}
          onRequestRemove={removeProject}
        />
      )}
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
