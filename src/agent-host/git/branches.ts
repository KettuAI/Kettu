// The local and remote-tracking branches and the remotes, as the branch pickers list them.

import { realpath } from 'node:fs/promises'
import type { GitRemote, RemoteBranchInfo, TagInfo } from '@shared/git'
import type { DetailedBranchInfo } from '@shared/git-switch'
import type { Platform } from '@shared/platform'
import { canonicalizePath, samePath } from '../paths'
import { expectOk, GIT_TIMEOUT_MS, type Exec, type ExecResult } from './exec'
import {
  parseConfigEntries,
  parseGithubRemote,
  parseGitlabRemote,
  type ParseGitlabRemoteOptions,
} from './parse'

const PLATFORM = process.platform as Platform
const HEADS = 'refs/heads/'
const REMOTES = 'refs/remotes/'
const TAGS = 'refs/tags/'
const REFLOG_LIMIT = 200
const CHECKOUT_REFLOG_RE = /^checkout: moving from (.+) to (.+)$/
const REFLOG_UNIX_RE = /@\{(\d+)\}$/

function git(exec: Exec, cwd: string, args: string[]): Promise<ExecResult> {
  return exec('git', args, { cwd, timeoutMs: GIT_TIMEOUT_MS })
}

/** Extracts all configured remotes and their first fetch URL from parsed git config entries. */
export function remotesFromConfigEntries(
  entries: readonly (readonly [string, string])[],
  gitlabOptions?: ParseGitlabRemoteOptions,
): GitRemote[] {
  const remotes = new Map<string, GitRemote>()
  for (const [key, url] of entries) {
    const name = /^remote\.(.+)\.url$/.exec(key)?.[1]
    // When a remote declares multiple URLs, git fetches from the first one by default.
    if (name !== undefined && !remotes.has(name)) {
      remotes.set(name, {
        name,
        url,
        github: parseGithubRemote(url),
        gitlab: parseGitlabRemote(url, gitlabOptions),
      })
    }
  }
  return [...remotes.values()]
}

/** Reads all configured remotes and their fetch URLs in config order. */
export async function readRemotes(
  exec: Exec,
  cwd: string,
  gitlabOptions?: ParseGitlabRemoteOptions,
): Promise<GitRemote[]> {
  const result = await git(exec, cwd, ['config', '-z', '--get-regexp', '^remote\\..+\\.url$'])
  // Exit code 1 means no matching entries exist.
  if (result.failure === null && result.code === 1) return []
  return remotesFromConfigEntries(
    parseConfigEntries(expectOk('git config', result).stdout),
    gitlabOptions,
  )
}

async function canonical(path: string): Promise<string> {
  try {
    return await canonicalizePath(path, PLATFORM, realpath)
  } catch {
    // A worktree whose folder is gone still holds its branch.
    return path
  }
}

function stripHeadsPrefix(ref: string): string {
  return ref.startsWith(HEADS) ? ref.slice(HEADS.length) : ref
}

/**
 * Parses `git log -g --date=unix --format=%gd%x00%gs` output into a map from branch name to
 * last-used Unix ms timestamp. Using `%gd` with `--date=unix` reads the actual reflog entry time
 * (when the checkout occurred) rather than the target commit's committer date. Entries within the
 * same second receive decreasing sub-second offsets so back-to-back checkouts preserve exact MRU
 * order.
 */
export function parseRecentBranchUsage(output: string): Map<string, number> {
  const usage = new Map<string, number>()
  const lines = output.split('\n').filter(Boolean)
  const total = Math.min(lines.length, REFLOG_LIMIT)
  for (let i = 0; i < total; i++) {
    const line = lines[i]!
    const sep = line.indexOf('\0')
    if (sep <= 0) continue
    const rawTime = line.slice(0, sep).trim()
    const timeMatch = REFLOG_UNIX_RE.exec(rawTime)
    const seconds = Number(timeMatch ? timeMatch[1] : rawTime)
    if (!Number.isFinite(seconds)) continue
    const match = CHECKOUT_REFLOG_RE.exec(line.slice(sep + 1).trim())
    if (!match) continue
    // total <= 200 -> sub-second tie-breaker <= 400 ms, never crossing a whole-second boundary.
    const baseMs = seconds * 1000 + (total - i) * 2
    const to = stripHeadsPrefix(match[2]!.trim())
    const from = stripHeadsPrefix(match[1]!.trim())
    if (to !== '' && !usage.has(to)) usage.set(to, baseMs)
    if (from !== '' && !usage.has(from)) usage.set(from, baseMs - 1)
  }
  return usage
}

/** Reads recent checkout timestamps from HEAD's reflog; returns empty on unborn or reflog-less repos. */
export async function readRecentBranchUsage(
  exec: Exec,
  root: string,
): Promise<Map<string, number>> {
  const result = await git(exec, root, [
    'log',
    '-g',
    '--date=unix',
    '--format=%gd%x00%gs',
    '-n',
    String(REFLOG_LIMIT),
    'HEAD',
  ])
  if (result.failure !== null || result.code !== 0) return new Map()
  return parseRecentBranchUsage(result.stdout)
}

/**
 * Returns local branch names whose tips are reachable from `targetRef` via a single read-only
 * `git for-each-ref --merged=<targetRef>` call. Returns an empty set when the target is missing.
 */
export async function readMergedBranches(
  exec: Exec,
  root: string,
  targetRef: string,
): Promise<Set<string>> {
  if (targetRef === '' || targetRef.startsWith('-')) return new Set()
  const result = await git(exec, root, [
    'for-each-ref',
    `--merged=${targetRef}`,
    '--format=%(refname)',
    HEADS,
  ])
  if (result.failure !== null || result.code !== 0) return new Set()
  const merged = new Set<string>()
  for (const line of result.stdout.split('\n')) {
    if (line.startsWith(HEADS)) merged.add(line.slice(HEADS.length))
  }
  return merged
}

export interface ReadBranchesOptions {
  /** Default branch name (e.g. `main`), excluded from being marked as merged. */
  defaultBranch?: string | null
  /** Ref to check `--merged` against (defaults to `refs/heads/<defaultBranch>` when present). */
  defaultBaseRef?: string | null
}

/**
 * The local branches, the most recently committed first, with an unborn current branch on top,
 * enriched with another worktree's path, merge state against the default branch, and recent
 * checkout timestamps from HEAD's reflog.
 * `root` is the repository root of the project, whose own checkout is not another worktree.
 */
export async function readBranches(
  exec: Exec,
  root: string,
  options?: ReadBranchesOptions,
): Promise<DetailedBranchInfo[]> {
  const [head, refs, recentUsage] = await Promise.all([
    git(exec, root, ['symbolic-ref', '--quiet', 'HEAD']),
    // Each record ends in NUL and newline: only the worktree's path, last, may hold a newline.
    git(exec, root, [
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname)%00%(objectname)%00%(committerdate:unix)%00%(worktreepath)%00',
      HEADS,
    ]),
    readRecentBranchUsage(exec, root),
  ])
  // Exit code 1 means HEAD is detached.
  const headRef =
    head.failure === null && head.code === 1 ? '' : expectOk('git symbolic-ref', head).stdout.trim()
  const current = headRef.startsWith(HEADS) ? headRef.slice(HEADS.length) : null
  const here = await canonical(root)

  const branches = await Promise.all(
    expectOk('git for-each-ref', refs)
      .stdout.split('\0\n')
      .filter((record) => record.startsWith(HEADS))
      .map(async (record): Promise<DetailedBranchInfo> => {
        const [refname = '', oid = '', time = '', path = ''] = record.split('\0')
        const name = refname.slice(HEADS.length)
        const seconds = time === '' ? Number.NaN : Number(time)
        const folder = path === '' ? null : await canonical(path)
        const lastUsedAt = recentUsage.get(name) ?? null
        return {
          name,
          oid: oid || null,
          committedAt: Number.isFinite(seconds) ? seconds * 1000 : null,
          current: name === current,
          worktree: folder !== null && !samePath(folder, here, PLATFORM) ? folder : null,
          ...(lastUsedAt !== null ? { lastUsedAt } : {}),
        }
      }),
  )

  const branchNames = new Set(branches.map((branch) => branch.name))
  const defaultBranch =
    options?.defaultBranch ??
    (branchNames.has('main') ? 'main' : branchNames.has('master') ? 'master' : null)
  const mergedTarget =
    options?.defaultBaseRef ??
    (defaultBranch && branchNames.has(defaultBranch) ? `${HEADS}${defaultBranch}` : null)

  if (mergedTarget !== null && branches.length > 0) {
    const merged = await readMergedBranches(exec, root, mergedTarget)
    for (const branch of branches) {
      if (branch.oid !== null && branch.name !== defaultBranch && merged.has(branch.name)) {
        branch.merged = true
      }
    }
  }

  if (current !== null && !branches.some((branch) => branch.name === current)) {
    branches.unshift({ name: current, oid: null, committedAt: null, current: true, worktree: null })
  }
  return branches
}

/** The remote-tracking branches, the most recently committed first, skipping `<remote>/HEAD`. */
export async function readRemoteBranches(exec: Exec, root: string): Promise<RemoteBranchInfo[]> {
  const refs = await git(exec, root, [
    'for-each-ref',
    '--sort=-committerdate',
    '--format=%(refname)%00%(objectname)%00%(committerdate:unix)%00%(symref)',
    REMOTES,
  ])
  return expectOk('git for-each-ref', refs)
    .stdout.split('\n')
    .flatMap((record): RemoteBranchInfo[] => {
      const [refname = '', oid = '', time = '', symref = ''] = record.split('\0')
      if (!refname.startsWith(REMOTES) || symref !== '') return []
      const seconds = time === '' ? Number.NaN : Number(time)
      return [
        {
          name: refname.slice(REMOTES.length),
          oid,
          committedAt: Number.isFinite(seconds) ? seconds * 1000 : null,
        },
      ]
    })
}

/** Lists repository tags newest-first, peeling annotated tags to their target commit OID. */
export async function readTags(exec: Exec, root: string): Promise<TagInfo[]> {
  const refs = await git(exec, root, [
    'for-each-ref',
    '--sort=-creatordate',
    '--format=%(refname)%00%(objectname)%00%(*objectname)%00%(creatordate:unix)',
    TAGS,
  ])
  return expectOk('git for-each-ref', refs)
    .stdout.split('\n')
    .flatMap((record): TagInfo[] => {
      const [refname = '', oid = '', peeled = '', time = ''] = record.split('\0')
      if (!refname.startsWith(TAGS)) return []
      const targetOid = (peeled || oid).trim()
      if (!targetOid) return []
      const seconds = time === '' ? Number.NaN : Number(time)
      return [
        {
          name: refname.slice(TAGS.length),
          oid: targetOid,
          createdAt: Number.isFinite(seconds) ? seconds * 1000 : null,
        },
      ]
    })
}
