/**
 * Pure resolution and boundary checking for workspace file links clicked inside the right-side
 * Markdown preview (`MarkdownReader`).
 *
 * Keeps external URLs (`http(s):`, `mailto:`, etc.) and same-document `#anchor` links out of file
 * navigation, rejects any path that climbs outside `projectPath`, and extracts optional `#L42` /
 * `#L42-L50` / `:42` / `:42:5` / `:42-50` line targets.
 */

import type { Platform } from './platform'

export interface MarkdownFileLinkContext {
  /** Project root path on its host (may carry a `kettu-host:<id>:` prefix). */
  projectPath: string
  /** Current Markdown file's path relative to `projectPath` (with `/`). */
  currentFilePath: string
  /** Optional host platform owning `projectPath` (inferred as `'win32'` for Windows roots). */
  platform?: Platform
}

export interface ResolvedMarkdownFileLink {
  /** Primary candidate path relative to `projectPath` (with `/`). */
  path: string
  /**
   * Ordered candidate paths relative to `projectPath` (deduplicated).
   * For bare relative paths inside a nested Markdown file (e.g. `src/app.ts` from `docs/guide.md`),
   * lists the document-relative resolution first and the project-root fallback second so callers
   * with a project index can pick the existing file.
   */
  candidates: readonly string[]
  /** 1-based start line if specified (`#L42` / `:42`), else `null`. */
  line: number | null
  /** 1-based inclusive end line if a range was specified (`#L42-L50` / `:42-50`), else `null`. */
  endLine: number | null
  /** True when the original href explicitly ended with `/` (and carried no line suffix). */
  trailingSlash: boolean
  /** True when the original href was an absolute path or `file:` URI inside `projectPath`. */
  absolute: boolean
}

const HOST_QUALIFIED = /^kettu-host:[0-9a-f]{32}:([\s\S]*)$/
const SCHEME = /^[a-z][a-z\d+.-]*:/i
const FILE_URI = /^file:/i
const DRIVE = /^[a-z]:[\\/]/i
const ROOTED_DRIVE = /^\/[a-z]:[\\/]/i
const LINE_HASH = /#L(\d+)(?:-L?(\d+))?$/i
const LINE_COLON = /:(\d+)(?:(?::\d+)|(?:[-–](\d+)))?$/
const PERCENT_RUN = /(?:%[0-9a-f]{2})+/gi

function stripHostPrefix(projectPath: string): string {
  const match = HOST_QUALIFIED.exec(projectPath)
  return match ? match[1]! : projectPath
}

function isWindowsProjectRoot(projectPath: string): boolean {
  const root = stripHostPrefix(projectPath).replace(/[\\/]+$/, '')
  return root !== '' && (DRIVE.test(root) || root.startsWith('\\\\'))
}

const resolvedPlatforms = new WeakMap<ResolvedMarkdownFileLink, Platform>()

function recordResolvedPlatform(
  resolved: ResolvedMarkdownFileLink,
  context: MarkdownFileLinkContext,
): ResolvedMarkdownFileLink {
  const platform =
    context.platform ?? (isWindowsProjectRoot(context.projectPath) ? 'win32' : undefined)
  if (platform !== undefined) resolvedPlatforms.set(resolved, platform)
  return resolved
}

function hasForbiddenSegmentChar(segment: string): boolean {
  return segment.includes('/') || segment.includes('\\') || segment.includes('\0')
}

/**
 * Decodes percent-encoded sequences inside a single path segment using `decodeURIComponent`,
 * rejecting any decoded path separator (`/`, `\`) or NUL byte (`\0`). In `strict` mode (used for
 * `file:` URIs), malformed sequences return `null`; otherwise literal `%` or invalid byte runs
 * stay intact while valid percent-encoded runs in the same segment still decode once.
 */
function decodePathSegment(segment: string, strict: boolean): string | null {
  if (segment.includes('\0')) return null
  if (!segment.includes('%')) return segment
  try {
    const decoded = decodeURIComponent(segment)
    return hasForbiddenSegmentChar(decoded) ? null : decoded
  } catch {
    if (strict) return null
  }
  let invalid = false
  const decoded = segment.replace(PERCENT_RUN, (run) => {
    let part: string
    try {
      part = decodeURIComponent(run)
    } catch {
      part = ''
      let i = 0
      while (i < run.length) {
        let char: string | null = null
        for (let bytes = 4; bytes >= 1; bytes--) {
          const end = i + bytes * 3
          if (end > run.length) continue
          try {
            char = decodeURIComponent(run.slice(i, end))
            i = end
            break
          } catch {
            // Try fewer bytes for a single valid UTF-8 code point.
          }
        }
        if (char !== null) {
          part += char
        } else {
          part += run.slice(i, i + 3)
          i += 3
        }
      }
    }
    if (hasForbiddenSegmentChar(part)) invalid = true
    return part
  })
  return invalid || hasForbiddenSegmentChar(decoded) ? null : decoded
}

/**
 * Decodes each path segment independently while preserving raw `/` and `\` separators.
 * Returns `null` when any segment decodes to a path separator or NUL byte (or fails in strict mode).
 */
function decodePathSegments(rawPath: string, strict: boolean): string | null {
  const parts = rawPath.split(/([\\/])/)
  for (let i = 0; i < parts.length; i += 2) {
    const decoded = decodePathSegment(parts[i]!, strict)
    if (decoded === null) return null
    parts[i] = decoded
  }
  return parts.join('')
}

function fileUriToLocalPath(uri: string): { path: string; hash: string } | null {
  const parsed = URL.parse(uri)
  if (!parsed || parsed.protocol !== 'file:') return null
  if (parsed.host !== '' && parsed.host !== 'localhost') return null
  let decoded = decodePathSegments(parsed.pathname, true)
  if (decoded === null) return null
  if (ROOTED_DRIVE.test(decoded)) decoded = decoded.slice(1)
  return { path: decoded, hash: parsed.hash }
}

function insideProjectRoot(absPath: string, projectPath: string): string | null {
  const root = stripHostPrefix(projectPath).replace(/[\\/]+$/, '')
  if (!root) return null
  const isWindowsRoot = DRIVE.test(root) || root.startsWith('\\\\')
  if (!isWindowsRoot) {
    const normalizedRoot = root.replace(/\\/g, '/')
    const normalizedPath = absPath.replace(/\\/g, '/')
    if (normalizedPath === normalizedRoot) return null
    if (!normalizedPath.startsWith(`${normalizedRoot}/`)) return null
    return normalizedPath.slice(normalizedRoot.length + 1)
  }
  const normalizedRoot = root.replace(/\\/g, '/')
  const normalizedPath = absPath.replace(/\\/g, '/')
  const prefix = `${normalizedRoot}/`
  if (normalizedPath.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) return null
  return normalizedPath.slice(prefix.length)
}

/** Resolves `rawPath` relative to `baseDirSegments`, returning `null` if it climbs above root. */
function resolveWithinRoot(baseDirSegments: readonly string[], rawPath: string): string | null {
  const resolved = [...baseDirSegments]
  for (const segment of rawPath.split(/[\\/]/)) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (resolved.pop() === undefined) return null
      continue
    }
    resolved.push(segment)
  }
  return resolved.length > 0 ? resolved.join('/') : null
}

function parsePositiveInt(raw: string | undefined): number | null {
  if (!raw) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

/**
 * Resolves a Markdown link `href` to a workspace-internal file/folder target when safe, or `null`
 * for external links, same-document `#anchor` links, invalid inputs, or out-of-root escapes.
 */
export function resolveMarkdownFileLink(
  href: string,
  context: MarkdownFileLinkContext,
): ResolvedMarkdownFileLink | null {
  // Trim only raw unencoded surrounding whitespace so percent-encoded `%20` in filenames survives.
  let value = href.trim()
  if (!value || value.includes('\0') || value.startsWith('#') || value.startsWith('//')) return null
  if (/^[/\\]{2}/.test(value) && !value.startsWith('\\\\')) return null

  let hash = ''
  if (FILE_URI.test(value)) {
    const extracted = fileUriToLocalPath(value)
    if (!extracted) return null
    value = extracted.path
    hash = extracted.hash
  } else {
    // Allow Windows drive paths (`C:\...`) while rejecting all other URI schemes (`http:`, `mailto:`, etc.).
    if (SCHEME.test(value) && !DRIVE.test(value)) return null
    const hashIdx = value.indexOf('#')
    if (hashIdx >= 0) {
      hash = value.slice(hashIdx)
      value = value.slice(0, hashIdx)
    }
    const queryIdx = value.indexOf('?')
    if (queryIdx >= 0) {
      value = value.slice(0, queryIdx)
    }
    if (!value) return null
    const decoded = decodePathSegments(value, false)
    if (decoded === null) return null
    value = decoded
    if (ROOTED_DRIVE.test(value)) value = value.slice(1)
  }

  if (!value || value.includes('\0') || /^~(?:[\\/]|$)/.test(value)) return null

  let line: number | null = null
  let endLine: number | null = null

  if (hash) {
    const hashLine = LINE_HASH.exec(hash)
    if (hashLine) {
      line = parsePositiveInt(hashLine[1])
      const parsedEnd = parsePositiveInt(hashLine[2])
      if (line !== null && parsedEnd !== null && parsedEnd > line) endLine = parsedEnd
    }
  }

  if (line === null) {
    const colonLine = LINE_COLON.exec(value)
    if (colonLine && colonLine.index > 0) {
      const candidatePath = value.slice(0, colonLine.index)
      // Do not mistake a bare Windows drive prefix like `C:` for a line suffix.
      if (!/^[a-z]$/i.test(candidatePath)) {
        const parsedStart = parsePositiveInt(colonLine[1])
        if (parsedStart !== null) {
          line = parsedStart
          const parsedEnd = parsePositiveInt(colonLine[2])
          if (parsedEnd !== null && parsedEnd > parsedStart) endLine = parsedEnd
          value = candidatePath
        }
      }
    }
  }

  const trailingSlash = /[\\/]+$/.test(value)
  if (trailingSlash && line !== null) return null

  const normalizedCurrent = context.currentFilePath.replace(/\\/g, '/').replace(/^\/+/, '')
  const currentDirSegments = normalizedCurrent
    .split('/')
    .slice(0, -1)
    .filter((segment) => segment !== '' && segment !== '.')

  const isAbsolute =
    value.startsWith('/') || value.startsWith('\\') || DRIVE.test(value) || value.startsWith('\\\\')

  if (isAbsolute) {
    const inside = insideProjectRoot(value, context.projectPath)
    if (inside === null) return null
    const resolved = resolveWithinRoot([], inside)
    if (resolved === null) return null
    return recordResolvedPlatform(
      {
        path: resolved,
        candidates: [resolved],
        line,
        endLine,
        trailingSlash,
        absolute: true,
      },
      context,
    )
  }

  const explicitRelative = /^(?:\.\.?)(?:[\\/]|$)/.test(value)
  const docRelative = resolveWithinRoot(currentDirSegments, value)
  if (docRelative === null) return null

  const candidates: string[] = [docRelative]
  if (!explicitRelative && currentDirSegments.length > 0) {
    const rootRelative = resolveWithinRoot([], value)
    if (rootRelative !== null && rootRelative !== docRelative) {
      candidates.push(rootRelative)
    }
  }

  return recordResolvedPlatform(
    {
      path: docRelative,
      candidates,
      line,
      endLine,
      trailingSlash,
      absolute: false,
    },
    context,
  )
}

export interface ProjectFolderRead {
  status?: string
  files?: readonly string[]
  folders?: readonly string[]
}

export interface ProjectPathIndex {
  known?: ReadonlySet<string>
  knownFolders?: ReadonlySet<string>
  ignored?: readonly string[]
  ignoredFolders?: readonly string[]
  openPaths?: ReadonlySet<string>
  /** Optional NFC -> exact disk path maps when the host returns non-NFC Unicode paths. */
  normalizedKnown?: ReadonlyMap<string, string>
  normalizedIgnored?: ReadonlyMap<string, string>
  normalizedFolders?: ReadonlyMap<string, string>
  /** Lazily loaded ignored or partial folder contents keyed by folder path. */
  folderReads?: Readonly<Record<string, ProjectFolderRead | undefined>>
  /** Host platform owning the project; enables case-insensitive lookup on Windows and macOS. */
  platform?: Platform
  /** Optional project root path used to infer `'win32'` when `platform` is omitted. */
  projectPath?: string
}

export interface SelectedMarkdownLinkTarget {
  path: string
  kind: 'file' | 'folder'
  line: number | null
  endLine: number | null
}

const caseFoldedSetCache = new WeakMap<ReadonlySet<string>, ReadonlyMap<string, string>>()
const caseFoldedListCache = new WeakMap<readonly string[], ReadonlyMap<string, string>>()

function hasNonAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 0x7f) return true
  }
  return false
}

function foldCaseKey(value: string): string {
  return (hasNonAscii(value) ? value.normalize('NFC') : value).toLowerCase()
}

function caseFoldedSetMap(set: ReadonlySet<string>): ReadonlyMap<string, string> {
  const cached = caseFoldedSetCache.get(set)
  if (cached) return cached
  const map = new Map<string, string>()
  for (const entry of set) {
    const key = foldCaseKey(entry)
    if (!map.has(key)) map.set(key, entry)
  }
  caseFoldedSetCache.set(set, map)
  return map
}

function caseFoldedListMap(list: readonly string[]): ReadonlyMap<string, string> {
  const cached = caseFoldedListCache.get(list)
  if (cached) return cached
  const map = new Map<string, string>()
  for (const entry of list) {
    const key = foldCaseKey(entry)
    if (!map.has(key)) map.set(key, entry)
  }
  caseFoldedListCache.set(list, map)
  return map
}

function parentFolderOf(value: string): string {
  const slash = value.lastIndexOf('/')
  return slash < 0 ? '' : value.slice(0, slash)
}

function lookupSetExact(
  set: ReadonlySet<string> | undefined,
  normalizedMap: ReadonlyMap<string, string> | undefined,
  target: string,
): string | null {
  if (!set) return null
  if (set.has(target)) return target
  if (hasNonAscii(target)) {
    const nfc = target.normalize('NFC')
    if (nfc !== target && set.has(nfc)) return nfc
    const normalized = normalizedMap?.get(nfc)
    if (normalized !== undefined) return normalized
  }
  return null
}

function lookupListExact(
  list: readonly string[] | undefined,
  normalizedMap: ReadonlyMap<string, string> | undefined,
  target: string,
): string | null {
  if (!list || list.length === 0) return null
  if (list.includes(target)) return target
  if (hasNonAscii(target)) {
    const nfc = target.normalize('NFC')
    if (nfc !== target && list.includes(nfc)) return nfc
    const normalized = normalizedMap?.get(nfc)
    if (normalized !== undefined) return normalized
  }
  return null
}

function lookupReadFolderEntry(
  folderReads: Readonly<Record<string, ProjectFolderRead | undefined>> | undefined,
  target: string,
  kind: 'file' | 'folder',
  caseInsensitive: boolean,
): string | null {
  if (!folderReads) return null
  const parent = parentFolderOf(target)
  let read =
    folderReads[parent] ?? (hasNonAscii(parent) ? folderReads[parent.normalize('NFC')] : undefined)
  if (!read && caseInsensitive) {
    const foldedParent = foldCaseKey(parent)
    for (const [key, value] of Object.entries(folderReads)) {
      if (foldCaseKey(key) === foldedParent) {
        read = value
        break
      }
    }
  }
  if (!read || (read.status !== undefined && read.status !== 'read')) return null
  const entries = kind === 'file' ? read.files : read.folders
  if (!entries || entries.length === 0) return null
  if (entries.includes(target)) return target
  if (hasNonAscii(target)) {
    const nfc = target.normalize('NFC')
    for (const entry of entries) {
      if (entry.normalize('NFC') === nfc) return entry
    }
  }
  if (!caseInsensitive) return null
  return caseFoldedListMap(entries).get(foldCaseKey(target)) ?? null
}

/**
 * Chooses the best concrete workspace target from a resolved Markdown link using the project's
 * known file/folder index. Evaluates candidates in priority order (document-relative before
 * project-root fallback) using host filesystem case rules so case-insensitive platforms prefer a
 * document-relative case match over a root fallback, and falls back to the primary document-relative
 * path when the project index has not listed the file yet (e.g. an untracked sibling file).
 */
export function selectMarkdownFileTarget(
  resolved: ResolvedMarkdownFileLink,
  index?: ProjectPathIndex,
): SelectedMarkdownLinkTarget {
  const effectivePlatform =
    index?.platform ??
    (index?.projectPath && isWindowsProjectRoot(index.projectPath) ? 'win32' : undefined) ??
    resolvedPlatforms.get(resolved)
  const caseInsensitive = effectivePlatform === 'win32' || effectivePlatform === 'darwin'

  const matchKnownFile = (candidate: string): string | null => {
    if (!index) return null
    const exact =
      lookupSetExact(index.openPaths, undefined, candidate) ??
      lookupSetExact(index.known, index.normalizedKnown, candidate) ??
      lookupListExact(index.ignored, index.normalizedIgnored, candidate) ??
      lookupReadFolderEntry(index.folderReads, candidate, 'file', false)
    if (exact !== null || !caseInsensitive) return exact
    const folded = foldCaseKey(candidate)
    return (
      (index.openPaths ? caseFoldedSetMap(index.openPaths).get(folded) : undefined) ??
      (index.known ? caseFoldedSetMap(index.known).get(folded) : undefined) ??
      (index.ignored && index.ignored.length > 0
        ? caseFoldedListMap(index.ignored).get(folded)
        : undefined) ??
      lookupReadFolderEntry(index.folderReads, candidate, 'file', true) ??
      null
    )
  }

  const matchKnownFolder = (candidate: string): string | null => {
    if (!index) return null
    const exact =
      lookupSetExact(index.knownFolders, index.normalizedFolders, candidate) ??
      lookupListExact(index.ignoredFolders, undefined, candidate) ??
      lookupReadFolderEntry(index.folderReads, candidate, 'folder', false)
    if (exact !== null || !caseInsensitive) return exact
    const folded = foldCaseKey(candidate)
    return (
      (index.knownFolders ? caseFoldedSetMap(index.knownFolders).get(folded) : undefined) ??
      (index.ignoredFolders && index.ignoredFolders.length > 0
        ? caseFoldedListMap(index.ignoredFolders).get(folded)
        : undefined) ??
      lookupReadFolderEntry(index.folderReads, candidate, 'folder', true) ??
      null
    )
  }

  if (resolved.trailingSlash) {
    for (const candidate of resolved.candidates) {
      const folderMatch = matchKnownFolder(candidate)
      if (folderMatch !== null) {
        return { path: folderMatch, kind: 'folder', line: null, endLine: null }
      }
    }
    return { path: resolved.path, kind: 'folder', line: null, endLine: null }
  }

  for (const candidate of resolved.candidates) {
    const fileMatch = matchKnownFile(candidate)
    if (fileMatch !== null) {
      return { path: fileMatch, kind: 'file', line: resolved.line, endLine: resolved.endLine }
    }
  }

  if (resolved.line === null) {
    for (const candidate of resolved.candidates) {
      const folderMatch = matchKnownFolder(candidate)
      if (folderMatch !== null) {
        return { path: folderMatch, kind: 'folder', line: null, endLine: null }
      }
    }
  }

  return {
    path: resolved.path,
    kind: 'file',
    line: resolved.line,
    endLine: resolved.endLine,
  }
}
