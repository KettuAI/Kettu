// Runs the branch popover's and the Files pane's git writes and tells how each went in a toast,
// with the next step as its action.

import {
  pullRequestNumberPrefix,
  type GitOperation,
  type GitStatus,
  type PullRequest,
  type PushTag,
} from '@shared/git'
import { toast } from '@renderer/components/ui/toast'
import { openSessionLink } from '@renderer/features/session/open-link'
import { focusedPane } from '@renderer/features/split/layout'
import { host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { sessionFolder } from '@renderer/lib/session-folder'
import {
  mergePullRequest,
  openGitDialog,
  runGitOperation,
  setCheckingPush,
  useGitStore,
  type GitOperationRequest,
  type MergeRequest,
} from '@renderer/stores/git'
import { useSessionsStore } from '@renderer/stores/sessions'
import { shownLayoutSessions, useViewStore } from '@renderer/stores/view'
import { failureNote, successNote, type NextStep, type ResultNote } from './results'
import { openGitPane } from './pane/open-pane'
import {
  failureOf,
  pushesToDefault,
  pushRequest,
  pushTargetOf,
  refusedForNewCommits,
  type OperationKind,
} from './sync'

const LABEL = {
  pull: 'git:sync.pull',
  push: 'git:sync.push',
  pushBranchOnly: 'git:result.pushBranchOnly',
  createPr: 'git:result.createPr',
  openPr: 'git:result.openPr',
  pullAndRetry: 'git:result.pullAndRetry',
  showLog: 'git:failure.showLog',
} as const satisfies Record<NextStep, string>

/**
 * Runs a write and toasts its result; the result, or null when it failed. A dialog that shows
 * its own failure passes `quietFailure`, and one that takes the next step itself `noNext`.
 */
export async function runStep(
  projectPath: string,
  request: GitOperationRequest,
  { quietFailure = false, noNext = false }: { quietFailure?: boolean; noNext?: boolean } = {},
): Promise<GitOperation | null> {
  const before = useGitStore.getState().status[projectPath]
  const result = await runGitOperation(projectPath, request)
  if (!before) return result
  if (result) {
    const hasPr = !!useGitStore.getState().currentPr[projectPath]
    const note = successNote(request, before, result.status, hasPr)
    show(projectPath, noNext ? { ...note, next: null } : note)
  } else if (!quietFailure) {
    const failed = useGitStore.getState().failed[projectPath]
    if (failed) {
      if (
        !failed.busy &&
        (request.kind === 'switch' || request.kind === 'pull') &&
        failureOf(failed.log) === 'localChanges'
      ) {
        openGitDialog(projectPath, {
          kind: 'dirtyConflict',
          operation: request,
          log: failed.log,
        })
      } else {
        show(projectPath, failureNote(request, failed.log, failed.busy))
      }
    }
  }
  return result
}

/**
 * Pushes the branch as Push would, asking first where it has to: where to publish, whether to
 * push straight to the default branch, or whether to atomically include detected unpushed local
 * tags. When both default-branch confirmation and unpushed tags apply, they merge into one dialog.
 */
export async function pushNow(
  projectPath: string,
  options?: {
    onBeforeDialog?: () => void
    /** The caller tells itself of a push the remote refused for having newer commits. */
    quietRefusal?: boolean
  },
): Promise<boolean> {
  const state = useGitStore.getState()
  const status = state.status[projectPath]
  if (!status || state.running[projectPath] || state.checkingPush[projectPath]) return false
  if (status.push?.kind === 'noRemote') {
    options?.onBeforeDialog?.()
    openGitDialog(projectPath, { kind: 'publishRepo' })
    return false
  }
  const target = pushTargetOf(status)
  if (target?.setUpstream) {
    options?.onBeforeDialog?.()
    openGitDialog(projectPath, { kind: 'publishBranch' })
    return false
  }
  const request = pushRequest(status)
  if (!request || request.kind !== 'push') return false

  const toDefaultBranch = pushesToDefault(status, 'push')
  let tags: PushTag[]
  setCheckingPush(projectPath, true)
  try {
    tags = await host('git.pushTags', {
      projectPath,
      remote: request.remote,
      branch: request.branch,
    }).catch(() => [])
  } finally {
    setCheckingPush(projectPath, false)
  }

  const after = useGitStore.getState()
  if (after.running[projectPath]) return false
  const latest = after.status[projectPath]
  if (latest) {
    if (latest.head.branch !== status.head.branch) return false
    const latestTarget = pushTargetOf(latest)
    if (
      !latestTarget ||
      latestTarget.setUpstream ||
      latestTarget.remote !== request.remote ||
      latestTarget.branch !== request.branch
    ) {
      return false
    }
  }

  if (toDefaultBranch || tags.length > 0) {
    options?.onBeforeDialog?.()
    openGitDialog(projectPath, {
      kind: 'confirmPush',
      operation: request,
      count: latest?.upstream?.ahead ?? status.upstream?.ahead ?? 0,
      toDefaultBranch,
      tags,
    })
    return false
  }
  const quiet = options?.quietRefusal ?? false
  if (await runStep(projectPath, request, { quietFailure: quiet })) return true
  const failed = useGitStore.getState().failed[projectPath]
  if (quiet && failed && (failed.busy || !refusedForNewCommits(failed.log))) {
    show(projectPath, failureNote(request, failed.log, failed.busy))
  }
  return false
}

/**
 * Pushes or publishes from the branch popover. What asks in a dialog closes the popover first; a
 * plain push runs at once, with its progress on the button.
 */
export function pushFromPopover(status: GitStatus, kind: OperationKind, onClose: () => void): void {
  if (kind !== 'push' || pushesToDefault(status, 'push')) {
    onClose()
    void pushNow(status.projectPath)
    return
  }
  void pushNow(status.projectPath, { onBeforeDialog: onClose })
}

function show(projectPath: string, result: ResultNote): void {
  const values = result.operation
    ? { ...result.values, operation: i18n.t(`git:failure.operation.${result.operation}`) }
    : result.values
  const title = i18n.t(`git:${result.key}`, values)
  const next = result.next
  toast(
    title,
    next ? { label: i18n.t(LABEL[next]), onClick: () => runNext(projectPath, next) } : undefined,
    { tone: result.tone },
  )
}

/** Resolves the shown session working in `projectPath`, preferring the focused pane. */
function sessionForProject(projectPath: string): string | null {
  const viewState = useViewStore.getState()
  const sessions = useSessionsStore.getState().byId
  const matches = (sessionId: string): boolean => {
    const summary = sessions[sessionId]
    return (
      !!summary && (sessionFolder(summary) === projectPath || summary.projectPath === projectPath)
    )
  }
  const focused = focusedPane(viewState.layout).view
  if (focused.kind === 'session' && matches(focused.sessionId)) return focused.sessionId
  for (const sessionId of shownLayoutSessions(viewState)) {
    if (matches(sessionId)) return sessionId
  }
  return null
}

function runNext(projectPath: string, next: NextStep, sessionId?: string | null): void {
  switch (next) {
    case 'pull':
      void runStep(projectPath, { kind: 'pull' })
      return
    case 'push':
      void pushNow(projectPath)
      return
    case 'pushBranchOnly': {
      const status = useGitStore.getState().status[projectPath]
      const request = status ? pushRequest(status) : null
      if (request) void runStep(projectPath, request)
      return
    }
    case 'createPr':
      openGitPane(projectPath, { tab: 'pr' })
      return
    case 'openPr': {
      const pr = useGitStore.getState().currentPr[projectPath]
      if (pr) openSessionLink(pr.url, sessionId ?? sessionForProject(projectPath))
      return
    }
    case 'pullAndRetry':
      void (async () => {
        if (await runStep(projectPath, { kind: 'pull' })) void pushNow(projectPath)
      })()
      return
    case 'showLog':
      openGitDialog(projectPath, { kind: 'log' })
      return
  }
}

/** Toasts a pull request that was just created, or that the branch already had, with Open. */
export function showCreatedPr(
  projectPath: string,
  number: number,
  sessionId?: string | null,
  existing = false,
): void {
  toast(
    i18n.t(existing ? 'git:result.prExists' : 'git:result.prCreated', { number }),
    { label: i18n.t(LABEL.openPr), onClick: () => runNext(projectPath, 'openPr', sessionId) },
    { tone: existing ? 'info' : 'success' },
  )
}

/** Merges the pull request the user confirmed and toasts how it went; the card keeps a failure. */
export async function runMerge(
  projectPath: string,
  pr: PullRequest,
  request: MergeRequest,
): Promise<void> {
  const problem = await mergePullRequest(projectPath, request)
  const number = `${pullRequestNumberPrefix(pr)}${pr.number}`
  toast(
    problem
      ? i18n.t('git:merge.failed', { number, reason: problem })
      : i18n.t('git:merge.done', { number, base: request.base }),
    problem
      ? { label: i18n.t(LABEL.openPr), onClick: () => runNext(projectPath, 'openPr') }
      : undefined,
    { tone: problem ? 'warning' : 'success' },
  )
}
