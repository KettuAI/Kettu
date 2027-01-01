import type { Project } from '@shared/agent-host'
import type { CommitAction } from '@shared/git-commit'
import { newSession } from '@renderer/app/actions'
import {
  activeBotPageId,
  findBotWorkSessionForRepo,
} from '@renderer/features/bots/bot-open-targets'
import { focusedPane } from '@renderer/features/split/layout'
import { ownTab } from '@renderer/lib/window-role'
import { useBotsStore } from '@renderer/stores/bots'
import {
  clearCommitBoxProblem,
  selectProjectRepository,
  setGitPaneTab,
  useGitStore,
  type GitPaneTab,
} from '@renderer/stores/git'
import { findProjectForRepoPath, sameRepoPath } from '@renderer/stores/project-repos'
import { useProjectsStore } from '@renderer/stores/projects'
import { projectGroupSummaries, useSessionsStore } from '@renderer/stores/sessions'
import { openInSessionPanel } from '@renderer/stores/tab-windows'
import { askAwayPane } from '@renderer/stores/pane-asks'
import { panelProjectOwner } from '@renderer/stores/panel-owner'
import {
  hasSessionSidePanel,
  newSessionPanel,
  openSession,
  panelOf,
  paneProjectPath,
  toggleSidePane,
  useViewStore,
} from '@renderer/stores/view'

export interface OpenGitPane {
  tab: GitPaneTab
  /**
   * Opens the commit box too: its focus, the files it is for (or all of them with null),
   * and the commit action to prepare.
   */
  commit?: { only: string[] | null; action: CommitAction }
  /** The side panel to open it in; the one in focus when it works in the project, by default. */
  panel?: string
  /** Repository root to select in the Git pane for multi-repository projects. */
  repoRoot?: string
}

/** Shows the Git pane on a page, in the session's side panel or, without one, the focused pane's. */
export function openGitPane(projectPath: string, request: OpenGitPane): void {
  const own = ownTab()
  if (own && own.kind !== 'git') {
    const sessionId = request.panel ?? own.sessionId
    if (sessionId === null || askAwayPane(sessionId, { kind: 'git', projectPath, request })) return
    openInSessionPanel({ kind: 'git', projectPath, request }, sessionId)
    return
  }
  const state = useViewStore.getState()
  const projects = useProjectsStore.getState().projects
  const targetRepo = request.repoRoot ?? projectPath
  const view = focusedPane(state.layout).view
  const focusedPanel = panelOf(view, state.projectPath, projects)
  const inPanel = request.panel ?? focusedPanel
  const startedFrom = inPanel ? panelProjectOwner(inPanel) : undefined
  const targetOwner =
    findProjectForRepoPath(projects, targetRepo, startedFrom) ??
    findProjectForRepoPath(projects, projectPath, startedFrom)
  const applyGitRequest = (targetPanel: string) => {
    if (askAwayPane(targetPanel, { kind: 'git', projectPath, request })) return
    if (targetOwner && request.repoRoot) {
      selectProjectRepository(targetOwner.path, request.repoRoot)
    }
    const commitKey = request.repoRoot ?? projectPath
    clearCommitBoxProblem(commitKey)
    if (request.commit) {
      useGitStore.setState((s) => ({ commitAsk: { ...s.commitAsk, [commitKey]: request.commit! } }))
    }
    setGitPaneTab(targetPanel, request.tab)
    toggleSidePane(targetPanel, 'git', true)
  }

  const botId = activeBotPageId(state.main)
  if (botId || (request.panel && !hasSessionSidePanel(request.panel))) {
    const resolvedBotId = botId ?? state.botPagePanel?.botId ?? null
    if (resolvedBotId) {
      const matched = findBotWorkSessionForRepo(
        resolvedBotId,
        targetRepo,
        useBotsStore.getState().requestsById,
        useSessionsStore.getState().byId,
      )
      if (matched) {
        openSession(matched.sessionId, matched.projectPath)
        applyGitRequest(matched.sessionId)
        return
      }
    }
    if (targetOwner) {
      const summaries = projectGroupSummaries(
        useSessionsStore.getState().byId,
        targetOwner,
        null,
        projects,
      )
      const latest = summaries
        .filter((s) => s.archivedAt === null && s.origin !== 'subagent')
        .sort((a, b) => b.updatedAt - a.updatedAt)[0]
      if (latest) {
        openSession(latest.id, latest.projectPath)
        applyGitRequest(latest.id)
        return
      }
      newSession(targetOwner.path)
      applyGitRequest(newSessionPanel(targetOwner.path))
    }
    return
  }

  const focusedPath = paneProjectPath(view, state.projectPath, projects)
  const focusedOwner = findProjectForRepoPath(
    projects,
    focusedPath,
    focusedPanel ? panelProjectOwner(focusedPanel) : undefined,
  )
  const matchesFocused =
    sameRepoPath(focusedPath, projectPath) ||
    (targetOwner !== undefined &&
      focusedOwner !== undefined &&
      targetOwner.path === focusedOwner.path)
  const panel = request.panel ?? (matchesFocused ? focusedPanel : null)
  if (!panel) return
  applyGitRequest(panel)
}

/**
 * Selects `repoRoot` under `project` and opens the Git pane for it, switching to the project's
 * latest session (or New session if it has none) when the focused pane belongs to another project.
 */
export function openProjectRepoInGitPane(project: Project, repoRoot: string): void {
  clearCommitBoxProblem(repoRoot)
  selectProjectRepository(project.path, repoRoot)
  const state = useViewStore.getState()
  const projects = useProjectsStore.getState().projects
  const view = focusedPane(state.layout).view
  const showingSplit = state.main.kind === 'session' || state.main.kind === 'new'
  const focusedPath = paneProjectPath(view, state.projectPath, projects)
  const panel = panelOf(view, state.projectPath, projects)
  const startedFrom = panel ? panelProjectOwner(panel) : undefined
  const focusedOwner = findProjectForRepoPath(projects, focusedPath, startedFrom)

  if (panel && showingSplit && focusedOwner?.path === project.path) {
    setGitPaneTab(panel, 'changes')
    toggleSidePane(panel, 'git', true)
    return
  }

  const summaries = projectGroupSummaries(useSessionsStore.getState().byId, project, null, projects)
  const latest = summaries
    .filter((s) => s.archivedAt === null && s.origin !== 'subagent')
    .sort((a, b) => b.updatedAt - a.updatedAt)[0]
  if (latest) {
    openSession(latest.id, latest.projectPath)
    setGitPaneTab(latest.id, 'changes')
    toggleSidePane(latest.id, 'git', true)
    return
  }

  newSession(project.path)
  const newPanel = newSessionPanel(project.path)
  setGitPaneTab(newPanel, 'changes')
  toggleSidePane(newPanel, 'git', true)
}
