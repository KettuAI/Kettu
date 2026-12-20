// The writes the branch popover offers: pull, push, publishing and creating a pull request,
// switching branches, and committing or discarding changed files.
// Nothing here forces a push or merges; a branch that has diverged is refused before this runs.

import { lstat, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import {
  GITHUB_PULL_REQUEST_URL,
  isRepositoryName,
  isValidTagName,
  type ChangedFile,
  type PullRequest,
  type RepositoryVisibility,
} from '@shared/git'
import { t } from '../i18n'
import { insideRoot } from './details'
import { expectOk, failureText, type Exec, type ExecResult } from './exec'

export const SYNC_TIMEOUT_MS = 60_000
export const PUBLISH_TIMEOUT_MS = 120_000
export const CREATE_PR_TIMEOUT_MS = 60_000
export const SWITCH_TIMEOUT_MS = 60_000
/** Hooks run, so a commit may take a while. */
export const COMMIT_TIMEOUT_MS = 120_000
export const DISCARD_TIMEOUT_MS = 60_000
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
): Promise<string> {
  const result = await exec(file, args, { cwd, timeoutMs })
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
 * then nor `push.default` can send it somewhere else. When `to.tags` is non-empty, pushes the
 * branch and explicit `refs/tags/<name>` refspecs atomically (including lightweight tags).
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

function foldPath(path: string): string {
  return path.normalize('NFD').toLowerCase()
}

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
    const key = foldPath(file.path)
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
  const aliases = selected.folded.get(foldPath(candidateRel))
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
 * Ensures restoring `restoreTargets` from HEAD will neither overwrite/delete an unselected file,
 * symlink, or directory on disk nor drop an unselected staged file/directory conflict in the index.
 */
async function assertDiscardRestorePathsSafe(
  exec: Exec,
  root: string,
  files: readonly ChangedFile[],
  restoreTargets: readonly DiscardRestoreTarget[],
): Promise<void> {
  if (restoreTargets.length === 0) return

  const selected = buildSelectedPaths(files)
  for (const target of restoreTargets) {
    await inspectTargetOccupancy(root, target.targetPath, selected, discardTargetErrors(target))
  }

  // Also guard index-only D/F conflicts (e.g. a staged file deleted from the worktree) that
  // `git restore --source=HEAD --staged --worktree` would otherwise drop silently from the index.
  const stagedAdded = await readStagedAddedPaths(exec, root)
  if (stagedAdded.length === 0) return

  const unselectedStaged = new Set<string>()
  const unselectedDirPrefixes = new Set<string>()
  for (const stagedPath of stagedAdded) {
    if (selected.exact.has(stagedPath)) continue
    unselectedStaged.add(stagedPath)
    const segments = stagedPath.split('/')
    for (let i = 0; i < segments.length - 1; i++) {
      unselectedDirPrefixes.add(segments.slice(0, i + 1).join('/'))
    }
  }
  if (unselectedStaged.size === 0) return

  for (const target of restoreTargets) {
    const errors = discardTargetErrors(target)
    const segments = target.targetPath.split('/')
    for (let i = 0; i < segments.length - 1; i++) {
      const rel = segments.slice(0, i + 1).join('/')
      if (unselectedStaged.has(rel)) throw errors.ancestorOccupied(rel)
    }
    if (unselectedDirPrefixes.has(target.targetPath)) {
      throw errors.occupied()
    }
  }
}

/**
 * Commits the working tree state of `files`, from the repository root, and nothing else: the
 * index's other entries stay as they were. A rename takes its old path along, refusing when an
 * unselected file or folder occupies that old path.
 */
export async function commitFiles(
  exec: Exec,
  root: string,
  message: string,
  files: readonly ChangedFile[],
): Promise<string> {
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
      literal('commit', '-m', message, '--', ...paths),
      COMMIT_TIMEOUT_MS,
    )
  } catch (error) {
    if (untracked.length > 0) await untrackAgain(exec, root, untracked, error as Error)
    throw error
  }
  return [added, committed].filter(Boolean).join('\n')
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

/** Puts `files` back as HEAD has them, from the repository root; new files are deleted. */
export async function discardFiles(
  exec: Exec,
  root: string,
  files: readonly ChangedFile[],
): Promise<string> {
  const remove: string[] = []
  const restore: string[] = []
  const clean: string[] = []
  const restoreTargets: DiscardRestoreTarget[] = []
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
      default:
        restore.push(file.path)
        restoreTargets.push({ file, targetPath: file.path })
    }
  }
  await assertDiscardRestorePathsSafe(exec, root, files, restoreTargets)
  const logs: string[] = []
  const uniqueRemove = [...new Set(remove)]
  const uniqueRestore = [...new Set(restore)]
  const uniqueClean = [...new Set(clean)]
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
  /** The repository the pull request goes to, as owner/repo. */
  repo: string
  /** The branch with the commits, as owner:branch when it lives in another repository. */
  head: string
  base: string
  title: string
  body: string
  draft: boolean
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
  const url = log
    .split('\n')
    .map((line) => line.trim())
    .reverse()
    .find((line) => GITHUB_PULL_REQUEST_URL.test(line))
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
