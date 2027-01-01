// Unified sidebar pin actions and arrangement hook shared across all menus, hover pin, shortcuts,
// and drag drops.

import { useMemo } from 'react'
import type {
  HostPinScope,
  Project,
  ProjectGroup,
  SessionPinScope,
  SessionSummary,
} from '@shared/agent-host'
import type { BotGroupRow } from '@shared/bot-groups'
import type { BotView } from '@shared/bots'
import { projectGroupCollapseKey } from '@shared/project-groups'
import { isSettled } from '@shared/session-organization'
import { hostPinScope, sessionPinScope } from '@shared/session-pin'
import { hasMultiHostHeadings } from '@shared/sidebar-pins'
import { isNoOpPinChoice, pinPlaceToWireScope, type PinPlace } from '@shared/sidebar-pin-model'
import type { TaskSummary } from '@shared/workflow'
import { pinSession } from '@renderer/app/actions'
import { toast } from '@renderer/components/ui/toast'
import { updateTask } from '@renderer/features/tasks/actions'
import { errorMessage } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { botPinOf, pinBot, useBotGroupsStore } from '@renderer/stores/bot-groups'
import { shownHosts, useOtherHosts } from '@renderer/stores/hosts'
import {
  hostSupportsSidebarPins,
  pinnedProjectOrder,
  useProjectsStore,
} from '@renderer/stores/projects'
import { hostGroup, hostOfSession, noProjectGroup } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { expandPinnedGroup, useViewStore } from '@renderer/stores/view'
import { pinBotGroupRow } from './bot-group-actions'
import { capturePinPositions, finishPinMotion } from './pin-motion'
import { toggleGroup } from './sidebar-group-actions'

/**
 * Whether the sidebar currently shows a computer layer (By computer arrangement with 2+ hosts).
 * False in Flat, with a single computer, or when narrowed to one computer.
 */
export function useHasHostLayer(): boolean {
  const others = useOtherHosts()
  const hostFilter = useViewStore((s) => s.hostFilter)
  const hostOrder = useViewStore((s) => s.hostOrder)
  const hostWorkspaces = useSettingsStore((s) => s.settings.hostWorkspaces)
  const arrangement = useSettingsStore((s) => s.settings.appearance.sidebarArrangement)
  return useMemo(() => {
    if (others.length === 0) return false
    const hosts = shownHosts(others, hostFilter, hostOrder, hostWorkspaces)
    return hasMultiHostHeadings(hosts, arrangement === 'flat')
  }, [others, hostFilter, hostOrder, hostWorkspaces, arrangement])
}

/** Imperative counterpart of `useHasHostLayer` for keyboard shortcuts and event handlers. */
export function currentHasHostLayer(others: ReturnType<typeof useOtherHosts>): boolean {
  if (others.length === 0) return false
  const { hostFilter, hostOrder } = useViewStore.getState()
  const { hostWorkspaces, appearance } = useSettingsStore.getState().settings
  const hosts = shownHosts(others, hostFilter, hostOrder, hostWorkspaces)
  return hasMultiHostHeadings(hosts, appearance.sidebarArrangement === 'flat')
}

function toastLabelForPlace(place: PinPlace | null): string {
  if (place === 'sidebar') return i18n.t('sidebar:pinned.toast.sidebar')
  if (place === 'host') return i18n.t('sidebar:pinned.toast.host')
  if (place === 'project') return i18n.t('sidebar:pinned.toast.project')
  return i18n.t('sidebar:pinned.toast.unpinned')
}

/** Pins or unpins a session, with no-op protection, FLIP motion, and off-screen Undo toast. */
export async function runPinSession(
  summary: SessionSummary,
  place: PinPlace | null,
  hasHostLayer: boolean,
): Promise<void> {
  const prevScope = sessionPinScope(summary)
  if (place !== null && isNoOpPinChoice(prevScope, place, hasHostLayer)) return
  if (place === null && prevScope === null) return

  const hostId = hostOfSession(summary)
  const supportsSidebar = hostSupportsSidebarPins(useProjectsStore.getState().noProjects, hostId)
  const wireScope =
    place === null ? undefined : pinPlaceToWireScope(place, 'session', supportsSidebar)

  const before = capturePinPositions()
  try {
    await pinSession(summary.id, place !== null, wireScope)
    if (place === 'sidebar' || (place === 'host' && !hasHostLayer)) {
      expandPinnedGroup()
    }
    finishPinMotion({
      before,
      targetKey: `session:${summary.id}`,
      toastText: place !== null ? toastLabelForPlace(place) : null,
      flash: place !== null,
      // Pinning a settled session also took it out of Settled, which unpinning alone would not
      // put back, so that pin offers no Undo.
      onUndo:
        place !== null && isSettled(summary)
          ? undefined
          : () => {
              void restoreSessionPin(summary.id, prevScope)
            },
    })
  } catch (error) {
    toast(errorMessage(error), undefined, { tone: 'warning' })
  }
}

async function restoreSessionPin(
  sessionId: string,
  prevScope: SessionPinScope | null,
): Promise<void> {
  const before = capturePinPositions()
  try {
    await pinSession(sessionId, prevScope !== null, prevScope ?? undefined)
    finishPinMotion({ before, targetKey: `session:${sessionId}`, toastText: null, flash: false })
  } catch (error) {
    toast(errorMessage(error), undefined, { tone: 'warning' })
  }
}

/** Pins or unpins several selected sessions together with one motion pass and Undo toast. */
export async function runPinSessions(
  summaries: readonly SessionSummary[],
  place: PinPlace | null,
  hasHostLayer: boolean,
): Promise<void> {
  if (summaries.length === 0) return
  if (summaries.length === 1) {
    await runPinSession(summaries[0]!, place, hasHostLayer)
    return
  }
  const noProjects = useProjectsStore.getState().noProjects
  const changes: {
    summary: SessionSummary
    prevScope: SessionPinScope | null
    wireScope?: SessionPinScope
  }[] = []
  for (const summary of summaries) {
    const prevScope = sessionPinScope(summary)
    if (place !== null && isNoOpPinChoice(prevScope, place, hasHostLayer)) continue
    if (place === null && prevScope === null) continue
    const hostId = hostOfSession(summary)
    const supportsSidebar = hostSupportsSidebarPins(noProjects, hostId)
    if (place === 'sidebar' && !supportsSidebar) continue
    const wireScope =
      place === null ? undefined : pinPlaceToWireScope(place, 'session', supportsSidebar)
    changes.push({ summary, prevScope, wireScope })
  }
  if (changes.length === 0) return
  const before = capturePinPositions()
  try {
    await Promise.all(
      changes.map(({ summary, wireScope }) => pinSession(summary.id, place !== null, wireScope)),
    )
    if (place === 'sidebar' || (place === 'host' && !hasHostLayer)) {
      expandPinnedGroup()
    }
    finishPinMotion({
      before,
      targetKey: `session:${changes[0]!.summary.id}`,
      toastText: place !== null ? toastLabelForPlace(place) : null,
      flash: place !== null,
      onUndo:
        place !== null && changes.some(({ summary }) => isSettled(summary))
          ? undefined
          : () => {
              void Promise.all(
                changes.map(({ summary, prevScope }) => restoreSessionPin(summary.id, prevScope)),
              )
            },
    })
  } catch (error) {
    toast(errorMessage(error), undefined, { tone: 'warning' })
  }
}

/** Pins or unpins a workflow task across project, computer, or global places. */
export async function runPinTask(
  task: TaskSummary,
  place: PinPlace | null,
  hasHostLayer: boolean,
): Promise<void> {
  const prevScope = sessionPinScope(task)
  if (place !== null && isNoOpPinChoice(prevScope, place, hasHostLayer)) return
  if (place === null && prevScope === null) return

  const hostId = hostOfPath(task.projectPath)
  const supportsSidebar = hostSupportsSidebarPins(useProjectsStore.getState().noProjects, hostId)
  const wireScope = place === null ? undefined : pinPlaceToWireScope(place, 'task', supportsSidebar)

  const before = capturePinPositions()
  try {
    await updateTask(
      task.id,
      place === null
        ? { pinned: false }
        : wireScope !== undefined
          ? { pinned: true, pinScope: wireScope }
          : { pinned: true },
    )
    if (place === 'sidebar' || (place === 'host' && !hasHostLayer)) {
      expandPinnedGroup()
    }
    finishPinMotion({
      before,
      targetKey: `task:${task.id}`,
      toastText: place !== null ? toastLabelForPlace(place) : null,
      flash: place !== null,
      onUndo: () => {
        void restoreTaskPin(task.id, prevScope)
      },
    })
  } catch {
    // `updateTask` already displays a toast on error.
  }
}

async function restoreTaskPin(taskId: string, prevScope: SessionPinScope | null): Promise<void> {
  const before = capturePinPositions()
  try {
    await updateTask(
      taskId,
      prevScope === null ? { pinned: false } : { pinned: true, pinScope: prevScope },
    )
    finishPinMotion({ before, targetKey: `task:${taskId}`, toastText: null, flash: false })
  } catch {
    // handled
  }
}

/** Pins or unpins a project (or No project when `project` is null). */
export async function runPinProject(
  project: Project | null,
  hostId: string | null,
  place: PinPlace | null,
  hasHostLayer: boolean,
): Promise<void> {
  const store = useProjectsStore.getState()
  const prevScope: HostPinScope | null = project
    ? hostPinScope(project)
    : hostPinScope(store.noProjects[hostId ?? ''] ?? {})
  if (place !== null && isNoOpPinChoice(prevScope, place, hasHostLayer)) return
  if (place === null && prevScope === null) return

  const supportsSidebar = hostSupportsSidebarPins(store.noProjects, hostId)
  const kind = project ? 'project' : 'no-project'
  const wireScope =
    place === null
      ? undefined
      : (pinPlaceToWireScope(place, kind, supportsSidebar) as HostPinScope | undefined)
  const key = project?.path ?? noProjectGroup(hostId)

  const before = capturePinPositions()
  try {
    await store.pinProject(project?.path ?? null, hostId, place !== null, wireScope)
    if (hostId !== null) {
      const currentOrder = pinnedProjectOrder(useProjectsStore.getState().noProjects)
      if (currentOrder) {
        const nextOrder =
          place !== null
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
    if (place === 'sidebar' || (place === 'host' && !hasHostLayer)) {
      expandPinnedGroup()
    } else if (place === 'host' || place === null) {
      const hKey = hostGroup(hostId)
      if (useViewStore.getState().collapsedProjects[hKey]) toggleGroup(hKey)
    }
    if (place === null && project?.groupId) {
      const pgKey = projectGroupCollapseKey(hostId, project.groupId)
      if (useViewStore.getState().collapsedProjects[pgKey]) toggleGroup(pgKey)
    }
    finishPinMotion({
      before,
      targetKey: `project:${key}`,
      toastText: place !== null ? toastLabelForPlace(place) : null,
      flash: place !== null,
      onUndo: () => {
        void restoreProjectPin(project, hostId, prevScope)
      },
    })
    requestAnimationFrame(() => {
      if (document.activeElement !== document.body) return
      document.querySelector<HTMLElement>(`[data-sidebar-group="${CSS.escape(key)}"]`)?.focus()
    })
  } catch (error) {
    toast(errorMessage(error), undefined, { tone: 'warning' })
  }
}

async function restoreProjectPin(
  project: Project | null,
  hostId: string | null,
  prevScope: HostPinScope | null,
): Promise<void> {
  const before = capturePinPositions()
  const key = project?.path ?? noProjectGroup(hostId)
  try {
    await useProjectsStore
      .getState()
      .pinProject(project?.path ?? null, hostId, prevScope !== null, prevScope ?? undefined)
    finishPinMotion({ before, targetKey: `project:${key}`, toastText: null, flash: false })
  } catch (error) {
    toast(errorMessage(error), undefined, { tone: 'warning' })
  }
}

/** Pins or unpins a Bot across computer or global places. */
export async function runPinBot(
  bot: Pick<BotView, 'id'>,
  hostId: string | null,
  place: PinPlace | null,
  hasHostLayer: boolean,
): Promise<void> {
  const prevPin = botPinOf(useBotGroupsStore.getState().byHost, hostId, bot.id)
  const prevScope: HostPinScope | null = prevPin ? hostPinScope(prevPin) : null
  if (place !== null && isNoOpPinChoice(prevScope, place, hasHostLayer)) return
  if (place === null && prevScope === null) return

  const supportsSidebar = hostSupportsSidebarPins(useProjectsStore.getState().noProjects, hostId)
  if (!supportsSidebar) return
  const wireScope: HostPinScope | undefined =
    place === null ? undefined : place === 'sidebar' ? 'sidebar' : 'global'

  const before = capturePinPositions()
  try {
    await pinBot(hostId, bot.id, place !== null, wireScope)
    if (place === 'sidebar' || (place === 'host' && !hasHostLayer)) {
      expandPinnedGroup()
    }
    finishPinMotion({
      before,
      targetKey: `bot:${bot.id}`,
      toastText: place !== null ? toastLabelForPlace(place) : null,
      flash: place !== null,
      onUndo: () => {
        void restoreBotPin(bot.id, hostId, prevScope)
      },
    })
  } catch (error) {
    toast(errorMessage(error), undefined, { tone: 'warning' })
  }
}

async function restoreBotPin(
  botId: string,
  hostId: string | null,
  prevScope: HostPinScope | null,
): Promise<void> {
  const before = capturePinPositions()
  try {
    await pinBot(hostId, botId, prevScope !== null, prevScope ?? undefined)
    finishPinMotion({ before, targetKey: `bot:${botId}`, toastText: null, flash: false })
  } catch (error) {
    toast(errorMessage(error), undefined, { tone: 'warning' })
  }
}

/** Pins or unpins one host's project group (or all matching parts when merged). */
export async function runPinProjectGroup(
  parts: readonly { hostId: string | null; group: ProjectGroup }[],
  pinned: boolean,
): Promise<void> {
  const store = useProjectsStore.getState()
  const supported = parts.filter((part) => hostSupportsSidebarPins(store.noProjects, part.hostId))
  if (supported.length === 0) return
  const first = supported[0]!
  const targetKey = `project-group:${projectGroupCollapseKey(first.hostId, first.group.id)}`
  const before = capturePinPositions()
  try {
    await Promise.all(supported.map((part) => store.pinGroup(part.hostId, part.group.id, pinned)))
    if (pinned) expandPinnedGroup()
    finishPinMotion({
      before,
      targetKey,
      toastText: pinned ? toastLabelForPlace('sidebar') : null,
      flash: pinned,
      onUndo: () => {
        void Promise.all(
          supported.map((part) =>
            useProjectsStore.getState().pinGroup(part.hostId, part.group.id, !pinned),
          ),
        ).catch(() => {})
      },
    })
  } catch (error) {
    toast(errorMessage(error), undefined, { tone: 'warning' })
  }
}

/** Pins or unpins a Bot group row (single host or merged across hosts in Flat). */
export async function runPinBotGroup(row: BotGroupRow, pinned: boolean): Promise<void> {
  const before = capturePinPositions()
  await pinBotGroupRow(row, pinned)
  finishPinMotion({
    before,
    targetKey: `bot-group:${row.id}`,
    toastText: pinned ? toastLabelForPlace('sidebar') : null,
    flash: pinned,
    onUndo: () => {
      void pinBotGroupRow(row, !pinned)
    },
  })
}
