// The repositories of a project folder: the folder itself when it is in one, and the ones found in
// its first two levels. What was found is kept in memory and looked for again when a watched folder
// gains or loses an entry, so cloning or deleting a repository shows without any setting.

import { watch as fsWatch } from 'node:fs'
import { readdir, readFile, realpath as fsRealpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { parse as parseJsonc } from 'jsonc-parser'
import type { SuggestedFolder } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import { GIT_TIMEOUT_MS, type Exec } from './git/exec'
import { mapLimit } from './map-limit'
import { canonicalizePath, folderName, isInside, pathKey } from './paths'

export const MAX_DISCOVERED_REPOSITORIES = 64
export const MAX_IGNORED_REPOSITORIES = 200
export const MAX_WORKSPACE_SUGGESTIONS = 32
const MAX_WORKSPACE_FILES = 8
const MAX_WORKSPACE_BYTES = 256 * 1024
const PROBE_CONCURRENCY = 8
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
async function gitEntry(folder: string): Promise<'directory' | 'file' | null> {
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
 * Finds the repositories of a project folder. A first-level folder whose `.git` is a folder is a
 * repository; one whose `.git` is a file, a linked worktree or a submodule, follows its main
 * repository and is skipped; a plain folder is looked into one level more, for wrappers such as
 * `packages/`. When the project folder is inside a repository, what that repository ignores is left
 * out.
 */
export async function discoverRepositories(
  projectPath: string,
  options: DiscoverOptions,
): Promise<Discovery> {
  const p = api(options.platform)
  const limit = options.limit ?? MAX_DISCOVERED_REPOSITORIES
  const [inRepository, top] = await Promise.all([
    isInRepository(projectPath, options.platform),
    childFolders(projectPath),
  ])
  let budget = MAX_PROBED_FOLDERS
  const first = top.slice(0, budget)
  budget -= first.length
  const firstKinds = await mapLimit(first, PROBE_CONCURRENCY, (name) =>
    gitEntry(p.join(projectPath, name)),
  )
  const found: string[] = []
  const plain: string[] = []
  first.forEach((name, index) => {
    const kind = firstKinds[index]
    if (kind === 'directory') found.push(name)
    else if (kind === null) plain.push(name)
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
    gitEntry(p.join(projectPath, ...relative.split('/'))),
  )
  probed.forEach((relative, index) => {
    if (secondKinds[index] === 'directory') found.push(relative)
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
  /** By the added folder's path key. */
  addedInRepository: ReadonlyMap<string, boolean>
  /** External directories suggested by `.code-workspace` files in the project folder. */
  suggestedFolders: SuggestedFolder[]
}

export interface ScanRequest {
  ignore?: readonly string[]
  folders?: readonly string[]
}

/** Watches one folder, without its subfolders; `onEntries` fires when an entry is added or removed. */
export type WatchFolder = (folder: string, onEntries: () => void) => { close(): void }

const watchFolder: WatchFolder = (folder, onEntries) => {
  const watcher = fsWatch(folder, { persistent: false }, (event) => {
    if (event === 'rename') onEntries()
  })
  // A folder that went away stops being watched; the next scan watches what is there then.
  watcher.on('error', () => watcher.close())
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
    suggestedFolders: a.suggestedFolders,
  }
  const right = {
    inRepository: b.discovery.inRepository,
    repositories: b.discovery.repositories,
    truncated: b.discovery.truncated,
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
    return JSON.stringify([request.ignore ?? [], request.folders ?? []])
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
      ([discovery, added, suggestedFolders]): ProjectScan => {
        const scan = { discovery, addedInRepository: new Map(added), suggestedFolders }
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
        entry.watchers.push(watch(folder, () => this.schedule(entry)))
      } catch {
        // A folder that cannot be watched is scanned again only on request.
      }
    }
  }

  private schedule(entry: Entry): void {
    if (this.disposed || this.entries.get(this.key(entry.projectPath)) !== entry) return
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
