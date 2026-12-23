// Commits that lose their last branch or checkout with a worktree. A ref of Kettu's own keeps each
// for a while. `refs/kettu/` is outside what branch lists show and what a push takes, `--all` and
// `--tags` included; only `push --mirror` takes it, as it does the stash.
//
//   git for-each-ref refs/kettu/removed
//   git branch <name> refs/kettu/removed/<entry>

import {
  SAVED_COMMITS_DAYS,
  type WorktreeCommit,
  type WorktreeSavedCommits,
  type WorktreeUnsavedCommits,
} from '@shared/git'
import { HostError } from '../errors'
import { commandFailureText, type ExecResult } from '../git/exec'

export const SAVED_COMMITS_REFS = 'refs/kettu/removed'
/** The newest commits are what a question can show. */
const LISTED_COMMITS = 20
const KEPT_MS = SAVED_COMMITS_DAYS * 24 * 60 * 60_000
const STAMP_RE = /^refs\/kettu\/removed\/(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z-/

type Git = (cwd: string, args: string[]) => Promise<ExecResult>

function out(label: string, result: ExecResult): string {
  if (result.failure !== null || result.code !== 0) {
    throw new HostError('git_error', commandFailureText(label, result))
  }
  return result.stdout
}

/** When the ref was made, from its name; null for one Kettu did not name. */
export function savedAt(ref: string): number | null {
  const [, year, month, day, hour, minute, second] = STAMP_RE.exec(ref) ?? []
  if (second === undefined) return null
  return Date.UTC(+year!, +month! - 1, +day!, +hour!, +minute!, +second)
}

function refName(branch: string, oid: string, at: number): string {
  const stamp = new Date(at)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z')
  const name = branch
    .replace(/[^A-Za-z0-9_]+/g, '-')
    .slice(0, 60)
    .replace(/^-+|-+$/g, '')
  return `${SAVED_COMMITS_REFS}/${stamp}-${name === '' ? '' : `${name}-`}${oid.slice(0, 12)}`
}

/** A commit a removal takes the last known way to away from. */
export interface LeavingCommit {
  oid: string
  /** What to call it, and with `goes` the branch that is deleted too. */
  branch: string
  goes: boolean
  /** Its changes are not in the base either, so the user is told where it is. */
  tell: boolean
}

export class SavedCommits {
  constructor(
    private readonly git: Git,
    private readonly now: () => number,
  ) {}

  /** The newest commits that lead to `oid` and to none of `known` nor a remote branch. */
  async list(repo: string, oid: string, known: readonly string[]): Promise<WorktreeCommit[]> {
    const text = out(
      'git log',
      await this.git(repo, [
        'log',
        '--no-show-signature',
        '-z',
        `--max-count=${LISTED_COMMITS}`,
        '--format=%H %s',
        oid,
        '--not',
        '--remotes',
        ...known,
      ]),
    )
    return text
      .split('\0')
      .filter((line) => line !== '')
      .map((line) => {
        const at = line.indexOf(' ')
        return { oid: line.slice(0, at), subject: line.slice(at + 1).trim() }
      })
  }

  /** The commits a detached checkout alone leads to; null when a branch has them all. */
  async loose(
    repo: string,
    oid: string,
    known: readonly string[],
  ): Promise<WorktreeUnsavedCommits | null> {
    const kept = ['--branches', ...known]
    const text = out(
      'git rev-list',
      await this.git(repo, ['rev-list', '--count', oid, '--not', '--remotes', ...kept]),
    )
    const count = Number(text.trim())
    return count > 0 ? { branch: null, count, commits: await this.list(repo, oid, kept) } : null
  }

  /** A local branch that leads to the commit. */
  async branchWith(repo: string, oid: string): Promise<string | null> {
    const format = ['--count=1', '--format=%(refname:short)', '--contains', oid, 'refs/heads']
    return out('git for-each-ref', await this.git(repo, ['for-each-ref', ...format])).trim() || null
  }

  /** How many commits lead to `oid` that no branch, tag or remote has, without `goes`. */
  private async unreachable(repo: string, oid: string, goes: string | null): Promise<number> {
    const text = out(
      'git rev-list',
      await this.git(repo, [
        'rev-list',
        '--count',
        oid,
        '--not',
        ...(goes === null ? [] : [`--exclude=${goes}`]),
        '--branches',
        '--tags',
        '--remotes',
      ]),
    )
    return Number(text.trim()) || 0
  }

  /** Gives each commit nothing else will lead to a ref, before what leads to it is deleted. */
  async keep(repo: string, leaving: readonly LeavingCommit[]): Promise<WorktreeSavedCommits[]> {
    const goes = leaving.find((commit) => commit.goes)?.branch ?? null
    const told: WorktreeSavedCommits[] = []
    const done = new Set<string>()
    for (const { oid, branch, tell } of leaving) {
      if (done.has(oid)) continue
      done.add(oid)
      const count = await this.unreachable(repo, oid, goes)
      if (count === 0) continue
      const at = this.now()
      const ref = refName(branch, oid, at)
      out(
        'git update-ref',
        await this.git(repo, ['update-ref', '-m', 'kettu: removed worktree', ref, oid]),
      )
      await this.dropOlder(repo, oid, ref)
      if (tell) told.push({ repo, ref, count, until: at + KEPT_MS })
    }
    return told
  }

  /** An attempt that failed before left the same commit under an older name. */
  private async dropOlder(repo: string, oid: string, ref: string): Promise<void> {
    for (const other of await this.refs(repo, ['--points-at', oid])) {
      if (other.ref !== ref && savedAt(other.ref) !== null) await this.drop(repo, other)
    }
  }

  /** Drops the refs older than they are kept. */
  async sweep(repo: string): Promise<void> {
    const oldest = this.now() - KEPT_MS
    for (const entry of await this.refs(repo, [])) {
      const at = savedAt(entry.ref)
      if (at !== null && at < oldest) await this.drop(repo, entry)
    }
  }

  private async drop(repo: string, entry: { ref: string; oid: string }): Promise<void> {
    await this.git(repo, ['update-ref', '-d', entry.ref, entry.oid])
  }

  private async refs(repo: string, filter: string[]): Promise<{ ref: string; oid: string }[]> {
    const text = out(
      'git for-each-ref',
      await this.git(repo, [
        'for-each-ref',
        '--format=%(objectname) %(refname)',
        ...filter,
        `${SAVED_COMMITS_REFS}/`,
      ]),
    )
    return text
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => {
        const at = line.indexOf(' ')
        return { oid: line.slice(0, at), ref: line.slice(at + 1).trim() }
      })
  }
}
