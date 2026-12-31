// Reading, writing and verifying a Bot's workspace and memory entries during a move or export.

import { constants } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import {
  BOT_MOVE_MAX_BYTES,
  type BotMoveEntryCheck,
  type BotMoveFile,
  type BotMoveVerification,
} from '@shared/bots'
import {
  canonicalPathKey,
  hasAsciiControlChar,
  hasWindowsTrailingDotOrSpace,
  isSegmentTooLong,
  isWindowsReservedName,
  MAX_SEGMENT_LENGTH,
  WINDOWS_FORBIDDEN_CHARS,
} from '@shared/file-name'
import type { Platform } from '@shared/platform'
import { HostError, invalidParams } from '../errors'
import { t } from '../i18n'

/** Raised when a Bot's workspace or memory contains an entry type that cannot be moved. */
export class UnsupportedMoveEntryError extends Error {
  constructor(readonly relPath: string) {
    super(`Cannot move unsupported entry "${relPath}".`)
    this.name = 'UnsupportedMoveEntryError'
  }
}

export interface WriteMoveFilesOptions {
  allowSymlinks?: boolean
  /** Injected host platform so permission restoration and symlink errors do not read process globals. */
  platform?: Platform
  /** Overridable symlink creator for tests. */
  createSymlink?: (target: string, linkPath: string) => Promise<void>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function movePathIssue(relPath: string, platform: Platform = 'linux'): string | null {
  if (relPath.length === 0 || relPath.length > 1024) {
    return `Unsafe path in moved files: ${relPath}`
  }
  if (relPath.startsWith('/') || relPath.includes('\\') || relPath.includes('\0')) {
    return `Unsafe path in moved files: ${relPath}`
  }
  for (const part of relPath.split('/')) {
    if (part.length === 0 || part === '.' || part === '..' || /^[a-z]:$/i.test(part)) {
      return `Unsafe path in moved files: ${relPath}`
    }
    if (isSegmentTooLong(part, platform)) {
      const utf16Limit = platform === 'win32' || platform === 'darwin'
      return `Path segment exceeds ${MAX_SEGMENT_LENGTH} ${utf16Limit ? 'UTF-16 code units' : 'UTF-8 bytes'}: ${relPath}`
    }
    if (platform === 'win32') {
      if (hasWindowsTrailingDotOrSpace(part)) {
        return `Path segment cannot end with a period or space on Windows: ${relPath}`
      }
      if (WINDOWS_FORBIDDEN_CHARS.test(part) || hasAsciiControlChar(part, false)) {
        return `Path contains characters not allowed on Windows: ${relPath}`
      }
      if (isWindowsReservedName(part)) {
        return `Path uses a reserved device name on Windows: ${relPath}`
      }
    }
  }
  return null
}

/** Canonical comparison key for `relPath` under the target platform's filesystem semantics. */
export function canonicalMovePath(relPath: string, platform: Platform): string {
  return canonicalPathKey(relPath, platform)
}

/** Whether a path from another computer stays inside and is valid for the folder on `platform`. */
export function isSafeMovePath(relPath: string, platform: Platform = 'linux'): boolean {
  return movePathIssue(relPath, platform) === null
}

/**
 * Validates every entry in a move/import batch before anything is written to disk:
 * rejects unsafe or Windows-invalid segments, duplicate/case-folded/NFC-colliding paths,
 * conflicting directory spellings, and path-prefix collisions, naming both colliding paths.
 */
export function validateMoveFiles(
  files: readonly BotMoveFile[],
  options?: Pick<WriteMoveFilesOptions, 'allowSymlinks' | 'platform'>,
): void {
  const platform = options?.platform ?? 'linux'
  const seenByKey = new Map<string, string>()
  for (const file of files) {
    const issue = movePathIssue(file.path, platform)
    if (issue) throw invalidParams(issue)
    const key = canonicalMovePath(file.path, platform)
    const existing = seenByKey.get(key)
    if (existing !== undefined) {
      throw invalidParams(
        existing === file.path
          ? `Duplicate path in moved files: "${file.path}"`
          : `Conflicting paths in moved files: "${existing}" and "${file.path}"`,
      )
    }
    seenByKey.set(key, file.path)
    const kind = file.kind ?? 'file'
    if (kind === 'symlink') {
      if (!options?.allowSymlinks) {
        throw invalidParams(`Symlinks are not allowed here: ${file.path}`)
      }
      if (
        typeof file.linkTarget !== 'string' ||
        file.linkTarget.length === 0 ||
        file.linkTarget.length > 4096 ||
        file.linkTarget.includes('\0')
      ) {
        throw invalidParams(`Invalid symlink target for ${file.path}`)
      }
    }
  }

  const dirsByKey = new Map<string, { dir: string; file: string }>()
  for (const file of files) {
    const parts = file.path.split('/')
    for (let i = 1; i < parts.length; i++) {
      const ancestor = parts.slice(0, i).join('/')
      const ancestorKey = canonicalMovePath(ancestor, platform)
      const entryCollision = seenByKey.get(ancestorKey)
      if (entryCollision !== undefined) {
        throw invalidParams(`Path "${file.path}" collides with another entry "${entryCollision}"`)
      }
      const prevDir = dirsByKey.get(ancestorKey)
      if (prevDir !== undefined && prevDir.dir !== ancestor) {
        throw invalidParams(
          `Conflicting folder paths in moved files: "${prevDir.file}" and "${file.path}"`,
        )
      }
      if (prevDir === undefined) {
        dirsByKey.set(ancestorKey, { dir: ancestor, file: file.path })
      }
    }
  }
}

export class MoveFileChangedError extends HostError {
  constructor(relPath: string) {
    super('conflict', t('bot.move.fileChanged', { path: relPath }))
  }
}

export class MoveFileLimitError extends HostError {
  constructor(limit: number) {
    super('conflict', `The Bot's files are larger than ${Math.round(limit / 1024 / 1024)} MB.`)
  }
}

function rethrowMoveEntryError(error: NodeJS.ErrnoException, rel: string): never {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new MoveFileChangedError(rel)
  throw error
}

export async function readMoveFile(file: string, rel: string, remaining: number, limit: number) {
  const info = await lstat(file, { bigint: true })
  if (!info.isFile()) throw new MoveFileChangedError(rel)
  if (info.size > BigInt(remaining)) throw new MoveFileLimitError(limit)
  const size = Number(info.size)

  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  const handle = await open(file, flags).catch((error: NodeJS.ErrnoException) => {
    if (
      ['ENOENT', 'ELOOP', 'ENOTDIR', 'EISDIR', 'ENXIO', 'EOPNOTSUPP'].includes(error.code ?? '')
    ) {
      throw new MoveFileChangedError(rel)
    }
    throw error
  })
  try {
    const current = await handle.stat({ bigint: true })
    if (!current.isFile() || current.dev !== info.dev || current.ino !== info.ino) {
      throw new MoveFileChangedError(rel)
    }
    if (current.size !== info.size) throw new MoveFileChangedError(rel)
    // Probe one extra byte so a growing file cannot be moved truncated.
    const bytes = Buffer.allocUnsafe(size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== size) throw new MoveFileChangedError(rel)
    return { bytes: bytes.subarray(0, offset), mode: Number(current.mode & 0o777n) }
  } finally {
    await handle.close()
  }
}

/**
 * Reads every file (with mode), symlink (as a raw link target, never following targets outside
 * `root`) and empty folder under `root` for a move or export; refuses unsupported entry types
 * and refuses once the payload passes `budget.left` bytes.
 */
export async function collectMoveFiles(
  root: string,
  budget: { left: number },
  limit = BOT_MOVE_MAX_BYTES,
): Promise<BotMoveFile[]> {
  const files: BotMoveFile[] = []
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    entries.sort((a, b) => compareNames(a.name, b.name))
    if (prefix && entries.length === 0) {
      files.push({ path: prefix, kind: 'dir', data: '' })
      return
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        const linkTarget = await readlink(full).catch((error) => rethrowMoveEntryError(error, rel))
        budget.left -= Buffer.byteLength(linkTarget, 'utf8')
        if (budget.left < 0) throw new MoveFileLimitError(limit)
        files.push({ path: rel, kind: 'symlink', data: '', linkTarget })
      } else if (entry.isDirectory()) {
        await walk(full, rel)
      } else if (entry.isFile()) {
        const { bytes, mode } = await readMoveFile(full, rel, budget.left, limit).catch((error) =>
          rethrowMoveEntryError(error, rel),
        )
        budget.left -= bytes.byteLength
        files.push({
          path: rel,
          kind: 'file',
          data: bytes.toString('base64'),
          mode,
        })
      } else {
        throw new UnsupportedMoveEntryError(rel)
      }
    }
  }
  await walk(root, '')
  return files
}

async function assertNoSymlinkParents(root: string, relPath: string): Promise<void> {
  const parts = relPath.split('/')
  let cur = root
  for (let i = 0; i < parts.length - 1; i++) {
    cur = path.join(cur, parts[i]!)
    try {
      const info = await lstat(cur)
      if (info.isSymbolicLink()) {
        throw invalidParams(`Parent path is a symlink inside target folder: ${relPath}`)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
  }
}

/**
 * Writes moved files, empty folders and (when opted in) symlinks under `root`, refusing unsafe
 * paths, collisions, or writes that would traverse a symlink inside `root`.
 */
export async function writeMoveFiles(
  root: string,
  files: readonly BotMoveFile[],
  options?: WriteMoveFilesOptions,
): Promise<void> {
  validateMoveFiles(files, options)
  for (const file of files) {
    await assertNoSymlinkParents(root, file.path)
  }

  const platform = options?.platform ?? 'linux'
  const makeSymlink = options?.createSymlink ?? ((target, linkPath) => symlink(target, linkPath))

  await mkdir(root, { recursive: true })

  // 1. Empty folders first.
  for (const file of files) {
    if (file.kind !== 'dir') continue
    await assertNoSymlinkParents(root, file.path)
    const target = path.join(root, ...file.path.split('/'))
    await mkdir(target, { recursive: true })
  }

  // 2. Regular files next (with POSIX permissions restored where supported).
  for (const file of files) {
    if ((file.kind ?? 'file') !== 'file') continue
    await assertNoSymlinkParents(root, file.path)
    const target = path.join(root, ...file.path.split('/'))
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, Buffer.from(file.data, 'base64'))
    if (platform !== 'win32' && typeof file.mode === 'number' && Number.isInteger(file.mode)) {
      await chmod(target, file.mode & 0o777)
    }
  }

  // 3. Symlinks last so no file write can traverse a newly created symlink.
  for (const file of files) {
    if (file.kind !== 'symlink') continue
    await assertNoSymlinkParents(root, file.path)
    const target = path.join(root, ...file.path.split('/'))
    await mkdir(path.dirname(target), { recursive: true })
    try {
      await makeSymlink(file.linkTarget!, target)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
        throw new HostError('conflict', t('bot.move.symlinkWindowsPermission', { path: file.path }))
      }
      const reason = error instanceof Error ? error.message : String(error)
      throw new HostError('conflict', t('bot.move.symlinkFailed', { path: file.path, reason }))
    }
  }
}

/** Reads back every file, symlink and empty folder on disk under `root` to verify a move. */
export async function inspectMoveFiles(
  root: string,
  platform: Platform,
): Promise<BotMoveEntryCheck[]> {
  const preservesExecutable = platform !== 'win32'
  const checks: BotMoveEntryCheck[] = []
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    entries.sort((a, b) => compareNames(a.name, b.name))
    if (prefix && entries.length === 0) {
      checks.push({ path: prefix, kind: 'dir' })
      return
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        checks.push({ path: rel, kind: 'symlink', linkTarget: await readlink(full) })
      } else if (entry.isDirectory()) {
        await walk(full, rel)
      } else if (entry.isFile()) {
        const info = await lstat(full)
        checks.push({
          path: rel,
          kind: 'file',
          size: info.size,
          ...(preservesExecutable ? { executable: (info.mode & 0o111) !== 0 } : {}),
        })
      } else {
        checks.push({
          path: rel,
          kind: 'file',
          size: -1,
          ...(preservesExecutable ? { executable: false } : {}),
        })
      }
    }
  }
  await walk(root, '')
  checks.sort((a, b) => compareNames(a.path, b.path))
  return checks
}

/** Expected disk verification entries derived from a `BotMoveFile[]` list. */
export function expectedMoveChecks(files: readonly BotMoveFile[]): BotMoveEntryCheck[] {
  return files
    .map((file): BotMoveEntryCheck => {
      const kind = file.kind ?? 'file'
      if (kind === 'dir') return { path: file.path, kind: 'dir' }
      if (kind === 'symlink') {
        return { path: file.path, kind: 'symlink', linkTarget: file.linkTarget ?? '' }
      }
      return {
        path: file.path,
        kind: 'file',
        size: Buffer.from(file.data, 'base64').byteLength,
        ...(file.mode !== undefined ? { executable: (file.mode & 0o111) !== 0 } : {}),
      }
    })
    .sort((a, b) => compareNames(a.path, b.path))
}

/** Verifies every entry's count, kind, byte size, symlink target and (when supported) executable bit. */
export function verifyMoveEntries(
  section: string,
  expected: readonly BotMoveEntryCheck[],
  actual: readonly BotMoveEntryCheck[],
  options: { checkExecutable: boolean; requireExecutable?: boolean },
): string | null {
  if (actual.length !== expected.length) {
    return `${section} count mismatch: expected ${expected.length}, got ${actual.length}`
  }
  const actualByPath = new Map(actual.map((item) => [item.path, item]))
  for (const exp of expected) {
    const act = actualByPath.get(exp.path)
    if (!act) return `${section} missing "${exp.path}"`
    if (act.kind !== exp.kind) {
      return `${section} type mismatch for "${exp.path}": expected ${exp.kind}, got ${act.kind}`
    }
    if (exp.kind === 'file') {
      if (act.size !== exp.size) {
        return `${section} size mismatch for "${exp.path}": expected ${exp.size}, got ${act.size}`
      }
      if (
        options.checkExecutable &&
        (options.requireExecutable === true || exp.executable !== undefined) &&
        act.executable !== (exp.executable ?? false)
      ) {
        return `${section} executable bit mismatch for "${exp.path}"`
      }
    } else if (exp.kind === 'symlink') {
      if (act.linkTarget !== exp.linkTarget) {
        return `${section} symlink target mismatch for "${exp.path}"`
      }
    }
  }
  return null
}

/** Verifies every avatar file's presence and byte size. */
export function verifyMoveAvatars(
  expected: readonly { fileName: string; size: number }[],
  actual: readonly { fileName: string; size: number }[],
): string | null {
  if (actual.length !== expected.length) {
    return `avatar count mismatch: expected ${expected.length}, got ${actual.length}`
  }
  const byName = new Map(actual.map((item) => [item.fileName, item.size]))
  for (const exp of expected) {
    const got = byName.get(exp.fileName)
    if (got === undefined) return `avatar missing "${exp.fileName}"`
    if (got !== exp.size) {
      return `avatar size mismatch for "${exp.fileName}": expected ${exp.size}, got ${got}`
    }
  }
  return null
}

function parseEntryChecks(raw: unknown, preservesExecutable: boolean): BotMoveEntryCheck[] | null {
  if (!Array.isArray(raw)) return null
  const out: BotMoveEntryCheck[] = []
  for (const item of raw) {
    if (!isRecord(item) || typeof item.path !== 'string') return null
    if (item.kind !== 'file' && item.kind !== 'symlink' && item.kind !== 'dir') return null
    if (item.kind === 'file') {
      if (typeof item.size !== 'number' || !Number.isInteger(item.size)) return null
      if (preservesExecutable) {
        if (typeof item.executable !== 'boolean') return null
        out.push({ path: item.path, kind: 'file', size: item.size, executable: item.executable })
      } else {
        out.push({ path: item.path, kind: 'file', size: item.size })
      }
    } else if (item.kind === 'symlink') {
      if (typeof item.linkTarget !== 'string') return null
      out.push({ path: item.path, kind: 'symlink', linkTarget: item.linkTarget })
    } else {
      out.push({ path: item.path, kind: 'dir' })
    }
  }
  return out
}

/** Extracts a valid `BotMoveVerification` payload from a remote `bots.moveIn` response, or null. */
export function extractMoveVerification(data: unknown): BotMoveVerification | null {
  if (!isRecord(data) || !isRecord(data.moveVerification)) return null
  const mv = data.moveVerification
  if (typeof mv.preservesExecutable !== 'boolean') return null
  const workspace = parseEntryChecks(mv.workspace, mv.preservesExecutable)
  const memory = parseEntryChecks(mv.memory, mv.preservesExecutable)
  if (!workspace || !memory || !Array.isArray(mv.avatars)) return null
  const avatars: { fileName: string; size: number }[] = []
  for (const item of mv.avatars) {
    if (
      !isRecord(item) ||
      typeof item.fileName !== 'string' ||
      typeof item.size !== 'number' ||
      !Number.isInteger(item.size)
    ) {
      return null
    }
    avatars.push({ fileName: item.fileName, size: item.size })
  }
  return { workspace, memory, avatars, preservesExecutable: mv.preservesExecutable }
}

function formatMoveBackupStamp(nowMs: number): string {
  const d = new Date(nowMs)
  const pad = (n: number, len = 2) => String(n).padStart(len, '0')
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}-${pad(d.getUTCMilliseconds(), 3)}`
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await lstat(target)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/**
 * If `dir` already exists on disk and is non-empty (or is not a directory), renames it aside in
 * the same parent folder under `<name>.before-move.<timestamp>` (which cannot match `BOT_ID_RE`
 * or `isValidBotMemoryId`) so incoming move writes start from a clean target.
 * Returns the backup path, or `null` when `dir` is absent or already an empty directory.
 */
export async function setAsideExistingDir(
  dir: string,
  nowMs: number,
  renameFn: (from: string, to: string) => Promise<void> = rename,
): Promise<string | null> {
  let info
  try {
    info = await lstat(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  if (info.isDirectory()) {
    const entries = await readdir(dir)
    if (entries.length === 0) return null
  }
  const parent = path.dirname(dir)
  const base = path.basename(dir)
  const stamp = formatMoveBackupStamp(nowMs)
  let candidate = path.join(parent, `${base}.before-move.${stamp}`)
  for (let suffix = 2; await pathExists(candidate); suffix++) {
    candidate = path.join(parent, `${base}.before-move.${stamp}.${suffix}`)
  }
  await renameFn(dir, candidate)
  return candidate
}

/**
 * Restores a directory previously moved aside back to `originalPath`. If restoring fails, leaves
 * the backup untouched in place and logs a warning rather than deleting it.
 */
export async function restoreSetAsideDir(
  backupPath: string,
  originalPath: string,
  renameFn: (from: string, to: string) => Promise<void>,
  log: (level: 'info' | 'warn' | 'error', message: string) => void,
): Promise<boolean> {
  try {
    await renameFn(backupPath, originalPath)
    return true
  } catch (error) {
    log(
      'warn',
      `Could not restore previous folder ${backupPath} to ${originalPath}; kept backup in place: ${error instanceof Error ? error.message : String(error)}`,
    )
    return false
  }
}
