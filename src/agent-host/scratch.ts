// No-project (scratch) session working directory management and path safety validation.

import { randomBytes } from 'node:crypto'
import { mkdir, realpath, rmdir, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { canonicalizePath, isAbsolutePath, isInside, pathKey, samePath } from './paths'

const pad = (n: number) => String(n).padStart(2, '0')

/** Maximum character length for a custom no-project session root path. */
export const MAX_SCRATCH_ROOT_LENGTH = 4096

/** Naming format for Kettu-managed per-session scratch subdirectories. */
const SCRATCH_FOLDER_NAME = /^scratch-\d{4}-\d{2}-\d{2}-[0-9a-f]{6}$/

/** Reason code returned when scratch root validation fails. */
export type ScratchRootIssue =
  | 'empty'
  | 'control'
  | 'relative'
  | 'traversal'
  | 'system-root'
  | 'drive-root'
  | 'home-root'
  | 'not-directory'
  | 'registered-project'
  | 'project-ancestor'

export interface ScratchRootValidationOptions {
  platform?: Platform
  homedir?: string
  /**
   * Registered project folders (primary + additional) checked in direct mode so a direct scratch
   * directory never overlaps a registered project or any of its ancestor directories.
   */
  registeredProjectPaths?: readonly string[]
}

export interface ScratchFoldersOptions {
  /** Custom no-project session root from Settings; null uses `<userData>/scratch`. */
  customRoot?: string | null
  /**
   * Whether new no-project sessions under a custom root create an isolated `scratch-*` subfolder.
   * Defaults to true; ignored when `customRoot` is null.
   */
  sessionSubdirs?: boolean
  /** Optional home directory override for cross-platform unit tests. */
  homedir?: string
  /** Returns canonical paths of currently registered project folders (primary + additional). */
  registeredProjectPaths?: () => readonly string[]
}

export interface CreateScratchOptions {
  /** Forces an isolated `scratch-YYYY-MM-DD-xxxxxx` subfolder even when direct mode is active. */
  isolated?: boolean
}

export interface RememberScratchOptions {
  /** Explicitly records the folder as a direct (non-isolated) scratch directory. */
  direct?: boolean
}

function pathApi(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function stripWindowsPrefix(value: string): string {
  if (value.startsWith('\\\\?\\UNC\\')) return `\\\\${value.slice(8)}`
  if (value.startsWith('\\\\?\\')) return value.slice(4)
  return value
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function normalizeForPlatform(value: string, platform: Platform): string {
  const api = pathApi(platform)
  if (platform === 'win32') {
    return api.resolve(stripWindowsPrefix(value).replace(/\//g, '\\'))
  }
  return api.resolve(value)
}

function isRootDirectory(resolved: string, platform: Platform): boolean {
  const api = pathApi(platform)
  const parsedRoot = api.parse(resolved).root
  if (!parsedRoot) return false
  return pathKey(resolved, platform) === pathKey(parsedRoot, platform)
}

/** Whether a folder basename matches Kettu's generated `scratch-YYYY-MM-DD-xxxxxx` convention. */
export function isScratchSubdirName(name: string): boolean {
  return SCRATCH_FOLDER_NAME.test(name)
}

/** Whether a path's final segment matches Kettu's generated `scratch-YYYY-MM-DD-xxxxxx` format. */
export function isScratchSubdirPath(folder: string, platform: Platform): boolean {
  if (!folder) return false
  const api = pathApi(platform)
  const key = pathKey(folder, platform)
  return SCRATCH_FOLDER_NAME.test(api.basename(key))
}

/**
 * Pure path-level safety validation: rejects empty/control-char/relative/`..` inputs,
 * POSIX `/`, Windows drive/UNC roots, and the user's home directory root.
 */
export function validateScratchRootPath(
  value: unknown,
  options: ScratchRootValidationOptions = {},
): ScratchRootIssue | null {
  if (typeof value !== 'string') return 'empty'
  if (value.length === 0 || value.length > MAX_SCRATCH_ROOT_LENGTH || value.trim().length === 0) {
    return 'empty'
  }
  if (hasControlChars(value)) return 'control'

  const trimmed = value.trim()
  if (/^~[\\/]*$/.test(trimmed)) return 'home-root'

  if (value.split(/[\\/]/).includes('..')) return 'traversal'

  const platform = options.platform ?? process.platform
  const candidate = platform === 'win32' ? stripWindowsPrefix(value) : value
  if (!isAbsolutePath(candidate, platform)) return 'relative'

  const resolved = normalizeForPlatform(candidate, platform)
  if (isRootDirectory(resolved, platform)) {
    return platform === 'win32' ? 'drive-root' : 'system-root'
  }

  const home = options.homedir ?? os.homedir()
  if (home && isAbsolutePath(home, platform)) {
    const resolvedHome = normalizeForPlatform(home, platform)
    if (pathKey(resolved, platform) === pathKey(resolvedHome, platform)) {
      return 'home-root'
    }
  }

  return null
}

/**
 * Canonicalizes an existing or not-yet-created absolute folder by resolving `realpath` on its
 * nearest existing ancestor and re-appending any non-existent trailing path segments.
 */
export async function canonicalizeExistingOrMissing(
  target: string,
  platform: Platform,
  realpathFn: (value: string) => Promise<string> = realpath,
): Promise<string> {
  const api = pathApi(platform)
  const resolved = normalizeForPlatform(target, platform)
  let current = resolved
  const tail: string[] = []
  for (;;) {
    try {
      const canonicalAncestor = await canonicalizePath(current, platform, realpathFn)
      return tail.length === 0 ? canonicalAncestor : api.join(canonicalAncestor, ...tail)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
      const parent = api.dirname(current)
      if (parent === current) return resolved
      tail.unshift(api.basename(current))
      current = parent
    }
  }
}

async function checkDirectProjectConflict(
  candidates: readonly string[],
  registeredProjectPaths: readonly string[],
  platform: Platform,
): Promise<'registered-project' | 'project-ancestor' | null> {
  for (const rawProject of registeredProjectPaths) {
    if (!rawProject || !isAbsolutePath(rawProject, platform)) continue
    const normalizedProject = normalizeForPlatform(rawProject, platform)
    const canonicalProject = await canonicalizeExistingOrMissing(
      normalizedProject,
      platform,
      realpath,
    ).catch(() => normalizedProject)
    const projectForms =
      pathKey(canonicalProject, platform) === pathKey(normalizedProject, platform)
        ? [canonicalProject]
        : [canonicalProject, normalizedProject]
    for (const dir of candidates) {
      for (const proj of projectForms) {
        if (samePath(dir, proj, platform) || isInside(dir, proj, platform)) {
          return 'registered-project'
        }
        if (isInside(proj, dir, platform)) {
          return 'project-ancestor'
        }
      }
    }
  }
  return null
}

/**
 * Disk- and symlink-level safety validation: rejects non-directory targets, re-checks `realpath`
 * against system/drive/home roots, and (when `registeredProjectPaths` is supplied for direct mode)
 * rejects registered project folders, folders inside them, and their ancestor directories.
 */
export async function validateScratchRootOnDisk(
  value: string,
  options: ScratchRootValidationOptions = {},
): Promise<{ ok: true; canonical: string } | { ok: false; issue: ScratchRootIssue }> {
  const platform = options.platform ?? process.platform
  const initialIssue = validateScratchRootPath(value, { ...options, platform })
  if (initialIssue) return { ok: false, issue: initialIssue }

  const api = pathApi(platform)
  const resolved = normalizeForPlatform(value, platform)

  let probe = resolved
  for (;;) {
    try {
      const info = await stat(probe)
      if (!info.isDirectory()) return { ok: false, issue: 'not-directory' }
      break
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOTDIR') return { ok: false, issue: 'not-directory' }
      if (code !== 'ENOENT') break
      const parent = api.dirname(probe)
      if (parent === probe) break
      probe = parent
    }
  }

  let canonical: string
  try {
    canonical = await canonicalizeExistingOrMissing(resolved, platform, realpath)
  } catch {
    canonical = resolved
  }

  const rawHome = options.homedir ?? os.homedir()
  let canonicalHome = rawHome
  if (rawHome && isAbsolutePath(rawHome, platform)) {
    canonicalHome = await canonicalizePath(rawHome, platform, realpath).catch(() => rawHome)
  }

  const postIssue =
    validateScratchRootPath(canonical, { platform, homedir: canonicalHome }) ??
    validateScratchRootPath(canonical, { platform, homedir: rawHome })
  if (postIssue) return { ok: false, issue: postIssue }

  if (options.registeredProjectPaths && options.registeredProjectPaths.length > 0) {
    const candidateForms =
      pathKey(canonical, platform) === pathKey(resolved, platform)
        ? [canonical]
        : [canonical, resolved]
    const conflict = await checkDirectProjectConflict(
      candidateForms,
      options.registeredProjectPaths,
      platform,
    )
    if (conflict) return { ok: false, issue: conflict }
  }

  return { ok: true, canonical }
}

/**
 * Manages working directories for no-project (scratch) sessions.
 * Supports isolated `scratch-YYYY-MM-DD-xxxxxx` subdirectories (default) and optional direct use
 * of a configured custom root directory. Isolated folders allow prefix matching inside the
 * generated folder, while direct directories match strictly by exact path and are never removed
 * by `removeIfEmpty`.
 */
export class ScratchFolders {
  private defaultCanonicalRoot: string | null = null
  private customRootRaw: string | null
  private customCanonicalRoot: string | null = null
  private sessionSubdirs: boolean
  private readonly homedir: string | undefined
  private readonly registeredProjectPaths: (() => readonly string[]) | undefined
  private readonly knownIsolatedFolders = new Set<string>()
  private readonly knownDirectFolders = new Set<string>()

  constructor(
    private readonly defaultRoot: string,
    private readonly platform: Platform,
    private readonly now: () => Date = () => new Date(),
    options: ScratchFoldersOptions = {},
  ) {
    this.customRootRaw = options.customRoot ?? null
    this.sessionSubdirs = options.sessionSubdirs ?? true
    this.homedir = options.homedir
    this.registeredProjectPaths = options.registeredProjectPaths
  }

  /** Resolves canonical paths of the default and custom roots without creating folders on disk. */
  async ready(): Promise<void> {
    if (this.defaultCanonicalRoot === null) {
      this.defaultCanonicalRoot = await canonicalizeExistingOrMissing(
        this.defaultRoot,
        this.platform,
        realpath,
      )
    }
    if (this.customRootRaw !== null && this.customCanonicalRoot === null) {
      await this.resolveCustomRoot(this.customRootRaw)
    }
  }

  /** Updates the configured custom root for future no-project sessions; existing ones stay recognized. */
  async setCustomRoot(customRoot: string | null): Promise<void> {
    this.customRootRaw = customRoot
    if (customRoot === null) {
      this.customCanonicalRoot = null
      return
    }
    await this.resolveCustomRoot(customRoot)
  }

  /** Updates whether new no-project sessions under a custom root create `scratch-*` subdirectories. */
  setSessionSubdirs(sessionSubdirs: boolean): void {
    this.sessionSubdirs = sessionSubdirs
    this.reclassifyActiveDirectRoot()
  }

  /** Whether new no-project sessions currently use the configured custom root directly. */
  usesDirectCustomRoot(): boolean {
    return this.customRootRaw !== null && !this.sessionSubdirs
  }

  /** Canonical active direct scratch folder, or null when isolated subdirectories are used. */
  activeDirectRoot(): string | null {
    return this.usesDirectCustomRoot() ? this.customCanonicalRoot : null
  }

  /**
   * Whether registering `canonicalFolder` as a project folder overlaps the currently active
   * direct scratch directory (same path, inside it, or enclosing it).
   */
  conflictsWithActiveDirectRoot(canonicalFolder: string): boolean {
    const direct = this.activeDirectRoot()
    if (direct === null) return false
    return (
      samePath(canonicalFolder, direct, this.platform) ||
      isInside(canonicalFolder, direct, this.platform) ||
      isInside(direct, canonicalFolder, this.platform)
    )
  }

  /** Remembers an existing scratch session's folder so restarts and root changes preserve recognition. */
  remember(folder: string, options: RememberScratchOptions = {}): void {
    if (!folder) return
    const key = pathKey(folder, this.platform)
    if (options.direct === true) {
      this.knownDirectFolders.add(key)
      this.knownIsolatedFolders.delete(key)
      return
    }
    if (
      isScratchSubdirPath(folder, this.platform) &&
      !this.knownDirectFolders.has(key) &&
      !this.isRawOrCanonicalActiveDirectRoot(key)
    ) {
      this.knownIsolatedFolders.add(key)
      return
    }
    this.knownDirectFolders.add(key)
  }

  /**
   * Allocates a working directory for a no-project session: returns the validated custom root
   * directly when direct mode is enabled (unless `options.isolated` is true), otherwise creates
   * a fresh `scratch-YYYY-MM-DD-xxxxxx` subdirectory under the active root.
   */
  async create(options: CreateScratchOptions = {}): Promise<string> {
    await this.ready()
    const isolated = options.isolated === true || this.customRootRaw === null || this.sessionSubdirs
    let targetRoot: string
    if (this.customRootRaw !== null) {
      const projectPaths = !isolated ? this.registeredProjectPaths?.() : undefined
      const validationOpts: ScratchRootValidationOptions = {
        platform: this.platform,
        ...(this.homedir !== undefined ? { homedir: this.homedir } : {}),
        ...(projectPaths && projectPaths.length > 0
          ? { registeredProjectPaths: projectPaths }
          : {}),
      }
      const checked = await validateScratchRootOnDisk(this.customRootRaw, validationOpts)
      if (!checked.ok) {
        throw new Error(`Unsafe custom scratch root (${checked.issue}): ${this.customRootRaw}`)
      }
      await mkdir(checked.canonical, { recursive: true, mode: 0o700 })
      // Re-verify after realpath to guard against symlink TOCTOU races.
      const realRoot = await canonicalizePath(checked.canonical, this.platform, realpath)
      const realChecked = await validateScratchRootOnDisk(realRoot, validationOpts)
      if (!realChecked.ok) {
        throw new Error(`Unsafe custom scratch root (${realChecked.issue}): ${realRoot}`)
      }
      this.customCanonicalRoot = realRoot
      targetRoot = realRoot
    } else {
      targetRoot = this.defaultCanonicalRoot!
      await mkdir(targetRoot, { recursive: true, mode: 0o700 })
    }

    if (!isolated) {
      const key = pathKey(targetRoot, this.platform)
      this.knownDirectFolders.add(key)
      this.knownIsolatedFolders.delete(key)
      return targetRoot
    }

    const d = this.now()
    const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    const folder = path.join(targetRoot, `scratch-${day}-${randomBytes(3).toString('hex')}`)
    await mkdir(folder, { mode: 0o700 })
    this.knownIsolatedFolders.add(pathKey(folder, this.platform))
    return folder
  }

  /**
   * Removes an unused prepared scratch directory only when it is a Kettu-created `scratch-*`
   * subdirectory and is empty. Never removes a root directory or any direct scratch folder,
   * even after the configured custom root changes.
   */
  async removeIfEmpty(folder: string): Promise<void> {
    if (!folder || !this.contains(folder)) return
    if (!isScratchSubdirPath(folder, this.platform)) return
    const key = pathKey(folder, this.platform)
    if (this.knownDirectFolders.has(key)) return
    if (
      (this.defaultCanonicalRoot !== null &&
        key === pathKey(this.defaultCanonicalRoot, this.platform)) ||
      (this.customCanonicalRoot !== null &&
        key === pathKey(this.customCanonicalRoot, this.platform))
    ) {
      return
    }
    try {
      await rmdir(folder)
      this.knownIsolatedFolders.delete(key)
    } catch {
      // Keep non-empty or already-removed directories silently.
    }
  }

  /**
   * Reports whether a canonical path belongs to a no-project scratch directory:
   * 1. Any path inside the default `<userData>/scratch` root (legacy scratch & routine folders);
   * 2. Remembered isolated `scratch-*` folders and paths inside them;
   * 3. `scratch-YYYY-MM-DD-xxxxxx` subdirectories (and nested paths) under the current custom root;
   * 4. Exact-match-only direct custom scratch folders (active or remembered), yielding whenever
   *    that folder is a registered project.
   */
  contains(canonical: string): boolean {
    const key = pathKey(canonical, this.platform)
    const sep = this.platform === 'win32' ? '\\' : '/'

    if (this.defaultCanonicalRoot !== null) {
      const defKey = pathKey(this.defaultCanonicalRoot, this.platform)
      if (key.startsWith(defKey + sep)) return true
    }

    for (const known of this.knownIsolatedFolders) {
      if (key === known || key.startsWith(known + sep)) return true
    }

    if (this.customCanonicalRoot !== null) {
      const customKey = pathKey(this.customCanonicalRoot, this.platform)
      const prefix = customKey + sep
      if (key.startsWith(prefix)) {
        const rest = key.slice(prefix.length)
        const firstSep = rest.indexOf(sep)
        const firstSegment = firstSep < 0 ? rest : rest.slice(0, firstSep)
        if (SCRATCH_FOLDER_NAME.test(firstSegment)) return true
      }
    }

    const matchesActiveDirect =
      this.customRootRaw !== null &&
      !this.sessionSubdirs &&
      this.customCanonicalRoot !== null &&
      key === pathKey(this.customCanonicalRoot, this.platform)
    if (matchesActiveDirect || this.knownDirectFolders.has(key)) {
      if (this.isRegisteredProjectKey(key)) return false
      return true
    }

    return false
  }

  private isRegisteredProjectKey(key: string): boolean {
    const paths = this.registeredProjectPaths?.()
    if (!paths || paths.length === 0) return false
    for (const projectPath of paths) {
      if (projectPath && pathKey(projectPath, this.platform) === key) return true
    }
    return false
  }

  private isRawOrCanonicalActiveDirectRoot(key: string): boolean {
    if (this.customRootRaw === null || this.sessionSubdirs) return false
    if (
      this.customCanonicalRoot !== null &&
      key === pathKey(this.customCanonicalRoot, this.platform)
    ) {
      return true
    }
    if (isAbsolutePath(this.customRootRaw, this.platform)) {
      const normalized = normalizeForPlatform(this.customRootRaw, this.platform)
      if (key === pathKey(normalized, this.platform)) return true
    }
    return false
  }

  private reclassifyActiveDirectRoot(): void {
    if (this.customRootRaw === null || this.sessionSubdirs || this.customCanonicalRoot === null) {
      return
    }
    const key = pathKey(this.customCanonicalRoot, this.platform)
    if (this.knownIsolatedFolders.delete(key)) {
      this.knownDirectFolders.add(key)
    }
  }

  private async resolveCustomRoot(customRoot: string): Promise<void> {
    const checked = await validateScratchRootOnDisk(customRoot, {
      platform: this.platform,
      ...(this.homedir !== undefined ? { homedir: this.homedir } : {}),
    })
    this.customCanonicalRoot = checked.ok ? checked.canonical : null
    this.reclassifyActiveDirectRoot()
  }
}
