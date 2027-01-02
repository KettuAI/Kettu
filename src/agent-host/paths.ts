// Project paths: canonicalization and comparison by the platform's rules.

import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { isWindowsUrlPathname, normalizeWindowsUrlPathname } from '@shared/windows-path'

function api(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

// realpath on Windows can return the extended-length forms; the rest of the app uses plain paths.
function stripWindowsPrefix(value: string): string {
  const slashed = value.replace(/\//g, '\\')
  if (/^\\\\\?\\UNC\\/i.test(slashed)) return `\\\\${slashed.slice(8)}`
  if (slashed.startsWith('\\\\?\\')) return slashed.slice(4)
  return slashed
}

function trimTrailingSeparators(value: string, platform: Platform): string {
  const p = api(platform)
  const root = p.parse(value).root
  let end = value.length
  while (end > root.length && (value[end - 1] === p.sep || value[end - 1] === '/')) end--
  return value.slice(0, end)
}

const FILE_URI = /^file:\/\//i

function safeDecodePercent(value: string): string {
  if (!value.includes('%')) return value
  return value.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run)
    } catch {
      return run
    }
  })
}

/**
 * Converts a `file://` URI or Windows URL pathname (`/<drive>%3A/...`, `/<drive>:/...`) reported
 * by an agent into a native path for `platform`. Native paths stay unchanged.
 */
export function normalizeLocalPath(value: string, platform: Platform): string {
  if (!value) return value
  if (FILE_URI.test(value)) {
    try {
      const parsed = new URL(value)
      if (parsed.protocol !== 'file:') return value
      if (platform === 'win32') {
        if (parsed.host && parsed.host !== 'localhost') {
          const decoded = safeDecodePercent(parsed.pathname)
          if (!/^\/[^/\\]+/.test(decoded)) return value
          const unc = `\\\\${parsed.host}${decoded.replace(/\//g, '\\')}`
          return trimTrailingSeparators(path.win32.normalize(unc), 'win32')
        }
        if (isWindowsUrlPathname(parsed.pathname)) {
          return normalizeWindowsUrlPathname(parsed.pathname)
        }
        return value
      }
      if (parsed.host && parsed.host !== 'localhost') return value
      const decoded = safeDecodePercent(parsed.pathname)
      return decoded ? trimTrailingSeparators(decoded, platform) : value
    } catch {
      return value
    }
  }
  if (platform === 'win32' && isWindowsUrlPathname(value)) {
    return normalizeWindowsUrlPathname(value)
  }
  return value
}

/**
 * A fully qualified path. On Windows that is a drive path (`C:\x`) or a UNC path; a path
 * rooted without a drive (`\x`) depends on the process's current drive, so it is refused.
 */
export function isAbsolutePath(value: string, platform: Platform): boolean {
  if (platform !== 'win32') return path.posix.isAbsolute(value)
  return /^[A-Za-z]:[\\/]/.test(value) || /^[\\/]{2}[^\\/]/.test(value)
}

/**
 * The canonical form of an absolute path: resolved, then `realpath` so symlinks, `..` and
 * the on-disk case (on case-insensitive volumes) are settled. Rejects when it does not exist.
 */
export async function canonicalizePath(
  value: string,
  platform: Platform,
  realpath: (value: string) => Promise<string>,
): Promise<string> {
  if (!isAbsolutePath(value, platform)) throw new Error(`Not an absolute path: ${value}`)
  const resolved = api(platform).resolve(value)
  const real = await realpath(resolved)
  return trimTrailingSeparators(platform === 'win32' ? stripWindowsPrefix(real) : real, platform)
}

export async function isDirectory(value: string): Promise<boolean> {
  try {
    return (await stat(value)).isDirectory()
  } catch {
    return false
  }
}

/** A drive spelling worth keeping for launch when Windows returned a UNC path. */
export function mappedDrivePath(
  value: unknown,
  canonical: string,
  platform: Platform,
): string | undefined {
  if (platform !== 'win32' || !canonical.startsWith('\\\\') || typeof value !== 'string') {
    return undefined
  }
  const drive = stripWindowsPrefix(value)
  return /^[a-z]:[\\/]/i.test(drive) ? path.win32.resolve(drive) : undefined
}

/** Recheck both the mapping and the folder. A local link to a share is not a mapped drive. */
export async function verifiedDriveCwd(
  drivePath: string,
  canonical: string,
  resolveDirectory: (value: string) => Promise<string>,
): Promise<string> {
  const root = path.win32.parse(drivePath).root
  try {
    const share = await resolveDirectory(root)
    if (!samePath(path.win32.join(share, drivePath.slice(root.length)), canonical, 'win32')) {
      return canonical
    }
    if (root === drivePath || samePath(await resolveDirectory(drivePath), canonical, 'win32')) {
      return drivePath
    }
  } catch {
    // The drive may have been disconnected since the project was opened.
  }
  return canonical
}

/** The real path; for a folder that is gone, that of the nearest one still there and the rest. */
export async function canonicalPath(folderPath: string): Promise<string> {
  try {
    return await realpath(folderPath)
  } catch {
    const parent = path.dirname(folderPath)
    if (parent === folderPath) return folderPath
    return path.join(await canonicalPath(parent), path.basename(folderPath))
  }
}

/** Far more folders than are open at once; a full memory evicts the oldest entry. */
const REMEMBERED_KEYS = 4096

/**
 * Remembers what `keyOf` made of a path. Every update of every running session compares the same
 * few folders, and the answer depends on nothing but the path and the platform's rules.
 */
function remembered(
  keyOf: (value: string, platform: Platform) => string,
): (value: string, platform: Platform) => string {
  const windows = new Map<string, string>()
  const posix = new Map<string, string>()
  return (value, platform) => {
    const keys = platform === 'win32' ? windows : posix
    let key = keys.get(value)
    if (key === undefined) {
      key = keyOf(value, platform)
      if (keys.size >= REMEMBERED_KEYS) {
        const oldest = keys.keys().next().value
        if (oldest !== undefined) keys.delete(oldest)
      }
      keys.set(value, key)
    }
    return key
  }
}

/**
 * A key that is equal for two canonical paths naming the same folder. Windows compares
 * case-insensitively, including drive letters and UNC hosts; macOS and Linux compare
 * exactly, because `realpath` already returned the on-disk case.
 */
export const pathKey = remembered((value, platform) => {
  const local = normalizeLocalPath(value, platform)
  const p = api(platform)
  if (platform === 'win32') {
    const normalized = p.normalize(stripWindowsPrefix(local))
    return trimTrailingSeparators(normalized, platform).toLowerCase()
  }
  return trimTrailingSeparators(p.normalize(local), platform)
})

/** The key of an absolute path, which no current folder changes. */
export const absoluteKey = remembered((value, platform) =>
  pathKey(api(platform).resolve(value), platform),
)

export function samePath(a: string, b: string, platform: Platform): boolean {
  return pathKey(a, platform) === pathKey(b, platform)
}

/** Whether `value` is strictly inside `root`, both absolute, by the platform's path rules. */
export function isInside(value: string, root: string, platform: Platform): boolean {
  if (!isAbsolutePath(value, platform)) return false
  const sep = platform === 'win32' ? '\\' : '/'
  const key = absoluteKey(value, platform)
  const base = pathKey(root, platform)
  return key !== base && key.startsWith(base.endsWith(sep) ? base : `${base}${sep}`)
}

/** The folder name, used as the project's default name. */
export function folderName(value: string, platform: Platform): string {
  const p = api(platform)
  const base = p.basename(value)
  return base || p.parse(value).root.replace(/[\\/]+$/, '') || value
}
