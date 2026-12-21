// Pure same-machine WSL 2 path validation and Windows path mapping helpers.

import { isAbsolutePath } from './file-location'
import { parseWslDistroName } from './remote/hosts'
import { safeDecodePercent } from './reply-file-link'

const INVALID_DISTRO_CHARS = /[/\\:*?"<>|]/
const SINGLE_DRIVE_LETTER = /^[a-z]$/i
const WSL_UNC_RE = /^\\\\(wsl\.localhost|wsl\$)\\([^\\/]+)(?:\\([\s\S]*))?$/i
const FILE_URI_RE = /^file:/i
const POSIX_HOME_ROOT_RE = /^(\/home\/[^/]+|\/root)(?:\/|$)/
const HOST_PREFIX = 'kettu-host:'
const HOST_QUALIFIED = /^kettu-host:([0-9a-f]{32}):([\s\S]*)$/

export interface ParsedWslUncPath {
  prefix: 'wsl.localhost' | 'wsl$'
  distro: string
  /** Path portion after `\\<prefix>\<distro>\` (empty for share root). */
  rest: string
}

export interface ResolvedHostMediaWslPath {
  /** Mapped Windows drive or `\\wsl.localhost\<distro>\...` path. */
  targetPath: string
  /** Mapped Windows project root when `sessionId === null` so containment stays enforced. */
  withinRoot?: string
}

/**
 * Whether `value` is a safe WSL 2 distribution name that can appear as a single UNC share segment
 * under `\\wsl.localhost\<distro>\...` without traversal, separator injection, or control chars.
 */
export function isSafeWslDistroName(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (parseWslDistroName(value) !== value) return false
  if (value === '.' || value === '..' || value.endsWith('.')) return false
  return !INVALID_DISTRO_CHARS.test(value)
}

function isStrictPosixAbsolute(value: string): boolean {
  return (
    value.length > 0 &&
    value.startsWith('/') &&
    !value.startsWith('//') &&
    !value.includes('\0') &&
    !value.includes('\\')
  )
}

/**
 * Maps a Linux POSIX absolute path from a same-machine WSL 2 distribution to its Windows path:
 * - `/mnt/<single-ASCII-letter>` or `/mnt/<single-ASCII-letter>/...` -> `<DRIVE>:\...`
 * - Any other POSIX absolute path `/...` (including `/mnt/custom/...`) -> `\\wsl.localhost\<distro>\...`
 *
 * Returns `null` when `distro` is missing/unsafe or `wslPath` is not a clean POSIX absolute path.
 */
export function mapWslPathToWindows(wslPath: string, distro: string): string | null {
  if (!isSafeWslDistroName(distro)) return null
  if (typeof wslPath !== 'string' || !isStrictPosixAbsolute(wslPath)) return null

  const segments: string[] = []
  for (const segment of wslPath.slice(1).split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      segments.pop()
      continue
    }
    segments.push(segment)
  }

  if (segments[0] === 'mnt' && segments.length >= 2 && SINGLE_DRIVE_LETTER.test(segments[1]!)) {
    const drive = segments[1]!.toUpperCase()
    const rest = segments.slice(2)
    return rest.length === 0 ? `${drive}:\\` : `${drive}:\\${rest.join('\\')}`
  }

  return segments.length === 0
    ? `\\\\wsl.localhost\\${distro}\\`
    : `\\\\wsl.localhost\\${distro}\\${segments.join('\\')}`
}

/** Strips Windows extended-length prefixes (`\\?\UNC\` and `\\?\`). */
export function stripWindowsExtendedPrefix(value: string): string {
  if (value.startsWith('\\\\?\\UNC\\')) return `\\\\${value.slice(8)}`
  if (value.startsWith('\\\\?\\')) return value.slice(4)
  return value
}

/**
 * Parses a Windows local WSL UNC path (`\\wsl.localhost\<distro>\...`, and optionally `\\wsl$\<distro>\...`
 * when `allowLegacyPrefix` is true for canonicalized OS `realpath()` results).
 * Rejects non-WSL UNC hosts, forward-slash forms, and unsafe distro names.
 */
export function parseWslUncPath(
  value: string,
  options: { allowLegacyPrefix?: boolean } = {},
): ParsedWslUncPath | null {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) return null
  const candidate = options.allowLegacyPrefix ? stripWindowsExtendedPrefix(value) : value
  const match = WSL_UNC_RE.exec(candidate)
  if (!match) return null
  const prefix = match[1]!.toLowerCase() as 'wsl.localhost' | 'wsl$'
  if (prefix === 'wsl$' && !options.allowLegacyPrefix) return null
  const distro = match[2]!
  if (!isSafeWslDistroName(distro)) return null
  const rest = match[3] ?? ''
  if (rest.includes('/')) return null
  return { prefix, distro, rest }
}

/**
 * Canonicalizes a `\\wsl$\<distro>\...` (or `\\?\UNC\wsl$\...`) realpath output to the modern
 * `\\wsl.localhost\<distro>\...` form when `<distro>` is allowed.
 */
export function normalizeWslUncPath(
  value: string,
  allowedWslDistros?: ReadonlySet<string>,
): string {
  const stripped = stripWindowsExtendedPrefix(value)
  const parsed = parseWslUncPath(stripped, { allowLegacyPrefix: true })
  if (!parsed) return stripped
  if (allowedWslDistros && !allowedWslDistros.has(parsed.distro.toLowerCase())) return stripped
  return parsed.rest
    ? `\\\\wsl.localhost\\${parsed.distro}\\${parsed.rest}`
    : `\\\\wsl.localhost\\${parsed.distro}\\`
}

function unwrapPosixFileUri(uri: string): string | null {
  const parsed = URL.parse(uri)
  if (!parsed || parsed.protocol !== 'file:') return null
  const host = parsed.hostname.toLowerCase()
  if (host !== '' && host !== 'localhost') return null
  // Reject encoded path separators or NUL bytes in file URIs.
  if (/%(?:2f|5c|00)/i.test(parsed.pathname)) return null
  const decoded = safeDecodePercent(parsed.pathname)
  return isStrictPosixAbsolute(decoded) ? decoded : null
}

function normalizeRelativeInsideRoot(relativePath: string): string | null {
  if (!relativePath || relativePath.includes('\0') || relativePath.includes('\\')) return null
  const segments: string[] = []
  for (const segment of relativePath.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (segments.pop() === undefined) return null
      continue
    }
    segments.push(segment)
  }
  return segments.length > 0 ? segments.join('/') : null
}

/**
 * Resolves a remote media record owned by a same-machine WSL 2 host into its mapped Windows path.
 * When `sessionId === null` (Files pane or Bot workspace reads), enforces root containment and
 * returns `withinRoot` so the main process verifies canonical containment before opening/revealing.
 */
export function resolveHostMediaWslPath(
  input: { projectPath: string; path: string; sessionId: string | null },
  distro: string,
): ResolvedHostMediaWslPath | null {
  if (!isSafeWslDistroName(distro)) return null
  const rawProject = input.projectPath.trim()
  const rawPath = input.path.trim()
  if (!rawPath || rawPath.includes('\0') || rawPath.includes('\\')) return null
  if (!isStrictPosixAbsolute(rawProject)) return null

  const mappedRoot = mapWslPathToWindows(rawProject, distro)
  if (!mappedRoot) return null

  let posixTarget: string | null
  if (FILE_URI_RE.test(rawPath)) {
    if (input.sessionId === null) return null
    posixTarget = unwrapPosixFileUri(rawPath)
  } else if (rawPath.startsWith('~/')) {
    if (input.sessionId === null) return null
    const home = POSIX_HOME_ROOT_RE.exec(rawProject)?.[1] ?? null
    if (!home) return null
    posixTarget = `${home}/${rawPath.slice(2)}`
  } else if (rawPath.startsWith('/')) {
    if (!isStrictPosixAbsolute(rawPath)) return null
    posixTarget = rawPath
  } else if (input.sessionId === null) {
    const cleanRel = normalizeRelativeInsideRoot(rawPath)
    if (!cleanRel) return null
    const rootPrefix = rawProject.replace(/\/+$/, '')
    posixTarget = `${rootPrefix}/${cleanRel}`
  } else {
    const rootPrefix = rawProject.replace(/\/+$/, '')
    posixTarget = `${rootPrefix}/${rawPath}`
  }

  if (!posixTarget) return null
  const targetPath = mapWslPathToWindows(posixTarget, distro)
  if (!targetPath) return null
  return input.sessionId === null ? { targetPath, withinRoot: mappedRoot } : { targetPath }
}

/**
 * Pure local desktop path resolution for a file link:
 * - Local desktop project (`kettu-host:` absent) + absolute `hostFile` -> `hostFile`
 * - Same-machine WSL 2 project on Windows desktop (`wslDistro` present) -> mapped Windows path
 * - Web client, non-Windows client, or genuinely remote host -> `null`
 */
export function resolveFileLinkLocalTarget(input: {
  projectPath: string
  hostFile: string
  web: boolean
  wslDistro?: string | null
}): string | null {
  if (input.web) return null
  const isRemote =
    input.projectPath.startsWith(HOST_PREFIX) && HOST_QUALIFIED.test(input.projectPath)
  if (!isRemote) {
    return isAbsolutePath(input.hostFile) ? input.hostFile : null
  }
  if (!input.wslDistro) return null
  return mapWslPathToWindows(input.hostFile, input.wslDistro)
}
