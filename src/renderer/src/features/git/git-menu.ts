// Front session Git menu state derivation, macOS menu bar push sync, and command execution.
// Reuses `planCommitActions`, `planSync`, and `activeDiffStepper` so the menu bar, command
// palette, and Git pane always agree on what can run and how it is labeled.

import { useEffect, useState } from 'react'
import type { GitStatus } from '@shared/git'
import { planCommitActions } from '@shared/git-commit'
import {
  DISABLED_GIT_MENU_STATE,
  MAX_GIT_MENU_COUNT,
  sameGitMenuState,
  type GitMenuAction,
  type GitMenuPushKind,
  type GitMenuState,
} from '@shared/git-menu'
import {
  activeDiffStepper,
  subscribeDiffStepper,
} from '@renderer/features/files/diff-stepper-registry'
import { focusedPane } from '@renderer/features/split/layout'
import { hostOfPath } from '@renderer/lib/host-paths'
import { platform } from '@renderer/lib/platform'
import { sessionFolder } from '@renderer/lib/session-folder'
import {
  ghStateOf,
  gitToolsOf,
  glabStateOf,
  openGitDialog,
  useGitStore,
} from '@renderer/stores/git'
import { getCommitAction, useCommitActionStore } from '@renderer/stores/git-commit-action'
import {
  findProjectForRepoPath,
  isPathWithinRepo,
  isProjectRepository,
  isSingleRootRepoProject,
  repoPathBasename,
  resolveActiveRepository,
  sameRepoPath,
} from '@renderer/stores/project-repos'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { paneProjectPath, panelOf, sessionsShown, useViewStore } from '@renderer/stores/view'
import { openGitPane } from './pane/open-pane'
import { branchName } from './popover-keys'
import { pushNow, runStep } from './steps'
import { planSync } from './sync'

export interface FrontGitTarget {
  /** Active repository root (or non-repo folder) whose status lives in `useGitStore.status`. */
  repoRoot: string
  /** Side panel key (`sessionId` or `newSessionPanel(path)`) for opening the Git pane. */
  panel: string
  /** Owning folder of the side panel. */
  panelProjectPath: string
  /** True for scratch sessions, which never offer Initialize Git. */
  scratch: boolean
  /** True when the owning project already holds discovered or added sub-repositories. */
  hasSubRepos: boolean
  /** Short project or folder name for command palette context. */
  projectName: string
}

export interface GitMenuSnapshot {
  state: GitMenuState
  target: FrontGitTarget | null
  status: GitStatus | null
  branch: string | null
}

function clampCount(count: number): number {
  if (!Number.isFinite(count) || count <= 0) return 0
  return Math.min(MAX_GIT_MENU_COUNT, Math.floor(count))
}

/** Resolves the front session's active repository (or non-repo project folder), if any. */
export function resolveFrontGitTarget(): FrontGitTarget | null {
  const view = useViewStore.getState()
  if (view.settings.open || !sessionsShown(view.main)) return null
  const projects = useProjectsStore.getState().projects
  const git = useGitStore.getState()
  const pane = focusedPane(view.layout).view

  if (pane.kind === 'session') {
    const summary = useSessionsStore.getState().byId[pane.sessionId]
    const scratch = summary?.scratch ?? false
    const folder = summary ? sessionFolder(summary) : pane.projectPath
    const taskWorktree =
      summary?.worktree &&
      summary.worktree.repositories &&
      summary.worktree.repositories.length > 0 &&
      summary.worktree.state !== 'removed' &&
      summary.worktree.state !== 'gone'
        ? summary.worktree
        : null
    const ownerProject = findProjectForRepoPath(
      projects,
      taskWorktree ? (summary?.projectOwner ?? summary?.projectPath ?? folder) : folder,
      summary?.projectOwner,
    )
    let repoRoot = folder
    if (taskWorktree?.repositories) {
      const picked = git.selectedRepo[taskWorktree.path]
      const matched = picked
        ? taskWorktree.repositories.find((entry) => sameRepoPath(entry.path, picked))
        : undefined
      if (matched) {
        repoRoot = matched.path
      } else {
        const cwd = taskWorktree.cwd ?? taskWorktree.path
        const cwdRepo = taskWorktree.repositories.find((entry) => isPathWithinRepo(cwd, entry.path))
        repoRoot = cwdRepo?.path ?? taskWorktree.repositories[0]!.path
      }
    } else if (
      ownerProject &&
      !isSingleRootRepoProject(ownerProject) &&
      isProjectRepository(ownerProject)
    ) {
      repoRoot =
        resolveActiveRepository({
          project: ownerProject,
          summaries: git.repositories[ownerProject.path],
          sessionFolder: folder,
          selectedRepo: git.selectedRepo[ownerProject.path],
        }) ?? folder
    }
    const hasSubRepos = !!ownerProject?.repositories?.some((repo) => repo.git && !repo.missing)
    return {
      repoRoot,
      panel: pane.sessionId,
      panelProjectPath: folder,
      scratch,
      hasSubRepos,
      projectName: ownerProject?.name ?? repoPathBasename(repoRoot),
    }
  }

  const folder = paneProjectPath(pane, view.projectPath, projects)
  const panel = panelOf(pane, view.projectPath, projects)
  if (!folder || !panel) return null
  const ownerProject = findProjectForRepoPath(projects, folder, pane.projectOwner)
  let repoRoot = folder
  if (ownerProject && !isSingleRootRepoProject(ownerProject) && isProjectRepository(ownerProject)) {
    repoRoot =
      resolveActiveRepository({
        project: ownerProject,
        summaries: git.repositories[ownerProject.path],
        sessionFolder: folder,
        selectedRepo: git.selectedRepo[ownerProject.path],
      }) ?? folder
  }
  const hasSubRepos = !!ownerProject?.repositories?.some((repo) => repo.git && !repo.missing)
  return {
    repoRoot,
    panel,
    panelProjectPath: folder,
    scratch: false,
    hasSubRepos,
    projectName: ownerProject?.name ?? repoPathBasename(repoRoot),
  }
}

/**
 * Computes the front session's Git menu availability and dynamic counts from the same planners
 * used by the Git pane and commit split button.
 */
export function computeGitMenuSnapshot(options?: { ignoreSearch?: boolean }): GitMenuSnapshot {
  const target = resolveFrontGitTarget()
  const stepper = activeDiffStepper({ ignoreSearch: options?.ignoreSearch })
  const nextChange = stepper?.canNext ?? false
  const previousChange = stepper?.canPrevious ?? false

  if (!target) {
    return {
      state: { ...DISABLED_GIT_MENU_STATE, nextChange, previousChange },
      target: null,
      status: null,
      branch: null,
    }
  }

  const git = useGitStore.getState()
  const status = git.status[target.repoRoot] ?? null
  const hostId = hostOfPath(target.repoRoot)
  const tools = gitToolsOf(git, hostId)
  const gh = ghStateOf(git, hostId)
  const glab = glabStateOf(git, hostId, status?.remote?.gitlab)
  const running = git.running[target.repoRoot] ?? null
  const checkingPush = !!git.checkingPush[target.repoRoot]
  const busy = running !== null || checkingPush

  if (!status) {
    return {
      state: { ...DISABLED_GIT_MENU_STATE, nextChange, previousChange },
      target,
      status: null,
      branch: null,
    }
  }

  if (!status.repo) {
    const gitFound = tools?.git.found ?? true
    const init = !target.scratch && !status.stale && gitFound && !target.hasSubRepos && !busy
    return {
      state: { ...DISABLED_GIT_MENU_STATE, init },
      target,
      status,
      branch: null,
    }
  }

  const pr = git.currentPr[target.repoRoot] ?? null
  const remembered = getCommitAction(target.repoRoot)
  const commitPlan = planCommitActions({ status, pr, gh, glab, remembered })
  const syncPlan = planSync(status, gh)
  const hasCommittable =
    status.changes.staged + status.changes.unstaged + status.changes.untracked > 0
  const blocked = status.operation !== null || status.changes.conflicted > 0

  const pullCount =
    syncPlan.pull.enabled && syncPlan.pull.count > 0 ? clampCount(syncPlan.pull.count) : 0
  const pushKind: GitMenuPushKind =
    syncPlan.push.kind === 'publishRepo'
      ? 'publishRepo'
      : syncPlan.push.kind === 'publishBranch'
        ? 'publishBranch'
        : 'push'
  const pushCount =
    pushKind === 'push' && syncPlan.push.enabled && syncPlan.push.count > 0
      ? clampCount(syncPlan.push.count)
      : 0

  const state: GitMenuState = {
    commit: hasCommittable && !busy && commitPlan.items.commit.enabled,
    commitAndPush: hasCommittable && !busy && commitPlan.items.push.enabled,
    fetch: status.remote !== null && !busy,
    pull: pullCount > 0 && !busy,
    pullCount,
    push: syncPlan.push.enabled && !busy,
    pushKind,
    pushCount,
    switchBranch: !blocked && !busy,
    newBranch: !blocked && !busy,
    nextChange,
    previousChange,
    init: false,
  }

  return {
    state,
    target,
    status,
    branch: branchName(status),
  }
}

/** Runs a Git menu or command palette action against the front session's active repository. */
export function runGitMenuAction(action: GitMenuAction, options?: { fromPalette?: boolean }): void {
  const fromPalette = options?.fromPalette === true
  const snapshot = computeGitMenuSnapshot({ ignoreSearch: fromPalette })
  const { state, target } = snapshot

  if (action === 'nextChange') {
    if (state.nextChange) activeDiffStepper({ ignoreSearch: fromPalette })?.step(1)
    return
  }
  if (action === 'previousChange') {
    if (state.previousChange) activeDiffStepper({ ignoreSearch: fromPalette })?.step(-1)
    return
  }
  if (!target) return

  // Defer UI focus targets one frame when triggered from the command palette so the closing
  // dialog's focus return finishes before the commit box, popover, or init dialog takes focus.
  const openUi = (fn: () => void): void => {
    if (fromPalette) requestAnimationFrame(fn)
    else fn()
  }

  switch (action) {
    case 'commit':
      if (!state.commit) return
      openUi(() =>
        openGitPane(target.panelProjectPath, {
          tab: 'changes',
          commit: { only: null, action: 'commit' },
          panel: target.panel,
          repoRoot: target.repoRoot,
        }),
      )
      return
    case 'commitAndPush':
      if (!state.commitAndPush) return
      openUi(() =>
        openGitPane(target.panelProjectPath, {
          tab: 'changes',
          commit: { only: null, action: 'push' },
          panel: target.panel,
          repoRoot: target.repoRoot,
        }),
      )
      return
    case 'fetch':
      if (!state.fetch) return
      void runStep(target.repoRoot, { kind: 'fetch' })
      return
    case 'pull':
      if (!state.pull) return
      void runStep(target.repoRoot, { kind: 'pull' })
      return
    case 'push':
      if (!state.push) return
      void pushNow(target.repoRoot)
      return
    case 'switchBranch':
      if (!state.switchBranch) return
      openUi(() => openGitDialog(target.repoRoot, { kind: 'switchBranch' }))
      return
    case 'newBranch':
      if (!state.newBranch) return
      openUi(() => openGitDialog(target.repoRoot, { kind: 'newBranch' }))
      return
    case 'init':
      if (!state.init) return
      openUi(() => openGitDialog(target.repoRoot, { kind: 'init' }))
      return
  }
}

function subscribeGitMenuSources(onChange: () => void): () => void {
  const unsubscribers = [
    useViewStore.subscribe(onChange),
    useSessionsStore.subscribe(onChange),
    useProjectsStore.subscribe(onChange),
    useGitStore.subscribe(onChange),
    useCommitActionStore.subscribe(onChange),
    subscribeDiffStepper(onChange),
  ]
  const onFocus = () => onChange()
  document.addEventListener('focusin', onFocus)
  return () => {
    for (const unsub of unsubscribers) unsub()
    document.removeEventListener('focusin', onFocus)
  }
}

/**
 * Pushes the front session's Git menu state to the main process whenever it changes on macOS.
 * Coalesces bursts within a microtask and skips redundant IPC pushes when nothing changed.
 */
export function useGitMenuSync(): void {
  useEffect(() => {
    const bridge = window.kettu.gitMenu
    if (window.kettu.client !== 'desktop' || platform !== 'darwin' || !bridge) return

    let disposed = false
    let scheduled = false
    let lastSent: GitMenuState | null = null

    const flush = (): void => {
      scheduled = false
      if (disposed) return
      const next = computeGitMenuSnapshot().state
      if (lastSent && sameGitMenuState(lastSent, next)) return
      lastSent = next
      bridge.setState(next)
    }

    const schedule = (): void => {
      if (scheduled || disposed) return
      scheduled = true
      queueMicrotask(flush)
    }

    const unsubscribe = subscribeGitMenuSources(schedule)
    flush()

    return () => {
      disposed = true
      unsubscribe()
      bridge.setState(DISABLED_GIT_MENU_STATE)
    }
  }, [])
}

function sameSnapshot(a: GitMenuSnapshot, b: GitMenuSnapshot): boolean {
  return (
    sameGitMenuState(a.state, b.state) &&
    a.branch === b.branch &&
    a.target?.repoRoot === b.target?.repoRoot &&
    a.target?.projectName === b.target?.projectName
  )
}

/** Reactive front-session Git menu snapshot for the command palette on every platform. */
export function useFrontGitMenuSnapshot(): GitMenuSnapshot {
  const [snapshot, setSnapshot] = useState<GitMenuSnapshot>(() =>
    computeGitMenuSnapshot({ ignoreSearch: true }),
  )

  useEffect(() => {
    let scheduled = false
    const flush = (): void => {
      scheduled = false
      const next = computeGitMenuSnapshot({ ignoreSearch: true })
      setSnapshot((prev) => (sameSnapshot(prev, next) ? prev : next))
    }
    const schedule = (): void => {
      if (scheduled) return
      scheduled = true
      queueMicrotask(flush)
    }
    const unsubscribe = subscribeGitMenuSources(schedule)
    flush()
    return unsubscribe
  }, [])

  return snapshot
}
