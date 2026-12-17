// Shared path policy for HTML preview: allows HTML files and relative assets inside dot-prefixed
// directories of the project workspace (such as `.answers/`, `.gemini/`, `.kettu/`), while keeping
// workspace confinement intact and explicitly blocking VCS internals, secret files, hidden
// filenames, and `file://` URIs.

import type { Platform } from './platform'

export type HtmlPreviewBlockReason =
  'file-uri' | 'outside' | 'git' | 'sensitive' | 'hidden-file' | 'invalid-path'

export type HtmlPreviewPathCheck =
  { ok: true; segments: string[] } | { ok: false; reason: HtmlPreviewBlockReason }

export const HTML_PREVIEW_EXTENSION = /\.html?$/i

const FILE_URI = /^file:/i
const WINDOWS_DRIVE = /^[a-z]:(?:$|[\\/])/i
const HOME_RELATIVE = /^~(?:$|[\\/])/

// Sensitive VCS and credential directory segments blocked at any path depth (case-insensitive).
const SENSITIVE_DIRECTORIES: ReadonlySet<string> = new Set([
  '.hg',
  '.svn',
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
])

// Environment secret files and directories such as `.env`, `.env.local`, `.env.production`, `.envrc`.
const ENV_SEGMENT = /^\.env(?:$|[._-]|rc$)/i

// Credential and private key filenames blocked regardless of directory (case-insensitive).
const SENSITIVE_FILENAMES: ReadonlySet<string> = new Set([
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.netrc',
  '.pypirc',
  '.git-credentials',
  '.htpasswd',
  '.pgpass',
  'authstore.enc',
  'antigravity-oauth-token',
  'antigravity-oauth-token-unified',
  'antigravity-oauth-token-unified-session',
  'antigravity-unified-session',
  'jetski-standalone-oauth-token',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'credentials',
])

// Private key and certificate extensions blocked regardless of directory (case-insensitive).
const SENSITIVE_EXTENSIONS: readonly string[] = [
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
]

function matchKey(segment: string, platform: Platform): string {
  // Windows strips trailing dots and spaces when resolving filenames (e.g. `.git.` -> `.git`).
  const trimmed = platform === 'win32' ? segment.replace(/[. ]+$/, '') : segment
  return trimmed.toLowerCase()
}

/**
 * Validates already-split path segments inside a session's project folder (used for both HTTP
 * request segments and post-realpath relative segments).
 */
export function checkPreviewSegments(
  segments: readonly string[],
  platform: Platform,
): HtmlPreviewPathCheck {
  if (segments.length === 0) return { ok: false, reason: 'invalid-path' }
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment.includes('\0') || segment.includes('/')) {
      return { ok: false, reason: 'invalid-path' }
    }
    if (segment === '..') return { ok: false, reason: 'outside' }
    // A backslash separates on Windows, and a colon is a drive or an alternate data stream.
    if (platform === 'win32' && /[\\:]/.test(segment)) {
      return { ok: false, reason: 'invalid-path' }
    }
  }
  for (const segment of segments) {
    const key = matchKey(segment, platform)
    if (key === '.git') return { ok: false, reason: 'git' }
    if (SENSITIVE_DIRECTORIES.has(key) || ENV_SEGMENT.test(key)) {
      return { ok: false, reason: 'sensitive' }
    }
  }
  const fileName = segments[segments.length - 1]!
  const fileKey = matchKey(fileName, platform)
  if (
    SENSITIVE_FILENAMES.has(fileKey) ||
    SENSITIVE_EXTENSIONS.some((ext) => fileKey.endsWith(ext))
  ) {
    return { ok: false, reason: 'sensitive' }
  }
  if (fileName.startsWith('.')) return { ok: false, reason: 'hidden-file' }
  return { ok: true, segments: [...segments] }
}

/**
 * Validates a caller-supplied path relative to the session's project folder, returning normalized
 * segments when allowed or a specific refusal reason when blocked.
 */
export function checkPreviewRelativePath(
  relativePath: string,
  platform: Platform,
): HtmlPreviewPathCheck {
  if (FILE_URI.test(relativePath)) return { ok: false, reason: 'file-uri' }
  if (relativePath.includes('\0')) return { ok: false, reason: 'invalid-path' }
  if (
    relativePath.startsWith('/') ||
    relativePath.startsWith('\\') ||
    WINDOWS_DRIVE.test(relativePath) ||
    HOME_RELATIVE.test(relativePath)
  ) {
    return { ok: false, reason: 'outside' }
  }
  if (relativePath.endsWith('/') || (platform === 'win32' && relativePath.endsWith('\\'))) {
    return { ok: false, reason: 'invalid-path' }
  }
  const rawSegments = relativePath.split(platform === 'win32' ? /[\\/]/ : '/')
  if (rawSegments.includes('..')) return { ok: false, reason: 'outside' }
  const segments = rawSegments.filter((segment) => segment !== '' && segment !== '.')
  return checkPreviewSegments(segments, platform)
}

/** Whether `relativePath`, relative to the session's folder, names an HTML file preview allows. */
export function isPreviewableHtmlPath(
  relativePath: string,
  platform: Platform = 'darwin',
): boolean {
  const checked = checkPreviewRelativePath(relativePath, platform)
  return checked.ok && HTML_PREVIEW_EXTENSION.test(checked.segments[checked.segments.length - 1]!)
}
