// Per-computer pinned block (`kettu-host-pins`) and folded computer status for the By computer
// arrangement. Items pinned globally (`pinScope === 'sidebar'`) and pinned project groups live in
// the top cross-computer Pinned section and are excluded here.

import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { AnimatePresence } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { PinnedSessionSortMode, Project } from '@shared/agent-host'
import {
  isHostPinned,
  mergePinnedSessionOrder,
  reorderPinnedProjectOrder,
} from '@shared/session-pin'
import { seedPinnedFolderKeys, seedPinnedRowIds } from '@shared/sidebar-pin-model'
import { filterSidebarRowsByStatus } from '@shared/sidebar-view'
import { toast } from '@renderer/components/ui/toast'
import { newSessionDraftId, useDraftedSelector } from '@renderer/features/session/composer/drafts'
import { registerSidebarSortGroup } from '@renderer/features/split/sidebar-reorder'
import { errorMessage } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import {
  canReorderPinnedProjects,
  canSortPinnedSessions,
  findProjectForPath,
  hostProjectGroups,
  isProjectArchived,
  isSessionInArchivedProject,
  noProjectKey,
  ownedProjectFolders,
  pinnedFolderKey,
  pinnedFolders,
  useProjectsStore,
} from '@renderer/stores/projects'
import {
  hostGroup,
  hostOfSession,
  hostsWithNoProjectSessions,
  keepSameNodes,
  noProjectGroup,
  pinnedSummaries,
  pinnedTree,
  projectSessionTree,
  reorderRowIds,
  sessionTree,
  sideChatsForSummaries,
  sortedSidebarRows,
  useSessionsStore,
  type SessionNode,
} from '@renderer/stores/sessions'
import { listedTasks, pinnedTasks, useTasksStore } from '@renderer/stores/tasks'
import { PINNED_GROUP, THIS_COMPUTER, useViewStore } from '@renderer/stores/view'
import { foldStateRank } from './bot-group-hooks'
import { HostFoldState } from './bot-head'
import {
  collapsedFolderStatus,
  folderStatusText,
  type FolderIndicatorKind,
  type FolderStatus,
} from './folder-status'
import { GroupRenameHints } from './rename-hints'
import { RenameScope } from './rename-scope'
import { CollapsedFolderIndicator } from './session-indicator'
import { SessionRow } from './session-row'
import { toggleGroup } from './sidebar-group-actions'
import { SortableGroup, SortableList } from './sortable-list'
import { TaskRow } from './task-row'
import { useSidebarStatusMatches, type SidebarStatusMatches } from './use-sidebar-status-matches'

function useKeptNodes(next: SessionNode[]): SessionNode[] {
  const [kept, setKept] = useState({ from: next, nodes: next })
  if (kept.from === next) return kept.nodes
  const nodes = keepSameNodes(kept.nodes, next)
  setKept({ from: next, nodes })
  return nodes
}

type FoldedHostStatusTuple = readonly [
  kind: FolderIndicatorKind | null,
  waiting: number,
  running: number,
  starting: number,
  background: number,
  scheduled: number,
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
  bgWorkflows: number,
  bgScheduled: number,
  bgNextScheduledAt: number | undefined,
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
  0,
  undefined,
  false,
]

/** Where a folded folder's state stands in the row end's order, as `foldStateRank` ranks Bots'. */
function folderKindRank(kind: FolderStatus['kind'] | null): number {
  switch (kind) {
    case 'waiting':
      return foldStateRank('waiting')
    case 'failed':
    case 'interrupted':
      return foldStateRank('failed')
    case 'running':
    case 'starting':
    case 'background':
      return foldStateRank('running')
    case 'unread':
      return foldStateRank('unread')
    default:
      return foldStateRank(null)
  }
}

/**
 * A folded host's most urgent status across the sessions, tasks, and Bots still living under its
 * heading (excluding globally-pinned `'sidebar'` items and pinned project groups).
 */
export const FoldedHostStatus = memo(function FoldedHostStatus({
  hostId,
  projects,
  away,
  includePins = true,
  includeBots = false,
}: {
  hostId: string | null
  projects: readonly Project[]
  away: boolean
  includePins?: boolean
  /** The host's Bots are listed under it, so its folded heading speaks for them too. */
  includeBots?: boolean
}) {
  const { t } = useTranslation('sidebar')
  const allProjects = useProjectsStore((s) => s.projects)
  const noProjectEntry = useProjectsStore((s) => s.noProjects[noProjectKey(hostId)])
  const hostGroups = useProjectsStore((s) => hostProjectGroups(s.projectGroups, hostId))
  const pinnedGroupIds = useMemo(
    () => new Set(hostGroups.filter((group) => group.pinnedAt != null).map((group) => group.id)),
    [hostGroups],
  )
  const noProjPinned = noProjectEntry?.pinnedAt != null
  const noProjSidebarPinned = noProjPinned && noProjectEntry?.pinScope === 'sidebar'
  const scopedProjects = useMemo(
    () =>
      projects.filter((project) => {
        if (project.pinnedAt != null && project.pinScope === 'sidebar') return false
        if (project.pinnedAt == null && project.groupId && pinnedGroupIds.has(project.groupId)) {
          return false
        }
        return includePins || project.pinnedAt == null
      }),
    [includePins, projects, pinnedGroupIds],
  )
  const folders = useMemo(
    () => scopedProjects.flatMap((project) => ownedProjectFolders(project, allProjects)),
    [scopedProjects, allProjects],
  )
  const tasks = useTasksStore(
    useShallow((s) => [
      ...listedTasks(s.summaries, folders),
      ...(includePins
        ? pinnedTasks(s.summaries).filter(
            (task) => isHostPinned(task) && hostOfPath(task.projectPath) === hostId,
          )
        : []),
    ]),
  )
  const includeNoProject = !noProjSidebarPinned && (includePins || !noProjPinned)
  const [
    kind,
    waiting,
    running,
    starting,
    background,
    scheduled,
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
    bgWorkflows,
    bgScheduled,
    bgNextScheduledAt,
    bgUnnamed,
  ] = useSessionsStore(
    useShallow((s): FoldedHostStatusTuple => {
      const next = collapsedFolderStatus(
        [
          ...(includePins
            ? pinnedTree(s.byId).filter(
                (node) => isHostPinned(node.summary) && hostOfSession(node.summary) === hostId,
              )
            : []),
          ...(includeNoProject ? sessionTree(s.byId, null, hostId) : []),
          ...scopedProjects.flatMap((project) => projectSessionTree(s.byId, project, allProjects)),
        ],
        { collapsed: true, away, tasks },
      )
      if (!next) return EMPTY_FOLDED_HOST_TUPLE
      const bg = next.background
      return [
        next.kind,
        next.counts.waiting,
        next.counts.running,
        next.counts.starting,
        next.counts.background,
        next.counts.scheduled,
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
        bg?.workflows ?? 0,
        bg?.scheduled ?? 0,
        bg?.nextScheduledAt,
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
            ...(bgWorkflows > 0 ? { workflows: bgWorkflows } : {}),
            ...(bgScheduled > 0 ? { scheduled: bgScheduled } : {}),
            ...(bgScheduled > 0 && bgNextScheduledAt !== undefined
              ? { nextScheduledAt: bgNextScheduledAt }
              : {}),
            ...(bgUnnamed ? { unnamed: true } : {}),
          }
        : null
    return {
      kind,
      counts: { waiting, running, starting, background, scheduled, failed, interrupted, unread },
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
    scheduled,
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
    bgWorkflows,
    bgScheduled,
    bgNextScheduledAt,
    bgUnnamed,
  ])
  const indicator = status ? (
    <CollapsedFolderIndicator folder={status} label={folderStatusText(t, status.counts)} />
  ) : null
  if (!includeBots) return indicator
  return (
    <HostFoldState
      hostId={hostId}
      away={away}
      indicator={indicator}
      indicatorRank={folderKindRank(status?.kind ?? null)}
    />
  )
})

/**
 * Computer-pinned projects, No project, sessions, and tasks sitting directly under one computer's
 * heading in the By computer arrangement (after its Bots, before its unpinned projects).
 */
export const HostPinnedGroup = memo(function HostPinnedGroup({
  projects,
  allProjects,
  shownBotIds,
  hostId,
  away,
  statusMatches,
  renderProject,
}: {
  projects: readonly Project[]
  allProjects: readonly Project[]
  shownBotIds: ReadonlySet<string> | undefined
  hostId: string | null
  away?: readonly string[]
  statusMatches?: SidebarStatusMatches | null
  renderProject: (
    project: Project | null,
    hostId: string | null,
    away: boolean,
    handleRef?: (element: Element | null) => void,
  ) => ReactNode
}) {
  const { t } = useTranslation('sidebar')
  const groupKey = `${PINNED_GROUP}:${hostId ?? THIS_COMPUTER}`
  const hosts = useMemo(() => [hostId], [hostId])
  const sessionStatusFilters = useViewStore((s) => s.sessionStatusFilters)
  const hasStatusFilters = sessionStatusFilters.length > 0
  const noProjects = useProjectsStore((s) => s.noProjects)
  const localNoProject = noProjects[noProjectKey(null)]
  const sortMode: PinnedSessionSortMode = localNoProject?.pinnedSessionSort ?? 'pin'
  const customOrder = localNoProject?.pinnedSessionOrder
  const canSort = canSortPinnedSessions(localNoProject)
  const summaries = useSessionsStore(useShallow((s) => pinnedSummaries(s.byId)))
  const sideChats = useSessionsStore(
    useShallow((s) => sideChatsForSummaries(s.byId, pinnedSummaries(s.byId))),
  )
  const tree = useKeptNodes(
    useMemo(
      () =>
        pinnedTree(Object.fromEntries([...summaries, ...sideChats].map((x) => [x.id, x]))).filter(
          (node) =>
            isHostPinned(node.summary) &&
            hostOfSession(node.summary) === hostId &&
            !isSessionInArchivedProject(node.summary, allProjects),
        ),
      [summaries, sideChats, hostId, allProjects],
    ),
  )
  const tasks = useTasksStore(
    useShallow((s) =>
      pinnedTasks(s.summaries).filter((task) => {
        if (!isHostPinned(task) || hostOfPath(task.projectPath) !== hostId) return false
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
    const allSessions = pinnedTree(useSessionsStore.getState().byId)
      .filter((node) => !isSessionInArchivedProject(node.summary, allProjects))
      .map((node) => node.summary)
    const allTasks = pinnedTasks(useTasksStore.getState().summaries).filter((task) => {
      const owner = findProjectForPath(allProjects, task.projectPath)
      return !(owner && isProjectArchived(owner))
    })
    return seedPinnedRowIds(allSessions, allTasks)
  }, [allProjects])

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
    if (!canSort || hasStatusFilters || !element || rows.length < 2) {
      registerSidebarSortGroup(groupKey, null)
      return
    }
    registerSidebarSortGroup(groupKey, { element, onReorder: handlePinnedReorder })
    return () => registerSidebarSortGroup(groupKey, null)
  }, [groupKey, canSort, hasStatusFilters, rows.length, handlePinnedReorder])

  const localStatusMatches = useSidebarStatusMatches({
    projects,
    allProjects,
    hosts,
    away,
    shownBotIds,
    enabled: statusMatches === undefined,
  })
  const activeStatusMatches = statusMatches !== undefined ? statusMatches : localStatusMatches
  const scratchHosts = useSessionsStore(
    useShallow((s) => hostsWithNoProjectSessions(s.byId, hosts)),
  )
  const scratchDraftHostsKey = useDraftedSelector(
    (ids) =>
      hosts
        .filter((h) => ids.has(newSessionDraftId({ noProject: true, hostId: h })))
        .map((h) => h ?? 'local')
        .join('\0'),
    '',
  )
  const folders = useMemo(() => {
    const draftedHostKeys = scratchDraftHostsKey ? new Set(scratchDraftHostsKey.split('\0')) : null
    const base = pinnedFolders(projects, noProjects, hosts, 'host').filter(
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
      const globalOrder = seedPinnedFolderKeys(
        pinnedFolders(allHostProjects, allNoProjects, null).map((folder) => ({
          key: pinnedFolderKey(folder),
          pinnedAt: folder.pinnedAt,
          pinScope: folder.pinScope,
        })),
      )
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
  const hostAway = hostId !== null && Boolean(away?.includes(hostId))

  return (
    <div className="kettu-host-pins">
      {folders.length > 0 && (
        <SortableList dragPinKind="project" onMove={handlePinnedFolderMove} onPress={toggleGroup}>
          {folders.map(({ project, hostId: folderHost }, index) => {
            const folderKey = project?.path ?? noProjectGroup(folderHost)
            return (
              <SortableGroup
                key={folderKey}
                id={folderKey}
                index={index}
                disabled={!canReorderFolders && hostAway}
                host={hostGroup(folderHost)}
              >
                {(handleRef) => renderProject(project, folderHost, hostAway, handleRef)}
              </SortableGroup>
            )
          })}
        </SortableList>
      )}
      {rows.length > 0 && (
        <ul ref={listRef} data-pinned-rows="" className="flex flex-col">
          <RenameScope value={groupKey}>
            <AnimatePresence initial={false}>
              {rows.map((row) =>
                row.kind === 'session' ? (
                  <SessionRow
                    key={row.id}
                    node={row.node}
                    stoppedTasks={row.stoppedTasks}
                    sortGroupKey={
                      canSort && !hasStatusFilters && rows.length > 1 ? groupKey : undefined
                    }
                  />
                ) : row.kind === 'task' ? (
                  <TaskRow
                    key={row.id}
                    task={row.task}
                    origin={row.origin}
                    sortGroupKey={
                      canSort && !hasStatusFilters && rows.length > 1 ? groupKey : undefined
                    }
                  />
                ) : null,
              )}
            </AnimatePresence>
          </RenameScope>
          <GroupRenameHints scope={groupKey} />
        </ul>
      )}
    </div>
  )
})
