// Read-only paginated repository branch graph reader.

import {
  GIT_GRAPH_DEFAULT_LIMIT,
  GIT_GRAPH_MAX_LIMIT,
  GIT_GRAPH_MAX_SKIP,
  isValidGraphRef,
  type BranchGraphCommit,
  type BranchGraphPage,
  type BranchGraphRef,
} from '@shared/git'
import { expectOk, GIT_TIMEOUT_MS, type Exec, type ExecResult } from './exec'
import { parseBranchGraphLog, parseBranchGraphRefs, parseOidLines } from './parse'

const HEADS_PREFIX = 'refs/heads/'
const NO_COMMITS_RE =
  /does not have any commits yet|bad default revision 'HEAD'|unknown revision|bad revision|ambiguous argument/i
// Covers the maximum paginatable depth so remote reachability stays exact across every page.
const LOCAL_ONLY_MAX_COUNT = GIT_GRAPH_MAX_SKIP + GIT_GRAPH_MAX_LIMIT + 1

export interface BranchGraphOptions {
  limit?: number
  skip?: number
  /** Only the first-parent commits of HEAD, instead of every branch and tag. */
  head?: boolean
  /** Canonical ref (`refs/heads/*`, `refs/remotes/*`, `refs/tags/*`) to scope history to. */
  ref?: string | null
  /** Include per-commit line insertions and deletions against the first parent. */
  stats?: boolean
}

/** Snapshot of HEAD, refs, and remote reachability reused across pages in the same refs epoch. */
export interface BranchGraphRefsSnapshot {
  headOid: string | null
  currentBranch: string | null
  detached: boolean
  refsByOid: ReadonlyMap<string, BranchGraphRef[]>
  remotes: readonly string[]
  /**
   * Commit OIDs not reachable from any remote-tracking ref (`refs/remotes/*`), or null when the
   * repository has no remote-tracking refs at all (every commit is local-only).
   */
  localOnlyOids: ReadonlySet<string> | null
}

function git(exec: Exec, cwd: string, args: readonly string[]): Promise<ExecResult> {
  return exec('git', args, { cwd, timeoutMs: GIT_TIMEOUT_MS })
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

/** Normalizes pagination options so semantically identical requests produce the same cache key. */
export function normalizeBranchGraphOptions(options: BranchGraphOptions = {}): {
  limit: number
  skip: number
  head: boolean
  ref: string | null
  stats: boolean
} {
  let ref: string | null = null
  if (options.ref !== undefined && options.ref !== null) {
    if (!isValidGraphRef(options.ref)) {
      throw new Error(`Invalid git graph ref: ${options.ref}`)
    }
    ref = options.ref
  }
  return {
    limit: clampInt(options.limit ?? GIT_GRAPH_DEFAULT_LIMIT, 1, GIT_GRAPH_MAX_LIMIT),
    skip: clampInt(options.skip ?? 0, 0, GIT_GRAPH_MAX_SKIP),
    head: ref !== null ? false : options.head === true,
    ref,
    stats: options.stats === true,
  }
}

function hasAnyRemoteRef(refsByOid: ReadonlyMap<string, BranchGraphRef[]>): boolean {
  for (const refs of refsByOid.values()) {
    for (const ref of refs) {
      if (ref.kind === 'remote') return true
    }
  }
  return false
}

/** Reads HEAD, symbolic branch state, remotes, refs, and which commits exist only locally. */
export async function readBranchGraphRefs(
  exec: Exec,
  root: string,
): Promise<BranchGraphRefsSnapshot> {
  const [headRev, symbolicHead, rawRefs, rawRemotes] = await Promise.all([
    git(exec, root, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    git(exec, root, ['symbolic-ref', '--quiet', 'HEAD']),
    git(exec, root, [
      'for-each-ref',
      '--format=%(refname)%00%(objectname)%00%(*objectname)%00%(symref)%00%(upstream)%00%(upstream:trackshort)%00',
      'refs/heads',
      'refs/remotes',
      'refs/tags',
    ]),
    git(exec, root, ['remote']),
  ])

  // Exit code 1 means unborn HEAD (no commits yet); any other failure surfaces normally.
  const headOid =
    headRev.failure === null && headRev.code === 1
      ? null
      : expectOk('git rev-parse', headRev).stdout.trim() || null

  // Exit code 1 means detached HEAD.
  const symbolicRef =
    symbolicHead.failure === null && symbolicHead.code === 1
      ? ''
      : expectOk('git symbolic-ref', symbolicHead).stdout.trim()
  const currentBranch = symbolicRef.startsWith(HEADS_PREFIX)
    ? symbolicRef.slice(HEADS_PREFIX.length)
    : null
  const detached = headOid !== null && currentBranch === null

  const remotes = expectOk('git remote', rawRemotes)
    .stdout.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)

  const refsByOid = parseBranchGraphRefs(
    expectOk('git for-each-ref', rawRefs).stdout,
    currentBranch,
    detached ? headOid : null,
    remotes,
  )

  let localOnlyOids: Set<string> | null = null
  if (hasAnyRemoteRef(refsByOid)) {
    const revListArgs = ['rev-list', `--max-count=${LOCAL_ONLY_MAX_COUNT}`, '--branches', '--tags']
    if (headOid !== null) revListArgs.push('HEAD')
    revListArgs.push('--not', '--remotes')
    const localOnly = await git(exec, root, revListArgs)
    localOnlyOids = new Set(parseOidLines(expectOk('git rev-list', localOnly).stdout))
  }

  return { headOid, currentBranch, detached, refsByOid, remotes, localOnlyOids }
}

/**
 * Reads one page of commits across local branches, remote-tracking branches, tags, and HEAD in
 * topological order (or HEAD's first-parent history when `head` is true), along with each
 * commit's refs, whether a remote has it, and whether older commits remain.
 */
export async function readBranchGraph(
  exec: Exec,
  root: string,
  options: BranchGraphOptions = {},
  refsSnapshot?: BranchGraphRefsSnapshot,
): Promise<BranchGraphPage> {
  const { limit, skip, head, ref, stats } = normalizeBranchGraphOptions(options)
  const { headOid, currentBranch, detached, refsByOid, remotes, localOnlyOids } =
    refsSnapshot ?? (await readBranchGraphRefs(exec, root))

  // Empty repository with no commits on any branch/tag/remote (or unborn HEAD in `head` scope).
  if (headOid === null && (head || (ref === null && refsByOid.size === 0))) {
    return {
      commits: [],
      headOid: null,
      currentBranch,
      detached: false,
      hasMore: false,
      nextSkip: skip,
      remotes: [...remotes],
    }
  }

  const everything = ['--branches', '--remotes', '--tags']
  const revArgs =
    ref !== null
      ? [ref]
      : head
        ? ['HEAD', '--first-parent']
        : headOid !== null
          ? [...everything, 'HEAD']
          : everything
  const logArgs = [
    'log',
    ...revArgs,
    '--topo-order',
    '--no-show-signature',
    '--encoding=UTF-8',
    `--skip=${skip}`,
    `--max-count=${limit + 1}`,
  ]
  if (stats) {
    logArgs.push(
      '--diff-merges=first-parent',
      '--shortstat',
      '--format=%x1e%H%x00%P%x00%an%x00%ae%x00%at%x00%s%x00%b%x1f',
    )
  } else {
    logArgs.push('--format=%H%x00%P%x00%an%x00%ae%x00%at%x00%s%x00%b%x1e')
  }
  logArgs.push('--')
  const log = await git(exec, root, logArgs)

  if (log.failure === null && log.code !== 0 && NO_COMMITS_RE.test(log.stderr)) {
    return {
      commits: [],
      headOid,
      currentBranch,
      detached,
      hasMore: false,
      nextSkip: skip,
      remotes: [...remotes],
    }
  }

  const parsed = parseBranchGraphLog(expectOk('git log', log).stdout)
  const hasMore = parsed.length > limit
  const pageEntries = hasMore ? parsed.slice(0, limit) : parsed
  const commits: BranchGraphCommit[] = pageEntries.map((entry) => ({
    oid: entry.oid,
    shortOid: entry.oid.slice(0, 7),
    parents: entry.parents,
    subject: entry.subject,
    authorName: entry.authorName,
    authorEmail: entry.authorEmail,
    coAuthors: entry.coAuthors,
    authoredAt: entry.time * 1000,
    refs: refsByOid.get(entry.oid) ?? [],
    onRemote: localOnlyOids !== null && !localOnlyOids.has(entry.oid),
    ...(entry.insertions !== undefined ? { insertions: entry.insertions } : {}),
    ...(entry.deletions !== undefined ? { deletions: entry.deletions } : {}),
  }))

  return {
    commits,
    headOid,
    currentBranch,
    detached,
    hasMore,
    nextSkip: skip + commits.length,
    remotes: [...remotes],
  }
}
