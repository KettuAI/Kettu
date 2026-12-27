// The writes the branch popover offers: pull, push, publishing and creating a pull request,
// switching branches, and committing or discarding changed files.
// Nothing here forces a push or merges; a branch that has diverged is refused before this runs.

import { lstat, mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  GITHUB_PULL_REQUEST_URL,
  isRepositoryName,
  isValidTagName,
  type ChangedFile,
  type ChangeTarget,
  type GitStatus,
  type PullRequest,
  type RepositoryVisibility,
} from '@shared/git'
import { t } from '../i18n'
import { insideRoot } from './details'
import { expectOk, failureText, type Exec, type ExecResult } from './exec'
import { foldGitPath, parsePorcelainFiles } from './parse'

export const SYNC_TIMEOUT_MS = 60_000
export const PUBLISH_TIMEOUT_MS = 120_000
export const CREATE_PR_TIMEOUT_MS = 60_000
export const SWITCH_TIMEOUT_MS = 60_000
/** Hooks run, so a commit may take a while. */
export const COMMIT_TIMEOUT_MS = 120_000
export const DISCARD_TIMEOUT_MS = 60_000
export const INIT_TIMEOUT_MS = 30_000
/** The end of a command's output that is kept for the log. */
export const LOG_LIMIT = 64 * 1024

/** The command's output as one log, stdout first, cut to its last 64 KB. */
export function logOf(result: ExecResult): string {
  const log = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n')
  return log.length > LOG_LIMIT ? log.slice(log.length - LOG_LIMIT) : log
}

async function run(
  exec: Exec,
  cwd: string,
  file: 'git' | 'gh',
  args: string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  const result = await exec(file, args, { cwd, timeoutMs, ...(env ? { env } : {}) })
  const log = logOf(result)
  if (result.failure === 'timeout') {
    const command = args.find((arg) => !arg.startsWith('-'))
    throw new Error(`${file} ${command} timed out after ${timeoutMs / 1000} s\n${log}`.trim())
  }
  if (result.failure !== null || result.code !== 0) throw new Error(log || failureText(result))
  return log
}

export interface PullSource {
  remote: string
  branch: string
}

/**
 * `git pull`, fast-forward only, so a branch that needs a merge fails instead. When `source` is
 * given (a pushed branch with no local upstream tracking config), pulls that explicit remote
 * branch instead of relying on configured tracking info.
 */
export function pull(exec: Exec, cwd: string, source?: PullSource | null): Promise<string> {
  const args = source
    ? [
        'pull',
        '--ff-only',
        '--no-rebase',
        '--',
        checkRemoteName(source.remote),
        `refs/heads/${checkBranchName(source.branch)}`,
      ]
    : ['pull', '--ff-only', '--no-rebase']
  return run(exec, cwd, 'git', args, SYNC_TIMEOUT_MS)
}

function checkRemoteName(remote: string): string {
  // Never let a remote name read as an option.
  if (remote === '' || remote.startsWith('-')) throw new Error(t('git.unusableRemote', { remote }))
  return remote
}

function checkBranchName(branch: string): string {
  if (branch === '' || branch.startsWith('-')) throw new Error(t('git.unusableBranch', { branch }))
  return branch
}

function checkTagName(tag: string): string {
  if (!isValidTagName(tag)) throw new Error(t('git.unusableTag', { tag }))
  return tag
}

/** Runs `git init` in `status.projectPath` after verifying it is not already a repository. */
export async function initRepository(exec: Exec, status: GitStatus): Promise<string> {
  if (status.repo) throw new Error(t('git.alreadyRepository'))
  try {
    await lstat(join(status.projectPath, '.git'))
    throw new Error(t('git.alreadyRepository'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
  }
  return run(exec, status.projectPath, 'git', ['init'], INIT_TIMEOUT_MS)
}

/** Switches to a local branch, never one made from a remote's, or creates one from HEAD. */
export function switchBranch(
  exec: Exec,
  cwd: string,
  branch: string,
  create: boolean,
): Promise<string> {
  return run(
    exec,
    cwd,
    'git',
    ['switch', create ? '--create' : '--no-guess', checkBranchName(branch)],
    SWITCH_TIMEOUT_MS,
  )
}

export interface PushTo {
  remote: string
  branch: string
  setUpstream: boolean
  /** Optional local tag names pushed atomically alongside the branch via explicit refs/tags/<name>. */
  tags?: readonly string[]
}

/**
 * Pushes the local branch, not HEAD, to the branch the status named, so neither a checkout since
 * then nor `push.default` can send it somewhere else. Always passes `--no-follow-tags` so
 * `push.followTags` cannot implicitly publish annotated tags on a branch-only push or push
 * unselected tags; when `to.tags` is non-empty, pushes the branch and explicit `refs/tags/<name>`
 * refspecs atomically (including lightweight tags).
 */
export async function push(exec: Exec, cwd: string, branch: string, to: PushTo): Promise<string> {
  const remote = checkRemoteName(to.remote)
  const localBranch = checkBranchName(branch)
  const targetBranch = checkBranchName(to.branch)
  const tags = [...new Set((to.tags ?? []).map(checkTagName))]
  return run(
    exec,
    cwd,
    'git',
    [
      'push',
      '--porcelain',
      '--no-follow-tags',
      ...(tags.length > 0 ? ['--atomic'] : []),
      ...(to.setUpstream ? ['--set-upstream'] : []),
      '--',
      remote,
      `refs/heads/${localBranch}:refs/heads/${targetBranch}`,
      ...tags.map((tag) => `refs/tags/${tag}`),
    ],
    SYNC_TIMEOUT_MS,
  )
}

// Paths are the repository root's, as git status gives them, and never patterns.
const literal = (command: string, ...args: string[]): string[] => [
  '--literal-pathspecs',
  command,
  ...args,
]

// Checks whether two repository-relative paths name the exact same on-disk directory entry
// (e.g. a case-only or Unicode-normalization alias on macOS/Windows), without treating distinct
// hard links as the same entry or following symlinks.
async function isSameDirectoryEntry(root: string, relA: string, relB: string): Promise<boolean> {
  if (relA === relB) return true
  const segsA = relA.split('/')
  const segsB = relB.split('/')
  if (segsA.length !== segsB.length) return false

  let dirA = root
  let dirB = root
  for (let i = 0; i < segsA.length; i++) {
    const segA = segsA[i]!
    const segB = segsB[i]!
    const nextA = join(dirA, segA)
    const nextB = join(dirB, segB)
    if (segA !== segB) {
      let infoA
      let infoB
      try {
        ;[infoA, infoB] = await Promise.all([
          lstat(nextA, { bigint: true }),
          lstat(nextB, { bigint: true }),
        ])
      } catch {
        return false
      }
      if (infoA.ino === 0n || infoB.ino === 0n) {
        if (infoA.isSymbolicLink() || infoB.isSymbolicLink()) return false
        try {
          if ((await realpath(nextA)) !== (await realpath(nextB))) return false
        } catch {
          return false
        }
      } else if (infoA.dev !== infoB.dev || infoA.ino !== infoB.ino) {
        return false
      }
      let entries: string[]
      try {
        entries = await readdir(dirA)
      } catch {
        return false
      }
      if (entries.includes(segA) && entries.includes(segB)) return false
    }
    dirA = nextA
    dirB = nextB
  }
  return true
}

interface SelectedPaths {
  exact: ReadonlySet<string>
  folded: ReadonlyMap<string, readonly string[]>
}

function buildSelectedPaths(files: readonly ChangedFile[]): SelectedPaths {
  const exact = new Set<string>()
  const folded = new Map<string, string[]>()
  for (const file of files) {
    // A deleted entry represents the absence of a file, never an on-disk replacement occupying
    // that path or a case-folded alias of it.
    if (file.status === 'deleted') continue
    exact.add(file.path)
    const key = foldGitPath(file.path)
    const bucket = folded.get(key)
    if (bucket) bucket.push(file.path)
    else folded.set(key, [file.path])
  }
  return { exact, folded }
}

async function isPathSelected(
  root: string,
  candidateRel: string,
  selected: SelectedPaths,
): Promise<boolean> {
  if (selected.exact.has(candidateRel)) return true
  const aliases = selected.folded.get(foldGitPath(candidateRel))
  if (!aliases) return false
  for (const candidate of aliases) {
    if (await isSameDirectoryEntry(root, candidateRel, candidate)) return true
  }
  return false
}

async function hasUnselectedDescendant(
  root: string,
  dirRel: string,
  selected: SelectedPaths,
): Promise<boolean> {
  const entries = await readdir(join(root, ...dirRel.split('/')), { withFileTypes: true })
  // An empty directory cannot appear in git status, so it is never covered by selected files.
  if (entries.length === 0) return true
  for (const entry of entries) {
    const childRel = `${dirRel}/${entry.name}`
    if (entry.isDirectory()) {
      if (await hasUnselectedDescendant(root, childRel, selected)) return true
    } else if (!(await isPathSelected(root, childRel, selected))) {
      return true
    }
  }
  return false
}

interface TargetOccupancyError {
  occupied(): Error
  ancestorOccupied(blockingPath: string): Error
}

async function inspectTargetOccupancy(
  root: string,
  targetPath: string,
  selected: SelectedPaths,
  errors: TargetOccupancyError,
): Promise<'covered-directory' | 'safe'> {
  insideRoot(root, targetPath)
  const segments = targetPath.split('/')
  for (let i = 0; i < segments.length; i++) {
    const rel = segments.slice(0, i + 1).join('/')
    const full = join(root, ...segments.slice(0, i + 1))
    let info
    try {
      info = await lstat(full)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break
      throw error
    }
    if (i < segments.length - 1) {
      if (!info.isDirectory()) {
        if (!(await isPathSelected(root, rel, selected))) {
          throw errors.ancestorOccupied(rel)
        }
        break
      }
      continue
    }
    if (info.isDirectory()) {
      if (await hasUnselectedDescendant(root, targetPath, selected)) {
        throw errors.occupied()
      }
      return 'covered-directory'
    }
    if (!(await isPathSelected(root, targetPath, selected))) {
      throw errors.occupied()
    }
  }
  return 'safe'
}

/**
 * Ensures no selected rename's `oldPath` (or one of its ancestor segments) is occupied on disk by
 * an unselected file, symlink, or directory before any write runs. Returns the `oldPath`s that are
 * directories whose descendants are all covered by `files`.
 */
export async function assertRenameOldPathsSafe(
  root: string,
  files: readonly ChangedFile[],
  mode: 'commit' | 'discard',
): Promise<Set<string>> {
  const renamed = files.filter((file) => file.status === 'renamed' && file.oldPath !== null)
  const coveredDirectoryOldPaths = new Set<string>()
  if (renamed.length === 0) return coveredDirectoryOldPaths

  const selected = buildSelectedPaths(files)
  for (const file of renamed) {
    const oldPath = file.oldPath!
    const outcome = await inspectTargetOccupancy(root, oldPath, selected, {
      occupied: () =>
        new Error(
          t(
            mode === 'commit'
              ? 'git.commitRenameOldPathOccupied'
              : 'git.discardRenameOldPathOccupied',
            { path: file.path, oldPath },
          ),
        ),
      ancestorOccupied: (blockingPath) =>
        new Error(
          t(
            mode === 'commit'
              ? 'git.commitRenameAncestorOccupied'
              : 'git.discardRenameAncestorOccupied',
            { path: file.path, oldPath, blockingPath },
          ),
        ),
    })
    if (outcome === 'covered-directory') coveredDirectoryOldPaths.add(oldPath)
  }
  return coveredDirectoryOldPaths
}

interface DiscardRestoreTarget {
  file: ChangedFile
  targetPath: string
}

function discardTargetErrors(target: DiscardRestoreTarget): TargetOccupancyError {
  if (target.file.status === 'renamed' && target.file.oldPath !== null) {
    return {
      occupied: () =>
        new Error(
          t('git.discardRenameOldPathOccupied', {
            path: target.file.path,
            oldPath: target.targetPath,
          }),
        ),
      ancestorOccupied: (blockingPath) =>
        new Error(
          t('git.discardRenameAncestorOccupied', {
            path: target.file.path,
            oldPath: target.targetPath,
            blockingPath,
          }),
        ),
    }
  }
  return {
    occupied: () => new Error(t('git.discardPathOccupied', { path: target.targetPath })),
    ancestorOccupied: (blockingPath) =>
      new Error(
        t('git.discardAncestorOccupied', {
          path: target.targetPath,
          blockingPath,
        }),
      ),
  }
}

async function readStagedAddedPaths(exec: Exec, root: string): Promise<string[]> {
  const result = await exec(
    'git',
    [
      'diff',
      '--cached',
      '--no-ext-diff',
      '--no-renames',
      '--name-only',
      '-z',
      '--diff-filter=A',
      'HEAD',
      '--',
    ],
    { cwd: root, timeoutMs: DISCARD_TIMEOUT_MS },
  )
  return expectOk('git diff', result).stdout.split('\0').filter(Boolean)
}

/**
 * Resolves `targets` (either path strings or explicit `{ path, status }` entries) against live
 * `changes`, refusing missing, stale, ambiguous, conflicted, nested-repository, and submodule
 * targets before any write command runs.
 */
export function resolveChangeTargets(
  changes: readonly ChangedFile[],
  submodules: ReadonlySet<string>,
  targets: readonly ChangeTarget[],
): ChangedFile[] {
  const byPath = new Map<string, ChangedFile[]>()
  const byOldPath = new Map<string, ChangedFile[]>()
  for (const file of changes) {
    const bucket = byPath.get(file.path)
    if (bucket) bucket.push(file)
    else byPath.set(file.path, [file])

    if (file.status === 'renamed' && file.oldPath !== null) {
      const oldBucket = byOldPath.get(file.oldPath)
      if (oldBucket) oldBucket.push(file)
      else byOldPath.set(file.oldPath, [file])
    }
  }

  const selected = new Set<ChangedFile>()
  for (const target of targets) {
    let file: ChangedFile
    if (typeof target === 'string') {
      const exactMatches = byPath.get(target)
      if (exactMatches && exactMatches.length > 0) {
        if (exactMatches.length > 1) {
          throw new Error(t('git.ambiguousChange', { path: target }))
        }
        file = exactMatches[0]!
      } else {
        const oldMatches = byOldPath.get(target)
        if (!oldMatches || oldMatches.length === 0) {
          throw new Error(t('git.notAChange', { path: target }))
        }
        if (oldMatches.length > 1) {
          throw new Error(t('git.ambiguousChange', { path: target }))
        }
        file = oldMatches[0]!
      }
    } else {
      const { path, status } = target
      const exactMatches =
        byPath.get(path)?.filter((candidate) => candidate.status === status) ?? []
      if (exactMatches.length === 1) {
        file = exactMatches[0]!
      } else if (exactMatches.length > 1) {
        throw new Error(t('git.ambiguousChange', { path }))
      } else if ((byPath.get(path)?.length ?? 0) > 0) {
        throw new Error(t('git.changeStatusChanged', { path }))
      } else {
        const oldMatches =
          status === 'renamed'
            ? (byOldPath.get(path)?.filter((candidate) => candidate.status === 'renamed') ?? [])
            : []
        if (oldMatches.length === 1) {
          file = oldMatches[0]!
        } else if (oldMatches.length > 1) {
          throw new Error(t('git.ambiguousChange', { path }))
        } else {
          throw new Error(t('git.notAChange', { path }))
        }
      }
    }

    if (file.status === 'conflicted') throw new Error(t('git.conflicts'))
    // git status lists a repository inside the working tree as its folder. A submodule is one
    // too: removing a new one's entry would delete its working tree, uncommitted work included.
    if ((file.status === 'untracked' && file.path.endsWith('/')) || submodules.has(file.path)) {
      throw new Error(t('git.nestedRepository', { path: file.path }))
    }
    selected.add(file)
  }
  return [...selected]
}

async function inspectDeletedDiskEntry(
  root: string,
  targetPath: string,
): Promise<'missing' | 'directory' | 'non-directory' | 'ancestor-blocked'> {
  insideRoot(root, targetPath)
  const segments = targetPath.split('/')
  for (let i = 0; i < segments.length; i++) {
    const full = join(root, ...segments.slice(0, i + 1))
    let info
    try {
      info = await lstat(full)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
      throw error
    }
    if (i < segments.length - 1) {
      if (!info.isDirectory()) return 'ancestor-blocked'
      continue
    }
    return info.isDirectory() ? 'directory' : 'non-directory'
  }
  return 'missing'
}

// Resolves the actual on-disk spelling of an existing repository-relative path segment by segment
// without following symlinks, so literal git status pathspecs also find case- or Unicode-alias
// untracked files on case-insensitive filesystems.
async function resolveExistingDiskPath(root: string, targetPath: string): Promise<string | null> {
  const segments = targetPath.split('/')
  let dir = root
  const actual: string[] = []
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!
    const targetFull = join(dir, seg)
    let entries: string[]
    try {
      entries = await readdir(dir)
    } catch {
      return null
    }
    if (entries.includes(seg)) {
      actual.push(seg)
      dir = targetFull
      continue
    }
    let targetInfo
    try {
      targetInfo = await lstat(targetFull, { bigint: true })
    } catch {
      return null
    }
    const folded = foldGitPath(seg)
    let matched: string | null = null
    for (const entry of entries) {
      if (foldGitPath(entry) !== folded) continue
      const candidateFull = join(dir, entry)
      let candidateInfo
      try {
        candidateInfo = await lstat(candidateFull, { bigint: true })
      } catch {
        continue
      }
      if (targetInfo.ino === 0n || candidateInfo.ino === 0n) {
        if (targetInfo.isSymbolicLink() || candidateInfo.isSymbolicLink()) continue
        try {
          if ((await realpath(targetFull)) !== (await realpath(candidateFull))) continue
        } catch {
          continue
        }
      } else if (targetInfo.dev !== candidateInfo.dev || targetInfo.ino !== candidateInfo.ino) {
        continue
      }
      matched = entry
      break
    }
    if (matched === null) return null
    actual.push(matched)
    dir = join(dir, matched)
  }
  return actual.join('/')
}

async function hasPairedUntrackedCandidate(
  root: string,
  deletedPath: string,
  candidates: readonly string[] | undefined,
): Promise<boolean> {
  if (!candidates || candidates.length === 0) return false
  if (candidates.includes(deletedPath)) return true
  for (const candidate of candidates) {
    if (await isSameDirectoryEntry(root, deletedPath, candidate)) return true
  }
  return false
}

async function readStagedDeletedUntrackedCandidates(
  exec: Exec,
  root: string,
  paths: readonly string[],
): Promise<Map<string, string[]>> {
  const uniquePaths = [...new Set(paths)]
  if (uniquePaths.length === 0) return new Map()
  const queryPaths = new Set<string>(uniquePaths)
  let needsFullScan = false
  for (const targetPath of uniquePaths) {
    const diskPath = await resolveExistingDiskPath(root, targetPath)
    if (diskPath === null) {
      needsFullScan = true
      break
    }
    queryPaths.add(diskPath)
    const composed = diskPath.normalize('NFC')
    if (composed !== diskPath) queryPaths.add(composed)
  }
  const args = needsFullScan
    ? ['status', '--porcelain=v2', '-z', '--untracked-files=all']
    : literal('status', '--porcelain=v2', '-z', '--untracked-files=all', '--', ...queryPaths)
  const result = await exec('git', args, { cwd: root, timeoutMs: DISCARD_TIMEOUT_MS })
  return parsePorcelainFiles(expectOk('git status', result).stdout).stagedDeletedUntrackedCandidates
}

/**
 * Ensures restoring `restoreTargets` from HEAD will neither overwrite/delete an unselected file,
 * symlink, or directory on disk nor drop an unselected staged file/directory conflict in the index.
 * `stagedOnlyTargets` only restore the index entry (`--staged`), so their on-disk untracked files
 * are intentionally preserved while index-only D/F conflicts are still refused.
 */
async function assertDiscardRestorePathsSafe(
  exec: Exec,
  root: string,
  files: readonly ChangedFile[],
  restoreTargets: readonly DiscardRestoreTarget[],
  stagedOnlyTargets: readonly DiscardRestoreTarget[] = [],
): Promise<void> {
  if (restoreTargets.length === 0 && stagedOnlyTargets.length === 0) return

  const selected = buildSelectedPaths(files)
  for (const target of restoreTargets) {
    await inspectTargetOccupancy(root, target.targetPath, selected, discardTargetErrors(target))
  }
  for (const target of stagedOnlyTargets) {
    insideRoot(root, target.targetPath)
  }

  // Also guard index-only D/F conflicts (e.g. a staged file deleted from the worktree) that
  // `git restore --source=HEAD --staged` (with or without `--worktree`) would otherwise drop
  // silently from the index.
  const allTargets = [...restoreTargets, ...stagedOnlyTargets]
  const stagedAdded = await readStagedAddedPaths(exec, root)
  if (stagedAdded.length === 0) return

  const unselectedStaged = new Set<string>()
  const unselectedStagedByFolded = new Map<string, string[]>()
  const unselectedDirPrefixes = new Set<string>()
  for (const stagedPath of stagedAdded) {
    if (selected.exact.has(stagedPath)) continue
    unselectedStaged.add(stagedPath)
    const folded = foldGitPath(stagedPath)
    const bucket = unselectedStagedByFolded.get(folded)
    if (bucket) bucket.push(stagedPath)
    else unselectedStagedByFolded.set(folded, [stagedPath])
    const segments = stagedPath.split('/')
    for (let i = 0; i < segments.length - 1; i++) {
      unselectedDirPrefixes.add(segments.slice(0, i + 1).join('/'))
    }
  }
  if (unselectedStaged.size === 0) return

  for (const target of allTargets) {
    const errors = discardTargetErrors(target)
    const segments = target.targetPath.split('/')
    for (let i = 0; i < segments.length - 1; i++) {
      const rel = segments.slice(0, i + 1).join('/')
      if (unselectedStaged.has(rel)) throw errors.ancestorOccupied(rel)
    }
    if (unselectedDirPrefixes.has(target.targetPath)) {
      throw errors.occupied()
    }
    const foldedAliases = unselectedStagedByFolded.get(foldGitPath(target.targetPath))
    if (foldedAliases) {
      for (const stagedPath of foldedAliases) {
        if (await isSameDirectoryEntry(root, target.targetPath, stagedPath)) {
          throw errors.occupied()
        }
      }
    }
  }
}

/**
 * Re-verifies inside the host's exclusive git lock that HEAD still matches `expectedHead`,
 * is not a merge commit, and is not reachable from any remote ref (`refs/remotes/*`).
 * Throws before any file or index entry is touched.
 */
export async function checkAmendTarget(
  exec: Exec,
  root: string,
  expectedHead: string,
): Promise<void> {
  const headResult = await exec('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], {
    cwd: root,
    timeoutMs: COMMIT_TIMEOUT_MS,
  })
  if (headResult.failure === null && headResult.code !== 0) {
    throw new Error(t('git.amendNoCommit'))
  }
  const liveHead = expectOk('git rev-parse', headResult).stdout.trim()
  if (!liveHead) {
    throw new Error(t('git.amendNoCommit'))
  }
  if (liveHead.toLowerCase() !== expectedHead.toLowerCase()) {
    throw new Error(t('git.amendHeadChanged'))
  }

  const [parentsResult, unpushedResult] = await Promise.all([
    exec('git', ['show', '-s', '--no-show-signature', '--format=%P', liveHead, '--'], {
      cwd: root,
      timeoutMs: COMMIT_TIMEOUT_MS,
    }),
    exec('git', ['rev-list', '-n', '1', liveHead, '--not', '--remotes'], {
      cwd: root,
      timeoutMs: COMMIT_TIMEOUT_MS,
    }),
  ])

  const parentsRaw = expectOk('git show', parentsResult).stdout.trim()
  const parentCount = parentsRaw === '' ? 0 : parentsRaw.split(/\s+/).length
  if (parentCount >= 2) {
    throw new Error(t('git.amendMergeCommit'))
  }

  const unpushedRaw = expectOk('git rev-list', unpushedResult).stdout.trim()
  if (unpushedRaw === '') {
    throw new Error(t('git.amendAlreadyPushed'))
  }
}

/**
 * Commits the working tree state of `files`, from the repository root, and nothing else: the
 * index's other entries stay as they were. A rename takes its old path along, refusing when an
 * unselected file or folder occupies that old path. When `options.amend` is true, amends HEAD
 * with those changes while preserving HEAD's other files.
 */
export async function commitFiles(
  exec: Exec,
  root: string,
  message: string,
  files: readonly ChangedFile[],
  options?: { amend?: boolean },
): Promise<string> {
  const amend = options?.amend === true
  const coveredDirectoryOldPaths = await assertRenameOldPathsSafe(root, files, 'commit')
  // A partial commit takes only paths git knows; a staged deletion would make `git add` fail.
  const untracked = files.filter((file) => file.status === 'untracked').map((file) => file.path)
  const paths = [
    ...new Set(
      files.flatMap((file) =>
        file.status === 'renamed' &&
        file.oldPath !== null &&
        !coveredDirectoryOldPaths.has(file.oldPath)
          ? [file.path, file.oldPath]
          : [file.path],
      ),
    ),
  ]
  const recased = await findRecasedPaths(root, files, paths)
  const directoryConflictRemovals = await findDirectoryConflictRemovals(
    root,
    files,
    coveredDirectoryOldPaths,
  )
  if (
    (recased.from.length > 0 || directoryConflictRemovals.length > 0) &&
    !(await isPicking(exec, root))
  ) {
    return commitInIsolatedIndex(exec, root, message, files, recased, directoryConflictRemovals, {
      amend,
    })
  }

  const added =
    untracked.length > 0
      ? await run(exec, root, 'git', literal('add', '--', ...untracked), COMMIT_TIMEOUT_MS)
      : ''
  let committed: string
  try {
    committed = await run(
      exec,
      root,
      'git',
      literal('commit', ...(amend ? ['--amend'] : []), '-m', message, '--', ...paths),
      COMMIT_TIMEOUT_MS,
    )
  } catch (error) {
    if (untracked.length > 0) await untrackAgain(exec, root, untracked, error as Error)
    throw error
  }
  return [added, committed].filter(Boolean).join('\n')
}

export interface RecasedPaths {
  /** The old spellings, which on disk are the files of `to`. */
  from: string[]
  to: string[]
}

/** The paths to commit that are gone only in name: the disk finds a selected file under them. */
export async function findRecasedPaths(
  root: string,
  files: readonly ChangedFile[],
  paths: readonly string[],
): Promise<RecasedPaths> {
  const selected = buildSelectedPaths(files)
  const from: string[] = []
  const to = new Set<string>()
  for (const path of paths) {
    if (selected.exact.has(path)) continue
    for (const alias of selected.folded.get(foldGitPath(path)) ?? []) {
      if (!(await isSameDirectoryEntry(root, path, alias))) continue
      from.push(path)
      to.add(alias)
      break
    }
  }
  return { from, to: [...to] }
}

// Finds selected deleted paths (and covered-directory rename old paths) that cannot be passed to
// `git commit -- <paths>` because a directory now occupies the path or a non-directory occupies
// one of its ancestors on disk.
async function findDirectoryConflictRemovals(
  root: string,
  files: readonly ChangedFile[],
  coveredDirectoryOldPaths: ReadonlySet<string>,
): Promise<string[]> {
  const removals = new Set<string>(coveredDirectoryOldPaths)
  const selectedNonDeleted = new Set(
    files.filter((file) => file.status !== 'deleted').map((file) => file.path),
  )
  for (const file of files) {
    if (file.status !== 'deleted') continue
    if (selectedNonDeleted.has(file.path)) continue
    const diskKind = await inspectDeletedDiskEntry(root, file.path)
    if (diskKind === 'directory' || diskKind === 'ancestor-blocked') {
      removals.add(file.path)
    }
  }
  return [...removals]
}

async function isUnbornHead(exec: Exec, root: string): Promise<boolean> {
  const result = await exec('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], {
    cwd: root,
    timeoutMs: COMMIT_TIMEOUT_MS,
  })
  return result.failure === null && result.code !== 0
}

/** Whether a merge or cherry-pick is under way, in which git refuses to commit only some files. */
export async function isPicking(exec: Exec, root: string): Promise<boolean> {
  for (const ref of ['MERGE_HEAD', 'CHERRY_PICK_HEAD']) {
    const args = ['rev-parse', '--quiet', '--verify', ref]
    const result = await exec('git', args, { cwd: root, timeoutMs: COMMIT_TIMEOUT_MS })
    if (result.failure === null && result.code === 0) return true
  }
  return false
}

/**
 * Commits `files` in an isolated temporary index (`GIT_INDEX_FILE`) when direct
 * `git commit -- <paths>` would fail or mutate the real index prematurely: case-only renames
 * (where disk still resolves the old name) and tracked file/directory replacements (where the
 * deleted path is now a directory or blocked by a file ancestor on disk). Leaves the user's real
 * index untouched until the commit succeeds, then syncs only the committed paths.
 */
async function commitInIsolatedIndex(
  exec: Exec,
  root: string,
  message: string,
  files: readonly ChangedFile[],
  recased: RecasedPaths,
  directoryConflictRemovals: readonly string[],
  options?: { amend?: boolean },
): Promise<string> {
  const amend = options?.amend === true
  const git = (args: string[], env?: NodeJS.ProcessEnv): Promise<string> =>
    run(exec, root, 'git', args, COMMIT_TIMEOUT_MS, env)
  const read = async (args: string[]): Promise<string> =>
    expectOk(`git ${args[0]}`, await exec('git', args, { cwd: root, timeoutMs: COMMIT_TIMEOUT_MS }))
      .stdout

  const selectedNonDeleted = new Set(
    files.filter((file) => file.status !== 'deleted').map((file) => file.path),
  )
  const recasedFromSet = new Set(recased.from)
  const recasedToSet = new Set(recased.to)
  const forceRemoveSet = new Set<string>([...recased.from, ...directoryConflictRemovals])
  const presentSet = new Set<string>()
  for (const file of files) {
    if (file.status === 'deleted') {
      if (!selectedNonDeleted.has(file.path) && !recasedToSet.has(file.path)) {
        forceRemoveSet.add(file.path)
      }
      continue
    }
    if (
      file.status === 'renamed' &&
      file.oldPath !== null &&
      !selectedNonDeleted.has(file.oldPath) &&
      !recasedToSet.has(file.oldPath)
    ) {
      forceRemoveSet.add(file.oldPath)
    }
    if (!recasedFromSet.has(file.path)) {
      presentSet.add(file.path)
    }
  }
  const forceRemove = [...forceRemoveSet]
  const present = [...presentSet]

  // Preserve staged executable modes from the real index for regular files, which filesystems
  // without POSIX modes (e.g. Windows) cannot infer from disk.
  const knownPaths = [...new Set([...recased.to, ...present])]
  const knownSet = new Set(knownPaths)
  const entries =
    knownPaths.length > 0
      ? await read(literal('ls-files', '--stage', '-z', '--', ...knownPaths))
      : ''
  const known = entries.split('\0').flatMap((entry) => {
    const [, mode, oid, stage, path] = /^(\d+) ([0-9a-f]+) (\d)\t([^]*)$/.exec(entry) ?? []
    return (mode === '100644' || mode === '100755') &&
      oid &&
      path &&
      stage === '0' &&
      knownSet.has(path)
      ? ['--cacheinfo', mode, oid, path]
      : []
  })

  const unborn = await isUnbornHead(exec, root)
  const folder = await mkdtemp(join(tmpdir(), 'kettu-commit-'))
  let committed: string
  try {
    const env = { GIT_INDEX_FILE: join(folder, 'index') }
    if (!unborn) {
      // Build the temporary index fresh from HEAD rather than copying `.git/index` so racy-git
      // stat checks never skip re-hashing a same-size, same-tick working-tree edit.
      await git(['read-tree', 'HEAD'], env)
    }
    if (forceRemove.length > 0) {
      await git(literal('update-index', '--force-remove', '--', ...forceRemove), env)
    }
    if (known.length > 0 || present.length > 0) {
      await git(
        literal(
          'update-index',
          '--add',
          '--remove',
          '--replace',
          ...known,
          ...(present.length > 0 ? ['--', ...present] : []),
        ),
        env,
      )
    }
    committed = await git(['commit', ...(amend ? ['--amend'] : []), '-m', message], env)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }

  // Sync only committed paths in the real index to the new HEAD. Removing deleted entries via
  // exact-path `update-index --force-remove` avoids matching unselected staged children when a
  // deleted file is now a directory on disk.
  if (forceRemove.length > 0) {
    await git(literal('update-index', '--force-remove', '--', ...forceRemove))
  }
  if (present.length > 0) {
    await git(literal('reset', '--quiet', 'HEAD', '--', ...present))
  }
  return committed
}

// A failed commit, such as one a hook refused, leaves the files it added untracked again.
// Dropping their index entries rather than resetting them to HEAD also restores a file that
// `git rm --cached` had untracked; `--force` drops one a hook changed after it was added.
async function untrackAgain(
  exec: Exec,
  root: string,
  paths: string[],
  failure: Error,
): Promise<void> {
  const args = literal('rm', '--cached', '--force', '--quiet', '--ignore-unmatch', '--', ...paths)
  try {
    await run(exec, root, 'git', args, COMMIT_TIMEOUT_MS)
  } catch (error) {
    throw new Error(`${failure.message}\n${(error as Error).message}`, { cause: error })
  }
}

export interface DiscardFilesOptions {
  /**
   * Optional pre-read set of non-submodule paths that simultaneously have a staged deletion
   * (`1 D.`) in the index and an exact same-path untracked file (`?`) in the working tree.
   * When omitted alongside `stagedDeletedUntrackedCandidates`, `discardFiles` probes `git status`
   * only for unselected deleted files whose path currently exists on disk as a non-directory.
   */
  stagedDeletedWithUntracked?: ReadonlySet<string>
  /**
   * Optional pre-read map from non-submodule staged deletions (`1 D.`) to non-directory untracked
   * paths (`?`) sharing the same case/Unicode-folded path. Non-exact entries are verified against
   * disk before opting into staged-only restore.
   */
  stagedDeletedUntrackedCandidates?: ReadonlyMap<string, readonly string[]>
}

/**
 * Puts `files` back as HEAD has them, from the repository root; new files are deleted.
 * When only a staged deletion (`1 D.`) is discarded while an unselected untracked file (`?`)
 * occupies the same on-disk directory entry (exact path or case/Unicode alias on case-insensitive
 * filesystems), only the index entry is restored (`--staged`) so the working-tree file is
 * preserved untouched.
 */
export async function discardFiles(
  exec: Exec,
  root: string,
  files: readonly ChangedFile[],
  options?: DiscardFilesOptions,
): Promise<string> {
  const remove: string[] = []
  const restore: string[] = []
  const clean: string[] = []
  const restoreTargets: DiscardRestoreTarget[] = []
  const deletedCandidates: ChangedFile[] = []
  for (const file of files) {
    switch (file.status) {
      case 'untracked':
        clean.push(file.path)
        break
      case 'added':
      case 'copied':
        remove.push(file.path)
        break
      case 'renamed':
        remove.push(file.path)
        if (file.oldPath !== null) {
          restore.push(file.oldPath)
          restoreTargets.push({ file, targetPath: file.oldPath })
        }
        break
      case 'conflicted':
        throw new Error(t('git.discardConflicted', { path: file.path }))
      case 'deleted':
        deletedCandidates.push(file)
        break
      default:
        restore.push(file.path)
        restoreTargets.push({ file, targetPath: file.path })
    }
  }

  const selected = buildSelectedPaths(files)
  const stagedOnlyCandidates: ChangedFile[] = []
  for (const file of deletedCandidates) {
    if (await isPathSelected(root, file.path, selected)) {
      restore.push(file.path)
      restoreTargets.push({ file, targetPath: file.path })
      continue
    }
    const diskKind = await inspectDeletedDiskEntry(root, file.path)
    if (diskKind === 'non-directory') {
      stagedOnlyCandidates.push(file)
    } else {
      restore.push(file.path)
      restoreTargets.push({ file, targetPath: file.path })
    }
  }

  const restoreStagedOnly: string[] = []
  const stagedOnlyTargets: DiscardRestoreTarget[] = []
  if (stagedOnlyCandidates.length > 0) {
    const exactPairedPaths = options?.stagedDeletedWithUntracked
    const candidateMap =
      options?.stagedDeletedUntrackedCandidates ??
      (exactPairedPaths !== undefined
        ? null
        : await readStagedDeletedUntrackedCandidates(
            exec,
            root,
            stagedOnlyCandidates.map((file) => file.path),
          ))
    for (const file of stagedOnlyCandidates) {
      const paired =
        (exactPairedPaths?.has(file.path) ?? false) ||
        (candidateMap !== null &&
          (await hasPairedUntrackedCandidate(root, file.path, candidateMap.get(file.path))))
      if (paired) {
        restoreStagedOnly.push(file.path)
        stagedOnlyTargets.push({ file, targetPath: file.path })
      } else {
        restore.push(file.path)
        restoreTargets.push({ file, targetPath: file.path })
      }
    }
  }

  await assertDiscardRestorePathsSafe(exec, root, files, restoreTargets, stagedOnlyTargets)
  const logs: string[] = []
  const uniqueRemove = [...new Set(remove)]
  const uniqueRestore = [...new Set(restore)]
  const restoreSet = new Set(uniqueRestore)
  const uniqueRestoreStagedOnly = [...new Set(restoreStagedOnly)].filter(
    (target) => !restoreSet.has(target),
  )
  const uniqueClean = [...new Set(clean)].filter((target) => !restoreSet.has(target))
  if (uniqueRemove.length > 0) {
    logs.push(
      await run(
        exec,
        root,
        'git',
        literal('rm', '-f', '--quiet', '--', ...uniqueRemove),
        DISCARD_TIMEOUT_MS,
      ),
    )
  }
  if (uniqueRestore.length > 0) {
    const args = literal(
      'restore',
      '--source=HEAD',
      '--staged',
      '--worktree',
      '--',
      ...uniqueRestore,
    )
    logs.push(await run(exec, root, 'git', args, DISCARD_TIMEOUT_MS))
  }
  if (uniqueRestoreStagedOnly.length > 0) {
    const args = literal('restore', '--source=HEAD', '--staged', '--', ...uniqueRestoreStagedOnly)
    logs.push(await run(exec, root, 'git', args, DISCARD_TIMEOUT_MS))
  }
  if (uniqueClean.length > 0) {
    logs.push(
      await run(
        exec,
        root,
        'git',
        literal('clean', '-f', '--', ...uniqueClean),
        DISCARD_TIMEOUT_MS,
      ),
    )
  }
  return logs.filter(Boolean).join('\n')
}

/** Creates a GitHub repository for the folder with gh, adds it as `origin` and pushes. */
export function publishRepository(
  exec: Exec,
  root: string,
  name: string,
  visibility: RepositoryVisibility,
): Promise<string> {
  if (!isRepositoryName(name)) {
    throw new Error(t('git.notRepositoryName', { name }))
  }
  return run(
    exec,
    root,
    'gh',
    ['repo', 'create', name, `--${visibility}`, `--source=${root}`, '--remote=origin', '--push'],
    PUBLISH_TIMEOUT_MS,
  )
}

export interface PullRequestDraft {
  /** The repository the pull request goes to, as `--repo` takes it. */
  repo: string
  /** The branch with the commits, as owner:branch when it lives in another repository. */
  head: string
  base: string
  title: string
  body: string
  draft: boolean
}

/** The last pull request URL that has a line of its own in gh's output. */
export function pullRequestUrlIn(log: string): string | null {
  const lines = log.split('\n').map((line) => line.trim())
  return lines.findLast((line) => GITHUB_PULL_REQUEST_URL.test(line)) ?? null
}

/** Opens a pull request with gh and returns its URL. */
export async function createPullRequest(
  exec: Exec,
  cwd: string,
  draft: PullRequestDraft,
): Promise<{ url: string; log: string }> {
  // The `--flag=value` form keeps a title that starts with a dash from reading as a flag.
  const log = await run(
    exec,
    cwd,
    'gh',
    [
      'pr',
      'create',
      `--repo=${draft.repo}`,
      `--head=${draft.head}`,
      `--base=${draft.base}`,
      `--title=${draft.title}`,
      `--body=${draft.body}`,
      ...(draft.draft ? ['--draft'] : []),
    ],
    CREATE_PR_TIMEOUT_MS,
  )
  const url = pullRequestUrlIn(log)
  if (!url) throw new Error(`${t('git.noPullRequestUrl')}\n${log}`.trim())
  return { url, log }
}

/** What a new pull request is known to be before gh can describe it. */
export function createdPullRequest(
  url: string,
  head: string,
  draft: { title: string; base: string; draft: boolean },
  at: number,
): PullRequest {
  const match = GITHUB_PULL_REQUEST_URL.exec(url)
  if (!match) throw new Error(t('git.notPullRequestUrl', { url }))
  return {
    url,
    owner: match[1]!,
    repo: match[2]!,
    number: Number(match[3]),
    title: draft.title,
    state: draft.draft ? 'draft' : 'open',
    head,
    base: draft.base,
    checks: { state: 'none', passed: 0, failed: 0, pending: 0, runs: [] },
    review: null,
    mergeable: 'unknown',
    updatedAt: at,
    author: null,
    createdAt: at,
    mergedAt: null,
    closedAt: null,
    additions: 0,
    deletions: 0,
    changedFiles: 0,
  }
}
