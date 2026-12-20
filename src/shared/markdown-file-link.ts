/**
 * Pure resolution and boundary checking for workspace file links clicked inside the right-side
 * Markdown preview (`MarkdownReader`).
 *
 * Keeps external URLs (`http(s):`, `mailto:`, etc.) and same-document `#anchor` links out of file
 * navigation, rejects any path that climbs outside `projectPath`, and extracts optional `#L42` /
 * `#L42-L50` / `:42` / `:42:5` / `:42-50` line targets.
 */

export interface MarkdownFileLinkContext {
  /** Project root path on its host (may carry a `kettu-host:<id>:` prefix). */
  projectPath: string
  /** Current Markdown file's path relative to `projectPath` (with `/`). */
  currentFilePath: string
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
    return {
      path: resolved,
      candidates: [resolved],
      line,
      endLine,
      trailingSlash,
      absolute: true,
    }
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

  return {
    path: docRelative,
    candidates,
    line,
    endLine,
    trailingSlash,
    absolute: false,
  }
}

export interface ProjectPathIndex {
  known?: ReadonlySet<string>
  knownFolders?: ReadonlySet<string>
  ignored?: readonly string[]
  ignoredFolders?: readonly string[]
  openPaths?: ReadonlySet<string>
}

export interface SelectedMarkdownLinkTarget {
  path: string
  kind: 'file' | 'folder'
  line: number | null
  endLine: number | null
}

/**
 * Chooses the best concrete workspace target from a resolved Markdown link using the project's
 * known file/folder index. Falls back to the primary document-relative path when the project index
 * has not listed the file yet (e.g. an untracked sibling file).
 */
export function selectMarkdownFileTarget(
  resolved: ResolvedMarkdownFileLink,
  index?: ProjectPathIndex,
): SelectedMarkdownLinkTarget {
  const isKnownFile = (candidate: string): boolean => {
    if (!index) return false
    if (index.openPaths?.has(candidate)) return true
    if (index.known?.has(candidate)) return true
    if (index.ignored?.includes(candidate)) return true
    return false
  }

  const isKnownFolder = (candidate: string): boolean => {
    if (!index) return false
    if (index.knownFolders?.has(candidate)) return true
    if (index.ignoredFolders?.includes(candidate)) return true
    return false
  }

  if (resolved.trailingSlash) {
    const folderMatch = resolved.candidates.find((c) => isKnownFolder(c)) ?? resolved.path
    return { path: folderMatch, kind: 'folder', line: null, endLine: null }
  }

  const fileMatch = resolved.candidates.find((c) => isKnownFile(c))
  if (fileMatch) {
    return { path: fileMatch, kind: 'file', line: resolved.line, endLine: resolved.endLine }
  }

  if (resolved.line === null) {
    const folderMatch = resolved.candidates.find((c) => isKnownFolder(c))
    if (folderMatch) {
      return { path: folderMatch, kind: 'folder', line: null, endLine: null }
    }
  }

  return {
    path: resolved.path,
    kind: 'file',
    line: resolved.line,
    endLine: resolved.endLine,
  }
}
