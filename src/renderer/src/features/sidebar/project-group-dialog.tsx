import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import type { Project } from '@shared/agent-host'
import {
  createProjectGroupFlow,
  projectGroupCollapseKey,
  type CreateProjectGroupFlow,
} from '@shared/project-groups'
import { hostOfPath } from '@renderer/lib/host-paths'
import { noProjectKey, useProjectsStore } from '@renderer/stores/projects'
import { useViewStore } from '@renderer/stores/view'
import { GroupNameDialog } from './group-name-dialog'

/**
 * Dialog for creating a new sidebar project group on `hostId`, optionally moving `assignProject`
 * into the newly created group immediately.
 */
export function CreateProjectGroupDialog({
  hostId,
  assignProject,
  open,
  onOpenChange,
}: {
  hostId: string | null
  assignProject?: Project | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation('sidebar')
  const assignProjectPath = assignProject?.path ?? null
  const flowRef = useRef<CreateProjectGroupFlow | null>(null)

  useEffect(() => {
    return () => {
      const active = flowRef.current
      flowRef.current = null
      if (active) void active.cancel()
    }
  }, [open, hostId, assignProjectPath])

  const create = async (name: string) => {
    const key = noProjectKey(hostId)
    const flow =
      flowRef.current ??
      createProjectGroupFlow({
        createGroup: (groupName) => useProjectsStore.getState().createGroup(hostId, groupName),
        renameGroup: (id, groupName) =>
          useProjectsStore.getState().renameGroup(hostId, id, groupName),
        deleteGroup: (id) => useProjectsStore.getState().deleteGroup(hostId, id),
        ...(assignProjectPath !== null
          ? {
              assignProject: (groupId) =>
                useProjectsStore.getState().update(assignProjectPath, { groupId }),
              groupExists: (id) => {
                const groups = useProjectsStore.getState().projectGroups[key]
                return groups ? groups.some((group) => group.id === id) : true
              },
              isGroupEmpty: (id) =>
                !useProjectsStore
                  .getState()
                  .projects.some(
                    (project) => hostOfPath(project.path) === hostId && project.groupId === id,
                  ),
            }
          : {}),
      })
    flowRef.current = flow
    const created = await flow.submit(name)
    if (flowRef.current !== flow) return
    // Ensure the newly created group starts expanded.
    const collapseKey = projectGroupCollapseKey(hostId, created.id)
    if (useViewStore.getState().collapsedProjects[collapseKey]) {
      useViewStore.setState((state) => {
        const collapsedProjects = { ...state.collapsedProjects }
        delete collapsedProjects[collapseKey]
        return { collapsedProjects }
      })
    }
    flowRef.current = null
  }

  return (
    <GroupNameDialog
      open={open}
      target={`${hostId ?? ''}\0${assignProjectPath ?? ''}`}
      title={t('projectGroup.createTitle')}
      hint={
        assignProject ? t('projectGroup.createAssignHint', { project: assignProject.name }) : null
      }
      placeholder={t('projectGroup.namePlaceholder')}
      onOpenChange={onOpenChange}
      onCreate={create}
    />
  )
}
