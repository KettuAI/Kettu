// The git and file system side of a session's worktree: creating it with its branch, inspecting
// what removing it would lose, and removing or recreating it. Nothing here fetches, removes
// changes the user was not shown, or changes the repository's config.

import { createHash, randomBytes } from 'node:crypto'
import {
  access,
  constants,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rmdir,
  stat,
  unlink,
} from 'node:fs/promises'
import path from 'node:path'
import type {
  WorktreeKeptRepository,
  WorktreeRepositoryInspection,
  WorktreeRepositoryRecord,
  WorktreeSavedCommits,
  WorktreeUnsavedCommits,
} from '@shared/git'
import type { Platform } from '@shared/platform'
import { HostError, invalidParams, notFound } from '../errors'
import { failureText, GIT_TIMEOUT_MS, type Exec, type ExecResult } from '../git/exec'
import { t } from '../i18n'
import { mapLimit } from '../map-limit'
import { canonicalizePath, folderName, isAbsolutePath, isInside, pathKey, samePath } from '../paths'
import { processControl, type ProcessControl } from '../process-tree'
import type { WorktreeRecord } from '../storage'
import {
  type AddRepositoryRequest,
  type BranchRename,
  type LinkedWorktreeResolution,
  type RecreateWorktreeOptions,
  type RemoveWorktreeOptions,
  type RemoveWorktreeResult,
  type WorktreeGit,
  type WorktreeInspection,
  type WorktreeRequest,
} from './api'
import { copyLocalFiles } from './copy'
import { dropEntries, gitError, ok, type ListedWorktree } from './stale-entries'
import { sameWorktreeState, worktreeHeld, worktreeUnsettled } from './held-work'
import {
  branchFromTemplate,
  checkWorktreeBase,
  checkWorktreeBranch,
  cleanSlug,
  folderNameFor,
  insideRoot,
  nameWithSuffix,
  slugOf,
} from './names'
import { SavedCommits, type LeavingCommit } from './saved-commits'
import { runSetup } from './setup'
import type { AgentDirCopy } from './agent-copies'
import {
  computeTaskFolderLayout,
  countContainerExtraFiles,
  formatTooManyReposMessage,
  groupByNestingLayers,
  inferTaskFolderProjectRoot,
  removeContainerSafely,
  resolveAddedRepositoryPath,
  resolveRequestedRepositories,
  selectWorktreeRepositories,
  sharePlainProjectEntries,
  sortDeepestFirst,
  TASK_FOLDER_CONCURRENCY,
  taskFolderNameFor,
} from './task-folder'
import { worktreeTurns } from './turns'
import { upstreamRef } from './upstream'

/** Checking out a large repository takes a while. */
export const WORKTREE_ADD_TIMEOUT_MS = 300_000
export const WORKTREE_REMOVE_TIMEOUT_MS = 120_000
const MAX_SUFFIX = 100
/** Names tried with random hex once every numbered one is taken. */
const RANDOM_SUFFIXES = 5
/** How often a create goes on with another name after Git found the one it chose taken. */
const MAX_LOST_NAMES = 20
/** What `git worktree add -b` says, in the C locale, when the branch was made meanwhile. */
const BRANCH_MADE_MEANWHILE_RE =
  /a branch named .* already exists|cannot lock ref .*(?:File exists|reference already exists)/i
/**
 * What Git says, in the C locale every command runs in, when it finds the record of a worktree
 * that another program is just adding: the file is there and still empty.
 */
const UNREADABLE_RECORD_RE =
  /failed to read '?(?:[^\r\n]*[\\/])?worktrees[\\/]([^\\/\r\n]+)[\\/]commondir/i
const DEFAULT_ADD_RETRY_DELAYS_MS = [100, 200, 400, 800] as const
/** Room for the pairs of several hundred worktrees with a few targets and two checks each. */
const MERGE_CHECK_CACHE_SIZE = 4096
const DEFAULT_REMOVE_RETRY_DELAYS_MS = [100, 200, 400, 800] as const
const RETRYABLE_WORKTREE_REMOVE_RE =
  /permission denied|resource busy|ebusy|directory not empty|failed to delete|unable to unlink|being used by another process/i

interface TakenNames {
  local: Set<string>
  remote: string[]
}

export interface WorktreeGitDeps {
  exec: Exec
  platform: Platform
  homeDir: string
  control?: ProcessControl
  now?: () => number
  /** Hex for a branch without a usable slug. */
  random?: () => string
  /** 遇到 Windows EBUSY 等临时占用时的重试退避间隔（毫秒），测试中可缩短。 */
  removeRetryDelaysMs?: readonly number[]
  /** The waits before an add is tried again after another worktree's record could not be read. */
  addRetryDelaysMs?: readonly number[]
  /** 可选路径规范化实现，默认使用 fs.realpath；测试模拟跨平台路径时可注入。 */
  realpath?: (value: string) => Promise<string>
  /** 可选读取目录 `.git` 指针文件的实现，默认读取磁盘文件；测试可注入。 */
  readDotGitPointer?: (dir: string) => Promise<string | null>
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

const COMMIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/

/** Extracts the raw `gitdir:` target from a linked worktree `.git` file, stripping UTF-8 BOM. */
export function parseDotGitPointer(content: string): string | null {
  const firstLine =
    content
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/, 1)[0]
      ?.trim() ?? ''
  const match = /^gitdir:\s*(.+)$/i.exec(firstLine)
  const target = match?.[1]?.trim() ?? ''
  return target === '' ? null : target
}

/**
 * Resolves a Git-reported path (from `.git` `gitdir:` or `git rev-parse`) against `baseDir`,
 * normalizing Windows backslashes, mixed separators, relative pointers, and MSYS `/c/...` paths.
 */
export function resolveGitPath(baseDir: string, rawPath: string, platform: Platform): string {
  const p = platform === 'win32' ? path.win32 : path.posix
  let cleaned = rawPath.replace(/^\uFEFF/, '').trim()
  if (platform === 'win32') {
    const msys = /^\/([A-Za-z])(?:\/(.*))?$/.exec(cleaned)
    if (msys) {
      cleaned = `${msys[1]!.toUpperCase()}:/${msys[2] ?? ''}`
    }
  }
  return p.resolve(baseDir, cleaned)
}

/** Verifies that `worktreePath` holds a valid linked-worktree `.git` file pointing to an existing directory. */
export async function verifyWorktreeDotGit(
  worktreePath: string,
  platform: Platform,
): Promise<{ ok: true; gitDir: string } | { ok: false; reason: string }> {
  const p = platform === 'win32' ? path.win32 : path.posix
  const dotGit = p.join(worktreePath, '.git')
  let info
  try {
    info = await lstat(dotGit)
  } catch {
    return { ok: false, reason: `Worktree at ${worktreePath} is missing .git metadata.` }
  }
  if (!info.isFile()) {
    return {
      ok: false,
      reason: `Worktree at ${worktreePath} does not contain a linked .git pointer file.`,
    }
  }
  let content: string
  try {
    content = await readFile(dotGit, 'utf8')
  } catch {
    return { ok: false, reason: `Could not read .git metadata at ${worktreePath}.` }
  }
  const pointer = parseDotGitPointer(content)
  if (pointer === null) {
    return { ok: false, reason: `Worktree .git file at ${worktreePath} has no gitdir pointer.` }
  }
  const gitDir = resolveGitPath(worktreePath, pointer, platform)
  try {
    const dirInfo = await stat(gitDir)
    if (!dirInfo.isDirectory()) {
      return {
        ok: false,
        reason: `Worktree gitdir ${gitDir} referenced by ${worktreePath} is not a directory.`,
      }
    }
  } catch {
    return {
      ok: false,
      reason: `Worktree gitdir ${gitDir} referenced by ${worktreePath} does not exist.`,
    }
  }
  return { ok: true, gitDir }
}

/** Normalizes a project-relative repository path with `/` separators; null if absolute or escaping. */
function normalizeRelativeRepoPath(value: string): string | null {
  if (value.includes('\0')) return null
  const slashed = value.replace(/\\/g, '/')
  if (slashed.startsWith('/') || /^[A-Za-z]:/.test(slashed)) return null
  const segments = slashed.split('/').filter((segment) => segment !== '' && segment !== '.')
  if (segments.length === 0 || segments.includes('..')) return null
  return segments.join('/')
}

/** True when a `.git` file's `gitdir:` pointer targets a linked worktree rather than a submodule. */
function isWorktreeGitdirPointer(pointer: string): boolean {
  const normalized = pointer.replace(/\\/g, '/').replace(/\/+$/, '')
  return /(?:^|\/)worktrees\/[^/]+$/i.test(normalized)
}

export function createWorktreeGit(deps: WorktreeGitDeps): WorktreeGit {
  const { exec, platform, homeDir } = deps
  const p = platform === 'win32' ? path.win32 : path.posix
  const control = deps.control ?? processControl(platform)
  const now = deps.now ?? Date.now
  const random = deps.random ?? (() => randomBytes(3).toString('hex'))
  const removeRetryDelaysMs = deps.removeRetryDelaysMs ?? DEFAULT_REMOVE_RETRY_DELAYS_MS
  const addRetryDelaysMs = deps.addRetryDelaysMs ?? DEFAULT_ADD_RETRY_DELAYS_MS
  // Paths in a worktree of a deep project easily pass MAX_PATH on Windows.
  const longPaths = platform === 'win32' ? ['-c', 'core.longpaths=true'] : []

  const sleep = (ms: number): Promise<void> =>
    ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms))

  function isRetryableWorktreeRemoveError(result: ExecResult): boolean {
    const text = `${result.stderr}\n${result.stdout}`
    // 显式被 git worktree lock 锁定的工作树绝不重试或绕过。
    if (/is locked/i.test(text)) return false
    return RETRYABLE_WORKTREE_REMOVE_RE.test(text)
  }

  async function resolveRepoRoot(targetPath: string): Promise<{
    canonicalPath: string
    canonicalRepoRoot: string
    isSubdir: boolean
  }> {
    const topRes = await git(targetPath, ['rev-parse', '--show-toplevel']).catch(() => null)
    const resolvedTop =
      topRes && ok(topRes) && topRes.stdout.trim() !== ''
        ? resolveGitPath(targetPath, topRes.stdout.trim(), platform)
        : null
    const canonicalPath = await canonical(targetPath).catch(() => p.resolve(targetPath))
    const canonicalTop = resolvedTop
      ? await canonical(resolvedTop).catch(() => resolvedTop)
      : canonicalPath
    const isSubdir = isInside(canonicalPath, canonicalTop, platform)
    return {
      canonicalPath,
      canonicalRepoRoot: isSubdir ? canonicalTop : canonicalPath,
      isSubdir,
    }
  }

  /**
   * Checks whether an unregistered leftover directory on disk is safe to delete.
   * Never deletes symlinks, the project/repo root, or any ancestor; only allows directories
   * inside a task-folder container, Kettu's managed worktree roots, or carrying a gitdir pointer.
   */
  async function isSafeLeftoverDir(
    repoPath: string,
    targetPath: string,
    containerRoot?: string,
  ): Promise<boolean> {
    let info
    try {
      info = await lstat(targetPath)
    } catch {
      return false
    }
    if (!info.isDirectory() || info.isSymbolicLink()) return false
    const { canonicalPath: canonicalRepo, canonicalRepoRoot } = await resolveRepoRoot(repoPath)
    const canonicalTarget = await canonical(targetPath).catch(() => p.resolve(targetPath))
    if (
      samePath(canonicalTarget, canonicalRepo, platform) ||
      isInside(canonicalRepo, canonicalTarget, platform) ||
      samePath(canonicalTarget, canonicalRepoRoot, platform) ||
      isInside(canonicalRepoRoot, canonicalTarget, platform)
    ) {
      return false
    }
    // 1. Inside the task-folder container.
    if (containerRoot) {
      const canonicalContainer = await canonical(containerRoot).catch(() => containerRoot)
      if (isInside(canonicalTarget, canonicalContainer, platform)) return true
    }
    // 2. Inside Kettu's default managed worktree roots (beside the repo root or ~/.kettu/worktrees).
    const repoName = folderName(canonicalRepoRoot, platform)
    const besideRoot = p.join(p.dirname(canonicalRepoRoot), `${repoName}-worktrees`)
    const canonicalHome = await canonical(homeDir).catch(() => homeDir)
    const homeRoot = p.join(canonicalHome, '.kettu', 'worktrees')
    if (
      isInside(canonicalTarget, besideRoot, platform) ||
      isInside(canonicalTarget, homeRoot, platform)
    ) {
      return true
    }
    // 3. Custom worktree root: verify the directory holds a linked worktree `.git` pointer file.
    try {
      const dotGit = p.join(canonicalTarget, '.git')
      const dotGitInfo = await lstat(dotGit)
      if (dotGitInfo.isFile()) {
        const content = await readFile(dotGit, 'utf8')
        if (content.trimStart().startsWith('gitdir:')) return true
      }
    } catch {
      // ignore
    }
    return false
  }

  function runWorktreeRemove(
    repoPath: string,
    worktreePath: string,
    force: readonly string[],
  ): Promise<ExecResult> {
    return inTurn([repoPath], () =>
      git(
        repoPath,
        [...longPaths, 'worktree', 'remove', ...force, '--', worktreePath],
        WORKTREE_REMOVE_TIMEOUT_MS,
      ),
    )
  }

  async function removeRegisteredWorktreeWithRetry(
    repoPath: string,
    worktreePath: string,
    force: readonly string[],
    containerRoot?: string,
  ): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      const result = await runWorktreeRemove(repoPath, worktreePath, force)
      if (ok(result)) return
      if (!isRetryableWorktreeRemoveError(result)) {
        throw gitError('git worktree remove', result)
      }
      // Windows 上 git worktree remove 可能已注销 Git 登记但因目录句柄占用而 rmdir 失败；
      // 若已不在 listWorktrees 中且目录仍在，改走安全残留目录清理（自带 EBUSY 重试）。
      if (!(await entryOf(repoPath, worktreePath))) {
        await prune(repoPath)
        if (await dropEmptiedLink(worktreePath)) return
        if (await isSafeLeftoverDir(repoPath, worktreePath, containerRoot)) {
          await removeContainerSafely(worktreePath, platform, {
            retryDelaysMs: removeRetryDelaysMs,
          })
          return
        }
        if (!(await isDirectory(worktreePath))) return
        throw gitError('git worktree remove', result)
      }
      if (attempt >= removeRetryDelaysMs.length) {
        throw gitError('git worktree remove', result)
      }
      await sleep(removeRetryDelaysMs[attempt]!)
    }
  }

  const git = (cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): Promise<ExecResult> =>
    exec('git', args, { cwd, timeoutMs })

  const savedCommits = new SavedCommits((cwd, args) => git(cwd, args), now)

  const realpathFn = deps.realpath ?? realpath
  const canonical = (value: string): Promise<string> =>
    canonicalizePath(value, platform, realpathFn)

  /** The folder all worktrees of the repository share, or null when `repo` is in none. */
  async function commonGitDir(repo: string): Promise<string | null> {
    const result = await git(repo, ['rev-parse', '--git-common-dir'])
    if (result.failure === 'timeout' || result.failure === 'killed') {
      throw gitError('git rev-parse', result)
    }
    const raw = ok(result) ? result.stdout.trim() : ''
    return raw === '' ? null : canonicalOrResolved(resolveGitPath(repo, raw, platform))
  }

  /** The only way to change a repository's worktrees; see `worktreeTurns`. */
  const inTurn = worktreeTurns(async (repo) =>
    pathKey((await commonGitDir(repo)) ?? (await canonicalOrResolved(repo)), platform),
  )

  async function readDotGitPointer(dir: string): Promise<string | null> {
    if (deps.readDotGitPointer) return deps.readDotGitPointer(dir)
    try {
      const dotGit = p.join(dir, '.git')
      const info = await lstat(dotGit)
      if (!info.isFile()) return null
      const content = await readFile(dotGit, 'utf8')
      return parseDotGitPointer(content)
    } catch {
      return null
    }
  }

  async function resolveCommit(cwd: string, rev: string): Promise<string | null> {
    if (rev === '' || rev.includes('\0')) return null
    const result = await git(cwd, [
      'rev-parse',
      '--verify',
      '--quiet',
      '--end-of-options',
      `${rev}^{commit}`,
    ])
    if (result.failure === null && result.code === 1) return null
    if (!ok(result)) throw gitError('git rev-parse', result)
    return result.stdout.trim() || null
  }

  async function branchHead(cwd: string, branch: string): Promise<string | null> {
    return resolveCommit(cwd, `refs/heads/${branch}`)
  }

  /** Branch names on any local or remote ref, folded on case-insensitive file systems. */
  async function takenNames(cwd: string): Promise<TakenNames> {
    const result = await git(cwd, [
      'for-each-ref',
      '--format=%(refname)',
      'refs/heads/',
      'refs/remotes/',
    ])
    if (!ok(result)) throw gitError('git for-each-ref', result)
    const local = new Set<string>()
    const remote: string[] = []
    for (const ref of result.stdout.split('\n')) {
      if (ref.startsWith('refs/heads/')) local.add(fold(ref.slice('refs/heads/'.length)))
      else if (ref.startsWith('refs/remotes/')) remote.push(fold(ref.slice('refs/remotes/'.length)))
    }
    return { local, remote }
  }

  // A ref whose name differs only in case is the same loose ref file on macOS and Windows.
  function fold(name: string): string {
    return platform === 'darwin' || platform === 'win32' ? name.toLowerCase() : name
  }

  function onRemote(taken: TakenNames, name: string): boolean {
    const key = fold(name)
    return taken.remote.some((ref) => ref.endsWith(`/${key}`))
  }

  function isTaken(
    taken: TakenNames,
    name: string,
    byPullRequest: ((branch: string) => boolean) | undefined,
  ): boolean {
    return taken.local.has(fold(name)) || onRemote(taken, name) || (byPullRequest?.(name) ?? false)
  }

  /** Whether the branch has an upstream in git's config, as a push with `-u` sets. */
  async function hasUpstream(cwd: string, branch: string): Promise<boolean> {
    for (const key of ['remote', 'merge']) {
      const result = await git(cwd, ['config', '--get', `branch.${branch}.${key}`])
      if (result.failure === null && result.code === 1) continue
      if (!ok(result)) throw gitError('git config', result)
      return true
    }
    return false
  }

  async function exists(target: string): Promise<boolean> {
    try {
      await lstat(target)
      return true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return false
      throw error
    }
  }

  async function isDirectory(target: string): Promise<boolean> {
    try {
      return (await stat(target)).isDirectory()
    } catch {
      return false
    }
  }

  async function dotGitKind(folder: string): Promise<'directory' | 'file' | null> {
    try {
      const info = await stat(p.join(folder, '.git'))
      if (info.isDirectory()) return 'directory'
      if (info.isFile()) return 'file'
      return null
    } catch {
      return null
    }
  }

  async function enclosingModuleRootsFor(folder: string): Promise<string[]> {
    const rev = await git(folder, ['rev-parse', '--absolute-git-dir', '--git-common-dir']).catch(
      () => null,
    )
    if (!rev || !ok(rev)) return []
    const lines = rev.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    const roots: string[] = []
    const seen = new Set<string>()
    for (const raw of lines.slice(0, 2)) {
      const candidate = p.join(resolveGitPath(folder, raw, platform), 'modules')
      if (!(await isDirectory(candidate))) continue
      const resolved = await canonical(candidate).catch(() => null)
      if (resolved === null) continue
      const key = pathKey(resolved, platform)
      if (seen.has(key)) continue
      seen.add(key)
      roots.push(resolved)
    }
    return roots
  }

  /**
   * Verifies that an explicitly requested repository path inside `canonicalOwnerRoot` is a real
   * Git repository or submodule root (not a plain subfolder, linked worktree, or external gitdir).
   */
  async function isValidExplicitProjectRepo(
    resolved: string,
    canonicalOwnerRoot: string,
    getEnclosingModuleRoots: () => Promise<string[]>,
  ): Promise<boolean> {
    if (!(await isDirectory(resolved))) return false
    const entryKind = await dotGitKind(resolved)
    if (entryKind === null) return false

    const rev = await git(resolved, [
      'rev-parse',
      '--show-toplevel',
      '--absolute-git-dir',
      '--git-common-dir',
    ]).catch(() => null)
    if (!rev || !ok(rev)) return false

    const lines = rev.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    if (lines.length < 3) return false

    const [rawTopLevel, rawGitDir, rawCommonDir] = lines
    const resolveFromRepo = (value: string): string => resolveGitPath(resolved, value, platform)
    const [canonicalTop, canonicalGitDir, canonicalCommonDir] = await Promise.all([
      canonical(resolveFromRepo(rawTopLevel!)).catch(() => null),
      canonical(resolveFromRepo(rawGitDir!)).catch(() => null),
      canonical(resolveFromRepo(rawCommonDir!)).catch(() => null),
    ])
    if (canonicalTop === null || canonicalGitDir === null || canonicalCommonDir === null) {
      return false
    }

    if (!samePath(canonicalTop, resolved, platform)) return false
    if (!samePath(canonicalGitDir, canonicalCommonDir, platform)) return false
    if (isInside(canonicalGitDir, canonicalOwnerRoot, platform)) return true
    if (entryKind === 'file') {
      const moduleRoots = await getEnclosingModuleRoots()
      if (moduleRoots.some((root) => isInside(canonicalGitDir, root, platform))) return true
    }
    return false
  }

  async function listWorktrees(projectPath: string): Promise<ListedWorktree[]> {
    const result = await git(projectPath, ['worktree', 'list', '--porcelain', '-z'])
    if (!ok(result)) throw gitError('git worktree list', result)
    const listed: ListedWorktree[] = []
    let current: ListedWorktree | null = null
    for (const field of result.stdout.split('\0')) {
      if (field.startsWith('worktree ')) {
        current = {
          path: field.slice('worktree '.length),
          head: null,
          branch: null,
          bare: false,
          detached: false,
          prunable: false,
        }
        listed.push(current)
      } else if (current && field.startsWith('HEAD ')) {
        const oid = field.slice('HEAD '.length).trim()
        // All zeros is a branch without a commit.
        current.head = COMMIT_OID_RE.test(oid) && !/^0+$/.test(oid) ? oid : null
      } else if (current && field.startsWith('branch refs/heads/')) {
        current.branch = field.slice('branch refs/heads/'.length)
      } else if (current && field === 'bare') {
        current.bare = true
      } else if (current && field === 'detached') {
        current.detached = true
      } else if (current && (field === 'prunable' || field.startsWith('prunable '))) {
        current.prunable = true
      }
    }
    return Promise.all(
      listed.map(async (entry) => ({
        ...entry,
        path: await canonical(entry.path).catch(() => entry.path),
      })),
    )
  }

  /** Git's entry of the worktree recorded at `target`, which may lead there through a link. */
  async function entryOf(repo: string, target: string): Promise<ListedWorktree | undefined> {
    const real = await canonicalOrResolved(target)
    return (await listWorktrees(repo))
      .slice(1)
      .find(({ path: at }) => samePath(at, real, platform) || samePath(at, target, platform))
  }

  /** Git empties a folder that a link leads to, but fails on the link: drops both once empty. */
  async function dropEmptiedLink(target: string): Promise<boolean> {
    try {
      if (!(await lstat(target)).isSymbolicLink()) return false
      await rmdir(await canonical(target))
      await unlink(target)
      return true
    } catch {
      return false
    }
  }

  /**
   * 通过真实 Git 元数据校验目标目录是否为有效的 linked worktree：
   * 1. 利用 `git rev-parse --show-toplevel --absolute-git-dir --git-common-dir` 区分主工作树/submodule 与 linked worktree；
   * 2. 利用 `git worktree list --porcelain -z` 交叉核验该目录仍有效登记在主仓中，并读取主仓路径、分支与 HEAD；
   * 3. 识别断裂或脱离登记的 `.git` worktree 指针，返回 `invalid` 避免静默错绑或误建项目。
   */
  async function resolveLinkedWorktree(targetPath: string): Promise<LinkedWorktreeResolution> {
    const requestedPath = await canonical(targetPath).catch(() => p.resolve(targetPath))
    const rev = await git(requestedPath, [
      'rev-parse',
      '--show-toplevel',
      '--absolute-git-dir',
      '--git-common-dir',
    ])
    if (!ok(rev)) {
      const pointer = await readDotGitPointer(requestedPath)
      if (pointer !== null && isWorktreeGitdirPointer(pointer)) {
        return {
          kind: 'invalid',
          reason: 'The .git pointer refers to a missing or broken Git worktree.',
        }
      }
      if (/not a git repository:\s*.*worktrees[\\/][^\\/\r\n]+[\\/]?$/im.test(rev.stderr)) {
        return {
          kind: 'invalid',
          reason: 'The Git worktree metadata is missing or broken.',
        }
      }
      return { kind: 'not_linked_worktree' }
    }

    const lines = rev.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    if (lines.length < 3) return { kind: 'not_linked_worktree' }
    const [rawTopLevel, rawGitDir, rawCommonDir] = lines
    const resolveFromRequested = (value: string): string =>
      resolveGitPath(requestedPath, value, platform)
    const [toplevel, gitDir, commonDir] = await Promise.all([
      canonical(resolveFromRequested(rawTopLevel!)).catch(() => resolveFromRequested(rawTopLevel!)),
      canonical(resolveFromRequested(rawGitDir!)).catch(() => resolveFromRequested(rawGitDir!)),
      canonical(resolveFromRequested(rawCommonDir!)).catch(() =>
        resolveFromRequested(rawCommonDir!),
      ),
    ])

    // 主工作树或 submodule 的 gitDir 与 commonDir 相同，均不属于 linked worktree。
    if (samePath(gitDir, commonDir, platform)) {
      return { kind: 'not_linked_worktree' }
    }
    if (!isInside(gitDir, commonDir, platform)) {
      return {
        kind: 'invalid',
        reason: 'The Git worktree metadata does not match its common repository directory.',
      }
    }

    let listed: ListedWorktree[]
    try {
      listed = await listWorktrees(toplevel)
    } catch (error) {
      return {
        kind: 'invalid',
        reason: error instanceof Error ? error.message : String(error),
      }
    }
    if (listed.length === 0) {
      return {
        kind: 'invalid',
        reason: 'Git did not report any registered worktrees for this repository.',
      }
    }
    const mainEntry = listed[0]!
    const matched = listed.slice(1).find((entry) => samePath(entry.path, toplevel, platform))
    if (!matched) {
      if (samePath(mainEntry.path, toplevel, platform)) {
        return { kind: 'not_linked_worktree' }
      }
      return {
        kind: 'invalid',
        reason:
          'This folder is not registered as an active linked worktree in its main repository.',
      }
    }
    if (matched.prunable) {
      return {
        kind: 'invalid',
        reason: 'This linked worktree is marked prunable in Git metadata.',
      }
    }

    const branch = matched.detached ? null : matched.branch
    const headOid = matched.head ?? (await resolveCommit(toplevel, 'HEAD').catch(() => null))
    const defaultResolved = mainEntry.bare
      ? null
      : await resolveDefaultBase(mainEntry.path).catch(() => null)
    let base: string
    let baseOid: string | null
    if (defaultResolved !== null) {
      base = defaultResolved.base
      baseOid = defaultResolved.baseOid
      if (headOid !== null) {
        const mb = await git(mainEntry.path, ['merge-base', defaultResolved.baseOid, headOid])
        const mergedOid = ok(mb) ? mb.stdout.trim() : ''
        if (COMMIT_OID_RE.test(mergedOid)) baseOid = mergedOid
      }
    } else {
      base = branch ?? 'HEAD'
      baseOid = headOid
    }

    return {
      kind: 'linked_worktree',
      mainRepoPath: mainEntry.path,
      worktreePath: matched.path,
      requestedPath,
      branch,
      headOid,
      base,
      baseOid,
      bareMain: mainEntry.bare,
    }
  }

  async function rootFor(projectPath: string, root: string | null): Promise<string> {
    if (root !== null) {
      await mkdir(root, { recursive: true })
      return canonical(root)
    }
    const name = folderName(projectPath, platform)
    const beside = p.join(p.dirname(projectPath), `${name}-worktrees`)
    try {
      await mkdir(beside, { recursive: true })
      await access(beside, constants.W_OK)
      return await canonical(beside)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EACCES' && code !== 'EPERM' && code !== 'EROFS') throw error
    }
    const hash = createHash('sha256')
      .update(pathKey(projectPath, platform))
      .digest('hex')
      .slice(0, 8)
    const fallback = p.join(homeDir, '.kettu', 'worktrees', `${name}-${hash}`)
    await mkdir(fallback, { recursive: true })
    return canonical(fallback)
  }

  async function symbolicRefShort(cwd: string, ref: string): Promise<string | null> {
    const result = await git(cwd, ['symbolic-ref', '--quiet', '--short', ref])
    if (!ok(result)) return null
    const value = result.stdout.trim()
    return value === '' ? null : value
  }

  async function isInsideWorkTree(cwd: string): Promise<boolean> {
    const result = await git(cwd, ['rev-parse', '--is-inside-work-tree'])
    return ok(result) && result.stdout.trim() === 'true'
  }

  async function pickLocalOrRemote(
    repo: string,
    branchName: string,
    remote: string | null,
  ): Promise<{ base: string; baseOid: string } | null> {
    const localRef = `refs/heads/${branchName}`
    const remoteRef = remote !== null ? `refs/remotes/${remote}/${branchName}` : null
    const [localOid, remoteOid] = await Promise.all([
      resolveCommit(repo, localRef),
      remoteRef !== null ? resolveCommit(repo, remoteRef) : Promise.resolve(null),
    ])
    if (localOid !== null && remoteOid !== null && remote !== null) {
      if (localOid === remoteOid) {
        return { base: branchName, baseOid: localOid }
      }
      // Prefer the remote-tracking ref when the local default branch is stale behind it.
      if (await isAncestor(repo, localOid, remoteOid).catch(() => false)) {
        return { base: `${remote}/${branchName}`, baseOid: remoteOid }
      }
      // Keep unpushed local commits when the local default branch is strictly ahead of remote.
      if (await isAncestor(repo, remoteOid, localOid).catch(() => false)) {
        return { base: branchName, baseOid: localOid }
      }
      return { base: `${remote}/${branchName}`, baseOid: remoteOid }
    }
    if (remoteOid !== null && remote !== null) {
      return { base: `${remote}/${branchName}`, baseOid: remoteOid }
    }
    if (localOid !== null) {
      return { base: branchName, baseOid: localOid }
    }
    return null
  }

  async function primaryRemote(repo: string): Promise<string | null> {
    const remotesResult = await git(repo, ['remote'])
    const remotes = ok(remotesResult)
      ? remotesResult.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
      : []
    return remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0]! : null
  }

  /**
   * Resolves a repository's default branch ref and commit: primary remote `HEAD`, then `main`,
   * then `master`, falling back to current `HEAD` branch or commit. Returns `null` outside a
   * committed Git repository.
   */
  async function resolveDefaultBase(
    repo: string,
  ): Promise<{ base: string; baseOid: string } | null> {
    if (!(await isInsideWorkTree(repo))) return null

    const remote = await primaryRemote(repo)

    if (remote !== null) {
      const symResult = await git(repo, ['symbolic-ref', '--quiet', `refs/remotes/${remote}/HEAD`])
      if (ok(symResult)) {
        const target = symResult.stdout.trim()
        const prefix = `refs/remotes/${remote}/`
        if (target.startsWith(prefix)) {
          const branchName = target.slice(prefix.length)
          if (branchName !== '') {
            const found = await pickLocalOrRemote(repo, branchName, remote)
            if (found) return found
          }
        }
      }
    }

    for (const candidate of ['main', 'master']) {
      const found = await pickLocalOrRemote(repo, candidate, remote)
      if (found) return found
    }

    const headBranch = await symbolicRefShort(repo, 'HEAD')
    if (headBranch) {
      const branchOid = await resolveCommit(repo, `refs/heads/${headBranch}`)
      if (branchOid !== null) return { base: headBranch, baseOid: branchOid }
    }

    const headOid = await resolveCommit(repo, 'HEAD')
    if (headOid !== null) return { base: 'HEAD', baseOid: headOid }

    return null
  }

  /**
   * Resolves the repository's currently checked-out branch (e.g. `dev`) when HEAD points to a
   * committed branch, falling back cleanly to `resolveDefaultBase` when HEAD is detached or on an
   * unborn branch. Returns `null` outside a committed Git repository.
   */
  async function resolveCurrentOrDefaultBase(
    repo: string,
  ): Promise<{ base: string; baseOid: string } | null> {
    if (!(await isInsideWorkTree(repo))) return null

    const headBranch = await symbolicRefShort(repo, 'HEAD')
    if (headBranch) {
      const branchOid = await resolveCommit(repo, `refs/heads/${headBranch}`)
      if (branchOid !== null) return { base: headBranch, baseOid: branchOid }
    }

    return resolveDefaultBase(repo)
  }

  /**
   * Validates and resolves an explicit base branch/ref against the repository's refs.
   * Resolves `HEAD` to the checked-out branch name when on a branch (keeping `'HEAD'` when
   * detached), prefers local branches (`refs/heads/...`), then remote-tracking refs, then
   * tags/commits via `rev-parse`.
   */
  async function resolveExplicitBase(
    repo: string,
    rawBase: string,
  ): Promise<{ base: string; baseOid: string } | null> {
    const checked = checkWorktreeBase(rawBase)
    if (checked === 'HEAD') {
      const headBranch = await symbolicRefShort(repo, 'HEAD')
      if (headBranch) {
        const branchOid = await resolveCommit(repo, `refs/heads/${headBranch}`)
        if (branchOid !== null) return { base: headBranch, baseOid: branchOid }
      }
      const headOid = await resolveCommit(repo, 'HEAD')
      return headOid !== null ? { base: 'HEAD', baseOid: headOid } : null
    }
    if (checked.startsWith('refs/')) {
      const oid = await resolveCommit(repo, checked)
      return oid !== null ? { base: checked, baseOid: oid } : null
    }
    const localOid = await resolveCommit(repo, `refs/heads/${checked}`)
    if (localOid !== null) return { base: checked, baseOid: localOid }

    const remoteDirectOid = await resolveCommit(repo, `refs/remotes/${checked}`)
    if (remoteDirectOid !== null) return { base: checked, baseOid: remoteDirectOid }

    const remote = await primaryRemote(repo)
    if (remote !== null) {
      const remotePrefixed = `${remote}/${checked}`
      const remoteOid = await resolveCommit(repo, `refs/remotes/${remotePrefixed}`)
      if (remoteOid !== null) return { base: remotePrefixed, baseOid: remoteOid }
    }

    const fallbackOid = await resolveCommit(repo, checked)
    return fallbackOid !== null ? { base: checked, baseOid: fallbackOid } : null
  }

  async function defaultBase(projectPath: string): Promise<string | null> {
    const resolved = await resolveDefaultBase(projectPath)
    return resolved?.base ?? null
  }

  /**
   * Resolves the base ref for one repository inside a task folder: prefers `preferred` when
   * supplied, then falls back to the repository's currently checked-out branch (or default branch
   * when detached).
   */
  async function resolveRepoBase(
    repo: string,
    preferred?: string,
  ): Promise<{ base: string; baseOid: string; matchedPreferred: boolean }> {
    if (preferred !== undefined) {
      const matched = await resolveExplicitBase(repo, preferred)
      if (matched !== null) return { ...matched, matchedPreferred: true }
    }

    const resolved = await resolveCurrentOrDefaultBase(repo)
    if (resolved !== null) return { ...resolved, matchedPreferred: false }

    throw invalidParams(t('worktree.repoUnborn', { path: repo }))
  }

  function wantedBranch(
    request: Pick<WorktreeRequest, 'branch' | 'text' | 'template' | 'type' | 'issue'>,
  ): string {
    if (request.branch !== undefined && request.branch.trim() !== '') {
      return checkWorktreeBranch(request.branch.trim())
    }
    const slug = slugOf(request.text) || `session-${random().slice(0, 6)}`
    return checkWorktreeBranch(
      branchFromTemplate(request.template, { slug, type: request.type, issue: request.issue }),
    )
  }

  /** The names to try for a new branch, in order: as wanted, numbered, then with random hex. */
  function* branchCandidates(wanted: string): Generator<string> {
    yield wanted
    for (let n = 2; n <= MAX_SUFFIX; n++) yield nameWithSuffix(wanted, String(n))
    for (let n = 0; n < RANDOM_SUFFIXES; n++) yield nameWithSuffix(wanted, random().slice(0, 6))
  }

  /**
   * Makes the folder, or returns false when something is there. Only one caller can make it, so
   * creates that run at the same time, in this process or another, never share a folder and
   * undoing a failed one never removes another's worktree.
   */
  async function claimFolder(folder: string): Promise<boolean> {
    try {
      await mkdir(folder)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
      throw error
    }
  }

  /** Folders Git lists as worktrees, which it refuses to reuse even once they are gone from disk. */
  async function registeredFolders(repo: string): Promise<string[]> {
    const listed = await listWorktrees(repo).catch(() => [])
    return listed.slice(1).map((entry) => entry.path)
  }

  interface WorktreePreAddState {
    branchExistedBefore: boolean
    worktreeRegisteredBefore: boolean
    dirExistedBefore: boolean
  }

  interface RollbackWorktreeTarget extends WorktreePreAddState {
    repo: string
    path: string
    baseOid: string
    worktreeAddSucceeded: boolean
    restoreEmptyDir?: boolean
  }

  async function canonicalOrResolved(targetPath: string): Promise<string> {
    try {
      return await canonical(targetPath)
    } catch {
      const parent = p.dirname(targetPath)
      if (parent !== targetPath) {
        const canonicalParent = await canonical(parent).catch(() => null)
        if (canonicalParent !== null) return p.join(canonicalParent, p.basename(targetPath))
      }
      return p.resolve(targetPath)
    }
  }

  async function hasLocalBranch(repoPath: string, branch: string): Promise<boolean> {
    const result = await git(repoPath, ['for-each-ref', '--format=%(refname)', 'refs/heads/'])
    // Fail closed so rollback never deletes a branch unless we proved it did not exist beforehand.
    if (!ok(result)) return true
    const key = fold(branch)
    for (const ref of result.stdout.split(/\r?\n/)) {
      if (ref.startsWith('refs/heads/') && fold(ref.slice('refs/heads/'.length)) === key) {
        return true
      }
    }
    return false
  }

  async function captureWorktreePreAddState(
    repoPath: string,
    branch: string,
    targetPath: string,
  ): Promise<WorktreePreAddState> {
    const canonicalTarget = await canonicalOrResolved(targetPath)
    const [branchExistedBefore, listedBefore, dirExistedBefore] = await Promise.all([
      hasLocalBranch(repoPath, branch).catch(() => true),
      listWorktrees(repoPath).catch(() => null),
      exists(targetPath).catch(() => true),
    ])
    const worktreeRegisteredBefore =
      listedBefore === null
        ? true
        : listedBefore
            .slice(1)
            .some(
              (entry) =>
                samePath(entry.path, canonicalTarget, platform) ||
                samePath(entry.path, targetPath, platform),
            )
    return { branchExistedBefore, worktreeRegisteredBefore, dirExistedBefore }
  }

  /**
   * Rolls back a single `git worktree add -b` attempt (including when a `post-checkout` hook fails
   * after Git already registered the worktree and created the branch). Only removes a registration
   * and branch proven to belong to this attempt, leaving pre-existing branches and unrelated
   * worktrees untouched.
   */
  async function rollbackAttemptedWorktree(
    target: RollbackWorktreeTarget,
    branch: string,
    options: { containerRoot?: string; ownedRoot?: string } = {},
  ): Promise<void> {
    const canonicalRepo = await canonical(target.repo).catch(() => p.resolve(target.repo))
    const canonicalTarget = await canonicalOrResolved(target.path)
    const listed = await listWorktrees(target.repo).catch(() => null)
    const findOwnWorktree = (
      entries: readonly ListedWorktree[] | null,
    ): ListedWorktree | undefined =>
      entries
        ?.slice(1)
        .find(
          (entry) =>
            !samePath(entry.path, canonicalRepo, platform) &&
            (samePath(entry.path, canonicalTarget, platform) ||
              samePath(entry.path, target.path, platform)),
        )

    const ownWorktree = findOwnWorktree(listed)
    const ownWorktreeOwned =
      !target.worktreeRegisteredBefore &&
      ownWorktree !== undefined &&
      (ownWorktree.branch === branch ||
        (ownWorktree.branch === null && ownWorktree.head === target.baseOid))

    const checkedOutElsewhere =
      listed === null
        ? true
        : listed.some(
            (entry) =>
              entry !== ownWorktree && entry.branch !== null && fold(entry.branch) === fold(branch),
          )

    // Verify branch ownership before unregistering the worktree so we never delete a pre-existing
    // or concurrently created branch when `git worktree add -b` failed before registering ours.
    const branchHeadBeforeDelete = await branchHead(target.repo, branch).catch(() => null)
    const branchOwnedByAttempt =
      !target.branchExistedBefore &&
      !checkedOutElsewhere &&
      branchHeadBeforeDelete !== null &&
      ((ownWorktreeOwned && ownWorktree?.branch === branch) ||
        (target.worktreeAddSucceeded && branchHeadBeforeDelete === target.baseOid))

    let worktreeRemoved = !ownWorktreeOwned
    if (ownWorktreeOwned && ownWorktree) {
      const removed = await runWorktreeRemove(target.repo, ownWorktree.path, ['--force']).catch(
        () => null,
      )
      if (removed && ok(removed)) {
        worktreeRemoved = true
      } else {
        // Fallback when `worktree remove` fails (e.g. missing `.git` pointer or Windows EBUSY):
        // safely remove our directory first, then retry removing or pruning the stale entry.
        const ownedRoot = options.ownedRoot ?? options.containerRoot
        if (await isSafeLeftoverDir(target.repo, ownWorktree.path, ownedRoot)) {
          await removeContainerSafely(ownWorktree.path, platform, {
            retryDelaysMs: removeRetryDelaysMs,
          }).catch(() => {})
        }
        const retryRemove = await runWorktreeRemove(target.repo, ownWorktree.path, [
          '--force',
        ]).catch(() => null)
        if (retryRemove && ok(retryRemove)) {
          worktreeRemoved = true
        } else {
          const afterDirClean = await listWorktrees(target.repo).catch(() => null)
          const stillOwn = afterDirClean === null ? ownWorktree : findOwnWorktree(afterDirClean)
          if (!stillOwn) {
            worktreeRemoved = true
          } else if (!(await exists(ownWorktree.path).catch(() => true))) {
            await prune(target.repo).catch(() => {})
            const afterPrune = await listWorktrees(target.repo).catch(() => null)
            worktreeRemoved = afterPrune !== null && findOwnWorktree(afterPrune) === undefined
          }
        }
      }
    } else if (
      !target.worktreeRegisteredBefore &&
      ownWorktree === undefined &&
      (!target.dirExistedBefore || target.restoreEmptyDir) &&
      (await isSafeLeftoverDir(target.repo, target.path, options.containerRoot))
    ) {
      await removeContainerSafely(target.path, platform, {
        retryDelaysMs: removeRetryDelaysMs,
      }).catch(() => {})
    }

    if (
      target.restoreEmptyDir &&
      worktreeRemoved &&
      !(await exists(target.path).catch(() => true))
    ) {
      await mkdir(target.path, { recursive: true }).catch(() => {})
    }

    if (branchOwnedByAttempt && worktreeRemoved) {
      // Re-check HEAD right before deleting so a concurrently moved branch is never dropped.
      const currentHead = await branchHead(target.repo, branch).catch(() => null)
      if (currentHead === branchHeadBeforeDelete) {
        await git(target.repo, ['branch', '-D', '--', branch]).catch(() => {})
      }
    }
  }

  /** Whether a failed add only met the record of another worktree that is still being written. */
  async function metUnreadableRecord(
    repo: string,
    targetPath: string,
    result: ExecResult,
  ): Promise<boolean> {
    if (result.failure !== null) return false
    const id = UNREADABLE_RECORD_RE.exec(result.stderr)?.[1]
    if (id === undefined) return false
    const commonDir = await commonGitDir(repo).catch(() => null)
    if (commonDir === null) return false
    const record = p.join(commonDir, 'worktrees', id)
    // Git takes its own record back when it fails, so one that is gone is no longer in the way.
    const pointer = await readFile(p.join(record, 'gitdir'), 'utf8').catch(() => '')
    if (pointer.trim() === '') return true
    const folder = p.dirname(resolveGitPath(record, pointer, platform))
    return !samePath(
      await canonicalOrResolved(folder),
      await canonicalOrResolved(targetPath),
      platform,
    )
  }

  /**
   * Clears what an add that met an unreadable record left behind: the branch, which Git makes
   * first. False when that is not certain to be this add's own and empty, or not known yet
   * because the record still cannot be read.
   */
  async function clearFailedAdd(
    target: Pick<RollbackWorktreeTarget, 'repo' | 'path' | 'baseOid' | 'branchExistedBefore'>,
    branch: string,
  ): Promise<boolean> {
    const listed = await listWorktrees(target.repo).catch(() => null)
    if (listed === null) return false
    const canonicalTarget = await canonicalOrResolved(target.path)
    if (listed.some((entry) => samePath(entry.path, canonicalTarget, platform))) return false
    const files = await readdir(target.path).catch((error: NodeJS.ErrnoException) =>
      error.code === 'ENOENT' ? [] : null,
    )
    if (files === null || files.length > 0) return false
    const head = await branchHead(target.repo, branch).catch(() => undefined)
    if (head === null) return true
    if (
      head !== target.baseOid ||
      target.branchExistedBefore ||
      listed.some((entry) => entry.branch !== null && fold(entry.branch) === fold(branch))
    ) {
      return false
    }
    const ref = `refs/heads/${branch}`
    const log = await git(target.repo, ['log', '-g', '--format=%gs', ref, '--'])
    if (!ok(log) || log.stdout.trim() !== `branch: Created from ${target.baseOid}`) return false
    return ok(await git(target.repo, ['update-ref', '-d', ref, target.baseOid]))
  }

  /**
   * Runs `git worktree add`, again after a short wait when it met a worktree that a program
   * outside Kettu is adding. `target` tells what a new branch's add may clear before that; an add
   * of an existing branch leaves nothing.
   */
  async function runWorktreeAdd(
    repo: string,
    targetPath: string,
    args: readonly string[],
    created?: { target: RollbackWorktreeTarget; branch: string },
  ): Promise<ExecResult> {
    return inTurn([repo], async () => {
      const add = (): Promise<ExecResult> =>
        git(repo, [...longPaths, ...args], WORKTREE_ADD_TIMEOUT_MS)
      const clear = async (): Promise<boolean> =>
        created === undefined || clearFailedAdd(created.target, created.branch)
      let result = await add()
      for (const delay of addRetryDelaysMs) {
        if (ok(result) || !(await metUnreadableRecord(repo, targetPath, result))) return result
        await sleep(delay)
        if (await clear()) result = await add()
      }
      if (!ok(result) && (await metUnreadableRecord(repo, targetPath, result))) await clear()
      return result
    })
  }

  async function createSingle(request: WorktreeRequest): Promise<WorktreeRecord> {
    const project = request.projectPath
    const {
      canonicalPath: canonicalProject,
      canonicalRepoRoot,
      isSubdir,
    } = await resolveRepoRoot(project)
    const repoRoot = isSubdir ? canonicalRepoRoot : project

    let base: string
    let baseOid: string
    if (request.base === undefined) {
      const resolved = await resolveCurrentOrDefaultBase(repoRoot)
      if (resolved === null) throw invalidParams(t('worktree.repoUnborn', { path: project }))
      base = resolved.base
      baseOid = resolved.baseOid
    } else {
      const resolved = await resolveExplicitBase(repoRoot, request.base)
      if (resolved === null)
        throw invalidParams(t('worktree.baseNotFound', { base: JSON.stringify(request.base) }))
      base = resolved.base
      baseOid = resolved.baseOid
    }

    const wanted = wantedBranch(request)
    const root = await rootFor(repoRoot, request.root)
    return inTurn([repoRoot], async () => {
      const taken = await takenNames(repoRoot)
      const registered = await registeredFolders(repoRoot)
      let lost = 0

      for (const branch of branchCandidates(wanted)) {
        checkWorktreeBranch(branch)
        if (isTaken(taken, branch, request.takenByPullRequest)) continue
        const folder = p.join(root, folderNameFor(branch, platform))
        if (!insideRoot(root, folder, platform)) throw invalidParams(t('worktree.outsideRoot'))
        if (registered.some((entry) => samePath(entry, folder, platform))) continue
        if (!(await claimFolder(folder))) continue
        const preAdd = await captureWorktreePreAddState(repoRoot, branch, folder)
        const attempt: RollbackWorktreeTarget = {
          repo: repoRoot,
          path: folder,
          baseOid,
          ...preAdd,
          dirExistedBefore: false,
          worktreeAddSucceeded: false,
        }
        const result = await runWorktreeAdd(
          repoRoot,
          folder,
          ['worktree', 'add', '-b', branch, '--', folder, baseOid],
          { target: attempt, branch },
        )
        if (!ok(result)) {
          await rollbackAttemptedWorktree(attempt, branch, { ownedRoot: root })
          // Only an empty folder goes, so nothing written there is lost.
          await rmdir(folder).catch(() => {})
          if (BRANCH_MADE_MEANWHILE_RE.test(result.stderr) && ++lost <= MAX_LOST_NAMES) continue
          throw gitError('git worktree add', result)
        }
        attempt.worktreeAddSucceeded = true
        try {
          const canonicalFolder = await canonical(folder)
          attempt.path = canonicalFolder
          const verified = await verifyWorktreeDotGit(canonicalFolder, platform)
          if (!verified.ok) {
            throw new HostError('git_error', verified.reason)
          }
          if (isSubdir) {
            const rel = p.relative(canonicalRepoRoot, canonicalProject)
            const mappedCwd = p.join(canonicalFolder, rel)
            await mkdir(mappedCwd, { recursive: true })
            const canonicalCwd = await canonical(mappedCwd).catch(() => mappedCwd)
            return { path: canonicalFolder, cwd: canonicalCwd, branch, base, baseOid }
          }
          return { path: canonicalFolder, branch, base, baseOid }
        } catch (error) {
          await rollbackAttemptedWorktree(attempt, branch, { ownedRoot: root })
          throw error
        }
      }
      throw new HostError(
        'conflict',
        t('worktree.namesTaken', { first: wanted, last: `${wanted}-${MAX_SUFFIX}` }),
      )
    })
  }

  async function rollbackTaskFolder(
    container: string,
    branch: string,
    attempted: readonly RollbackWorktreeTarget[],
  ): Promise<void> {
    const ordered = sortDeepestFirst(attempted, (entry) => entry.path, platform)
    await inTurn(
      ordered.map((entry) => entry.repo),
      async () => {
        for (const entry of ordered) {
          await rollbackAttemptedWorktree(entry, branch, { containerRoot: container })
        }
        await removeContainerSafely(container, platform, {
          retryDelaysMs: removeRetryDelaysMs,
        }).catch(() => {})
      },
    )
  }

  async function createTaskFolder(
    request: WorktreeRequest,
    ownerRoot: string,
    allProjectRepos: readonly string[],
    validRepos: readonly string[],
    requestedCanonical: readonly string[] | undefined,
    lost = 0,
  ): Promise<WorktreeRecord> {
    const selection = selectWorktreeRepositories({
      available: validRepos,
      requested: requestedCanonical,
      setting: request.defaultRepositories,
      platform,
    })
    if (!selection.ok) {
      if (selection.reason === 'too_many') {
        throw invalidParams(
          formatTooManyReposMessage({
            baseMessage: t('worktree.tooManyRepos'),
            available: validRepos,
            projectRoot: ownerRoot,
            platform,
          }),
        )
      }
      if (selection.reason === 'invalid' && selection.invalidPath) {
        const isKnownUnborn = allProjectRepos.some((repo) =>
          samePath(repo, selection.invalidPath!, platform),
        )
        throw invalidParams(
          isKnownUnborn
            ? t('worktree.repoUnborn', { path: selection.invalidPath })
            : t('worktree.repoNotInProject', { path: selection.invalidPath }),
        )
      }
      throw invalidParams(t('worktree.noValidRepos'))
    }

    const selected = selection.selected
    const explicitBase = request.base !== undefined ? checkWorktreeBase(request.base) : undefined
    const resolvedBases = await mapLimit(selected, TASK_FOLDER_CONCURRENCY, async (repo) => ({
      repo,
      ...(await resolveRepoBase(repo, explicitBase)),
    }))
    if (explicitBase !== undefined && !resolvedBases.some((entry) => entry.matchedPreferred)) {
      throw invalidParams(t('worktree.baseNotFound', { base: JSON.stringify(request.base) }))
    }
    const baseByKey = new Map(resolvedBases.map((entry) => [pathKey(entry.repo, platform), entry]))

    const wanted = wantedBranch(request)
    const root = await rootFor(ownerRoot, request.root)
    const projectName = folderName(ownerRoot, platform)
    const takenList = await mapLimit(selected, TASK_FOLDER_CONCURRENCY, (repo) => takenNames(repo))
    const registered = (
      await mapLimit(selected, TASK_FOLDER_CONCURRENCY, (repo) => registeredFolders(repo))
    ).flat()

    let chosenBranch: string | null = null
    let container: string | null = null
    for (const branch of branchCandidates(wanted)) {
      checkWorktreeBranch(branch)
      if (takenList.some((taken) => isTaken(taken, branch, request.takenByPullRequest))) continue
      const candidate = p.join(root, taskFolderNameFor(projectName, branch, platform))
      if (!insideRoot(root, candidate, platform)) throw invalidParams(t('worktree.outsideRoot'))
      if (
        registered.some(
          (entry) => samePath(entry, candidate, platform) || isInside(entry, candidate, platform),
        )
      ) {
        continue
      }
      if (!(await claimFolder(candidate))) continue
      chosenBranch = branch
      container = candidate
      break
    }
    if (chosenBranch === null || container === null) {
      throw new HostError(
        'conflict',
        t('worktree.namesTaken', { first: wanted, last: `${wanted}-${MAX_SUFFIX}` }),
      )
    }

    const canonicalContainer = await canonical(container)
    const layout = computeTaskFolderLayout({
      containerRoot: canonicalContainer,
      projectRoot: ownerRoot,
      sessionCwd: request.projectPath,
      repositories: selected,
      platform,
    })

    const created: WorktreeRepositoryRecord[] = []
    const attempted: RollbackWorktreeTarget[] = []
    const layers = groupByNestingLayers(layout.repositories, (entry) => entry.path, platform)
    let firstError: unknown = null
    let madeMeanwhile = false
    try {
      for (const layer of layers) {
        if (firstError !== null) break
        await mapLimit(layer, TASK_FOLDER_CONCURRENCY, async (entry) => {
          if (firstError !== null) return
          try {
            const info = baseByKey.get(pathKey(entry.repo, platform))!
            await mkdir(p.dirname(entry.path), { recursive: true })
            const canonicalEntryPath = await inTurn([entry.repo], async () => {
              if (firstError !== null) return null
              const preAdd = await captureWorktreePreAddState(entry.repo, chosenBranch, entry.path)
              if (firstError !== null) return null
              const attempt: RollbackWorktreeTarget = {
                repo: entry.repo,
                path: entry.path,
                baseOid: info.baseOid,
                ...preAdd,
                worktreeAddSucceeded: false,
              }
              attempted.push(attempt)
              const noRecurse = hasNestedChild(entry.path, layout.repositories)
                ? ['-c', 'submodule.recurse=false']
                : []
              const result = await runWorktreeAdd(
                entry.repo,
                entry.path,
                [
                  ...noRecurse,
                  'worktree',
                  'add',
                  '-b',
                  chosenBranch,
                  '--',
                  entry.path,
                  info.baseOid,
                ],
                { target: attempt, branch: chosenBranch },
              )
              if (!ok(result)) {
                if (BRANCH_MADE_MEANWHILE_RE.test(result.stderr)) madeMeanwhile = true
                throw gitError('git worktree add', result)
              }
              attempt.worktreeAddSucceeded = true
              const canonicalPath = await canonical(entry.path)
              attempt.path = canonicalPath
              const verified = await verifyWorktreeDotGit(canonicalPath, platform)
              if (!verified.ok) {
                throw new HostError('git_error', verified.reason)
              }
              return canonicalPath
            })
            if (canonicalEntryPath === null) return
            const recordEntry: WorktreeRepositoryRecord = {
              repo: entry.repo,
              path: canonicalEntryPath,
              base: info.base,
              baseOid: info.baseOid,
            }
            created.push(recordEntry)
          } catch (error) {
            firstError ??= error
          }
        })
      }
      if (firstError !== null) throw firstError

      // Preserve the original selection order in the stored record.
      const createdByKey = new Map(created.map((item) => [pathKey(item.repo, platform), item]))
      const orderedRepos = selected.map((repo) => createdByKey.get(pathKey(repo, platform))!)

      // When the project root itself is a plain folder (not a Git repository), share its top-level
      // non-repository files and directories into the container.
      const ownerIsRepo = allProjectRepos.some(
        (repo) => samePath(ownerRoot, repo, platform) || isInside(ownerRoot, repo, platform),
      )
      let agentCopies: AgentDirCopy[] = []
      if (!ownerIsRepo) {
        ;({ agentCopies } = await sharePlainProjectEntries({
          sourceDir: ownerRoot,
          targetDir: layout.projectRoot,
          repositoryRoots: allProjectRepos,
          platform,
          log: deps.log ? (level, message) => deps.log!(level, message) : undefined,
        }))
      }

      await mkdir(layout.cwd, { recursive: true })
      const canonicalCwd = await canonical(layout.cwd)
      const primary =
        orderedRepos.find(
          (item) =>
            samePath(request.projectPath, item.repo, platform) ||
            isInside(request.projectPath, item.repo, platform),
        ) ??
        (explicitBase !== undefined
          ? orderedRepos.find(
              (item) => baseByKey.get(pathKey(item.repo, platform))?.matchedPreferred,
            )
          : undefined) ??
        orderedRepos[0]!

      return {
        path: canonicalContainer,
        ...(samePath(canonicalCwd, canonicalContainer, platform) ? {} : { cwd: canonicalCwd }),
        branch: chosenBranch,
        base: primary.base,
        baseOid: primary.baseOid,
        repositories: orderedRepos,
        ...(agentCopies.length > 0 ? { agentCopies } : {}),
      }
    } catch (error) {
      await rollbackTaskFolder(canonicalContainer, chosenBranch, attempted)
      if (madeMeanwhile && lost < MAX_LOST_NAMES) {
        return createTaskFolder(
          request,
          ownerRoot,
          allProjectRepos,
          validRepos,
          requestedCanonical,
          lost + 1,
        )
      }
      throw error
    }
  }

  async function create(request: WorktreeRequest): Promise<WorktreeRecord> {
    if (request.base !== undefined) checkWorktreeBase(request.base)
    if (request.projectRepositories === undefined && request.repositories === undefined) {
      return createSingle(request)
    }

    const rawOwnerRoot = request.projectRoot ?? request.projectPath
    const canonicalOwnerRoot = await canonical(rawOwnerRoot).catch(() => null)
    const ownerRoot = canonicalOwnerRoot ?? p.resolve(rawOwnerRoot)
    const rawProjectRepos = request.projectRepositories ?? []
    const canonicalProjectRepos: string[] = []
    const seenProject = new Set<string>()
    for (const repo of rawProjectRepos) {
      const candidate = isAbsolutePath(repo, platform) ? repo : p.resolve(ownerRoot, repo)
      const resolved = await canonical(candidate).catch(() => candidate)
      const key = pathKey(resolved, platform)
      if (seenProject.has(key)) continue
      seenProject.add(key)
      canonicalProjectRepos.push(resolved)
    }

    const ignoredRepoKeys = new Set<string>()
    for (const raw of request.ignoreRepositories ?? []) {
      const normalized = normalizeRelativeRepoPath(raw)
      if (normalized === null) continue
      ignoredRepoKeys.add(platform === 'win32' ? normalized.toLowerCase() : normalized)
    }

    let requestedCanonical: string[] | undefined
    if (request.repositories !== undefined) {
      if (request.repositories.length === 0) {
        throw invalidParams(t('worktree.noValidRepos'))
      }
      const discoveredProjectRepos = [...canonicalProjectRepos]
      let enclosingModuleRootsPromise: Promise<string[]> | null = null
      const getEnclosingModuleRoots = (): Promise<string[]> => {
        enclosingModuleRootsPromise ??=
          canonicalOwnerRoot === null
            ? Promise.resolve([])
            : enclosingModuleRootsFor(canonicalOwnerRoot)
        return enclosingModuleRootsPromise
      }

      const resolvedRequested: string[] = []
      const seenRequested = new Set<string>()
      const admittedExplicitRepos: string[] = []

      for (const raw of request.repositories) {
        const trimmed = raw.trim()
        if (trimmed === '' || trimmed.includes('\0')) {
          throw invalidParams(t('worktree.repoNotInProject', { path: raw }))
        }
        let canonicalInput: string | null = null
        let normalizedInput: string
        if (isAbsolutePath(trimmed, platform)) {
          canonicalInput = await canonical(trimmed).catch(() => null)
          normalizedInput = canonicalInput ?? trimmed
        } else if (p.isAbsolute(trimmed)) {
          normalizedInput = trimmed
        } else {
          const joined = p.resolve(ownerRoot, trimmed)
          canonicalInput = await canonical(joined).catch(() => null)
          normalizedInput = canonicalInput ?? trimmed
        }

        const matched = resolveRequestedRepositories({
          available: discoveredProjectRepos,
          requested: [normalizedInput],
          projectRoot: ownerRoot,
          platform,
        })
        let resolvedRepo: string | null = null
        if (matched.ok) {
          resolvedRepo = matched.resolved[0] ?? null
        } else if (matched.reason === 'ambiguous') {
          throw invalidParams(
            `Repository "${matched.input}" matches multiple repositories in this project: ` +
              `${matched.candidates.join(', ')}. Specify a relative path or full path instead.`,
          )
        } else if (
          matched.reason === 'invalid' &&
          canonicalOwnerRoot !== null &&
          canonicalInput !== null
        ) {
          // Allow explicit sub-repositories beyond the 2-level shallow discovery limit once
          // canonical containment inside ownerRoot, project ignore rules, and Git metadata pass.
          const insideOwner = isInside(canonicalInput, canonicalOwnerRoot, platform)
          const isOwnerSelf =
            request.projectRepositories === undefined &&
            samePath(canonicalInput, canonicalOwnerRoot, platform)
          if (insideOwner || isOwnerSelf) {
            let allowed = true
            if (insideOwner) {
              const rel = normalizeRelativeRepoPath(p.relative(canonicalOwnerRoot, canonicalInput))
              const relKey = rel === null ? null : platform === 'win32' ? rel.toLowerCase() : rel
              if (
                rel === null ||
                rel.split('/').some((segment) => segment.toLowerCase() === '.git') ||
                (relKey !== null && ignoredRepoKeys.has(relKey))
              ) {
                allowed = false
              }
            }
            if (
              allowed &&
              (await isValidExplicitProjectRepo(
                canonicalInput,
                canonicalOwnerRoot,
                getEnclosingModuleRoots,
              ))
            ) {
              resolvedRepo = canonicalInput
              admittedExplicitRepos.push(canonicalInput)
            }
          }
        }

        if (resolvedRepo === null) {
          throw invalidParams(t('worktree.repoNotInProject', { path: raw }))
        }
        const key = pathKey(resolvedRepo, platform)
        if (seenRequested.has(key)) continue
        seenRequested.add(key)
        resolvedRequested.push(resolvedRepo)
      }

      for (const repo of admittedExplicitRepos) {
        const key = pathKey(repo, platform)
        if (seenProject.has(key)) continue
        seenProject.add(key)
        canonicalProjectRepos.push(repo)
      }
      requestedCanonical = resolvedRequested
    }

    // 显式指定了 repositories 时仅探测目标子仓库，避免多仓库目录下白跑几十个无关 git 进程。
    const probeTargets = requestedCanonical ?? canonicalProjectRepos
    const probed = await mapLimit(probeTargets, TASK_FOLDER_CONCURRENCY, async (repo) => {
      try {
        return (await resolveCurrentOrDefaultBase(repo)) !== null ? repo : null
      } catch {
        return null
      }
    })
    const validRepos = probed.filter((repo): repo is string => repo !== null)

    // Preserve the exact single-repository flow when the project has a single root repository.
    if (
      canonicalProjectRepos.length === 1 &&
      validRepos.length === 1 &&
      samePath(ownerRoot, validRepos[0]!, platform) &&
      (samePath(request.projectPath, validRepos[0]!, platform) ||
        isInside(request.projectPath, validRepos[0]!, platform)) &&
      (requestedCanonical === undefined ||
        (requestedCanonical.length === 1 &&
          samePath(requestedCanonical[0]!, validRepos[0]!, platform)))
    ) {
      return createSingle(request)
    }

    return createTaskFolder(
      request,
      ownerRoot,
      canonicalProjectRepos,
      validRepos,
      requestedCanonical,
    )
  }

  async function renameBranch(request: BranchRename): Promise<string | null> {
    const { projectPath: project, record, takenByPullRequest } = request
    const slug = cleanSlug(request.slug)
    if (slug === '') return null
    const current = checkWorktreeBranch(record.branch)
    const wanted = checkWorktreeBranch(
      branchFromTemplate(request.template, { slug, type: request.type, issue: request.issue }),
    )
    if (fold(wanted) === fold(current)) return null

    if (record.repositories && record.repositories.length > 0) {
      return renameTaskFolderBranch(record.repositories, current, wanted, takenByPullRequest)
    }

    if ((await branchHead(project, current)) !== record.baseOid) return null
    const listed = await listWorktrees(project)
    const checkedOut = listed.some(
      (entry) => entry.branch === current && samePath(entry.path, record.path, platform),
    )
    if (!checkedOut || (await hasUpstream(project, current))) return null
    const taken = await takenNames(project)
    if (onRemote(taken, current) || (takenByPullRequest?.(current) ?? false)) return null

    for (let n = 1; n <= MAX_SUFFIX; n++) {
      const branch = n === 1 ? wanted : `${wanted}-${n}`
      checkWorktreeBranch(branch)
      if (fold(branch) === fold(current)) return null
      if (isTaken(taken, branch, takenByPullRequest)) continue
      // Moves the worktree's HEAD with it; fails rather than overwrite a branch made meanwhile.
      const result = await git(project, ['branch', '-m', '--', current, branch])
      if (!ok(result)) throw gitError('git branch -m', result)
      return branch
    }
    return null
  }

  async function renameTaskFolderBranch(
    repositories: readonly WorktreeRepositoryRecord[],
    current: string,
    wanted: string,
    takenByPullRequest: ((branch: string) => boolean) | undefined,
  ): Promise<string | null> {
    if (takenByPullRequest?.(current)) return null
    const takenList: TakenNames[] = []
    for (const entry of repositories) {
      if ((await branchHead(entry.repo, current)) !== entry.baseOid) return null
      const listed = await listWorktrees(entry.repo)
      const checkedOut = listed.some(
        (wt) => wt.branch === current && samePath(wt.path, entry.path, platform),
      )
      if (!checkedOut || (await hasUpstream(entry.repo, current))) return null
      const taken = await takenNames(entry.repo)
      if (onRemote(taken, current)) return null
      takenList.push(taken)
    }

    for (let n = 1; n <= MAX_SUFFIX; n++) {
      const branch = n === 1 ? wanted : `${wanted}-${n}`
      checkWorktreeBranch(branch)
      if (fold(branch) === fold(current)) return null
      if (takenList.some((taken) => isTaken(taken, branch, takenByPullRequest))) continue
      const renamed: WorktreeRepositoryRecord[] = []
      try {
        for (const entry of repositories) {
          const result = await git(entry.repo, ['branch', '-m', '--', current, branch])
          if (!ok(result)) throw gitError('git branch -m', result)
          renamed.push(entry)
        }
        return branch
      } catch (error) {
        // Roll back any repositories already renamed so all repos stay on one branch name.
        for (const entry of renamed) {
          await git(entry.repo, ['branch', '-m', '--', branch, current]).catch(() => {})
        }
        throw error
      }
    }
    return null
  }

  function hasNestedChild(entryPath: string, allEntries: readonly { path: string }[]): boolean {
    return allEntries.some(
      (other) => other.path !== entryPath && isInside(other.path, entryPath, platform),
    )
  }

  function nestedChildRelPaths(
    parentPath: string,
    allEntries: readonly { path: string }[],
  ): Set<string> {
    const paths = new Set<string>()
    for (const other of allEntries) {
      if (!isInside(other.path, parentPath, platform)) continue
      const rel = p.relative(parentPath, other.path).replace(/\\/g, '/').replace(/\/+$/, '')
      if (rel !== '') paths.add(platform === 'win32' ? rel.toLowerCase() : rel)
    }
    return paths
  }

  async function isGitlinkInRepo(parentRepoPath: string, childPath: string): Promise<boolean> {
    const rel = p.relative(parentRepoPath, childPath).replace(/\\/g, '/').replace(/\/+$/, '')
    if (rel === '' || rel.startsWith('..') || p.isAbsolute(rel)) return false
    const result = await git(parentRepoPath, ['ls-files', '--stage', '--', rel])
    return ok(result) && result.stdout.startsWith('160000 ')
  }

  async function countEntries(
    worktree: string,
    managedChildPaths?: ReadonlySet<string>,
  ): Promise<number> {
    const result = await git(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    if (!ok(result)) throw gitError('git status', result)
    const fields = result.stdout.split('\0')
    let count = 0
    for (let i = 0; i < fields.length; i++) {
      const field = fields[i]!
      if (field === '') continue
      const isRenameOrCopy = field[0] === 'R' || field[0] === 'C'
      // Skip unstaged-only submodule dirtiness for child worktrees tracked independently in this
      // task folder; staged gitlink updates (`field[0] !== ' '`) are still counted.
      if (
        managedChildPaths &&
        managedChildPaths.size > 0 &&
        field[0] === ' ' &&
        field[1] === 'M' &&
        field.length > 3
      ) {
        const rel = field.slice(3).replace(/\\/g, '/').replace(/\/+$/, '')
        if (managedChildPaths.has(platform === 'win32' ? rel.toLowerCase() : rel)) continue
      }
      count++
      // A rename or copy is followed by the path it came from.
      if (isRenameOrCopy) i++
    }
    return count
  }

  async function isAncestor(cwd: string, a: string, b: string): Promise<boolean> {
    const result = await git(cwd, ['merge-base', '--is-ancestor', a, b])
    if (result.failure === null && result.code === 1) return false
    if (!ok(result)) throw gitError('git merge-base', result)
    return true
  }

  /** Least recently used first. A check still running is in it too, so callers share it. */
  const mergeChecks = new Map<string, Promise<boolean | null>>()

  /**
   * Answers a check of two commit ids, whose answer never changes, from memory when it ran before.
   * A check that failed to run is null: it counts as not merged and runs again the next time.
   */
  async function remembered(
    name: 'merge-tree' | 'cherry',
    check: (cwd: string, target: string, head: string) => Promise<boolean | null>,
    cwd: string,
    target: string,
    head: string,
  ): Promise<boolean> {
    const key = [name, cwd, target, head].join('\0')
    const answer = mergeChecks.get(key) ?? check(cwd, target, head)
    mergeChecks.delete(key)
    mergeChecks.set(key, answer)
    if (mergeChecks.size > MERGE_CHECK_CACHE_SIZE) {
      mergeChecks.delete(mergeChecks.keys().next().value!)
    }
    const forget = (): void => {
      if (mergeChecks.get(key) === answer) mergeChecks.delete(key)
    }
    try {
      const result = await answer
      if (result === null) forget()
      return result ?? false
    } catch (error) {
      forget()
      throw error
    }
  }

  /** Merging `head` into `target` changes nothing, as after a squash merge; null if it cannot tell. */
  async function mergesToNothing(
    cwd: string,
    target: string,
    head: string,
  ): Promise<boolean | null> {
    // Needs git 2.38, and an older git cannot tell; exit code 1 is a conflict, so not merged.
    const merged = await git(cwd, ['merge-tree', '--write-tree', target, head])
    if (merged.failure === null && merged.code === 1) return false
    if (!ok(merged)) return null
    const tree = await git(cwd, ['rev-parse', '--verify', '--quiet', `${target}^{tree}`])
    if (!ok(tree)) return null
    return merged.stdout.split('\n')[0]!.trim() === tree.stdout.trim()
  }

  /**
   * Every non-empty commit on `head` since `target` has an equivalent patch-id in `target`; null
   * if it cannot tell.
   */
  async function cherryPickedInto(
    cwd: string,
    target: string,
    head: string,
  ): Promise<boolean | null> {
    // `git cherry` skips merge commits, so decline this fallback if `target..head` contains any
    // merge commit whose changes were not already proven contained in `target` above.
    const merges = await git(cwd, ['rev-list', '--merges', '--max-count=1', `${target}..${head}`])
    if (!ok(merges)) return null
    if (merges.stdout.trim() !== '') return false
    const result = await git(cwd, ['cherry', target, head])
    if (!ok(result)) return null
    const lines = result.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
    return lines.length > 0 && lines.every((line) => line.startsWith('-'))
  }

  /** Whether `head` is in one of `targets`, by ancestry, as a squash merge or by cherry-pick. */
  async function mergedInto(
    repoPath: string,
    head: string,
    targets: readonly string[],
  ): Promise<boolean> {
    for (const target of targets) {
      if (await isAncestor(repoPath, head, target)) return true
    }
    // Seconds each in a large repository, so only when no target has the branch's own commits.
    for (const target of targets) {
      if (await remembered('merge-tree', mergesToNothing, repoPath, target, head)) return true
      if (await remembered('cherry', cherryPickedInto, repoPath, target, head)) return true
    }
    return false
  }

  /**
   * The commits checked out in the worktree that would be lost or forgotten with it: work done on
   * another branch, or on none, that is neither pushed nor merged. Null when there are none.
   */
  async function unsavedCommits(
    repoPath: string,
    own: ListedWorktree,
    oid: string,
    known: readonly string[],
  ): Promise<WorktreeUnsavedCommits | null> {
    const count = await git(repoPath, ['rev-list', '--count', oid, '--not', '--remotes', ...known])
    if (!ok(count)) throw gitError('git rev-list', count)
    const commits = Number(count.stdout.trim())
    if (commits === 0) return null
    // Work moved to another branch may have been merged somewhere else than the recorded base.
    const usual = await Promise.all(
      ['dev', 'develop', 'main', 'master'].map((name) =>
        resolveCommit(repoPath, `refs/remotes/origin/${name}`),
      ),
    )
    const targets = [...known, ...usual.filter((target): target is string => target !== null)]
    if (await mergedInto(repoPath, oid, [...new Set(targets)])) return null
    const loose = own.branch === null ? await savedCommits.loose(repoPath, oid, known) : null
    return (
      loose ?? {
        branch: own.branch ?? (await savedCommits.branchWith(repoPath, oid)),
        count: commits,
        commits: await savedCommits.list(repoPath, oid, known),
      }
    )
  }

  async function mergeTargets(repoPath: string, baseRefName: string): Promise<string[]> {
    const remoteOriginRef =
      !baseRefName.startsWith('refs/') &&
      !baseRefName.startsWith('origin/') &&
      baseRefName !== 'HEAD'
        ? `refs/remotes/origin/${baseRefName}`
        : null
    const targets = await Promise.all([
      resolveCommit(repoPath, baseRefName),
      upstreamRef((args) => git(repoPath, args), baseRefName, gitError).then((ref) =>
        ref === null ? null : resolveCommit(repoPath, ref),
      ),
      remoteOriginRef !== null ? resolveCommit(repoPath, remoteOriginRef) : Promise.resolve(null),
      resolveCommit(repoPath, 'refs/remotes/origin/HEAD'),
    ])
    return [...new Set(targets.filter((oid): oid is string => oid !== null))]
  }

  async function inspectOne(
    repoPath: string,
    worktreePath: string,
    branch: string,
    baseRefName: string,
    baseOid: string,
    containerRoot?: string,
    managedChildPaths?: ReadonlySet<string>,
  ): Promise<WorktreeInspection> {
    const folderThere = await isDirectory(worktreePath)
    if (!(await isDirectory(repoPath))) {
      if (!folderThere) {
        return {
          exists: false,
          branchExists: false,
          head: null,
          uncommitted: 0,
          unpushed: 0,
          merged: false,
          unreachable: true,
        }
      }
      throw new HostError('git_error', `Repository directory does not exist: ${repoPath}`)
    }
    // Git still knows what a folder that is gone had checked out.
    const own = await entryOf(repoPath, worktreePath)
    const there = folderThere && own !== undefined
    // 若 Git 登记已移除但 Kettu 托管目录仍残留在磁盘（例如先前 Windows EBUSY 半完成态），
    // 保持 exists: true 以便用户看见并重试清理残留目录。
    const leftoverThere =
      folderThere && !there && (await isSafeLeftoverDir(repoPath, worktreePath, containerRoot))
    const existsOnDisk = there || leftoverThere
    const head = await branchHead(repoPath, branch)
    const uncommitted = there ? await countEntries(worktreePath, managedChildPaths) : 0
    const targets = await mergeTargets(repoPath, baseRefName)
    // Commits the base already has locally are not lost with the branch either.
    const base = head === null ? await resolveCommit(repoPath, baseOid) : baseOid
    const known = [...new Set([...(base === null ? [] : [base]), ...targets])]
    let unpushed = 0
    let merged = false
    if (head !== null) {
      const count = await git(repoPath, [
        'rev-list',
        '--count',
        head,
        '--not',
        '--remotes',
        ...known,
      ])
      if (!ok(count)) throw gitError('git rev-list', count)
      unpushed = Number(count.stdout.trim()) || 0
      merged =
        (await isAncestor(repoPath, head, baseOid)) || (await mergedInto(repoPath, head, targets))
    }
    const checkout = own?.head ?? null
    const unsaved =
      own && checkout !== null && checkout !== head
        ? // The branch's own commits are counted with the branch.
          await unsavedCommits(repoPath, own, checkout, head === null ? known : [...known, head])
        : null
    return {
      exists: existsOnDisk,
      branchExists: head !== null,
      head,
      uncommitted,
      unpushed,
      merged,
      ...(checkout === null ? {} : { checkout }),
      ...(head !== null && unpushed > 0 && !merged
        ? { commits: await savedCommits.list(repoPath, head, known) }
        : {}),
      ...(unsaved || (there && checkout === null) ? { unsavedHead: true as const } : {}),
      ...(unsaved ? { unsaved } : {}),
      ...(folderThere && !there ? { unlisted: true as const } : {}),
      ...(!folderThere && !(await isDirectory(p.dirname(containerRoot ?? worktreePath)))
        ? { unreachable: true as const }
        : {}),
    }
  }

  async function inspect(projectPath: string, record: WorktreeRecord): Promise<WorktreeInspection> {
    if (!record.repositories || record.repositories.length === 0) {
      return inspectOne(projectPath, record.path, record.branch, record.base, record.baseOid)
    }
    const containerThere = await isDirectory(record.path)
    const repoStates: WorktreeRepositoryInspection[] = await mapLimit(
      record.repositories,
      TASK_FOLDER_CONCURRENCY,
      async (entry) => {
        const managedChildren = nestedChildRelPaths(entry.path, record.repositories!)
        const state = await inspectOne(
          entry.repo,
          entry.path,
          record.branch,
          entry.base,
          entry.baseOid,
          record.path,
          managedChildren.size > 0 ? managedChildren : undefined,
        )
        return { repo: entry.repo, path: entry.path, ...state }
      },
    )
    let extraFiles = 0
    if (containerThere) {
      const canonicalContainer = await canonical(record.path).catch(() => record.path)
      const canonicalProjectPath = await canonical(projectPath).catch(() => projectPath)
      const canonicalRepoPaths = await Promise.all(
        record.repositories.map((entry) => canonical(entry.path).catch(() => entry.path)),
      )
      const ownerIsRepo =
        record.repositories.some(
          (entry) =>
            samePath(canonicalProjectPath, entry.repo, platform) ||
            isInside(canonicalProjectPath, entry.repo, platform),
        ) || (await exists(p.join(canonicalProjectPath, '.git')))
      const sharedRoot = ownerIsRepo
        ? undefined
        : {
            sourceDir: canonicalProjectPath,
            targetDir: inferTaskFolderProjectRoot({
              containerRoot: canonicalContainer,
              projectRoot: canonicalProjectPath,
              sessionCwd: canonicalProjectPath,
              existingCwd: record.cwd
                ? await canonical(record.cwd).catch(() => record.cwd!)
                : canonicalContainer,
              repositories: record.repositories,
              platform,
            }),
          }
      extraFiles = await countContainerExtraFiles({
        containerRoot: canonicalContainer,
        repositoryPaths: canonicalRepoPaths,
        platform,
        ...(sharedRoot === undefined ? {} : { sharedRoot }),
        ...(record.agentCopies ? { agentCopies: record.agentCopies } : {}),
      })
    }
    const existsOnDisk = containerThere || repoStates.some((r) => r.exists)
    const branchExists = repoStates.some((r) => r.branchExists)
    const head = repoStates.find((r) => r.head !== null)?.head ?? null
    const uncommitted = repoStates.reduce((sum, r) => sum + r.uncommitted, 0) + extraFiles
    const unpushed = repoStates.reduce((sum, r) => sum + r.unpushed, 0)
    const withBranch = repoStates.filter((r) => r.branchExists)
    const merged = withBranch.length > 0 && withBranch.every((r) => r.merged)
    return {
      exists: existsOnDisk,
      branchExists,
      head,
      uncommitted,
      unpushed,
      merged,
      ...(repoStates.some((r) => r.unsavedHead) ? { unsavedHead: true as const } : {}),
      ...(repoStates.some((r) => r.unlisted) ? { unlisted: true as const } : {}),
      ...(repoStates.some((r) => r.unreachable) ? { unreachable: true as const } : {}),
      repositories: repoStates,
    }
  }

  async function deleteBranchSafely(
    repoPath: string,
    branch: string,
    head: string | null,
    merged: boolean,
    discard = false,
  ): Promise<boolean> {
    if (head === null) return true
    const deleted = await git(repoPath, ['branch', '-d', '--', branch])
    if (ok(deleted)) return true
    if (!merged && !discard) return false
    // Another worktree still has it checked out.
    const listed = await listWorktrees(repoPath)
    if (listed.some((entry) => entry.branch === branch)) return false
    // Squash-merged, or work the user threw away: delete only if it still points where it did.
    const ref = await git(repoPath, ['update-ref', '-d', `refs/heads/${branch}`, head])
    if (!ok(ref)) {
      throw new HostError(
        'conflict',
        t('worktree.branchDeleteFailed', { branch, reason: failureText(ref) }),
      )
    }
    return true
  }

  /** One turn holds the check and the removal, so nothing changes in between. */
  function remove(
    projectPath: string,
    record: WorktreeRecord,
    options: RemoveWorktreeOptions,
  ): Promise<RemoveWorktreeResult> {
    const repos = record.repositories?.length
      ? record.repositories.map((entry) => entry.repo)
      : [projectPath]
    return inTurn(repos, () => checkAndRemove(projectPath, record, options))
  }

  async function checkAndRemove(
    projectPath: string,
    record: WorktreeRecord,
    options: RemoveWorktreeOptions,
  ): Promise<RemoveWorktreeResult> {
    const state = await inspect(projectPath, record)
    const held = options.onlySettled
      ? worktreeUnsettled(state, options.finishLeftover)
      : options.confirmed
        ? null
        : worktreeHeld(state, options.finishLeftover)
    if (state.unsavedHead && !options.expected.unsavedHead) {
      throw new HostError('conflict', t('worktree.unsavedCommits'))
    }
    if (held !== null || !sameWorktreeState(state, options.expected, (at) => pathKey(at, platform)))
      throw new HostError('conflict', t('worktree.changedSinceInspected'))
    if (options.stillWanted?.() === false) {
      throw new HostError('conflict', t('worktree.changedSinceInspected'))
    }

    if (record.repositories && record.repositories.length > 0) {
      return removeTaskFolder(record, state, options)
    }

    const saved = await keepCommits(projectPath, record, state, options.branch)
    if (state.exists) {
      const own = await entryOf(projectPath, record.path)
      if (own && !samePath(own.path, await canonicalOrResolved(projectPath), platform)) {
        // Changed files go only when the user was shown them and they are still what was shown; a
        // single --force still leaves a locked worktree alone.
        const force = state.uncommitted > 0 ? ['--force'] : []
        await removeRegisteredWorktreeWithRetry(projectPath, record.path, force)
      } else if (await isSafeLeftoverDir(projectPath, record.path)) {
        // 半完成态恢复：Git 登记此前已被移除，但工作树目录仍残留在磁盘，带重试安全清理。
        await prune(projectPath, undefined, record.path)
        await removeContainerSafely(record.path, platform, {
          retryDelaysMs: removeRetryDelaysMs,
        })
      } else {
        throw new HostError('conflict', t('worktree.notOfProject'))
      }
    } else if (await isDirectory(projectPath)) {
      await prune(projectPath, undefined, record.path)
    }

    if (options.branch === 'keep') return { branchDeleted: false, ...saved }
    const branchDeleted = await deleteBranchSafely(
      projectPath,
      record.branch,
      state.head,
      state.merged,
      options.branch === 'discard',
    )
    return { branchDeleted, ...saved }
  }

  /**
   * Gives what the removal of a worktree takes the last way to away from a ref that keeps it for a
   * while, and refuses when another commit was checked out since `state` was read.
   */
  async function keepCommits(
    repo: string,
    at: { path: string; branch: string },
    state: Pick<WorktreeInspection, 'head' | 'merged' | 'checkout' | 'unsavedHead'>,
    removal: RemoveWorktreeOptions['branch'],
  ): Promise<{ saved?: WorktreeSavedCommits[] }> {
    if (!(await isDirectory(repo))) return {}
    const own = await entryOf(repo, at.path)
    if ((own?.head ?? undefined) !== state.checkout) {
      throw new HostError('conflict', t('worktree.changedSinceInspected'))
    }
    const leaving: LeavingCommit[] = []
    if (state.head !== null && (removal === 'discard' || (removal === 'delete' && state.merged))) {
      leaving.push({ oid: state.head, branch: at.branch, goes: true, tell: !state.merged })
    }
    if (state.checkout !== undefined) {
      const branch = own?.branch ?? at.branch
      const tell = state.unsavedHead === true
      leaving.push({ oid: state.checkout, branch, goes: false, tell })
    }
    const saved = await savedCommits.keep(repo, leaving)
    await savedCommits.sweep(repo).catch(() => {})
    return saved.length > 0 ? { saved } : {}
  }

  async function removeTaskFolder(
    record: WorktreeRecord,
    state: WorktreeInspection,
    options: RemoveWorktreeOptions,
  ): Promise<RemoveWorktreeResult> {
    const currentByKey = new Map(
      (state.repositories ?? []).map((entry) => [pathKey(entry.path, platform), entry]),
    )
    const ordered = sortDeepestFirst(record.repositories ?? [], (entry) => entry.path, platform)
    const kept: WorktreeKeptRepository[] = []
    const branchesToDelete: Array<{
      repo: string
      head: string | null
      merged: boolean
    }> = []
    let allBranchesDeleted = options.branch !== 'keep'
    // What stays is known first, so that nothing is saved, or told, of what is not removed.
    const going: typeof ordered = []
    for (const entry of ordered) {
      const uncommitted = currentByKey.get(pathKey(entry.path, platform))?.uncommitted ?? 0
      const nested = kept.some((item) => isInside(item.path, entry.path, platform))
      if (uncommitted === 0 && !nested) {
        going.push(entry)
        continue
      }
      const repo = folderName(entry.repo, platform)
      kept.push({
        repo: entry.repo,
        path: entry.path,
        reason:
          uncommitted > 0
            ? t('worktree.keptUncommitted', { repo, count: uncommitted })
            : t('worktree.keptNested', { repo }),
      })
    }
    // Every repository's before the first one goes, so a failure leaves the folder whole.
    const saved: WorktreeSavedCommits[] = []
    for (const entry of going) {
      const repoState = currentByKey.get(pathKey(entry.path, platform))
      if (!repoState) continue
      const at = { path: entry.path, branch: record.branch }
      saved.push(...((await keepCommits(entry.repo, at, repoState, options.branch)).saved ?? []))
    }

    for (const entry of going) {
      const repoState = currentByKey.get(pathKey(entry.path, platform))
      if (repoState?.exists) {
        const own = await entryOf(entry.repo, entry.path)
        if ((own?.head ?? undefined) !== repoState.checkout) {
          throw new HostError('conflict', t('worktree.changedSinceInspected'))
        }
        if (own && !samePath(own.path, await canonicalOrResolved(entry.repo), platform)) {
          await removeRegisteredWorktreeWithRetry(entry.repo, entry.path, [], record.path)
        } else if (await isSafeLeftoverDir(entry.repo, entry.path, record.path)) {
          await prune(entry.repo, undefined, entry.path)
          await removeContainerSafely(entry.path, platform, {
            retryDelaysMs: removeRetryDelaysMs,
          })
        } else {
          throw new HostError('conflict', t('worktree.notOfProject'))
        }
        const enclosingParent = ordered.find(
          (other) => other !== entry && isInside(entry.path, other.path, platform),
        )
        if (
          enclosingParent &&
          (await isDirectory(enclosingParent.path)) &&
          (await isGitlinkInRepo(enclosingParent.path, entry.path))
        ) {
          // Restore git's empty submodule mountpoint so removing or keeping the enclosing
          // superproject does not see a deleted submodule (`D <submod>`).
          await mkdir(entry.path, { recursive: true })
        }
      } else if (await isDirectory(entry.repo)) {
        await prune(entry.repo, undefined, entry.path)
      }

      if (options.branch !== 'keep') {
        branchesToDelete.push({
          repo: entry.repo,
          head: repoState?.head ?? null,
          merged: repoState?.merged ?? false,
        })
      }
    }

    // 当全部子仓均可移除时，先确认容器目录本身已成功删除（带 EBUSY 重试），再删除对应本地分支，
    // 防止容器 rmdir 报 EBUSY 失败时已把分支全部删光导致半完成撕裂状态。
    if (kept.length === 0) {
      await removeContainerSafely(record.path, platform, {
        retryDelaysMs: removeRetryDelaysMs,
      })
    }

    for (const item of branchesToDelete) {
      const deleted = await deleteBranchSafely(
        item.repo,
        record.branch,
        item.head,
        item.merged,
        options.branch === 'discard',
      )
      if (!deleted) allBranchesDeleted = false
    }

    const told = saved.length > 0 ? { saved } : {}
    if (kept.length === 0) return { branchDeleted: allBranchesDeleted, ...told }
    return { branchDeleted: false, kept, ...told }
  }

  async function addRepository(request: AddRepositoryRequest): Promise<WorktreeRepositoryRecord> {
    const { record } = request
    if (!record.repositories || record.repositories.length === 0) {
      throw invalidParams(t('worktree.notTaskFolder'))
    }
    const branch = checkWorktreeBranch(record.branch)
    const repo = await canonical(request.repositoryPath)
    const existing = record.repositories.find((item) => samePath(item.repo, repo, platform))
    if (existing) return existing

    let base: string
    let baseOid: string
    if (request.base !== undefined) {
      const explicit = await resolveExplicitBase(repo, request.base)
      if (explicit === null) {
        throw invalidParams(t('worktree.baseNotFound', { base: JSON.stringify(request.base) }))
      }
      base = explicit.base
      baseOid = explicit.baseOid
    } else {
      const resolved = await resolveRepoBase(repo, record.base)
      base = resolved.base
      baseOid = resolved.baseOid
    }
    const containerRoot = await canonical(record.path).catch(() => record.path)
    const targetPath = resolveAddedRepositoryPath({
      containerRoot,
      projectRoot: request.projectRoot,
      sessionCwd: request.sessionCwd,
      existingCwd: record.cwd ?? containerRoot,
      existingRepos: record.repositories,
      newRepo: repo,
      platform,
    })
    if (!insideRoot(containerRoot, targetPath, platform)) {
      throw invalidParams(t('worktree.outsideRoot'))
    }

    return inTurn([repo], async () => {
      // If a plain-folder symlink occupies `targetPath`, remove the symlink first; allow an existing
      // empty directory (such as a superproject's unpopulated submodule mountpoint), and refuse real
      // files or non-empty directories.
      let hadEmptyDir = false
      try {
        const info = await lstat(targetPath)
        if (info.isSymbolicLink()) {
          await unlink(targetPath)
        } else if (info.isDirectory()) {
          const entries = await readdir(targetPath)
          if (entries.length > 0) {
            throw new HostError('conflict', t('worktree.targetExists', { path: targetPath }))
          }
          hadEmptyDir = true
        } else {
          throw new HostError('conflict', t('worktree.targetExists', { path: targetPath }))
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
      }

      await mkdir(p.dirname(targetPath), { recursive: true })
      const preAdd = await captureWorktreePreAddState(repo, branch, targetPath)
      const attempt: RollbackWorktreeTarget = {
        repo,
        path: targetPath,
        baseOid,
        ...preAdd,
        worktreeAddSucceeded: false,
        restoreEmptyDir: hadEmptyDir,
      }
      const result = await runWorktreeAdd(
        repo,
        targetPath,
        ['worktree', 'add', '-b', branch, '--', targetPath, baseOid],
        { target: attempt, branch },
      )
      if (!ok(result)) {
        await rollbackAttemptedWorktree(attempt, branch, { containerRoot })
        throw gitError('git worktree add', result)
      }
      attempt.worktreeAddSucceeded = true
      try {
        const canonicalTarget = await canonical(targetPath)
        attempt.path = canonicalTarget
        const verified = await verifyWorktreeDotGit(canonicalTarget, platform)
        if (!verified.ok) {
          throw new HostError('git_error', verified.reason)
        }
        return {
          repo,
          path: canonicalTarget,
          base,
          baseOid,
        }
      } catch (error) {
        await rollbackAttemptedWorktree(attempt, branch, { containerRoot })
        throw error
      }
    })
  }

  /**
   * Checks a worktree target path before `recreate`: returns `'intact'` if it already holds valid
   * registered `.git` metadata, or removes a broken leftover directory lacking `.git` so `git
   * worktree add` can recreate cleanly (for example after Windows partial deletion).
   */
  async function prepareTargetForRecreate(
    repo: string,
    targetPath: string,
    containerRoot?: string,
  ): Promise<'intact' | 'ready'> {
    if (!(await exists(targetPath))) return 'ready'
    const verified = await verifyWorktreeDotGit(targetPath, platform)
    if (verified.ok) {
      const listed = await listWorktrees(repo).catch(() => [] as ListedWorktree[])
      const canonicalTarget = await canonical(targetPath).catch(() => targetPath)
      const registered = listed
        .slice(1)
        .some((entry) => !entry.prunable && samePath(entry.path, canonicalTarget, platform))
      if (registered) return 'intact'
    }
    if (await isSafeLeftoverDir(repo, targetPath, containerRoot)) {
      await removeContainerSafely(targetPath, platform, { retryDelaysMs: removeRetryDelaysMs })
    }
    return 'ready'
  }

  function recreateOne(
    repo: string,
    targetPath: string,
    branch: string,
    containerRoot?: string,
    config: readonly string[] = [],
  ): Promise<void> {
    return inTurn([repo], async () => {
      await prune(repo, undefined, targetPath)
      if ((await branchHead(repo, branch)) === null) {
        throw notFound(t('worktree.branchGone', { branch }))
      }
      const state = await prepareTargetForRecreate(repo, targetPath, containerRoot)
      if (state === 'intact') return
      if (containerRoot !== undefined) await mkdir(p.dirname(targetPath), { recursive: true })
      const result = await runWorktreeAdd(repo, targetPath, [
        ...config,
        'worktree',
        'add',
        '--',
        targetPath,
        branch,
      ])
      if (!ok(result)) throw gitError('git worktree add', result)
      const verified = await verifyWorktreeDotGit(targetPath, platform)
      if (!verified.ok) throw new HostError('git_error', verified.reason)
    })
  }

  async function recreate(
    projectPath: string,
    record: WorktreeRecord,
    options?: RecreateWorktreeOptions,
  ): Promise<AgentDirCopy[]> {
    checkWorktreeBranch(record.branch)
    if (!record.repositories || record.repositories.length === 0) {
      await recreateOne(projectPath, record.path, record.branch)
      if (record.cwd) await mkdir(record.cwd, { recursive: true })
      return []
    }

    await mkdir(record.path, { recursive: true })
    const layers = groupByNestingLayers(record.repositories, (entry) => entry.path, platform)
    for (const layer of layers) {
      await mapLimit(layer, TASK_FOLDER_CONCURRENCY, async (entry) => {
        const noRecurse = hasNestedChild(entry.path, record.repositories!)
          ? ['-c', 'submodule.recurse=false']
          : []
        await recreateOne(entry.repo, entry.path, record.branch, record.path, noRecurse)
      })
    }

    // Restore plain-folder root entries identically to initial creation; existing entries in the
    // container are skipped by sharePlainProjectEntries so recreation stays idempotent.
    const canonicalContainer = await canonical(record.path).catch(() => record.path)
    const canonicalProjectPath = await canonical(projectPath).catch(() => projectPath)
    const ownerRoot = await canonical(options?.projectRoot ?? projectPath).catch(
      () => options?.projectRoot ?? projectPath,
    )
    const allProjectRepos: string[] = []
    const seenRepos = new Set<string>()
    for (const repo of [
      ...(options?.projectRepositories ?? []),
      ...record.repositories.map((entry) => entry.repo),
    ]) {
      const candidate = p.isAbsolute(repo) ? repo : p.resolve(ownerRoot, repo)
      const resolved = await canonical(candidate).catch(() => candidate)
      const key = pathKey(resolved, platform)
      if (seenRepos.has(key)) continue
      seenRepos.add(key)
      allProjectRepos.push(resolved)
    }
    const ownerIsRepo =
      allProjectRepos.some(
        (repo) => samePath(ownerRoot, repo, platform) || isInside(ownerRoot, repo, platform),
      ) || (await exists(p.join(ownerRoot, '.git')))
    let agentCopies: AgentDirCopy[] = []
    if (!ownerIsRepo) {
      const targetProjectRoot = inferTaskFolderProjectRoot({
        containerRoot: canonicalContainer,
        projectRoot: ownerRoot,
        sessionCwd: canonicalProjectPath,
        existingCwd: record.cwd
          ? await canonical(record.cwd).catch(() => record.cwd!)
          : canonicalContainer,
        repositories: record.repositories,
        platform,
      })
      ;({ agentCopies } = await sharePlainProjectEntries({
        sourceDir: ownerRoot,
        targetDir: targetProjectRoot,
        repositoryRoots: allProjectRepos,
        platform,
        log: deps.log ? (level, message) => deps.log!(level, message) : undefined,
      }))
    }

    if (record.cwd) await mkdir(record.cwd, { recursive: true })
    return agentCopies
  }

  /**
   * Drops the entries of worktrees whose folders are gone, after giving their commits a ref. One
   * whose parent folder is missing too may be on a drive that is not there, so it stays, except
   * for `gone`, which the caller knows about. Only an entry of `gone` that cannot be dropped fails
   * it; the others have nothing to do with what the caller does, so they are logged.
   */
  async function prune(projectPath: string, record?: WorktreeRecord, gone?: string): Promise<void> {
    if (record?.repositories && record.repositories.length > 0) {
      const { path: folder } = record
      await mapLimit(record.repositories, TASK_FOLDER_CONCURRENCY, async (entry) =>
        prune(entry.repo, undefined, (await isDirectory(p.dirname(folder))) ? folder : undefined),
      )
      return
    }
    const folders = gone === undefined ? [] : [gone, await canonicalOrResolved(gone)]
    const asked = (entry: ListedWorktree): boolean =>
      folders.some(
        (folder) =>
          isInside(entry.path, folder, platform) || samePath(entry.path, folder, platform),
      )
    await inTurn([projectPath], async () => {
      const stale = (await listWorktrees(projectPath)).slice(1).filter((entry) => entry.prunable)
      const going: ListedWorktree[] = []
      for (const entry of stale) {
        if (asked(entry)) going.push(entry)
        else if (await isDirectory(p.dirname(entry.path))) going.push(entry)
      }
      await savedCommits.keep(
        projectPath,
        going.flatMap(({ head: oid, branch }) =>
          oid === null ? [] : [{ oid, branch: branch ?? 'detached', goes: false, tell: false }],
        ),
      )
      await dropEntries(going, going.length === stale.length, asked, {
        prune: () => git(projectPath, ['worktree', 'prune']),
        remove: (entry) => runWorktreeRemove(projectPath, entry.path, ['--force']),
        list: () => listWorktrees(projectPath),
        log: (message) => deps.log?.('warn', message),
      })
    })
  }

  async function isIntact(record: WorktreeRecord): Promise<boolean> {
    if (!(await isDirectory(record.path))) return false
    if (record.cwd && !(await isDirectory(record.cwd))) return false
    if (record.repositories && record.repositories.length > 0) {
      for (const entry of record.repositories) {
        if (!(await isDirectory(entry.path))) return false
        const verified = await verifyWorktreeDotGit(entry.path, platform)
        if (!verified.ok) return false
      }
      return true
    }
    return (await verifyWorktreeDotGit(record.path, platform)).ok
  }

  return {
    rootFor,
    defaultBase,
    resolveLinkedWorktree,
    create,
    renameBranch,
    copyLocalFiles: (projectPath, worktreePath, extra) =>
      copyLocalFiles(exec, platform, projectPath, worktreePath, extra),
    runSetup: (command, options) => runSetup(command, options, { platform, control, now }),
    inspect,
    remove,
    addRepository,
    recreate,
    prune: (projectPath, record) => prune(projectPath, record),
    sweepSaved: (repoPath) => savedCommits.sweep(repoPath),
    isIntact,
  }
}
