// Pure repository-capability, grouping, and action-derivation model for turn change cards.
// Keeps Git Diff / Commit actions strictly gated on confirmed Git capability while routing
// non-Git directories and folders to safe Files-panel preview actions.

import type { ProjectRepository } from '@shared/agent-host'
import {
  changedFileCount,
  GIT_CHANGES_LIMIT,
  type ChangedFile,
  type GitStatus,
  type RepositorySummary,
} from '@shared/git'
import { normalizeWindowsUrlPathname } from '@shared/windows-path'

const HOST_PREFIX = 'kettu-host:'
const HOST_QUALIFIED = /^kettu-host:([0-9a-f]{32}):([\s\S]*)$/
const ABSOLUTE_PATH = /^(?:[\\/]|[a-z]:[\\/])/i
const WINDOWS_DRIVE = /^[a-z]:/i
const TILDE_PATH = /^~(?:$|[\\/])/

export interface TurnChangeRef {
  path: string
  deleted?: boolean
}

export interface GitStatusHint {
  /** Confirmed Git repository root, or `null` when live status confirmed the folder is not a Git repository. */
  root?: string | null
  branch?: string | null
}

export interface WorktreeStatusFallback {
  branch: string | null
  repositories: readonly { path: string }[]
}

export interface GroupTurnChangesInput<T extends TurnChangeRef = TurnChangeRef> {
  changes: readonly T[]
  projectPath: string
  sessionFolders?: readonly string[] | null
  repositories?: readonly ProjectRepository[] | null
  repositorySummaries?: readonly RepositorySummary[] | null
  /** Lightweight status hints (or full `GitStatus` records) keyed by path. */
  gitStatuses?: Readonly<Record<string, GitStatus | GitStatusHint | undefined>> | null
}

export interface GroupedTurnChange<T extends TurnChangeRef = TurnChangeRef> {
  change: T
  /** Display path relative to the matched repository/folder root, or relative to `projectPath` for Other. */
  displayPath: string
  /** Path relative to the matched Git repository top-level root, or null for non-Git/Other groups. */
  repoRelativePath: string | null
}

export interface TurnChangeRepoGroup<T extends TurnChangeRef = TurnChangeRef> {
  /** Normalized root path key, or `'other'` for files outside every known directory/repository. */
  key: string
  /** Host-qualified folder/repository root path for matched groups, or null for Other. */
  repoRoot: string | null
  /**
   * Host-qualified Git top-level root when `git` is true, or null for non-Git/Other groups.
   * Matches `repoRoot` for repository roots, or the enclosing repository root when working in a
   * subdirectory of a Git repository.
   */
  gitRoot: string | null
  /** Display name for matched groups, or null for Other (rendered via i18n). */
  name: string | null
  /** Branch name when known from live status or repository summary, else null. */
  branch: string | null
  /** True when the group is a usable Git repository and supports Review (Diff) / Commit actions. */
  git: boolean
  items: GroupedTurnChange<T>[]
}

export interface TurnChangeGrouping<T extends TurnChangeRef = TurnChangeRef> {
  /** True when files span at least two distinct groups (multi-repo card layout). */
  grouped: boolean
  /** Number of distinct matched Git repository groups (excluding non-Git folders and Other). */
  repositoryCount: number
  groups: TurnChangeRepoGroup<T>[]
}

export interface TurnChangeDiffAction {
  kind: 'diff'
  /** Path relative to the repository's Git top-level root. */
  path: string
  /** Path relative to the session's `projectPath` for the diff bar's "Open file" action, or null. */
  projectFile: string | null
  /** Repository root passed to `git.fileDiff` when different from the session's own repository. */
  repoPath?: string
}

export interface TurnChangeOpenFileAction {
  kind: 'open-file'
  /** Relative path to open in Kettu's right-hand Files panel preview. */
  path: string
  /** External workspace root when the file lives in an added folder outside `projectPath`. */
  root?: string
}

export interface TurnChangeRecordedDiffAction {
  kind: 'recorded-diff'
  /** Group key whose recorded inline diffs should be expanded for read-only review. */
  groupKey: string
}

export type TurnChangePrimaryAction =
  TurnChangeDiffAction | TurnChangeOpenFileAction | TurnChangeRecordedDiffAction

export interface TurnChangeGroupGitLiveState {
  /** Live `GitStatus` for this group's repository, when loaded. */
  status?: GitStatus | null
  /** Live working-tree/index `ChangedFile[]` from `git.changes`, when loaded. */
  changes?: readonly ChangedFile[] | null
  /** True when loading `git.changes` failed; falls back conservatively to unknown. */
  changesError?: boolean
  /** Optional `RepositorySummary` fallback for unwatched sub-repositories without a live status. */
  summary?: RepositorySummary | null
}

export type TurnChangeGroupDirtyState =
  | { kind: 'unknown' }
  | {
      kind: 'known'
      /** Repository-relative paths from this group that still have uncommitted Git changes. */
      dirtyPaths: string[]
      /** Total distinct repository-relative paths in this group. */
      totalCount: number
      /** True when every file in this group still has uncommitted Git changes. */
      allDirty: boolean
      /** True when some files in this group remain dirty while others are already clean. */
      partial: boolean
      /** True when zero files in this group remain dirty (all committed or reverted). */
      clean: boolean
    }

export type TurnUndoCardState =
  | { visibility: 'hidden' }
  | { visibility: 'disabled'; reason: 'partiallyCommitted' }
  | { visibility: 'enabled' }

export interface TurnChangeCommitAction {
  /** Repository-relative paths to pre-select in the Git commit box. */
  only: string[]
  /** Repository root to select in the Git pane when explicit switching is needed. */
  repoRoot?: string
}

export interface TurnChangeGroupActions {
  /** Whether this group supports Git diff and commit actions. */
  git: boolean
  /** Primary action for the card or group header: Git diff, Files preview, or null. */
  primary: TurnChangePrimaryAction | null
  /** Commit action for Git groups when committable files exist and commit is permitted, else null. */
  commit: TurnChangeCommitAction | null
}

export interface ResolveTurnChangeGroupActionsInput<T extends TurnChangeRef = TurnChangeRef> {
  group: TurnChangeRepoGroup<T>
  projectPath: string
  /** Confirmed Git top-level root for `projectPath` itself (from live `git.status`), if any. */
  projectGitRoot?: string | null
  /** Whether commit is permitted for the given repository root. Defaults to `true`. */
  canCommitRepo?: (repoRoot: string) => boolean
  /** Determines whether a changed file is currently deleted. Defaults to `Boolean(change.deleted)`. */
  isDeleted?: (change: T, gitRoot: string | null) => boolean
  /** When `true`, `commit.repoRoot` is always populated so the Git pane targets that group's repo. */
  grouped?: boolean
  /** Live Git working-tree/index state used to filter commit and diff actions against dirty files. */
  gitLiveState?: TurnChangeGroupGitLiveState | null
}

interface CandidateRoot {
  key: string
  root: string
  gitRoot: string | null
  name: string
  branch: string | null
  git: boolean
}

function hostOf(path: string): string | null {
  return path.startsWith(HOST_PREFIX) ? (HOST_QUALIFIED.exec(path)?.[1] ?? null) : null
}

function stripHost(path: string): string {
  return path.startsWith(HOST_PREFIX) ? (HOST_QUALIFIED.exec(path)?.[2] ?? path) : path
}

function qualifyHost(hostId: string | null, path: string): string {
  return hostId === null ? path : `${HOST_PREFIX}${hostId}:${path}`
}

function isAbsoluteHostPath(path: string): boolean {
  return ABSOLUTE_PATH.test(path)
}

function joinHostFilePath(projectPath: string, relPath: string): string {
  const root = stripHost(projectPath)
  const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/'
  return relPath === ''
    ? root
    : `${root.replace(/[\\/]+$/, '')}${sep}${relPath.split('/').join(sep)}`
}

function normalizePathKey(value: string): string {
  const hostId = hostOf(value)
  const raw = stripHost(value)
  const windows = raw.includes('\\') || WINDOWS_DRIVE.test(raw)
  let slashed = raw.replace(/\\/g, '/')
  if (slashed.length > 1 && !/^[A-Za-z]:\/$/.test(slashed)) {
    slashed = slashed.replace(/\/+$/, '')
  }
  const normalized = windows ? slashed.toLowerCase() : slashed
  return `${hostId ?? ''}\0${normalized}`
}

function sameQualifiedPath(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false
  return normalizePathKey(a) === normalizePathKey(b)
}

function isQualifiedPathWithin(target: string, root: string): boolean {
  const targetKey = normalizePathKey(target)
  const rootKey = normalizePathKey(root)
  if (targetKey === rootKey) return true
  if (hostOf(target) !== hostOf(root)) return false
  const prefix = rootKey.endsWith('/') ? rootKey : `${rootKey}/`
  return targetKey.startsWith(prefix)
}

function pathBasename(value: string): string {
  const raw = stripHost(value)
  const trimmed = raw.replace(/[\\/]+$/, '')
  if (!trimmed) return raw
  const slash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed
}

function normalizeRelative(path: string): string | null {
  const segments: string[] = []
  for (const segment of path.replace(/\\/g, '/').split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (segments.pop() === undefined) return null
    } else {
      segments.push(segment)
    }
  }
  return segments.length > 0 ? segments.join('/') : null
}

function relativeToQualifiedRoot(path: string, root: string): string | null {
  if (!path || TILDE_PATH.test(path)) return null
  const pathHost = hostOf(path)
  if (pathHost !== null && pathHost !== hostOf(root)) return null
  const cleanPath = stripHost(path)
  if (!isAbsoluteHostPath(cleanPath)) return normalizeRelative(cleanPath)
  const cleanRoot = stripHost(root).replace(/[\\/]+$/, '')
  const windows = cleanRoot.includes('\\') || WINDOWS_DRIVE.test(cleanRoot)
  const normalizedPath = windows ? normalizeWindowsUrlPathname(cleanPath) : cleanPath
  const slashedRoot = cleanRoot.replace(/\\/g, '/')
  const slashedPath = normalizedPath.replace(/\\/g, '/')
  const prefix = slashedRoot === '' ? '/' : `${slashedRoot}/`
  const inside = windows
    ? slashedPath.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()
    : slashedPath.startsWith(prefix)
  if (!inside) return null
  return normalizeRelative(slashedPath.slice(prefix.length))
}

function displayRelativePath(path: string, projectPath: string): string {
  const root = stripHost(projectPath).replace(/[\\/]+$/, '')
  if (path === root) return pathBasename(path)
  if (path.startsWith(`${root}/`) || path.startsWith(`${root}\\`)) {
    return path.slice(root.length + 1)
  }
  return path
}

function toQualifiedTarget(rawPath: string, projectPath: string): string {
  if (hostOf(rawPath) !== null) return rawPath
  const hostId = hostOf(projectPath)
  if (isAbsoluteHostPath(rawPath)) {
    const cleanRoot = stripHost(projectPath)
    const windows = cleanRoot.includes('\\') || WINDOWS_DRIVE.test(cleanRoot)
    return qualifyHost(hostId, windows ? normalizeWindowsUrlPathname(rawPath) : rawPath)
  }
  const normalized = relativeToQualifiedRoot(rawPath, projectPath)
  if (normalized === null) return rawPath
  const joined = joinHostFilePath(projectPath, normalized)
  return qualifyHost(hostId, joined)
}

function statusBranch(entry: GitStatus | GitStatusHint | undefined): string | null {
  if (!entry) return null
  if ('head' in entry) return entry.repo ? (entry.head?.branch ?? null) : null
  return entry.branch ?? null
}

function statusRoot(entry: GitStatus | GitStatusHint | undefined): string | null {
  if (!entry) return null
  if ('repo' in entry) return entry.repo?.root ?? null
  return entry.root ?? null
}

/**
 * Converts live `git.status` snapshots (and optional task-folder worktree fallbacks) into
 * `GitStatusHint` entries. Explicitly preserves `root: null` when live status confirmed a
 * directory is NOT a Git repository so stale metadata can never trigger broken Git actions.
 */
export function buildGitStatusHints(
  liveStatuses: Readonly<Record<string, GitStatus | undefined>>,
  worktreeFallback?: WorktreeStatusFallback | null,
): Record<string, GitStatusHint> {
  const hints: Record<string, GitStatusHint> = {}
  for (const [key, status] of Object.entries(liveStatuses)) {
    if (!status) continue
    hints[key] = status.repo
      ? { root: status.repo.root, branch: status.head.branch }
      : { root: null, branch: null }
  }
  if (worktreeFallback) {
    for (const repo of worktreeFallback.repositories) {
      if (!(repo.path in hints)) {
        hints[repo.path] = { root: repo.path, branch: worktreeFallback.branch }
      }
    }
  }
  return hints
}

/**
 * Groups `changes` by longest matching repository/folder prefix within the session workspace,
 * reconciling Git capability across `repositories`, `repositorySummaries`, and live `gitStatuses`.
 * Unmatched paths are collected in a trailing `Other` group (`repoRoot: null`, `git: false`).
 */
export function groupTurnChanges<T extends TurnChangeRef>({
  changes,
  projectPath,
  sessionFolders,
  repositories,
  repositorySummaries,
  gitStatuses,
}: GroupTurnChangesInput<T>): TurnChangeGrouping<T> {
  if (changes.length === 0) {
    return { grouped: false, repositoryCount: 0, groups: [] }
  }

  const hostId = hostOf(projectPath)
  const qualify = (raw: string): string =>
    hostId !== null && hostOf(raw) === null ? qualifyHost(hostId, raw) : raw

  const candidates = new Map<string, CandidateRoot>()
  const upsert = (
    rawRoot: string,
    info: { name?: string; branch?: string | null; git?: boolean; gitRoot?: string | null },
  ): void => {
    if (!rawRoot) return
    const root = qualify(rawRoot)
    const key = normalizePathKey(root)
    const existing = candidates.get(key)
    if (existing) {
      if (info.git) {
        existing.git = true
        existing.gitRoot = info.gitRoot ? qualify(info.gitRoot) : (existing.gitRoot ?? root)
      }
      if (info.branch) existing.branch = info.branch
      if (info.name && !existing.name) existing.name = info.name
      return
    }
    const isGit = info.git ?? false
    candidates.set(key, {
      key,
      root,
      gitRoot: isGit ? (info.gitRoot ? qualify(info.gitRoot) : root) : null,
      name: info.name || pathBasename(root),
      branch: info.branch ?? null,
      git: isGit,
    })
  }

  for (const repo of repositories ?? []) {
    if (repo.missing) continue
    upsert(repo.path, {
      name: repo.name,
      git: repo.git,
      gitRoot: repo.git ? repo.path : null,
    })
  }

  for (const summary of repositorySummaries ?? []) {
    const qualifiedRoot = qualify(summary.root)
    const key = normalizePathKey(qualifiedRoot)
    if (summary.failed) {
      const existing = candidates.get(key)
      if (existing) {
        existing.git = false
        existing.gitRoot = null
        existing.branch = null
      }
      continue
    }
    upsert(qualifiedRoot, {
      name: summary.name,
      branch: summary.branch,
      git: true,
      gitRoot: qualifiedRoot,
    })
  }

  for (const folder of sessionFolders ?? []) {
    upsert(folder, {})
  }

  if (gitStatuses) {
    const directStatusEntries: { path: string; key: string; status: GitStatus | GitStatusHint }[] =
      []
    const statusByKey = new Map<string, GitStatus | GitStatusHint>()

    for (const [path, status] of Object.entries(gitStatuses)) {
      if (!status) continue
      const qualified = qualify(path)
      const key = normalizePathKey(qualified)
      directStatusEntries.push({ path: qualified, key, status })
      statusByKey.set(key, status)
    }

    for (const { status } of directStatusEntries) {
      const root = statusRoot(status)
      if (!root) continue
      const qualifiedRoot = qualify(root)
      const rootKey = normalizePathKey(qualifiedRoot)
      if (!statusByKey.has(rootKey)) statusByKey.set(rootKey, status)
    }

    const projectStatus = statusByKey.get(normalizePathKey(projectPath))
    const projectRepoRoot = statusRoot(projectStatus)
    if (projectRepoRoot) {
      const qualifiedProjectRepoRoot = qualify(projectRepoRoot)
      upsert(qualifiedProjectRepoRoot, {
        branch: statusBranch(projectStatus),
        git: true,
        gitRoot: qualifiedProjectRepoRoot,
      })
    }

    // Reconcile existing candidates against live status (authoritative for both Git and non-Git).
    for (const candidate of candidates.values()) {
      const matched = statusByKey.get(candidate.key)
      if (!matched) continue
      const matchedRoot = statusRoot(matched)
      if (matchedRoot) {
        candidate.git = true
        candidate.gitRoot = qualify(matchedRoot)
        const branch = statusBranch(matched)
        if (branch) candidate.branch = branch
      } else {
        candidate.git = false
        candidate.gitRoot = null
        candidate.branch = null
      }
    }

    // If a queried directory is confirmed non-Git and lies inside an ancestor Git candidate,
    // register it as a non-Git candidate so its files never falsely inherit ancestor Git actions.
    for (const { path, key, status } of directStatusEntries) {
      if (statusRoot(status) !== null || candidates.has(key)) continue
      const shadowedByGitAncestor = [...candidates.values()].some(
        (candidate) => candidate.git && isQualifiedPathWithin(path, candidate.root),
      )
      if (shadowedByGitAncestor) {
        upsert(path, { git: false, gitRoot: null })
      }
    }
  }

  // Longest normalized path key wins so nested sub-repositories win over their parent folder.
  const orderedCandidates = [...candidates.values()].sort((a, b) => b.key.length - a.key.length)

  const groupsByKey = new Map<string, TurnChangeRepoGroup<T>>()
  let otherGroup: TurnChangeRepoGroup<T> | null = null

  for (const change of changes) {
    const target = toQualifiedTarget(change.path, projectPath)
    const rawTarget = stripHost(target)
    let matched: CandidateRoot | null = null
    let rel: string | null = null
    for (const candidate of orderedCandidates) {
      if (!isQualifiedPathWithin(target, candidate.root)) continue
      const candidateRel = relativeToQualifiedRoot(rawTarget, candidate.root)
      if (candidateRel === null) continue
      matched = candidate
      rel = candidateRel
      break
    }

    if (matched && rel !== null) {
      let group = groupsByKey.get(matched.key)
      if (!group) {
        group = {
          key: matched.key,
          repoRoot: matched.root,
          gitRoot: matched.git ? matched.gitRoot : null,
          name: matched.name,
          branch: matched.git ? matched.branch : null,
          git: matched.git,
          items: [],
        }
        groupsByKey.set(matched.key, group)
      }
      const repoRelativePath =
        matched.git && matched.gitRoot !== null
          ? relativeToQualifiedRoot(rawTarget, matched.gitRoot)
          : null
      group.items.push({
        change,
        displayPath: rel,
        repoRelativePath,
      })
    } else {
      otherGroup ??= {
        key: 'other',
        repoRoot: null,
        gitRoot: null,
        name: null,
        branch: null,
        git: false,
        items: [],
      }
      otherGroup.items.push({
        change,
        displayPath: displayRelativePath(change.path, projectPath),
        repoRelativePath: null,
      })
    }
  }

  const groups = [...groupsByKey.values()]
  if (otherGroup) groups.push(otherGroup)

  return {
    grouped: groups.length >= 2,
    repositoryCount: groups.filter((group) => group.git).length,
    groups,
  }
}

/**
 * Resolves how to open `filePath` inside the session's right-hand Files panel preview.
 * Returns `{ path }` for files inside `projectPath`, `{ path, root }` for files inside an added
 * workspace folder `groupRoot`, or `null` when the file lies outside every reachable root.
 */
export function resolveFileOpenTarget(
  filePath: string,
  projectPath: string,
  groupRoot: string | null = null,
): TurnChangeOpenFileAction | null {
  const inProject = relativeToQualifiedRoot(filePath, projectPath)
  if (inProject !== null) {
    return { kind: 'open-file', path: inProject }
  }
  if (groupRoot !== null && !sameQualifiedPath(groupRoot, projectPath)) {
    const inGroup = relativeToQualifiedRoot(filePath, groupRoot)
    if (inGroup !== null) {
      return { kind: 'open-file', path: inGroup, root: groupRoot }
    }
  }
  return null
}

function resolveFirstOpenFileAction<T extends TurnChangeRef>(
  group: TurnChangeRepoGroup<T>,
  projectPath: string,
  isDeleted: (change: T, gitRoot: string | null) => boolean,
): TurnChangeOpenFileAction | null {
  for (const item of group.items) {
    if (isDeleted(item.change, null)) continue
    const target = resolveFileOpenTarget(item.change.path, projectPath, group.repoRoot)
    if (target !== null) return target
  }
  return null
}

function isWindowsQualifiedPath(value: string): boolean {
  const raw = stripHost(value)
  return raw.includes('\\') || WINDOWS_DRIVE.test(raw)
}

function normalizeRepoRelativeKey(relPath: string, caseInsensitive: boolean): string {
  const slashed = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  return caseInsensitive ? slashed.toLowerCase() : slashed
}

function buildLiveDirtyPathLookup(
  changes: readonly ChangedFile[],
  caseInsensitive: boolean,
): Map<string, string> {
  const lookup = new Map<string, string>()
  for (const file of changes) {
    const pathKey = normalizeRepoRelativeKey(file.path, caseInsensitive)
    if (pathKey && !lookup.has(pathKey)) lookup.set(pathKey, file.path)
  }
  for (const file of changes) {
    if (!file.oldPath) continue
    const oldKey = normalizeRepoRelativeKey(file.oldPath, caseInsensitive)
    if (oldKey && !lookup.has(oldKey)) lookup.set(oldKey, file.path)
  }
  return lookup
}

/**
 * Finds the matching live `GitStatus` for `group` across host-qualified, unqualified, Windows,
 * and subdirectory status keys.
 */
export function matchLiveGitStatus<T extends TurnChangeRef>(
  group: Pick<TurnChangeRepoGroup<T>, 'git' | 'repoRoot' | 'gitRoot'>,
  liveStatuses: Readonly<Record<string, GitStatus | undefined>> | null | undefined,
  projectPath: string,
): GitStatus | null {
  if (!group.git || !liveStatuses) return null
  const hostId = hostOf(projectPath)
  const qualify = (raw: string): string =>
    hostId !== null && hostOf(raw) === null ? qualifyHost(hostId, raw) : raw
  const targetKeys = new Set<string>()
  if (group.repoRoot) targetKeys.add(normalizePathKey(qualify(group.repoRoot)))
  if (group.gitRoot) targetKeys.add(normalizePathKey(qualify(group.gitRoot)))
  if (targetKeys.size === 0) return null

  const entries = Object.entries(liveStatuses)
  for (const [key, status] of entries) {
    if (!status) continue
    if (hostOf(key) !== hostId) continue
    if (targetKeys.has(normalizePathKey(key))) return status
  }
  for (const [key, status] of entries) {
    if (!status) continue
    const entryHost = hostOf(status.projectPath) ?? hostOf(key)
    if (entryHost !== hostId) continue
    const statusPath =
      hostOf(status.projectPath) !== null
        ? status.projectPath
        : qualifyHost(entryHost, status.projectPath)
    if (targetKeys.has(normalizePathKey(statusPath))) return status
    if (status.repo?.root) {
      const repoRoot =
        hostOf(status.repo.root) !== null
          ? status.repo.root
          : qualifyHost(entryHost, status.repo.root)
      if (targetKeys.has(normalizePathKey(repoRoot))) return status
    }
  }
  return null
}

/**
 * Evaluates which turn-changed files in a Git group still have uncommitted working-tree or index
 * changes against live Git status and `git.changes`.
 */
export function evaluateTurnChangeGroupDirtyState<T extends TurnChangeRef>(
  group: TurnChangeRepoGroup<T>,
  liveState: TurnChangeGroupGitLiveState | null | undefined,
): TurnChangeGroupDirtyState {
  if (!group.git || group.gitRoot === null || !liveState) return { kind: 'unknown' }

  const caseInsensitive = isWindowsQualifiedPath(group.gitRoot)
  const trackedKeys: { rel: string; key: string }[] = []
  const seen = new Set<string>()
  for (const item of group.items) {
    if (item.repoRelativePath === null) continue
    const key = normalizeRepoRelativeKey(item.repoRelativePath, caseInsensitive)
    if (!key || seen.has(key)) continue
    seen.add(key)
    trackedKeys.push({ rel: item.repoRelativePath, key })
  }
  if (trackedKeys.length === 0) return { kind: 'unknown' }

  const status = liveState.status
  if (status) {
    if (status.stale || status.repo === null) return { kind: 'unknown' }
    const repoDirtyCount = changedFileCount(status.changes)
    if (repoDirtyCount === 0) {
      return {
        kind: 'known',
        dirtyPaths: [],
        totalCount: trackedKeys.length,
        allDirty: false,
        partial: false,
        clean: true,
      }
    }
    if (liveState.changesError || liveState.changes == null) return { kind: 'unknown' }

    const lookup = buildLiveDirtyPathLookup(liveState.changes, caseInsensitive)
    const dirtyPaths: string[] = []
    const addedDirty = new Set<string>()
    let matchedCount = 0
    for (const { key } of trackedKeys) {
      const livePath = lookup.get(key)
      if (!livePath) continue
      matchedCount++
      const dedupeKey = normalizeRepoRelativeKey(livePath, caseInsensitive)
      if (!addedDirty.has(dedupeKey)) {
        addedDirty.add(dedupeKey)
        dirtyPaths.push(livePath)
      }
    }

    const maybeTruncated =
      liveState.changes.length >= GIT_CHANGES_LIMIT || repoDirtyCount > GIT_CHANGES_LIMIT
    if (maybeTruncated && matchedCount < trackedKeys.length) {
      return { kind: 'unknown' }
    }

    return {
      kind: 'known',
      dirtyPaths,
      totalCount: trackedKeys.length,
      allDirty: matchedCount === trackedKeys.length,
      partial: matchedCount > 0 && matchedCount < trackedKeys.length,
      clean: matchedCount === 0,
    }
  }

  const summary = liveState.summary
  if (summary && !summary.failed && summary.changed === 0) {
    return {
      kind: 'known',
      dirtyPaths: [],
      totalCount: trackedKeys.length,
      allDirty: false,
      partial: false,
      clean: true,
    }
  }

  return { kind: 'unknown' }
}

/**
 * Derives whether the whole-turn Undo button on a changes card should be enabled, disabled with
 * explanation, or hidden based on live Git dirty states across all groups in the turn.
 */
export function resolveTurnUndoCardState<T extends TurnChangeRef>(
  groups: readonly TurnChangeRepoGroup<T>[],
  dirtyStatesByGroupKey: Readonly<Record<string, TurnChangeGroupDirtyState | undefined>>,
): TurnUndoCardState {
  const gitGroups = groups.filter((group) => group.git && group.gitRoot !== null)
  if (gitGroups.length === 0) return { visibility: 'enabled' }
  const hasNonGit = gitGroups.length < groups.length

  let allKnownClean = true
  let anyKnownCleanFile = false
  for (const group of gitGroups) {
    const state = dirtyStatesByGroupKey[group.key]
    if (!state || state.kind !== 'known') {
      allKnownClean = false
      continue
    }
    if (!state.clean) allKnownClean = false
    if (state.clean || state.partial) anyKnownCleanFile = true
  }

  if (!hasNonGit && allKnownClean) return { visibility: 'hidden' }
  if (anyKnownCleanFile) return { visibility: 'disabled', reason: 'partiallyCommitted' }
  return { visibility: 'enabled' }
}

/**
 * Derives the header actions (primary inspect/preview action and optional Commit action) for a
 * single `TurnChangeRepoGroup` according to its Git capability and optional live Git state:
 * - Git-capable groups filter Commit to remaining dirty files (hiding Commit when all files are
 *   clean/committed) and switch Diff review to read-only recorded diffs when clean.
 * - Non-Git groups hide Commit completely and route the primary action to opening the first
 *   non-deleted changed file in Kettu's right-hand Files panel preview.
 */
export function resolveTurnChangeGroupActions<T extends TurnChangeRef>({
  group,
  projectPath,
  projectGitRoot = null,
  canCommitRepo,
  isDeleted = (change) => Boolean(change.deleted),
  grouped = false,
  gitLiveState = null,
}: ResolveTurnChangeGroupActionsInput<T>): TurnChangeGroupActions {
  if (!group.git || group.gitRoot === null) {
    return {
      git: false,
      primary: resolveFirstOpenFileAction(group, projectPath, isDeleted),
      commit: null,
    }
  }

  const targetRepoRoot = group.repoRoot ?? group.gitRoot
  const sameAsProject =
    sameQualifiedPath(targetRepoRoot, projectPath) ||
    sameQualifiedPath(group.gitRoot, projectPath) ||
    (projectGitRoot !== null && sameQualifiedPath(group.gitRoot, projectGitRoot))
  const externalRepoPath = sameAsProject ? undefined : targetRepoRoot

  const dirtyState = evaluateTurnChangeGroupDirtyState(group, gitLiveState)
  const commitAllowed = canCommitRepo ? canCommitRepo(targetRepoRoot) : true
  const commitRepoRoot = grouped ? targetRepoRoot : externalRepoPath

  if (dirtyState.kind === 'known') {
    if (dirtyState.clean) {
      return {
        git: true,
        primary: { kind: 'recorded-diff', groupKey: group.key },
        commit: null,
      }
    }

    const caseInsensitive = isWindowsQualifiedPath(group.gitRoot)
    const liveChanges = gitLiveState?.changes ?? null
    const lookup = liveChanges ? buildLiveDirtyPathLookup(liveChanges, caseInsensitive) : null
    let primary: TurnChangePrimaryAction | null = null
    for (const item of group.items) {
      if (item.repoRelativePath === null) continue
      const key = normalizeRepoRelativeKey(item.repoRelativePath, caseInsensitive)
      const matchedPath = lookup?.get(key)
      if (!matchedPath) continue
      const fileInProject = relativeToQualifiedRoot(item.change.path, projectPath)
      const deleted = isDeleted(item.change, group.gitRoot)
      primary = {
        kind: 'diff',
        path: matchedPath,
        projectFile: deleted ? null : fileInProject,
        ...(externalRepoPath ? { repoPath: externalRepoPath } : {}),
      }
      break
    }
    if (!primary && dirtyState.dirtyPaths[0]) {
      primary = {
        kind: 'diff',
        path: dirtyState.dirtyPaths[0],
        projectFile: null,
        ...(externalRepoPath ? { repoPath: externalRepoPath } : {}),
      }
    }

    const commit =
      commitAllowed && dirtyState.dirtyPaths.length > 0
        ? {
            only: dirtyState.dirtyPaths,
            ...(commitRepoRoot ? { repoRoot: commitRepoRoot } : {}),
          }
        : null

    return { git: true, primary, commit }
  }

  const firstTracked = group.items.find((item) => item.repoRelativePath !== null)
  let primary: TurnChangePrimaryAction | null
  if (firstTracked && firstTracked.repoRelativePath !== null) {
    const fileInProject = relativeToQualifiedRoot(firstTracked.change.path, projectPath)
    const deleted = isDeleted(firstTracked.change, group.gitRoot)
    primary = {
      kind: 'diff',
      path: firstTracked.repoRelativePath,
      projectFile: deleted ? null : fileInProject,
      ...(externalRepoPath ? { repoPath: externalRepoPath } : {}),
    }
  } else {
    primary = resolveFirstOpenFileAction(group, projectPath, isDeleted)
  }

  let commit: TurnChangeCommitAction | null = null
  if (commitAllowed) {
    const seen = new Set<string>()
    const only: string[] = []
    for (const item of group.items) {
      if (item.repoRelativePath === null || seen.has(item.repoRelativePath)) continue
      seen.add(item.repoRelativePath)
      only.push(item.repoRelativePath)
    }
    if (only.length > 0) {
      commit = {
        only,
        ...(commitRepoRoot ? { repoRoot: commitRepoRoot } : {}),
      }
    }
  }

  return {
    git: true,
    primary,
    commit,
  }
}
