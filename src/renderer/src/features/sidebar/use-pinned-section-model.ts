// Hook that computes the cross-computer Pinned section's three blocks (Bots -> Projects -> Sessions
// & tasks), count, folded strongest status, and empty-section drag drop slot visibility.

import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { PinnedSessionSortMode, Project, ProjectGroup } from '@shared/agent-host'
import { botGroupKey, botGroupRows, type BotGroupRow } from '@shared/bot-groups'
import { visibleBotsForHost } from '@shared/bot-sidebar-dedupe'
import { normalizeProjectGroupNameKey, projectGroupCollapseKey } from '@shared/project-groups'
import { isGloballyPinned, isSidebarPinned } from '@shared/session-pin'
import type { GlobalSidebarBotEntry } from '@shared/sidebar-bots'
import { sortPinnedEntries, sortPinnedProjectsByMode } from '@shared/sidebar-pin-model'
import { filterSidebarRowsByStatus } from '@shared/sidebar-view'
import { useFilteredBotEntries } from '@renderer/features/bots/use-paused-bot-filter'
import { newSessionDraftId, useDraftedSelector } from '@renderer/features/session/composer/drafts'
import { rawBotId } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { useBotGroupsStore } from '@renderer/stores/bot-groups'
import { useBotsStore } from '@renderer/stores/bots'
import { useConfigSyncStore } from '@renderer/stores/config-sync'
import {
  findProjectForPath,
  hostProjectGroups,
  isProjectArchived,
  isSessionInArchivedProject,
  noProjectKey,
  pinnedBotOrder,
  pinnedFolderKey,
  pinnedFolders,
  pinnedProjectOrder,
  pinnedProjectSort,
  useProjectsStore,
  type PinnedFolder,
} from '@renderer/stores/projects'
import {
  hostOfSession,
  hostsWithNoProjectSessions,
  pinnedSummaries,
  pinnedTree,
  sideChatsForSummaries,
  sortedSidebarRows,
  useSessionsStore,
  type SidebarRow,
} from '@renderer/stores/sessions'
import { pinnedTasks, useTasksStore } from '@renderer/stores/tasks'
import { useViewStore } from '@renderer/stores/view'
import {
  BOT_FOLD_ORDER,
  foldStateRank,
  useBotFoldStates,
  type BotFoldState,
} from './bot-group-hooks'
import { usePinDragStore } from './pin-drag-drop'
import type { SidebarStatusMatches } from './use-sidebar-status-matches'

export interface PinnedProjectGroupRow {
  key: string
  name: string
  pinnedAt: number
  parts: { hostId: string | null; group: ProjectGroup }[]
  projects: Project[]
  lastActivityAt: number
}

export interface PinnedSectionModel {
  botGroups: BotGroupRow[]
  botGroupMembers: Map<string, GlobalSidebarBotEntry[]>
  bots: GlobalSidebarBotEntry[]
  projectGroups: PinnedProjectGroupRow[]
  folders: PinnedFolder[]
  rows: SidebarRow[]
  count: number
  /** Strongest status across all pinned items, for the folded header. */
  foldedState: BotFoldState | null
  showDropSlot: boolean
  dropHot: boolean
}

/**
 * Computes every pinned item for the top cross-computer `Pinned` section across `hosts`.
 * When `hasHostLayer` is false (Flat / one computer / one shown), computer-pinned items fold into
 * Pinned after globally-pinned items.
 */
export function usePinnedSectionModel({
  hosts,
  away,
  projects,
  allProjects,
  statusMatches,
  hasHostLayer,
}: {
  hosts: readonly (string | null)[]
  away: readonly string[]
  projects: readonly Project[]
  allProjects: readonly Project[]
  statusMatches?: SidebarStatusMatches | null
  hasHostLayer: boolean
}): PinnedSectionModel {
  const { i18n } = useTranslation('sidebar')
  const awaySet = useMemo(() => new Set(away), [away])
  const noProjects = useProjectsStore((s) => s.noProjects)
  const projectGroupsMap = useProjectsStore((s) => s.projectGroups)
  const botGroupsByHost = useBotGroupsStore((s) => s.byHost)
  const botsLoaded = useBotsStore((s) => s.loaded)
  const botsById = useBotsStore((s) => s.byId)
  const botHomes = useBotsStore((s) => s.homes)
  const remoteBotBackups = useConfigSyncStore((s) => s.state?.remoteBotBackups)
  const sessionStatusFilters = useViewStore((s) => s.sessionStatusFilters)
  const hasStatusFilters = sessionStatusFilters.length > 0

  const botOrder = pinnedBotOrder(noProjects)
  const projSortMode = pinnedProjectSort(noProjects)
  const projOrder = pinnedProjectOrder(noProjects)
  const localNoProject = noProjects[noProjectKey(null)]
  const sessSortMode: PinnedSessionSortMode = localNoProject?.pinnedSessionSort ?? 'pin'
  const sessOrder = localNoProject?.pinnedSessionOrder

  // ── 1. Bots block (pinned Bot groups first, then individually pinned Bots) ──
  const allHostBotEntries = useMemo(() => {
    if (!botsLoaded) return [] as GlobalSidebarBotEntry[]
    return hosts.flatMap((hostId) => {
      const hostAway = hostId !== null && awaySet.has(hostId)
      return visibleBotsForHost({
        byId: botsById,
        homes: botHomes,
        hostId,
        remoteBotBackups,
        away: hostAway,
      }).map((bot) => ({ bot, hostId, away: hostAway }))
    })
  }, [botsLoaded, hosts, awaySet, botsById, botHomes, remoteBotBackups])
  const filteredPinnedCandidates = useFilteredBotEntries(allHostBotEntries)

  const { botGroups, botGroupMembers, bots } = useMemo(() => {
    if (!botsLoaded) {
      return {
        botGroups: [] as BotGroupRow[],
        botGroupMembers: new Map<string, GlobalSidebarBotEntry[]>(),
        bots: [] as GlobalSidebarBotEntry[],
      }
    }
    const allRows = botGroupRows(
      hosts.map((hostId) => ({ hostId, state: botGroupsByHost[hostId ?? ''] })),
      { merge: !hasHostLayer },
    )
    const pinnedGroupRows = sortPinnedEntries(
      allRows
        .filter((row) => row.pinnedAt != null)
        .map((row) => ({ key: row.id, pinnedAt: row.pinnedAt!, row })),
      botOrder,
    ).map((entry) => entry.row)

    const pinnedGroupPartKeys = new Map<string, string>()
    for (const row of pinnedGroupRows) {
      for (const part of row.parts) {
        pinnedGroupPartKeys.set(botGroupKey(part), row.id)
      }
    }

    const membersByRow = new Map<string, GlobalSidebarBotEntry[]>()
    for (const row of pinnedGroupRows) membersByRow.set(row.id, [])

    const individualRaw: {
      key: string
      pinnedAt: number
      foldedFromHost: boolean
      entry: GlobalSidebarBotEntry
    }[] = []

    for (const entry of filteredPinnedCandidates.visible) {
      const { bot, hostId } = entry
      const state = botGroupsByHost[hostId ?? '']
      const rawId = rawBotId(bot.id)
      const pin = state?.pins?.[rawId]
      const inGlobalPins = pin != null && (hasHostLayer ? pin.pinScope === 'sidebar' : true)
      if (inGlobalPins) {
        individualRaw.push({
          key: bot.id,
          pinnedAt: pin.pinnedAt,
          foldedFromHost: pin.pinScope !== 'sidebar',
          entry,
        })
        continue
      }
      // Individually host-pinned Bots leave their group too (one thing in one place).
      if (pin != null) continue
      const groupId = state?.members[rawId]
      if (!groupId) continue
      const rowId = pinnedGroupPartKeys.get(botGroupKey({ hostId, groupId }))
      if (rowId) membersByRow.get(rowId)?.push(entry)
    }

    const sortedBots = sortPinnedEntries(individualRaw, botOrder).map((item) => item.entry)
    return {
      botGroups: pinnedGroupRows,
      botGroupMembers: membersByRow,
      bots: sortedBots,
    }
  }, [botsLoaded, hosts, botGroupsByHost, hasHostLayer, botOrder, filteredPinnedCandidates.visible])

  // ── 2. Projects block (pinned project groups first, then pinned projects & No project) ──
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

  const { projectGroups, folders } = useMemo(() => {
    const groupMap = new Map<string, PinnedProjectGroupRow>()
    for (const hostId of hosts) {
      for (const group of hostProjectGroups(projectGroupsMap, hostId)) {
        if (group.pinnedAt == null) continue
        const mergeKey = hasHostLayer
          ? projectGroupCollapseKey(hostId, group.id)
          : `merged-pg:${normalizeProjectGroupNameKey(group.name)}`
        const members = projects.filter(
          (p) =>
            hostOfPath(p.path) === hostId &&
            p.groupId === group.id &&
            p.pinnedAt == null &&
            (!statusMatches || statusMatches.projectPaths.has(p.path)),
        )
        const existing = groupMap.get(mergeKey)
        if (existing) {
          existing.parts.push({ hostId, group })
          existing.projects.push(...members)
          existing.pinnedAt = Math.min(existing.pinnedAt, group.pinnedAt)
          existing.lastActivityAt = Math.max(
            existing.lastActivityAt,
            ...members.map((m) => m.lastOpenedAt),
          )
        } else {
          groupMap.set(mergeKey, {
            key: projectGroupCollapseKey(hostId, group.id),
            name: group.name,
            pinnedAt: group.pinnedAt,
            parts: [{ hostId, group }],
            projects: [...members],
            lastActivityAt: Math.max(0, ...members.map((m) => m.lastOpenedAt)),
          })
        }
      }
    }

    const sortedGroups = sortPinnedProjectsByMode(
      [...groupMap.values()],
      projSortMode,
      projOrder,
      i18n.language,
    )

    const draftedHostKeys = scratchDraftHostsKey ? new Set(scratchDraftHostsKey.split('\0')) : null
    const baseFolders = pinnedFolders(
      projects,
      noProjects,
      hosts,
      hasHostLayer ? 'sidebar' : 'all',
    ).filter(
      (folder) =>
        folder.project ||
        scratchHosts.includes(folder.hostId) ||
        Boolean(draftedHostKeys?.has(folder.hostId ?? 'local')),
    )
    const filteredFolders = statusMatches
      ? baseFolders.filter((folder) =>
          folder.project
            ? statusMatches.projectPaths.has(folder.project.path)
            : statusMatches.scratchHosts.has(folder.hostId),
        )
      : baseFolders

    const sortedFolders = sortPinnedProjectsByMode(
      filteredFolders.map((folder) => ({
        key: pinnedFolderKey(folder),
        name: folder.project?.name ?? '',
        pinnedAt: folder.pinnedAt,
        foldedFromHost: folder.pinScope !== 'sidebar',
        lastActivityAt:
          folder.project?.lastOpenedAt ??
          noProjects[noProjectKey(folder.hostId)]?.lastActivityAt ??
          0,
        folder,
      })),
      projSortMode,
      projOrder,
      i18n.language,
    ).map((entry) => entry.folder)

    return { projectGroups: sortedGroups, folders: sortedFolders }
  }, [
    hosts,
    projectGroupsMap,
    hasHostLayer,
    projects,
    statusMatches,
    projSortMode,
    projOrder,
    i18n.language,
    noProjects,
    scratchHosts,
    scratchDraftHostsKey,
  ])

  // ── 3. Sessions & tasks block ──
  const summaries = useSessionsStore(useShallow((s) => pinnedSummaries(s.byId)))
  const sideChats = useSessionsStore(
    useShallow((s) => sideChatsForSummaries(s.byId, pinnedSummaries(s.byId))),
  )
  const tree = useMemo(() => {
    const scopeMatch = hasHostLayer ? isSidebarPinned : isGloballyPinned
    return pinnedTree(
      Object.fromEntries([...summaries, ...sideChats].map((x) => [x.id, x])),
    ).filter(
      (node) =>
        scopeMatch(node.summary) &&
        hosts.includes(hostOfSession(node.summary)) &&
        !isSessionInArchivedProject(node.summary, allProjects),
    )
  }, [summaries, sideChats, hasHostLayer, hosts, allProjects])

  const tasks = useTasksStore(
    useShallow((s) => {
      const scopeMatch = hasHostLayer ? isSidebarPinned : isGloballyPinned
      return pinnedTasks(s.summaries).filter((task) => {
        if (!scopeMatch(task)) return false
        if (!hosts.includes(hostOfPath(task.projectPath))) return false
        const owner = findProjectForPath(allProjects, task.projectPath)
        return !(owner && isProjectArchived(owner))
      })
    }),
  )

  const rows = useMemo(() => {
    const ordered = sortedSidebarRows(tree, tasks, sessSortMode, sessOrder, 'bottom')
    if (!hasStatusFilters) return ordered
    return filterSidebarRowsByStatus(ordered, sessionStatusFilters, {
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
  }, [tree, tasks, sessSortMode, sessOrder, hasStatusFilters, sessionStatusFilters, awaySet])

  // ── Strongest folded status across pinned Bots, sessions, and tasks ──
  const allPinnedBotEntries = useMemo(() => {
    const out: GlobalSidebarBotEntry[] = [...bots]
    for (const members of botGroupMembers.values()) out.push(...members)
    return out
  }, [bots, botGroupMembers])
  const botStates = useBotFoldStates(allPinnedBotEntries)

  const foldedState = useMemo<BotFoldState | null>(() => {
    let best: BotFoldState | null = null
    const take = (candidate: BotFoldState | null) => {
      if (candidate && foldStateRank(candidate) < foldStateRank(best)) best = candidate
    }
    for (const state of botStates) take(state)
    for (const row of rows) {
      if (row.kind === 'session') {
        const h = hostOfSession(row.node.summary)
        if (h !== null && awaySet.has(h)) continue
        if (row.node.permissionCount > 0 || row.node.summary.status === 'awaiting_permission') {
          take('waiting')
        } else if (row.node.summary.status === 'failed' || row.node.summary.attention === 'error') {
          take('failed')
        } else if (row.node.running || row.node.summary.status === 'running') {
          take('running')
        } else if (row.node.summary.attention === 'unread') {
          take('unread')
        }
      } else if (row.kind === 'task') {
        const h = hostOfPath(row.task.projectPath)
        if (h !== null && awaySet.has(h)) continue
        if (row.task.needsYou) take('waiting')
        else if (row.task.error) take('failed')
        else if (row.task.status === 'running' && row.task.running) take('running')
        else if (row.task.unread) take('unread')
      }
    }
    for (const state of BOT_FOLD_ORDER) {
      if (best === state) return state
    }
    return null
  }, [botStates, rows, awaySet])

  const count = botGroups.length + bots.length + projectGroups.length + folders.length + rows.length

  const activeDrag = usePinDragStore((s) => s.active)
  const dropHot = usePinDragStore((s) => s.overPinnedZone)
  const showDropSlot =
    count === 0 && Boolean(activeDrag?.canPinGlobally && !activeDrag.alreadyInPinned)

  return {
    botGroups,
    botGroupMembers,
    bots,
    projectGroups,
    folders,
    rows,
    count,
    foldedState,
    showDropSlot,
    dropHot,
  }
}
