// Pure helpers for locating project files on the current or a remote host.

import { normalizeWindowsUrlPathname } from './windows-path'

const HOST_PREFIX = 'kettu-host:'
const HOST_QUALIFIED = /^kettu-host:([0-9a-f]{32}):([\s\S]*)$/
const ABSOLUTE = /^(?:[\\/]|[a-z]:[\\/])/i
const DRIVE = /^[a-z]:/i
const TILDE = /^~(?:$|[\\/])/

export interface ResolvedFilePath {
  /** Absolute path as the project's host writes it, or null when unexpanded or escaping root. */
  absolutePath: string | null
  /** Path relative to the project root using `/`, or null when outside the project. */
  relativePath: string | null
}

function parseHostQualified(path: string): { hostId: string | null; inner: string } {
  if (!path.startsWith(HOST_PREFIX)) return { hostId: null, inner: path }
  const match = HOST_QUALIFIED.exec(path)
  return match ? { hostId: match[1]!, inner: match[2]! } : { hostId: null, inner: path }
}

function stripHostPrefix(path: string): string {
  return parseHostQualified(path).inner
}

function isWindowsPathRoot(root: string): boolean {
  return root.includes('\\') || DRIVE.test(root)
}

/** Whether `path` is already rooted (POSIX `/`, Windows drive, or UNC), excluding `~` paths. */
export function isAbsolutePath(path: string): boolean {
  return ABSOLUTE.test(path)
}

/** A path of the project as its host writes it, joined with the separator the host uses. */
export function hostFilePath(projectPath: string, path: string): string {
  const root = stripHostPrefix(projectPath)
  const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/'
  return path === '' ? root : `${root.replace(/[\\/]+$/, '')}${sep}${path.split('/').join(sep)}`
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

/**
 * `path` relative to `root` with `/` separators when it lies inside `root`, else null. Handles
 * POSIX, Windows (case-insensitive, mixed separators, legacy `/C:/...` URL pathnames), and
 * `kettu-host:` qualified paths and roots.
 */
export function relativeToRoot(path: string, root: string): string | null {
  const parsedPath = parseHostQualified(path)
  const parsedRoot = parseHostQualified(root)
  if (!parsedPath.inner || TILDE.test(parsedPath.inner)) return null
  if (parsedPath.hostId !== null && parsedPath.hostId !== parsedRoot.hostId) return null
  if (!isAbsolutePath(parsedPath.inner)) return normalizeRelative(parsedPath.inner)
  const cleanRoot = parsedRoot.inner.replace(/[\\/]+$/, '')
  const cleanPath = parsedPath.inner
  const windows = isWindowsPathRoot(cleanRoot)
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

/**
 * Resolves non-deleted touched paths from an agent turn into `/`-separated paths relative to
 * `projectPath`, dropping paths outside `projectPath` or belonging to another host.
 */
export function projectTurnPaths(
  touched: readonly { path: string; deleted?: boolean }[],
  projectPath: string,
): Set<string> {
  const paths = new Set<string>()
  for (const item of touched) {
    if (item.deleted) continue
    const relative = relativeToRoot(item.path, projectPath)
    if (relative !== null) paths.add(relative)
  }
  return paths
}

/**
 * Filters `/`-separated project-relative `projectPaths` to entries present in `targets`.
 * Uses case-insensitive matching for Windows project roots so minor casing differences between
 * tool diffs and disk listings still match.
 */
export function filterProjectPaths(
  projectPaths: readonly string[],
  targets: ReadonlySet<string>,
  projectPath: string,
): string[] {
  if (targets.size === 0 || projectPaths.length === 0) return []
  if (!isWindowsPathRoot(stripHostPrefix(projectPath))) {
    return projectPaths.filter((path) => targets.has(path))
  }
  const lowered = new Set<string>()
  for (const target of targets) lowered.add(target.toLowerCase())
  return projectPaths.filter((path) => targets.has(path) || lowered.has(path.toLowerCase()))
}

/** Resolves a diff or tool path into its host absolute path and project-relative path. */
export function resolveFilePath(projectPath: string, path: string): ResolvedFilePath {
  const parsedPath = parseHostQualified(path)
  const parsedRoot = parseHostQualified(projectPath)
  if (!parsedPath.inner || TILDE.test(parsedPath.inner)) {
    return { absolutePath: null, relativePath: null }
  }
  if (parsedPath.hostId !== null && parsedPath.hostId !== parsedRoot.hostId) {
    return { absolutePath: null, relativePath: null }
  }
  const relative = relativeToRoot(path, projectPath)
  if (relative !== null) {
    return { absolutePath: hostFilePath(projectPath, relative), relativePath: relative }
  }
  const rawAbsolute = isAbsolutePath(parsedPath.inner) ? parsedPath.inner : null
  const windows = isWindowsPathRoot(parsedRoot.inner)
  return {
    absolutePath:
      rawAbsolute !== null && windows ? normalizeWindowsUrlPathname(rawAbsolute) : rawAbsolute,
    relativePath: null,
  }
}
