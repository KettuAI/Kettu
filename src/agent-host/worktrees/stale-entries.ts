// Dropping git's entries of worktrees whose folders are gone, and what git says of the ones it could
// not drop.

import { HostError } from '../errors'
import { commandFailureText, type ExecResult } from '../git/exec'

export interface ListedWorktree {
  path: string
  head: string | null
  branch: string | null
  bare: boolean
  detached: boolean
  prunable: boolean
}

export function gitError(label: string, result: ExecResult): HostError {
  return new HostError('git_error', commandFailureText(label, result))
}

export function ok(result: ExecResult): boolean {
  return result.failure === null && result.code === 0
}

/** What it needs of git, in the repository whose entries go. */
interface Entries {
  prune(): Promise<ExecResult>
  remove(entry: ListedWorktree): Promise<ExecResult>
  list(): Promise<ListedWorktree[]>
  log(message: string): void
}

/**
 * Drops `going`, in one go when these are `all` the stale entries. Throws what git says when one
 * the caller `asked` for stays; the others have nothing to do with what it does, so they are logged.
 */
export async function dropEntries(
  going: readonly ListedWorktree[],
  all: boolean,
  asked: (entry: ListedWorktree) => boolean,
  git: Entries,
): Promise<void> {
  const failures: { entry: ListedWorktree; error: HostError }[] = []
  if (all) {
    const result = await git.prune()
    const error = gitError('git worktree prune', result)
    // Git ends well here even when it could not drop an entry, so what is left tells.
    const left = ok(result) && result.stderr.trim() === '' ? [] : await git.list()
    for (const entry of going) {
      if (left.some((item) => item.path === entry.path)) failures.push({ entry, error })
    }
    if (!ok(result) && failures.length === 0) git.log(error.message)
  } else {
    for (const entry of going) {
      const result = await git.remove(entry)
      if (!ok(result)) failures.push({ entry, error: gitError('git worktree remove', result) })
    }
  }
  for (const { entry, error } of failures) {
    if (!asked(entry)) git.log(`Could not drop the worktree entry ${entry.path}: ${error.message}`)
  }
  const own = failures.find(({ entry }) => asked(entry))
  if (own) throw own.error
}
