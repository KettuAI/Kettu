import { create } from 'zustand'
import type { ProjectGroup } from '@shared/agent-host'
import { projectGroupCollapseKey, restoreOrderByNeighbors } from '@shared/project-groups'
import { addProjectFromDialog, newSession } from '@renderer/app/actions'
import { toast } from '@renderer/components/ui/toast'
import { errorCode, errorMessage } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import {
  hostProjectGroups,
  isProjectArchived,
  pinnedProjectOrder,
  useProjectsStore,
} from '@renderer/stores/projects'
import { useViewStore } from '@renderer/stores/view'

interface DissolvedProjectGroup {
  name: string
  oldId: string
  oldCollapseKey: string
  memberPaths: readonly string[]
  wasCollapsed: boolean
  previousOrder: readonly string[]
  pinnedAt: number | null
  previousPinnedOrder: readonly string[] | null
}

async function restoreGroupPin(
  hostId: string | null,
  id: string,
  pinnedAt: number,
): Promise<boolean> {
  try {
    await useProjectsStore.getState().pinGroup(hostId, id, true, pinnedAt)
    return true
  } catch (error) {
    const code = errorCode(error)
    if (code === 'invalid_params') {
      // Older hosts that reject the extra `pinnedAt` field still accept a plain pin.
      try {
        await useProjectsStore.getState().pinGroup(hostId, id, true)
        return true
      } catch (fallbackError) {
        if (errorCode(fallbackError) === 'unknown_method') return false
        throw fallbackError
      }
    }
    if (code === 'unknown_method') return false
    throw error
  }
}

async function undoDissolveGroup(
  hostId: string | null,
  snapshot: DissolvedProjectGroup,
): Promise<void> {
  try {
    const store = useProjectsStore.getState()
    const restored = await store.createGroup(hostId, snapshot.name)
    for (const path of snapshot.memberPaths) {
      const existing = useProjectsStore.getState().projects.find((project) => project.path === path)
      // Leave alone projects that were removed or already filed into another group meanwhile.
      if (!existing || existing.groupId != null) continue
      await useProjectsStore.getState().move(path, null, restored.id)
    }
    if (snapshot.wasCollapsed) {
      const nextKey = projectGroupCollapseKey(hostId, restored.id)
      useViewStore.setState((state) => ({
        collapsedProjects: { ...state.collapsedProjects, [nextKey]: true },
      }))
    }
    const currentIds = hostProjectGroups(useProjectsStore.getState().projectGroups, hostId).map(
      (item) => item.id,
    )
    const nextOrder = restoreOrderByNeighbors(
      currentIds,
      restored.id,
      snapshot.previousOrder,
      snapshot.oldId,
    )
    if (
      nextOrder.length === currentIds.length &&
      nextOrder.some((id, index) => id !== currentIds[index])
    ) {
      try {
        await useProjectsStore.getState().reorderGroups(hostId, nextOrder)
      } catch (error) {
        if (errorCode(error) !== 'unknown_method') throw error
      }
    }
    if (snapshot.pinnedAt != null) {
      const pinRestored = await restoreGroupPin(hostId, restored.id, snapshot.pinnedAt)
      if (pinRestored && snapshot.previousPinnedOrder) {
        const currentPinned = pinnedProjectOrder(useProjectsStore.getState().noProjects)
        if (currentPinned) {
          const nextPinnedKey = projectGroupCollapseKey(hostId, restored.id)
          const nextPinned = restoreOrderByNeighbors(
            currentPinned,
            nextPinnedKey,
            snapshot.previousPinnedOrder,
            snapshot.oldCollapseKey,
          )
          if (
            nextPinned.length !== currentPinned.length ||
            nextPinned.some((key, index) => key !== currentPinned[index])
          ) {
            try {
              await useProjectsStore.getState().setPinnedProjectOrder(nextPinned)
            } catch (error) {
              if (errorCode(error) !== 'unknown_method') throw error
            }
          }
        }
      }
    }
  } catch (error) {
    toast(errorMessage(error), undefined, { tone: 'warning' })
  }
}

/**
 * Dissolves a group on `hostId`, cleans up its persisted collapsed state entry, and offers an Undo
 * toast that recreates the group, restores its pin and position, and returns its projects to it.
 */
export async function dissolveGroupAndCleanup(
  hostId: string | null,
  group: ProjectGroup,
): Promise<void> {
  const state = useProjectsStore.getState()
  const memberPaths = state.projects
    .filter((project) => hostOfPath(project.path) === hostId && project.groupId === group.id)
    .map((project) => project.path)
  const collapseKey = projectGroupCollapseKey(hostId, group.id)
  const wasCollapsed = Boolean(useViewStore.getState().collapsedProjects[collapseKey])
  const previousOrder = hostProjectGroups(state.projectGroups, hostId).map((item) => item.id)
  const previousPinnedOrder = pinnedProjectOrder(state.noProjects)
  const snapshot: DissolvedProjectGroup = {
    name: group.name,
    oldId: group.id,
    oldCollapseKey: collapseKey,
    memberPaths,
    wasCollapsed,
    previousOrder,
    pinnedAt: group.pinnedAt ?? null,
    previousPinnedOrder: previousPinnedOrder ? [...previousPinnedOrder] : null,
  }
  try {
    await useProjectsStore.getState().deleteGroup(hostId, group.id)
    if (wasCollapsed) {
      useViewStore.setState((state) => {
        const collapsedProjects = { ...state.collapsedProjects }
        delete collapsedProjects[collapseKey]
        return { collapsedProjects }
      })
    }
    toast(i18n.t('sidebar:projectGroup.dissolved', { name: group.name }), {
      label: i18n.t('sidebar:row.undo'),
      onClick: () => void undoDissolveGroup(hostId, snapshot),
    })
  } catch (error) {
    toast(errorMessage(error), undefined, { tone: 'warning' })
  }
}

interface GroupTarget {
  hostId: string | null
  group: ProjectGroup
  /** The projects the sidebar listed when the folder was asked for. */
  listed: ReadonlySet<string>
}

/** The other computer's group a folder is being chosen for; `target` stays while it closes. */
export const useGroupFolder = create<{ open: boolean; target: GroupTarget | null }>()(() => ({
  open: false,
  target: null,
}))

/**
 * Open project into a group: asks for a folder as Open project does (this computer's system
 * dialog, another host's folder browser), files the project under `group` and opens it in a new
 * session. Every step that fails says so; only the user's own Cancel is silent.
 */
export function openProjectIntoGroup(hostId: string | null, group: ProjectGroup): void {
  const listed = new Set(
    useProjectsStore
      .getState()
      .projects.filter(
        (project) => hostOfPath(project.path) === hostId && !isProjectArchived(project),
      )
      .map((project) => project.path),
  )
  const target = { hostId, group, listed }
  if (hostId !== null) {
    useGroupFolder.setState({ open: true, target })
    return
  }
  void addProjectFromDialog().then(
    (path) => (path ? fileOpened(path, target) : undefined),
    (error: unknown) =>
      toast(i18n.t('shell:openProjectFailed', { error: errorMessage(error) }), undefined, {
        tone: 'warning',
      }),
  )
}

/** Files the project just opened under the target's group and says where one already listed is. */
export async function fileOpened(
  path: string,
  { hostId, group, listed }: GroupTarget,
): Promise<void> {
  const store = useProjectsStore.getState()
  const opened = store.projects.find((project) => project.path === path)
  const names = {
    project: opened?.name ?? path,
    group:
      hostProjectGroups(store.projectGroups, hostId).find((item) => item.id === group.id)?.name ??
      group.name,
  }
  try {
    const already = opened?.groupId === group.id
    const filed = already ? opened : await store.update(path, { groupId: group.id })
    // A host from before project groups takes the request and leaves the group out.
    if (filed.groupId !== group.id) throw new Error(i18n.t('sidebar:projectGroup.unsupported'))
    if (filed.pinnedAt != null) {
      toast(i18n.t('sidebar:projectGroup.openedPinned', names))
    } else {
      expandGroup(hostId, group.id)
      // A project that is new to the sidebar shows up in the group, which says enough.
      if (listed.has(path)) {
        toast(i18n.t(`sidebar:projectGroup.${already ? 'alreadyIn' : 'movedInto'}`, names))
      }
    }
  } catch (error) {
    toast(
      i18n.t('sidebar:projectGroup.openIntoFailed', { ...names, error: errorMessage(error) }),
      undefined,
      { tone: 'warning' },
    )
  }
  newSession(path)
}

function expandGroup(hostId: string | null, groupId: string): void {
  const key = projectGroupCollapseKey(hostId, groupId)
  if (!useViewStore.getState().collapsedProjects[key]) return
  useViewStore.setState((state) => {
    const collapsedProjects = { ...state.collapsedProjects }
    delete collapsedProjects[key]
    return { collapsedProjects }
  })
}
