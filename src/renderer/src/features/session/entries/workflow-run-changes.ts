import { changedFileCount, type ChangedFile } from '@shared/git'
import type { TaskSummary } from '@shared/workflow'
import { openChangeDiff } from '@renderer/features/git/open-change-diff'
import { openGitPane } from '@renderer/features/git/pane/open-pane'
import { sessionFolder } from '@renderer/lib/session-folder'
import { setGitPaneTab, useGitStore } from '@renderer/stores/git'
import { isProjectRepository, sameRepoPath } from '@renderer/stores/project-repos'
import { findProjectForSession, useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openTaskOn } from '@renderer/stores/task-absence'
import { taskPanel, toggleSidePane } from '@renderer/stores/view'

/** Where a workflow's files are, how many of them wait to be committed, and how to see them. */
export function useRunChanges(
  sessionId: string,
  hostId: string | null,
  task: TaskSummary | undefined,
) {
  const origin = useSessionsStore((s) => s.byId[sessionId])
  const inRepository = useProjectsStore((s) =>
    origin && !origin.scratch
      ? isProjectRepository(findProjectForSession(s.projects, origin))
      : false,
  )
  const home = origin ? sessionFolder(origin) : (task?.projectPath ?? null)
  const own = task?.worktreePath ?? null
  const folder = own ?? home
  const changes = useGitStore((s) => (folder ? s.status[folder]?.changes : undefined))
  // Undefined until its status is read; null for a folder that is no repository.
  const repo = useGitStore((s) => (folder ? s.status[folder]?.repo : undefined))
  const elsewhere = own !== null && (!home || !sameRepoPath(own, home))
  const open = () => {
    if (!folder) return
    if (task && elsewhere) {
      openTaskOn(task.id, hostId)
      const panel = taskPanel(task.id)
      setGitPaneTab(panel, 'changes')
      toggleSidePane(panel, 'git', true)
      return
    }
    openGitPane(folder, { tab: 'changes', panel: sessionId })
  }
  const openFile = (file: ChangedFile) => {
    const status = folder ? useGitStore.getState().status[folder] : undefined
    // Another folder's files open where its workflow is shown, beside its own Git pane.
    if (!status || elsewhere) open()
    else openChangeDiff(status, file, null)
  }
  return {
    folder,
    /** The workflow worked in a worktree of its own, so what changed there is its own work. */
    own: own !== null,
    changes: repo ? changes : undefined,
    count: repo && changes ? changedFileCount(changes) : 0,
    clean: Boolean(repo && changes && changedFileCount(changes) === 0),
    // A worktree of several repositories is a folder that holds them, and no repository itself.
    canOpen: own !== null || (repo === undefined ? inRepository : repo !== null),
    open,
    openFile,
  }
}

export type RunChanges = ReturnType<typeof useRunChanges>
