// The git a task needs beyond worktrees: whether a folder is a repository, its commit, what is not
// committed, and merging a parallel branch into the folder where its steps join.

import { copyFile, mkdtemp, rm, stat, utimes } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  commandFailureText,
  failureText,
  GIT_TIMEOUT_MS,
  type Exec,
  type ExecResult,
} from '../git/exec'
import { identityArgs } from '../git/identity'

const MERGE_TIMEOUT_MS = 120_000
const SNAPSHOT_TIMEOUT_MS = 120_000
const MAX_LISTED = 50

export interface MergeResult {
  merged: boolean
  /** The files in conflict, left for the step's agent to resolve. */
  conflicts: string[]
  /** Why git could not merge at all; null when it merged or stopped on conflicts. */
  error: string | null
}

export interface GitCallOptions {
  signal?: AbortSignal
}

export interface TaskGit {
  /** The folder is inside a Git work tree. */
  isRepo(cwd: string): Promise<boolean>
  /** The commit checked out, or null when there is none. */
  head(cwd: string): Promise<string | null>
  /** Changed, staged and untracked paths, at most 50. */
  uncommitted(cwd: string, options?: GitCallOptions): Promise<string[]>
  /** A merge stopped on conflicts waits to be committed. */
  merging(cwd: string, options?: GitCallOptions): Promise<boolean>
  /** The paths in conflict now. */
  conflicts(cwd: string, options?: GitCallOptions): Promise<string[]>
  /** Merges `branch` into what `cwd` has checked out, as its own commit. */
  merge(
    cwd: string,
    branch: string,
    message: string,
    options?: GitCallOptions,
  ): Promise<MergeResult>
  /** Gives up an unfinished merge, which leaves the files as they were before it. */
  abortMerge(cwd: string): Promise<void>
  /** Whether `branch` is already part of what `cwd` has checked out. */
  contains(cwd: string, branch: string, options?: GitCallOptions): Promise<boolean>
  /**
   * Records the files in `cwd` as they are now, committed or not, as a Git tree and returns its id.
   * Ignored files are left out, and neither the index nor any branch changes.
   */
  snapshot(cwd: string, options?: GitCallOptions): Promise<string>
  /** Every file in `cwd` that differs from an earlier `snapshot` of it, relative to `cwd`. */
  changedSince(cwd: string, tree: string, options?: GitCallOptions): Promise<string[]>
}

function ok(result: ExecResult): boolean {
  return result.failure === null && result.code === 0
}

export function createTaskGit(exec: Exec): TaskGit {
  const git = (cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS, signal?: AbortSignal) =>
    exec('git', args, { cwd, timeoutMs, ...(signal ? { signal } : {}) })

  const conflicts = async (cwd: string, options?: GitCallOptions): Promise<string[]> => {
    const result = await git(
      cwd,
      ['diff', '--name-only', '--diff-filter=U', '-z'],
      GIT_TIMEOUT_MS,
      options?.signal,
    )
    if (!ok(result)) return []
    return result.stdout.split('\0').filter(Boolean).slice(0, MAX_LISTED)
  }

  const snapshot = async (cwd: string, options?: GitCallOptions): Promise<string> => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-index-'))
    try {
      const index = path.join(dir, 'index')
      const run = async (args: string[], env?: NodeJS.ProcessEnv): Promise<string> => {
        const result = await exec('git', args, {
          cwd,
          timeoutMs: SNAPSHOT_TIMEOUT_MS,
          ...(env ? { env } : {}),
          ...(options?.signal ? { signal: options.signal } : {}),
        })
        if (!ok(result)) throw new Error(commandFailureText(`git ${args[0]}`, result))
        return result.stdout.replace(/\r?\n$/, '')
      }
      // A copy of the real index keeps what Git knows of unchanged files, so it need not read them.
      const own = path.resolve(cwd, await run(['rev-parse', '--git-path', 'index']))
      try {
        const { atime, mtime } = await stat(own)
        await copyFile(own, index)
        // Git reads a file again when it changed as late as the index did, so the copy keeps its time.
        await utimes(index, atime, mtime)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      const env = { GIT_INDEX_FILE: index }
      await run(['-c', 'core.safecrlf=false', 'add', '-A', '--', '.'], env)
      return await run(['write-tree'], env)
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }

  return {
    snapshot,
    async changedSince(cwd, tree, options) {
      const now = await snapshot(cwd, options)
      if (now === tree) return []
      const result = await git(
        cwd,
        ['diff-tree', '-r', '--no-renames', '--name-only', '--relative', '-z', tree, now],
        SNAPSHOT_TIMEOUT_MS,
        options?.signal,
      )
      if (!ok(result)) throw new Error(commandFailureText('git diff-tree', result))
      return result.stdout.split('\0').filter(Boolean)
    },
    async isRepo(cwd) {
      const result = await git(cwd, ['rev-parse', '--is-inside-work-tree'])
      return ok(result) && result.stdout.trim() === 'true'
    },
    async head(cwd) {
      const result = await git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'])
      return ok(result) ? result.stdout.trim() || null : null
    },
    async uncommitted(cwd, options) {
      const result = await git(
        cwd,
        ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
        GIT_TIMEOUT_MS,
        options?.signal,
      )
      if (!ok(result)) throw new Error(commandFailureText('git status', result))
      const fields = result.stdout.split('\0')
      const paths: string[] = []
      for (let i = 0; i < fields.length && paths.length < MAX_LISTED; i++) {
        const field = fields[i]!
        if (field.length <= 3) continue
        paths.push(field.slice(3))
        // In `--porcelain=v1 -z`, rename (`R`) and copy (`C`) records are followed by a
        // separate NUL-delimited original source path without an `XY ` status prefix.
        if (field[0] === 'R' || field[0] === 'C' || field[1] === 'R' || field[1] === 'C') {
          i++
        }
      }
      return paths
    },
    async merging(cwd, options) {
      const result = await git(
        cwd,
        ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'],
        GIT_TIMEOUT_MS,
        options?.signal,
      )
      return ok(result)
    },
    conflicts,
    async merge(cwd, branch, message, options) {
      // Only branches Kettu named reach here, and none of them starts with a dash.
      const signal = options?.signal
      const identity = await identityArgs(exec, cwd, {
        timeoutMs: GIT_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
      })
      const result = await git(
        cwd,
        [...identity, 'merge', '--no-ff', '--no-edit', '-m', message, branch],
        MERGE_TIMEOUT_MS,
        signal,
      )
      if (ok(result)) return { merged: true, conflicts: [], error: null }
      if (signal?.aborted) {
        return { merged: false, conflicts: [], error: failureText(result) }
      }
      const found = await conflicts(cwd, options)
      if (found.length > 0) return { merged: false, conflicts: found, error: null }
      return { merged: false, conflicts: [], error: failureText(result) }
    },
    async abortMerge(cwd) {
      const result = await git(cwd, ['merge', '--abort'])
      if (!ok(result)) throw new Error(commandFailureText('git merge --abort', result))
    },
    async contains(cwd, branch, options) {
      const result = await git(
        cwd,
        ['merge-base', '--is-ancestor', branch, 'HEAD'],
        GIT_TIMEOUT_MS,
        options?.signal,
      )
      return ok(result)
    },
  }
}
