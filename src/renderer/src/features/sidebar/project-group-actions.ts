import type { ProjectGroup } from '@shared/agent-host'
import { projectGroupCollapseKey } from '@shared/project-groups'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useProjectsStore } from '@renderer/stores/projects'
import { useViewStore } from '@renderer/stores/view'

/** Dissolves a group on `hostId` and cleans up its persisted collapsed state entry. */
export async function dissolveGroupAndCleanup(
  hostId: string | null,
  group: ProjectGroup,
): Promise<void> {
  try {
    await useProjectsStore.getState().deleteGroup(hostId, group.id)
    const collapseKey = projectGroupCollapseKey(hostId, group.id)
    if (useViewStore.getState().collapsedProjects[collapseKey]) {
      useViewStore.setState((state) => {
        const collapsedProjects = { ...state.collapsedProjects }
        delete collapsedProjects[collapseKey]
        return { collapsedProjects }
      })
    }
  } catch (error) {
    toast(errorMessage(error), undefined, { tone: 'warning' })
  }
}
