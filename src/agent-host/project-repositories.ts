// The repositories of a project folder: the folder itself when it is in one, and the ones found in
// its first two levels. What was found is kept in memory and looked for again when a watched folder
// gains or loses an entry, so cloning or deleting a repository shows without any setting.

import { readdir, readFile, realpath as fsRealpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { parse as parseJsonc } from 'jsonc-parser'
import type { SuggestedFolder } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import { GIT_TIMEOUT_MS, type Exec } from './git/exec'
import { mapLimit } from './map-limit'
import { canonicalizePath, folderName, isAbsolutePath, isInside, pathKey } from './paths'
import { WatchedFolderGoneError, watchUntilGone, whenBack } from './watch-until-gone'
import { parseDotGitPointer, resolveGitPath } from './worktrees/git'

export const MAX_DISCOVERED_REPOSITORIES = 64
export const MAX_IGNORED_REPOSITORIES = 200
export const MAX_REMEMBERED_REPOSITORIES = 200
export const MAX_WORKSPACE_SUGGESTIONS = 32
export const DEEP_DISCOVERY_MAX_DEPTH = 6
export const DEEP_DISCOVERY_MAX_DIRS = 500
/** Common build artifact, cache, and dependency directories skipped during on-demand deep scans. */
export const DEEP_DISCOVERY_IGNORED_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  'vendor',
  'coverage',
  '__pycache__',
  'venv',
  'virtualenv',
  'pods',
  'deriveddata',
  'bower_components',
  'carthage',
  'obj',
  'storybook-static',
  'htmlcov',
  'pytest_cache',
])
const MAX_WORKSPACE_FILES = 8
const MAX_WORKSPACE_BYTES = 256 * 1024
const MAX_DOT_GIT_FILE_BYTES = 4096
const PROBE_CONCURRENCY = 8
const DEEP_PROGRESS_INTERVAL_MS = 60
const DEEP_PROGRESS_DIR_STEP = 16
/** Folders looked into at most, so a folder of thousands of folders stays cheap. */
const MAX_PROBED_FOLDERS = 2_000
/** Plain first-level folders watched besides the project folder itself. */
const MAX_WATCHED_FOLDERS = 32
const RESCAN_DEBOUNCE_MS = 1_000
const SKIPPED_FOLDER = 'node_modules'
/** Paths checked per `git check-ignore` call, short of any command-line limit. */
const IGNORE_BATCH = 100

export interface Discovery {
  /** Whether the project folder is in a repository, its own or one of a folder above it. */
  inRepository: boolean
  /** The repositories found, relative to the project folder with `/` separators, sorted. */
  repositories: string[]
  /** More were found than the limit, which kept the first ones. */
  truncated: boolean
  /** Absolute plain first-level folders, where a new repository may appear. */
  plainFolders: string[]
}

export interface DiscoverOptions {
  platform: Platform
  /** Relative paths of found repositories to leave out, as the project stores them. */
  ignore?: readonly string[]
  /** Runs git, to leave out the repositories the project's own repository ignores. */
  exec?: Exec
  limit?: number
}

const api = (platform: Platform): path.PlatformPath =>
  platform === 'win32' ? path.win32 : path.posix

/**
 * A relative path as `ignoreRepositories` stores it: `/` separators, no `.` segments and no
 * trailing separator. Null for an absolute path, an empty one or one that leaves the folder.
 */
export function normalizeRepositoryPath(value: string): string | null {
  if (value.includes('\0')) return null
  const slashed = value.replace(/\\/g, '/')
  if (slashed.startsWith('/') || /^[A-Za-z]:/.test(slashed)) return null
  const segments = slashed.split('/').filter((segment) => segment !== '' && segment !== '.')
  if (segments.length === 0 || segments.includes('..')) return null
  return segments.join('/')
}

function relativeKey(value: string, platform: Platform): string {
  return platform === 'win32' ? value.toLowerCase() : value
}

/** What `.git` in a folder is: a folder of its own history, a file of a linked one, or none. */
export async function gitEntry(folder: string): Promise<'directory' | 'file' | null> {
  try {
    const info = await stat(path.join(folder, '.git'))
    return info.isDirectory() ? 'directory' : 'file'
  } catch {
    return null
  }
}

/** Whether `folder` is in a work tree, found as git finds it: a `.git` in it or a folder above. */
export async function isInRepository(folder: string, platform: Platform): Promise<boolean> {
  const p = api(platform)
  let current = folder
  for (;;) {
    if ((await gitEntry(current)) !== null) return true
    const parent = p.dirname(current)
    if (parent === current) return false
    current = parent
  }
}

async function readDotGitPointerFile(folder: string, platform: Platform): Promise<string | null> {
  const dotGit = api(platform).join(folder, '.git')
  try {
    const info = await stat(dotGit)
    if (!info.isFile() || info.size === 0 || info.size > MAX_DOT_GIT_FILE_BYTES) return null
    return parseDotGitPointer(await readFile(dotGit, 'utf8'))
  } catch {
    return null
  }
}

async function readFirstLine(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath)
    if (!info.isFile() || info.size === 0 || info.size > MAX_DOT_GIT_FILE_BYTES) return null
    const line = (await readFile(filePath, 'utf8')).replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0]
    const trimmed = line?.trim() ?? ''
    return trimmed === '' ? null : trimmed
  } catch {
    return null
  }
}

async function pathStatExists(target: string): Promise<boolean> {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

/** Linked worktree gitdirs always contain `commondir` and `gitdir` files; submodule gitdirs do not. */
async function isLinkedWorktreeGitDir(gitDir: string, platform: Platform): Promise<boolean> {
  const p = api(platform)
  return (
    (await pathStatExists(p.join(gitDir, 'commondir'))) ||
    (await pathStatExists(p.join(gitDir, 'gitdir')))
  )
}

/**
 * Finds whether `folder` lies inside a repository and resolves the existing `.git/modules` roots
 * belonging to that enclosing repository (including its common dir when `folder` is a worktree).
 */
async function resolveEnclosingRepository(
  folder: string,
  platform: Platform,
): Promise<{ inRepository: boolean; moduleRoots: string[] }> {
  const p = api(platform)
  let current = folder
  let enclosingGitDir: string | null = null
  let inRepository = false

  for (;;) {
    const kind = await gitEntry(current)
    if (kind !== null) {
      inRepository = true
      if (kind === 'directory') {
        enclosingGitDir = p.join(current, '.git')
      } else {
        const pointer = await readDotGitPointerFile(current, platform)
        if (pointer !== null) {
          enclosingGitDir = resolveGitPath(current, pointer, platform)
        }
      }
      break
    }
    const parent = p.dirname(current)
    if (parent === current) break
    current = parent
  }

  if (!inRepository || enclosingGitDir === null) {
    return { inRepository, moduleRoots: [] }
  }

  const candidates = [p.join(enclosingGitDir, 'modules')]
  const commonRaw = await readFirstLine(p.join(enclosingGitDir, 'commondir'))
  if (commonRaw !== null) {
    const commonDir = resolveGitPath(enclosingGitDir, commonRaw, platform)
    candidates.push(p.join(commonDir, 'modules'))
  }

  const moduleRoots: string[] = []
  const seen = new Set<string>()
  for (const candidate of candidates) {
    if (!(await defaultIsDirectory(candidate))) continue
    const canonical = await canonicalizePath(candidate, platform, fsRealpath).catch(() =>
      p.resolve(candidate),
    )
    const key = pathKey(canonical, platform)
    if (seen.has(key)) continue
    seen.add(key)
    moduleRoots.push(canonical)
  }

  return { inRepository, moduleRoots }
}

/**
 * True when `folder`'s `.git` file points to a submodule gitdir owned by the enclosing repository
 * (under its `.git/modules/`), excluding linked worktrees and external or broken pointers.
 */
async function isProjectSubmodule(
  folder: string,
  moduleRoots: readonly string[],
  platform: Platform,
): Promise<boolean> {
  if (moduleRoots.length === 0) return false
  const pointer = await readDotGitPointerFile(folder, platform)
  if (pointer === null) return false
  const target = resolveGitPath(folder, pointer, platform)
  let canonicalTarget: string
  try {
    canonicalTarget = await canonicalizePath(target, platform, fsRealpath)
  } catch {
    return false
  }
  if (!(await defaultIsDirectory(canonicalTarget))) return false
  if (!moduleRoots.some((root) => isInside(canonicalTarget, root, platform))) return false
  if (!(await pathStatExists(api(platform).join(canonicalTarget, 'HEAD')))) return false
  if (await isLinkedWorktreeGitDir(canonicalTarget, platform)) return false
  return true
}

async function classifyFolder(
  folder: string,
  moduleRoots: readonly string[],
  platform: Platform,
): Promise<'repository' | 'skipped' | 'plain'> {
  const kind = await gitEntry(folder)
  if (kind === null) return 'plain'
  if (kind === 'directory') return 'repository'
  return (await isProjectSubmodule(folder, moduleRoots, platform)) ? 'repository' : 'skipped'
}

/** The names of the real folders in `folder`, leaving out dot folders, node_modules and links. */
async function childFolders(folder: string): Promise<string[]> {
  try {
    const entries = await readdir(folder, { withFileTypes: true })
    return entries
      .filter(
        (entry) =>
          entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== SKIPPED_FOLDER,
      )
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

/** The relative paths among `candidates` that the repository at `root` ignores; none when unsure. */
async function ignoredBy(
  exec: Exec,
  root: string,
  candidates: string[],
  platform: Platform,
): Promise<Set<string>> {
  if (candidates.length === 0) return new Set()
  const ignored = new Set<string>()
  for (let from = 0; from < candidates.length; from += IGNORE_BATCH) {
    const batch = candidates.slice(from, from + IGNORE_BATCH)
    let result: Awaited<ReturnType<Exec>>
    try {
      result = await exec('git', ['-c', 'core.quotepath=off', 'check-ignore', '--', ...batch], {
        cwd: root,
        timeoutMs: GIT_TIMEOUT_MS,
      })
    } catch {
      continue
    }
    // 0: some are ignored, 1: none is; anything else leaves the batch in.
    if (result.failure !== null || result.code !== 0) continue
    for (const line of result.stdout.split(/\r?\n/)) {
      const cleaned = line.replace(/\/$/, '')
      if (cleaned) ignored.add(relativeKey(cleaned, platform))
    }
  }
  return ignored
}

/**
 * Finds the repositories of a project folder. A first-level folder whose `.git` is a folder, or a
 * `.git` file pointing to a submodule under the enclosing repository's `.git/modules/`, is a
 * repository; a `.git` file for a linked worktree or an external repository is skipped; a plain
 * folder is looked into one level more, for wrappers such as `packages/`. When the project folder
 * is inside a repository, what that repository ignores is left out.
 */
export async function discoverRepositories(
  projectPath: string,
  options: DiscoverOptions,
): Promise<Discovery> {
  const p = api(options.platform)
  const limit = options.limit ?? MAX_DISCOVERED_REPOSITORIES
  const [{ inRepository, moduleRoots }, top] = await Promise.all([
    resolveEnclosingRepository(projectPath, options.platform),
    childFolders(projectPath),
  ])
  let budget = MAX_PROBED_FOLDERS
  const first = top.slice(0, budget)
  budget -= first.length
  const firstKinds = await mapLimit(first, PROBE_CONCURRENCY, (name) =>
    classifyFolder(p.join(projectPath, name), moduleRoots, options.platform),
  )
  const found: string[] = []
  const plain: string[] = []
  first.forEach((name, index) => {
    const kind = firstKinds[index]
    if (kind === 'repository') found.push(name)
    else if (kind === 'plain') plain.push(name)
  })

  const children = await mapLimit(plain, PROBE_CONCURRENCY, (name) =>
    childFolders(p.join(projectPath, name)),
  )
  const second: string[] = []
  plain.forEach((name, index) => {
    for (const child of children[index] ?? []) second.push(`${name}/${child}`)
  })
  const probed = second.slice(0, Math.max(0, budget))
  const secondKinds = await mapLimit(probed, PROBE_CONCURRENCY, (relative) =>
    classifyFolder(p.join(projectPath, ...relative.split('/')), moduleRoots, options.platform),
  )
  probed.forEach((relative, index) => {
    if (secondKinds[index] === 'repository') found.push(relative)
  })

  const ignored = new Set(
    (options.ignore ?? []).flatMap((value) => {
      const normalized = normalizeRepositoryPath(value)
      return normalized === null ? [] : [relativeKey(normalized, options.platform)]
    }),
  )
  let kept = found.filter((relative) => !ignored.has(relativeKey(relative, options.platform)))
  if (inRepository && options.exec && kept.length > 0) {
    const byGit = await ignoredBy(options.exec, projectPath, kept, options.platform)
    kept = kept.filter((relative) => !byGit.has(relativeKey(relative, options.platform)))
  }
  kept.sort()
  return {
    inRepository,
    repositories: kept.slice(0, limit),
    truncated: kept.length > limit,
    plainFolders: plain.slice(0, MAX_WATCHED_FOLDERS).map((name) => p.join(projectPath, name)),
  }
}

export interface DeepDiscoverProgress {
  scannedDirs: number
  maxDirs: number
  foundCount: number
  currentDepth: number
  maxDepth: number
}

export interface DeepDiscoverOptions {
  platform: Platform
  /** Relative paths of found repositories to leave out, as the project stores them. */
  ignore?: readonly string[]
  /** Runs git, to leave out repositories ignored by the project's own repository. */
  exec?: Exec
  maxDepth?: number
  maxDirs?: number
  limit?: number
  signal?: AbortSignal
  onProgress?: (progress: DeepDiscoverProgress) => void
  /** Optional clock override for deterministic progress throttling in tests. */
  now?: () => number
}

export interface DeepDiscoverResult {
  inRepository: boolean
  /** Discovered repositories relative to `projectPath` with `/` separators, sorted. */
  repositories: string[]
  scannedDirs: number
  maxDirs: number
  maxDepth: number
  /** True when traversal hit `maxDirs` or `limit` before exhausting folders within `maxDepth`. */
  truncated: boolean
  /** True when aborted via `signal`. */
  cancelled: boolean
}

/** Child directories eligible for bounded deep discovery (excludes dot folders, symlinks, and build/dependency folders). */
async function deepChildFolders(folder: string): Promise<string[]> {
  try {
    const entries = await readdir(folder, { withFileTypes: true })
    return entries
      .filter(
        (entry) =>
          entry.isDirectory() &&
          !entry.name.startsWith('.') &&
          !DEEP_DISCOVERY_IGNORED_DIRS.has(entry.name.toLowerCase()),
      )
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

/**
 * Performs an on-demand breadth-first search for nested Git repositories up to `maxDepth` levels
 * and `maxDirs` visited directories, skipping common build artifact and dependency folders.
 * Does not descend inside already-discovered Git repositories or symlinks, reports throttled
 * progress, and stops promptly when `signal` is aborted.
 */
export async function deepDiscoverRepositories(
  projectPath: string,
  options: DeepDiscoverOptions,
): Promise<DeepDiscoverResult> {
  const p = api(options.platform)
  const maxDepth = Math.max(1, options.maxDepth ?? DEEP_DISCOVERY_MAX_DEPTH)
  const maxDirs = Math.max(1, options.maxDirs ?? DEEP_DISCOVERY_MAX_DIRS)
  const limit = Math.max(1, options.limit ?? MAX_REMEMBERED_REPOSITORIES)
  const now = options.now ?? Date.now
  const isAborted = (): boolean => options.signal?.aborted === true

  let scannedDirs = 0
  let currentDepth = 0
  let lastReportedAt = 0
  let lastReportedDirs = -1
  let lastReportedFound = -1

  const emitProgress = (foundCount: number, force = false): void => {
    if (!options.onProgress) return
    const ts = now()
    if (
      !force &&
      foundCount === lastReportedFound &&
      scannedDirs - lastReportedDirs < DEEP_PROGRESS_DIR_STEP &&
      ts - lastReportedAt < DEEP_PROGRESS_INTERVAL_MS
    ) {
      return
    }
    lastReportedAt = ts
    lastReportedDirs = scannedDirs
    lastReportedFound = foundCount
    options.onProgress({
      scannedDirs,
      maxDirs,
      foundCount,
      currentDepth,
      maxDepth,
    })
  }

  const cancelledResult = (inRepository: boolean): DeepDiscoverResult => ({
    inRepository,
    repositories: [],
    scannedDirs,
    maxDirs,
    maxDepth,
    truncated: false,
    cancelled: true,
  })

  if (isAborted()) return cancelledResult(false)

  const ignored = new Set(
    (options.ignore ?? []).flatMap((value) => {
      const normalized = normalizeRepositoryPath(value)
      return normalized === null ? [] : [relativeKey(normalized, options.platform)]
    }),
  )

  const [{ inRepository, moduleRoots }, top] = await Promise.all([
    resolveEnclosingRepository(projectPath, options.platform),
    deepChildFolders(projectPath),
  ])
  if (isAborted()) return cancelledResult(inRepository)

  const queue: { relative: string; abs: string; depth: number }[] = top.map((name) => ({
    relative: name,
    abs: p.join(projectPath, name),
    depth: 1,
  }))
  let head = 0
  let truncated = false
  const found: string[] = []

  emitProgress(0, true)

  while (head < queue.length) {
    if (isAborted()) return cancelledResult(inRepository)
    const remaining = maxDirs - scannedDirs
    if (remaining <= 0) {
      truncated = true
      break
    }
    const take = Math.min(PROBE_CONCURRENCY, remaining, queue.length - head)
    const batch = queue.slice(head, head + take)
    head += take

    const kinds = await Promise.all(
      batch.map((node) =>
        isAborted()
          ? Promise.resolve<'repository' | 'skipped' | 'plain'>('skipped')
          : classifyFolder(node.abs, moduleRoots, options.platform),
      ),
    )
    if (isAborted()) return cancelledResult(inRepository)

    const expand: typeof batch = []
    batch.forEach((node, index) => {
      scannedDirs += 1
      if (node.depth > currentDepth) currentDepth = node.depth
      const kind = kinds[index]
      if (kind === 'repository') {
        if (!ignored.has(relativeKey(node.relative, options.platform))) {
          found.push(node.relative)
        }
      } else if (kind === 'plain' && node.depth < maxDepth) {
        expand.push(node)
      }
    })

    emitProgress(found.length)
    if (isAborted()) return cancelledResult(inRepository)

    if (expand.length > 0 && scannedDirs < maxDirs) {
      const childLists = await Promise.all(
        expand.map((node) => (isAborted() ? Promise.resolve([]) : deepChildFolders(node.abs))),
      )
      if (isAborted()) return cancelledResult(inRepository)
      expand.forEach((node, index) => {
        for (const child of childLists[index] ?? []) {
          queue.push({
            relative: `${node.relative}/${child}`,
            abs: p.join(node.abs, child),
            depth: node.depth + 1,
          })
        }
      })
    } else if (expand.length > 0 && scannedDirs >= maxDirs) {
      if (head < queue.length) {
        truncated = true
      } else {
        const childLists = await Promise.all(
          expand.map((node) => (isAborted() ? Promise.resolve([]) : deepChildFolders(node.abs))),
        )
        if (isAborted()) return cancelledResult(inRepository)
        if (childLists.some((list) => list.length > 0)) truncated = true
      }
    }
  }

  if (isAborted()) return cancelledResult(inRepository)

  let kept = [...found]
  if (inRepository && options.exec && kept.length > 0) {
    const byGit = await ignoredBy(options.exec, projectPath, kept, options.platform)
    if (isAborted()) return cancelledResult(inRepository)
    kept = kept.filter((relative) => !byGit.has(relativeKey(relative, options.platform)))
  }
  kept.sort()
  if (kept.length > limit) {
    truncated = true
  }
  const repositories = kept.slice(0, limit)
  emitProgress(repositories.length, true)

  return {
    inRepository,
    repositories,
    scannedDirs,
    maxDirs,
    maxDepth,
    truncated,
    cancelled: false,
  }
}

export interface RememberedRepositoriesOptions {
  platform: Platform
  ignore?: readonly string[]
  folders?: readonly string[]
  realpath?: (value: string) => Promise<string>
  isDirectory?: (value: string) => Promise<boolean>
}

export interface ResolvedRememberedRepositories {
  /** Valid remembered repositories inside `projectPath`, as normalized `/` relative paths. */
  inProject: string[]
  /** Valid remembered repositories inside `folders`, as absolute paths under their owning folder. */
  inFolders: string[]
}

/**
 * Validates persisted deep-discovered or manually chosen repositories with O(1) stat/realpath
 * checks per entry (no directory recursion) and enforces project/added-folder containment boundaries.
 */
export async function resolveRememberedRepositories(
  projectPath: string,
  remembered: readonly string[],
  options: RememberedRepositoriesOptions,
): Promise<ResolvedRememberedRepositories> {
  if (remembered.length === 0) return { inProject: [], inFolders: [] }
  const p = api(options.platform)
  const resolveRealpath = options.realpath ?? ((value) => fsRealpath(value))
  const checkDirectory = options.isDirectory ?? defaultIsDirectory

  const ignored = new Set(
    (options.ignore ?? []).flatMap((value) => {
      const normalized = normalizeRepositoryPath(value)
      return normalized === null ? [] : [relativeKey(normalized, options.platform)]
    }),
  )

  const canonicalProject = await canonicalizePath(
    projectPath,
    options.platform,
    resolveRealpath,
  ).catch(() => p.resolve(projectPath))

  const canonicalFolders = await Promise.all(
    (options.folders ?? []).map(async (folder) => ({
      raw: folder,
      canonical: await canonicalizePath(folder, options.platform, resolveRealpath).catch(() =>
        p.resolve(folder),
      ),
    })),
  )

  const inProject: string[] = []
  const inFolders: string[] = []
  const seenProject = new Set<string>()
  const seenFolders = new Set<string>()

  await mapLimit(
    remembered.slice(0, MAX_REMEMBERED_REPOSITORIES),
    PROBE_CONCURRENCY,
    async (raw) => {
      const normalizedRel = normalizeRepositoryPath(raw)
      if (normalizedRel !== null) {
        const relKey = relativeKey(normalizedRel, options.platform)
        if (ignored.has(relKey) || seenProject.has(relKey)) return
        const candidate = p.join(projectPath, ...normalizedRel.split('/'))
        let canonical: string
        try {
          canonical = await canonicalizePath(candidate, options.platform, resolveRealpath)
        } catch {
          return
        }
        if (!(await checkDirectory(canonical))) return
        if (!isInside(canonical, canonicalProject, options.platform)) return
        if ((await gitEntry(canonical)) === null) return
        seenProject.add(relKey)
        inProject.push(normalizedRel)
        return
      }

      if (!isAbsolutePath(raw, options.platform) || canonicalFolders.length === 0) return
      let canonical: string
      try {
        canonical = await canonicalizePath(raw, options.platform, resolveRealpath)
      } catch {
        return
      }
      if (!(await checkDirectory(canonical))) return
      const owner = canonicalFolders.find((folder) =>
        isInside(canonical, folder.canonical, options.platform),
      )
      if (!owner) return
      if ((await gitEntry(canonical)) === null) return
      const relInOwner = normalizeRepositoryPath(p.relative(owner.canonical, canonical))
      if (relInOwner === null) return
      const resolvedPath = p.join(owner.raw, ...relInOwner.split('/'))
      const key = pathKey(resolvedPath, options.platform)
      if (seenFolders.has(key)) return
      seenFolders.add(key)
      inFolders.push(resolvedPath)
    },
  )

  inProject.sort()
  inFolders.sort()
  return { inProject, inFolders }
}

export interface WorkspaceSuggestionsOptions {
  platform: Platform
  /** Additional folders already attached to the project, skipped from suggestions. */
  existingFolders?: readonly string[]
  realpath?: (value: string) => Promise<string>
  isDirectory?: (value: string) => Promise<boolean>
  limit?: number
}

async function defaultIsDirectory(value: string): Promise<boolean> {
  try {
    return (await stat(value)).isDirectory()
  } catch {
    return false
  }
}

/**
 * Reads `*.code-workspace` files in `projectPath` (with tolerant JSONC parsing) and returns
 * existing directories that lie outside `projectPath` and are not yet in `existingFolders`.
 * Suggestions are informational only and never auto-authorize any directory.
 */
export async function discoverCodeWorkspaceSuggestions(
  projectPath: string,
  options: WorkspaceSuggestionsOptions,
): Promise<SuggestedFolder[]> {
  const p = api(options.platform)
  const resolveRealpath = options.realpath ?? ((value) => fsRealpath(value))
  const checkDirectory = options.isDirectory ?? defaultIsDirectory
  const limit = options.limit ?? MAX_WORKSPACE_SUGGESTIONS

  let entries
  try {
    entries = await readdir(projectPath, { withFileTypes: true })
  } catch {
    return []
  }
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.code-workspace'))
    .map((entry) => entry.name)
    .sort()
    .slice(0, MAX_WORKSPACE_FILES)
  if (files.length === 0) return []

  const canonicalProject = await canonicalizePath(
    projectPath,
    options.platform,
    resolveRealpath,
  ).catch(() => p.resolve(projectPath))
  const projectPathKey = pathKey(canonicalProject, options.platform)
  const seen = new Set<string>([projectPathKey])
  for (const existing of options.existingFolders ?? []) {
    const canonicalExisting = await canonicalizePath(
      existing,
      options.platform,
      resolveRealpath,
    ).catch(() => p.resolve(existing))
    seen.add(pathKey(canonicalExisting, options.platform))
  }

  const suggestions: SuggestedFolder[] = []
  for (const file of files) {
    if (suggestions.length >= limit) break
    const filePath = p.join(projectPath, file)
    let raw: string
    try {
      const info = await stat(filePath)
      if (!info.isFile() || info.size > MAX_WORKSPACE_BYTES) continue
      raw = await readFile(filePath, 'utf8')
    } catch {
      continue
    }
    const parsed: unknown = parseJsonc(raw, [], { allowTrailingComma: true })
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue
    const folders = (parsed as { folders?: unknown }).folders
    if (!Array.isArray(folders)) continue
    for (const item of folders) {
      if (suggestions.length >= limit) break
      if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
      const candidate = (item as { path?: unknown; name?: unknown }).path
      if (typeof candidate !== 'string') continue
      const trimmed = candidate.trim()
      if (!trimmed || trimmed.includes('\0')) continue
      const resolved = p.resolve(projectPath, trimmed)
      let canonical: string
      try {
        canonical = await canonicalizePath(resolved, options.platform, resolveRealpath)
      } catch {
        continue
      }
      if (!(await checkDirectory(canonical))) continue
      const key = pathKey(canonical, options.platform)
      if (seen.has(key)) continue
      if (isInside(canonical, canonicalProject, options.platform)) continue
      seen.add(key)
      const rawName = (item as { name?: unknown }).name
      const customName = typeof rawName === 'string' ? rawName.trim() : ''
      suggestions.push({
        path: canonical,
        name: customName || folderName(canonical, options.platform),
      })
    }
  }
  return suggestions
}

/** A project's scan: what was found in its folder, and which added folders are in a repository. */
export interface ProjectScan {
  discovery: Discovery
  /** Valid persisted deep/manual repositories inside the project folder and its added folders. */
  remembered: ResolvedRememberedRepositories
  /** By the added folder's path key. */
  addedInRepository: ReadonlyMap<string, boolean>
  /** External directories suggested by `.code-workspace` files in the project folder. */
  suggestedFolders: SuggestedFolder[]
}

export interface ScanRequest {
  ignore?: readonly string[]
  folders?: readonly string[]
  remembered?: readonly string[]
}

/**
 * Watches one folder, without its subfolders; `onEntries` fires when an entry is added or removed,
 * and `onGone` when the folder itself was deleted, which ends the watch.
 */
export type WatchFolder = (
  folder: string,
  onEntries: () => void,
  onGone: () => void,
) => { close(): void }

const watchFolder: WatchFolder = (folder, onEntries, onGone) => {
  const watcher = watchUntilGone(folder, { persistent: false }, (event) => {
    if (event === 'rename') onEntries()
  })
  // A folder that went away stops being watched; the next scan watches what is there then.
  watcher.on('error', (error) => {
    watcher.close()
    if (error instanceof WatchedFolderGoneError) onGone()
  })
  return watcher
}

export interface RepositoryIndexDeps {
  platform: Platform
  exec?: Exec
  watch?: WatchFolder
  debounceMs?: number
  realpath?: (value: string) => Promise<string>
  isDirectory?: (value: string) => Promise<boolean>
  /** A watched folder changed what a project's scan finds. */
  onChange(projectPath: string): void
}

interface Entry {
  projectPath: string
  signature: string
  request: ScanRequest
  value: ProjectScan | null
  loading: Promise<ProjectScan> | null
  generation: number
  watchers: { close(): void }[]
  timer: ReturnType<typeof setTimeout> | null
}

function sameScan(a: ProjectScan | null, b: ProjectScan): boolean {
  if (a === null) return false
  const left = {
    inRepository: a.discovery.inRepository,
    repositories: a.discovery.repositories,
    truncated: a.discovery.truncated,
    remembered: a.remembered,
    suggestedFolders: a.suggestedFolders,
  }
  const right = {
    inRepository: b.discovery.inRepository,
    repositories: b.discovery.repositories,
    truncated: b.discovery.truncated,
    remembered: b.remembered,
    suggestedFolders: b.suggestedFolders,
  }
  return (
    JSON.stringify(left) === JSON.stringify(right) &&
    JSON.stringify([...a.addedInRepository]) === JSON.stringify([...b.addedInRepository])
  )
}

/** The scans of the projects, in memory, each watched so it stays current. */
export class ProjectRepositoryIndex {
  private readonly entries = new Map<string, Entry>()
  private disposed = false

  constructor(private readonly deps: RepositoryIndexDeps) {}

  private key(projectPath: string): string {
    return pathKey(projectPath, this.deps.platform)
  }

  private signature(request: ScanRequest): string {
    return JSON.stringify([request.ignore ?? [], request.folders ?? [], request.remembered ?? []])
  }

  /** The scan already made for this request, or undefined. */
  peek(projectPath: string, request: ScanRequest): ProjectScan | undefined {
    const entry = this.entries.get(this.key(projectPath))
    if (!entry || entry.signature !== this.signature(request)) return undefined
    return entry.value ?? undefined
  }

  /** The scan for this request, made now when there is none. */
  get(projectPath: string, request: ScanRequest): Promise<ProjectScan> {
    const key = this.key(projectPath)
    const signature = this.signature(request)
    let entry = this.entries.get(key)
    if (entry && entry.signature === signature) {
      if (entry.loading) return entry.loading
      if (entry.value) return Promise.resolve(entry.value)
    }
    if (!entry) {
      entry = {
        projectPath,
        signature,
        request,
        value: null,
        loading: null,
        generation: 0,
        watchers: [],
        timer: null,
      }
      this.entries.set(key, entry)
    } else {
      entry.signature = signature
      entry.request = request
      entry.value = null
    }
    return this.load(entry)
  }

  /** Scans again now; true when the scan changed. */
  async rescan(projectPath: string, request: ScanRequest): Promise<boolean> {
    const entry = this.entries.get(this.key(projectPath))
    if (!entry || entry.signature !== this.signature(request)) {
      await this.get(projectPath, request)
      return true
    }
    const before = entry.value
    return !sameScan(before, await this.load(entry))
  }

  forget(projectPath: string): void {
    const key = this.key(projectPath)
    const entry = this.entries.get(key)
    if (!entry) return
    this.close(entry)
    entry.generation++
    this.entries.delete(key)
  }

  dispose(): void {
    this.disposed = true
    for (const entry of this.entries.values()) this.close(entry)
    this.entries.clear()
  }

  private close(entry: Entry): void {
    for (const watcher of entry.watchers.splice(0)) watcher.close()
    if (entry.timer !== null) clearTimeout(entry.timer)
    entry.timer = null
  }

  private load(entry: Entry): Promise<ProjectScan> {
    const generation = ++entry.generation
    const { platform, exec, realpath, isDirectory } = this.deps
    const request = entry.request
    const loading = Promise.all([
      discoverRepositories(entry.projectPath, { platform, exec, ignore: request.ignore }),
      resolveRememberedRepositories(entry.projectPath, request.remembered ?? [], {
        platform,
        ignore: request.ignore,
        folders: request.folders,
        realpath,
        isDirectory,
      }),
      Promise.all(
        (request.folders ?? []).map(
          async (folder) =>
            [pathKey(folder, platform), await isInRepository(folder, platform)] as const,
        ),
      ),
      discoverCodeWorkspaceSuggestions(entry.projectPath, {
        platform,
        existingFolders: request.folders,
        realpath,
        isDirectory,
      }),
    ]).then(
      ([discovery, remembered, added, suggestedFolders]): ProjectScan => {
        const scan = {
          discovery,
          remembered,
          addedInRepository: new Map(added),
          suggestedFolders,
        }
        if (entry.generation === generation && !this.disposed) {
          entry.value = scan
          entry.loading = null
          this.watch(entry, discovery)
        }
        return scan
      },
      (error: unknown) => {
        if (entry.generation === generation) entry.loading = null
        throw error
      },
    )
    entry.loading = loading
    return loading
  }

  private watch(entry: Entry, discovery: Discovery): void {
    this.close(entry)
    const watch = this.deps.watch ?? watchFolder
    for (const folder of [entry.projectPath, ...discovery.plainFolders]) {
      try {
        entry.watchers.push(
          watch(
            folder,
            () => this.schedule(entry),
            () => this.gone(entry, folder),
          ),
        )
      } catch {
        // A folder that cannot be watched is scanned again only on request.
      }
    }
  }

  private gone(entry: Entry, folder: string): void {
    this.schedule(entry)
    // A subfolder that returns shows in its parent's watch; the project's own folder has none.
    if (folder !== entry.projectPath) return
    whenBack(
      folder,
      () => this.current(entry),
      () => this.schedule(entry),
    )
  }

  private current(entry: Entry): boolean {
    return !this.disposed && this.entries.get(this.key(entry.projectPath)) === entry
  }

  private schedule(entry: Entry): void {
    if (!this.current(entry)) return
    if (entry.timer !== null) clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      entry.timer = null
      // The last scan stays readable while the new one runs.
      const before = entry.value
      void this.load(entry).then((after) => {
        if (!this.disposed && !sameScan(before, after)) this.deps.onChange(entry.projectPath)
      })
    }, this.deps.debounceMs ?? RESCAN_DEBOUNCE_MS)
    entry.timer.unref?.()
  }
}
