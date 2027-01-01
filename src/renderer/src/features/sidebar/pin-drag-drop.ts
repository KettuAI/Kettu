// Cross-section drag-into-Pinned and drag-back-to-own-project-to-unpin coordinator.
// Shared by session/task drags (SplitDragProvider) and project/Bot drags (SortableList / GroupedRows).

import { create } from 'zustand'
import { isGloballyPinned, isSidebarPinned, sessionPinScope } from '@shared/session-pin'
import { hostOfPath } from '@renderer/lib/host-paths'
import { useBotsStore } from '@renderer/stores/bots'
import { botPinOf, useBotGroupsStore } from '@renderer/stores/bot-groups'
import { otherHosts, useHostsStore } from '@renderer/stores/hosts'
import {
  findProjectForPath,
  findProjectForSession,
  hostSupportsSidebarPins,
  useProjectsStore,
} from '@renderer/stores/projects'
import { hostOfSession, noProjectGroup, useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import {
  currentHasHostLayer,
  runPinBot,
  runPinProject,
  runPinSession,
  runPinTask,
} from './pin-actions'

export interface ActivePinDrag {
  kind: 'session' | 'task' | 'project' | 'bot'
  id: string
  hostId: string | null
  /** True when the item's host advertises `sidebarPins: true` and the item is pinnable. */
  canPinGlobally: boolean
  /** True when the item is already sitting in the top Pinned section. */
  alreadyInPinned: boolean
  /** True when a session/task is currently pinned outside its project (`global` or `sidebar`). */
  canUnpinOnOwnProject: boolean
  /** For pinned sessions/tasks: the `[data-project-row]` key of their own project or No project. */
  ownProjectKey: string | null
}

interface PinDragStore {
  active: ActivePinDrag | null
  overPinnedZone: boolean
  overOwnProjectKey: string | null
}

export const usePinDragStore = create<PinDragStore>()(() => ({
  active: null,
  overPinnedZone: false,
  overOwnProjectKey: null,
}))

export function pointInRect(point: { x: number; y: number }, rect: DOMRect, pad = 4): boolean {
  return (
    point.x >= rect.left - pad &&
    point.x <= rect.right + pad &&
    point.y >= rect.top - pad &&
    point.y <= rect.bottom + pad
  )
}

function resolveSessionOrTaskDrag(sessionId?: string, rowId?: string): ActivePinDrag | null {
  const hasHostLayer = currentHasHostLayer(otherHosts(useHostsStore.getState()))
  const { noProjects, projects } = useProjectsStore.getState()

  if (sessionId) {
    const summary = useSessionsStore.getState().byId[sessionId]
    if (!summary || summary.origin !== 'user' || summary.parentId !== null) return null
    const hostId = hostOfSession(summary)
    const scope = sessionPinScope(summary)
    const owner = summary.scratch ? null : findProjectForSession(projects, summary)
    const ownProjectKey = summary.scratch ? noProjectGroup(hostId) : (owner?.path ?? null)
    return {
      kind: 'session',
      id: sessionId,
      hostId,
      canPinGlobally: hostSupportsSidebarPins(noProjects, hostId),
      alreadyInPinned: scope === 'sidebar' || (!hasHostLayer && scope === 'global'),
      canUnpinOnOwnProject: isGloballyPinned(summary),
      ownProjectKey,
    }
  }

  if (rowId) {
    const task = useTasksStore.getState().summaries[rowId]
    if (!task) return null
    const hostId = hostOfPath(task.projectPath)
    const scope = sessionPinScope(task)
    const owner = findProjectForPath(projects, task.projectPath)
    return {
      kind: 'task',
      id: task.id,
      hostId,
      canPinGlobally: hostSupportsSidebarPins(noProjects, hostId),
      alreadyInPinned: scope === 'sidebar' || (!hasHostLayer && scope === 'global'),
      canUnpinOnOwnProject: isGloballyPinned(task),
      ownProjectKey: owner?.path ?? null,
    }
  }
  return null
}

export function startSessionOrTaskPinDrag(sessionId?: string, rowId?: string): void {
  const active = resolveSessionOrTaskDrag(sessionId, rowId)
  usePinDragStore.setState({ active, overPinnedZone: false, overOwnProjectKey: null })
}

export function startProjectOrBotPinDrag(kind: 'project' | 'bot', id: string): void {
  const hasHostLayer = currentHasHostLayer(otherHosts(useHostsStore.getState()))
  const { noProjects, projects } = useProjectsStore.getState()
  if (kind === 'project') {
    const project = projects.find((p) => p.path === id)
    if (!project) {
      usePinDragStore.setState({ active: null, overPinnedZone: false, overOwnProjectKey: null })
      return
    }
    const hostId = hostOfPath(project.path)
    const alreadyInPinned =
      project.pinnedAt != null && (project.pinScope === 'sidebar' || !hasHostLayer)
    usePinDragStore.setState({
      active: {
        kind: 'project',
        id: project.path,
        hostId,
        canPinGlobally: hostSupportsSidebarPins(noProjects, hostId),
        alreadyInPinned,
        canUnpinOnOwnProject: false,
        ownProjectKey: null,
      },
      overPinnedZone: false,
      overOwnProjectKey: null,
    })
    return
  }

  const botsState = useBotsStore.getState()
  const bot = botsState.byId[id]
  if (!bot) {
    usePinDragStore.setState({ active: null, overPinnedZone: false, overOwnProjectKey: null })
    return
  }
  const hostId = botsState.homes[bot.id] ?? null
  const pin = botPinOf(useBotGroupsStore.getState().byHost, hostId, bot.id)
  const alreadyInPinned = Boolean(pin && (isSidebarPinned(pin) || !hasHostLayer))
  usePinDragStore.setState({
    active: {
      kind: 'bot',
      id: bot.id,
      hostId,
      canPinGlobally: hostSupportsSidebarPins(noProjects, hostId),
      alreadyInPinned,
      canUnpinOnOwnProject: false,
      ownProjectKey: null,
    },
    overPinnedZone: false,
    overOwnProjectKey: null,
  })
}

/** Updates hover highlights on the Pinned drop zone / drop slot and own project row. */
export function updatePinDragPointer(point: { x: number; y: number }): void {
  const {
    active,
    overPinnedZone: prevPinned,
    overOwnProjectKey: prevOwn,
  } = usePinDragStore.getState()
  if (!active || typeof document === 'undefined') return

  let overPinnedZone = false
  if (active.canPinGlobally && !active.alreadyInPinned) {
    const zone =
      document.querySelector<HTMLElement>('[data-pin-slot]') ??
      document.querySelector<HTMLElement>('[data-pins]')
    if (zone && pointInRect(point, zone.getBoundingClientRect(), 4)) {
      overPinnedZone = true
    }
  }

  let overOwnProjectKey: string | null = null
  if (!overPinnedZone && active.canUnpinOnOwnProject && active.ownProjectKey) {
    const selector = `[data-project-row="${CSS.escape(active.ownProjectKey)}"]`
    const targetRow = document.querySelector<HTMLElement>(selector)
    if (targetRow && pointInRect(point, targetRow.getBoundingClientRect(), 2)) {
      overOwnProjectKey = active.ownProjectKey
    }
  }

  if (overPinnedZone !== prevPinned || overOwnProjectKey !== prevOwn) {
    usePinDragStore.setState({ overPinnedZone, overOwnProjectKey })
  }
}

/** Takes the highlight off the Pinned zone and the own project row, when another drop wins. */
export function clearPinDragHover(): void {
  const { overPinnedZone, overOwnProjectKey } = usePinDragStore.getState()
  if (overPinnedZone || overOwnProjectKey !== null) {
    usePinDragStore.setState({ overPinnedZone: false, overOwnProjectKey: null })
  }
}

/**
 * Commits a drop onto the Pinned section/slot (pins globally) or onto a pinned session/task's own
 * project (unpins). Returns true if the drop was handled here.
 */
export function finishPinDrag(canceled: boolean): boolean {
  const { active, overPinnedZone, overOwnProjectKey } = usePinDragStore.getState()
  usePinDragStore.setState({ active: null, overPinnedZone: false, overOwnProjectKey: null })
  if (canceled || !active) return false

  const hasHostLayer = currentHasHostLayer(otherHosts(useHostsStore.getState()))

  if (overPinnedZone && active.canPinGlobally && !active.alreadyInPinned) {
    if (active.kind === 'session') {
      const summary = useSessionsStore.getState().byId[active.id]
      if (summary) void runPinSession(summary, 'sidebar', hasHostLayer)
      return true
    }
    if (active.kind === 'task') {
      const task = useTasksStore.getState().summaries[active.id]
      if (task) void runPinTask(task, 'sidebar', hasHostLayer)
      return true
    }
    if (active.kind === 'project') {
      const project = useProjectsStore.getState().projects.find((p) => p.path === active.id)
      if (project) void runPinProject(project, active.hostId, 'sidebar', hasHostLayer)
      return true
    }
    if (active.kind === 'bot') {
      const bot = useBotsStore.getState().byId[active.id]
      if (bot) void runPinBot(bot, active.hostId, 'sidebar', hasHostLayer)
      return true
    }
  }

  if (overOwnProjectKey && active.canUnpinOnOwnProject) {
    if (active.kind === 'session') {
      const summary = useSessionsStore.getState().byId[active.id]
      if (summary) void runPinSession(summary, null, hasHostLayer)
      return true
    }
    if (active.kind === 'task') {
      const task = useTasksStore.getState().summaries[active.id]
      if (task) void runPinTask(task, null, hasHostLayer)
      return true
    }
  }

  return false
}
