// Pure helpers for decoding, expanding, selecting, and locating active open files in the
// multi-root and single-root Files trees across POSIX, Windows, UNC, and paired-host paths.

import { isAbsolutePath } from './file-location'

const HOST_PREFIX = 'kettu-host:'
const HOST_QUALIFIED = /^kettu-host:([0-9a-f]{32}):([\s\S]*)$/
const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:[\\/]/
const WINDOWS_DRIVE_ROOT = /^[A-Za-z]:\/$/

export interface MultiRootRef {
  path: string
}

export interface MultiRootOpenFileTarget {
  /** Canonical root path from `roots` (matches row keys and `byProject` entries). */
  rootPath: string
  /** Normalized `/`-separated file path relative to `rootPath`. */
  relativePath: string
  /** Tree row key of the owning root node (`${rootPath}\0`). */
  rootKey: string
  /** Tree row key of the file entry (`${rootPath}\0${relativePath}`). */
  entryKey: string
  /** Ancestor folder keys between the root and the file, outermost first. */
  ancestorKeys: string[]
  /** True when the file lives in an attached root different from `projectPath`. */
  isExternal: boolean
}

export interface MultiRootRevealState {
  expanded: ReadonlySet<string>
  selected: string | null
  revealed: string | undefined
  scrollFolderKey: string | null
}

export interface MultiRootRevealTransition extends MultiRootRevealState {
  changed: boolean
}

export interface MultiRootScrollTarget {
  openIndex: number
  scrollFolderIndex: number
  scrollTo: number | null
}

function parseHostPath(value: string): { hostId: string | null; inner: string } {
  if (!value.startsWith(HOST_PREFIX)) return { hostId: null, inner: value }
  const match = HOST_QUALIFIED.exec(value)
  return match ? { hostId: match[1]!, inner: match[2]! } : { hostId: null, inner: value }
}

function isWindowsPath(raw: string): boolean {
  return raw.includes('\\') || WINDOWS_DRIVE_PREFIX.test(raw)
}

/** Normalized comparison key for local, Windows, UNC, and host-qualified workspace root paths. */
export function normalizeWorkspaceRootKey(value: string): string {
  const { hostId, inner } = parseHostPath(value)
  const windows = isWindowsPath(inner)
  let slashed = inner.replace(/\\/g, '/')
  if (slashed.length > 1 && !WINDOWS_DRIVE_ROOT.test(slashed)) {
    slashed = slashed.replace(/\/+$/, '')
  }
  const normalized = windows ? slashed.toLowerCase() : slashed
  return `${hostId ?? ''}\0${normalized}`
}

/** Whether two workspace root paths refer to the same folder on the same host. */
export function sameWorkspaceRootPath(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (!a || !b) return false
  return normalizeWorkspaceRootKey(a) === normalizeWorkspaceRootKey(b)
}

/** Row and expansion key for a workspace root node in `MultiRootFileTree`. */
export function multiRootKey(rootPath: string): string {
  return `${rootPath}\0`
}

/** Row and expansion key for a relative folder or file entry under `rootPath`. */
export function multiRootEntryKey(rootPath: string, relativePath: string): string {
  return `${rootPath}\0${relativePath}`
}

/** Ancestor folders above a `/`-separated relative path, outermost first. */
export function foldersAboveRelativePath(relativePath: string): string[] {
  const folders: string[] = []
  let slash = relativePath.indexOf('/')
  while (slash >= 0) {
    folders.push(relativePath.slice(0, slash))
    slash = relativePath.indexOf('/', slash + 1)
  }
  return folders
}

/**
 * Decodes an active file tab id (`relativePath` for `projectPath`, or `${rootPath}\0${relativePath}`
 * for an attached workspace root) and resolves it against `roots`.
 * Returns null for agent-owned absolute paths, malformed ids, or files whose root is not in `roots`.
 */
export function resolveMultiRootOpenFile(
  projectPath: string,
  openPath: string | null | undefined,
  roots: readonly MultiRootRef[],
): MultiRootOpenFileTarget | null {
  if (!openPath) return null
  const sep = openPath.indexOf('\0')
  if (sep === 0) return null

  const rawRoot = sep > 0 ? openPath.slice(0, sep) : projectPath
  const rawPath = sep > 0 ? openPath.slice(sep + 1) : openPath
  if (!rawPath || rawPath.includes('\0')) return null
  if (isAbsolutePath(rawPath) || HOST_QUALIFIED.test(rawPath)) return null

  const matchedRoot = roots.find((root) => sameWorkspaceRootPath(root.path, rawRoot))
  if (!matchedRoot) return null

  const { inner: matchedInner } = parseHostPath(matchedRoot.path)
  const relativePath = isWindowsPath(matchedInner) ? rawPath.replace(/\\/g, '/') : rawPath
  if (!relativePath || relativePath.startsWith('/')) return null

  const rKey = multiRootKey(matchedRoot.path)
  const ancestorKeys = foldersAboveRelativePath(relativePath).map((folder) =>
    multiRootEntryKey(matchedRoot.path, folder),
  )

  return {
    rootPath: matchedRoot.path,
    relativePath,
    rootKey: rKey,
    entryKey: multiRootEntryKey(matchedRoot.path, relativePath),
    ancestorKeys,
    isExternal: !sameWorkspaceRootPath(matchedRoot.path, projectPath),
  }
}

/**
 * Decodes an active file tab id for the single-root `FileTree`. Returns the relative path only when
 * the tab belongs to `projectPath`, and null for agent absolute paths or external roots.
 */
export function resolveSingleRootOpenFile(
  projectPath: string,
  openPath: string | null | undefined,
): string | null {
  return (
    resolveMultiRootOpenFile(projectPath, openPath, [{ path: projectPath }])?.relativePath ?? null
  )
}

/**
 * Restores initial multi-root expansion keys from saved column state, discarding single-root keys
 * (without a NUL root prefix) left over from before additional folders were attached.
 */
export function initialMultiRootExpanded(
  saved: ReadonlySet<string>,
  projectPath: string,
  roots: readonly MultiRootRef[],
): ReadonlySet<string> {
  const valid = new Set<string>()
  for (const key of saved) {
    if (key.includes('\0')) valid.add(key)
  }
  if (valid.size > 0) return valid
  const current = roots.find((root) => sameWorkspaceRootPath(root.path, projectPath)) ?? roots[0]
  return current ? new Set([multiRootKey(current.path)]) : new Set()
}

/** Extracts the relative folder paths currently expanded under `rootPath`. */
export function collectRootExpandedFolders(
  expanded: ReadonlySet<string>,
  rootPath: string,
): Set<string> {
  const prefix = multiRootKey(rootPath)
  const out = new Set<string>()
  for (const key of expanded) {
    if (key.startsWith(prefix) && key.length > prefix.length) {
      out.add(key.slice(prefix.length))
    }
  }
  return out
}

/** Returns a new expansion set with `target`'s root node and every ancestor folder expanded. */
export function expandMultiRootOpenFile(
  expanded: ReadonlySet<string>,
  target: MultiRootOpenFileTarget,
): Set<string> {
  return new Set([...expanded, target.rootKey, ...target.ancestorKeys])
}

/**
 * Computes the reveal tracking token for `openPath` and its resolved tree target. Prefixing with
 * `multi:` / `other:` ensures transitioning from a single-root column or adding a previously
 * unknown root still triggers expansion, while manual collapses for an unchanged active file stick.
 */
export function multiRootRevealToken(
  openPath: string | undefined,
  target: MultiRootOpenFileTarget | null,
): string | undefined {
  if (target) return `multi:${target.entryKey}`
  if (openPath) return `other:${openPath}`
  return undefined
}

/**
 * Advances the multi-root tree's reveal state when the active file changes: expands the owning root
 * and ancestor folders, selects the active entry key, and clears any pending folder scroll target.
 */
export function revealMultiRootOpenFile(
  state: MultiRootRevealState,
  openPath: string | undefined,
  target: MultiRootOpenFileTarget | null,
): MultiRootRevealTransition {
  const token = multiRootRevealToken(openPath, target)
  if (token === state.revealed) {
    return { ...state, changed: false }
  }
  if (!target) {
    return {
      changed: true,
      expanded: state.expanded,
      selected: state.selected,
      revealed: token,
      scrollFolderKey: null,
    }
  }
  return {
    changed: true,
    expanded: expandMultiRootOpenFile(state.expanded, target),
    selected: target.entryKey,
    revealed: token,
    scrollFolderKey: null,
  }
}

/** Computes the active file row index, folder reveal row index, and virtual-list scroll target. */
export function resolveMultiRootScrollTarget(
  rows: readonly { key: string }[],
  openKey: string | null,
  scrollFolderKey: string | null,
): MultiRootScrollTarget {
  const openIndex = openKey ? rows.findIndex((row) => row.key === openKey) : -1
  const scrollFolderIndex =
    scrollFolderKey === null ? -1 : rows.findIndex((row) => row.key === scrollFolderKey)
  const scrollTo = scrollFolderIndex >= 0 ? scrollFolderIndex : openIndex < 0 ? null : openIndex
  return { openIndex, scrollFolderIndex, scrollTo }
}
