import { useEffect } from 'react'
import { useSessionFolder } from '@renderer/lib/session-folder'
import { showProjects, useGitStore } from '@renderer/stores/git'
import { usePanelProjectOwner } from '@renderer/stores/panel-owner'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { folderRepository, worktreeRepository } from '@renderer/stores/shown-repositories'

/** Keeps the repository live that the session works in, which the panes of files and changes read. */
export function useShownRepository(sessionId: string, projectPath: string | null): void {
  const projects = useProjectsStore((s) => s.projects)
  const owner = usePanelProjectOwner(sessionId) ?? undefined
  const sessionFolder = useSessionFolder(sessionId)
  const worktree = useSessionsStore((s) => s.byId[sessionId]?.worktree)
  const folder = useGitStore((s) => {
    const from =
      projectPath === null
        ? null
        : folderRepository(
            { folder: projectPath, owner, sessionFolder },
            projects,
            s.repositories,
            s.selectedRepo,
          )
    return [from, worktreeRepository(worktree, s.selectedRepo)].filter(Boolean).join('\n')
  })
  useEffect(() => {
    showProjects(folder ? folder.split('\n') : [])
  }, [folder])
}
