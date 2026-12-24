// Which files and texts of a skill the user wrote may sync between computers.

const MAX_PATH = 512

const SYNC_BINARY_EXTENSIONS = new Set([
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.wasm',
  '.node',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.7z',
  '.rar',
  '.dmg',
  '.pkg',
  '.msi',
  '.app',
  '.elf',
  '.class',
  '.jar',
  '.pyc',
  '.o',
  '.a',
  '.lib',
])

/** Whether a synced skill file stays in its folder: relative, no `..`, drive or control characters. */
export function validateSyncSkillRelativePath(rawPath: string): string | null {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > MAX_PATH) return null
  // eslint-disable-next-line no-control-regex
  if (rawPath.includes('\0') || rawPath.includes('\\') || /[\u0000-\u001f\u007f]/.test(rawPath)) {
    return null
  }
  if (rawPath.startsWith('/') || /^[A-Za-z]:/.test(rawPath)) return null
  const segments = rawPath.split('/')
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) return null
  return segments.join('/')
}

/** Whether a file is binary, by its extension or its bytes. */
export function isSyncBinaryFile(relativePath: string, bytes: Buffer): boolean {
  const lower = relativePath.toLowerCase()
  const dot = lower.lastIndexOf('.')
  if (dot >= 0 && SYNC_BINARY_EXTENSIONS.has(lower.slice(dot))) return true
  return bytes.includes(0)
}

/** A description as the settings keep it: one line without control characters, 1 to 1024 long. */
export function cleanSyncedSkillDescription(raw: string, fallback: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  return (cleaned || fallback).slice(0, 1024)
}
