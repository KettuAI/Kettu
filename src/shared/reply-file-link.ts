/**
 * Pure parsing, path-boundary checking, and project-index classification for file and folder
 * references written in session replies (Markdown links and inline code).
 */

import type { Project } from './agent-host'
import type { BotGrant } from './bots'
import type { Platform } from './platform'

export interface ParsedReplyFileRef {
  /** Relative to the project's root, with `/`. */
  path: string
  /** 1-based start line if specified (`:12` / `#L12`), else `null`. */
  line: number | null
  /** 1-based inclusive end line when a range was specified (`:10-20` / `#L10-L20`). */
  endLine?: number | null
  /** Whether the reference named the file by an absolute path, `file:` URI, or expanded `~/` path. */
  absolute: boolean
  /** Whether the reference started with an explicit relative prefix (`./` or `.\`). */
  explicitRelative: boolean
  /** Whether the original path ended with a trailing slash (`/` or `\`). */
  trailingSlash: boolean
}

export interface ReplyProjectIndex {
  known: ReadonlySet<string>
  knownFolders: ReadonlySet<string>
  ignored: readonly string[]
  ignoredFolders: readonly string[]
  /** Optional NFC -> exact disk path index for non-ASCII paths stored in NFD (e.g. macOS). */
  normalizedKnown?: ReadonlyMap<string, string>
  normalizedIgnored?: ReadonlyMap<string, string>
  normalizedFolders?: ReadonlyMap<string, string>
  truncated?: boolean
}

export interface ReplyFolderRead {
  status: 'loading' | 'read' | 'failed'
  files?: readonly string[]
  folders?: readonly string[]
}

export type ReplyPathCheck =
  | { status: 'checking' }
  | {
      status: 'exists'
      kind: 'file' | 'folder'
      /** Exact project-relative path on disk (preserving disk casing/Unicode normalization). */
      path: string
    }
  | { status: 'missing' }
  | { status: 'failed' }

export interface ClassifiedReplyFileRef {
  kind: 'file' | 'folder'
  /** Exact relative path (preserving disk Unicode normalization when matched in the index). */
  path: string
}

const HOST_QUALIFIED = /^kettu-host:([0-9a-f]{32}):([\s\S]*)$/
const SCHEME = /^[a-z][a-z\d+.-]*:/i
const FILE_URI = /^file:/i
const DRIVE = /^[a-z]:[\\/]/i
// `/C:/x`, a Windows path as a URL's path writes it.
const ROOTED_DRIVE = /^\/[a-z]:[\\/]/i
const WINDOWS_UNC = /^\\\\[^\\/]+[\\/][^\\/]+/
const LINE_HASH = /^#L(\d+)(?:-L?(\d+))?$/i
const TRAILING_LINE_HASH = /#L(\d+)(?:-L?(\d+))?$/i
const LINE_COLON = /:(\d+)(?:(?::\d+)|(?:[-–](\d+)))?$/
// A single-segment filename with an extension and `:line` (such as `report.xlsx:1` or
// `README.md:12-20`), which RFC 3986's `SCHEME` regex would otherwise mistake for a URI scheme.
const BARE_FILE_WITH_LINE = /^[^/\\:\s#?]+\.([a-z][a-z\d]{0,15}):(\d+)(?:(?::\d+)|(?:[-–](\d+)))?$/i
const PERCENT_RUN = /(?:%(?!2f|5c|00)[0-9a-f]{2})+/gi
const MAC_PRIVATE_ALIAS = /^\/private(\/(?:tmp|var|etc)(?:\/|$))/i
const HAS_EXTENSION = /(?:^|\/)[^/.][^/]*\.[a-z\d]{1,16}$/i
const BARE_DOMAIN_HOST =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|org|net|edu|gov|mil|int|co|cn|uk|de|jp|fr|ca|au|in|ru|br|info|biz|xyz|gg|tv|me|io|ai|dev|app)$/i

function hasNonAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 0x7f) return true
  }
  return false
}

function hostOfQualifiedPath(value: string): string | null {
  const match = HOST_QUALIFIED.exec(value)
  return match ? match[1]! : null
}

function stripHostPrefix(projectPath: string): string {
  const match = HOST_QUALIFIED.exec(projectPath)
  return match ? match[2]! : projectPath
}

function qualifyRootPath(hostId: string | null, rawPath: string): string {
  return hostId === null ? rawPath : `kettu-host:${hostId}:${rawPath}`
}

function parsePositiveInt(raw: string | undefined): number | null {
  if (!raw) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

function foldMacPrivateAlias(posixPath: string): string {
  return posixPath.replace(MAC_PRIVATE_ALIAS, '$1')
}

function inferHomeFromRoot(slashedRoot: string): string | null {
  const posixHome = /^(\/(?:Users|home)\/[^/]+)(?:\/|$)/.exec(slashedRoot)
  if (posixHome) return posixHome[1]!
  const winHome = /^([a-z]:\/Users\/[^/]+)(?:\/|$)/i.exec(slashedRoot)
  if (winHome) return winHome[1]!
  return null
}

/**
 * Whether `value` is a root-level file name with a `:line` suffix (such as `report.xlsx:1` or
 * `README.md:12-20`) rather than a URI scheme or `*.localhost:port`.
 */
export function isBareFileWithLine(value: string): boolean {
  const match = BARE_FILE_WITH_LINE.exec(value)
  if (!match) return false
  if (match[1]!.toLowerCase() === 'localhost') return false
  return parsePositiveInt(match[2]) !== null
}

/**
 * Safely decodes valid UTF-8 `%XX` sequences while skipping encoded path separators (`%2F`, `%5C`)
 * and NUL bytes (`%00`), leaving literal `%` or invalid byte sequences intact without throwing.
 */
export function safeDecodePercent(value: string): string {
  if (!value.includes('%')) return value
  return value.replace(PERCENT_RUN, (run) => {
    try {
      return decodeURIComponent(run)
    } catch {
      let out = ''
      let i = 0
      while (i < run.length) {
        let decoded: string | null = null
        for (let bytes = 4; bytes >= 1; bytes--) {
          const end = i + bytes * 3
          if (end > run.length) continue
          try {
            decoded = decodeURIComponent(run.slice(i, end))
            i = end
            break
          } catch {
            // Try fewer bytes for a single valid UTF-8 code point.
          }
        }
        if (decoded !== null) {
          out += decoded
        } else {
          out += run.slice(i, i + 3)
          i += 3
        }
      }
      return out
    }
  })
}

function fileUriParts(uri: string): { path: string; hash: string } | null {
  const url = URL.parse(uri)
  if (!url || url.protocol !== 'file:') return null
  const host = url.hostname.toLowerCase()
  if (host !== '' && host !== 'localhost') return null
  let decoded = safeDecodePercent(url.pathname)
  if (ROOTED_DRIVE.test(decoded)) decoded = decoded.slice(1)
  return { path: decoded, hash: url.hash }
}

/**
 * Returns `absPath` relative to `projectPath` when it lies strictly inside it, else `null`.
 * Handles Windows case/separator folding and macOS `/private/(tmp|var|etc)`, case, and NFC folding.
 */
export function insideProjectRoot(
  absPath: string,
  projectPath: string,
  platform?: Platform,
): string | null {
  const rawRoot = stripHostPrefix(projectPath).replace(/[\\/]+$/, '')
  if (!rawRoot) return null
  const isWindowsRoot = DRIVE.test(rawRoot) || rawRoot.startsWith('\\\\')
  const isMac = !isWindowsRoot && platform === 'darwin'
  let cleanRoot = rawRoot.replace(/\\/g, '/')
  let cleanPath = absPath.replace(/\\/g, '/')
  if (isMac) {
    cleanRoot = foldMacPrivateAlias(cleanRoot).normalize('NFC')
    cleanPath = foldMacPrivateAlias(cleanPath).normalize('NFC')
  }
  const prefix = `${cleanRoot}/`
  const matches =
    isWindowsRoot || isMac
      ? cleanPath.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()
      : cleanPath.startsWith(prefix)
  if (!matches) return null
  return cleanPath.slice(prefix.length)
}

/** Resolves a root-relative path, collapsing `.` / `//` and safe internal `..`, rejecting escapes. */
function resolveWithinRoot(rawPath: string): string | null {
  const resolved: string[] = []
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

interface ReplyTarget {
  value: string
  line: number | null
  endLine: number | null
}

/**
 * Decodes the path a reply wrote, plain or as a `file:` URI, and splits off its line suffix. Null
 * for other URLs, `file:` URIs that name a host, and NUL bytes.
 */
function readReplyTarget(text: string, link: boolean): ReplyTarget | null {
  let value = text.trim()
  if (!value || value.includes('\0') || value.startsWith('#') || value.startsWith('//')) return null

  let hash = ''
  if (FILE_URI.test(value)) {
    const parts = fileUriParts(value)
    if (parts === null) return null
    value = parts.path
    hash = parts.hash
  } else {
    // Allow Windows drive paths (`C:\...`) and bare root filenames with `:line` (`report.xlsx:1`).
    if (SCHEME.test(value) && !DRIVE.test(value) && !isBareFileWithLine(value)) return null
    if (link) {
      const hashIdx = value.indexOf('#')
      if (hashIdx >= 0) {
        hash = value.slice(hashIdx)
        value = value.slice(0, hashIdx)
      }
      const queryIdx = value.indexOf('?')
      if (queryIdx >= 0) {
        value = value.slice(0, queryIdx)
      }
    } else {
      const hashMatch = TRAILING_LINE_HASH.exec(value)
      if (hashMatch && hashMatch.index > 0) {
        hash = hashMatch[0]
        value = value.slice(0, hashMatch.index)
      }
    }
    value = safeDecodePercent(value)
    if (ROOTED_DRIVE.test(value)) value = value.slice(1)
  }

  value = value.trim()
  if (!value || value.includes('\0')) return null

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

  return { value, line, endLine }
}

/**
 * Parses a reply file reference (`月报.xlsx`, `./月报.xlsx`, `src/x.ts:12`, `src/x.ts#L12-L20`,
 * an absolute path, a `file:` URI, or an in-project `~/` path) relative to `projectPath`.
 * Rejects URLs, NUL bytes, and any path outside or escaping `projectPath`.
 */
export function parseReplyFileRef(
  text: string,
  projectPath: string,
  link = false,
  platform?: Platform,
): ParsedReplyFileRef | null {
  if (!link && /\s/.test(text.trim())) return null
  const target = readReplyTarget(text, link)
  if (target === null) return null
  const { line, endLine } = target
  let value = target.value

  if (/^~[\\/]/.test(value)) {
    const root = stripHostPrefix(projectPath).replace(/\\/g, '/').replace(/\/+$/, '')
    const home = inferHomeFromRoot(root)
    if (!home) return null
    value = `${home}/${value.slice(2)}`
  }

  const absolute = value.startsWith('/') || value.startsWith('\\') || DRIVE.test(value)
  const explicitRelative = !absolute && /^\.[\\/]/.test(value)
  if (absolute) {
    const inside = insideProjectRoot(value, projectPath, platform)
    if (inside === null) return null
    value = inside
  }

  const trailingSlash = /[\\/]+$/.test(value)
  if (trailingSlash && (!link || line !== null)) return null

  const normalized = resolveWithinRoot(value)
  if (normalized === null) return null

  return {
    path: normalized,
    line,
    ...(endLine !== null && { endLine }),
    absolute,
    explicitRelative,
    trailingSlash,
  }
}

const MAX_LOCAL_PATH_CHARS = 4_096
const WINDOWS_RESERVED_CHARS = /[<>:"|?*]/
const WINDOWS_DEVICE_NAME =
  /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[\d\u00b9\u00b2\u00b3]) *(?:\.|$)/i
// Devices and kernel files, and the folders whose entries mount another computer when looked up.
const POSIX_SPECIAL_ROOTS = new Set([
  'dev',
  'proc',
  'sys',
  'net',
  'network',
  'afs',
  'cvmfs',
  '.vol',
  '.nofollow',
  '.resolve',
])
const MAC_DATA_VOLUME = ['system', 'volumes', 'data']

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

/**
 * Whether `value` is an absolute path below a drive or `/` that is safe to look up on disk: never a
 * UNC share, a `\\?\` or `\\.\` path, a device, or an automounted network folder, whose lookup
 * alone could reach another computer. Paths with `..` are refused rather than resolved.
 */
export function isPlainLocalPath(value: string, platform: Platform): boolean {
  if (!value || value.length > MAX_LOCAL_PATH_CHARS || hasControlChar(value)) return false
  if (platform === 'win32') {
    if (!DRIVE.test(value)) return false
    const segments = value
      .slice(3)
      .split(/[\\/]+/)
      .filter(Boolean)
    return (
      segments.length > 0 &&
      segments.every(
        (segment) =>
          !/[. ]$/.test(segment) &&
          !WINDOWS_RESERVED_CHARS.test(segment) &&
          !WINDOWS_DEVICE_NAME.test(segment),
      )
    )
  }
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return false
  const segments = value
    .toLowerCase()
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.')
  if (segments.length === 0 || segments.includes('..')) return false
  const mac = platform === 'darwin'
  const onDataVolume = mac && MAC_DATA_VOLUME.every((name, i) => segments[i] === name)
  const top = segments[onDataVolume ? MAC_DATA_VOLUME.length : 0]
  // macOS automounts `/home` from the network's directory service.
  return top === undefined || !(POSIX_SPECIAL_ROOTS.has(top) || (mac && top === 'home'))
}

/** Whether `absPath` is `root` itself or lies in it. */
export function isPathInRoot(absPath: string, root: string, platform?: Platform): boolean {
  return insideProjectRoot(`${absPath}/`, root, platform) !== null
}

/** A file or folder outside the session's folders, as a reply names it. */
export interface OutsideFileRef {
  /** Absolute, or `~/...` for the host to expand to its own user's home. */
  path: string
  line: number | null
  endLine: number | null
}

/**
 * Parses a reply reference to a path outside every one of `roots`: an absolute path, a `~/` path,
 * or a `file:` URI without a host. It says nothing of whether the path exists, and refuses what
 * must not even be looked up. Unlike a project file's, inline code may hold spaces.
 */
export function parseOutsideFileRef(
  text: string,
  roots: readonly string[],
  link: boolean,
  platform?: Platform,
): OutsideFileRef | null {
  const target = readReplyTarget(text, link)
  if (target === null) return null
  const { value, line, endLine } = target
  const windowsRoot = roots.some((root) => DRIVE.test(stripHostPrefix(root)))
  const rules = platform ?? (windowsRoot ? 'win32' : 'linux')
  const tilde = /^~[\\/]/.test(value)
  // The host expands `~`, so its path is checked here as if it began at a root.
  const absolute = tilde ? `${rules === 'win32' ? 'C:' : '/~'}${value.slice(1)}` : value
  if (!isPlainLocalPath(absolute, rules)) return null
  // A lone `/name` or `~/`: more likely a slash command, and no file.
  if (rules !== 'win32' && (!link || tilde) && !/^\/+[^/]+\/+[^/]/.test(absolute)) return null
  // A session's own folder, or a path in it, is the project's to resolve or refuse.
  for (const root of roots) {
    const home = tilde ? inferHomeFromRoot(stripHostPrefix(root).replace(/\\/g, '/')) : null
    const named = tilde ? home && `${home}/${value.slice(2)}` : value
    if (named && isPathInRoot(named, root, platform)) return null
  }
  return { path: value, line, endLine }
}

/** Builds an NFC -> exact disk path lookup map only for entries whose disk form is non-NFC. */
export function buildNfcPathMap(paths: Iterable<string>): ReadonlyMap<string, string> | undefined {
  let map: Map<string, string> | undefined
  for (const entry of paths) {
    if (!hasNonAscii(entry)) continue
    const nfc = entry.normalize('NFC')
    if (nfc !== entry) {
      map ??= new Map()
      if (!map.has(nfc)) map.set(nfc, entry)
    }
  }
  return map
}

function parentFolderOf(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash < 0 ? '' : path.slice(0, slash)
}

const caseFoldedSetCache = new WeakMap<ReadonlySet<string>, ReadonlyMap<string, string>>()
const caseFoldedListCache = new WeakMap<readonly string[], ReadonlyMap<string, string>>()

function isCaseInsensitivePlatform(platform?: Platform): boolean {
  return platform === 'darwin' || platform === 'win32'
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

function lookupSet(
  set: ReadonlySet<string> | undefined,
  normalizedMap: ReadonlyMap<string, string> | undefined,
  target: string,
  caseInsensitive: boolean,
): string | null {
  if (!set) return null
  if (set.has(target)) return target
  if (hasNonAscii(target)) {
    const nfc = target.normalize('NFC')
    if (nfc !== target && set.has(nfc)) return nfc
    const normalized = normalizedMap?.get(nfc)
    if (normalized !== undefined) return normalized
  }
  if (!caseInsensitive) return null
  return caseFoldedSetMap(set).get(foldCaseKey(target)) ?? null
}

function lookupList(
  list: readonly string[] | undefined,
  normalizedMap: ReadonlyMap<string, string> | undefined,
  target: string,
  caseInsensitive: boolean,
): string | null {
  if (!list || list.length === 0) return null
  if (list.includes(target)) return target
  if (hasNonAscii(target)) {
    const nfc = target.normalize('NFC')
    if (nfc !== target && list.includes(nfc)) return nfc
    const normalized = normalizedMap?.get(nfc)
    if (normalized !== undefined) return normalized
  }
  if (!caseInsensitive) return null
  return caseFoldedListMap(list).get(foldCaseKey(target)) ?? null
}

function findReadFolder(
  folderReads: Readonly<Record<string, ReplyFolderRead>>,
  parent: string,
  caseInsensitive: boolean,
): ReplyFolderRead | undefined {
  const direct =
    folderReads[parent] ?? (hasNonAscii(parent) ? folderReads[parent.normalize('NFC')] : undefined)
  if (direct || !caseInsensitive) return direct
  const foldedParent = foldCaseKey(parent)
  for (const [key, read] of Object.entries(folderReads)) {
    if (foldCaseKey(key) === foldedParent) return read
  }
  return undefined
}

function lookupReadFolderEntry(
  folderReads: Readonly<Record<string, ReplyFolderRead>> | undefined,
  target: string,
  kind: 'file' | 'folder',
  caseInsensitive: boolean,
): string | null {
  if (!folderReads) return null
  const parent = parentFolderOf(target)
  const read = findReadFolder(folderReads, parent, caseInsensitive)
  if (!read || read.status !== 'read') return null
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
  const foldedTarget = foldCaseKey(target)
  for (const entry of entries) {
    if (foldCaseKey(entry) === foldedTarget) return entry
  }
  return null
}

function isInsideIgnoredFolder(
  ignoredFolders: readonly string[] | undefined,
  target: string,
  caseInsensitive: boolean,
): boolean {
  if (!ignoredFolders || ignoredFolders.length === 0) return false
  const nonAsciiTarget = hasNonAscii(target)
  const nfcTarget = nonAsciiTarget ? target.normalize('NFC') : target
  const foldedTarget = caseInsensitive ? nfcTarget.toLowerCase() : null
  for (const folder of ignoredFolders) {
    if (target.startsWith(`${folder}/`)) return true
    if (nonAsciiTarget || hasNonAscii(folder)) {
      if (nfcTarget.startsWith(`${folder.normalize('NFC')}/`)) return true
    }
    if (foldedTarget !== null) {
      const foldedFolder = foldCaseKey(folder)
      if (foldedTarget.startsWith(`${foldedFolder}/`)) return true
    }
  }
  return false
}

export function isBareDomainPath(path: string): boolean {
  const first = path.split('/', 1)[0] ?? ''
  return BARE_DOMAIN_HOST.test(first)
}

/**
 * Whether an unindexed Markdown link target is eligible for on-demand host verification within the
 * project root. Bare web domains (such as `example.com` or `docs.example.com/guide`) are excluded
 * unless written explicitly as `./...` or an in-project absolute path.
 */
export function shouldVerifyReplyLink(
  ref: Pick<ParsedReplyFileRef, 'path' | 'absolute' | 'explicitRelative'>,
): boolean {
  if (!ref.path) return false
  if (ref.absolute || ref.explicitRelative) return true
  return !isBareDomainPath(ref.path)
}

function lookupPathCheck(
  pathChecks: Readonly<Record<string, ReplyPathCheck>> | undefined,
  target: string,
  caseInsensitive: boolean,
): ReplyPathCheck | undefined {
  if (!pathChecks) return undefined
  const direct = pathChecks[target]
  if (direct) return direct
  if (hasNonAscii(target)) {
    const nfc = target.normalize('NFC')
    if (nfc !== target) {
      const normalized = pathChecks[nfc]
      if (normalized) return normalized
    }
  }
  if (!caseInsensitive) return undefined
  const foldedTarget = foldCaseKey(target)
  for (const [key, entry] of Object.entries(pathChecks)) {
    if (foldCaseKey(key) === foldedTarget) return entry
  }
  return undefined
}

/** Looks up an on-demand disk verification entry for `target` respecting platform case rules. */
export function lookupReplyPathCheck(
  pathChecks: Readonly<Record<string, ReplyPathCheck>> | undefined,
  target: string,
  platform?: Platform,
): ReplyPathCheck | undefined {
  return lookupPathCheck(pathChecks, target, isCaseInsensitivePlatform(platform))
}

/**
 * Classifies a parsed reply reference against the project's file/folder index and any on-demand
 * path verification results.
 * Returns `{ kind, path }` (preserving disk Unicode normalization when matched) or `null`.
 * `allowUnindexed` lets primary-root explicit `./` links and truncated-index links resolve before
 * an index entry is seen; secondary multi-root workspaces pass `false` so unindexed relative links
 * do not misbind to an unrelated added folder.
 */
export function classifyReplyProjectRef(
  ref: Pick<
    ParsedReplyFileRef,
    'path' | 'line' | 'absolute' | 'explicitRelative' | 'trailingSlash'
  >,
  files: ReplyProjectIndex | undefined,
  folderReads: Readonly<Record<string, ReplyFolderRead>> | undefined,
  link: boolean,
  allowUnindexed = true,
  platform?: Platform,
  pathChecks?: Readonly<Record<string, ReplyPathCheck>>,
): ClassifiedReplyFileRef | null {
  const caseInsensitive = isCaseInsensitivePlatform(platform)
  const checked = lookupPathCheck(pathChecks, ref.path, caseInsensitive)
  const checkedFile = checked?.status === 'exists' && checked.kind === 'file' ? checked.path : null
  const checkedFolder =
    checked?.status === 'exists' && checked.kind === 'folder' ? checked.path : null
  const checkedMissing = checked?.status === 'missing'

  const matchKnownFile = (): string | null =>
    lookupSet(files?.known, files?.normalizedKnown, ref.path, caseInsensitive) ??
    lookupList(files?.ignored, files?.normalizedIgnored, ref.path, caseInsensitive) ??
    lookupReadFolderEntry(folderReads, ref.path, 'file', caseInsensitive) ??
    checkedFile

  const matchKnownFolder = (): string | null =>
    lookupSet(files?.knownFolders, files?.normalizedFolders, ref.path, caseInsensitive) ??
    lookupReadFolderEntry(folderReads, ref.path, 'folder', caseInsensitive) ??
    checkedFolder

  const insideIgnored = isInsideIgnoredFolder(files?.ignoredFolders, ref.path, caseInsensitive)
  const canAssumeUnindexed =
    link &&
    allowUnindexed &&
    !checkedMissing &&
    (ref.explicitRelative || (files?.truncated === true && !isBareDomainPath(ref.path)))

  // Line-targeted references can only point to files.
  if (ref.line !== null) {
    const knownFile = matchKnownFile()
    if (knownFile !== null) return { kind: 'file', path: knownFile }
    if (checkedFolder !== null || checkedMissing) return null
    if (!link) return ref.absolute ? { kind: 'file', path: ref.path } : null
    if (insideIgnored || ref.absolute || canAssumeUnindexed) {
      return { kind: 'file', path: ref.path }
    }
    return null
  }

  // Inline code: match known/ignored files, absolute in-project files, or files with extensions
  // inside ignored folders, while never turning folder names into file chips.
  if (!link) {
    const knownFile = matchKnownFile()
    if (knownFile !== null) return { kind: 'file', path: knownFile }
    if (matchKnownFolder() !== null || checkedMissing) return null
    if (ref.absolute) return { kind: 'file', path: ref.path }
    if (insideIgnored && HAS_EXTENSION.test(ref.path)) {
      return { kind: 'file', path: ref.path }
    }
    return null
  }

  if (!ref.trailingSlash) {
    const knownFile = matchKnownFile()
    if (knownFile !== null) return { kind: 'file', path: knownFile }
  }

  const knownFolder = matchKnownFolder()
  if (knownFolder !== null) return { kind: 'folder', path: knownFolder }

  if (ref.trailingSlash) {
    if (checkedFile !== null || checkedMissing) return null
    return ref.absolute || insideIgnored || canAssumeUnindexed
      ? { kind: 'folder', path: ref.path }
      : null
  }

  if (checkedMissing) return null
  if (insideIgnored || ref.absolute || canAssumeUnindexed) {
    return { kind: 'file', path: ref.path }
  }
  return null
}

function stripOptionalLineSuffix(value: string): string {
  let out = value
  const hashMatch = TRAILING_LINE_HASH.exec(out)
  if (hashMatch && hashMatch.index > 0) {
    out = out.slice(0, hashMatch.index)
  }
  const colonMatch = LINE_COLON.exec(out)
  if (colonMatch && colonMatch.index > 0) {
    const candidate = out.slice(0, colonMatch.index)
    if (!/^[a-z]$/i.test(candidate)) {
      out = candidate
    }
  }
  return out
}

function normalizeComparableFileLabel(raw: string): string {
  let value = raw.trim()
  if (!value) return ''
  if (FILE_URI.test(value)) {
    const parts = fileUriParts(value)
    if (parts === null) return ''
    value = stripOptionalLineSuffix(parts.path)
  } else {
    value = stripOptionalLineSuffix(value)
    value = safeDecodePercent(value)
    if (ROOTED_DRIVE.test(value)) value = value.slice(1)
  }
  value = value
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/+$/, '')
  return value
}

function sameComparablePath(a: string, b: string): boolean {
  if (a === '' || b === '') return false
  if (a === b) return true
  if (DRIVE.test(a) && DRIVE.test(b)) return a.toLowerCase() === b.toLowerCase()
  return false
}

export interface ReplyFileLinkLabelTarget {
  /** Resolved project-relative or agent-absolute file/folder path. */
  path: string
  /** Original Markdown href target before local fragment encoding. */
  rawHref?: string
}

/**
 * Returns true when a Markdown local file link carries author-written custom display text (such as
 * `#01` in `[#01](file:///path/to/long-example-filename.md#L10)`) that should be preserved instead
 * of overwritten with the resolved filename and line suffix.
 */
export function shouldPreserveFileLinkLabel(
  labelText: string,
  target: ReplyFileLinkLabelTarget,
): boolean {
  const trimmed = labelText.trim()
  if (trimmed === '') return false

  const rawHref = target.rawHref?.trim() ?? ''
  if (rawHref !== '' && trimmed === rawHref) return false

  const normalizedLabel = normalizeComparableFileLabel(trimmed)
  if (normalizedLabel === '') return false

  if (rawHref !== '') {
    const normalizedHref = normalizeComparableFileLabel(rawHref)
    if (sameComparablePath(normalizedLabel, normalizedHref)) return false
  }

  const normalizedPath = normalizeComparableFileLabel(target.path)
  if (sameComparablePath(normalizedLabel, normalizedPath)) return false

  const slash = normalizedPath.lastIndexOf('/')
  const baseName = slash >= 0 ? normalizedPath.slice(slash + 1) : normalizedPath
  if (sameComparablePath(normalizedLabel, baseName)) return false

  return true
}

export interface BotGrantedFileRootsInput {
  /** Host of the current session (`null` for local / Web, or 32-hex remote host id). */
  sessionHostId: string | null
  /** Home host of the Bot owning the session (`null` for local / Web, or 32-hex remote host id). */
  botHomeHostId: string | null
  /** The Bot's grants in `botHomeHostId`'s perspective (`hostId: null` means `botHomeHostId`). */
  grants: readonly BotGrant[]
  /** Known registered projects across hosts (already host-qualified for remote hosts). */
  projects: readonly Pick<Project, 'path' | 'folders' | 'missing' | 'missingFolders'>[]
  /** Platform of `sessionHostId`, used for path normalization and deduplication. */
  platform?: Platform
}

function comparableRootKey(rawRoot: string, platform?: Platform): string | null {
  const trimmed = rawRoot.trim()
  if (!trimmed || trimmed.includes('\0')) return null
  const hostId = hostOfQualifiedPath(trimmed)
  const bare = stripHostPrefix(trimmed)
  if (!bare) return null
  const isWindows = platform === 'win32' || DRIVE.test(bare) || bare.startsWith('\\\\')
  const isAbsolute = isWindows ? DRIVE.test(bare) || WINDOWS_UNC.test(bare) : bare.startsWith('/')
  if (!isAbsolute) return null
  const segments = bare.split(/[\\/]/)
  if (segments.includes('..')) return null
  const stripped = bare.replace(/[\\/]+$/, '')
  // Never authorize a bare filesystem root (`/`, `C:`, or `\\server`).
  if (!stripped || /^[a-z]:$/i.test(stripped)) return null
  if (isWindows && bare.startsWith('\\\\') && !WINDOWS_UNC.test(stripped)) return null
  let normalized = stripped.replace(/\\/g, '/')
  if (!isWindows && platform === 'darwin') {
    normalized = foldMacPrivateAlias(normalized).normalize('NFC').toLowerCase()
  } else if (isWindows) {
    normalized = normalized.toLowerCase()
  }
  return `${hostId ?? ''}\0${normalized}`
}

/**
 * Resolves the authorized local/remote root directories granted to a session's Bot on the matching
 * host (`kind: 'project'`, `kind: 'folder'`, and registered projects under `kind: 'computer'`).
 * Returns roots sorted deepest-first so nested grants match their most specific root.
 */
export function resolveBotGrantedFileRoots(input: BotGrantedFileRootsInput): string[] {
  const { sessionHostId, botHomeHostId, grants, projects, platform } = input
  if (sessionHostId !== botHomeHostId || grants.length === 0) return []

  const grantMatchesHost = (grantHostId: string | null): boolean =>
    (grantHostId === null ? botHomeHostId : grantHostId) === sessionHostId

  const byKey = new Map<string, string>()

  const addRaw = (rawPath: string): void => {
    const trimmed = rawPath.trim()
    if (!trimmed || trimmed.includes('\0')) return
    const embeddedHost = hostOfQualifiedPath(trimmed)
    if (embeddedHost !== null && embeddedHost !== sessionHostId) return
    const bare = stripHostPrefix(trimmed).replace(/[\\/]+$/, '')
    const qualified = qualifyRootPath(sessionHostId, bare)
    const key = comparableRootKey(qualified, platform)
    if (key === null || byKey.has(key)) return
    byKey.set(key, qualified)
  }

  const addProjectRecord = (
    project: Pick<Project, 'path' | 'folders' | 'missing' | 'missingFolders'>,
  ): void => {
    if (project.missing || hostOfQualifiedPath(project.path) !== sessionHostId) return
    addRaw(project.path)
    const missingFolders = new Set(project.missingFolders ?? [])
    for (const folder of project.folders ?? []) {
      if (missingFolders.has(folder)) continue
      if (hostOfQualifiedPath(folder) !== sessionHostId) continue
      addRaw(folder)
    }
  }

  const projectsByKey = new Map<
    string,
    Pick<Project, 'path' | 'folders' | 'missing' | 'missingFolders'>
  >()
  for (const project of projects) {
    if (project.missing || hostOfQualifiedPath(project.path) !== sessionHostId) continue
    const key = comparableRootKey(project.path, platform)
    if (key !== null && !projectsByKey.has(key)) projectsByKey.set(key, project)
  }

  for (const grant of grants) {
    if (grant.kind === 'ssh' || grant.kind === 'mcp_tool') continue
    if (!grantMatchesHost(grant.hostId)) continue
    if (grant.kind === 'computer') {
      for (const project of projects) addProjectRecord(project)
      continue
    }
    addRaw(grant.path)
    if (grant.kind === 'project') {
      const bare = stripHostPrefix(grant.path.trim()).replace(/[\\/]+$/, '')
      const key = comparableRootKey(qualifyRootPath(sessionHostId, bare), platform)
      const matched = key !== null ? projectsByKey.get(key) : undefined
      if (matched) addProjectRecord(matched)
    }
  }

  return [...byKey.entries()]
    .sort(([aKey], [bKey]) => bKey.length - aKey.length || (aKey < bKey ? -1 : aKey > bKey ? 1 : 0))
    .map(([, root]) => root)
}

export interface ReplyFileRootCandidate {
  root: string
  ref: ParsedReplyFileRef
  source: 'workspace' | 'bot_grant'
  platform?: Platform
}

/**
 * Collects candidate parsed file references across session workspace roots and (for absolute /
 * `file://` / `~/` references only) Bot-granted roots on the matching host.
 */
export function collectReplyFileCandidates(input: {
  text: string
  workspaceRoots: readonly string[]
  grantedRoots?: readonly string[]
  link: boolean
  platformForRoot: (root: string) => Platform | undefined
}): ReplyFileRootCandidate[] {
  const { text, workspaceRoots, grantedRoots, link, platformForRoot } = input
  if (!text) return []

  const candidates: ReplyFileRootCandidate[] = []
  const seenKeys = new Set<string>()

  for (const root of workspaceRoots) {
    const platform = platformForRoot(root)
    const key = comparableRootKey(root, platform)
    if (key !== null) seenKeys.add(key)
    const ref = parseReplyFileRef(text, root, link, platform)
    if (ref) candidates.push({ root, ref, source: 'workspace', platform })
  }

  if (grantedRoots && grantedRoots.length > 0) {
    for (const root of grantedRoots) {
      const platform = platformForRoot(root)
      const key = comparableRootKey(root, platform)
      if (key !== null) {
        if (seenKeys.has(key)) continue
        seenKeys.add(key)
      }
      const ref = parseReplyFileRef(text, root, link, platform)
      // Bot-granted roots only authorize explicit absolute, `file://`, or `~/` references.
      if (ref && ref.absolute) {
        candidates.push({ root, ref, source: 'bot_grant', platform })
      }
    }
  }

  return candidates
}
