// Whether a permission request is inside a routine's scope, by the platform's path rules.

import { lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { askingModeForScope, type PermissionScope } from '@shared/routines'
import type { PermissionKind, ToolKind } from '@shared/thread'
import { isAbsolutePath, normalizeLocalPath, pathKey } from '../paths'

export { askingModeForScope }

export interface ScopeRequest {
  toolKind: ToolKind
  /** Every path the request names, as the agent sent it. */
  locations: readonly string[]
  options: readonly { id: string; kind: PermissionKind }[]
}

// Fetch is in every level, gated by the web switch below.
const BASE_KINDS: readonly ToolKind[] = ['read', 'search', 'think', 'fetch']
const EDIT_KINDS: readonly ToolKind[] = [...BASE_KINDS, 'edit', 'delete', 'move']
const COMMAND_KINDS: readonly ToolKind[] = [...EDIT_KINDS, 'execute']
const FILE_URI = /^file:\/\//i

function allowedKinds(level: PermissionScope['level']): readonly ToolKind[] {
  return level === 'read' ? BASE_KINDS : level === 'edit' ? EDIT_KINDS : COMMAND_KINDS
}

export interface ScopeCheckOptions {
  /** Allow read and search requests outside the project directory (for example, full-access routines). */
  allowOutsideReads?: boolean
  /** Additional granted folder roots where the current scope level permits reads, writes, and commands. */
  writeRoots?: readonly string[]
}

/** Filesystem operations used when canonicalizing scope roots and locations. */
export interface ScopeFs {
  realpath(target: string): string
  lstat(target: string): { isSymbolicLink(): boolean }
}

export interface PreparedScopeCheck {
  projectPath: string
  locations: string[]
  readRoots: string[]
  writeRoots: string[]
}

const DEFAULT_SCOPE_FS: ScopeFs = {
  realpath: (target) => realpathSync.native(target),
  lstat: (target) => lstatSync(target),
}

/**
 * Whether the request is inside the scope: its kind at the level, every location it names in
 * the project (or an explicitly granted `writeRoots` folder) and outside any `.git` segment, and
 * no location only for the kinds that name none. Reads and searches may also name locations under
 * `readRoots`, or anywhere when `allowOutsideReads` is set.
 *
 * This function is pure and lexical; runtime callers validating untrusted paths against the host
 * filesystem must use `withinResolvedScope` or `resolvedScopeAnswer`.
 */
export function withinScope(
  scope: PermissionScope,
  projectPath: string,
  request: Pick<ScopeRequest, 'toolKind' | 'locations'>,
  platform: Platform,
  readRoots: readonly string[] = [],
  options?: ScopeCheckOptions,
): boolean {
  const { toolKind, locations } = request
  if (!allowedKinds(scope.level).includes(toolKind)) return false
  if (toolKind === 'fetch' && !scope.web) return false
  const reading = toolKind === 'read' || toolKind === 'search'
  if (reading && options?.allowOutsideReads) return true
  if (locations.length === 0) {
    return toolKind === 'think' || toolKind === 'fetch' || toolKind === 'execute'
  }
  const normalizedProject = normalizeLocalPath(projectPath, platform)
  if (
    isAmbiguousLocation(projectPath, normalizedProject, platform) ||
    !isAbsolutePath(normalizedProject, platform)
  ) {
    return false
  }
  const project = pathKey(normalizedProject, platform)
  const edit = toolKind === 'edit' || toolKind === 'delete' || toolKind === 'move'
  const roots = reading ? validRootKeys(readRoots, platform) : []
  const writeEntries = validRootKeys(options?.writeRoots ?? [], platform)
  return locations.every((location) => {
    const key = locationKey(normalizedProject, location, platform)
    if (key === null) return false
    if (inside(key, project, platform)) {
      return !edit || !hasGitSegment(key, platform)
    }
    for (const writable of writeEntries) {
      if (inside(key, writable, platform)) {
        return !edit || !hasGitSegment(key, platform)
      }
    }
    return roots.some((root) => inside(key, root, platform))
  })
}

/**
 * The `allow_once` option to answer with, or null to let the request wait. An `allow_always`
 * option is never picked: it would outlive the run in the agent's own settings.
 */
export function scopeAnswer(
  scope: PermissionScope,
  projectPath: string,
  request: ScopeRequest,
  platform: Platform,
  readRoots: readonly string[] = [],
  options?: ScopeCheckOptions,
): string | null {
  if (!withinScope(scope, projectPath, request, platform, readRoots, options)) return null
  return request.options.find((option) => option.kind === 'allow_once')?.id ?? null
}

/**
 * Canonicalizes `projectPath`, extra roots, and every request location against the filesystem via
 * `realpath` (with missing-tail ancestor resolution for new files). Fails closed (`null`) if
 * `projectPath` or any location is ambiguous, dangling, cyclic, or otherwise unresolvable.
 */
export function prepareScopeCheck(
  projectPath: string,
  locations: readonly string[],
  platform: Platform,
  readRoots: readonly string[] = [],
  options?: ScopeCheckOptions,
  fsOps: ScopeFs = DEFAULT_SCOPE_FS,
): PreparedScopeCheck | null {
  const canonicalProject = resolveScopeRoot(projectPath, platform, fsOps)
  if (canonicalProject === null) return null

  const resolvedLocations: string[] = []
  for (const location of locations) {
    const canonical = resolveScopeLocation(canonicalProject, location, platform, fsOps)
    if (canonical === null) return null
    resolvedLocations.push(canonical)
  }

  const resolvedReadRoots = new Set<string>()
  for (const root of readRoots) {
    const canonical = resolveScopeRoot(root, platform, fsOps)
    if (canonical !== null) resolvedReadRoots.add(canonical)
  }

  const resolvedWriteRoots = new Set<string>()
  for (const root of options?.writeRoots ?? []) {
    const canonical = resolveScopeRoot(root, platform, fsOps)
    if (canonical !== null) resolvedWriteRoots.add(canonical)
  }

  return {
    projectPath: canonicalProject,
    locations: resolvedLocations,
    readRoots: [...resolvedReadRoots],
    writeRoots: [...resolvedWriteRoots],
  }
}

/**
 * Resolves filesystem identity (symlinks and on-disk casing) for roots and locations before
 * evaluating `withinScope`, failing closed on any unresolved or ambiguous path.
 */
export function withinResolvedScope(
  scope: PermissionScope,
  projectPath: string,
  request: Pick<ScopeRequest, 'toolKind' | 'locations'>,
  platform: Platform,
  readRoots: readonly string[] = [],
  options?: ScopeCheckOptions,
  fsOps: ScopeFs = DEFAULT_SCOPE_FS,
): boolean {
  const { toolKind, locations } = request
  if (!allowedKinds(scope.level).includes(toolKind)) return false
  if (toolKind === 'fetch' && !scope.web) return false
  const reading = toolKind === 'read' || toolKind === 'search'
  if (reading && options?.allowOutsideReads) return true
  if (locations.length === 0) {
    return toolKind === 'think' || toolKind === 'fetch' || toolKind === 'execute'
  }
  const prepared = prepareScopeCheck(projectPath, locations, platform, readRoots, options, fsOps)
  if (prepared === null) return false
  return withinScope(
    scope,
    prepared.projectPath,
    { toolKind, locations: prepared.locations },
    platform,
    prepared.readRoots,
    {
      ...(options?.allowOutsideReads ? { allowOutsideReads: true } : {}),
      ...(prepared.writeRoots.length > 0 ? { writeRoots: prepared.writeRoots } : {}),
    },
  )
}

/** Filesystem-canonicalized variant of `scopeAnswer` for live permission enforcement. */
export function resolvedScopeAnswer(
  scope: PermissionScope,
  projectPath: string,
  request: ScopeRequest,
  platform: Platform,
  readRoots: readonly string[] = [],
  options?: ScopeCheckOptions,
  fsOps: ScopeFs = DEFAULT_SCOPE_FS,
): string | null {
  if (!withinResolvedScope(scope, projectPath, request, platform, readRoots, options, fsOps)) {
    return null
  }
  return request.options.find((option) => option.kind === 'allow_once')?.id ?? null
}

/** Whether a tool kind mutates files and is therefore subject to workflow `allowed_paths`. */
export function isFileMutationToolKind(toolKind: ToolKind): boolean {
  return toolKind === 'edit' || toolKind === 'delete' || toolKind === 'move'
}

/**
 * Whether a tool call violates an active workflow step `allowed_paths` allowlist.
 * Non-file-mutating tool kinds return false; file-mutating tools fail closed (`true`) when
 * locations are empty, blank, unresolvable, outside the project, or outside every allowlist entry.
 */
export function isOutsideStepAllowedPaths(
  input: {
    allowedPaths: readonly string[] | undefined
    projectPath: string
    toolKind: ToolKind
    locations: readonly { path: string }[]
    platform: Platform
  },
  fsOps: ScopeFs = DEFAULT_SCOPE_FS,
): boolean {
  const { allowedPaths, projectPath, toolKind, locations, platform } = input
  if (!allowedPaths || allowedPaths.length === 0) return false
  if (!isFileMutationToolKind(toolKind)) return false
  if (locations.length === 0) return true
  const rawPaths = locations.map((loc) => loc.path)
  if (rawPaths.some((target) => typeof target !== 'string' || target.trim() === '')) return true
  const prepared = prepareScopeCheck(projectPath, rawPaths, platform, [], undefined, fsOps)
  if (prepared === null) return true
  const p = platform === 'win32' ? path.win32 : path.posix
  const fold = platform === 'win32' ? (s: string) => s.toLowerCase() : (s: string) => s
  return prepared.locations.some((resolved) => {
    const rel = p.relative(prepared.projectPath, resolved)
    if (!rel || rel === '..' || rel.startsWith(`..${p.sep}`) || p.isAbsolute(rel)) return true
    const target = fold(rel.replace(/\\/g, '/'))
    return !allowedPaths.some((pattern) => {
      const clean = fold(pattern.replace(/\/+$/, ''))
      return target === clean || target.startsWith(`${clean}/`)
    })
  })
}

function separator(platform: Platform): string {
  return platform === 'win32' ? '\\' : '/'
}

function stripWindowsPrefix(value: string, platform: Platform): string {
  if (platform !== 'win32') return value
  if (value.startsWith('\\\\?\\UNC\\')) return `\\\\${value.slice(8)}`
  if (value.startsWith('\\\\?\\')) return value.slice(4)
  return value
}

function trimTrailingSeparators(value: string, platform: Platform): string {
  const p = platform === 'win32' ? path.win32 : path.posix
  const root = p.parse(value).root
  let end = value.length
  while (end > root.length && (value[end - 1] === p.sep || value[end - 1] === '/')) end--
  return value.slice(0, end)
}

function isAmbiguousLocation(raw: string, local: string, platform: Platform): boolean {
  if (raw === '' || raw.includes('\0') || local.includes('\0')) return true
  if (FILE_URI.test(local)) return true
  if (
    platform === 'win32' &&
    !isAbsolutePath(local, 'win32') &&
    (/^[\\/]/.test(local) || /^[A-Za-z]:/.test(local))
  ) {
    return true
  }
  return false
}

function validRootKeys(roots: readonly string[], platform: Platform): string[] {
  const keys: string[] = []
  for (const root of roots) {
    const local = normalizeLocalPath(root, platform)
    if (isAmbiguousLocation(root, local, platform) || !isAbsolutePath(local, platform)) continue
    keys.push(pathKey(local, platform))
  }
  return keys
}

function isGitSegment(segment: string, platform: Platform): boolean {
  if (platform === 'win32') {
    return segment.replace(/[. ]+$/, '').toLowerCase() === '.git'
  }
  if (platform === 'darwin') {
    return segment.toLowerCase() === '.git'
  }
  return segment === '.git'
}

function hasGitSegment(key: string, platform: Platform): boolean {
  const sep = separator(platform)
  return key.split(sep).some((segment) => isGitSegment(segment, platform))
}

function resolveScopeRoot(rawRoot: string, platform: Platform, fsOps: ScopeFs): string | null {
  const local = normalizeLocalPath(rawRoot, platform)
  if (isAmbiguousLocation(rawRoot, local, platform) || !isAbsolutePath(local, platform)) {
    return null
  }
  const p = platform === 'win32' ? path.win32 : path.posix
  try {
    const resolved = stripWindowsPrefix(fsOps.realpath(p.resolve(local)), platform)
    return isAbsolutePath(resolved, platform) ? trimTrailingSeparators(resolved, platform) : null
  } catch {
    return null
  }
}

function resolveScopeLocation(
  canonicalProject: string,
  location: string,
  platform: Platform,
  fsOps: ScopeFs,
): string | null {
  const local = normalizeLocalPath(location, platform)
  if (isAmbiguousLocation(location, local, platform)) return null
  const sep = separator(platform)
  const rawAbsolute = isAbsolutePath(local, platform)
    ? local
    : `${canonicalProject.endsWith(sep) ? canonicalProject : `${canonicalProject}${sep}`}${local}`
  return canonicalizeWithMissingTail(rawAbsolute, platform, fsOps)
}

function canonicalizeWithMissingTail(
  rawAbsolute: string,
  platform: Platform,
  fsOps: ScopeFs,
): string | null {
  const p = platform === 'win32' ? path.win32 : path.posix
  const sep = separator(platform)
  const parsed = p.parse(rawAbsolute)
  if (!parsed.root) return null
  const remainder = rawAbsolute.slice(parsed.root.length)
  const rawSegments = remainder
    .split(platform === 'win32' ? /[\\/]+/ : /\/+/)
    .filter((seg) => seg !== '' && seg !== '.')
  const hasTrailingSep =
    rawAbsolute.length > parsed.root.length &&
    (rawAbsolute.endsWith('/') || (platform === 'win32' && rawAbsolute.endsWith('\\')))

  // When `..` is present, expand symlinks left-to-right before applying `..` to match kernel
  // path resolution rather than collapsing `<symlink>/..` lexically.
  if (rawSegments.includes('..')) {
    let current: string
    try {
      current = trimTrailingSeparators(
        stripWindowsPrefix(fsOps.realpath(parsed.root), platform),
        platform,
      )
    } catch {
      return null
    }
    let missing = false
    const tail: string[] = []
    for (const seg of rawSegments) {
      if (seg === '..') {
        if (missing) return null
        try {
          current = trimTrailingSeparators(
            stripWindowsPrefix(fsOps.realpath(p.dirname(current)), platform),
            platform,
          )
        } catch {
          return null
        }
        continue
      }
      if (missing) {
        tail.push(seg)
        continue
      }
      const next = p.join(current, seg)
      try {
        current = trimTrailingSeparators(
          stripWindowsPrefix(fsOps.realpath(next), platform),
          platform,
        )
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ENOENT') return null
        try {
          if (fsOps.lstat(next).isSymbolicLink()) return null
        } catch (lstatError) {
          if ((lstatError as NodeJS.ErrnoException).code !== 'ENOENT') return null
        }
        missing = true
        tail.push(seg)
      }
    }
    if (!missing && hasTrailingSep) {
      try {
        current = trimTrailingSeparators(
          stripWindowsPrefix(fsOps.realpath(`${current}${sep}`), platform),
          platform,
        )
      } catch {
        return null
      }
    }
    const joined = tail.length > 0 ? p.join(current, ...tail) : current
    return isAbsolutePath(joined, platform) ? trimTrailingSeparators(joined, platform) : null
  }

  const normalized = p.normalize(rawAbsolute)
  try {
    const resolved = stripWindowsPrefix(fsOps.realpath(normalized), platform)
    return isAbsolutePath(resolved, platform) ? trimTrailingSeparators(resolved, platform) : null
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null
  }

  const tail: string[] = []
  let current = trimTrailingSeparators(normalized, platform)
  for (let depth = 0; depth < 256; depth++) {
    try {
      const resolved = stripWindowsPrefix(fsOps.realpath(current), platform)
      const joined = tail.length > 0 ? p.join(resolved, ...tail.reverse()) : resolved
      return isAbsolutePath(joined, platform) ? trimTrailingSeparators(joined, platform) : null
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null
      try {
        if (fsOps.lstat(current).isSymbolicLink()) return null
      } catch (lstatError) {
        if ((lstatError as NodeJS.ErrnoException).code !== 'ENOENT') return null
      }
      const parent = p.dirname(current)
      if (parent === current) return null
      tail.push(p.basename(current))
      current = trimTrailingSeparators(parent, platform)
    }
  }
  return null
}

/** A location as a key; a relative one resolves against the project, the agent's folder. */
function locationKey(projectPath: string, location: string, platform: Platform): string | null {
  const local = normalizeLocalPath(location, platform)
  if (isAmbiguousLocation(location, local, platform)) return null
  const p = platform === 'win32' ? path.win32 : path.posix
  const absolute = isAbsolutePath(local, platform)
    ? p.normalize(local)
    : p.resolve(projectPath, local)
  return pathKey(absolute, platform)
}

function inside(key: string, root: string, platform: Platform): boolean {
  if (key === root) return true
  const sep = separator(platform)
  return key.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)
}
