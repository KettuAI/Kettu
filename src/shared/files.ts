// A project's files as the Files pane lists, reads and searches them through the agent host.

import { preserveEditorLineBreaks } from './editor-text'
import type { MediaFile, MediaGrant } from './media'
import type { Platform } from './platform'
import type { ShownEncoding } from './text-encoding'

/** Paths are relative to the project's root, with `/` between segments on every platform. */
export interface FileList {
  paths: string[]
  /** Folders with nothing in them on disk, which no path in `paths` names. */
  folders: string[]
  /**
   * Files git ignores, outside the folders of `ignoredFolders`. Absent outside a repository, and
   * from a host that lists none.
   */
  ignored?: string[]
  /** Folders git ignores as a whole, whose insides are read with `files.listFolder` when opened. */
  ignoredFolders?: string[]
  /**
   * Folders whose contents were truncated or omitted when the project exceeded FILE_LIST_LIMIT,
   * omitted when empty. Their direct children are read on demand with `files.listFolder`.
   */
  partialFolders?: string[]
  /**
   * Symlinked folders pointing outside the project root, omitted when empty. Not expanded into to
   * preserve workspace boundaries.
   */
  externalSymlinks?: string[]
  /** The project holds more files than FILE_LIST_LIMIT; the list stops there. */
  truncated: boolean
  /** Names what the list holds, to ask with next time. Absent from a host without it. */
  digest?: string
  /** The list the caller asked with is still right, so it is left out and `paths` is empty. */
  unchanged?: true
}

/** A folder's own files and folders, by their paths from the project's root. */
export interface FolderList {
  files: string[]
  folders: string[]
  /**
   * Direct symlinked folders pointing outside the project root, omitted when empty. Not expanded
   * into to preserve workspace boundaries.
   */
  externalSymlinks?: string[]
  /** The folder holds more than FILE_LIST_LIMIT entries; the list stops there. */
  truncated: boolean
}

/**
 * Where a link in a project leads, as `files.linkTarget` tells the user who opened it. Only a folder
 * outside the project is named; `path` is the link itself, never what lies beyond it.
 */
export type ProjectLinkTarget =
  | { kind: 'outside'; path: string; target: string; add: LinkFolderAdd }
  | { kind: 'inside' | 'file' | 'missing' | 'loop' }

/** Whether the folder a link leads to can join the project the link is in. */
export type LinkFolderAdd =
  | { state: 'ok' }
  /** `within`, a folder of the project, already is or holds it. */
  | { state: 'added'; within: string }
  /** From a host that keeps a folder to one project. */
  | { state: 'other-project'; name: string }
  /** A disk root, a home folder or another folder a link must not bring in. */
  | { state: 'restricted' }
  /** The link's folder belongs to no project, as a session's worktree. */
  | { state: 'no-project' }

/** The link a project folder is added from, with the target the user was shown. */
export interface ProjectFolderLink {
  projectPath: string
  path: string
  target: string
}

/** Lightweight existence and kind check for a relative path strictly inside a project root. */
export interface ProjectPathStat {
  kind: 'file' | 'folder'
  /** Normalized project-relative path with `/` separators. */
  path: string
}

/** A file or folder outside the project that exists, by its absolute path in the host's own form. */
export interface OutsidePathStat {
  kind: 'file' | 'folder'
  path: string
}

export type FileContent =
  // `version` is the SHA-256 of the bytes; `editable` is false when they are not valid UTF-8 or are
  // shown in another encoding, since saving writes UTF-8, or the file is one an agent keeps for
  // itself. `encoding` is left out by an older host and where it cannot be chosen.
  | {
      kind: 'text'
      path: string
      size: number
      text: string
      version: string
      editable: boolean
      encoding?: ShownEncoding
    }
  // Named as media or a document and its first bytes say which kind: not read, but granted on the
  // media scheme.
  | { kind: 'media'; path: string; grant: MediaGrant }
  | { kind: 'binary'; path: string; size: number; encoding?: ShownEncoding }
  // Larger than `limit`, which is FILE_READ_LIMIT (or HTML_PREVIEW_LIMIT for HTML files); not read.
  | { kind: 'too-large'; path: string; size: number; limit: number }

/**
 * `files.read` as a paired device gets it: a media file is described, not granted, since only
 * main serves the media scheme; the device reads its bytes with `media.read`.
 */
export type DeviceFileContent =
  | Exclude<FileContent, { kind: 'media' }>
  | { kind: 'media'; path: string; media: Omit<MediaFile, 'path'> }

/** A saved file's new version and size in bytes. */
export interface FileWritten {
  version: string
  size: number
}

export interface FileMatch {
  path: string
  line: number // 1-based
  text: string // the line, windowed to FILE_MATCH_CHARS around the first match
}

export interface FileSearch {
  matches: FileMatch[]
  /**
   * More lines match than FILE_SEARCH_LIMIT, or the search could not inspect every file (for
   * example, `git grep` hit its buffer limit or the non-git fallback hit its file/byte limits).
   */
  truncated: boolean
}

export interface RootFileSearchMatch<Root> extends FileMatch {
  root: Root
}

export interface MergedRootFileSearch<Root> {
  matches: RootFileSearchMatch<Root>[]
  truncated: boolean
}

export type RootFileSearchState<Root> =
  | { status: 'idle' }
  | { status: 'searching'; query: string; scopeKey?: string }
  | {
      status: 'done'
      query: string
      scopeKey?: string
      result: MergedRootFileSearch<Root>
      partialError: boolean
    }
  | { status: 'failed'; query: string; scopeKey?: string; error: string }

export type FileSearchView<Root> =
  | { kind: 'hint' }
  | { kind: 'searching' }
  | { kind: 'failed'; error: string }
  | { kind: 'empty'; truncated: boolean; partialError: boolean }
  | {
      kind: 'results'
      matches: RootFileSearchMatch<Root>[]
      truncated: boolean
      partialError: boolean
    }

/** Merges content search results returned from parallel `files.search` calls across workspace roots. */
export function mergeRootFileSearchResults<Root>(
  results: readonly { root: Root; result: FileSearch }[],
): MergedRootFileSearch<Root> {
  const matches: RootFileSearchMatch<Root>[] = []
  let truncated = false
  for (const entry of results) {
    if (entry.result.truncated) truncated = true
    for (const match of entry.result.matches) {
      matches.push({ ...match, root: entry.root })
    }
  }
  return { matches, truncated }
}

/**
 * Reduces parallel `files.search` outcomes across workspace roots into a terminal search state.
 * Fails only when every root rejects; otherwise merges surviving results and preserves
 * `partialError` even when the surviving roots return zero matches.
 */
export function resolveSettledFileSearch<Root>(
  query: string,
  settled: readonly PromiseSettledResult<{ root: Root; result: FileSearch }>[],
  formatError: (reason: unknown) => string,
  scopeKey?: string,
): Extract<RootFileSearchState<Root>, { status: 'done' | 'failed' }> {
  const succeeded: { root: Root; result: FileSearch }[] = []
  let hasError = false
  let firstError: unknown = null
  for (const outcome of settled) {
    if (outcome.status === 'fulfilled') {
      succeeded.push(outcome.value)
    } else if (!hasError) {
      hasError = true
      firstError = outcome.reason
    }
  }
  if (succeeded.length === 0 && hasError) {
    return {
      status: 'failed',
      query,
      ...(scopeKey !== undefined ? { scopeKey } : {}),
      error: formatError(firstError),
    }
  }
  return {
    status: 'done',
    query,
    ...(scopeKey !== undefined ? { scopeKey } : {}),
    result: mergeRootFileSearchResults(succeeded),
    partialError: hasError,
  }
}

/**
 * Resolves the presentation state for content search results so partial root failures and
 * truncated/incomplete scans remain visible alongside zero-match empty states as well as
 * non-empty match lists.
 */
export function resolveFileSearchView<Root>(
  query: string,
  state: RootFileSearchState<Root>,
  scopeKey?: string,
): FileSearchView<Root> {
  if (!query) return { kind: 'hint' }
  if (state.status === 'idle' || state.query !== query) return { kind: 'searching' }
  if (scopeKey !== undefined && state.scopeKey !== scopeKey) return { kind: 'searching' }
  if (state.status === 'failed') return { kind: 'failed', error: state.error }
  if (state.status !== 'done') return { kind: 'searching' }
  if (state.result.matches.length === 0) {
    return {
      kind: 'empty',
      truncated: state.result.truncated,
      partialError: state.partialError,
    }
  }
  return {
    kind: 'results',
    matches: state.result.matches,
    truncated: state.result.truncated,
    partialError: state.partialError,
  }
}

export const FILE_LIST_LIMIT = 50_000
export const FILE_READ_LIMIT = 1024 * 1024
/** Maximum size in bytes for reading and previewing HTML files (10 MB). */
export const HTML_PREVIEW_LIMIT = 10_000_000
/** Threshold in bytes above which an HTML preview displays a dismissible large-file banner (2 MB). */
export const HTML_PREVIEW_WARN_BYTES = 2_000_000
export const FILE_SEARCH_LIMIT = 500
export const FILE_MATCH_CHARS = 300
/** Maximum filename component length (UTF-16 code units on Windows, UTF-8 bytes on POSIX). */
export const MAX_FILE_NAME_LENGTH = 255

function codePointUtf8Bytes(codePoint: number): number {
  if (codePoint <= 0x7f) return 1
  if (codePoint <= 0x7ff) return 2
  if (codePoint <= 0xffff) return 3
  return 4
}

function fileNameLength(value: string, utf16: boolean): number {
  if (utf16) return value.length
  let bytes = 0
  for (const ch of value) {
    bytes += codePointUtf8Bytes(ch.codePointAt(0)!)
  }
  return bytes
}

function truncateFileStem(stem: string, maxUnits: number, utf16: boolean): string {
  if (maxUnits <= 0) return ''
  let used = 0
  let end = 0
  for (const ch of stem) {
    const cost = utf16 ? ch.length : codePointUtf8Bytes(ch.codePointAt(0)!)
    if (used + cost > maxUnits) break
    used += cost
    end += ch.length
  }
  return stem.slice(0, end)
}

/**
 * Formats the `n`th copy name (`a copy.ts`, `a copy 2.ts`; folders keep no extension), clamping
 * the stem without splitting surrogate pairs or multi-byte UTF-8 characters so the resulting
 * basename stays within the platform's 255-unit filename component limit. Returns `null` when
 * even a single stem code point plus suffix and extension cannot fit.
 */
export function copyFileName(
  name: string,
  n: number,
  folder: boolean,
  platform?: Platform,
): string | null {
  const dot = folder ? -1 : name.lastIndexOf('.')
  // A leading dot starts a name such as `.env`, not an extension.
  const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
  const suffix = ` copy${n > 1 ? ` ${n}` : ''}`
  const utf16 = platform === 'win32'
  const candidate = `${stem}${suffix}${extension}`
  if (fileNameLength(candidate, utf16) <= MAX_FILE_NAME_LENGTH) return candidate
  const stemBudget =
    MAX_FILE_NAME_LENGTH - fileNameLength(suffix, utf16) - fileNameLength(extension, utf16)
  const truncatedStem = truncateFileStem(stem, stemBudget, utf16)
  if (truncatedStem.length === 0) return null
  return `${truncatedStem}${suffix}${extension}`
}

export type FileSearchTruncationNotice = 'limit' | 'incomplete' | null

/**
 * Classifies which truncation footer a settled content search view should display:
 * - `'limit'` when results reached `matchLimit` (`FILE_SEARCH_LIMIT`);
 * - `'incomplete'` when the search ended truncated before reaching `matchLimit` (including 0 hits),
 *   such as skipped oversized files, non-git scan caps, or `git grep` buffer truncation;
 * - `null` when the search finished without truncation.
 */
export function resolveFileSearchTruncationNotice<Root>(
  view: FileSearchView<Root>,
  matchLimit = FILE_SEARCH_LIMIT,
): FileSearchTruncationNotice {
  if (view.kind === 'empty') return view.truncated ? 'incomplete' : null
  if (view.kind !== 'results' || !view.truncated) return null
  return view.matches.length >= matchLimit ? 'limit' : 'incomplete'
}

const FILE_MATCH_ELLIPSIS = '…'
// Keep a short lead before the first match so the keyword stays visible inside narrow one-line rows.
const FILE_MATCH_LEAD_CHARS = 24
const WHITESPACE_CHAR = /\s/

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

function findFirstMatch(text: string, query: string): { start: number; end: number } | null {
  if (query === '') return null
  const lowerQuery = query.toLowerCase()
  if (lowerQuery === '') return null
  const lowerText = text.toLowerCase()
  const matchAt = lowerText.indexOf(lowerQuery)
  if (matchAt < 0) return null
  if (lowerText.length === text.length) {
    return { start: matchAt, end: Math.min(text.length, matchAt + lowerQuery.length) }
  }
  // Map offsets back to `text` when case folding changes UTF-16 length (e.g. U+0130 -> "i\u0307").
  let lowerOffset = 0
  let start = -1
  let end = text.length
  const matchEndInLower = matchAt + lowerQuery.length
  for (let i = 0; i < text.length;) {
    const code = text.codePointAt(i)!
    const step = code > 0xffff ? 2 : 1
    const foldedLen = text.slice(i, i + step).toLowerCase().length
    const nextLowerOffset = lowerOffset + foldedLen
    if (start < 0 && nextLowerOffset > matchAt) start = i
    if (start >= 0 && nextLowerOffset >= matchEndInLower) {
      end = i + step
      break
    }
    lowerOffset = nextLowerOffset
    i += step
  }
  return start >= 0 ? { start, end } : null
}

/**
 * Formats a content-search match line within `maxChars` UTF-16 code units.
 * Lines already within `maxChars` (after stripping a trailing CR) are returned unchanged.
 * Longer lines are windowed around the first case-insensitive literal match of `query`, keeping
 * UTF-16 surrogate pairs intact, skipping redundant leading whitespace after a leading cut, and
 * marking omitted ends with U+2026.
 */
export function formatFileMatchPreview(
  line: string,
  query: string,
  maxChars = FILE_MATCH_CHARS,
): string {
  const text = line.endsWith('\r') ? line.slice(0, -1) : line
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  if (maxChars === 1) return FILE_MATCH_ELLIPSIS

  const match = findFirstMatch(text, query)
  if (match === null) {
    let end = maxChars - 1
    if (
      end > 0 &&
      end < text.length &&
      isLowSurrogate(text.charCodeAt(end)) &&
      isHighSurrogate(text.charCodeAt(end - 1))
    ) {
      end--
    }
    return `${text.slice(0, end)}${FILE_MATCH_ELLIPSIS}`
  }

  const matchLen = match.end - match.start
  const remainingAfterMatch = text.length - match.end
  const maxBodyWithLeadingOnly = maxChars - 1
  const maxBodyWithBoth = Math.max(0, maxChars - 2)
  const balancedLead =
    matchLen >= maxBodyWithBoth
      ? 0
      : Math.min(FILE_MATCH_LEAD_CHARS, Math.floor((maxBodyWithBoth - matchLen) / 2))
  const tailFitsLead = Math.min(
    FILE_MATCH_LEAD_CHARS,
    Math.max(0, maxBodyWithLeadingOnly - matchLen - remainingAfterMatch),
  )
  const lead = Math.max(balancedLead, tailFitsLead)

  // Keep start at 0 when the match fits comfortably near the beginning without wasting a leading ellipsis.
  let start =
    match.start <= lead + 1 && match.end <= maxChars - 1 ? 0 : Math.max(0, match.start - lead)

  if (
    start > 0 &&
    start < text.length &&
    isLowSurrogate(text.charCodeAt(start)) &&
    isHighSurrogate(text.charCodeAt(start - 1))
  ) {
    start = start < match.start ? start + 1 : start - 1
  }

  if (start > 0) {
    while (start < match.start && WHITESPACE_CHAR.test(text[start]!)) {
      start++
    }
  }

  const hasLeading = start > 0
  const available = maxChars - (hasLeading ? 1 : 0)
  let hasTrailing = text.length - start > available
  let bodyLimit = available
  if (hasTrailing && available >= 2) {
    bodyLimit = available - 1
  } else if (hasTrailing) {
    // Keep one content code unit instead of returning two adjacent ellipses when `maxChars === 2`.
    hasTrailing = false
  }

  let end = hasTrailing ? Math.min(text.length, start + bodyLimit) : text.length
  if (
    end > start &&
    end < text.length &&
    isLowSurrogate(text.charCodeAt(end)) &&
    isHighSurrogate(text.charCodeAt(end - 1))
  ) {
    end--
  }
  if (end === start && hasTrailing) {
    hasTrailing = false
    end = Math.min(text.length, start + available)
    if (
      end > start &&
      end < text.length &&
      isLowSurrogate(text.charCodeAt(end)) &&
      isHighSurrogate(text.charCodeAt(end - 1))
    ) {
      end--
    }
  }
  if (hasTrailing) {
    const minEnd = Math.min(end, match.end)
    while (end > minEnd && WHITESPACE_CHAR.test(text[end - 1]!)) {
      end--
    }
  }

  return `${hasLeading ? FILE_MATCH_ELLIPSIS : ''}${text.slice(start, end)}${hasTrailing ? FILE_MATCH_ELLIPSIS : ''}`
}

const HTML_EXTENSION = /\.html?$/i
const MARKDOWN_EXTENSION = /\.(md|markdown|mdx)$/i

/** Whether `path` names an HTML file by extension (`.html` or `.htm`). */
export function isHtmlPath(path: string): boolean {
  return HTML_EXTENSION.test(path)
}

/** Whether `path` names a Markdown file by extension (`.md`, `.markdown`, or `.mdx`). */
export function isMarkdownPath(path: string): boolean {
  return MARKDOWN_EXTENSION.test(path)
}

/** Whether a file opens in rendered Markdown preview rather than the code/source editor. */
export function isMarkdownRendered(
  path: string,
  markdownSource: boolean,
  line: number | null,
): boolean {
  return isMarkdownPath(path) && !markdownSource && line === null
}

export type FilePreviewSelection = readonly [number, number] | 'text' | null

export interface OpenFileTargetInput {
  /** Tab key / relative path, NUL-encoded `root\0relativePath` for an attached root, or absolute host path for an agent file. */
  path: string
  /** Attached workspace root folder when different from the panel's primary `projectPath`. */
  root?: string
  /** Path relative to `root` when `root` is set. */
  relativePath?: string
  /** Present when the file belongs to an agent's own folder (downloaded by absolute host path). */
  agent?: unknown
}

export interface ResolvedOpenFileTarget {
  /** Workspace root owning the file (primary project path or attached folder root). */
  root: string
  /** Path relative to `root`, or absolute host path when `isAgent` is true. */
  path: string
  /** True when the file is an agent-owned file rather than a project-relative file. */
  isAgent: boolean
}

/**
 * Resolves the workspace root and transfer/file path for an open file tab.
 * Attached-folder tabs encode their tab id as `root\0relativePath`; unwrapping `root` and
 * `relativePath` (with a NUL-delimited fallback) ensures downloads and preview fallbacks never
 * pass the primary project path or a NUL-delimited tab id.
 */
export function resolveOpenFileTarget(
  projectPath: string,
  file: OpenFileTargetInput,
): ResolvedOpenFileTarget {
  if (file.agent) {
    return {
      root: file.root || projectPath,
      path: file.relativePath ?? file.path,
      isAgent: true,
    }
  }
  const sep = file.path.indexOf('\0')
  const encodedRoot = sep > 0 ? file.path.slice(0, sep) : null
  const encodedPath = sep > 0 ? file.path.slice(sep + 1) : null
  return {
    root: file.root || encodedRoot || projectPath,
    path: file.relativePath ?? encodedPath ?? file.path,
    isAgent: false,
  }
}

export interface FilePreviewHeaderNoteState {
  mounted: boolean
  unavailable: boolean
}

/**
 * Mount and availability state for the file preview header's "Add note" button.
 * Omitted in rendered Markdown preview (where the selection popover handles notes) and for agent
 * or non-text files; stays stably mounted in code/source mode and becomes unavailable while no
 * line selection is active so header controls never shift when selection changes.
 */
export function filePreviewHeaderNoteState(options: {
  rendered: boolean
  isAgentFile: boolean
  contentKind: FileContent['kind'] | null | undefined
  selected: FilePreviewSelection
}): FilePreviewHeaderNoteState {
  const mounted = !options.rendered && !options.isAgentFile && options.contentKind === 'text'
  return {
    mounted,
    unavailable: !mounted || options.selected === null || options.selected === 'text',
  }
}

/**
 * Default narrow-mode file drawer state when entering the Files workspace: opens the project root
 * tree immediately when no file tabs are open, and stays collapsed when a file is already open.
 */
export function initialFilesNarrowDrawerOpen(hasOpenFiles: boolean): boolean {
  return !hasOpenFiles
}

/**
 * Resolves the narrow file drawer open state across a workspace width measurement or resize.
 * - Initial measurement (`prevWide === null`): clears the drawer flag in wide mode and preserves
 *   it in narrow mode (keeping empty-state auto-open and folder reveal requests intact).
 * - Narrow -> wide: closes the narrow drawer so wide mode uses the docked rail.
 * - Wide -> narrow: collapses when a file is open to preserve reading space, or preserves the
 *   visible file tree when no file is open.
 */
export function nextFilesDrawerOpenOnWidthChange(options: {
  prevWide: boolean | null
  nextWide: boolean
  drawerOpen: boolean
  railOpen: boolean
  hasOpenFiles: boolean
}): boolean {
  const { prevWide, nextWide, drawerOpen, railOpen, hasOpenFiles } = options
  if (prevWide === null) return nextWide ? false : drawerOpen
  if (prevWide === nextWide) return drawerOpen
  if (nextWide) return false
  return !hasOpenFiles && railOpen
}

/** Read and write byte limit for `path`: 10 MB for HTML files, 1 MB for other text files. */
export function fileReadLimit(
  path: string,
  defaultLimit = FILE_READ_LIMIT,
  htmlLimit = HTML_PREVIEW_LIMIT,
): number {
  return isHtmlPath(path) ? htmlLimit : defaultLimit
}

/** Whether `content` is a large HTML file (> 2 MB and <= 10 MB) that shows a top warning banner. */
export function isLargeHtmlPreview(path: string, content: FileContent | null): boolean {
  return (
    content !== null &&
    content.kind === 'text' &&
    isHtmlPath(path) &&
    content.size > HTML_PREVIEW_WARN_BYTES &&
    content.size <= HTML_PREVIEW_LIMIT
  )
}

/** Number of direct entries in a FolderList, including non-expanded external symlink folders. */
export function folderEntryCount(
  list: Pick<FolderList, 'files' | 'folders' | 'externalSymlinks'>,
): number {
  return list.files.length + list.folders.length + (list.externalSymlinks?.length ?? 0)
}

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function isWithinAnyFolder(entryPath: string, roots: ReadonlySet<string>): boolean {
  if (roots.has(entryPath)) return true
  for (
    let slash = entryPath.lastIndexOf('/');
    slash > 0;
    slash = entryPath.lastIndexOf('/', slash - 1)
  ) {
    if (roots.has(entryPath.slice(0, slash))) return true
  }
  return false
}

/**
 * Whether `folder` should be loaded on demand with `files.listFolder` when expanded in the file
 * tree: always for truncated `partialFolders` and their descendants, and for `ignoredFolders` (and
 * their descendants) whenever ignored files are shown.
 */
export function shouldReadFolderOnDemand(options: {
  folder: string
  ignoredFolders?: readonly string[]
  partialFolders?: readonly string[]
  hideIgnored: boolean
}): boolean {
  const { folder, ignoredFolders, partialFolders, hideIgnored } = options
  if (!folder) return false
  if (partialFolders?.length && isWithinAnyFolder(folder, new Set(partialFolders))) return true
  if (
    !hideIgnored &&
    ignoredFolders?.length &&
    isWithinAnyFolder(folder, new Set(ignoredFolders))
  ) {
    return true
  }
  return false
}

/**
 * Returns the cached `folderReads` keys that still belong to an ignored or partial folder root so
 * project refreshes re-read them in place and prune folders now fully covered by `files.list`.
 */
export function retainLazyFolderReadKeys(
  folders: readonly string[],
  ignoredFolders: readonly string[],
  partialFolders: readonly string[] = [],
): string[] {
  if (folders.length === 0) return []
  const roots = new Set([...ignoredFolders, ...partialFolders])
  if (roots.size === 0) return []
  return folders.filter((folder) => isWithinAnyFolder(folder, roots))
}

/**
 * Filters a `files.listFolder` response for tree display when `hideIgnored` is enabled, hiding
 * entries already known to be gitignored while leaving non-ignored children of partial folders
 * visible.
 */
export function filterFolderReadEntries<
  T extends Pick<FolderList, 'files' | 'folders' | 'externalSymlinks'>,
>(
  read: T,
  options: {
    hideIgnored: boolean
    ignored?: ReadonlySet<string>
    ignoredFolders?: ReadonlySet<string>
  },
): T {
  const { hideIgnored, ignored, ignoredFolders } = options
  if (!hideIgnored) return read
  const hasIgnoredFiles = (ignored?.size ?? 0) > 0
  const hasIgnoredFolders = (ignoredFolders?.size ?? 0) > 0
  if (!hasIgnoredFiles && !hasIgnoredFolders) return read
  const isIgnoredFile = (entry: string): boolean =>
    (hasIgnoredFiles && ignored!.has(entry)) ||
    (hasIgnoredFolders && isWithinAnyFolder(entry, ignoredFolders!))
  const isIgnoredFolder = (entry: string): boolean =>
    hasIgnoredFolders && isWithinAnyFolder(entry, ignoredFolders!)
  const files = read.files.filter((entry) => !isIgnoredFile(entry))
  const folders = read.folders.filter((entry) => !isIgnoredFolder(entry))
  const externalSymlinks = read.externalSymlinks?.filter((entry) => !isIgnoredFolder(entry))
  return {
    ...read,
    files,
    folders,
    ...(read.externalSymlinks !== undefined ? { externalSymlinks } : {}),
  }
}

/**
 * Collects external symlink folder paths currently visible in a project's file tree, respecting
 * `hideIgnored` so links inside hidden ignored folders do not leak into the notice while links
 * discovered inside expanded partial folders still surface.
 */
export function collectVisibleExternalSymlinks(options: {
  externalSymlinks?: readonly string[]
  ignoredFolders?: readonly string[]
  partialFolders?: readonly string[]
  hideIgnored: boolean
  folderReads?: Readonly<
    Record<string, { status?: string; externalSymlinks?: readonly string[] } | undefined>
  >
}): string[] {
  const { externalSymlinks, ignoredFolders, partialFolders, hideIgnored, folderReads } = options
  const ignoredRoots = new Set(ignoredFolders ?? [])
  const partialRoots = new Set(partialFolders ?? [])
  const visible = new Set<string>()
  for (const link of externalSymlinks ?? []) {
    if (!link) continue
    if (hideIgnored && ignoredRoots.size > 0 && isWithinAnyFolder(link, ignoredRoots)) continue
    visible.add(link)
  }
  if (folderReads && (ignoredRoots.size > 0 || partialRoots.size > 0)) {
    for (const [folder, read] of Object.entries(folderReads)) {
      if (!read || (read.status !== undefined && read.status !== 'read')) continue
      if (!read.externalSymlinks?.length) continue
      const inIgnored = ignoredRoots.size > 0 && isWithinAnyFolder(folder, ignoredRoots)
      const inPartial = partialRoots.size > 0 && isWithinAnyFolder(folder, partialRoots)
      if (hideIgnored) {
        if (!inPartial || inIgnored) continue
      } else if (!inIgnored && !inPartial) {
        continue
      }
      for (const link of read.externalSymlinks) {
        if (!link) continue
        if (hideIgnored && ignoredRoots.size > 0 && isWithinAnyFolder(link, ignoredRoots)) continue
        visible.add(link)
      }
    }
  }
  return [...visible].sort(compareCodeUnit)
}

/** Splits external symlink paths into a bounded preview slice and remaining overflow count. */
export function formatExternalSymlinkPreview(
  paths: readonly string[],
  maxItems = 5,
): { visible: string[]; overflow: number } {
  if (maxItems <= 0) return { visible: [], overflow: paths.length }
  const visible = paths.slice(0, maxItems)
  return { visible, overflow: Math.max(0, paths.length - visible.length) }
}

function errorReason(error: unknown): unknown {
  if (typeof error !== 'object' || error === null || !('data' in error)) return undefined
  const data = (error as { data?: unknown }).data
  if (typeof data !== 'object' || data === null) return undefined
  return (data as { reason?: unknown }).reason
}

/** 判断文件读取错误是否因为目标路径实际为文件夹。 */
export function isDirectoryReadError(error: unknown): boolean {
  return errorReason(error) === 'is_directory'
}

/** Whether a path was refused because a link leads it out of the project. */
export function isOutsideProjectError(error: unknown): boolean {
  return errorReason(error) === 'outside_project'
}

/** Whether a folder was not added because its link no longer leads where the user was shown. */
export function isLinkChangedError(error: unknown): boolean {
  return errorReason(error) === 'link_changed'
}

/** Whether a file operation failed because a filename or path exceeded the filesystem limit. */
export function isNameTooLongError(error: unknown): boolean {
  return errorReason(error) === 'name_too_long'
}

/** 主机全盘浏览快速入口目录（主目录、桌面、下载、文档、磁盘根）。 */
export interface HostFsRoot {
  label: string
  path: string
  kind: 'home' | 'desktop' | 'downloads' | 'documents' | 'drive' | 'root'
}

export interface HostFsRootsResult {
  home: string
  sep: '/' | '\\'
  roots: HostFsRoot[]
}

/** 主机全盘目录中的单条文件/文件夹元数据。 */
export interface HostFsEntry {
  name: string
  path: string
  kind: 'file' | 'dir' | 'symlink'
  targetKind?: 'file' | 'dir' | 'broken'
  size: number
  mtimeMs: number
  hidden: boolean
  readable: boolean
  writable: boolean
}

export interface HostFsListDirResult {
  path: string
  parent: string | null
  entries: HostFsEntry[]
  truncated: boolean
}

export interface HostFsStatResult extends HostFsEntry {
  mimeType?: string
  isText?: boolean
}

/**
 * Coherent preview, draft, and save state for the host file browser. Every async read and write
 * carries the request generation (`seq`), `hostId`, and file `path` it started with so stale
 * responses can never overwrite a newer selection or mix one file's version with another's path.
 */
export interface HostFilePreviewState {
  seq: number
  hostId: string | null
  selected: HostFsEntry | null
  preview: FileContent | null
  draftText: string | null
  loading: boolean
  error: string | null
  saving: boolean
}

export type HostFilePreviewAction =
  | { type: 'clear'; seq: number; hostId: string | null }
  | {
      type: 'clearIfPath'
      seq: number
      hostId: string | null
      path: string
      platform?: Platform
    }
  | {
      type: 'remapPath'
      seq: number
      hostId: string | null
      from: string
      to: string
      platform?: Platform
    }
  | { type: 'startRead'; seq: number; hostId: string | null; entry: HostFsEntry }
  | {
      type: 'finishRead'
      seq: number
      hostId: string | null
      path: string
      content: FileContent
    }
  | { type: 'failRead'; seq: number; hostId: string | null; path: string; error: string }
  | { type: 'editDraft'; text: string }
  | { type: 'startSave'; seq: number; hostId: string | null; path: string }
  | {
      type: 'finishSave'
      seq: number
      hostId: string | null
      path: string
      savedText: string
      version: string
    }
  | { type: 'failSave'; seq: number; hostId: string | null; path: string }

export interface HostFileSaveTarget {
  seq: number
  hostId: string | null
  path: string
  text: string
  version: string
}

export function createHostFilePreviewState(hostId: string | null): HostFilePreviewState {
  return {
    seq: 0,
    hostId,
    selected: null,
    preview: null,
    draftText: null,
    loading: false,
    error: null,
    saving: false,
  }
}

interface ParsedHostAbsolutePath {
  isWin: boolean
  root: string
  segments: string[]
}

function looksLikeWindowsAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || /^[\\/]{2}[^\\/]/.test(value)
}

function parseHostAbsolutePath(value: string, platform?: Platform): ParsedHostAbsolutePath | null {
  if (!value) return null
  const isWin = platform ? platform === 'win32' : looksLikeWindowsAbsolutePath(value)
  if (isWin) {
    const drive = /^([A-Za-z]:)[\\/]+/.exec(value)
    if (drive) {
      const root = `${drive[1]}\\`
      const rest = value.slice(drive[0].length)
      const segments = rest ? rest.split(/[\\/]+/).filter((segment) => segment !== '') : []
      return { isWin: true, root, segments }
    }
    const unc = /^([\\/]{2}[^\\/]+[\\/][^\\/]+)(?:[\\/]+|$)/.exec(value)
    if (unc) {
      const root = unc[1]!.replace(/\//g, '\\')
      const rest = value.slice(unc[0].length)
      const segments = rest ? rest.split(/[\\/]+/).filter((segment) => segment !== '') : []
      return { isWin: true, root, segments }
    }
    return null
  }
  if (!value.startsWith('/')) return null
  const segments = value
    .slice(1)
    .split('/')
    .filter((segment) => segment !== '')
  return { isWin: false, root: '/', segments }
}

function formatHostAbsolutePath(
  parsed: ParsedHostAbsolutePath,
  segments: readonly string[],
): string {
  if (segments.length === 0) return parsed.root
  if (parsed.isWin) {
    return parsed.root.endsWith('\\')
      ? `${parsed.root}${segments.join('\\')}`
      : `${parsed.root}\\${segments.join('\\')}`
  }
  return `/${segments.join('/')}`
}

function hostPathSegmentKey(
  segment: string,
  platform: Platform | undefined,
  isWin: boolean,
): string {
  if (isWin || platform === 'win32') return segment.toLowerCase()
  if (platform === 'darwin') return segment.normalize('NFC').toLowerCase()
  return segment
}

/**
 * Whether absolute host path `targetPath` equals `ancestorOrFilePath` or lies inside it, honoring
 * host platform case-folding (`win32`, `darwin`), Unicode NFC normalization (`darwin`), and exact
 * segment whitespace without trimming.
 */
export function isHostPathWithin(
  targetPath: string,
  ancestorOrFilePath: string,
  platform?: Platform,
): boolean {
  const parsedTarget = parseHostAbsolutePath(targetPath, platform)
  const parsedAncestor = parseHostAbsolutePath(ancestorOrFilePath, platform)
  if (!parsedTarget || !parsedAncestor || parsedTarget.isWin !== parsedAncestor.isWin) {
    return false
  }
  if (
    hostPathSegmentKey(parsedTarget.root, platform, parsedTarget.isWin) !==
    hostPathSegmentKey(parsedAncestor.root, platform, parsedAncestor.isWin)
  ) {
    return false
  }
  if (parsedTarget.segments.length < parsedAncestor.segments.length) return false
  for (let i = 0; i < parsedAncestor.segments.length; i++) {
    if (
      hostPathSegmentKey(parsedTarget.segments[i]!, platform, parsedTarget.isWin) !==
      hostPathSegmentKey(parsedAncestor.segments[i]!, platform, parsedAncestor.isWin)
    ) {
      return false
    }
  }
  return true
}

function isSameHostPath(a: string, b: string, platform?: Platform): boolean {
  const parsedA = parseHostAbsolutePath(a, platform)
  const parsedB = parseHostAbsolutePath(b, platform)
  if (!parsedA || !parsedB || parsedA.isWin !== parsedB.isWin) return false
  if (parsedA.segments.length !== parsedB.segments.length) return false
  return isHostPathWithin(a, b, platform)
}

/**
 * Remaps absolute host path `targetPath` when it equals or lies inside a renamed `fromPath` ->
 * `toPath`, preserving exact casing and whitespace of any untouched descendant segments. Returns
 * `null` when `targetPath` is unrelated to `fromPath`.
 */
export function remapHostPath(
  targetPath: string,
  fromPath: string,
  toPath: string,
  platform?: Platform,
): string | null {
  const parsedTarget = parseHostAbsolutePath(targetPath, platform)
  const parsedFrom = parseHostAbsolutePath(fromPath, platform)
  const parsedTo = parseHostAbsolutePath(toPath, platform)
  if (
    !parsedTarget ||
    !parsedFrom ||
    !parsedTo ||
    parsedTarget.isWin !== parsedFrom.isWin ||
    parsedFrom.isWin !== parsedTo.isWin
  ) {
    return null
  }
  if (!isHostPathWithin(targetPath, fromPath, platform)) return null
  const remappedSegments = [
    ...parsedTo.segments,
    ...parsedTarget.segments.slice(parsedFrom.segments.length),
  ]
  return formatHostAbsolutePath(parsedTo, remappedSegments)
}

function hostPathBasename(targetPath: string, platform?: Platform): string {
  const parsed = parseHostAbsolutePath(targetPath, platform)
  if (!parsed || parsed.segments.length === 0) return ''
  return parsed.segments[parsed.segments.length - 1]!
}

/**
 * Validates an inline rename draft in the host file browser. Checks raw equality against
 * `originalName` before trimming so entries with leading or trailing spaces (including Unicode
 * whitespace like U+3000 or U+00A0) are never silently renamed on an unedited blur or Enter.
 */
export function resolveHostRenameName(draft: string, originalName: string): string | null {
  if (draft === originalName) return null
  const trimmed = draft.trim()
  if (
    !trimmed ||
    trimmed === originalName ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\')
  ) {
    return null
  }
  return trimmed
}

/**
 * Resolves a directory path typed in the host file browser address bar without stripping trailing
 * Unicode whitespace (e.g. U+3000 / U+00A0) or altering an unchanged `currentPath`.
 */
export function resolveHostPathDraftInput(draft: string, currentPath: string): string | null {
  if (draft.trim().length === 0) return null
  if (draft === currentPath) return draft
  const stripped = draft.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '')
  return stripped.trim().length > 0 ? stripped : null
}

function matchesActivePreview(
  state: HostFilePreviewState,
  seq: number,
  hostId: string | null,
  path: string,
): boolean {
  return (
    state.seq === seq &&
    state.hostId === hostId &&
    state.selected !== null &&
    state.selected.path === path
  )
}

export function hostFilePreviewReducer(
  state: HostFilePreviewState,
  action: HostFilePreviewAction,
): HostFilePreviewState {
  switch (action.type) {
    case 'clear':
      if (action.seq < state.seq) return state
      return {
        seq: action.seq,
        hostId: action.hostId,
        selected: null,
        preview: null,
        draftText: null,
        loading: false,
        error: null,
        saving: false,
      }
    case 'clearIfPath':
      if (
        action.seq < state.seq ||
        state.hostId !== action.hostId ||
        state.selected === null ||
        !isHostPathWithin(state.selected.path, action.path, action.platform)
      ) {
        return state
      }
      return {
        seq: action.seq,
        hostId: action.hostId,
        selected: null,
        preview: null,
        draftText: null,
        loading: false,
        error: null,
        saving: false,
      }
    case 'remapPath': {
      if (action.seq < state.seq || state.hostId !== action.hostId || state.selected === null) {
        return state
      }
      const nextPath = remapHostPath(state.selected.path, action.from, action.to, action.platform)
      if (nextPath === null || nextPath === state.selected.path) return state
      const directRename = isSameHostPath(state.selected.path, action.from, action.platform)
      const nextName = directRename
        ? hostPathBasename(nextPath, action.platform) || state.selected.name
        : state.selected.name
      const nextPreview =
        state.preview !== null
          ? {
              ...state.preview,
              path:
                remapHostPath(state.preview.path, action.from, action.to, action.platform) ??
                nextPath,
            }
          : null
      return {
        ...state,
        seq: action.seq,
        selected: {
          ...state.selected,
          path: nextPath,
          name: nextName,
        },
        preview: nextPreview,
        saving: false,
      }
    }
    case 'startRead':
      if (action.seq < state.seq) return state
      return {
        seq: action.seq,
        hostId: action.hostId,
        selected: action.entry,
        preview: null,
        draftText: null,
        loading: true,
        error: null,
        saving: false,
      }
    case 'finishRead':
      if (
        !matchesActivePreview(state, action.seq, action.hostId, action.path) ||
        action.content.path !== action.path
      ) {
        return state
      }
      return {
        ...state,
        preview: action.content,
        draftText: action.content.kind === 'text' ? action.content.text : null,
        loading: false,
        error: null,
      }
    case 'failRead':
      if (!matchesActivePreview(state, action.seq, action.hostId, action.path)) return state
      return {
        ...state,
        loading: false,
        error: action.error,
      }
    case 'editDraft':
      if (
        !state.selected ||
        !state.selected.writable ||
        state.preview?.kind !== 'text' ||
        !state.preview.editable ||
        state.preview.path !== state.selected.path
      ) {
        return state
      }
      return {
        ...state,
        draftText: action.text,
      }
    case 'startSave':
      if (
        !matchesActivePreview(state, action.seq, action.hostId, action.path) ||
        state.preview?.kind !== 'text' ||
        state.preview.path !== action.path
      ) {
        return state
      }
      return {
        ...state,
        saving: true,
      }
    case 'finishSave':
      if (
        !matchesActivePreview(state, action.seq, action.hostId, action.path) ||
        state.preview?.kind !== 'text' ||
        state.preview.path !== action.path
      ) {
        return state
      }
      return {
        ...state,
        preview: {
          ...state.preview,
          text: action.savedText,
          version: action.version,
        },
        saving: false,
      }
    case 'failSave':
      if (!matchesActivePreview(state, action.seq, action.hostId, action.path)) return state
      return {
        ...state,
        saving: false,
      }
  }
}

function normalizeHostFileLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

export function isHostFilePreviewDirty(state: HostFilePreviewState): boolean {
  return (
    state.selected !== null &&
    state.selected.writable &&
    state.preview?.kind === 'text' &&
    state.preview.editable &&
    state.preview.path === state.selected.path &&
    state.draftText !== null &&
    normalizeHostFileLineEndings(state.draftText) !==
      normalizeHostFileLineEndings(state.preview.text)
  )
}

export function getHostFileSaveTarget(
  state: HostFilePreviewState,
  hostId: string | null,
): HostFileSaveTarget | null {
  if (
    state.saving ||
    state.loading ||
    state.hostId !== hostId ||
    !state.selected ||
    !state.selected.writable ||
    state.preview?.kind !== 'text' ||
    !state.preview.editable ||
    state.preview.path !== state.selected.path ||
    state.draftText === null
  ) {
    return null
  }
  return {
    seq: state.seq,
    hostId: state.hostId,
    path: state.preview.path,
    text: preserveEditorLineBreaks(state.preview.text, state.draftText),
    version: state.preview.version,
  }
}

/**
 * Coherent directory-listing state for the host file browser, scoped to a single `hostId` so
 * host switches and dialog closes never leave stale roots, entries, or path drafts visible.
 */
export interface HostFileBrowserState {
  hostId: string | null
  sep: '/' | '\\'
  roots: HostFsRoot[]
  currentPath: string
  pathDraft: string
  parentPath: string | null
  entries: HostFsEntry[]
  truncated: boolean
  loading: boolean
  error: string | null
}

export type HostFileBrowserAction =
  | { type: 'reset'; hostId: string | null; loading: boolean }
  | { type: 'rootsLoaded'; hostId: string | null; sep: '/' | '\\'; roots: HostFsRoot[] }
  | { type: 'dirStart'; hostId: string | null }
  | {
      type: 'dirLoaded'
      hostId: string | null
      path: string
      parent: string | null
      entries: HostFsEntry[]
      truncated: boolean
    }
  | { type: 'fail'; hostId: string | null; error: string }
  | { type: 'setPathDraft'; pathDraft: string }

export function createHostFileBrowserState(
  hostId: string | null,
  loading = false,
): HostFileBrowserState {
  return {
    hostId,
    sep: '/',
    roots: [],
    currentPath: '',
    pathDraft: '',
    parentPath: null,
    entries: [],
    truncated: false,
    loading,
    error: null,
  }
}

export function hostFileBrowserReducer(
  state: HostFileBrowserState,
  action: HostFileBrowserAction,
): HostFileBrowserState {
  switch (action.type) {
    case 'reset':
      return createHostFileBrowserState(action.hostId, action.loading)
    case 'rootsLoaded':
      if (state.hostId !== action.hostId) return state
      return {
        ...state,
        sep: action.sep,
        roots: action.roots,
      }
    case 'dirStart':
      if (state.hostId !== action.hostId) return state
      return {
        ...state,
        loading: true,
        error: null,
      }
    case 'dirLoaded':
      if (state.hostId !== action.hostId) return state
      return {
        ...state,
        currentPath: action.path,
        pathDraft: action.path,
        parentPath: action.parent,
        entries: action.entries,
        truncated: action.truncated,
        loading: false,
        error: null,
      }
    case 'fail':
      if (state.hostId !== action.hostId) return state
      return {
        ...state,
        loading: false,
        error: action.error,
      }
    case 'setPathDraft':
      return {
        ...state,
        pathDraft: action.pathDraft,
      }
  }
}

/**
 * Whether an async mutation (`fs.mkdir`, `fs.rename`, `fs.delete`, upload) should refresh the
 * directory listing on completion: only while the dialog stays open on the same host and folder.
 */
export function shouldReloadHostBrowserDir(
  current: { open: boolean; hostId: string | null; currentPath: string },
  target: { hostId: string | null; dir: string },
): boolean {
  return (
    current.open &&
    target.dir !== '' &&
    current.hostId === target.hostId &&
    current.currentPath === target.dir
  )
}

function splitRelativeTreeSegments(value: string): string[] {
  return value.split('/').filter((segment) => segment !== '' && segment !== '.')
}

function normalizeRelativeTreePath(value: string): string {
  return splitRelativeTreeSegments(value).join('/')
}

/**
 * Finds the first source path in a batch copy/move that contains `folder` (either equal to
 * `folder` or an ancestor directory of it), returning null when no source self-contains `folder`.
 */
export function findSelfContainedBatchTarget(
  paths: readonly string[],
  folder: string,
  platform?: Platform,
): string | null {
  const target = normalizeRelativeTreePath(folder)
  if (target === '') return null
  for (const source of paths) {
    const normalized = normalizeRelativeTreePath(source)
    if (normalized === '') continue
    if (isRelativePathWithin(target, normalized, platform)) return source
  }
  return null
}

function batchMoveTargetKey(value: string, platform?: Platform): string {
  if (platform === 'darwin') return value.normalize('NFC').toLowerCase()
  if (platform === 'win32') return value.toLowerCase()
  return value
}

/**
 * Whether relative tree path `path` equals `folder` or lies inside it, honoring host platform
 * case-folding (`win32`, `darwin`) and Unicode NFC normalization (`darwin`) segment by segment.
 */
export function isRelativePathWithin(path: string, folder: string, platform?: Platform): boolean {
  const pathSegments = splitRelativeTreeSegments(path)
  const folderSegments = splitRelativeTreeSegments(folder)
  if (folderSegments.length === 0 || pathSegments.length < folderSegments.length) return false
  for (let i = 0; i < folderSegments.length; i++) {
    if (
      batchMoveTargetKey(pathSegments[i]!, platform) !==
      batchMoveTargetKey(folderSegments[i]!, platform)
    ) {
      return false
    }
  }
  return true
}

/**
 * Remaps `path` through `moves` when it equals or lies inside a moved path, preserving exact
 * original casing and Unicode form for any untouched descendant segments.
 */
export function remapMovedRelativePath(
  path: string,
  moves: readonly { from: string; to: string }[],
  platform?: Platform,
): string {
  if (moves.length === 0) return path
  const pathSegments = splitRelativeTreeSegments(path)
  if (pathSegments.length === 0) return path
  for (const move of moves) {
    const fromSegments = splitRelativeTreeSegments(move.from)
    if (fromSegments.length === 0 || pathSegments.length < fromSegments.length) continue
    let matched = true
    for (let i = 0; i < fromSegments.length; i++) {
      if (
        batchMoveTargetKey(pathSegments[i]!, platform) !==
        batchMoveTargetKey(fromSegments[i]!, platform)
      ) {
        matched = false
        break
      }
    }
    if (!matched) continue
    const toSegments = splitRelativeTreeSegments(move.to)
    return [...toSegments, ...pathSegments.slice(fromSegments.length)].join('/')
  }
  return path
}

function outermostRelativePaths(paths: readonly string[], platform?: Platform): string[] {
  const unique: string[] = []
  const seen = new Set<string>()
  for (const path of paths) {
    const normalized = normalizeRelativeTreePath(path)
    if (normalized === '') continue
    const key = splitRelativeTreeSegments(normalized)
      .map((segment) => batchMoveTargetKey(segment, platform))
      .join('/')
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(normalized)
  }
  return unique.filter(
    (path) =>
      !unique.some((other) => other !== path && isRelativePathWithin(path, other, platform)),
  )
}

/**
 * Updates file clipboard entries to follow renamed or moved files and ancestor directories,
 * deduplicating any entries that become nested under another entry in the clipboard.
 */
export function syncClipboardPathsForMoves(
  paths: readonly string[],
  moves: readonly { from: string; to: string }[],
  platform?: Platform,
): string[] {
  if (paths.length === 0 || moves.length === 0) return [...paths]
  let changed = false
  const remapped = paths.map((path) => {
    const next = remapMovedRelativePath(path, moves, platform)
    if (next !== path) changed = true
    return next
  })
  return changed ? outermostRelativePaths(remapped, platform) : [...paths]
}

/**
 * Drops file clipboard entries deleted directly or nested inside any deleted ancestor directory
 * so a later paste never moves or copies a new file created at the old path.
 */
export function pruneClipboardPathsForRemoval(
  paths: readonly string[],
  removed: readonly string[],
  platform?: Platform,
): string[] {
  if (paths.length === 0 || removed.length === 0) return [...paths]
  return paths.filter(
    (path) => !removed.some((deleted) => isRelativePathWithin(path, deleted, platform)),
  )
}

export type TreeEditTarget =
  { kind: 'path'; path: string } | { kind: 'unchanged' } | { kind: 'empty' } | { kind: 'invalid' }

export type TreeEditSession =
  { kind: 'new'; folder: string; type: 'file' | 'folder' } | { kind: 'rename'; path: string }

/**
 * Whether an async file-tree edit completion still owns the active inline editor: returns true
 * only when the tree is still mounted on the same project and the latest edit is the exact same
 * edit object that started the request, so slow remote responses never close or steal focus from
 * a newer inline edit or another project.
 */
export function isCurrentTreeEditSession(params: {
  mounted: boolean
  startedProjectPath: string
  currentProjectPath: string
  startedEdit: TreeEditSession
  currentEdit: TreeEditSession | null
}): boolean {
  return (
    params.mounted &&
    params.currentProjectPath === params.startedProjectPath &&
    params.currentEdit === params.startedEdit
  )
}

/**
 * Resolves a user-typed name in the project file tree for creating a new entry or renaming an
 * existing entry. Checks whether the raw rename input matches the original filename before
 * trimming so names starting or ending with spaces are never stripped on an unedited blur/Enter.
 */
export function resolveTreeEditTarget(
  typed: string,
  edit: { kind: 'new'; folder: string } | { kind: 'rename'; path: string },
): TreeEditTarget {
  if (edit.kind === 'rename') {
    const slash = edit.path.lastIndexOf('/')
    const originalName = edit.path.slice(slash + 1)
    if (typed === originalName) return { kind: 'unchanged' }
  }
  const folder =
    edit.kind === 'new'
      ? edit.folder
      : edit.path.lastIndexOf('/') < 0
        ? ''
        : edit.path.slice(0, edit.path.lastIndexOf('/'))
  const segments = typed
    .trim()
    .split(/[\\/]/)
    .filter((segment) => segment !== '')
  if (segments.length === 0) return { kind: 'empty' }
  if (segments.some((segment) => segment === '.' || segment === '..' || segment === '.git')) {
    return { kind: 'invalid' }
  }
  const joined = segments.join('/')
  const path = folder === '' ? joined : `${folder}/${joined}`
  if (edit.kind === 'rename' && path === edit.path) return { kind: 'unchanged' }
  return { kind: 'path', path }
}

/**
 * Finds the first destination path claimed by two distinct source entries in a batch move into
 * `folder`, returning null when every source maps to a unique destination path. Applies host
 * case-folding on `'darwin'` (with NFC normalization) and `'win32'`, and exact matching on
 * case-sensitive platforms or when `platform` is omitted.
 */
export function findDuplicateBatchMoveTarget(
  paths: readonly string[],
  folder: string,
  platform?: Platform,
): string | null {
  const targetFolder = normalizeRelativeTreePath(folder)
  const seenSources = new Set<string>()
  const seenTargets = new Set<string>()
  for (const source of paths) {
    const normalized = normalizeRelativeTreePath(source)
    if (normalized === '' || seenSources.has(normalized)) continue
    seenSources.add(normalized)
    const name = normalized.slice(normalized.lastIndexOf('/') + 1)
    const target = targetFolder === '' ? name : `${targetFolder}/${name}`
    const targetKey = batchMoveTargetKey(name, platform)
    if (seenTargets.has(targetKey)) return target
    seenTargets.add(targetKey)
  }
  return null
}

/**
 * Pairs original batch source paths with the destination paths reported by `files.move`, excluding
 * entries already located directly inside `folder`.
 */
export function resolveMovedPairs(
  paths: readonly string[],
  folder: string,
  arrived: readonly string[],
): { from: string; to: string }[] {
  if (arrived.length === 0) return []
  const targetFolder = normalizeRelativeTreePath(folder)
  const arrivedSet = new Set(arrived)
  const moves: { from: string; to: string }[] = []
  for (const from of paths) {
    const normalized = normalizeRelativeTreePath(from)
    if (normalized === '') continue
    const name = normalized.slice(normalized.lastIndexOf('/') + 1)
    const to = targetFolder === '' ? name : `${targetFolder}/${name}`
    if (to !== normalized && arrivedSet.has(to)) moves.push({ from, to })
  }
  return moves
}

/**
 * Whether a cut clipboard should be restored after a paste attempt: true only when the move
 * failed without relocating any entry on disk.
 */
export function shouldRestoreCutClipboard(outcome: {
  moved: readonly string[]
  failed: boolean
}): boolean {
  return outcome.failed && outcome.moved.length === 0
}

export interface HostBrowserDeleteTarget {
  hostId: string | null
  hostName: string
  dir: string
  entry: HostFsEntry
}

export type HostBrowserDeleteOutcome =
  | { kind: 'trashed' }
  | { kind: 'deleted-permanently' }
  | { kind: 'needs-permanent-confirm' }
  | { kind: 'error'; error: unknown }

/**
 * Executes a single host-browser `fs.delete` call: Trash by default (`permanently = false`),
 * surfacing `'needs-permanent-confirm'` only when Trash is unavailable (`'unavailable'`).
 */
export async function executeHostBrowserDelete(options: {
  path: string
  permanently: boolean
  deletePath: (path: string, permanently: boolean) => Promise<void>
  errorCodeOf: (error: unknown) => string | null | undefined
}): Promise<HostBrowserDeleteOutcome> {
  const { path, permanently, deletePath, errorCodeOf } = options
  try {
    await deletePath(path, permanently)
    return { kind: permanently ? 'deleted-permanently' : 'trashed' }
  } catch (error) {
    if (!permanently && errorCodeOf(error) === 'unavailable') {
      return { kind: 'needs-permanent-confirm' }
    }
    return { kind: 'error', error }
  }
}

export interface HostBrowserDeleteRunnerOptions {
  deletePath: (hostId: string | null, path: string, permanently: boolean) => Promise<void>
  errorCodeOf: (error: unknown) => string | null | undefined
  getContext: () => { open: boolean; hostId: string | null; currentPath: string }
  onDeleted: (target: HostBrowserDeleteTarget, permanently: boolean) => Promise<void> | void
  onNeedPermanentConfirm: (target: HostBrowserDeleteTarget) => void
  onError: (error: unknown) => void
}

export interface HostBrowserDeleteRunner {
  /** Attempts Trash delete immediately; falls back to permanent confirmation when Trash is unavailable. */
  trash(target: HostBrowserDeleteTarget): Promise<HostBrowserDeleteOutcome | 'skipped'>
  /** Executes permanent deletion after the user confirms the destructive fallback dialog. */
  deletePermanently(target: HostBrowserDeleteTarget): Promise<HostBrowserDeleteOutcome | 'skipped'>
}

function hostBrowserDeleteKey(hostId: string | null, path: string): string {
  return `${hostId ?? ''}\0${path}`
}

/**
 * Coordinates host-browser file deletion with per-path in-flight deduplication, Trash-first
 * immediate deletion, permanent-delete fallback gating, and stale-host suppression.
 */
export function createHostBrowserDeleteRunner(
  options: HostBrowserDeleteRunnerOptions,
): HostBrowserDeleteRunner {
  const inFlight = new Set<string>()

  const run = async (
    target: HostBrowserDeleteTarget,
    permanently: boolean,
  ): Promise<HostBrowserDeleteOutcome | 'skipped'> => {
    const key = hostBrowserDeleteKey(target.hostId, target.entry.path)
    if (inFlight.has(key)) return 'skipped'
    inFlight.add(key)
    try {
      const outcome = await executeHostBrowserDelete({
        path: target.entry.path,
        permanently,
        deletePath: (path, permanent) => options.deletePath(target.hostId, path, permanent),
        errorCodeOf: options.errorCodeOf,
      })
      if (outcome.kind === 'trashed' || outcome.kind === 'deleted-permanently') {
        await options.onDeleted(target, permanently)
        return outcome
      }
      if (outcome.kind === 'needs-permanent-confirm') {
        const ctx = options.getContext()
        if (ctx.open && ctx.hostId === target.hostId) {
          options.onNeedPermanentConfirm(target)
        }
        return outcome
      }
      options.onError(outcome.error)
      return outcome
    } finally {
      inFlight.delete(key)
    }
  }

  return {
    trash: (target) => run(target, false),
    deletePermanently: (target) => run(target, true),
  }
}

export interface CodeEditorLineLookupView {
  readonly documentTop: number
  readonly state: {
    readonly doc: {
      readonly lines: number
      lineAt(pos: number): { readonly number: number }
    }
  }
  lineBlockAtHeight(height: number): { readonly from: number }
}

/**
 * Resolves the 1-based document line number at viewport coordinate `clientY`.
 * CodeMirror's `documentTop` already shifts in viewport coordinates as the editor scrolls, so
 * the document-relative height is `clientY - documentTop` without adding `scrollTop` again.
 */
export function resolveCodeEditorLineAtClientY(
  editor: CodeEditorLineLookupView,
  clientY: number,
): number | null {
  if (editor.state.doc.lines === 0) return null
  if (!Number.isFinite(clientY) || !Number.isFinite(editor.documentTop)) return null
  const height = Math.max(0, clientY - editor.documentTop)
  const block = editor.lineBlockAtHeight(height)
  return editor.state.doc.lineAt(block.from).number
}

export interface HostInlineInputKeyEventLike {
  readonly key: string
  readonly isComposing?: boolean
  readonly keyCode?: number
  preventDefault(): void
  stopPropagation(): void
}

export type HostInlineInputKeyAction = 'ignored' | 'submit' | 'cancel'

/**
 * Handles Enter/Escape keydowns on inline edit inputs (rename, new folder) inside the host file
 * browser dialog. Ignores IME composition, submits on Enter, and consumes Escape propagation so
 * the enclosing dialog stays open on the first Escape press.
 */
export function resolveHostInlineInputKeyDown(
  event: HostInlineInputKeyEventLike,
): HostInlineInputKeyAction {
  if (event.isComposing || event.keyCode === 229) return 'ignored'
  if (event.key === 'Enter') {
    event.preventDefault()
    return 'submit'
  }
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    return 'cancel'
  }
  return 'ignored'
}

export interface HostBrowserCloseAttempt {
  readonly reason?: string
  readonly isEscapeComposing?: boolean
  readonly escapeAlreadyHandled?: boolean
  readonly hasNestedDialog: boolean
  readonly renaming: boolean
  readonly creatingFolder: boolean
  readonly dirty: boolean
}

export type HostBrowserCloseAction =
  'block' | 'cancel-rename' | 'cancel-new-folder' | 'guard-unsaved' | 'close'

/**
 * Resolves what the host file browser dialog should do when Base UI requests a close.
 * Nested confirmation dialogs always block outer dismissal; an Escape key press first cancels an
 * active inline rename or new-folder edit (or blocks if the inline input already consumed that
 * native Escape event) before allowing a subsequent Escape to close or trigger the unsaved guard.
 */
export function resolveHostBrowserCloseAttempt(
  attempt: HostBrowserCloseAttempt,
): HostBrowserCloseAction {
  if (attempt.hasNestedDialog) return 'block'
  if (attempt.reason === 'escape-key') {
    if (attempt.isEscapeComposing || attempt.escapeAlreadyHandled) return 'block'
    if (attempt.renaming) return 'cancel-rename'
    if (attempt.creatingFolder) return 'cancel-new-folder'
  }
  return attempt.dirty ? 'guard-unsaved' : 'close'
}

export interface GitStatusWorkingTreeSnapshot {
  readonly repo: { readonly root: string; readonly gitDir: string } | null
  readonly head: {
    readonly branch: string | null
    readonly oid: string | null
    readonly detached: boolean
  }
  readonly changes: {
    readonly staged: number
    readonly unstaged: number
    readonly untracked: number
    readonly untrackedExact?: boolean
    readonly conflicted: number
    readonly changed?: number
    readonly insertions: number
    readonly deletions: number
  }
  readonly operation: {
    readonly kind: string
    readonly step?: readonly [number, number]
  } | null
  readonly stale: boolean
}

/**
 * Whether a `GitStatus` update reflects a working-tree change that warrants refreshing cached
 * project file listings and open file/diff views. Ignores initial baseline snapshots, stale
 * error-fallback snapshots, and metadata-only refreshes (such as `updatedAt`, `lastFetchedAt`,
 * `upstream` ahead/behind counts, or remote metadata) so idle or polling git updates do not
 * trigger redundant remote file-list scans.
 */
export function shouldRefreshFilesForGitStatus(
  previous: GitStatusWorkingTreeSnapshot | undefined,
  next: GitStatusWorkingTreeSnapshot,
): boolean {
  if (!previous || previous === next || next.stale) return false
  if ((previous.repo === null) !== (next.repo === null)) return true
  if (
    previous.repo &&
    next.repo &&
    (previous.repo.root !== next.repo.root || previous.repo.gitDir !== next.repo.gitDir)
  ) {
    return true
  }
  if (
    previous.head.branch !== next.head.branch ||
    previous.head.oid !== next.head.oid ||
    previous.head.detached !== next.head.detached
  ) {
    return true
  }
  if (
    previous.changes.staged !== next.changes.staged ||
    previous.changes.unstaged !== next.changes.unstaged ||
    previous.changes.untracked !== next.changes.untracked ||
    previous.changes.untrackedExact !== next.changes.untrackedExact ||
    previous.changes.conflicted !== next.changes.conflicted ||
    previous.changes.insertions !== next.changes.insertions ||
    previous.changes.deletions !== next.changes.deletions
  ) {
    return true
  }
  if ((previous.operation === null) !== (next.operation === null)) return true
  if (
    previous.operation &&
    next.operation &&
    (previous.operation.kind !== next.operation.kind ||
      previous.operation.step?.[0] !== next.operation.step?.[0] ||
      previous.operation.step?.[1] !== next.operation.step?.[1])
  ) {
    return true
  }
  return false
}

/** Whether the two say the same but for how many lines were added and removed. */
export function onlyLineCountsChanged(
  previous: GitStatusWorkingTreeSnapshot | undefined,
  next: GitStatusWorkingTreeSnapshot,
): boolean {
  if (!previous || previous.changes.changed !== next.changes.changed) return false
  const { insertions, deletions } = previous.changes
  const changes = { ...next.changes, insertions, deletions }
  return !shouldRefreshFilesForGitStatus(previous, { ...next, changes })
}
