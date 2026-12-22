import { useTranslation } from 'react-i18next'
import { basename } from '@renderer/lib/format'
import { hostPath } from '@renderer/lib/host-paths'
import { findProjectForSession, projectFolders, useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'

/** The names of where a session works, for the tray and for a theme that draws it itself. */
export function useSessionPlace(sessionId: string, projectPath: string) {
  const { t } = useTranslation(['composer', 'bots'])
  const origin = useSessionsStore((s) => s.byId[sessionId]?.origin)
  const scratch = useSessionsStore((s) => s.byId[sessionId]?.scratch ?? false)
  const worktree = useSessionsStore((s) => s.byId[sessionId]?.worktree)
  const projectOwner = useSessionsStore((s) => s.byId[sessionId]?.projectOwner)
  const project = useProjectsStore((s) =>
    findProjectForSession(s.projects, { projectPath, projectOwner }),
  )
  const path = hostPath(projectPath)
  const folderLabel = basename(path)
  const showFolder =
    !scratch && !!project && (projectFolders(project).length > 1 || project.path !== projectPath)
  const label =
    origin === 'bot_main'
      ? t('bots:workbench.space')
      : scratch
        ? t('place.noProject')
        : project
          ? showFolder && folderLabel !== project.name
            ? `${project.name} · ${folderLabel}`
            : project.name
          : folderLabel
  return { path, label, scratch, worktree, project }
}
