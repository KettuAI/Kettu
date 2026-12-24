// What a finished git write says in its toast, and the next step it offers. Pure, so the wording
// rules are tested on their own; `steps.ts` shows them.

import type { GitStatus } from '@shared/git'
import type { ToastTone } from '@renderer/components/ui/toast'
import type { GitOperationRequest } from '@renderer/stores/git'
import { failureOf, lastLine, type FailureKind } from './sync'

/** The action a result's toast carries. */
export type NextStep =
  'pull' | 'push' | 'pushBranchOnly' | 'createPr' | 'openPr' | 'pullAndRetry' | 'showLog'

/** A git write as the failure sentences name it, a key under `failure.operation`. */
export type OperationName =
  | 'fetch'
  | 'pull'
  | 'push'
  | 'publish'
  | 'switch'
  | 'commit'
  | 'amend'
  | 'init'
  | 'discard'
  | 'stash'
  | 'stashApply'
  | 'stashPop'
  | 'stashDrop'

export type ResultKey =
  | 'result.fetched'
  | 'result.fetchedNew'
  | 'result.fetchedNothing'
  | 'result.pulled'
  | 'result.pulledNothing'
  | 'result.pushed'
  | 'result.pushedBranch'
  | 'result.pushedWithTags'
  | 'result.published'
  | 'result.publishedWithTags'
  | 'result.publishedRepo'
  | 'result.created'
  | 'result.switched'
  | 'result.committed'
  | 'result.committedDetached'
  | 'result.amended'
  | 'result.amendedDetached'
  | 'result.initialized'
  | 'result.discardedOne'
  | 'result.discarded'
  | 'result.stashed'
  | 'result.stashedMany'
  | 'result.stashApplied'
  | 'result.stashPopped'
  | 'result.stashDropped'
  | 'result.pushRejected'
  | `failure.${FailureKind}`

export interface ResultNote {
  /** A key in the `git` namespace, with its values. */
  key: ResultKey
  values: Record<string, string | number>
  /** The write a failure sentence names. */
  operation?: OperationName
  tone: ToastTone
  next: NextStep | null
}

/** The upstream's branch without its remote, as "main" for "origin/main". */
function upstreamBranch(status: GitStatus): string | null {
  const { upstream, remote } = status
  if (!upstream) return null
  const prefix = remote ? `${remote.name}/` : ''
  return prefix && upstream.name.startsWith(prefix)
    ? upstream.name.slice(prefix.length)
    : upstream.name
}

/** Whether a pull request is the step after a push: a GitHub branch other than the default. */
export function offersPullRequest(status: GitStatus, hasPr: boolean): boolean {
  return (
    !hasPr &&
    !!status.remote?.github &&
    status.head.oid !== null &&
    status.head.branch !== null &&
    status.head.branch !== status.defaultBranch
  )
}

export function successNote(
  request: GitOperationRequest,
  before: GitStatus,
  after: GitStatus,
  hasPr: boolean,
): ResultNote {
  const branch = after.head.branch ?? ''
  const remote = after.remote?.name ?? ''
  const prNext = offersPullRequest(after, hasPr) ? 'createPr' : null
  switch (request.kind) {
    case 'fetch': {
      const name = upstreamBranch(after)
      const behind = after.upstream?.behind ?? 0
      if (name && behind > 0) {
        return note('result.fetchedNew', { count: behind, branch: name }, 'info', 'pull')
      }
      // Off the default branch, what matters next is what landed there.
      const { base, defaultBranch } = after
      if (base && defaultBranch) {
        const count = base.behind - (before.base?.behind ?? 0)
        return count > 0
          ? note('result.fetchedNew', { count, branch: defaultBranch }, 'info')
          : note('result.fetchedNothing', { branch: defaultBranch }, 'info')
      }
      return name
        ? note('result.fetchedNothing', { branch: name }, 'info')
        : note('result.fetched', { remote }, 'info')
    }
    case 'pull':
      // A pull with nothing new leaves HEAD where it was.
      if (after.head.oid === before.head.oid) {
        return note('result.pulledNothing', { branch: upstreamBranch(after) ?? branch }, 'info')
      }
      return note('result.pulled', { count: Math.max(1, before.upstream?.behind ?? 1) }, 'success')
    case 'push': {
      const tagCount = request.tags?.length ?? 0
      if (tagCount > 0) {
        return note(
          'result.pushedWithTags',
          { branch, count: tagCount, remote: request.remote },
          'success',
          prNext,
        )
      }
      const count = before.upstream?.ahead ?? 0
      return count > 0
        ? note('result.pushed', { count, remote: request.remote }, 'success', prNext)
        : note('result.pushedBranch', { branch, remote: request.remote }, 'success', prNext)
    }
    case 'publishBranch': {
      const tagCount = request.tags?.length ?? 0
      if (tagCount > 0) {
        return note(
          'result.publishedWithTags',
          { branch, count: tagCount, remote: request.remote },
          'success',
          prNext,
        )
      }
      return note('result.published', { branch, remote: request.remote }, 'success', prNext)
    }
    case 'publishRepo':
      return note('result.publishedRepo', { name: request.name }, 'success')
    case 'switch':
      return note(
        request.create ? 'result.created' : 'result.switched',
        { branch: request.branch },
        'success',
      )
    case 'commit': {
      const next = after.push?.kind === 'remote' || after.push?.kind === 'noRemote' ? 'push' : null
      const count = request.paths.length
      return after.head.branch === null
        ? note('result.committedDetached', { count }, 'success', null)
        : note('result.committed', { count, branch }, 'success', next)
    }
    case 'amend': {
      const next = after.push?.kind === 'remote' || after.push?.kind === 'noRemote' ? 'push' : null
      const count = request.paths.length
      return after.head.branch === null
        ? note('result.amendedDetached', { count }, 'success', null)
        : note('result.amended', { count, branch }, 'success', next)
    }
    case 'init':
      return note('result.initialized', { name: fileName(after.projectPath) }, 'success')
    case 'discard': {
      const paths = [...new Set(request.entries?.map((entry) => entry.path) ?? request.paths ?? [])]
      return paths.length === 1
        ? note('result.discardedOne', { name: fileName(paths[0]!) }, 'success')
        : note('result.discarded', { count: paths.length }, 'success')
    }
    case 'stashPush': {
      const count = request.fileCount ?? request.paths?.length ?? 0
      if (count > 0) return note('result.stashedMany', { count }, 'success')
      return note('result.stashed', {}, 'success')
    }
    case 'stashApply':
      return note('result.stashApplied', { ref: request.ref }, 'success')
    case 'stashPop':
      return note('result.stashPopped', { ref: request.ref }, 'success')
    case 'stashDrop':
      return note('result.stashDropped', { ref: request.ref }, 'success')
  }
}

/** The name a failure sentence gives each kind of write. */
export const OPERATION: Record<GitOperationRequest['kind'], OperationName> = {
  fetch: 'fetch',
  pull: 'pull',
  push: 'push',
  publishBranch: 'publish',
  publishRepo: 'publish',
  switch: 'switch',
  commit: 'commit',
  amend: 'amend',
  init: 'init',
  discard: 'discard',
  stashPush: 'stash',
  stashApply: 'stashApply',
  stashPop: 'stashPop',
  stashDrop: 'stashDrop',
}

export function failureNote(request: GitOperationRequest, log: string, busy: boolean): ResultNote {
  if (busy) return note('failure.busy', {}, 'warning')
  const kind = failureOf(log)
  if (
    kind === 'atomicUnsupported' &&
    (request.kind === 'push' || request.kind === 'publishBranch') &&
    (request.tags?.length ?? 0) > 0
  ) {
    return {
      ...note('failure.atomicUnsupported', { detail: lastLine(log) }, 'warning', 'pushBranchOnly'),
      operation: OPERATION[request.kind],
    }
  }
  if (request.kind === 'push' && kind === 'rejected') {
    return note('result.pushRejected', { remote: request.remote }, 'warning', 'pullAndRetry')
  }
  return {
    ...note(`failure.${kind}`, { detail: lastLine(log) }, 'warning', log ? 'showLog' : null),
    operation: OPERATION[request.kind],
  }
}

function note(
  key: ResultKey,
  values: Record<string, string | number>,
  tone: ToastTone,
  next: NextStep | null = null,
): ResultNote {
  return { key, values, tone, next }
}

function fileName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}
