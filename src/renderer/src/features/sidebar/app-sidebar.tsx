import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  Add01Icon,
  ArrowRight01Icon,
  ArrowUpDownIcon,
  Layers01Icon,
  MoreHorizontalIcon,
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
import { collectFinishedArchivableIds } from '@shared/session-auto-archive'
import { isProjectPinned, reorderSectionRowIds } from '@shared/session-pin'
import { countDraftedRows, draftedIdsKeyForRows, prioritizeDraftRows } from '@shared/sidebar-drafts'
import { archiveSession, newSession, unarchiveSession } from '@renderer/app/actions'
import { retryHostState } from '@renderer/app/bootstrap'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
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
import { UpdateCardView } from '@renderer/features/updates/update-card'
import { FleetSidebarCard } from '@renderer/features/updates/fleet-sidebar-card'
import { NoticeCard } from '@renderer/features/updates/update-notice'
import { useUpdates } from '@renderer/features/updates/use-updates'
import { findBotWorkRequest } from '@renderer/lib/bot-ui-state'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import { useSameList } from '@renderer/lib/use-same-list'
import { useFleetSidebarSummary } from '@renderer/stores/fleet-updates'
import { loadProjectRepositories } from '@renderer/stores/git'
import { isMultiRepoProject, isProjectRepository } from '@renderer/stores/project-repos'
import {
  isAway,
  reorderHostOrder,
  shownHosts,
  useOtherHost,
  useOtherHosts,
} from '@renderer/stores/hosts'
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
  pinnedFolderKey,
  pinnedFolders,
  pinnedProjectOrder,
  projectFolders,
  projectSessionSort,
  reorderPinnedProjectOrder,
  useProjectsStore,
} from '@renderer/stores/projects'
import {
  hasNoProjectSessions,
  hostGroup,
  hostOfSession,
  hostOrderedSidebarEntries,
  hostsWithNoProjectSessions,
  keepSameNodes,
  noProjectGroup,
  partitionCollapsedRows,
  pinnedSummaries,
  pinnedTree,
  projectGroupSummaries,
  groupSessionTree,
  reorderRowIds,
  resolveOpenSidebarIds,
  sidebarTabStop,
  sortedSidebarRows,
  type SessionNode,
  type SidebarRow,
  type SidebarTabStop,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { registerSidebarSortGroup } from '@renderer/features/split/sidebar-reorder'
import { listedTasks, pinnedTasks, useTasksStore } from '@renderer/stores/tasks'
import { useBotsStore } from '@renderer/stores/bots'
import {
  EMPTY_OPEN_SESSIONS,
  isProjectsGroupOpen,
  openAgentSettings,
  openSettings,
  openSplitSessionIds,
  PINNED_GROUP,
  projectsGroupKey,
  setProjectSort,
  showAllRows,
  THIS_COMPUTER,
  toggleProjectsGroup,
  useViewStore,
} from '@renderer/stores/view'
import { dismissSignIn } from '@renderer/stores/sign-in-notice'
import { StarCard } from '@renderer/features/github-star/star-prompts'
import { IdleBotsCard } from '@renderer/features/bots/idle-bots-card'
import { useIdleBots } from '@renderer/features/bots/use-idle-bots'
import { useDraftedSelector } from '@renderer/features/session/composer/drafts'
import { projectNameHints } from '@renderer/features/session/project-names'
import { ActivityView } from './activity-view'
import { AddProjectButton } from './add-project'
import { LocateCurrentSessionButton } from './locate-session'
import { useAutoFollowActiveSession } from './reveal-session'
import { ArchiveProjectDialog } from './archive-project'
import { EditProjectDialog } from './edit-project'
import { BotsGroup, HostBots } from './bot-group'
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
import { SignInEndCard } from './sign-in-end-card'
import { SignInAgentMark, SignInMarkStack } from './sign-in-mark'
import {
  NoProjectMenuItems,
  PinnedSortMenuItems,
  ProjectMenuItems,
  ProjectSortMenuItems,
} from './project-menu'
import { CreateProjectGroupDialog, DissolveProjectGroupDialog } from './project-group-dialog'
import { ActivityGroupedProjectList, GroupedProjectList } from './project-group-list'
import { ProjectReposCard, ProjectRepoSummaryBadge } from './project-repos-card'
import { RemoveProjectDialog } from './remove-project'
import { GroupRenameHints } from './rename-hints'
import { RenameScope } from './rename-scope'
import { collapsedFolderStatus, folderStatusText } from './folder-status'
import { limitRows, rowInSight, ROWS_SHOWN } from './row-limit'
import { hasSessionIndicator } from './row-status'
import { RowEnd, SessionIndicator } from './session-indicator'
import { SessionRow } from './session-row'
import { SortableGroup, SortableList } from './sortable-list'
import { TaskRow } from './task-row'

const EMPTY_DRAFTED_IDS: ReadonlySet<string> = new Set()

/**
 * The sidebar's list under its menu, in App Shell's look: Pinned, then No project and the projects
 * as folders holding their sessions; with other hosts, Needs you and each host's projects
 * under its heading.
 */
export function SidebarList() {
  const { t } = useTranslation(['sidebar', 'common'])
  useAutoFollowActiveSession()
  const projects = useProjectsStore((s) => s.projects)
  const visibleProjects = useMemo(() => activeProjects(projects), [projects])
  const noProjects = useProjectsStore((s) => s.noProjects)
  const projectGroups = useProjectsStore((s) => s.projectGroups)
  const projectsLoaded = useProjectsStore((s) => s.loaded)
  const sessionsLoaded = useSessionsStore((s) => s.loaded)
  const loaded = projectsLoaded && sessionsLoaded
  const loadError = useProjectsStore((s) => s.error)
  const sessionsError = useSessionsStore((s) => s.error)
  // Every project stays listed, with sessions or without, until it is removed from its menu; the
  // list follows its Tab stop, and each group follows its own sessions.
  const tasks = useTasksStore((s) => s.summaries)
  const main = useViewStore((s) => s.main)
  const openSessionIds = useViewStore(useShallow(openSplitSessionIds))
  const sidebarView = useViewStore((s) => s.sidebarView)
  const collapsedProjects = useViewStore((s) => s.collapsedProjects)
  const projectSort = useViewStore((s) => s.projectSort)
  const expandedParents = useViewStore((s) => s.expandedParents)
  const others = useOtherHosts()
  const hostFilter = useViewStore((s) => s.hostFilter)
  const hostOrder = useViewStore((s) => s.hostOrder)
  // With other hosts, the list groups by host; with none, it is as it always was.
  const hosts = useMemo(
    () => (others.length > 0 ? shownHosts(others, hostFilter, hostOrder) : null),
    [others, hostFilter, hostOrder],
  )
  const away = useMemo(
    () => others.filter((host) => isAway(host.connection)).map((host) => host.id),
    [others],
  )
  // The list has one Tab stop, chosen from the store so a hidden shown row leaves it to a header.
  const stopKey = useSessionsStore((s) =>
    tabStopKey(
      sidebarTabStop(
        { main, collapsedProjects, expandedParents, openSessionIds, hosts, away, projectSort },
        s.byId,
        projects,
        tasks,
        noProjects,
        projectGroups,
      ),
    ),
  )
  const stop = useMemo(() => tabStopOf(stopKey), [stopKey])
  // One dialog each serves every project; they mount the first time a project asks for them.
  const [importing, setImporting] = useState<{ project: Project; open: boolean } | null>(null)
  const [editing, setEditing] = useState<{ path: string; open: boolean } | null>(null)
  const [archiving, setArchiving] = useState<{ project: Project; open: boolean } | null>(null)
  const [removing, setRemoving] = useState<{ project: Project; open: boolean } | null>(null)
  const [creatingGroup, setCreatingGroup] = useState<{
    hostId: string | null
    assignProject?: Project
    open: boolean
  } | null>(null)
  const [dissolvingGroup, setDissolvingGroup] = useState<{
    hostId: string | null
    group: ProjectGroup
    projectCount: number
    open: boolean
  } | null>(null)
  const importSessions = (project: Project) => setImporting({ project, open: true })
  const editProject = (project: Project) => setEditing({ path: project.path, open: true })
  const archiveProject = (project: Project) => setArchiving({ project, open: true })
  const removeProject = (project: Project) => setRemoving({ project, open: true })
  const createGroup = (hostId: string | null, assignProject?: Project) =>
    setCreatingGroup({ hostId, assignProject, open: true })
  const dissolveGroup = (hostId: string | null, group: ProjectGroup, projectCount: number) =>
    setDissolvingGroup({ hostId, group, projectCount, open: true })
  const editingProject = editing
    ? (projects.find((item) => item.path === editing.path) ?? null)
    : null

  return (
    <div className="kettu-side-list" role="presentation" onKeyDown={moveRowFocus}>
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
            <NeedsYouGroup hosts={hosts} away={away} />
            {/* 仅选中单台主机时，Bots 独立成组且项目区隐藏冗余主机头，直接回退为标准 Projects 分组。 */}
            {hosts.length === 1 && (
              <BotsGroup hostId={hosts[0]} away={hosts[0] !== null && away.includes(hosts[0])} />
            )}
            <PinnedGroup
              projects={visibleProjects}
              allProjects={projects}
              stop={stop}
              hosts={hosts}
              away={away}
              onEdit={editProject}
              onImport={importSessions}
              onArchive={archiveProject}
              onRemove={removeProject}
              onCreateGroup={createGroup}
            />
            {hosts.length === 1 ? (
              <SingleHostProjects
                hostId={hosts[0]}
                projects={visibleProjects}
                stop={stop}
                onEdit={editProject}
                onImport={importSessions}
                onArchive={archiveProject}
                onRemove={removeProject}
                onCreateGroup={createGroup}
                onDissolveGroup={dissolveGroup}
              />
            ) : (
              <SortableList
                className="kettu-side-hosts"
                onMove={(from, to) => moveHost(hosts, from, to)}
                onPress={toggleGroup}
              >
                {hosts.map((hostId, index) => (
                  <HostSection
                    key={hostId ?? THIS_COMPUTER}
                    hostId={hostId}
                    index={index}
                    projects={visibleProjects}
                    stop={stop}
                    onEdit={editProject}
                    onImport={importSessions}
                    onArchive={archiveProject}
                    onRemove={removeProject}
                    onCreateGroup={createGroup}
                    onDissolveGroup={dissolveGroup}
                  />
                ))}
              </SortableList>
            )}
          </>
        ) : (
          <>
            <BotsGroup />
            <PinnedGroup
              projects={visibleProjects}
              allProjects={projects}
              stop={stop}
              onEdit={editProject}
              onImport={importSessions}
              onArchive={archiveProject}
              onRemove={removeProject}
              onCreateGroup={createGroup}
            />
            <SingleHostProjects
              hostId={null}
              projects={visibleProjects}
              stop={stop}
              onEdit={editProject}
              onImport={importSessions}
              onArchive={archiveProject}
              onRemove={removeProject}
              onCreateGroup={createGroup}
              onDissolveGroup={dissolveGroup}
            />
          </>
        )}
      </div>
      {importing && (
        <ImportSessionsDialog
          project={importing.project}
          open={importing.open}
          onOpenChange={(open) => setImporting({ ...importing, open })}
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
      {dissolvingGroup && (
        <DissolveProjectGroupDialog
          hostId={dissolvingGroup.hostId}
          group={dissolvingGroup.group}
          projectCount={dissolvingGroup.projectCount}
          open={dissolvingGroup.open}
          onOpenChange={(open) => setDissolvingGroup({ ...dissolvingGroup, open })}
        />
      )}
    </div>
  )
}

/** Whether `hostId` has a session started with No project that the list shows. */
function useHasNoProjectSessions(hostId: string | null): boolean {
  return useSessionsStore((s) => hasNoProjectSessions(s.byId, hostId))
}

/** `hosts` with the one at `from` moved to `to`, kept as this window's order. */
function moveHost(hosts: readonly (string | null)[], from: number, to: number): void {
  const order = reorderHostOrder(useViewStore.getState().hostOrder, hosts, from, to)
  useViewStore.setState({ hostOrder: order })
}

/** Sort button for a Projects or host header; hover-revealed in manual mode, highlighted in activity mode. */
function ProjectSortButton({
  value,
  onChange,
  onOpenChange,
  className,
}: {
  value: ProjectSortMode
  onChange: (next: ProjectSortMode) => void
  onOpenChange?: (open: boolean) => void
  className?: string
}) {
  const { t } = useTranslation('sidebar')
  const [open, setOpen] = useState(false)
  const [mounted, setMounted] = useState(false)
  if (open && !mounted) setMounted(true)
  const active = value === 'activity'
  const label = active ? t('projectSort.activeLabel') : t('projectSort.label')
  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        onOpenChange?.(next)
      }}
      onOpenChangeComplete={(next) => {
        if (!next) setMounted(false)
      }}
    >
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            tabIndex={-1}
            aria-label={label}
            title={label}
            data-active={active ? '' : undefined}
            className={cn('ui-as-chat-row__tool kettu-projects-sort', className)}
          />
        }
      >
        <Glyph icon={ArrowUpDownIcon} size={13.5} />
      </DropdownMenuTrigger>
      {mounted && (
        <DropdownMenuContent align="end">
          <ProjectSortMenuItems value={value} onChange={onChange} />
        </DropdownMenuContent>
      )}
    </DropdownMenu>
  )
}

/**
 * Activity-sorted host project list (mounted only when `projectSort === 'activity'` so manual
 * mode incurs zero session/task store subscription overhead). Subscribes to a flat shallow-compared
 * order signature so session heartbeats that do not change project order skip re-renders.
 */
function ActivityHostProjectList({
  projects,
  groups,
  noProjectPinned,
  stop,
  onEdit,
  onImport,
  onArchive,
  onRemove,
  onCreateGroup,
  onDissolveGroup,
  hostId,
  away,
}: {
  projects: readonly Project[]
  groups: readonly ProjectGroup[]
  noProjectPinned: boolean
  stop: SidebarTabStop | null
  onEdit: (project: Project) => void
  onImport: (project: Project) => void
  onArchive: (project: Project) => void
  onRemove: (project: Project) => void
  onCreateGroup: (hostId: string | null, assignProject?: Project) => void
  onDissolveGroup: (hostId: string | null, group: ProjectGroup, projectCount: number) => void
  hostId: string | null
  away: boolean
}) {
  const allProjects = useProjectsStore((s) => s.projects)
  const tasks = useTasksStore((s) => s.summaries)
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
          away,
          byId: s.byId,
          tasks,
        }),
      ),
    ),
  )
  const entries = useMemo(
    () =>
      decodeHostSidebarOrder(orderTokens, projects, groups, noProjectGroup(hostId), (groupId) =>
        projectGroupCollapseKey(hostId, groupId),
      ),
    [orderTokens, projects, groups, hostId],
  )
  const renderProject = (project: Project) => (
    <ProjectGroup
      project={project}
      stop={stop}
      onEdit={onEdit}
      onImport={onImport}
      onArchive={onArchive}
      onRemove={onRemove}
      onCreateGroup={onCreateGroup}
      hostId={hostId}
      away={away}
    />
  )
  const renderNoProject = () => (
    <ProjectGroup
      project={null}
      stop={stop}
      onEdit={onEdit}
      onImport={onImport}
      onArchive={onArchive}
      onRemove={onRemove}
      onCreateGroup={onCreateGroup}
      hostId={hostId}
      away={away}
    />
  )
  if (groups.length > 0) {
    return (
      <ActivityGroupedProjectList
        hostId={hostId}
        entries={entries}
        stop={stop}
        away={away}
        onToggleCollapse={toggleGroup}
        onCreateGroup={(targetHost) => onCreateGroup(targetHost)}
        onDissolveGroup={onDissolveGroup}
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
}

/**
 * A host's unpinned No project group and projects outside Pinned. Manual mode keeps No project
 * above draggable projects and groups; activity mode orders No project, groups, and projects
 * together by live running/attention state and recency without mutating saved manual order.
 */
function ProjectList({
  projects,
  noProjectPinned,
  projectSort,
  stop,
  onEdit,
  onImport,
  onArchive,
  onRemove,
  onCreateGroup,
  onDissolveGroup,
  hostId = null,
  away = false,
}: {
  projects: readonly Project[]
  noProjectPinned: boolean
  projectSort: ProjectSortMode
  stop: SidebarTabStop | null
  onEdit: (project: Project) => void
  onImport: (project: Project) => void
  onArchive: (project: Project) => void
  onRemove: (project: Project) => void
  onCreateGroup: (hostId: string | null, assignProject?: Project) => void
  onDissolveGroup: (hostId: string | null, group: ProjectGroup, projectCount: number) => void
  hostId?: string | null
  away?: boolean
}) {
  const groups = useProjectsStore((s) => hostProjectGroups(s.projectGroups, hostId))
  const shown = useMemo(() => projects.filter((project) => project.pinnedAt == null), [projects])
  if (projectSort === 'activity') {
    return (
      <ActivityHostProjectList
        projects={shown}
        groups={groups}
        noProjectPinned={noProjectPinned}
        stop={stop}
        onEdit={onEdit}
        onImport={onImport}
        onArchive={onArchive}
        onRemove={onRemove}
        onCreateGroup={onCreateGroup}
        onDissolveGroup={onDissolveGroup}
        hostId={hostId}
        away={away}
      />
    )
  }
  const noProjectRow = !noProjectPinned ? (
    <ProjectGroup
      project={null}
      stop={stop}
      onEdit={onEdit}
      onImport={onImport}
      onArchive={onArchive}
      onRemove={onRemove}
      onCreateGroup={onCreateGroup}
      hostId={hostId}
      away={away}
    />
  ) : null
  if (groups.length > 0) {
    return (
      <>
        {noProjectRow}
        <GroupedProjectList
          hostId={hostId}
          projects={shown}
          groups={groups}
          stop={stop}
          away={away}
          onToggleCollapse={toggleGroup}
          onCreateGroup={(targetHost) => onCreateGroup(targetHost)}
          onDissolveGroup={onDissolveGroup}
          renderProject={(project, handleRef) => (
            <ProjectGroup
              project={project}
              stop={stop}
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
        />
      </>
    )
  }
  const movable = !away && shown.length > 1 && shown.every((p) => p.order !== undefined)
  const move = (from: number, to: number) => {
    const order = shown.map((project) => project.path)
    const [path] = order.splice(from, 1)
    order.splice(to, 0, path!)
    useProjectsStore
      .getState()
      .move(path!, order[to + 1] ?? null)
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
  }
  return (
    <>
      {noProjectRow}
      <SortableList onMove={move} onPress={toggleGroup}>
        {shown.map((project, index) => (
          <SortableGroup key={project.path} id={project.path} index={index} disabled={!movable}>
            {(handleRef) => (
              <ProjectGroup
                project={project}
                stop={stop}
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
}

/**
 * Single-host Projects section (when no other hosts exist or a single host is filtered):
 * hides the redundant host header and renders the standard Projects heading row with sort and add
 * controls, or lightweight connection status when the selected remote host is not online.
 */
function SingleHostProjects({
  hostId,
  projects,
  stop,
  onEdit,
  onImport,
  onArchive,
  onRemove,
  onCreateGroup,
  onDissolveGroup,
}: {
  hostId: string | null
  projects: readonly Project[]
  stop: SidebarTabStop | null
  onEdit: (project: Project) => void
  onImport: (project: Project) => void
  onArchive: (project: Project) => void
  onRemove: (project: Project) => void
  onCreateGroup: (hostId: string | null, assignProject?: Project) => void
  onDissolveGroup: (hostId: string | null, group: ProjectGroup, projectCount: number) => void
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
  const [sortOpen, setSortOpen] = useState(false)
  const [labelMenuOpen, setLabelMenuOpen] = useState(false)
  const [labelMenuMounted, setLabelMenuMounted] = useState(false)
  const scratch = useHasNoProjectSessions(hostId)
  const pinned = useProjectsStore((s) => noProjectPinned(s.noProjects, hostId))
  const showState = remoteHost !== null && remoteHost.connection.state !== 'online'
  const showSortControl = own.length > 0 || scratch || groups.length > 0 || projectSort !== 'manual'
  const hasContextMenu = showSortControl || canManageGroups
  const headerBar = (
    <div
      data-kettu-slot="sidebar-group"
      className="ui-as-side__label kettu-projects-label"
      data-menu={sortOpen || labelMenuOpen || undefined}
    >
      <span>{t('nav.projects')}</span>
      {showState ? (
        <span className="kettu-projects-state">
          <HostStateText host={remoteHost} />
        </span>
      ) : (
        <span className="kettu-projects-tools">
          {showSortControl && (
            <ProjectSortButton
              value={projectSort}
              onChange={setProjectSort}
              onOpenChange={setSortOpen}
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
              {showSortControl && (
                <ProjectSortMenuItems value={projectSort} onChange={setProjectSort} />
              )}
              {showSortControl && canManageGroups && <DropdownMenuSeparator />}
              {canManageGroups && (
                <DropdownMenuItem onClick={() => onCreateGroup(hostId)}>
                  <MenuGlyph icon={Layers01Icon} />
                  {t('projectGroup.menu.newGroup')}
                </DropdownMenuItem>
              )}
            </ContextMenuContent>
          )}
        </ContextMenu>
      ) : (
        headerBar
      )}
      {own.length === 0 &&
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
        stop={stop}
        onEdit={onEdit}
        onImport={onImport}
        onArchive={onArchive}
        onRemove={onRemove}
        onCreateGroup={onCreateGroup}
        onDissolveGroup={onDissolveGroup}
        hostId={hostId}
        away={away}
      />
    </div>
  )
}

/** Multi-host section for one host (elevated computer heading + symmetric Bots and Projects subsections). */
function HostSection({
  hostId,
  index,
  projects,
  stop,
  onEdit,
  onImport,
  onArchive,
  onRemove,
  onCreateGroup,
  onDissolveGroup,
}: {
  hostId: string | null
  index: number
  projects: readonly Project[]
  stop: SidebarTabStop | null
  onEdit: (project: Project) => void
  onImport: (project: Project) => void
  onArchive: (project: Project) => void
  onRemove: (project: Project) => void
  onCreateGroup: (hostId: string | null, assignProject?: Project) => void
  onDissolveGroup: (hostId: string | null, group: ProjectGroup, projectCount: number) => void
}) {
  const { t } = useTranslation('sidebar')
  const away = isAway(useOtherHost(hostId)?.connection ?? null)
  const own = useMemo(
    () => projects.filter((project) => hostOfPath(project.path) === hostId),
    [projects, hostId],
  )
  const unpinnedCount = useMemo(
    () => own.reduce((count, project) => count + (project.pinnedAt == null ? 1 : 0), 0),
    [own],
  )
  const groups = useProjectsStore((s) => hostProjectGroups(s.projectGroups, hostId))
  const canManageGroups = useProjectsStore((s) => canManageProjectGroups(s.projectGroups, hostId))
  const projectSort = useViewStore((s) => s.projectSort)
  const [sortOpen, setSortOpen] = useState(false)
  const [ctxOpen, setCtxOpen] = useState(false)
  const [ctxMounted, setCtxMounted] = useState(false)
  const scratch = useHasNoProjectSessions(hostId)
  const pinned = useProjectsStore((s) => noProjectPinned(s.noProjects, hostId))
  const key = hostGroup(hostId)
  const open = useViewStore((s) => !s.collapsedProjects[key])
  const projectsKey = projectsGroupKey(hostId)
  const projectsOpen = useViewStore((s) => isProjectsGroupOpen(s.collapsedProjects, hostId))
  const label = useHostLabel(hostId)
  const hasScratch = scratch && !pinned
  const hasProjectContent = unpinnedCount > 0 || groups.length > 0 || hasScratch
  const showSortControl = hasProjectContent || projectSort !== 'manual'
  const canCreateGroup = !away && canManageGroups
  const hasContextMenu = showSortControl || canCreateGroup

  const projectsHeaderLeft = hasProjectContent ? (
    <button
      type="button"
      data-sidebar-row=""
      data-projects-group-toggle={projectsKey}
      tabIndex={stop?.kind === 'group' && stop.key === projectsKey ? 0 : -1}
      aria-expanded={projectsOpen}
      onClick={() => toggleProjectsGroup(hostId)}
      onKeyDown={(event) => {
        if (event.key === 'ArrowRight' && !projectsOpen) toggleProjectsGroup(hostId)
        else if (event.key === 'ArrowLeft' && projectsOpen) toggleProjectsGroup(hostId)
      }}
      className="kettu-host-sub__btn kettu-side-label"
    >
      <span className="kettu-host-sub__title">{t('nav.projects')}</span>
      {unpinnedCount > 0 && (
        <span className="kettu-host-sub__count tabular-nums">{unpinnedCount}</span>
      )}
      <span className="kettu-side-label__arrow" aria-hidden>
        <Glyph icon={ArrowRight01Icon} size={11} />
      </span>
    </button>
  ) : (
    <div className="kettu-host-sub__btn kettu-host-sub__btn--static">
      <span className="kettu-host-sub__title">{t('nav.projects')}</span>
      <span className="kettu-host-sub__empty">{t('nav.emptyInline')}</span>
    </div>
  )

  const projectsHead = (
    <div
      className="kettu-host-sub__head kettu-host-projects__head"
      data-menu={sortOpen || ctxOpen || undefined}
    >
      {hasContextMenu ? (
        <ContextMenu
          onOpenChange={(next) => {
            setCtxOpen(next)
            if (next) setCtxMounted(true)
          }}
          onOpenChangeComplete={(next) => {
            if (!next) setCtxMounted(false)
          }}
        >
          <ContextMenuTrigger render={projectsHeaderLeft} />
          {ctxMounted && (
            <ContextMenuContent>
              {showSortControl && (
                <ProjectSortMenuItems value={projectSort} onChange={setProjectSort} />
              )}
              {showSortControl && canCreateGroup && <DropdownMenuSeparator />}
              {canCreateGroup && (
                <DropdownMenuItem onClick={() => onCreateGroup(hostId)}>
                  <MenuGlyph icon={Layers01Icon} />
                  {t('projectGroup.menu.newGroup')}
                </DropdownMenuItem>
              )}
            </ContextMenuContent>
          )}
        </ContextMenu>
      ) : (
        projectsHeaderLeft
      )}
      <span className="kettu-host-sub__tools">
        {showSortControl && (
          <ProjectSortButton
            value={projectSort}
            onChange={setProjectSort}
            onOpenChange={setSortOpen}
            className="kettu-host-sub__sort"
          />
        )}
        {hasProjectContent && <LocateCurrentSessionButton variant="nested" />}
        {!away && (
          <AddProjectButton hostId={hostId} variant={hasProjectContent ? 'nested' : 'inline'} />
        )}
      </span>
    </div>
  )

  return (
    <SortableGroup
      id={key}
      index={index}
      disabled={false}
      as="section"
      label={label}
      className="ui-as-side__group kettu-host-section"
    >
      {(handleRef) => (
        <>
          <div className="kettu-host-head kettu-host-head--computer">
            <HostHeading
              hostId={hostId}
              open={open}
              stop={stop}
              onToggle={() => toggleGroup(key)}
              handleRef={handleRef}
            />
          </div>
          {open && (
            <div className="kettu-host-body">
              <HostBots hostId={hostId} away={away} />
              <div
                className="kettu-host-sub kettu-host-projects"
                role="group"
                aria-label={t('nav.projects')}
              >
                {projectsHead}
                {hasProjectContent && projectsOpen && (
                  <ProjectList
                    projects={own}
                    noProjectPinned={pinned}
                    projectSort={projectSort}
                    stop={stop}
                    onEdit={onEdit}
                    onImport={onImport}
                    onArchive={onArchive}
                    onRemove={onRemove}
                    onCreateGroup={onCreateGroup}
                    onDissolveGroup={onDissolveGroup}
                    hostId={hostId}
                    away={away}
                  />
                )}
              </div>
            </div>
          )}
        </>
      )}
    </SortableGroup>
  )
}

/**
 * A project's folder and its sessions and tasks, the latest first, or with a null project the
 * sessions started with No project on `hostId`, if any. An offline host's offer nothing to start.
 */
function ProjectGroup({
  project,
  stop,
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
  stop: SidebarTabStop | null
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
  const { t } = useTranslation('sidebar')
  const name = project?.name ?? t('project.noProject')
  const allProjects = useProjectsStore((s) => s.projects)
  const visibleProjects = useMemo(() => activeProjects(allProjects), [allProjects])
  // What tells the project from another of the same display name, as New session's project menu shows it.
  const hint = useMemo(
    () => (project ? projectNameHints(visibleProjects).get(project.path) : undefined),
    [visibleProjects, project],
  )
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
  const shownId = useViewStore((s) =>
    s.main.kind === 'session' ? s.main.sessionId : s.main.kind === 'task' ? s.main.taskId : null,
  )
  const splitOpenIds = useViewStore(
    useShallow((s) =>
      !s.collapsedProjects[key] || away ? EMPTY_OPEN_SESSIONS : openSplitSessionIds(s),
    ),
  )
  const openIds = useMemo(
    () => resolveOpenSidebarIds(shownId, splitOpenIds),
    [shownId, splitOpenIds],
  )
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
  const summaries = useSessionsStore(
    useSameList((s) => projectGroupSummaries(s.byId, project, hostId, allProjects)),
  )
  const tree = useKeptNodes(
    useMemo(
      () => groupSessionTree(summaries, project, hostId, allProjects),
      [summaries, project, allProjects, hostId],
    ),
  )
  const tasks = useTasksStore(useShallow((s) => (project ? listedTasks(s.summaries, folders) : [])))
  const baseRows = useMemo(
    () => sortedSidebarRows(tree, tasks, sortMode, customOrder, 'top'),
    [tree, tasks, sortMode, customOrder],
  )
  const projectDraftKey = useDraftedSelector((ids) => draftedIdsKeyForRows(baseRows, ids), '')
  const projectDraftedIds = useMemo(
    () => (projectDraftKey ? new Set(projectDraftKey.split('\0')) : EMPTY_DRAFTED_IDS),
    [projectDraftKey],
  )
  const rows = useMemo(
    () => prioritizeDraftRows(baseRows, projectDraftedIds, { sortMode }),
    [baseRows, projectDraftedIds, sortMode],
  )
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
  const finishedIds = useMemo(() => {
    if (activeBotWorkIds.length === 0) return collectFinishedArchivableIds(tree)
    const activeSet = new Set(activeBotWorkIds)
    return collectFinishedArchivableIds(tree, { isActiveBotWork: (id) => activeSet.has(id) })
  }, [tree, activeBotWorkIds])

  const handleArchiveFinished = useCallback(() => {
    if (finishedIds.length === 0) return
    const targets = [...finishedIds]
    void Promise.allSettled(targets.map((id) => archiveSession(id, true))).then((results) => {
      const done: string[] = []
      let firstError: string | null = null
      results.forEach((res, idx) => {
        if (res.status === 'fulfilled') done.push(targets[idx]!)
        else if (firstError === null) firstError = errorMessage(res.reason)
      })
      if (done.length === 0) {
        if (firstError) toast(firstError, undefined, { tone: 'warning' })
        return
      }
      const message = firstError
        ? t('row.archivedSome', { done: done.length, total: targets.length, error: firstError })
        : t('project.archivedFinished', { count: done.length })
      toast(
        message,
        {
          label: t('project.archivedFinishedUndo'),
          onClick: () => {
            void Promise.allSettled(done.map((id) => unarchiveSession(id))).then((undoRes) => {
              const failed = undoRes.find(
                (item): item is PromiseRejectedResult => item.status === 'rejected',
              )
              if (failed) toast(errorMessage(failed.reason), undefined, { tone: 'warning' })
            })
          },
        },
        firstError ? { tone: 'warning' } : undefined,
      )
    })
  }, [finishedIds, t])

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

  const handleSortChange = useCallback(
    (nextSort: SessionSortMode) => {
      if (nextSort === 'custom' && (!customOrder || customOrder.length === 0)) {
        persistSort(
          'custom',
          rows.map((r) => r.id),
        )
      } else {
        persistSort(nextSort)
      }
    },
    [customOrder, persistSort, rows],
  )

  const handleReorder = useCallback(
    (rowId: string, targetId: string, position: 'before' | 'after') => {
      const nextOrder = reorderSectionRowIds(
        rows.map((r) => ({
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
    [customOrder, name, persistSort, rows, sortMode, t],
  )

  const listRef = useRef<HTMLUListElement>(null)
  useEffect(() => {
    const element = listRef.current
    if (!open || !canSort || !element || rows.length < 2) {
      registerSidebarSortGroup(key, null)
      return
    }
    registerSidebarSortGroup(key, { element, onReorder: handleReorder })
    return () => registerSidebarSortGroup(key, null)
  }, [key, open, canSort, rows.length, handleReorder])
  const collapsedPartition = useMemo(
    () => partitionCollapsedRows(rows, { open, away, shown: openIds }),
    [rows, open, away, openIds],
  )
  const folderSummary = useMemo(
    () =>
      collapsedFolderStatus(collapsedPartition.hiddenNodes, {
        collapsed: !open,
        away,
        tasks: collapsedPartition.hiddenTasks,
      }),
    [collapsedPartition.hiddenNodes, collapsedPartition.hiddenTasks, open, away],
  )
  const hiddenDraftCount = useMemo(
    () => (open ? 0 : countDraftedRows(collapsedPartition.hidden, projectDraftedIds)),
    [open, collapsedPartition.hidden, projectDraftedIds],
  )
  const hasHiddenDraft = hiddenDraftCount > 0
  const folderLabel = useMemo(() => {
    const statusText = folderSummary ? folderStatusText(t, folderSummary.counts) : null
    if (!hasHiddenDraft) return statusText ?? undefined
    if (!statusText) return t('folderStatus.draft', { count: hiddenDraftCount })
    return `${statusText}${t('folderStatus.separator')}${t('folderStatus.short.draft', { count: hiddenDraftCount })}`
  }, [folderSummary, hasHiddenDraft, hiddenDraftCount, t])
  if (!project && tree.length === 0) return null
  const keepRow = (row: SidebarRow) => rowInSight(row, shownId, projectDraftedIds)
  const limited = limitRows(rows, allShown, keepRow)
  const collapsible = allShown ? limitRows(rows, false, keepRow).hidden > 0 : limited.hidden > 0
  const shownRows = open ? limited.rows : collapsedPartition.surfaced
  const toggle = () => toggleGroup(key)
  const groupStop = stop?.kind === 'group' && stop.key === key
  const tabStopId = stop?.kind === 'session' ? stop.id : null
  const newLabel = project ? t('project.newSessionIn', { name }) : t('project.newSessionNoProject')
  const canStart = !project?.missing && !away
  const hasEndContent =
    hasHiddenDraft ||
    Boolean(remoteHostPill) ||
    (multiRepo && Boolean(project)) ||
    Boolean(folderSummary && hasSessionIndicator(folderSummary.row, null))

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
        {hasHiddenDraft && (
          <span
            data-folder-draft-cue=""
            className="shrink-0 text-caption leading-none text-(--faint)"
          >
            {t('row.draft')}
          </span>
        )}
        {remoteHostPill && <RemoteHostPill host={remoteHostPill} />}
        {multiRepo && project && <ProjectRepoSummaryBadge project={project} />}
        {folderSummary && (
          <SessionIndicator
            status={folderSummary.row}
            expiring={null}
            label={folderLabel}
            collapseEmpty={
              hasHiddenDraft || Boolean(remoteHostPill) || (multiRepo && Boolean(project))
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
      const group = pinned ? PINNED_GROUP : hostGroup(hostId)
      if (useViewStore.getState().collapsedProjects[group]) toggleGroup(group)
      if (!pinned) {
        const projectsSubKey = projectsGroupKey(hostId)
        if (useViewStore.getState().collapsedProjects[projectsSubKey]) toggleGroup(projectsSubKey)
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
        className="ui-as-chat-folder-row"
        data-has-tools=""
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
              onClick={() => newSession(projectPath, !project, hostId)}
              className="ui-as-chat-row__tool"
            >
              <Glyph icon={Add01Icon} size={14} />
            </button>
          )}
        </span>
      </div>
      {shownRows.length > 0 && (
        <ul
          ref={listRef}
          className="ui-as-chat-folder__chats"
          data-collapsed-running={!open ? '' : undefined}
        >
          <RenameScope value={key}>
            <AnimatePresence initial={false}>
              {shownRows.map((row) => (
                <GroupRow
                  key={row.id}
                  row={row}
                  tabStopId={tabStopId}
                  indent
                  sortGroupKey={open && canSort && rows.length > 1 ? key : undefined}
                />
              ))}
            </AnimatePresence>
          </RenameScope>
          {open && collapsible && rows.length > ROWS_SHOWN && (
            <li className="flex">
              <button
                type="button"
                data-kettu-slot="sidebar-item"
                data-sidebar-row=""
                tabIndex={-1}
                onClick={() => showAllRows(key, !allShown)}
                className="ui-as-side__item kettu-side-more"
              >
                <span className="ui-as-side__text">
                  {allShown ? t('list.showLess') : t('list.showMore', { count: limited.hidden })}
                </span>
              </button>
            </li>
          )}
          <GroupRenameHints scope={key} />
        </ul>
      )}
    </>
  )
}

/** A session's row or a task's, as a group lists it. */
function GroupRow({
  row,
  tabStopId,
  indent,
  showHost,
  sortGroupKey,
}: {
  row: SidebarRow
  tabStopId: string | null
  indent?: boolean
  showHost?: boolean
  sortGroupKey?: string
}) {
  return row.kind === 'session' ? (
    <SessionRow
      node={row.node}
      tabStopId={tabStopId}
      indent={indent}
      showHost={showHost}
      sortGroupKey={sortGroupKey}
    />
  ) : (
    <TaskRow
      task={row.task}
      origin={row.origin}
      tabStopId={tabStopId}
      indent={indent}
      showHost={showHost}
      sortGroupKey={sortGroupKey}
    />
  )
}

/** The Tab stop as a string, which a selector can compare. */
function tabStopKey(stop: SidebarTabStop | null): string {
  return stop ? `${stop.kind}:${stop.kind === 'session' ? stop.id : stop.key}` : ''
}

function tabStopOf(key: string): SidebarTabStop | null {
  const at = key.indexOf(':')
  if (at < 0) return null
  const value = key.slice(at + 1)
  return key.slice(0, at) === 'session'
    ? { kind: 'session', id: value }
    : { kind: 'group', key: value }
}

/** `next`, with the nodes of rows that did not change kept from before, so those rows skip a render. */
function useKeptNodes(next: SessionNode[]): SessionNode[] {
  const [kept, setKept] = useState({ from: next, nodes: next })
  if (kept.from === next) return kept.nodes
  const nodes = keepSameNodes(kept.nodes, next)
  setKept({ from: next, nodes })
  return nodes
}

function toggleGroup(key: string): void {
  useViewStore.setState((s) => {
    const collapsedProjects = { ...s.collapsedProjects }
    if (collapsedProjects[key]) delete collapsedProjects[key]
    else collapsedProjects[key] = true
    return { collapsedProjects }
  })
}

/**
 * The pinned projects and No project groups, then the pinned sessions and tasks, of the hosts
 * shown. Its title folds them.
 */
function PinnedGroup({
  projects,
  allProjects,
  stop,
  hosts,
  away,
  onEdit,
  onImport,
  onArchive,
  onRemove,
  onCreateGroup,
}: {
  projects: readonly Project[]
  allProjects: readonly Project[]
  stop: SidebarTabStop | null
  hosts?: readonly (string | null)[]
  away?: readonly string[]
  onEdit: (project: Project) => void
  onImport: (project: Project) => void
  onArchive: (project: Project) => void
  onRemove: (project: Project) => void
  onCreateGroup: (hostId: string | null, assignProject?: Project) => void
}) {
  const { t } = useTranslation('sidebar')
  const open = useViewStore((s) => !s.collapsedProjects[PINNED_GROUP])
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
  const rows = useMemo(
    () => sortedSidebarRows(tree, tasks, sortMode, customOrder, 'bottom'),
    [tree, tasks, sortMode, customOrder],
  )

  const persistPinnedSort = useCallback(
    (nextSort: PinnedSessionSortMode, order?: readonly string[]) => {
      useProjectsStore
        .getState()
        .setPinnedSessionSort(nextSort, order)
        .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
    },
    [],
  )

  const handlePinnedSortChange = useCallback(
    (nextSort: PinnedSessionSortMode) => {
      if (nextSort === 'custom' && (!customOrder || customOrder.length === 0)) {
        persistPinnedSort(
          'custom',
          rows.map((r) => r.id),
        )
      } else {
        persistPinnedSort(nextSort)
      }
    },
    [customOrder, persistPinnedSort, rows],
  )

  const handlePinnedReorder = useCallback(
    (rowId: string, targetId: string, position: 'before' | 'after') => {
      const currentIds = rows.map((r) => r.id)
      const nextOrder = reorderRowIds(currentIds, rowId, targetId, position)
      if (!nextOrder) return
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
    [customOrder, persistPinnedSort, rows, sortMode, t],
  )

  const listRef = useRef<HTMLUListElement>(null)
  useEffect(() => {
    const element = listRef.current
    if (!open || !canSort || !element || rows.length < 2) {
      registerSidebarSortGroup(PINNED_GROUP, null)
      return
    }
    registerSidebarSortGroup(PINNED_GROUP, { element, onReorder: handlePinnedReorder })
    return () => registerSidebarSortGroup(PINNED_GROUP, null)
  }, [open, canSort, rows.length, handlePinnedReorder])

  // A No project group shows only while it has sessions, pinned or not.
  const scratchHosts = useSessionsStore(
    useShallow((s) => hostsWithNoProjectSessions(s.byId, hosts ?? [null])),
  )
  const folders = useMemo(
    () =>
      pinnedFolders(projects, noProjects, hosts).filter(
        (folder) => folder.project || scratchHosts.includes(folder.hostId),
      ),
    [projects, noProjects, hosts, scratchHosts],
  )
  const canReorderFolders = canReorderPinnedProjects(localNoProject) && folders.length > 1
  const handlePinnedFolderMove = useCallback(
    (from: number, to: number) => {
      const nextOrder = reorderPinnedProjectOrder(
        localNoProject?.pinnedProjectOrder,
        folders.map(pinnedFolderKey),
        from,
        to,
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
  const tabStopId = stop?.kind === 'session' ? stop.id : null
  const showSortControl = canSort && rows.length > 0
  const sortMenuItems =
    sortMounted || ctxMounted ? (
      <PinnedSortMenuItems value={sortMode} onChange={handlePinnedSortChange} />
    ) : null
  const headerButton = (
    <button
      type="button"
      data-sidebar-row=""
      tabIndex={stop?.kind === 'group' && stop.key === PINNED_GROUP ? 0 : -1}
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
  return (
    <div
      className="ui-as-side__group ui-as-chat-pinned"
      role="group"
      aria-label={t('pinned.label')}
    >
      <div className="kettu-pinned-head" data-menu={sortOpen || ctxOpen || undefined}>
        {showSortControl ? (
          <ContextMenu
            onOpenChange={setCtxOpen}
            onOpenChangeComplete={(next) => {
              if (!next) setCtxMounted(false)
            }}
          >
            <ContextMenuTrigger render={headerButton} />
            {ctxMounted && <ContextMenuContent>{sortMenuItems}</ContextMenuContent>}
          </ContextMenu>
        ) : (
          headerButton
        )}
        {showSortControl && (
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
                  aria-label={t('pinned.sortLabel')}
                  title={t('pinned.sortLabel')}
                  className="ui-as-chat-row__tool kettu-pinned-sort"
                />
              }
            >
              <Glyph icon={ArrowUpDownIcon} size={13.5} />
            </DropdownMenuTrigger>
            {sortMounted && (
              <DropdownMenuContent align="start">{sortMenuItems}</DropdownMenuContent>
            )}
          </DropdownMenu>
        )}
      </div>
      {open && (
        <>
          {folders.length > 0 && (
            <SortableList onMove={handlePinnedFolderMove} onPress={toggleGroup}>
              {folders.map(({ project, hostId }, index) => {
                const folderKey = project?.path ?? noProjectGroup(hostId)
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
                        stop={stop}
                        onEdit={onEdit}
                        onImport={onImport}
                        onArchive={onArchive}
                        onRemove={onRemove}
                        onCreateGroup={onCreateGroup}
                        hostId={hostId}
                        away={hostId !== null && away?.includes(hostId)}
                        showHost={showHost}
                        handleRef={handleRef}
                      />
                    )}
                  </SortableGroup>
                )
              })}
            </SortableList>
          )}
          <ul ref={listRef} className="flex flex-col">
            <RenameScope value={PINNED_GROUP}>
              <AnimatePresence initial={false}>
                {rows.map((row) => (
                  <GroupRow
                    key={row.id}
                    row={row}
                    tabStopId={tabStopId}
                    showHost={showHost}
                    sortGroupKey={canSort && rows.length > 1 ? PINNED_GROUP : undefined}
                  />
                ))}
              </AnimatePresence>
            </RenameScope>
            <GroupRenameHints scope={PINNED_GROUP} />
          </ul>
        </>
      )}
    </div>
  )
}

/** The list is one Tab stop; the arrow keys move between rows. */
function moveRowFocus(event: KeyboardEvent<HTMLDivElement>): void {
  // A row being renamed is a text field, which keeps its own Home and End; a row being dragged
  // from the keyboard takes the arrows.
  if (event.target instanceof HTMLInputElement || event.defaultPrevented) return
  if (
    event.key !== 'ArrowDown' &&
    event.key !== 'ArrowUp' &&
    event.key !== 'Home' &&
    event.key !== 'End'
  )
    return
  const rows = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-sidebar-row]'))
  if (!rows.length) return
  const at = rows.indexOf(document.activeElement as HTMLElement)
  let next = at
  if (event.key === 'ArrowDown') next = at < 0 ? 0 : Math.min(rows.length - 1, at + 1)
  if (event.key === 'ArrowUp') next = at < 0 ? rows.length - 1 : Math.max(0, at - 1)
  if (event.key === 'Home') next = 0
  if (event.key === 'End') next = rows.length - 1
  event.preventDefault()
  rows[next]?.focus()
}

/**
 * The cards over the account row: the web client's insecure page, agents that need sign-in, a
 * sign-in that ends soon, the offer to turn remote access on and one update card for Kettu and the
 * harnesses, never stacked.
 */
export function SidebarNotices() {
  const { signIn, signInEnd } = useNotices()
  const { card, items, batch } = useUpdates()
  const fleet = useFleetSidebarSummary()
  const insecure = useInsecureState() === 'shown'
  const offer = useRemoteOffer()
  const idleBots = useIdleBots()
  const hasUpdateCard = Boolean(fleet || card)
  return (
    <>
      {insecure && <InsecureCard />}
      {signIn.length > 0 && <SignInCard agents={signIn} />}
      {signInEnd && <SignInEndCard card={signInEnd} />}
      {offer && <RemoteOfferCard offer={offer} />}
      {idleBots.length > 0 && <IdleBotsCard bots={idleBots} />}
      {fleet ? (
        <FleetSidebarCard fleet={fleet} />
      ) : (
        card && <UpdateCardView card={card} items={items} batch={batch} />
      )}
      <StarCard
        blocked={
          insecure ||
          signIn.length > 0 ||
          !!signInEnd ||
          !!offer ||
          idleBots.length > 0 ||
          hasUpdateCard
        }
      />
    </>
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
