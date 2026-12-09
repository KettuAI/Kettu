// Confined, size-bounded copy into per-session attachment storage for single-file macOS access
// grants and protected path-only attachments.

import { randomBytes } from 'node:crypto'
import { lstat, mkdir, open, realpath, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { ATTACHMENT_BYTES } from '@shared/attachments'
import type { FileAccessCopiedFile } from '@shared/file-access'

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g
const MAX_FILENAME_CHARS = 180

/** Root directory holding per-session read-only copies alongside sent attachments. */
export function sessionCopiesRoot(userDataPath: string): string {
  return path.resolve(userDataPath, 'attachments', 'sent', 'sessions')
}

/**
 * Validates `sessionId` and returns its confined copy directory inside `attachments/sent/sessions`.
 * Throws when `sessionId` could escape the attachment storage root.
 */
export function sessionAttachmentsDir(userDataPath: string, sessionId: string): string {
  if (!SAFE_SESSION_ID_RE.test(sessionId) || sessionId === '.' || sessionId === '..') {
    throw new Error('Invalid session id for attachment storage')
  }
  const root = sessionCopiesRoot(userDataPath)
  const dir = path.resolve(root, sessionId)
  if (!dir.startsWith(`${root}${path.sep}`)) {
    throw new Error('Session attachment directory escaped storage root')
  }
  return dir
}

/** Sanitizes a file basename so it cannot inject separators, traversal segments, or control chars. */
export function sanitizeCopyName(rawName: string): string {
  const base = path.basename(rawName).replace(CONTROL_CHARS_RE, '').replace(/[/\\]/g, '_').trim()
  if (!base || base === '.' || base === '..') return 'file'
  if (base.length <= MAX_FILENAME_CHARS) return base
  const ext = path.extname(base).slice(0, 24)
  const stem = base.slice(0, MAX_FILENAME_CHARS - ext.length)
  return `${stem || 'file'}${ext}`
}

async function readBoundedFile(filePath: string, maxBytes: number): Promise<Buffer> {
  const info = await stat(filePath)
  if (!info.isFile()) {
    throw new Error('Selected path is not a regular file')
  }
  if (info.size > maxBytes) {
    throw new Error(
      `File exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB attachment size limit`,
    )
  }
  const handle = await open(filePath, 'r')
  try {
    const chunks: Buffer[] = []
    let total = 0
    const chunkSize = Math.min(64 * 1024, Math.max(1, maxBytes + 1))
    while (true) {
      const buf = Buffer.allocUnsafe(chunkSize)
      const { bytesRead } = await handle.read(buf, 0, chunkSize, null)
      if (bytesRead === 0) break
      total += bytesRead
      if (total > maxBytes) {
        throw new Error(
          `File exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB attachment size limit`,
        )
      }
      chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead))
    }
    return Buffer.concat(chunks, total)
  } finally {
    await handle.close()
  }
}

export interface CopyToSessionOptions {
  sourcePath: string
  userDataPath: string
  sessionId: string
  maxBytes?: number
  /** Optional custom subdirectory token (primarily for deterministic tests). */
  token?: string
}

/**
 * Copies a single user-picked file into the session's attachment storage directory, enforcing the
 * same size limit as sent attachments (`ATTACHMENT_BYTES`) and strict path confinement.
 */
export async function copyFileToSessionAttachments(
  options: CopyToSessionOptions,
): Promise<FileAccessCopiedFile> {
  const maxBytes = options.maxBytes ?? ATTACHMENT_BYTES
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new Error('Invalid maxBytes limit')
  }
  if (!options.sourcePath || !path.isAbsolute(options.sourcePath)) {
    throw new Error('Source path must be an absolute file path')
  }

  const root = sessionCopiesRoot(options.userDataPath)
  const sessionDir = sessionAttachmentsDir(options.userDataPath, options.sessionId)
  const safeName = sanitizeCopyName(options.sourcePath)
  const token = options.token ?? randomBytes(6).toString('hex')
  if (!/^[A-Za-z0-9_-]{4,32}$/.test(token)) {
    throw new Error('Invalid copy token')
  }

  const data = await readBoundedFile(options.sourcePath, maxBytes)

  await mkdir(root, { recursive: true, mode: 0o700 })
  const realRoot = await realpath(root)
  const bucketDir = path.resolve(sessionDir, token)
  if (!bucketDir.startsWith(`${sessionDir}${path.sep}`)) {
    throw new Error('Copy bucket escaped session attachment storage')
  }
  await mkdir(bucketDir, { recursive: true, mode: 0o700 })
  const realBucket = await realpath(bucketDir)
  if (!realBucket.startsWith(`${realRoot}${path.sep}`)) {
    throw new Error('Resolved copy directory escaped attachment storage root')
  }

  const copiedPath = path.resolve(realBucket, safeName)
  if (!copiedPath.startsWith(`${realBucket}${path.sep}`)) {
    throw new Error('Destination file escaped session attachment storage')
  }
  // Refuse to overwrite an existing symlink inside the bucket.
  const existing = await lstat(copiedPath).catch(() => null)
  if (existing?.isSymbolicLink()) {
    throw new Error('Refusing to write through symbolic link')
  }

  await writeFile(copiedPath, data, { mode: 0o400 })
  return {
    originalPath: options.sourcePath,
    copiedPath,
    name: safeName,
  }
}

/**
 * Copies a protected path-only file attachment into `sentDir` (bounded by `ATTACHMENT_BYTES`) so
 * the agent can read the copy without macOS privacy blocks.
 */
export async function copyProtectedFileToDir(options: {
  sourcePath: string
  destDir: string
  maxBytes?: number
}): Promise<{ copiedPath: string; name: string; size: number }> {
  const maxBytes = options.maxBytes ?? ATTACHMENT_BYTES
  if (!options.sourcePath || !path.isAbsolute(options.sourcePath)) {
    throw new Error('Source path must be an absolute file path')
  }
  const destRoot = path.resolve(options.destDir)
  const safeName = sanitizeCopyName(options.sourcePath)
  const token = randomBytes(6).toString('hex')
  const data = await readBoundedFile(options.sourcePath, maxBytes)

  await mkdir(destRoot, { recursive: true, mode: 0o700 })
  const realRoot = await realpath(destRoot)
  const bucket = path.resolve(realRoot, `fa-${token}`)
  if (!bucket.startsWith(`${realRoot}${path.sep}`)) {
    throw new Error('Destination bucket escaped attachment directory')
  }
  await mkdir(bucket, { recursive: true, mode: 0o700 })
  const copiedPath = path.resolve(bucket, safeName)
  if (!copiedPath.startsWith(`${bucket}${path.sep}`)) {
    throw new Error('Destination path escaped attachment directory')
  }
  await writeFile(copiedPath, data, { mode: 0o400 })
  return { copiedPath, name: safeName, size: data.byteLength }
}

/** Deletes all single-file access copies belonging to `sessionId` when the session is removed. */
export async function removeSessionAttachmentCopies(
  userDataPath: string,
  sessionId: string,
): Promise<void> {
  let dir: string
  try {
    dir = sessionAttachmentsDir(userDataPath, sessionId)
  } catch {
    return
  }
  await rm(dir, { recursive: true, force: true }).catch(() => {})
}
