import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Add01Icon,
  ArrowRight01Icon,
  ArrowUpDownIcon,
  FolderAddIcon,
  Gps01Icon,
  Layers01Icon,
  MoreHorizontalIcon,
  PencilEdit02Icon,
  RoboticIcon,
  Settings02Icon,
  UnfoldLessIcon,
  UnfoldMoreIcon,
} from '@hugeicons/core-free-icons'
import { AnimatePresence } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type {
  AgentStatus,
  PinnedSessionSortMode,
  Project,
  ProjectGroup,
  SessionSortMode,
} from '@shared/agent-host'
import { isActiveBotRequest } from '@shared/bots'
import { projectGroupCollapseKey } from '@shared/project-groups'
import {
  decodeHostSidebarOrder,
  encodeHostSidebarOrder,
  type ProjectSortMode,
} from '@shared/project-sort'
import { collectCandidateTreeIds, collectFinishedArchivableIds } from '@shared/session-auto-archive'
import {
  isGloballyPinned,
  isProjectPinned,
  mergePinnedSessionOrder,
  reorderSectionRowIds,
} from '@shared/session-pin'
import {
  collectSidebarCollapsibleScope,
  hasAnyCollapsedSidebarGroup,
  hasAnyOpenSidebarGroup,
} from '@shared/sidebar-collapsed'
import { countDraftedRows, draftedIdsKeyForRows, prioritizeDraftRows } from '@shared/sidebar-drafts'
import { resetSidebarScrollForHostFilter } from '@shared/sidebar-glide'
import { resolveSidebarBotsPlacement } from '@shared/sidebar-bots'
import { resolveSidebarPinsPlacement } from '@shared/sidebar-pins'
import {
  filterSidebarRowsByStatus,
  orderSidebarRowsActiveFirst,
  shouldBypassSidebarRowLimit,
  type ActiveSessionOrderSnapshot,
} from '@shared/sidebar-view'
import { computeManualProjectMove } from '@shared/sidebar-sortable'
import { allTaskStepSessionIds } from '@shared/workflow-step-rows'
import { newSession } from '@renderer/app/actions'
import { retryHostState } from '@renderer/app/bootstrap'
import { RemoteDesktopMenuItem } from '@renderer/features/remote-desktop/remote-desktop-entry'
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
import { Button } from '@renderer/components/ui/button'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@renderer/components/ui/hover-card'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { HostSwitchBar } from '@renderer/features/account/host-switch'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { NO_PROJECT_ICON } from '@renderer/features/shell/no-project-icon'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { isBetaPromptEligible } from '@shared/updates'
import { BetaVerifyCard } from '@renderer/features/updates/beta-verify-card'
import { UpdateCardView } from '@renderer/features/updates/update-card'
import { FleetSidebarCard } from '@renderer/features/updates/fleet-sidebar-card'
import { NoticeCard } from '@renderer/features/updates/update-notice'
import { useUpdates } from '@renderer/features/updates/use-updates'
import { findBotWorkRequest } from '@renderer/lib/bot-ui-state'
import { errorMessage, hostAt, routineHost } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { useSameList } from '@renderer/lib/use-same-list'
import { useFleetSidebarSummary } from '@renderer/stores/fleet-updates'
import { useUpdatesStore } from '@renderer/stores/updates'
import { loadProjectRepositories } from '@renderer/stores/git'
import { isMultiRepoProject, isProjectRepository } from '@renderer/stores/project-repos'
import { isAway, shownHosts, useOtherHost, useOtherHosts } from '@renderer/stores/hosts'
import { useInsecureState } from '@renderer/stores/insecure-notice'
import {
  activeProjects,
  canManageProjectGroups,
  canReorderPinnedProjects,
  canSortNoProjectSessions,
  canSortPinnedSessions,
  canSortProjectSessions,
  findProjectForPath,
  hostProjectGroups,
  isProjectArchived,
  isSessionInArchivedProject,
  noProjectKey,
  noProjectPinned,
  ownedProjectFolders,
  pinnedFolderKey,
  pinnedFolders,
  pinnedProjectOrder,
  projectFolders,
  projectSessionSort,
  reorderPinnedProjectOrder,
  useProjectsStore,
} from '@renderer/stores/projects'
import {
  hostGroup,
  hostOfSession,
  hostOrderedSidebarEntries,
  hostsWithNoProjectSessions,
  keepSameNodes,
  noProjectGroup,
  pinnedSummaries,
  pinnedTree,
  projectGroupSummaries,
  projectSessionTree,
  groupSessionTree,
  reorderRowIds,
  sessionTree,
  sidebarTabStop,
  sortedSidebarRows,
  type SessionNode,
  type SidebarRow,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { registerSidebarSortGroup } from '@renderer/features/split/sidebar-reorder'
import { listedTasks, pinnedTasks, useTasksStore } from '@renderer/stores/tasks'
import { useRoutinesStore } from '@renderer/stores/routines'
import { useShowsHost } from '@renderer/stores/window-host'
import { isRunningTerminal, useTerminalsStore } from '@renderer/stores/terminals'
import { visibleBotsForHost } from '@shared/bot-sidebar-dedupe'
import { partitionSettledRows } from '@shared/session-settle'
import { selectProjectRoutines, selectProjectsRoutines } from '@shared/sidebar-project-routines'
import { shownProjectBotIdsKey, parseShownProjectBotIds, useBotsStore } from '@renderer/stores/bots'
import { useConfigSyncStore } from '@renderer/stores/config-sync'
import {
  openAgentSettings,
  openBotEditor,
  openSettings,
  openSettingsItem,
  PINNED_GROUP,
  selectHasActiveSidebarViewOptions,
  setProjectSort,
  setSettledExpanded,
  showAllRows,
  THIS_COMPUTER,
  toggleSettledExpanded,
  useViewStore,
} from '@renderer/stores/view'
import { dismissSignIn } from '@renderer/stores/sign-in-notice'
import { StarCard } from '@renderer/features/github-star/star-prompts'
import { IdleBotsCard } from '@renderer/features/bots/idle-bots-card'
import { useIdleBots } from '@renderer/features/bots/use-idle-bots'
import { newSessionDraftId, useDraftedSelector } from '@renderer/features/session/composer/drafts'
import { projectNameHints } from '@renderer/features/session/project-names'
import { ActivityView } from './activity-view'
import { AddProjectButton } from './add-project'
import { LocateCurrentSessionButton } from './locate-session'
import {
  locateCurrentSession,
  useActiveSessionLocateState,
  useAutoFollowActiveSession,
} from './reveal-session'
import { archiveFinishedSessions } from './archive-finished'
import { ArchiveProjectDialog } from './archive-project'
import { archiveProjectWithCheck, type ProjectArchiveWorkState } from './archive-project-actions'
import { EditProjectDialog } from './edit-project'
import { BotsGroup, GlobalBotsGroup, HostBots } from './bot-group'
import { SidebarBotsMenu } from './bot-menu'
import { BotWorkGroupRow } from './bot-work-group-row'
import { HostEmpty, HostHeading, HostStateText, NeedsYouGroup } from './host-groups'
import { useHostLabel } from './host-label'
import { RemoteHostPill } from './host-pill'
import { resolveRemoteHostPill, showsHostAcrossHosts } from './host-pill-model'
import { ImportSessionsDialog } from './import-sessions'
import { InsecureCard } from './insecure-card'
import { RemoteOfferCard } from './remote-offer-card'
import { useRemoteOffer } from './use-remote-offer'
import { usesModelProviders } from '@renderer/features/agents/readiness'
import { signInLabel, useNotices } from './notices'
import { ProxyNoticeCard } from './proxy-notice-card'
import { SignInAgentMark, SignInMarkStack } from './sign-in-mark'
import {
  NoProjectMenuItems,
  PinnedSortMenuItems,
  ProjectMenuItems,
  ProjectSortMenuItems,
  SidebarPinsMenuItems,
} from './project-menu'
import { useSettingsStore } from '@renderer/stores/settings'
import { CreateProjectGroupDialog } from './project-group-dialog'
import { ActivityGroupedProjectList, GroupedProjectList } from './project-group-list'
import { ProjectReposCard, ProjectRepoSummaryBadge } from './project-repos-card'
import {
  moveHost,
  moveRowFocus,
  setAllGroupsCollapsed,
  toggleGroup,
  useHasNoProjectDraft,
  useHasNoProjectRow,
} from './sidebar-group-actions'
import { RemoveProjectDialog } from './remove-project'
import { GroupRenameHints } from './rename-hints'
import { RenameScope } from './rename-scope'
import {
  collapsedFolderStatus,
  folderStatusText,
  type FolderIndicatorKind,
  type FolderStatus,
} from './folder-status'
import { MIN_HIDDEN_ROWS, resolveGroupRows, ROWS_SHOWN } from './row-limit'
import { RoutineRow } from './routine-row'
import { CollapsedFolderIndicator, RowEnd } from './session-indicator'
import { SessionRow } from './session-row'
import {
  readRememberedSidebarScrollTop,
  rememberSidebarScrollTop,
  useSidebarGlide,
} from './sidebar-glide'
import { setSidebarTabStopKey, tabStopKey, useIsGroupTabStop } from './tab-stop-store'
import { useOpenProject } from './use-open-project'
import { SidebarFilterBar, SidebarViewButton, SidebarViewMenuItems } from './sidebar-view-controls'
import { useSidebarStatusMatches, type SidebarStatusMatches } from './use-sidebar-status-matches'
import { SortableGroup, SortableList } from './sortable-list'
import { TaskRow } from './task-row'

const EMPTY_DRAFTED_IDS: ReadonlySet<string> = new Set()
const EMPTY_SETTLED_ROWS: readonly Extract<SidebarRow, { kind: 'session' }>[] = []

export const AutoFollowActiveSession = memo(function AutoFollowActiveSession() {
  useAutoFollowActiveSession()
  return null
})

/**
 * Computes the sidebar's single roving Tab stop and writes its string key into the dedicated
 * tab-stop store so switching sessions never re-renders SidebarList or unaffected groups/rows.
 */
export const SidebarTabStopSync = memo(function SidebarTabStopSync({
  projects,
  hosts,
  away,
  shownBotIds,
  globalPins,
}: {
  projects: readonly Project[]
  hosts: readonly (string | null)[] | null
  away: readonly string[]
  shownBotIds: ReadonlySet<string> | undefined
  globalPins: boolean
}) {
  const main = useViewStore((s) => s.main)
  const collapsedProjects = useViewStore((s) => s.collapsedProjects)
  const expandedParents = useViewStore((s) => s.expandedParents)
  const projectSort = useViewStore((s) => s.projectSort)
  const activeSessionsFirst = useViewStore((s) => s.activeSessionsFirst)
  const sessionStatusFilters = useViewStore((s) => s.sessionStatusFilters)
  const tasks = useTasksStore((s) => s.summaries)
  const noProjects = useProjectsStore((s) => s.noProjects)
  const projectGroups = useProjectsStore((s) => s.projectGroups)
  const stopKey = useSessionsStore((s) =>
    tabStopKey(
      sidebarTabStop(
        {
          main,
          collapsedProjects,
          expandedParents,
          hosts,
          away,
          projectSort,
          activeSessionsFirst,
          sessionStatusFilters,
          shownBotIds,
          globalPins,
        },
        s.byId,
        projects,
        tasks,
        noProjects,
        projectGroups,
      ),
    ),
  )
  useLayoutEffect(() => {
    setSidebarTabStopKey(stopKey)
  }, [stopKey])
  return null
})

/**
 * The sidebar's list under its menu, in App Shell's look: Pinned, then No project and the projects
 * as folders holding their sessions; with other hosts, Needs you and each host's projects
 * under its heading.
 */
export function SidebarList() {
  const { t } = useTranslation(['sidebar', 'common'])
  const listRef = useRef<HTMLDivElement>(null)
  useSidebarGlide(listRef)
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
  const prevHostFilterRef = useRef(hostFilter)
  useLayoutEffect(() => {
    const previous = prevHostFilterRef.current
    prevHostFilterRef.current = hostFilter
    const scroller = listRef.current?.closest<HTMLElement>('.ui-as-side__nav') ?? null
    resetSidebarScrollForHostFilter(previous, hostFilter, scroller)
  }, [hostFilter])
  useLayoutEffect(() => {
    const scroller = listRef.current?.closest<HTMLElement>('.ui-as-side__nav') ?? null
    if (!scroller) return
    const saved = readRememberedSidebarScrollTop()
    if (saved > 0 && scroller.scrollTop === 0) scroller.scrollTop = saved
    const onScroll = () => rememberSidebarScrollTop(scroller.scrollTop)
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      rememberSidebarScrollTop(scroller.scrollTop)
      scroller.removeEventListener('scroll', onScroll)
    }
  }, [])
  const hostOrder = useViewStore((s) => s.hostOrder)
  const hostWorkspaces = useSettingsStore((s) => s.settings.hostWorkspaces)
  // With other hosts, the list groups by host; with none, it is as it always was.
  const hosts = useMemo(
    () => (others.length > 0 ? shownHosts(others, hostFilter, hostOrder, hostWorkspaces) : null),
    [others, hostFilter, hostOrder, hostWorkspaces],
  )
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
  const statusHostScope = useMemo(() => hosts ?? [null], [hosts])
  const statusMatches = useSidebarStatusMatches({
    projects: visibleProjects,
    allProjects: projects,
    hosts: statusHostScope,
    away,
    shownBotIds,
  })
  const sessionStatusFilters = useViewStore((s) => s.sessionStatusFilters)
  const awaySet = useMemo(() => new Set(away), [away])
  const hasAnyMultiHostPinnedRowMatch = useSessionsStore((s) => {
    if (!hosts || hosts.length <= 1 || sessionStatusFilters.length === 0) return false
    const matchingPinnedNodes = pinnedTree(s.byId).filter(
      (node) =>
        hosts.includes(hostOfSession(node.summary)) &&
        !isSessionInArchivedProject(node.summary, projects),
    )
    const rows: SidebarRow[] = matchingPinnedNodes.map((node) => ({
      kind: 'session',
      id: node.summary.id,
      node,
    }))
    return (
      filterSidebarRowsByStatus(rows, sessionStatusFilters, {
        away: (row) => {
          const h = row.kind === 'session' ? hostOfSession(row.node.summary) : null
          return h !== null && awaySet.has(h)
        },
      }).length > 0
    )
  })
  const hasAnyMultiHostPinnedTaskMatch = useTasksStore((s) => {
    if (!hosts || hosts.length <= 1 || sessionStatusFilters.length === 0) return false
    const matchingPinnedTasks = pinnedTasks(s.summaries).filter((task) => {
      if (!hosts.includes(hostOfPath(task.projectPath))) return false
      const owner = findProjectForPath(projects, task.projectPath)
      return !(owner && isProjectArchived(owner))
    })
    const rows: SidebarRow[] = matchingPinnedTasks.map((task) => ({
      kind: 'task',
      id: task.id,
      task,
    }))
    return (
      filterSidebarRowsByStatus(rows, sessionStatusFilters, {
        away: (row) => {
          const h = row.kind === 'task' ? hostOfPath(row.task.projectPath) : null
          return h !== null && awaySet.has(h)
        },
      }).length > 0
    )
  })
  const hasMultiHostStatusMatch =
    statusMatches === null ||
    statusMatches.projectPaths.size > 0 ||
    statusMatches.scratchHosts.size > 0 ||
    hasAnyMultiHostPinnedRowMatch ||
    hasAnyMultiHostPinnedTaskMatch
  // One dialog each serves every project; they mount the first time a project asks for them.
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

  return (
    <div ref={listRef} className="kettu-side-list" role="presentation" onKeyDown={moveRowFocus}>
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
      <HostSwitchBar />
      <div
        role="group"
        aria-label={t('nav.sessions')}
        className={cn(
          'flex flex-col',
          loaded &&
            'motion-safe:animate-in motion-safe:fade-in motion-safe:animation-duration-(--duration-base)',
        )}
      >
        {!loaded && (loadError || sessionsError) ? (
          <div className="ui-as-side__empty mt-4 flex flex-col items-start gap-2">
            <p>{loadError ? t('nav.unavailable') : t('nav.sessionsUnavailable')}</p>
            <Button variant="outline" size="xs" onClick={() => void retryHostState()}>
              {t('common:actions.retry')}
            </Button>
          </div>
        ) : !loaded ? (
          // A group's label and its rows at their real sizes, so nothing moves as they arrive.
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
          <ActivityView />
        ) : hosts ? (
          <>
            {botsPlacement === 'global' && <GlobalBotsGroup hosts={hosts} away={away} />}
            <NeedsYouGroup hosts={hosts} away={away} />
            {/* One host shown lays out as a single host does: no heading, Bots, Pinned, Projects. */}
            {hosts.length === 1 ? (
              <>
                <BotsGroup hostId={hosts[0]} away={hosts[0] !== null && away.includes(hosts[0])} />
                <PinnedGroup
                  projects={visibleProjects}
                  allProjects={projects}
                  nameHints={nameHints}
                  shownBotIds={shownBotIds}
                  hosts={hosts}
                  away={away}
                  statusMatches={statusMatches}
                  onEdit={editProject}
                  onImport={importSessions}
                  onArchive={archiveProject}
                  onRemove={removeProject}
                  onCreateGroup={createGroup}
                />
                <SingleHostProjects
                  hostId={hosts[0]}
                  projects={visibleProjects}
                  allProjects={projects}
                  nameHints={nameHints}
                  shownBotIds={shownBotIds}
                  statusMatches={statusMatches}
                  onEdit={editProject}
                  onImport={importSessions}
                  onArchive={archiveProject}
                  onRemove={removeProject}
                  onCreateGroup={createGroup}
                />
              </>
            ) : (
              <>
                <SidebarFilterBar className="kettu-filter-bar--multi" />
                {pinsPlacement === 'top' && (
                  <PinnedGroup
                    projects={visibleProjects}
                    allProjects={projects}
                    nameHints={nameHints}
                    shownBotIds={shownBotIds}
                    hosts={hosts}
                    away={away}
                    statusMatches={statusMatches}
                    onEdit={editProject}
                    onImport={importSessions}
                    onArchive={archiveProject}
                    onRemove={removeProject}
                    onCreateGroup={createGroup}
                  />
                )}
                {!hasMultiHostStatusMatch && (
                  <span className="ui-as-side__empty">{t('view.noMatches')}</span>
                )}
                <SortableList
                  className="kettu-side-hosts"
                  onMove={handleMoveHost}
                  onPress={toggleGroup}
                >
                  {hosts.map((hostId, index) => (
                    <HostSection
                      key={hostId ?? THIS_COMPUTER}
                      hostId={hostId}
                      index={index}
                      projects={visibleProjects}
                      allProjects={projects}
                      nameHints={nameHints}
                      shownBotIds={shownBotIds}
                      statusMatches={statusMatches}
                      includePins={pinsPlacement === 'byHost'}
                      includeBots={botsPlacement === 'byHost'}
                      onEdit={editProject}
                      onImport={importSessions}
                      onArchive={archiveProject}
                      onRemove={removeProject}
                      onCreateGroup={createGroup}
                    />
                  ))}
                </SortableList>
              </>
            )}
          </>
        ) : (
          <>
            <BotsGroup />
            <PinnedGroup
              projects={visibleProjects}
              allProjects={projects}
              nameHints={nameHints}
              shownBotIds={shownBotIds}
              statusMatches={statusMatches}
              onEdit={editProject}
              onImport={importSessions}
              onArchive={archiveProject}
              onRemove={removeProject}
              onCreateGroup={createGroup}
            />
            <SingleHostProjects
              hostId={null}
              projects={visibleProjects}
              allProjects={projects}
              nameHints={nameHints}
              shownBotIds={shownBotIds}
              statusMatches={statusMatches}
              onEdit={editProject}
              onImport={importSessions}
              onArchive={archiveProject}
              onRemove={removeProject}
              onCreateGroup={createGroup}
            />
          </>
        )}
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

/** Hover-revealed toggle in the Projects header that collapses or expands all visible groups. */
function ToggleAllGroupsButton({ anyOpen, onToggle }: { anyOpen: boolean; onToggle: () => void }) {
  const { t } = useTranslation('sidebar')
  const label = anyOpen ? t('nav.collapseAllGroups') : t('nav.expandAllGroups')
  return (
    <Tooltip>
      <TooltipTrigger
        delay={400}
        render={
          <button
            type="button"
            data-toggle-all-groups=""
            aria-label={label}
            onClick={onToggle}
            className="ui-as-chat-row__tool kettu-projects-toggle-all"
          />
        }
      >
        <Glyph icon={anyOpen ? UnfoldLessIcon : UnfoldMoreIcon} size={14} />
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  )
}

/**
 * Resolves every visible collapsible group key in a host scope (projects, custom project groups,
 * optional Pinned section/folders, and No project, excluding Bots) along with live open/collapsed
 * summary flags.
 */
function useHostCollapsibleScope({
  hostId,
  own,
  allProjects,
  groups,
  scratch,
  noProjPinned,
  includePinnedHeader,
  includePinnedFolders,
}: {
  hostId: string | null
  own: readonly Project[]
  allProjects: readonly Project[]
  groups: readonly ProjectGroup[]
  scratch: boolean
  noProjPinned: boolean
  includePinnedHeader: boolean
  includePinnedFolders: boolean
}) {
  const pinnedRows = useSessionsStore((s) =>
    includePinnedHeader
      ? pinnedSummaries(s.byId).some(
          (summary) =>
            summary.archivedAt == null &&
            isGloballyPinned(summary) &&
            hostOfSession(summary) === hostId &&
            !isSessionInArchivedProject(summary, allProjects),
        )
      : false,
  )
  const pinnedTaskRows = useTasksStore((s) =>
    includePinnedHeader
      ? pinnedTasks(s.summaries).some((task) => {
          if (hostOfPath(task.projectPath) !== hostId) return false
          const owner = findProjectForPath(allProjects, task.projectPath)
          return !(owner && isProjectArchived(owner))
        })
      : false,
  )
  const scope = useMemo(() => {
    const groupIds = new Set(groups.map((group) => group.id))
    const customGroupKeys = groups.map((group) => projectGroupCollapseKey(hostId, group.id))
    const scopedProjects = includePinnedFolders
      ? own
      : own.filter((project) => project.pinnedAt == null)
    const hasPinnedFolders =
      includePinnedFolders &&
      (own.some((project) => project.pinnedAt != null) || (scratch && noProjPinned))
    const hasPinnedSection =
      includePinnedHeader && (hasPinnedFolders || pinnedRows || pinnedTaskRows)
    const nestedProjectKeys = new Set<string>()
    for (const project of scopedProjects) {
      if (project.pinnedAt != null) {
        if (hasPinnedSection) nestedProjectKeys.add(project.path)
      } else if (project.groupId && groupIds.has(project.groupId)) {
        nestedProjectKeys.add(project.path)
      }
    }
    const includeNoProject = scratch && (includePinnedFolders || !noProjPinned)
    return collectSidebarCollapsibleScope({
      projectKeys: scopedProjects.map((project) => project.path),
      customGroupKeys,
      nestedProjectKeys,
      pinnedGroupKey: hasPinnedSection ? PINNED_GROUP : null,
      noProjectGroupKey: includeNoProject ? noProjectGroup(hostId) : null,
      noProjectNestedInPinned: hasPinnedSection && noProjPinned,
    })
  }, [
    groups,
    hostId,
    includePinnedFolders,
    includePinnedHeader,
    noProjPinned,
    own,
    pinnedRows,
    pinnedTaskRows,
    scratch,
  ])
  const anyOpen = useViewStore((s) => hasAnyOpenSidebarGroup(s.collapsedProjects, scope))
  const anyCollapsed = useViewStore((s) => hasAnyCollapsedSidebarGroup(s.collapsedProjects, scope))
  return { scope, anyOpen, anyCollapsed }
}

/**
 * Activity-sorted host project list (mounted only when `projectSort === 'activity'` so manual
 * mode incurs zero session/task store subscription overhead). Subscribes to a flat shallow-compared
 * order signature so session heartbeats that do not change project order skip re-renders.
 */
const ActivityHostProjectList = memo(function ActivityHostProjectList({
  projects,
  groups,
  noProjectPinned,
  nameHints,
  shownBotIds,
  statusMatches,
  onEdit,
  onImport,
  onArchive,
  onRemove,
  onCreateGroup,
  hostId,
  away,
}: {
  projects: readonly Project[]
  groups: readonly ProjectGroup[]
  noProjectPinned: boolean
  nameHints: ReadonlyMap<string, string>
  shownBotIds: ReadonlySet<string> | undefined
  statusMatches?: SidebarStatusMatches | null
  onEdit: (project: Project) => void
  onImport: (project: Project) => void
  onArchive: (project: Project) => void
  onRemove: (project: Project) => void
  onCreateGroup: (hostId: string | null, assignProject?: Project) => void
  hostId: string | null
  away: boolean
}) {
  const allProjects = useProjectsStore((s) => s.projects)
  const noProjectLastActivityAt = useProjectsStore(
    (s) => s.noProjects[noProjectKey(hostId)]?.lastActivityAt,
  )
  const tasks = useTasksStore((s) => s.summaries)
  const hasNoProjectDraft = useHasNoProjectDraft(hostId)
  const orderTokens = useSessionsStore(
    useShallow((s) =>
      encodeHostSidebarOrder(
        hostOrderedSidebarEntries({
          mode: 'activity',
          hostId,
          projects,
          allProjects,
          groups,
          noProjectPinned,
          noProjectLastActivityAt,
          away,
          byId: s.byId,
          tasks,
          shownBotIds,
          hasNoProjectDraft,
        }),
      ),
    ),
  )
  const entries = useMemo(() => {
    const decoded = decodeHostSidebarOrder(
      orderTokens,
      projects,
      groups,
      noProjectGroup(hostId),
      (groupId) => projectGroupCollapseKey(hostId, groupId),
    )
    if (!statusMatches) return decoded
    const filtered: typeof decoded = []
    for (const entry of decoded) {
      if (entry.kind === 'no-project') {
        if (statusMatches.scratchHosts.has(hostId)) filtered.push(entry)
      } else if (entry.kind === 'project') {
        if (statusMatches.projectPaths.has(entry.project.path)) filtered.push(entry)
      } else {
        const matchedProjects = entry.projects.filter((project) =>
          statusMatches.projectPaths.has(project.path),
        )
        if (matchedProjects.length > 0) {
          filtered.push({ ...entry, projects: matchedProjects })
        }
      }
    }
    return filtered
  }, [orderTokens, projects, groups, hostId, statusMatches])
  const renderProject = useCallback(
    (project: Project) => (
      <ProjectGroup
        project={project}
        hint={nameHints.get(project.path)}
        shownBotIds={shownBotIds}
        onEdit={onEdit}
        onImport={onImport}
        onArchive={onArchive}
        onRemove={onRemove}
        onCreateGroup={onCreateGroup}
        hostId={hostId}
        away={away}
      />
    ),
    [nameHints, shownBotIds, onEdit, onImport, onArchive, onRemove, onCreateGroup, hostId, away],
  )
  const renderNoProject = useCallback(
    () => (
      <ProjectGroup
        project={null}
        hint={undefined}
        shownBotIds={shownBotIds}
        onEdit={onEdit}
        onImport={onImport}
        onArchive={onArchive}
        onRemove={onRemove}
        onCreateGroup={onCreateGroup}
        hostId={hostId}
        away={away}
      />
    ),
    [shownBotIds, onEdit, onImport, onArchive, onRemove, onCreateGroup, hostId, away],
  )
  if (groups.length > 0) {
    return (
      <ActivityGroupedProjectList
        hostId={hostId}
        entries={entries}
        shownBotIds={shownBotIds}
        away={away}
        onToggleCollapse={toggleGroup}
        onCreateGroup={onCreateGroup}
        renderProject={renderProject}
        renderNoProject={renderNoProject}
      />
    )
  }
  return (
    <div className="flex shrink-0 flex-col">
      {entries.map((entry) =>
        entry.kind === 'no-project' ? (
          <div key={entry.key} className="kettu-side-sortable">
            {renderNoProject()}
          </div>
        ) : entry.kind === 'project' ? (
          <div key={entry.key} className="kettu-side-sortable">
            {renderProject(entry.project)}
          </div>
        ) : null,
      )}
    </div>
  )
})

/**
 * A host's unpinned No project group and projects outside Pinned. Manual mode keeps No project
 * above draggable projects and groups; activity mode orders No project, groups, and projects
 * together by live running/attention state and recency without mutating saved manual order.
 */
export const ProjectList = memo(function ProjectList({
  projects,
  noProjectPinned,
  projectSort,
  nameHints,
  shownBotIds,
  statusMatches,
  onEdit,
  onImport,
  onArchive,
  onRemove,
  onCreateGroup,
  hostId = null,
  away = false,
}: {
  projects: readonly Project[]
  noProjectPinned: boolean
  projectSort: ProjectSortMode
  nameHints: ReadonlyMap<string, string>
  shownBotIds: ReadonlySet<string> | undefined
  statusMatches?: SidebarStatusMatches | null
  onEdit: (project: Project) => void
  onImport: (project: Project) => void
  onArchive: (project: Project) => void
  onRemove: (project: Project) => void
  onCreateGroup: (hostId: string | null, assignProject?: Project) => void
  hostId?: string | null
  away?: boolean
}) {
  const groups = useProjectsStore((s) => hostProjectGroups(s.projectGroups, hostId))
  const scratch = useHasNoProjectRow(hostId)
  const unpinned = useMemo(() => projects.filter((project) => project.pinnedAt == null), [projects])
  const shown = useMemo(
    () =>
      statusMatches
        ? unpinned.filter((project) => statusMatches.projectPaths.has(project.path))
        : unpinned,
    [unpinned, statusMatches],
  )
  const showNoProject =
    !noProjectPinned && scratch && (!statusMatches || statusMatches.scratchHosts.has(hostId))
  const renderGroupedProject = useCallback(
    (project: Project, handleRef: (element: Element | null) => void) => (
      <ProjectGroup
        project={project}
        hint={nameHints.get(project.path)}
        shownBotIds={shownBotIds}
        onEdit={onEdit}
        onImport={onImport}
        onArchive={onArchive}
        onRemove={onRemove}
        onCreateGroup={onCreateGroup}
        hostId={hostId}
        away={away}
        handleRef={handleRef}
      />
    ),
    [nameHints, shownBotIds, onEdit, onImport, onArchive, onRemove, onCreateGroup, hostId, away],
  )
  const move = useCallback(
    (from: number, to: number) => {
      if (statusMatches) return
      const next = computeManualProjectMove(
        shown.map((project) => project.path),
        from,
        to,
      )
      if (!next) return
      useProjectsStore
        .getState()
        .move(next.path, next.before)
        .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
    },
    [shown, statusMatches],
  )
  if (projectSort === 'activity') {
    return (
      <ActivityHostProjectList
        projects={unpinned}
        groups={groups}
        noProjectPinned={noProjectPinned}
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
    )
  }
  const noProjectRow = showNoProject ? (
    <div className="kettu-side-sortable">
      <ProjectGroup
        project={null}
        hint={undefined}
        shownBotIds={shownBotIds}
        onEdit={onEdit}
        onImport={onImport}
        onArchive={onArchive}
        onRemove={onRemove}
        onCreateGroup={onCreateGroup}
        hostId={hostId}
        away={away}
      />
    </div>
  ) : null
  if (groups.length > 0) {
    return (
      <>
        {noProjectRow}
        <GroupedProjectList
          hostId={hostId}
          projects={shown}
          groups={groups}
          shownBotIds={shownBotIds}
          away={away}
          filtered={Boolean(statusMatches)}
          onToggleCollapse={toggleGroup}
          onCreateGroup={onCreateGroup}
          renderProject={renderGroupedProject}
        />
      </>
    )
  }
  const movable =
    !away && !statusMatches && shown.length > 1 && shown.every((p) => p.order !== undefined)
  return (
    <>
      {noProjectRow}
      <SortableList onMove={move} onPress={toggleGroup}>
        {shown.map((project, index) => (
          <SortableGroup key={project.path} id={project.path} index={index} disabled={!movable}>
            {(handleRef) => (
              <ProjectGroup
                project={project}
                hint={nameHints.get(project.path)}
                shownBotIds={shownBotIds}
                onEdit={onEdit}
                onImport={onImport}
                onArchive={onArchive}
                onRemove={onRemove}
                onCreateGroup={onCreateGroup}
                hostId={hostId}
                away={away}
                handleRef={handleRef}
              />
            )}
          </SortableGroup>
        ))}
      </SortableList>
    </>
  )
})

/**
 * Single-host Projects section (when no other hosts exist or a single host is filtered):
 * hides the redundant host header and renders the standard Projects heading row with sort and add
 * controls, or lightweight connection status when the selected remote host is not online.
 */
const SingleHostProjects = memo(function SingleHostProjects({
  hostId,
  projects,
  allProjects,
  nameHints,
  shownBotIds,
  statusMatches,
  onEdit,
  onImport,
  onArchive,
  onRemove,
  onCreateGroup,
}: {
  hostId: string | null
  projects: readonly Project[]
  allProjects: readonly Project[]
  nameHints: ReadonlyMap<string, string>
  shownBotIds: ReadonlySet<string> | undefined
  statusMatches?: SidebarStatusMatches | null
  onEdit: (project: Project) => void
  onImport: (project: Project) => void
  onArchive: (project: Project) => void
  onRemove: (project: Project) => void
  onCreateGroup: (hostId: string | null, assignProject?: Project) => void
}) {
  const { t } = useTranslation('sidebar')
  const remoteHost = useOtherHost(hostId)
  const away = isAway(remoteHost?.connection ?? null)
  const own = useMemo(
    () => projects.filter((project) => hostOfPath(project.path) === hostId),
    [projects, hostId],
  )
  const groups = useProjectsStore((s) => hostProjectGroups(s.projectGroups, hostId))
  const canManageGroups = useProjectsStore(
    (s) => !away && canManageProjectGroups(s.projectGroups, hostId),
  )
  const projectSort = useViewStore((s) => s.projectSort)
  const hasActiveViewOptions = useViewStore(selectHasActiveSidebarViewOptions)
  const [viewOpen, setViewOpen] = useState(false)
  const [labelMenuOpen, setLabelMenuOpen] = useState(false)
  const [labelMenuMounted, setLabelMenuMounted] = useState(false)
  const scratch = useHasNoProjectRow(hostId)
  const pinned = useProjectsStore((s) => noProjectPinned(s.noProjects, hostId))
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
  const {
    scope: groupScope,
    anyOpen,
    anyCollapsed,
  } = useHostCollapsibleScope({
    hostId,
    own: visibleOwn,
    allProjects,
    groups: visibleGroups,
    scratch: visibleScratch,
    noProjPinned: pinned,
    includePinnedHeader: true,
    includePinnedFolders: true,
  })
  const hasCollapsibleGroups = groupScope.allKeys.length > 0
  const showState = remoteHost !== null && remoteHost.connection.state !== 'online'
  const showViewControl = own.length > 0 || scratch || groups.length > 0 || hasActiveViewOptions
  const hasContextMenu = showViewControl || canManageGroups || hasCollapsibleGroups
  const hasVisibleUnpinnedEntries =
    visibleOwn.some((project) => project.pinnedAt == null) || (!pinned && visibleScratch)
  const headerBar = (
    <div
      data-kettu-slot="sidebar-group"
      className="ui-as-side__label kettu-projects-label"
      data-menu={viewOpen || labelMenuOpen || undefined}
    >
      <span>{t('nav.projects')}</span>
      {showState ? (
        <span className="kettu-projects-state">
          <HostStateText host={remoteHost} />
        </span>
      ) : (
        <span className="kettu-projects-tools">
          {showViewControl && <SidebarViewButton onOpenChange={setViewOpen} />}
          {hasCollapsibleGroups && (
            <ToggleAllGroupsButton
              anyOpen={anyOpen}
              onToggle={() => setAllGroupsCollapsed(groupScope.allKeys, anyOpen)}
            />
          )}
          <LocateCurrentSessionButton />
          {!away && <AddProjectButton hostId={hostId} />}
        </span>
      )}
    </div>
  )
  return (
    <div className="ui-as-side__group" role="group" aria-label={t('nav.projects')}>
      {hasContextMenu ? (
        <ContextMenu
          onOpenChange={(open) => {
            setLabelMenuOpen(open)
            if (open) setLabelMenuMounted(true)
          }}
          onOpenChangeComplete={(open) => {
            if (!open) setLabelMenuMounted(false)
          }}
        >
          <ContextMenuTrigger render={headerBar} />
          {labelMenuMounted && (
            <ContextMenuContent>
              {showViewControl && (
                <ProjectSortMenuItems value={projectSort} onChange={setProjectSort} />
              )}
              {showViewControl && (canManageGroups || hasCollapsibleGroups) && (
                <DropdownMenuSeparator />
              )}
              {canManageGroups && (
                <DropdownMenuItem onClick={() => onCreateGroup(hostId)}>
                  <MenuGlyph icon={Layers01Icon} />
                  {t('projectGroup.menu.newGroup')}
                </DropdownMenuItem>
              )}
              {hasCollapsibleGroups && (
                <>
                  <DropdownMenuItem
                    disabled={!anyOpen}
                    onClick={() => setAllGroupsCollapsed(groupScope.allKeys, true)}
                  >
                    <MenuGlyph icon={UnfoldLessIcon} />
                    {t('nav.collapseAllGroups')}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={!anyCollapsed}
                    onClick={() => setAllGroupsCollapsed(groupScope.allKeys, false)}
                  >
                    <MenuGlyph icon={UnfoldMoreIcon} />
                    {t('nav.expandAllGroups')}
                  </DropdownMenuItem>
                </>
              )}
            </ContextMenuContent>
          )}
        </ContextMenu>
      ) : (
        headerBar
      )}
      <SidebarFilterBar />
      {statusMatches
        ? !hasVisibleUnpinnedEntries && (
            <span className="ui-as-side__empty">{t('view.noMatches')}</span>
          )
        : own.length === 0 &&
          groups.length === 0 &&
          !scratch &&
          (hostId === null ? (
            <span className="ui-as-side__empty">{t('nav.empty')}</span>
          ) : (
            <HostEmpty />
          ))}
      <ProjectList
        projects={own}
        noProjectPinned={pinned}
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
  )
})

/**
 * One host in the all-hosts view: its heading, the only one, over its Bots, its pins and its
 * projects, each a block of rows with no title of its own.
 */
const HostSection = memo(function HostSection({
  hostId,
  index,
  projects,
  allProjects,
  nameHints,
  shownBotIds,
  statusMatches,
  includePins = true,
  includeBots = true,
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
  includePins?: boolean
  includeBots?: boolean
  onEdit: (project: Project) => void
  onImport: (project: Project) => void
  onArchive: (project: Project) => void
  onRemove: (project: Project) => void
  onCreateGroup: (hostId: string | null, assignProject?: Project) => void
}) {
  const { t } = useTranslation(['sidebar', 'bots', 'settings'])
  const away = isAway(useOtherHost(hostId)?.connection ?? null)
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
  const pinned = useProjectsStore((s) => noProjectPinned(s.noProjects, hostId))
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
  const remoteBotBackups = useConfigSyncStore((s) => s.state?.remoteBotBackups)
  const botCount = useBotsStore((s) =>
    includeBots && s.loaded
      ? visibleBotsForHost({ byId: s.byId, homes: s.homes, hostId, remoteBotBackups, away }).length
      : 0,
  )
  const otherHost = useOtherHost(hostId)
  const wslHost = otherHost?.wsl ? otherHost : null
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
    (visibleScratch && pinned) ||
    hasPinnedRows
  const hasShownPins = includePins && hasPins
  const hasProjects =
    visibleOwn.some((project) => project.pinnedAt == null) ||
    visibleGroups.length > 0 ||
    (visibleScratch && !pinned)
  const {
    scope: hostGroupScope,
    anyOpen: anyHostGroupOpen,
    anyCollapsed: anyHostGroupCollapsed,
  } = useHostCollapsibleScope({
    hostId,
    own: visibleOwn,
    allProjects,
    groups: visibleGroups,
    scratch: visibleScratch,
    noProjPinned: pinned,
    includePinnedHeader: false,
    includePinnedFolders: includePins,
  })
  const startSession = () => {
    // As New session's host picker does: the host's first project, or No project without one.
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
  const addMenu = () => (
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

  if (statusMatches && botCount === 0 && !hasShownPins && !hasProjects) {
    return null
  }

  return (
    <SortableGroup
      id={key}
      index={index}
      disabled={Boolean(statusMatches)}
      as="section"
      label={label}
      className="ui-as-side__group kettu-host-section"
    >
      {(handleRef) => (
        <>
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
            addMenu={away ? undefined : addMenu}
          />
          {open &&
            (botCount > 0 || hasShownPins || hasProjects || (!statusMatches && !hasPins)) && (
              <div className="kettu-host-body">
                {includeBots && <HostBots hostId={hostId} away={away} />}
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
                      noProjectPinned={pinned}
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
                {!statusMatches && botCount === 0 && !hasPins && !hasProjects && <HostEmpty />}
              </div>
            )}
          {projectDialog}
        </>
      )}
    </SortableGroup>
  )
})

/** Locate the session in front, from a host's menu; off while the list cannot show it. */
export function LocateSessionMenuItem() {
  const { t } = useTranslation('sidebar')
  const { availability } = useActiveSessionLocateState()
  return (
    <DropdownMenuItem disabled={availability !== 'ok'} onClick={() => locateCurrentSession()}>
      <MenuGlyph icon={Gps01Icon} />
      {t('nav.locateSession')}
    </DropdownMenuItem>
  )
}

/** How pinned sessions sort, from a host's menu: one choice for every host's pins. */
export function HostPinnedSortMenuItems() {
  const { t } = useTranslation('sidebar')
  const value = useProjectsStore(
    (s) => s.noProjects[noProjectKey(null)]?.pinnedSessionSort ?? 'pin',
  )
  return (
    <PinnedSortMenuItems
      label={t('pinned.sortLabel')}
      value={value}
      onChange={(next) =>
        useProjectsStore
          .getState()
          .setPinnedSessionSort(next)
          .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
      }
    />
  )
}

/** Where multi-computer pinned items appear, from the Pinned or host menu. */
export function SidebarPinsMenu() {
  const value = useSettingsStore((s) => s.settings.appearance.sidebarPins)
  return (
    <SidebarPinsMenuItems
      value={value}
      onChange={(next) => {
        useSettingsStore
          .getState()
          .update({ appearance: { sidebarPins: next } })
          .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
      }}
    />
  )
}

type FoldedHostStatusTuple = readonly [
  kind: FolderIndicatorKind | null,
  waiting: number,
  running: number,
  starting: number,
  background: number,
  failed: number,
  interrupted: number,
  unread: number,
  hasWaiting: boolean,
  hasRunning: boolean,
  rowRunning: boolean,
  rowStarting: boolean,
  hasRowBg: boolean,
  bgCommands: number,
  bgSubagents: number,
  bgMonitors: number,
  bgScheduled: number,
  bgUnnamed: boolean,
]

const EMPTY_FOLDED_HOST_TUPLE: FoldedHostStatusTuple = [
  null,
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  false,
  false,
  false,
  false,
  false,
  -1,
  0,
  0,
  0,
  false,
]

/** A folded host's most urgent status across its sessions and tasks, as a folded project shows. */
export const FoldedHostStatus = memo(function FoldedHostStatus({
  hostId,
  projects,
  away,
  includePins = true,
}: {
  hostId: string | null
  projects: readonly Project[]
  away: boolean
  includePins?: boolean
}) {
  const { t } = useTranslation('sidebar')
  const allProjects = useProjectsStore((s) => s.projects)
  const noProjPinned = useProjectsStore((s) => noProjectPinned(s.noProjects, hostId))
  const scopedProjects = useMemo(
    () => (includePins ? projects : projects.filter((project) => project.pinnedAt == null)),
    [includePins, projects],
  )
  const folders = useMemo(
    () => scopedProjects.flatMap((project) => ownedProjectFolders(project, allProjects)),
    [scopedProjects, allProjects],
  )
  const showsHost = useShowsHost()
  const scopedRoutines = useRoutinesStore(
    useShallow((s) =>
      selectProjectsRoutines(s.order, s.byId, scopedProjects, allProjects, {
        showsHost,
        hostOfRoutine: routineHost,
        hostOfPath,
      }),
    ),
  )
  const tasks = useTasksStore(
    useShallow((s) => [
      ...listedTasks(s.summaries, folders),
      ...(includePins
        ? pinnedTasks(s.summaries).filter((task) => hostOfPath(task.projectPath) === hostId)
        : []),
    ]),
  )
  const [
    kind,
    waiting,
    running,
    starting,
    background,
    failed,
    interrupted,
    unread,
    hasWaiting,
    hasRunning,
    rowRunning,
    rowStarting,
    hasRowBg,
    bgCommands,
    bgSubagents,
    bgMonitors,
    bgScheduled,
    bgUnnamed,
  ] = useSessionsStore(
    useShallow((s): FoldedHostStatusTuple => {
      const next = collapsedFolderStatus(
        [
          ...(includePins
            ? pinnedTree(s.byId).filter((node) => hostOfSession(node.summary) === hostId)
            : []),
          ...(includePins || !noProjPinned ? sessionTree(s.byId, null, hostId) : []),
          ...scopedProjects.flatMap((project) => projectSessionTree(s.byId, project, allProjects)),
        ],
        { collapsed: true, away, tasks, routines: scopedRoutines },
      )
      if (!next) return EMPTY_FOLDED_HOST_TUPLE
      const bg = next.background
      return [
        next.kind,
        next.counts.waiting,
        next.counts.running,
        next.counts.starting,
        next.counts.background,
        next.counts.failed,
        next.counts.interrupted,
        next.counts.unread,
        next.hasWaiting,
        next.hasRunning,
        next.row.running,
        next.row.starting,
        next.row.background !== null,
        bg ? bg.commands : -1,
        bg ? bg.subagents : 0,
        bg?.monitors ?? 0,
        bg?.scheduled ?? 0,
        Boolean(bg?.unnamed),
      ]
    }),
  )
  const status = useMemo<FolderStatus | null>(() => {
    if (!kind) return null
    const bgObj =
      bgCommands >= 0
        ? {
            commands: bgCommands,
            subagents: bgSubagents,
            ...(bgMonitors > 0 ? { monitors: bgMonitors } : {}),
            ...(bgScheduled > 0 ? { scheduled: bgScheduled } : {}),
            ...(bgUnnamed ? { unnamed: true } : {}),
          }
        : null
    return {
      kind,
      counts: { waiting, running, starting, background, failed, interrupted, unread },
      background: bgObj,
      hasWaiting,
      hasRunning,
      row: {
        waiting,
        failed: !hasRunning && failed > 0,
        running: rowRunning,
        interrupted: !hasRunning && interrupted > 0,
        background: hasRowBg ? bgObj : null,
        starting: rowStarting,
        unread: !hasRunning && unread > 0,
      },
    }
  }, [
    kind,
    waiting,
    running,
    starting,
    background,
    failed,
    interrupted,
    unread,
    hasWaiting,
    hasRunning,
    rowRunning,
    rowStarting,
    hasRowBg,
    bgCommands,
    bgSubagents,
    bgMonitors,
    bgScheduled,
    bgUnnamed,
  ])
  if (!status) return null
  return <CollapsedFolderIndicator folder={status} label={folderStatusText(t, status.counts)} />
})

/**
 * A project's folder and its sessions and tasks, the latest first, or with a null project the
 * sessions started with No project on `hostId`, if any. An offline host's offer nothing to start.
 */
const ProjectGroup = memo(function ProjectGroup({
  project,
  hint,
  shownBotIds,
  onEdit,
  onImport,
  onArchive,
  onRemove,
  onCreateGroup,
  hostId = null,
  away = false,
  showHost = false,
  handleRef,
}: {
  project: Project | null
  hint: string | undefined
  shownBotIds: ReadonlySet<string> | undefined
  onEdit: (project: Project) => void
  onImport: (project: Project) => void
  onArchive: (project: Project) => void
  onRemove: (project: Project) => void
  onCreateGroup: (hostId: string | null, assignProject?: Project) => void
  hostId?: string | null
  away?: boolean
  showHost?: boolean
  /** Where a drag picks the folder up, when its list can be reordered. */
  handleRef?: (element: Element | null) => void
}) {
  const key = project?.path ?? noProjectGroup(hostId)
  const { t, i18n } = useTranslation('sidebar')
  const name = project?.name ?? t('project.noProject')
  const allProjects = useProjectsStore((s) => s.projects)
  const remoteHost = useOtherHost(hostId)
  // 多机置顶项目与置顶会话保持一致：本机免标，仅远端展示 OS 图标轻胶囊。
  const remoteHostPill = resolveRemoteHostPill({
    showHost,
    hostId,
    remoteHost,
    away,
  })
  const open = useViewStore((s) => !s.collapsedProjects[key])
  const allShown = useViewStore((s) => !!s.allRowsShown[key])
  const settledOpen = useViewStore((s) => !!s.expandedSettled[key])
  const activeSessionsFirst = useViewStore((s) => s.activeSessionsFirst)
  const sessionStatusFilters = useViewStore((s) => s.sessionStatusFilters)
  const hasStatusFilters = shouldBypassSidebarRowLimit(sessionStatusFilters)
  const groupStop = useIsGroupTabStop(key)
  const [moreOpen, setMoreOpen] = useState(false)
  const [moreMounted, setMoreMounted] = useState(false)
  if (moreOpen && !moreMounted) setMoreMounted(true)
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuMounted, setMenuMounted] = useState(false)
  if (menuOpen && !menuMounted) setMenuMounted(true)
  const [reposCardOpen, setReposCardOpen] = useState(false)
  const [reposCardMounted, setReposCardMounted] = useState(false)
  if (reposCardOpen && !reposCardMounted) setReposCardMounted(true)
  const multiRepo = !!project && isMultiRepoProject(project)
  const noProject = useProjectsStore((s) =>
    project ? undefined : s.noProjects[noProjectKey(hostId)],
  )
  const sortMode: SessionSortMode = project
    ? projectSessionSort(project)
    : (noProject?.sessionSort ?? 'activity')
  const customOrder = project ? project.sessionOrder : noProject?.sessionOrder
  const canSort =
    !away && (project ? canSortProjectSessions(project) : canSortNoProjectSessions(noProject))
  const projectPath = project?.path ?? null
  const folders = useMemo(() => (project ? projectFolders(project) : []), [project])
  const ownedFolders = useMemo(
    () => (project ? ownedProjectFolders(project, allProjects) : []),
    [project, allProjects],
  )
  const summaries = useSessionsStore(
    useSameList((s) => projectGroupSummaries(s.byId, project, hostId, allProjects)),
  )
  const tree = useKeptNodes(
    useMemo(
      () => groupSessionTree(summaries, project, hostId, allProjects, shownBotIds),
      [summaries, project, allProjects, hostId, shownBotIds],
    ),
  )
  const tasks = useTasksStore(
    useShallow((s) => (project ? listedTasks(s.summaries, ownedFolders) : [])),
  )
  const showsHost = useShowsHost()
  const projectRoutines = useRoutinesStore(
    useShallow((s) =>
      selectProjectRoutines(s.order, s.byId, project, allProjects, {
        showsHost,
        hostOfRoutine: routineHost,
        hostOfPath,
        hostId,
        locale: i18n.language || undefined,
      }),
    ),
  )
  const routineRowCount = projectRoutines.length
  const baseRows = useMemo(
    () =>
      sortedSidebarRows(tree, tasks, sortMode, customOrder, 'top', undefined, key, projectRoutines),
    [tree, tasks, sortMode, customOrder, key, projectRoutines],
  )
  const { activeRows: activeBaseRows, settledRows } = useMemo(
    () => partitionSettledRows(baseRows),
    [baseRows],
  )
  const projectDraftKey = useDraftedSelector((ids) => draftedIdsKeyForRows(activeBaseRows, ids), '')
  const draftProjectPath = useDraftedSelector(
    (ids) =>
      project
        ? (ownedFolders.find((folder) => ids.has(newSessionDraftId({ projectPath: folder }))) ??
          null)
        : null,
    null,
  )
  const hasNoProjectDraft = useDraftedSelector(
    (ids) => !project && ids.has(newSessionDraftId({ noProject: true, hostId })),
    false,
  )
  const hasNewSessionDraft = project ? draftProjectPath !== null : hasNoProjectDraft
  const projectDraftedIds = useMemo(
    () => (projectDraftKey ? new Set(projectDraftKey.split('\0')) : EMPTY_DRAFTED_IDS),
    [projectDraftKey],
  )
  const prioritizedRows = useMemo(
    () => prioritizeDraftRows(activeBaseRows, projectDraftedIds, { sortMode }),
    [activeBaseRows, projectDraftedIds, sortMode],
  )
  const activeOrderedRows = useStableActiveRows(
    prioritizedRows,
    activeSessionsFirst,
    sortMode,
    customOrder,
    away,
  )
  const rows = useMemo(
    () =>
      hasStatusFilters
        ? filterSidebarRowsByStatus(activeOrderedRows, sessionStatusFilters, { away })
        : activeOrderedRows,
    [activeOrderedRows, hasStatusFilters, sessionStatusFilters, away],
  )
  const visibleSettledRows = hasStatusFilters ? EMPTY_SETTLED_ROWS : settledRows
  const visibleRoutineRowCount = useMemo(() => {
    if (!hasStatusFilters) return routineRowCount
    let count = 0
    for (const row of rows) {
      if (row.kind === 'routine') count++
    }
    return count
  }, [hasStatusFilters, routineRowCount, rows])
  // Only re-render when the active session/task falls into the truncated tail past ROWS_SHOWN.
  // Routine rows sit above sessions and do not count toward the 5-row limit.
  const shownRowIdInTail = useViewStore((s) => {
    if (
      hasStatusFilters ||
      !open ||
      rows.length - visibleRoutineRowCount < ROWS_SHOWN + MIN_HIDDEN_ROWS
    ) {
      return null
    }
    const id =
      s.main.kind === 'session' ? s.main.sessionId : s.main.kind === 'task' ? s.main.taskId : null
    if (!id) return null
    for (let i = visibleRoutineRowCount + ROWS_SHOWN; i < rows.length; i++) {
      const r = rows[i]!
      if (r.kind === 'routine') continue
      if (r.kind === 'session') {
        if (r.node.summary.id === id || r.node.children.some((c) => c.summary.id === id)) {
          return id
        }
      } else if (r.kind === 'bot-work') {
        if (
          r.nodes.some(
            (node) => node.summary.id === id || node.children.some((c) => c.summary.id === id),
          )
        ) {
          return id
        }
      } else {
        if (
          r.task.id === id ||
          (r.origin &&
            (r.origin.summary.id === id || r.origin.children.some((c) => c.summary.id === id))) ||
          allTaskStepSessionIds(r.task).includes(id)
        ) {
          return id
        }
      }
    }
    return null
  })
  const hasBotWork = useMemo(() => tree.some((node) => node.summary.origin === 'bot_work'), [tree])
  const activeBotWorkIds = useBotsStore(
    useSameList((s) => {
      if (!hasBotWork) return []
      const ids: string[] = []
      for (const node of tree) {
        if (node.summary.origin !== 'bot_work') continue
        if (isActiveBotRequest(findBotWorkRequest(s.requestsById, node.summary))) {
          ids.push(node.summary.id)
        }
      }
      return ids
    }),
  )
  const treeSessionIds = useMemo(() => collectCandidateTreeIds(tree), [tree])
  const busyTerminalSessionIds = useTerminalsStore(
    useSameList((s) => {
      if (treeSessionIds.size === 0) return []
      const ids: string[] = []
      const seen = new Set<string>()
      for (const terminal of Object.values(s.byId)) {
        if (!isRunningTerminal(terminal)) continue
        const sid = terminal.sessionId ?? terminal.owner?.sessionId ?? null
        if (!sid || seen.has(sid) || !treeSessionIds.has(sid)) continue
        seen.add(sid)
        ids.push(sid)
      }
      return ids
    }),
  )
  const finishedIds = useMemo(() => {
    if (activeBotWorkIds.length === 0 && busyTerminalSessionIds.length === 0) {
      return collectFinishedArchivableIds(tree)
    }
    const activeSet = activeBotWorkIds.length > 0 ? new Set(activeBotWorkIds) : null
    const busySet = busyTerminalSessionIds.length > 0 ? new Set(busyTerminalSessionIds) : null
    return collectFinishedArchivableIds(tree, {
      ...(activeSet ? { isActiveBotWork: (id) => activeSet.has(id) } : {}),
      ...(busySet ? { hasRunningWork: (id) => busySet.has(id) } : {}),
    })
  }, [tree, activeBotWorkIds, busyTerminalSessionIds])

  const handleArchiveFinished = useCallback(
    () => archiveFinishedSessions(finishedIds, t),
    [finishedIds, t],
  )

  const persistSort = useCallback(
    (nextSort: SessionSortMode, order?: readonly string[]) => {
      const store = useProjectsStore.getState()
      const promise = projectPath
        ? store.setProjectSessionSort(projectPath, nextSort, order)
        : store.setNoProjectSessionSort(hostId, nextSort, order)
      promise.catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
    },
    [projectPath, hostId],
  )

  const sortableRowCount = rows.length - visibleRoutineRowCount

  const handleSortChange = useCallback(
    (nextSort: SessionSortMode) => {
      if (nextSort === 'custom' && (!customOrder || customOrder.length === 0)) {
        persistSort(
          'custom',
          activeOrderedRows.filter((r) => r.kind !== 'routine').map((r) => r.id),
        )
      } else {
        persistSort(nextSort)
      }
    },
    [activeOrderedRows, customOrder, persistSort],
  )

  const handleReorder = useCallback(
    (rowId: string, targetId: string, position: 'before' | 'after') => {
      if (hasStatusFilters) return
      const nextOrder = reorderSectionRowIds(
        rows
          .filter((r) => r.kind !== 'routine')
          .map((r) => ({
            id: r.id,
            projectPinned: r.kind === 'session' && isProjectPinned(r.node.summary),
          })),
        rowId,
        targetId,
        position,
      )
      if (!nextOrder) return
      const prevSort = sortMode
      const prevOrder = customOrder
      persistSort('custom', nextOrder)
      if (prevSort !== 'custom') {
        toast(t('sort.switchedToCustom', { name }), {
          label: t('sort.undo'),
          onClick: () => persistSort(prevSort, prevOrder ?? []),
        })
      }
    },
    [customOrder, hasStatusFilters, name, persistSort, rows, sortMode, t],
  )

  const listRef = useRef<HTMLUListElement>(null)
  useEffect(() => {
    const element = listRef.current
    if (!open || !canSort || hasStatusFilters || !element || sortableRowCount < 2) {
      registerSidebarSortGroup(key, null)
      return
    }
    registerSidebarSortGroup(key, { element, onReorder: handleReorder })
    return () => registerSidebarSortGroup(key, null)
  }, [key, open, canSort, hasStatusFilters, sortableRowCount, handleReorder])
  const folderSummary = useMemo(() => {
    if (!hasStatusFilters) {
      return collapsedFolderStatus(tree, {
        collapsed: !open,
        away,
        tasks,
        routines: projectRoutines,
      })
    }
    const filteredNodes: SessionNode[] = []
    const filteredTasks: typeof tasks = []
    const filteredRoutines: typeof projectRoutines = []
    for (const row of rows) {
      if (row.kind === 'session') filteredNodes.push(row.node)
      else if (row.kind === 'bot-work') filteredNodes.push(...row.nodes)
      else if (row.kind === 'task') {
        filteredTasks.push(row.task)
        if (row.origin) filteredNodes.push(row.origin)
      } else {
        filteredRoutines.push(row.routine)
      }
    }
    return collapsedFolderStatus(filteredNodes, {
      collapsed: !open,
      away,
      tasks: filteredTasks,
      routines: filteredRoutines,
    })
  }, [hasStatusFilters, tree, open, away, tasks, projectRoutines, rows])
  const hiddenDraftCount = useMemo(
    () => (open ? 0 : countDraftedRows(rows, projectDraftedIds)),
    [open, rows, projectDraftedIds],
  )
  const hasHiddenDraft = hiddenDraftCount > 0
  const showDraftPill = hasNewSessionDraft || hasHiddenDraft
  const folderLabel = useMemo(() => {
    const statusText = folderSummary ? folderStatusText(t, folderSummary.counts) : null
    const draftText = hasHiddenDraft
      ? statusText
        ? t('folderStatus.short.draft', { count: hiddenDraftCount })
        : t('folderStatus.draft', { count: hiddenDraftCount })
      : hasNewSessionDraft
        ? t('row.draftTooltip')
        : null
    if (!draftText) return statusText ?? undefined
    if (!statusText) return draftText
    return `${statusText}${t('folderStatus.separator')}${draftText}`
  }, [folderSummary, hasHiddenDraft, hasNewSessionDraft, hiddenDraftCount, t])
  const [collapsedOverShownId, setCollapsedOverShownId] = useState<string | null>(null)
  if (collapsedOverShownId !== null && (allShown || collapsedOverShownId !== shownRowIdInTail)) {
    setCollapsedOverShownId(null)
  }
  const activeShownId =
    !allShown && shownRowIdInTail !== null && collapsedOverShownId === shownRowIdInTail
      ? null
      : shownRowIdInTail
  const { limited, collapsible } = useMemo(() => {
    if (hasStatusFilters) {
      return { limited: { rows, hidden: 0 }, collapsible: false }
    }
    const resolved = resolveGroupRows(rows, {
      allShown,
      shownId: activeShownId,
      draftedIds: projectDraftedIds,
    })
    return {
      limited: { rows: resolved.rows, hidden: resolved.hidden },
      collapsible: resolved.collapsible,
    }
  }, [hasStatusFilters, rows, allShown, activeShownId, projectDraftedIds])
  const toggleShowAll = (nextShown: boolean) => {
    setCollapsedOverShownId(nextShown ? null : shownRowIdInTail)
    showAllRows(key, nextShown)
  }
  const showingAllRows = open && allShown && collapsible
  const folderRowRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const folderRow = folderRowRef.current
    if (!folderRow) return
    if (!showingAllRows) {
      folderRow.removeAttribute('data-stuck')
      return
    }
    const scroller = folderRow.closest<HTMLElement>('.ui-as-side__nav')
    const container = folderRow.parentElement
    if (!scroller || !container) return
    let wasStuck = false
    const syncStuck = () => {
      const nextStuck =
        folderRow.getBoundingClientRect().top > container.getBoundingClientRect().top + 0.5
      if (nextStuck !== wasStuck) {
        wasStuck = nextStuck
        folderRow.toggleAttribute('data-stuck', nextStuck)
      }
    }
    syncStuck()
    scroller.addEventListener('scroll', syncStuck, { passive: true })
    const observer = new ResizeObserver(syncStuck)
    observer.observe(scroller)
    observer.observe(container)
    return () => {
      scroller.removeEventListener('scroll', syncStuck)
      observer.disconnect()
      folderRow.removeAttribute('data-stuck')
    }
  }, [showingAllRows])
  if (hasStatusFilters ? rows.length === 0 : !project && tree.length === 0 && !hasNewSessionDraft) {
    return null
  }
  const toggle = () => toggleGroup(key)
  const newLabel = project ? t('project.newSessionIn', { name }) : t('project.newSessionNoProject')
  const canStart = !project?.missing && !away
  const hasEndContent =
    showDraftPill ||
    Boolean(remoteHostPill) ||
    (multiRepo && Boolean(project)) ||
    Boolean(folderSummary)

  const row = (
    <button
      ref={handleRef}
      type="button"
      data-sidebar-row=""
      data-sidebar-group={key}
      tabIndex={groupStop ? 0 : -1}
      aria-expanded={open}
      onClick={(event) => {
        // A drag that ends on the row clicks it; its list folds it then, if it was a press.
        if (!event.defaultPrevented) toggle()
      }}
      onKeyDown={(event) => {
        // A row being dragged from the keyboard moves with the arrows instead.
        if (event.defaultPrevented) return
        // The context menu key opens the More menu, the row's menu for the keyboard.
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault()
          setMoreOpen(true)
        } else if (event.key === 'ArrowRight' && !open) toggle()
        else if (event.key === 'ArrowLeft' && open) toggle()
      }}
      data-kettu-slot="sidebar-item"
      className={cn(
        'ui-as-side__item ui-as-chat-folder',
        (project?.missing || away) && 'text-(--faint)!',
      )}
    >
      {!project ? (
        <Glyph icon={NO_PROJECT_ICON} />
      ) : (
        <ProjectMark
          icon={project.icon}
          open={open}
          repo={isProjectRepository(project)}
          folderSize={18}
        />
      )}
      <span className="ui-as-side__text">
        {name}
        {hint && <span className="ml-1.5 text-(--faint)">{hint}</span>}
      </span>
      {project?.missing && (
        <span className="shrink-0 text-[12px] text-(--faint)">{t('project.missing')}</span>
      )}
      {/* On hover a small arrow after the name: right when closed, down when open. */}
      <span className="ui-as-chat-folder__arrow" aria-hidden>
        <Glyph icon={ArrowRight01Icon} size={13} />
      </span>
      <RowEnd empty={!hasEndContent}>
        {showDraftPill &&
          (hasNewSessionDraft && canStart ? (
            <span
              role="button"
              tabIndex={-1}
              data-folder-draft-cue=""
              data-new-session-draft-cue=""
              aria-label={newLabel}
              title={t('row.draftTooltip')}
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation()
                newSession(draftProjectPath ?? projectPath, !project, hostId)
              }}
              className="kettu-draft-tag kettu-draft-tag--interactive"
            >
              {t('row.draft')}
            </span>
          ) : (
            <span
              data-folder-draft-cue=""
              data-new-session-draft-cue={hasNewSessionDraft ? '' : undefined}
              title={t('row.draftTooltip')}
              className="kettu-draft-tag"
            >
              {t('row.draft')}
            </span>
          ))}
        {remoteHostPill && <RemoteHostPill host={remoteHostPill} />}
        {multiRepo && project && <ProjectRepoSummaryBadge project={project} />}
        {folderSummary && (
          <CollapsedFolderIndicator
            folder={folderSummary}
            label={folderLabel}
            collapseEmpty={
              showDraftPill || Boolean(remoteHostPill) || (multiRepo && Boolean(project))
            }
          />
        )}
      </RowEnd>
    </button>
  )
  const tooltip = project ? (
    <TooltipContent side="right" className="max-w-sm">
      <span className="flex flex-col gap-1">
        <span className="font-mono break-all">
          {folders.length > 1 ? (
            <span className="flex flex-col gap-0.5">
              {folders.map((folder) => (
                <span key={folder}>{hostPath(folder)}</span>
              ))}
            </span>
          ) : (
            hostPath(project.path)
          )}
        </span>
        {folderLabel && <span>{folderLabel}</span>}
      </span>
    </TooltipContent>
  ) : (
    <TooltipContent side="right">
      {folderLabel ? (
        <span className="flex flex-col gap-1">
          <span>{t('project.noProjectTooltip')}</span>
          <span>{folderLabel}</span>
        </span>
      ) : (
        t('project.noProjectTooltip')
      )}
    </TooltipContent>
  )
  const pin = async (pinned: boolean) => {
    try {
      await hostAt(hostId, 'projects.pin', { path: projectPath, pinned })
      if (hostId !== null) {
        const currentOrder = pinnedProjectOrder(useProjectsStore.getState().noProjects)
        if (currentOrder) {
          const nextOrder = pinned
            ? [...currentOrder.filter((entry) => entry !== key), key]
            : currentOrder.filter((entry) => entry !== key)
          if (
            nextOrder.length !== currentOrder.length ||
            nextOrder.some((entry, index) => entry !== currentOrder[index])
          ) {
            void useProjectsStore
              .getState()
              .setPinnedProjectOrder(nextOrder)
              .catch(() => {})
          }
        }
      }
      for (const group of pinned ? [PINNED_GROUP, hostGroup(hostId)] : [hostGroup(hostId)]) {
        if (useViewStore.getState().collapsedProjects[group]) toggleGroup(group)
      }
      if (!pinned && project?.groupId) {
        const pgKey = projectGroupCollapseKey(hostId, project.groupId)
        if (useViewStore.getState().collapsedProjects[pgKey]) toggleGroup(pgKey)
      }
      // The row moved between groups, so it is a new element; focus follows it there.
      requestAnimationFrame(() => {
        if (document.activeElement !== document.body) return
        document.querySelector<HTMLElement>(`[data-sidebar-group="${CSS.escape(key)}"]`)?.focus()
      })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    }
  }
  const assignGroup = (groupId: string | null) => {
    if (!project) return
    useProjectsStore
      .getState()
      .update(project.path, { groupId })
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
  }
  const menuItems =
    menuMounted || moreMounted ? (
      project ? (
        <ProjectMenuItems
          project={project}
          away={away}
          finishedCount={finishedIds.length}
          onEdit={() => onEdit(project)}
          onPin={pin}
          onAssignGroup={assignGroup}
          onNewGroupForProject={() => onCreateGroup(hostId, project)}
          onSortChange={handleSortChange}
          onImport={() => onImport(project)}
          onArchiveFinished={handleArchiveFinished}
          onArchive={() => onArchive(project)}
          onRemove={() => onRemove(project)}
        />
      ) : (
        <NoProjectMenuItems
          hostId={hostId}
          pinned={noProject ? noProject.pinnedAt !== null : undefined}
          sortMode={sortMode}
          canSort={canSortNoProjectSessions(noProject)}
          finishedCount={finishedIds.length}
          away={away}
          onPin={pin}
          onSortChange={handleSortChange}
          onArchiveFinished={handleArchiveFinished}
        />
      )
    ) : null

  return (
    <>
      <div
        ref={folderRowRef}
        className="ui-as-chat-folder-row"
        data-has-tools=""
        data-sticky={showingAllRows ? '' : undefined}
        data-menu={moreOpen || menuOpen || undefined}
      >
        <ContextMenu
          onOpenChange={setMenuOpen}
          onOpenChangeComplete={(next) => {
            if (!next) setMenuMounted(false)
          }}
        >
          {/* Multi-repo projects replace the path tooltip with an interactive repositories card. */}
          {multiRepo && project ? (
            <HoverCard
              open={reposCardOpen && !menuOpen && !moreOpen}
              onOpenChange={setReposCardOpen}
              onOpenChangeComplete={(next) => {
                if (!next) setReposCardMounted(false)
              }}
            >
              <HoverCardTrigger
                delay={400}
                closeDelay={150}
                onPointerEnter={() => void loadProjectRepositories(project.path).catch(() => {})}
                render={<ContextMenuTrigger render={row} />}
              />
              {reposCardMounted && (
                <HoverCardContent
                  side="right"
                  align="start"
                  sideOffset={10}
                  alignOffset={-4}
                  className="w-[320px] p-1.25"
                >
                  <ProjectReposCard
                    project={project}
                    open={open}
                    folderLabel={folderLabel}
                    onClose={() => setReposCardOpen(false)}
                  />
                </HoverCardContent>
              )}
            </HoverCard>
          ) : (
            <Tooltip>
              <TooltipTrigger render={<ContextMenuTrigger render={row} />} delay={700} />
              {tooltip}
            </Tooltip>
          )}
          {menuMounted && <ContextMenuContent>{menuItems}</ContextMenuContent>}
        </ContextMenu>
        {showingAllRows && (
          <button
            type="button"
            tabIndex={-1}
            data-folder-show-less=""
            aria-label={t('list.showLess')}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation()
              toggleShowAll(false)
            }}
            className="kettu-folder-show-less"
          >
            {t('list.showLess')}
          </button>
        )}
        <span className="ui-as-chat-row__tools">
          <DropdownMenu
            open={moreOpen}
            onOpenChange={setMoreOpen}
            onOpenChangeComplete={(next) => {
              if (!next) setMoreMounted(false)
            }}
          >
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label={t('row.moreFor', { title: name })}
                  title={t('row.more')}
                  className="ui-as-chat-row__tool"
                />
              }
            >
              <Glyph icon={MoreHorizontalIcon} size={15} />
            </DropdownMenuTrigger>
            {moreMounted && <DropdownMenuContent align="start">{menuItems}</DropdownMenuContent>}
          </DropdownMenu>
          {canStart && (
            <button
              type="button"
              tabIndex={-1}
              aria-label={newLabel}
              title={newLabel}
              onClick={() => newSession(draftProjectPath ?? projectPath, !project, hostId)}
              className="ui-as-chat-row__tool"
            >
              <Glyph icon={Add01Icon} size={14} />
            </button>
          )}
        </span>
      </div>
      {open && (rows.length > 0 || visibleSettledRows.length > 0) && (
        <ul ref={listRef} className="ui-as-chat-folder__chats">
          <RenameScope value={key}>
            <AnimatePresence initial={false}>
              {limited.rows.map((row, index) => (
                <GroupRow
                  key={row.id}
                  row={row}
                  indent
                  tabStopDisabled={row.kind === 'session' && isGloballyPinned(row.node.summary)}
                  sortGroupKey={
                    canSort && !hasStatusFilters && sortableRowCount > 1 ? key : undefined
                  }
                  pastLimit={
                    limited.hidden > 0 &&
                    row.kind !== 'routine' &&
                    index >= visibleRoutineRowCount + ROWS_SHOWN
                  }
                />
              ))}
            </AnimatePresence>
          </RenameScope>
          {collapsible && (
            <li className="flex">
              <button
                type="button"
                data-kettu-slot="sidebar-item"
                data-sidebar-row=""
                tabIndex={-1}
                onClick={() => toggleShowAll(!allShown)}
                className="ui-as-side__item kettu-side-more"
              >
                <span className="ui-as-side__text">
                  {allShown ? t('list.showLess') : t('list.showMore', { count: limited.hidden })}
                </span>
              </button>
            </li>
          )}
          {visibleSettledRows.length > 0 && (
            <li className="flex flex-col" data-settled-section="">
              <button
                type="button"
                data-kettu-slot="sidebar-item"
                data-sidebar-row=""
                data-settled-toggle={key}
                aria-expanded={settledOpen}
                tabIndex={-1}
                onClick={() => toggleSettledExpanded(key)}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowRight' && !settledOpen) {
                    event.preventDefault()
                    setSettledExpanded(key, true)
                  } else if (event.key === 'ArrowLeft' && settledOpen) {
                    event.preventDefault()
                    setSettledExpanded(key, false)
                  }
                }}
                className="ui-as-side__item kettu-side-settled"
              >
                <span className="ui-as-side__text">
                  {t('list.settled', { count: visibleSettledRows.length })}
                </span>
                <span className="kettu-side-settled__arrow" aria-hidden>
                  <Glyph icon={ArrowRight01Icon} size={13} />
                </span>
              </button>
              {settledOpen && (
                <ul className="flex flex-col" data-settled-list="">
                  <RenameScope value={key}>
                    <AnimatePresence initial={false}>
                      {visibleSettledRows.map((row) => (
                        <GroupRow key={row.id} row={row} indent settled />
                      ))}
                    </AnimatePresence>
                  </RenameScope>
                </ul>
              )}
            </li>
          )}
          <GroupRenameHints scope={key} />
        </ul>
      )}
    </>
  )
})

/** A session's row or a task's, as a group lists it. */
const GroupRow = memo(function GroupRow({
  row,
  indent,
  tabStopDisabled,
  showHost,
  showProject,
  sortGroupKey,
  pastLimit,
  settled,
}: {
  row: SidebarRow
  indent?: boolean
  tabStopDisabled?: boolean
  showHost?: boolean
  showProject?: boolean
  sortGroupKey?: string
  pastLimit?: boolean
  settled?: boolean
}) {
  if (row.kind === 'session') {
    return (
      <SessionRow
        node={row.node}
        indent={indent}
        tabStopDisabled={tabStopDisabled}
        showHost={showHost}
        showProject={showProject}
        sortGroupKey={sortGroupKey}
        pastLimit={pastLimit}
        settled={settled}
      />
    )
  }
  if (row.kind === 'bot-work') {
    return <BotWorkGroupRow groupKey={row.id} botId={row.botId} nodes={row.nodes} />
  }
  if (row.kind === 'routine') {
    return <RoutineRow routine={row.routine} indent={indent} />
  }
  return (
    <TaskRow
      task={row.task}
      origin={row.origin}
      indent={indent}
      tabStopDisabled={tabStopDisabled}
      showHost={showHost}
      showProject={showProject}
      sortGroupKey={sortGroupKey}
      pastLimit={pastLimit}
    />
  )
})

/** `next`, with the nodes of rows that did not change kept from before, so those rows skip a render. */
function useKeptNodes(next: SessionNode[]): SessionNode[] {
  const [kept, setKept] = useState({ from: next, nodes: next })
  if (kept.from === next) return kept.nodes
  const nodes = keepSameNodes(kept.nodes, next)
  setKept({ from: next, nodes })
  return nodes
}

/**
 * Applies `"Show active sessions first"` stably across streaming/progress updates: active rows
 * preserve their relative order within the same tier and only move when their status tier changes
 * (or when the project's sort mode or custom order changes).
 */
function useStableActiveRows(
  rows: SidebarRow[],
  enabled: boolean,
  sortMode: SessionSortMode,
  customOrder: readonly string[] | undefined,
  away: boolean,
): SidebarRow[] {
  const [state, setState] = useState<{
    rows: SidebarRow[]
    enabled: boolean
    sortMode: SessionSortMode
    customOrder: readonly string[] | undefined
    away: boolean
    result: SidebarRow[]
    snapshot: ActiveSessionOrderSnapshot | null
  }>(() => {
    const initial = orderSidebarRowsActiveFirst(rows, { enabled, away })
    return {
      rows,
      enabled,
      sortMode,
      customOrder,
      away,
      result: initial.rows,
      snapshot: initial.snapshot,
    }
  })
  if (
    state.rows === rows &&
    state.enabled === enabled &&
    state.sortMode === sortMode &&
    state.customOrder === customOrder &&
    state.away === away
  ) {
    return state.result
  }
  const reset = !enabled || state.sortMode !== sortMode || state.customOrder !== customOrder
  const next = orderSidebarRowsActiveFirst(rows, {
    enabled,
    away,
    previous: reset ? null : state.snapshot,
  })
  setState({
    rows,
    enabled,
    sortMode,
    customOrder,
    away,
    result: next.rows,
    snapshot: next.snapshot,
  })
  return next.rows
}

/**
 * The pinned projects and No project groups, then the pinned sessions and tasks, of the hosts
 * shown. Its title folds them. With `hostId`, that host's pins under its heading: no title, and
 * folded only with the host.
 */
export const PinnedGroup = memo(function PinnedGroup({
  projects,
  allProjects,
  nameHints,
  shownBotIds,
  hosts: shownHosts,
  hostId,
  away,
  statusMatches,
  headless = false,
  onEdit,
  onImport,
  onArchive,
  onRemove,
  onCreateGroup,
}: {
  projects: readonly Project[]
  allProjects: readonly Project[]
  nameHints: ReadonlyMap<string, string>
  shownBotIds: ReadonlySet<string> | undefined
  hosts?: readonly (string | null)[]
  hostId?: string | null
  away?: readonly string[]
  statusMatches?: SidebarStatusMatches | null
  /** When true, renders only the body rows inside an Activity bar explorer view. */
  headless?: boolean
  onEdit: (project: Project) => void
  onImport: (project: Project) => void
  onArchive: (project: Project) => void
  onRemove: (project: Project) => void
  onCreateGroup: (hostId: string | null, assignProject?: Project) => void
}) {
  const { t } = useTranslation('sidebar')
  const underHost = hostId !== undefined
  const groupKey = underHost ? `${PINNED_GROUP}:${hostId ?? THIS_COMPUTER}` : PINNED_GROUP
  const hosts = useMemo(() => (hostId !== undefined ? [hostId] : shownHosts), [hostId, shownHosts])
  const open = useViewStore((s) => underHost || headless || !s.collapsedProjects[PINNED_GROUP])
  const sessionStatusFilters = useViewStore((s) => s.sessionStatusFilters)
  const hasStatusFilters = sessionStatusFilters.length > 0
  const pinnedGroupStop = useIsGroupTabStop(PINNED_GROUP, !underHost)
  const [sortOpen, setSortOpen] = useState(false)
  const [sortMounted, setSortMounted] = useState(false)
  if (sortOpen && !sortMounted) setSortMounted(true)
  const [ctxOpen, setCtxOpen] = useState(false)
  const [ctxMounted, setCtxMounted] = useState(false)
  if (ctxOpen && !ctxMounted) setCtxMounted(true)
  const noProjects = useProjectsStore((s) => s.noProjects)
  const localNoProject = noProjects[noProjectKey(null)]
  const sortMode: PinnedSessionSortMode = localNoProject?.pinnedSessionSort ?? 'pin'
  const customOrder = localNoProject?.pinnedSessionOrder
  const canSort = canSortPinnedSessions(localNoProject)
  const summaries = useSessionsStore(useShallow((s) => pinnedSummaries(s.byId)))
  const tree = useKeptNodes(
    useMemo(
      () =>
        pinnedTree(Object.fromEntries(summaries.map((x) => [x.id, x]))).filter(
          (node) =>
            (!hosts || hosts.includes(hostOfSession(node.summary))) &&
            !isSessionInArchivedProject(node.summary, allProjects),
        ),
      [summaries, hosts, allProjects],
    ),
  )
  const tasks = useTasksStore(
    useShallow((s) =>
      pinnedTasks(s.summaries).filter((task) => {
        if (hosts && !hosts.includes(hostOfPath(task.projectPath))) return false
        const owner = findProjectForPath(allProjects, task.projectPath)
        return !(owner && isProjectArchived(owner))
      }),
    ),
  )
  const baseRows = useMemo(
    () => sortedSidebarRows(tree, tasks, sortMode, customOrder, 'bottom'),
    [tree, tasks, sortMode, customOrder],
  )
  const awaySet = useMemo(() => new Set(away ?? []), [away])
  const rows = useMemo(() => {
    if (!hasStatusFilters) return baseRows
    return filterSidebarRowsByStatus(baseRows, sessionStatusFilters, {
      away: (row) => {
        const h =
          row.kind === 'session'
            ? hostOfSession(row.node.summary)
            : row.kind === 'task'
              ? hostOfPath(row.task.projectPath)
              : null
        return h !== null && awaySet.has(h)
      },
    })
  }, [baseRows, hasStatusFilters, sessionStatusFilters, awaySet])

  const persistPinnedSort = useCallback(
    (nextSort: PinnedSessionSortMode, order?: readonly string[]) => {
      useProjectsStore
        .getState()
        .setPinnedSessionSort(nextSort, order)
        .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
    },
    [],
  )

  const readGlobalPinnedRowIds = useCallback(() => {
    const allTree = pinnedTree(useSessionsStore.getState().byId).filter(
      (node) => !isSessionInArchivedProject(node.summary, allProjects),
    )
    const allTasks = pinnedTasks(useTasksStore.getState().summaries).filter((task) => {
      const owner = findProjectForPath(allProjects, task.projectPath)
      return !(owner && isProjectArchived(owner))
    })
    return sortedSidebarRows(allTree, allTasks, sortMode, customOrder, 'bottom').map((r) => r.id)
  }, [allProjects, customOrder, sortMode])

  const handlePinnedSortChange = useCallback(
    (nextSort: PinnedSessionSortMode) => {
      if (nextSort === 'custom' && (!customOrder || customOrder.length === 0)) {
        persistPinnedSort('custom', readGlobalPinnedRowIds())
      } else {
        persistPinnedSort(nextSort)
      }
    },
    [customOrder, persistPinnedSort, readGlobalPinnedRowIds],
  )

  const handlePinnedReorder = useCallback(
    (rowId: string, targetId: string, position: 'before' | 'after') => {
      if (hasStatusFilters) return
      const currentIds = rows.map((r) => r.id)
      const reordered = reorderRowIds(currentIds, rowId, targetId, position)
      if (!reordered) return
      const nextOrder = mergePinnedSessionOrder({
        sortMode,
        customOrder,
        globalOrder: readGlobalPinnedRowIds(),
        reordered,
      })
      const prevSort = sortMode
      const prevOrder = customOrder
      persistPinnedSort('custom', nextOrder)
      if (prevSort !== 'custom') {
        toast(t('sort.switchedToCustom', { name: t('pinned.label') }), {
          label: t('sort.undo'),
          onClick: () => persistPinnedSort(prevSort, prevOrder ?? []),
        })
      }
    },
    [customOrder, hasStatusFilters, persistPinnedSort, readGlobalPinnedRowIds, rows, sortMode, t],
  )

  const listRef = useRef<HTMLUListElement>(null)
  useEffect(() => {
    const element = listRef.current
    if (!open || !canSort || hasStatusFilters || !element || rows.length < 2) {
      registerSidebarSortGroup(groupKey, null)
      return
    }
    registerSidebarSortGroup(groupKey, { element, onReorder: handlePinnedReorder })
    return () => registerSidebarSortGroup(groupKey, null)
  }, [groupKey, open, canSort, hasStatusFilters, rows.length, handlePinnedReorder])

  // A No project group shows while it has sessions or an unsent scratch draft, pinned or not.
  const pinnedHostScope = useMemo(() => hosts ?? [null], [hosts])
  const localStatusMatches = useSidebarStatusMatches({
    projects,
    allProjects,
    hosts: pinnedHostScope,
    away,
    shownBotIds,
  })
  const activeStatusMatches = statusMatches !== undefined ? statusMatches : localStatusMatches
  const scratchHosts = useSessionsStore(
    useShallow((s) => hostsWithNoProjectSessions(s.byId, pinnedHostScope)),
  )
  const scratchDraftHostsKey = useDraftedSelector(
    (ids) =>
      pinnedHostScope
        .filter((h) => ids.has(newSessionDraftId({ noProject: true, hostId: h })))
        .map((h) => h ?? 'local')
        .join('\0'),
    '',
  )
  const folders = useMemo(() => {
    const draftedHostKeys = scratchDraftHostsKey ? new Set(scratchDraftHostsKey.split('\0')) : null
    const base = pinnedFolders(projects, noProjects, hosts).filter(
      (folder) =>
        folder.project ||
        scratchHosts.includes(folder.hostId) ||
        Boolean(draftedHostKeys?.has(folder.hostId ?? 'local')),
    )
    if (!activeStatusMatches) return base
    return base.filter((folder) =>
      folder.project
        ? activeStatusMatches.projectPaths.has(folder.project.path)
        : activeStatusMatches.scratchHosts.has(folder.hostId),
    )
  }, [projects, noProjects, hosts, scratchHosts, scratchDraftHostsKey, activeStatusMatches])
  const canReorderFolders =
    !hasStatusFilters && canReorderPinnedProjects(localNoProject) && folders.length > 1
  const handlePinnedFolderMove = useCallback(
    (from: number, to: number) => {
      const { projects: allHostProjects, noProjects: allNoProjects } = useProjectsStore.getState()
      const globalOrder = pinnedFolders(allHostProjects, allNoProjects, null).map(pinnedFolderKey)
      const nextOrder = reorderPinnedProjectOrder(
        localNoProject?.pinnedProjectOrder,
        folders.map(pinnedFolderKey),
        from,
        to,
        globalOrder,
      )
      if (!nextOrder) return
      useProjectsStore
        .getState()
        .setPinnedProjectOrder(nextOrder)
        .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
    },
    [folders, localNoProject?.pinnedProjectOrder],
  )
  if (rows.length === 0 && folders.length === 0) return null
  const showHost = showsHostAcrossHosts(hosts)
  const toggle = () => toggleGroup(PINNED_GROUP)
  const showSortControl = canSort && rows.length > 0
  const showPlacementControl = !underHost && showHost
  const showHeaderMenu = showSortControl || showPlacementControl
  const headerMenuItems =
    sortMounted || ctxMounted ? (
      <>
        {showSortControl && (
          <PinnedSortMenuItems value={sortMode} onChange={handlePinnedSortChange} />
        )}
        {showSortControl && showPlacementControl && <DropdownMenuSeparator />}
        {showPlacementControl && <SidebarPinsMenu />}
      </>
    ) : null
  const headerToolLabel = showSortControl ? t('pinned.sortLabel') : t('pinned.placementLabel')
  const headerButton = (
    <button
      type="button"
      data-sidebar-row=""
      tabIndex={pinnedGroupStop ? 0 : -1}
      aria-expanded={open}
      onClick={toggle}
      onKeyDown={(event) => {
        if (event.key === 'ArrowRight' && !open) toggle()
        else if (event.key === 'ArrowLeft' && open) toggle()
      }}
      data-kettu-slot="sidebar-group"
      className="ui-as-side__label kettu-side-label"
    >
      {t('pinned.label')}
      <span className="kettu-side-label__arrow" aria-hidden>
        <Glyph icon={ArrowRight01Icon} size={12} />
      </span>
    </button>
  )
  const content = (
    <>
      {folders.length > 0 && (
        <SortableList onMove={handlePinnedFolderMove} onPress={toggleGroup}>
          {folders.map(({ project, hostId: folderHost }, index) => {
            const folderKey = project?.path ?? noProjectGroup(folderHost)
            return (
              <SortableGroup
                key={folderKey}
                id={folderKey}
                index={index}
                disabled={!canReorderFolders}
              >
                {(handleRef) => (
                  <ProjectGroup
                    project={project}
                    hint={project ? nameHints.get(project.path) : undefined}
                    shownBotIds={shownBotIds}
                    onEdit={onEdit}
                    onImport={onImport}
                    onArchive={onArchive}
                    onRemove={onRemove}
                    onCreateGroup={onCreateGroup}
                    hostId={folderHost}
                    away={folderHost !== null && away?.includes(folderHost)}
                    showHost={showHost}
                    handleRef={handleRef}
                  />
                )}
              </SortableGroup>
            )
          })}
        </SortableList>
      )}
      <ul ref={listRef} data-pinned-rows="" className="flex flex-col">
        <RenameScope value={groupKey}>
          <AnimatePresence initial={false}>
            {rows.map((row) => (
              <GroupRow
                key={row.id}
                row={row}
                showHost={showHost}
                showProject
                sortGroupKey={
                  canSort && !hasStatusFilters && rows.length > 1 ? groupKey : undefined
                }
              />
            ))}
          </AnimatePresence>
        </RenameScope>
        <GroupRenameHints scope={groupKey} />
      </ul>
    </>
  )
  if (underHost) return <div className="kettu-host-pins">{content}</div>
  if (headless) return <div className="ui-as-side__group ui-as-chat-pinned">{content}</div>
  return (
    <div
      className="ui-as-side__group ui-as-chat-pinned"
      role="group"
      aria-label={t('pinned.label')}
    >
      <div className="kettu-pinned-head" data-menu={sortOpen || ctxOpen || undefined}>
        {showHeaderMenu ? (
          <ContextMenu
            onOpenChange={setCtxOpen}
            onOpenChangeComplete={(next) => {
              if (!next) setCtxMounted(false)
            }}
          >
            <ContextMenuTrigger render={headerButton} />
            {ctxMounted && <ContextMenuContent>{headerMenuItems}</ContextMenuContent>}
          </ContextMenu>
        ) : (
          headerButton
        )}
        {showHeaderMenu && (
          <DropdownMenu
            open={sortOpen}
            onOpenChange={setSortOpen}
            onOpenChangeComplete={(next) => {
              if (!next) setSortMounted(false)
            }}
          >
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label={headerToolLabel}
                  title={headerToolLabel}
                  className="ui-as-chat-row__tool kettu-pinned-sort"
                />
              }
            >
              <Glyph icon={showSortControl ? ArrowUpDownIcon : MoreHorizontalIcon} size={13.5} />
            </DropdownMenuTrigger>
            {sortMounted && (
              <DropdownMenuContent align="start">{headerMenuItems}</DropdownMenuContent>
            )}
          </DropdownMenu>
        )}
      </div>
      {open && content}
    </div>
  )
})

/**
 * The cards over the account row: the web client's insecure page, agents that need sign-in, the
 * offer to turn remote access on and one update card for Kettu and the harnesses, never stacked.
 */
const LOCAL_HIGH_PRIORITY_FLEET_PHASES = new Set([
  'available',
  'downloading',
  'ready',
  'ready_self_hold',
  'awaiting_confirmation',
  'waiting_idle',
  'awaiting_host_confirmation',
  'restarting',
  'failed',
])

export function SidebarNotices() {
  const { proxyUnreachable, signIn } = useNotices()
  const { card, items, batch } = useUpdates()
  const fleet = useFleetSidebarSummary()
  const insecure = useInsecureState() === 'shown'
  const offer = useRemoteOffer()
  const idleBots = useIdleBots()
  const beta = useUpdatesStore((s) => s.beta)
  const [betaHolding, setBetaHolding] = useState(false)
  const hasUpdateCard = Boolean(fleet || card)
  const betaEligible = !isWeb && isBetaPromptEligible(beta)
  // Only active local downloads/restarts/confirmations or active batches supersede an eligible
  // beta confirmation card; passive post-update notices, remote-only offers, and harness updates
  // step aside until the user confirms, snoozes, or dismisses the beta prompt.
  const fleetBlocksBeta = Boolean(
    fleet &&
    (fleet.batchActive ||
      fleet.summary.nodes.some(
        (node) => node.isSelf && LOCAL_HIGH_PRIORITY_FLEET_PHASES.has(node.phase),
      )),
  )
  const cardBlocksBeta = Boolean(
    card &&
    (card.kind === 'installing' ||
      card.kind === 'batch' ||
      card.kind === 'waiting' ||
      card.kind === 'failed' ||
      (card.kind === 'one' && card.item.kind === 'app' && card.item.notice.kind !== 'updated') ||
      (card.kind === 'several' &&
        card.items.some((item) => item.kind === 'app' && item.notice.kind !== 'updated'))),
  )
  const showBetaCard = (betaEligible || betaHolding) && !fleetBlocksBeta && !cardBlocksBeta
  return (
    <div className="kettu-foot-cards">
      {insecure && <InsecureCard />}
      {proxyUnreachable && <ProxyNoticeCard status={proxyUnreachable} />}
      {signIn.length > 0 && <SignInCard agents={signIn} />}
      {offer && <RemoteOfferCard offer={offer} />}
      {idleBots.length > 0 && <IdleBotsCard bots={idleBots} />}
      {showBetaCard ? (
        <BetaVerifyCard onHoldChange={setBetaHolding} />
      ) : fleet ? (
        <FleetSidebarCard fleet={fleet} />
      ) : card ? (
        <UpdateCardView card={card} items={items} batch={batch} />
      ) : (
        <BetaVerifyCard onHoldChange={setBetaHolding} />
      )}
      <StarCard
        blocked={
          insecure ||
          !!proxyUnreachable ||
          signIn.length > 0 ||
          !!offer ||
          idleBots.length > 0 ||
          hasUpdateCard ||
          betaEligible
        }
      />
    </div>
  )
}

/** One or more agents need sign-in; dismissed agents stay hidden until they sign in again. */
function SignInCard({ agents }: { agents: readonly AgentStatus[] }) {
  const { t } = useTranslation('sidebar')
  const label = signInLabel(agents)
  const single = agents.length === 1 ? agents[0]! : null
  const onOpen = () => (single ? openAgentSettings(single.id) : openSettings('agents'))
  return (
    <NoticeCard
      icon={
        single ? (
          <SignInAgentMark agentId={single.id} />
        ) : (
          <SignInMarkStack agents={agents} onOpen={onOpen} />
        )
      }
      text={label}
      label={label}
      detail={t(
        single && usesModelProviders(single)
          ? 'footer.signInProviderDetail'
          : 'footer.signInDetail',
      )}
      fades={agents.length > 3}
      onOpen={onOpen}
      onDismiss={() => dismissSignIn(agents.map((agent) => agent.id))}
    />
  )
}
