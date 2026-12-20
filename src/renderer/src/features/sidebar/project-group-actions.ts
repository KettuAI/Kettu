import type { ProjectGroup } from '@shared/agent-host'
import { projectGroupCollapseKey } from '@shared/project-groups'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { useProjectsStore } from '@renderer/stores/projects'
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
