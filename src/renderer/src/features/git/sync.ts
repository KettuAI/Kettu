// What the branch popover's Pull and Push buttons offer for a repository's state, and how a
// failed operation is said in the user's terms. Pure, so the rules are tested on their own.

import { pullRequestTargetOf, type GitStatus, type GitTools, type PushTarget } from '@shared/git'
import { hostPath } from '@renderer/lib/host-paths'
import type { FailedOperation, GitOperationRequest } from '@renderer/stores/git'

export type OperationKind = 'fetch' | 'pull' | 'push' | 'publishBranch' | 'publishRepo'

/** Why a button cannot run; also the hint under the buttons when it needs words. */
export type SyncReason =
  | 'noBranch'
  | 'operation'
  | 'noRemote'
  | 'noUpstream'
  | 'nothingToPush'
  | 'diverged'
  | 'ghMissing'
  | 'ghSignedOut'
  | 'unknownRemote'
  | 'localUpstream'
  | 'otherName'

export interface SyncButton {
  kind: OperationKind
  count: number
  enabled: boolean
  /** The next step, which takes the default look. */
  next: boolean
  reason: SyncReason | null
}

export type SyncHint =
  | 'noBranch'
  | 'operation'
  | 'publishRepo'
  | 'publishBranch'
  | 'diverged'
  | 'upToDate'
  | 'ghMissing'
  | 'ghSignedOut'
  | 'unknownRemote'
  | 'localUpstream'
  | 'otherName'

export interface SyncPlan {
  pull: SyncButton
  push: SyncButton
  hint: SyncHint | null
}

export type SyncStep = 'conflicts' | 'merge' | 'rebase' | 'cherryPick' | 'revert'

/** What has to end before a pull or a push: the conflicts first, then the operation itself. */
export function stepOf(status: GitStatus): SyncStep {
  if (status.changes.conflicted > 0) return 'conflicts'
  switch (status.operation?.kind) {
    case 'merge':
      return 'merge'
    case 'rebase':
      return 'rebase'
    case 'cherry-pick':
      return 'cherryPick'
    case 'revert':
      return 'revert'
    default:
      return 'conflicts'
  }
}

const off = (kind: OperationKind, reason: SyncReason, count = 0): SyncButton => ({
  kind,
  count,
  enabled: false,
  next: false,
  reason,
})
const on = (kind: OperationKind, count: number): SyncButton => ({
  kind,
  count,
  enabled: true,
  next: true,
  reason: null,
})

/**
 * Pull, by the upstream alone: a fast-forward when the branch is only behind. It stays on with
 * nothing known to pull, since a pull fetches first and may find more than the last fetch did.
 */
function pullButton(upstream: GitStatus['upstream']): SyncButton {
  if (!upstream) return off('pull', 'noUpstream')
  if (upstream.ahead > 0 && upstream.behind > 0) return off('pull', 'diverged', upstream.behind)
  if (upstream.behind === 0) return { ...on('pull', 0), next: false }
  return on('pull', upstream.behind)
}

/** The Pull and Push buttons for a repository, as the branch popover's table says. */
export function planSync(status: GitStatus, gh: GitTools['gh']['state'] | null): SyncPlan {
  const { head, upstream, operation, changes, push } = status
  // Before the detached head, which a rebase leaves until it is finished.
  if (operation || changes.conflicted > 0) {
    return { pull: off('pull', 'operation'), push: off('push', 'operation'), hint: 'operation' }
  }
  if (head.detached || head.branch === null || head.oid === null || push === null) {
    return { pull: off('pull', 'noBranch'), push: off('push', 'noBranch'), hint: 'noBranch' }
  }
  if (push.kind === 'noRemote') {
    if (gh !== 'ready') {
      const reason = gh === 'signed-out' ? 'ghSignedOut' : 'ghMissing'
      return { pull: off('pull', 'noRemote'), push: off('publishRepo', reason), hint: reason }
    }
    return { pull: off('pull', 'noRemote'), push: on('publishRepo', 0), hint: 'publishRepo' }
  }
  const pull = pullButton(upstream)
  if (push.kind !== 'remote') return { pull, push: off('push', push.kind), hint: push.kind }
  if (push.setUpstream) {
    return { pull, push: on('publishBranch', status.commits.length), hint: 'publishBranch' }
  }
  if (!upstream || upstream.name !== `${push.remote}/${push.branch}`) {
    // A push past the upstream, to a fork: nothing tells how far ahead it is.
    return { pull, push: { ...on('push', 0), next: false }, hint: null }
  }
  const { ahead, behind } = upstream
  if (ahead > 0 && behind > 0) {
    return { pull, push: off('push', 'diverged', ahead), hint: 'diverged' }
  }
  if (behind > 0) return { pull, push: off('push', 'nothingToPush'), hint: null }
  if (ahead > 0) return { pull, push: on('push', ahead), hint: null }
  return { pull, push: off('push', 'nothingToPush'), hint: 'upToDate' }
}

type RemoteTarget = Extract<PushTarget, { kind: 'remote' }>

/** Where a push or a branch publish goes, when it goes anywhere. */
export function pushTargetOf(status: GitStatus): RemoteTarget | null {
  return status.push?.kind === 'remote' ? status.push : null
}

/** Push, or publish to where push goes when the branch has no upstream yet. */
export function pushRequest(status: GitStatus): GitOperationRequest | null {
  const target = pushTargetOf(status)
  if (!target) return null
  return target.setUpstream
    ? { kind: 'publishBranch', remote: target.remote }
    : { kind: 'push', remote: target.remote, branch: target.branch }
}

/** A push or publish that would land straight on the default branch, which asks first. */
export function pushesToDefault(status: GitStatus, kind: OperationKind): boolean {
  const target = pushTargetOf(status)
  return (
    (kind === 'push' || kind === 'publishBranch') &&
    target !== null &&
    status.defaultBranch !== null &&
    target.branch === status.defaultBranch
  )
}

/** The git command a button runs, for its tooltip: the same refspec the host pushes. */
export function commandOf(status: GitStatus, kind: OperationKind): string {
  switch (kind) {
    case 'fetch':
      return 'git fetch --prune'
    case 'pull':
      return 'git pull --ff-only'
    case 'push':
    case 'publishBranch': {
      const target = pushTargetOf(status)
      if (!target) return 'git push'
      const flag = target.setUpstream ? '--set-upstream ' : ''
      return `git push ${flag}${target.remote} ${status.head.branch}:${target.branch}`
    }
    case 'publishRepo':
      return 'gh repo create --source . --push'
  }
}

/**
 * The pull request's head as gh and GitHub name it, `owner:branch` from a fork, or null when the
 * branch is not on GitHub yet or is the base itself.
 */
export function pullRequestHead(status: GitStatus): string | null {
  const push = pushTargetOf(status)
  const target = pullRequestTargetOf(status)
  if (!push || push.setUpstream || !target) return null
  if (!target.crossRepository && target.branch === status.defaultBranch) return null
  return target.head
}

export type FailureKind =
  | 'atomicUnsupported'
  | 'rejected'
  | 'notFastForward'
  | 'auth'
  | 'network'
  | 'localChanges'
  | 'remoteMissing'
  | 'nameTaken'
  | 'timeout'
  | 'busy'
  | 'other'

const FAILURES: [FailureKind, RegExp][] = [
  ['timeout', /timed out after/i],
  [
    'atomicUnsupported',
    /(?:receiving end|remote|server)?\s*does not support (?:--)?atomic(?:\s+push)?|atomic(?:\s+push)?\s+(?:is\s+)?not supported/i,
  ],
  [
    'rejected',
    /\[rejected\]|\[remote rejected\]|non-fast-forward|fetch first|updates were rejected/i,
  ],
  ['notFastForward', /not possible to fast-forward|diverging branches|have diverged/i],
  [
    'localChanges',
    /would be overwritten by (?:merge|checkout|switch)|commit your changes or stash them|untracked working tree files would be overwritten|cannot pull with rebase: (?:you have unstaged changes|your index contains uncommitted changes)/i,
  ],
  [
    'auth',
    /authentication failed|permission denied|could not read username|terminal prompts disabled|could not read from remote repository|403/i,
  ],
  [
    'network',
    /could not resolve host|unable to access|connection (timed out|refused)|network is unreachable/i,
  ],
  ['remoteMissing', /does not appear to be a git repository|repository not found/i],
  ['nameTaken', /name already exists/i],
]

/** What a failed operation's log says, in one of the words the popover has a sentence for. */
export function failureOf(log: string): FailureKind {
  for (const [kind, pattern] of FAILURES) if (pattern.test(log)) return kind
  return 'other'
}

/**
 * Whether the remote refused a push because it has commits the branch does not. One that a hook or
 * a rule of the remote turned down reads as rejected too, but a rebase would not get it through.
 */
export function refusedForNewCommits(log: string): boolean {
  return failureOf(log) === 'rejected' && !/\[remote rejected\]/i.test(log)
}

/**
 * Whether the remote refused the last push for having newer commits, and the branch has not moved
 * since.
 */
export function pushRefused(status: GitStatus, failed: FailedOperation | null): boolean {
  return (
    failed?.kind === 'push' &&
    !failed.busy &&
    failed.head === status.head.oid &&
    !status.operation &&
    status.changes.conflicted === 0 &&
    refusedForNewCommits(failed.log)
  )
}

/** The log's last meaningful line, for a failure with no sentence of its own. */
export function lastLine(log: string): string {
  const lines = log
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  return lines.find((line) => /^(fatal|error):/i.test(line)) ?? lines.at(-1) ?? ''
}

/**
 * The first sentence that says why a command failed: git's `fatal:` or `error:` line, else the
 * first line that is neither a warning gh prints before it starts nor only a link.
 */
export function failureSentence(log: string): string {
  const lines = log
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  const said = lines.filter(
    (line) => !/^(?:warning|hint):/i.test(line) && !/^\S+:\/\/\S+$/.test(line),
  )
  return said.find((line) => /^(fatal|error):/i.test(line)) ?? said[0] ?? lines[0] ?? ''
}

const MAX_FAILURE_LINKS = 3

/** The https links a failure names, each once and without any that carries a sign-in. */
export function failureLinks(log: string): string[] {
  const links = new Set<string>()
  for (const [match] of log.matchAll(/https:\/\/[^\s<>"'`]+/g)) {
    const url = URL.parse(match.replace(/[.,;:!?)\]}]+$/, ''))
    if (url?.protocol === 'https:' && !url.username && !url.password) links.add(url.href)
  }
  return [...links].slice(0, MAX_FAILURE_LINKS)
}

/**
 * A repository path as the Files pane names it, relative to the project, or null when the file
 * lies outside the project folder (a project can be a folder inside its repository). Another
 * host answers with its own root, so the project's path is compared as that host writes it.
 */
export function projectRelative(root: string, projectPath: string, path: string): string | null {
  const windows = root.includes('\\') || projectPath.includes('\\')
  const norm = (p: string): string => {
    const slashed = p.replace(/\\/g, '/').replace(/\/+$/, '')
    return windows ? slashed.toLowerCase() : slashed
  }
  const rootKey = norm(root)
  const projectKey = norm(hostPath(projectPath))
  if (projectKey === rootKey) return path
  if (!projectKey.startsWith(rootKey + '/')) return null
  const prefix = projectKey.slice(rootKey.length + 1) + '/'
  const key = windows ? path.toLowerCase() : path
  return key.startsWith(prefix) ? path.slice(prefix.length) : null
}

export const PUSH_LABEL = {
  push: 'sync.push',
  publishBranch: 'tree.publish',
  publishRepo: 'sync.publishRepo',
} as const

/** Extracts conflicting file paths listed by git when checkout or merge stops on local changes. */
export function parseConflictFiles(log: string): string[] {
  const files: string[] = []
  const seen = new Set<string>()
  let collecting = false
  for (const rawLine of log.split('\n')) {
    const trimmed = rawLine.trim()
    if (/would be overwritten by (?:merge|checkout|switch):/i.test(trimmed)) {
      collecting = true
      continue
    }
    if (!collecting) continue
    if (
      trimmed === '' ||
      /^(?:please\b|aborting\b|error:|fatal:|hint:)/i.test(trimmed) ||
      !/^\s+/.test(rawLine)
    ) {
      collecting = false
      continue
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      files.push(trimmed)
    }
  }
  return files
}

/** The operations that push a branch. */
export const PUSHING = new Set<string>(['push', 'publishBranch', 'publishRepo'])
