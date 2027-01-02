// Read-only paginated repository branch graph reader with optional Git-side filtering and abort.

import {
  GIT_GRAPH_DEFAULT_LIMIT,
  GIT_GRAPH_MAX_LIMIT,
  GIT_GRAPH_MAX_SKIP,
  isValidGraphRef,
  type BranchGraphCommit,
  type BranchGraphFilter,
  type BranchGraphPage,
  type BranchGraphRef,
} from '@shared/git'
import { expectOk, GIT_TIMEOUT_MS, type Exec, type ExecResult } from './exec'
import {
  buildAuthorQueryClauses,
  buildBranchGraphLogArgs,
  commitMatchesAllPaths,
  GIT_FILTER_TIMEOUT_MS,
  GIT_PICKAXE_TIMEOUT_MS,
  normalizeBranchGraphFilter,
  parseFilteredGraphLog,
  type AuthorQueryClause,
  type FilteredGraphLogEntry,
  type NormalizedBranchGraphFilter,
} from './graph-filter'
import { parseBranchGraphLog, parseBranchGraphRefs, parseOidLines } from './parse'

const HEADS_PREFIX = 'refs/heads/'
const NO_COMMITS_RE =
  /does not have any commits yet|bad default revision 'HEAD'|unknown revision|bad revision|ambiguous argument/i
// Covers the maximum paginatable depth so remote reachability stays exact across every page.
const LOCAL_ONLY_MAX_COUNT = GIT_GRAPH_MAX_SKIP + GIT_GRAPH_MAX_LIMIT + 1
const MULTI_PATH_SCAN_CAP = 20_000
const OID_BATCH_SIZE = 4_000

export interface BranchGraphOptions {
  limit?: number
  skip?: number
  /** Only the first-parent commits of HEAD, instead of every branch and tag. */
  head?: boolean
  /** Canonical ref (`refs/heads/*`, `refs/remotes/*`, `refs/tags/*`) to scope history to. */
  ref?: string | null
  /** Include per-commit line insertions and deletions against the first parent. */
  stats?: boolean
  /** Structured filter evaluated by Git (`--grep`, `--author`, `-S`, pathspec, dates). */
  filter?: BranchGraphFilter | NormalizedBranchGraphFilter | null
  /** Aborts in-flight Git child processes when cancelled or superseded by a newer filter. */
  signal?: AbortSignal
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

function git(
  exec: Exec,
  cwd: string,
  args: readonly string[],
  timeoutMs = GIT_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<ExecResult> {
  return exec('git', args, { cwd, timeoutMs, ...(signal ? { signal } : {}) })
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

/** Normalizes pagination, scope, and filter options so identical requests share one key. */
export function normalizeBranchGraphOptions(options: BranchGraphOptions = {}): {
  limit: number
  skip: number
  head: boolean
  ref: string | null
  stats: boolean
  filter: NormalizedBranchGraphFilter | null
} {
  let ref: string | null = null
  if (options.ref !== undefined && options.ref !== null) {
    if (!isValidGraphRef(options.ref)) {
      throw new Error(`Invalid git graph ref: ${options.ref}`)
    }
    ref = options.ref
  }
  const filter = normalizeBranchGraphFilter(options.filter)
  return {
    limit: clampInt(options.limit ?? GIT_GRAPH_DEFAULT_LIMIT, 1, GIT_GRAPH_MAX_LIMIT),
    skip: clampInt(options.skip ?? 0, 0, GIT_GRAPH_MAX_SKIP),
    head: ref !== null ? false : options.head === true,
    ref,
    stats: options.stats === true,
    filter,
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
  signal?: AbortSignal,
): Promise<BranchGraphRefsSnapshot> {
  const [headRev, symbolicHead, rawRefs, rawRemotes] = await Promise.all([
    git(exec, root, ['rev-parse', '--verify', '--quiet', 'HEAD'], GIT_TIMEOUT_MS, signal),
    git(exec, root, ['symbolic-ref', '--quiet', 'HEAD'], GIT_TIMEOUT_MS, signal),
    git(
      exec,
      root,
      [
        'for-each-ref',
        '--format=%(refname)%00%(objectname)%00%(*objectname)%00%(symref)%00%(upstream)%00%(upstream:trackshort)%00',
        'refs/heads',
        'refs/remotes',
        'refs/tags',
      ],
      GIT_TIMEOUT_MS,
      signal,
    ),
    git(exec, root, ['remote'], GIT_TIMEOUT_MS, signal),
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
    const localOnly = await git(exec, root, revListArgs, GIT_TIMEOUT_MS, signal)
    localOnlyOids = new Set(parseOidLines(expectOk('git rev-list', localOnly).stdout))
  }

  return { headOid, currentBranch, detached, refsByOid, remotes, localOnlyOids }
}

function readBatchOids(output: string): string[] {
  const ids = output ? output.trimEnd().split(/\r?\n/) : []
  if (ids.some((id) => !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id))) {
    throw new Error('Unexpected git log OIDs')
  }
  return ids
}

function mapEntriesToCommits(
  entries: ReadonlyArray<{
    oid: string
    parents: string[]
    subject: string
    authorName: string
    authorEmail: string
    coAuthors: BranchGraphCommit['coAuthors']
    time: number
    insertions?: number
    deletions?: number
  }>,
  refsByOid: ReadonlyMap<string, BranchGraphRef[]>,
  localOnlyOids: ReadonlySet<string> | null,
): BranchGraphCommit[] {
  return entries.map((entry) => ({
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
}

function mergeClauseEntries(
  lists: readonly (readonly FilteredGraphLogEntry[])[],
): FilteredGraphLogEntry[] {
  const byOid = new Map<string, FilteredGraphLogEntry>()
  for (const list of lists) {
    for (const entry of list) {
      if (!byOid.has(entry.oid)) byOid.set(entry.oid, entry)
    }
  }
  return [...byOid.values()].sort(
    (a, b) => b.commitTime - a.commitTime || b.time - a.time || a.oid.localeCompare(b.oid),
  )
}

async function runLogClause(
  exec: Exec,
  root: string,
  revArgs: readonly string[],
  filter: NormalizedBranchGraphFilter,
  authorClause: AuthorQueryClause,
  need: number,
  stats: boolean,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<FilteredGraphLogEntry[] | null> {
  const multiPath = filter.paths.length > 1
  if (!multiPath) {
    const args = buildBranchGraphLogArgs({
      revArgs,
      skip: 0,
      maxCount: need,
      stats,
      filter,
      authorClause,
      includeChangedPaths: false,
      includeCommitTime: true,
    })
    const log = await git(exec, root, args, timeoutMs, signal)
    if (signal?.aborted && log.failure === 'killed') return null
    if (log.failure === null && log.code !== 0 && NO_COMMITS_RE.test(log.stderr)) return []
    return parseFilteredGraphLog(expectOk('git log', log).stdout, {
      includeCommitTime: true,
      includeChangedPaths: false,
      includeStats: stats,
    })
  }

  // Multi-path AND filter: Git filters by the longest pathspec and emits changed paths via
  // `--numstat` in bounded chunks so we verify every required path without exceeding maxBuffer.
  const matched: FilteredGraphLogEntry[] = []
  const chunkSize = Math.max(200, Math.min(500, need * 2))
  let rawSkip = 0
  const search = { revArgs, stats, filter, authorClause, includeChangedPaths: true }
  const execOptions = { cwd: root, timeoutMs, signal }
  const candidates: string[] = []
  let exhausted = false

  while (matched.length < need) {
    if (signal?.aborted) return null
    let stdin: string | undefined
    if (filter.text !== null) {
      // Git applies --skip before -S. Page raw primary-path OIDs, never pickaxe hits.
      if (!candidates.length) {
        if (exhausted) break
        const args = buildBranchGraphLogArgs({ ...search, skip: rawSkip, maxCount: OID_BATCH_SIZE })
        const walk = await git(exec, root, args, timeoutMs, signal)
        if (signal?.aborted) return null
        const ids = readBatchOids(expectOk('git log', walk).stdout)
        if (!ids.length) break
        rawSkip += ids.length
        exhausted = ids.length < OID_BATCH_SIZE
        candidates.push(...ids)
      }
      // Scope -S to selected paths before fetching whole-commit numstat and messages.
      const batch = candidates.splice(0, chunkSize)
      const args = buildBranchGraphLogArgs({
        ...search,
        skip: 0,
        maxCount: chunkSize,
        fromStdin: true,
      })
      const hits = await exec('git', args, {
        ...execOptions,
        stdin: batch.join('\n'),
      })
      if (signal?.aborted) return null
      const ids = readBatchOids(expectOk('git log', hits).stdout)
      if (!ids.length) continue
      const selected = new Set(ids)
      stdin = ids.join('\n')
      if (batch.filter((id) => selected.has(id)).join('\n') !== stdin) {
        throw new Error('Unexpected git pickaxe batch')
      }
    } else if (rawSkip >= MULTI_PATH_SCAN_CAP) {
      break
    }

    const args = buildBranchGraphLogArgs({
      revArgs,
      skip: rawSkip,
      maxCount: chunkSize,
      stats,
      filter: { ...filter, text: null },
      fromStdin: !!stdin,
      authorClause,
      includeChangedPaths: true,
      includeCommitTime: true,
    })
    const log = stdin
      ? await exec('git', args, { ...execOptions, stdin })
      : await git(exec, root, args, timeoutMs, signal)
    if (signal?.aborted && (stdin || log.failure === 'killed')) return null
    if (!stdin && log.failure === null && log.code !== 0 && NO_COMMITS_RE.test(log.stderr)) break
    const chunk = parseFilteredGraphLog(expectOk('git log', log).stdout, {
      includeCommitTime: true,
      includeChangedPaths: true,
      includeStats: stats,
    })
    if (stdin && chunk.map((entry) => entry.oid).join('\n') !== stdin) {
      throw new Error('Unexpected git log batch')
    }
    for (const entry of chunk) {
      if (commitMatchesAllPaths(entry.changedPaths ?? [], filter.paths)) {
        matched.push(entry)
        if (matched.length >= need) break
      }
    }
    if (stdin) continue
    if (chunk.length < chunkSize) break
    rawSkip += chunk.length
  }

  return matched
}

/**
 * Reads one page of commits across local branches, remote-tracking branches, tags, and HEAD in
 * date-ordered topological order (`--date-order`, keeping every child ahead of its parents while
 * interleaving branches newest-first), along with each commit's refs, whether a remote has it, and
 * whether older commits remain.
 */
export async function readBranchGraph(
  exec: Exec,
  root: string,
  options: BranchGraphOptions = {},
  refsSnapshot?: BranchGraphRefsSnapshot,
): Promise<BranchGraphPage> {
  const { limit, skip, head, ref, stats, filter } = normalizeBranchGraphOptions(options)
  const signal = options.signal

  const cancelled = (snap?: BranchGraphRefsSnapshot): BranchGraphPage => ({
    commits: [],
    headOid: snap?.headOid ?? null,
    currentBranch: snap?.currentBranch ?? null,
    detached: snap?.detached ?? false,
    hasMore: false,
    nextSkip: skip,
    remotes: snap ? [...snap.remotes] : [],
    cancelled: true,
  })

  if (signal?.aborted) return cancelled(refsSnapshot)

  let snapshot: BranchGraphRefsSnapshot
  if (refsSnapshot) {
    snapshot = refsSnapshot
  } else {
    try {
      snapshot = await readBranchGraphRefs(exec, root, signal)
    } catch (error) {
      if (signal?.aborted) return cancelled()
      throw error
    }
  }
  if (signal?.aborted) return cancelled(snapshot)

  const { headOid, currentBranch, detached, refsByOid, remotes, localOnlyOids } = snapshot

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

  const timeoutMs =
    filter === null
      ? GIT_TIMEOUT_MS
      : filter.text !== null
        ? GIT_PICKAXE_TIMEOUT_MS
        : GIT_FILTER_TIMEOUT_MS

  // Fast single-command path: unfiltered history, or filtered without author/multi-path expansion.
  if (filter === null || (filter.authors.length === 0 && filter.paths.length <= 1)) {
    const logArgs = buildBranchGraphLogArgs({
      revArgs,
      skip,
      maxCount: limit + 1,
      stats,
      filter,
    })
    const log = await git(exec, root, logArgs, timeoutMs, signal)
    if (signal?.aborted && log.failure === 'killed') return cancelled(snapshot)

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
    const commits = mapEntriesToCommits(pageEntries, refsByOid, localOnlyOids)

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

  // Author (including co-author trailer) and/or multi-path AND filtered history.
  const clauses = buildAuthorQueryClauses(filter.authors)
  const need = skip + limit + 1
  const clauseLists: FilteredGraphLogEntry[][] = []

  if (filter.text !== null || clauses.length === 1) {
    // Run pickaxe (`-S`) clauses sequentially so a single search does not spawn multiple heavy diffs.
    for (const clause of clauses) {
      const list = await runLogClause(
        exec,
        root,
        revArgs,
        filter,
        clause,
        need,
        stats,
        timeoutMs,
        signal,
      )
      if (list === null) return cancelled(snapshot)
      clauseLists.push(list)
    }
  } else {
    const settled = await Promise.all(
      clauses.map((clause) =>
        runLogClause(exec, root, revArgs, filter, clause, need, stats, timeoutMs, signal),
      ),
    )
    if (signal?.aborted || settled.some((item) => item === null)) return cancelled(snapshot)
    for (const list of settled) clauseLists.push(list!)
  }

  const merged = mergeClauseEntries(clauseLists)
  const hasMore = merged.length > skip + limit
  const multiPathText = filter.paths.length > 1 && filter.text !== null
  const ordered = multiPathText && clauses.length === 1 ? clauseLists[0]! : merged
  // Leave a legal offset for the final request, which can still return a full page.
  const more = hasMore && (!multiPathText || skip < GIT_GRAPH_MAX_SKIP)
  const end = multiPathText && more ? Math.min(skip + limit, GIT_GRAPH_MAX_SKIP) : skip + limit
  const pageEntries = ordered.slice(skip, end)
  const commits = mapEntriesToCommits(pageEntries, refsByOid, localOnlyOids)

  return {
    commits,
    headOid,
    currentBranch,
    detached,
    hasMore: more,
    nextSkip: skip + commits.length,
    remotes: [...remotes],
  }
}
