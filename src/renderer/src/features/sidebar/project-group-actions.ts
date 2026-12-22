import { create } from 'zustand'
import type { ProjectGroup } from '@shared/agent-host'
import { projectGroupCollapseKey } from '@shared/project-groups'
import { addProjectFromDialog, newSession } from '@renderer/app/actions'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { hostProjectGroups, isProjectArchived, useProjectsStore } from '@renderer/stores/projects'
import { useViewStore } from '@renderer/stores/view'

async function undoDissolveGroup(
  hostId: string | null,
  name: string,
  memberPaths: readonly string[],
  wasCollapsed: boolean,
): Promise<void> {
  try {
    const store = useProjectsStore.getState()
    const restored = await store.createGroup(hostId, name)
    for (const path of memberPaths) {
      if (!useProjectsStore.getState().projects.some((project) => project.path === path)) continue
      await useProjectsStore.getState().move(path, null, restored.id)
    }
    if (wasCollapsed) {
      const nextKey = projectGroupCollapseKey(hostId, restored.id)
      useViewStore.setState((state) => ({
        collapsedProjects: { ...state.collapsedProjects, [nextKey]: true },
      }))
    }
  } catch (error) {
    toast(errorMessage(error), undefined, { tone: 'warning' })
  }
}

/**
 * Dissolves a group on `hostId`, cleans up its persisted collapsed state entry, and offers an Undo
 * toast that recreates the group and returns its projects to it.
 */
export async function dissolveGroupAndCleanup(
  hostId: string | null,
  group: ProjectGroup,
): Promise<void> {
  const memberPaths = useProjectsStore
    .getState()
    .projects.filter(
      (project) => hostOfPath(project.path) === hostId && project.groupId === group.id,
    )
    .map((project) => project.path)
  const collapseKey = projectGroupCollapseKey(hostId, group.id)
  const wasCollapsed = Boolean(useViewStore.getState().collapsedProjects[collapseKey])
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
      onClick: () => void undoDissolveGroup(hostId, group.name, memberPaths, wasCollapsed),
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
