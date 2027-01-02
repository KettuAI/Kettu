import { Archive03Icon } from '@hugeicons/core-free-icons'
import type { Project } from '@shared/agent-host'
import { archiveProject, newSession, unarchiveProject } from '@renderer/app/actions'
import { namedTitle, toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { findProjectForSession, useProjectsStore } from '@renderer/stores/projects'
import { projectGroupSummaries, sessionArchived, useSessionsStore } from '@renderer/stores/sessions'
import { EMPTY_WORK_AT_STAKE, workAtStake, type WorkAtStake } from './running-work'
import { isRunning } from './session-menu-model'

export type ProjectArchiveWorkState = { key: string; stake: WorkAtStake }

const checkingArchiveProjects = new Set<string>()

/** Archives `project` at once and shows an undo toast to restore it. */
export async function archiveProjectNow(project: Project): Promise<void> {
  try {
    await archiveProject(project.path)
    toast(
      namedTitle((name) => i18n.t('sidebar:project.archive.archived', { name }), project.name),
      {
        label: i18n.t('sidebar:row.undo'),
        onClick: () => {
          void unarchiveProject(project.path).catch((error: unknown) => toast(errorMessage(error)))
        },
      },
      { icon: Archive03Icon },
    )
  } catch (error) {
    toast(errorMessage(error))
  }
}

/** Restores an archived project via the sidebar path, opens it, and offers an undo toast. */
export async function restoreAndOpenProject(path: string, fallbackName?: string): Promise<void> {
  const existing = useProjectsStore.getState().projects.find((project) => project.path === path)
  const label = existing?.name ?? fallbackName ?? path
  try {
    await unarchiveProject(path)
    newSession(path)
    toast(
      i18n.t('sidebar:project.archive.restored', { name: label }),
      {
        label: i18n.t('sidebar:row.undo'),
        onClick: () => {
          void archiveProject(path).catch((error: unknown) => toast(errorMessage(error)))
        },
      },
      { icon: Archive03Icon },
    )
  } catch (error) {
    toast(errorMessage(error), undefined, { tone: 'warning' })
  }
}

/**
 * Archives `project` right away when none of its sessions have running work and the check succeeds;
 * otherwise opens the confirmation dialog via `onNeedConfirm` with the pre-checked work state.
 */
export async function archiveProjectWithCheck(
  project: Project,
  onNeedConfirm: (project: Project, initialWork: ProjectArchiveWorkState) => void,
): Promise<void> {
  if (checkingArchiveProjects.has(project.path)) return
  checkingArchiveProjects.add(project.path)
  try {
    const hostId = hostOfPath(project.path)
    const projects = useProjectsStore.getState().projects
    const { byId } = useSessionsStore.getState()
    const own = projectGroupSummaries(byId, project, hostId, projects).filter(
      (x) =>
        !x.scratch &&
        x.origin !== 'subagent' &&
        !x.prepared &&
        findProjectForSession(projects, x)?.path === project.path &&
        !sessionArchived(byId, x.id),
    )
    const runningCount = own.filter(isRunning).length
    const ids = own.map((x) => x.id).sort()
    const key = ids.join('\n')
    let stake: WorkAtStake = EMPTY_WORK_AT_STAKE
    if (ids.length > 0) {
      try {
        stake = await workAtStake(ids)
      } catch (error) {
        stake = {
          items: [],
          failedHosts: [{ hostId, sessionIds: ids, error }],
          unverifiedSessionIds: ids,
          unverified: true,
        }
      }
    }
    if (runningCount > 0 || stake.items.length > 0 || stake.unverified) {
      onNeedConfirm(project, { key, stake })
      return
    }
    await archiveProjectNow(project)
  } finally {
    checkingArchiveProjects.delete(project.path)
  }
}
