// Shared HTTP Range resume primitives and partial-file cache management used by both the
// desktop updater (`electron-updater` / link-mode DMG) and the daemon package downloader.

import { createHash, randomBytes } from 'node:crypto'
import { constants as fsConstants, type Stats } from 'node:fs'
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  unlink,
  type FileHandle,
} from 'node:fs/promises'
import path from 'node:path'
import { compareVersions } from './update-state'

/** Default retention window for incomplete `.part` files (7 days). */
export const DEFAULT_PART_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** Subdirectory under desktop `kettu-updater/` cache holding resumable `.part` files. */
export const DESKTOP_RESUME_DIR_NAME = 'resume'

/** Subdirectory under daemon temp root holding resumable `.part` files. */
export const DAEMON_RESUME_DIR_NAME = 'kettu-daemon-resume'

export const PART_EXT = '.part'
export const PART_META_EXT = '.part.meta.json'

export type HashAlgorithm = 'sha256' | 'sha512'
export type HashEncoding = 'hex' | 'base64'

export interface PartResumeMeta {
  version: string
  fileName: string
  expectedHash: string
  hashAlgorithm: HashAlgorithm
  hashEncoding: HashEncoding
  totalLength: number | null
  etag: string | null
  sourceUrl: string | null
  updatedAt: number
}

export interface ParsedContentRange {
  start: number
  end: number
  total: number | null
  chunkLength: number
}

export type RangeResponseDecision =
  | {
      kind: 'append'
      total: number | null
      remainingBytes: number
      etag: string | null
    }
  | {
      kind: 'full'
      total: number | null
      etag: string | null
    }
  | {
      kind: 'retry_from_zero'
      reason: 'range_not_satisfiable' | 'content_range_mismatch'
    }
  | {
      kind: 'exceeds_limit'
      total: number
    }
  | {
      kind: 'http_error'
      status: number
    }

const CONTENT_RANGE_RE = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i
const POSITIVE_INT_RE = /^\d+$/
const VERSION_IN_URL_RE = /\/v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)\//
const VERSION_IN_NAME_RE = /(\d+\.\d+\.\d+)/
const MAX_PART_META_BYTES = 64 * 1024

const O_NOFOLLOW_FLAG =
  process.platform !== 'win32' && typeof fsConstants.O_NOFOLLOW === 'number'
    ? fsConstants.O_NOFOLLOW
    : 0

/** Raised when a resume directory or `.part`/`.meta.json` entry fails symlink, ownership, or permission checks. */
export class UnsafeResumePathError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsafeResumePathError'
  }
}

export interface ResumeSecurityOptions {
  /** Override expected POSIX UID for ownership verification (defaults to `process.getuid()`). */
  expectedUid?: number
}

function resolveExpectedPosixUid(options?: ResumeSecurityOptions): number | undefined {
  if (process.platform === 'win32') return undefined
  if (options?.expectedUid !== undefined) return options.expectedUid
  return typeof process.getuid === 'function' ? process.getuid() : undefined
}

function isNoFollowErrno(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ELOOP' || code === 'EMLINK'
}

async function unlinkIfExists(target: string): Promise<void> {
  try {
    await unlink(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
}

/**
 * Ensures `resumeDir` exists as a non-symlink directory owned by the current user and not
 * group- or world-writable on POSIX. Existing owner-only-writable directories with permissive read
 * bits (e.g. `0755`) are tightened to owner-only permissions (`mode & 0o700`).
 */
export async function ensurePrivateResumeDir(
  resumeDir: string,
  options?: ResumeSecurityOptions,
): Promise<void> {
  const expectedUid = resolveExpectedPosixUid(options)
  let st: Stats | null = null
  try {
    st = await lstat(resumeDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  if (!st) {
    await mkdir(resumeDir, { recursive: true, mode: 0o700 })
    st = await lstat(resumeDir)
  }

  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new UnsafeResumePathError(
      `Unsafe resume directory (must be a non-symlink directory): ${resumeDir}`,
    )
  }

  if (process.platform !== 'win32') {
    if (expectedUid !== undefined && st.uid !== expectedUid) {
      throw new UnsafeResumePathError(`Unsafe resume directory (unexpected owner): ${resumeDir}`)
    }
    if ((st.mode & 0o022) !== 0) {
      throw new UnsafeResumePathError(
        `Unsafe resume directory (group/world-writable mode ${(st.mode & 0o777).toString(8)}): ${resumeDir}`,
      )
    }
    if ((st.mode & 0o077) !== 0) {
      await chmod(resumeDir, st.mode & 0o700)
      const verified = await lstat(resumeDir)
      if (
        verified.isSymbolicLink() ||
        !verified.isDirectory() ||
        (expectedUid !== undefined && verified.uid !== expectedUid) ||
        (verified.mode & 0o077) !== 0
      ) {
        throw new UnsafeResumePathError(
          `Unsafe resume directory after permission tighten: ${resumeDir}`,
        )
      }
    }
  }
}

/**
 * Inspects an existing resume file using `lstat`. Returns `null` on `ENOENT`, and throws
 * `UnsafeResumePathError` if the path is a symlink, not a regular file, or owned by another user.
 */
export async function statSafeResumeFile(
  filePath: string,
  options?: ResumeSecurityOptions,
): Promise<Stats | null> {
  let st: Stats
  try {
    st = await lstat(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new UnsafeResumePathError(`Refusing non-regular or symlink resume path: ${filePath}`)
  }
  const expectedUid = resolveExpectedPosixUid(options)
  if (expectedUid !== undefined && st.uid !== expectedUid) {
    throw new UnsafeResumePathError(`Refusing resume path owned by unexpected user: ${filePath}`)
  }
  return st
}

async function verifyOpenedRegularFile(
  handle: FileHandle,
  filePath: string,
  options?: ResumeSecurityOptions,
): Promise<Stats> {
  const st = await handle.stat()
  const expectedUid = resolveExpectedPosixUid(options)
  if (!st.isFile() || (expectedUid !== undefined && st.uid !== expectedUid)) {
    await handle.close().catch(() => undefined)
    throw new UnsafeResumePathError(`Refusing unsafe opened resume file: ${filePath}`)
  }
  return st
}

/**
 * Safely opens a `.part` file for appending or truncating without following symlinks (`O_NOFOLLOW`
 * on POSIX plus pre-open `lstat` and post-open `fstat` ownership/regular-file checks before any
 * truncation occurs).
 */
export async function openResumePartForWrite(
  partPath: string,
  mode: 'append' | 'truncate',
  options?: ResumeSecurityOptions,
): Promise<FileHandle> {
  await statSafeResumeFile(partPath, options)
  const flags =
    mode === 'append'
      ? fsConstants.O_RDWR | O_NOFOLLOW_FLAG
      : fsConstants.O_WRONLY | fsConstants.O_CREAT | O_NOFOLLOW_FLAG
  let handle: FileHandle
  try {
    handle = await open(partPath, flags, 0o600)
  } catch (error) {
    if (isNoFollowErrno(error)) {
      throw new UnsafeResumePathError(`Refusing symlink resume part file: ${partPath}`)
    }
    throw error
  }
  try {
    await verifyOpenedRegularFile(handle, partPath, options)
    if (mode === 'truncate') {
      await handle.truncate(0)
    }
    return handle
  } catch (error) {
    await handle.close().catch(() => undefined)
    throw error
  }
}

/** Parses an RFC 9110 `Content-Range: bytes <start>-<end>/<total|*>` header. */
export function parseContentRange(header: string | null | undefined): ParsedContentRange | null {
  if (!header) return null
  const match = CONTENT_RANGE_RE.exec(header.trim())
  if (!match) return null
  const start = Number(match[1])
  const end = Number(match[2])
  const rawTotal = match[3]
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
    return null
  }
  let total: number | null = null
  if (rawTotal !== '*') {
    const parsedTotal = Number(rawTotal)
    if (!Number.isSafeInteger(parsedTotal) || parsedTotal <= 0 || end >= parsedTotal) {
      return null
    }
    total = parsedTotal
  }
  const chunkLength = end - start + 1
  if (!Number.isSafeInteger(chunkLength) || chunkLength <= 0) return null
  return { start, end, total, chunkLength }
}

/**
 * Extracts a strong RFC 9110 ETag suitable for `If-Range`.
 * Weak ETags (`W/"..."`) are rejected because RFC 9110 forbids them in `If-Range`.
 */
export function parseStrongEtag(header: string | null | undefined): string | null {
  if (!header) return null
  const trimmed = header.trim()
  if (trimmed.length < 2 || !trimmed.startsWith('"') || !trimmed.endsWith('"')) {
    return null
  }
  return trimmed
}

/** Parses a strictly positive safe integer header (such as `Content-Length`). */
export function parsePositiveIntHeader(header: string | null | undefined): number | null {
  if (!header) return null
  const trimmed = header.trim()
  if (!POSITIVE_INT_RE.test(trimmed)) return null
  const value = Number(trimmed)
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

/** Builds `Range` (and same-source strong `If-Range`) headers for resuming from `offset`. */
export function buildRangeHeaders(input: {
  offset: number
  meta: PartResumeMeta | null
  url: string
}): Record<string, string> {
  if (input.offset <= 0) return {}
  const headers: Record<string, string> = {
    Range: `bytes=${input.offset}-`,
  }
  // Only send If-Range to the same source URL that issued the ETag: mirrors/CDNs serve identical
  // bytes under different ETags, so sending Source A's ETag to Source B would force a 200 restart.
  if (input.meta?.etag && input.meta.sourceUrl === input.url) {
    headers['If-Range'] = input.meta.etag
  }
  return headers
}

/**
 * Evaluates an HTTP response to either a fresh or Range-resumed download request.
 * Protects against `Content-Range` mismatches, `416` responses, silent `200` fallbacks,
 * and responses exceeding `maxBytes`.
 */
export function evaluateRangeResponse(input: {
  status: number
  sentRange: boolean
  expectedOffset: number
  expectedTotal: number | null
  contentRange: string | null | undefined
  contentLength: string | null | undefined
  etag: string | null | undefined
  maxBytes: number
}): RangeResponseDecision {
  const { status, sentRange, expectedOffset, expectedTotal, maxBytes } = input
  const etag = parseStrongEtag(input.etag)
  const contentLength = parsePositiveIntHeader(input.contentLength)

  if (status === 416 && sentRange) {
    return { kind: 'retry_from_zero', reason: 'range_not_satisfiable' }
  }

  if (status === 206) {
    if (!sentRange || expectedOffset <= 0) {
      return { kind: 'retry_from_zero', reason: 'content_range_mismatch' }
    }
    const range = parseContentRange(input.contentRange)
    if (!range || range.start !== expectedOffset) {
      return { kind: 'retry_from_zero', reason: 'content_range_mismatch' }
    }
    if (expectedTotal !== null && range.total !== null && range.total !== expectedTotal) {
      return { kind: 'retry_from_zero', reason: 'content_range_mismatch' }
    }
    if (contentLength !== null && contentLength !== range.chunkLength) {
      return { kind: 'retry_from_zero', reason: 'content_range_mismatch' }
    }
    const total = range.total ?? expectedTotal
    if (total !== null && total > maxBytes) {
      return { kind: 'exceeds_limit', total }
    }
    if (range.end + 1 > maxBytes) {
      return { kind: 'exceeds_limit', total: range.end + 1 }
    }
    return {
      kind: 'append',
      total,
      remainingBytes: range.chunkLength,
      etag,
    }
  }

  if (status === 200) {
    if (contentLength !== null && contentLength > maxBytes) {
      return { kind: 'exceeds_limit', total: contentLength }
    }
    return {
      kind: 'full',
      total: contentLength,
      etag,
    }
  }

  return { kind: 'http_error', status }
}

/** Stable cache key derived from version, filename, and expected integrity hash. */
export function partCacheKey(input: {
  version: string
  fileName: string
  expectedHash: string
}): string {
  return createHash('sha256')
    .update(`${input.version}\0${input.fileName}\0${input.expectedHash}`, 'utf8')
    .digest('hex')
    .slice(0, 24)
}

function sanitizeFileName(fileName: string): string {
  const base = path.basename(fileName).replace(/[^A-Za-z0-9._-]/g, '_')
  return base || 'package'
}

export function partFilePaths(
  resumeDir: string,
  input: { version: string; fileName: string; expectedHash: string },
): { partPath: string; metaPath: string; baseName: string } {
  const safeName = sanitizeFileName(input.fileName)
  const key = partCacheKey(input)
  const baseName = `${safeName}.${key}`
  return {
    baseName,
    partPath: path.join(resumeDir, `${baseName}${PART_EXT}`),
    metaPath: path.join(resumeDir, `${baseName}${PART_META_EXT}`),
  }
}

/** Extracts a semver version from a release URL or package filename, or returns `''`. */
export function extractVersionHint(fileName: string, url?: string): string {
  if (url) {
    const fromUrl = VERSION_IN_URL_RE.exec(url)?.[1]
    if (fromUrl) return fromUrl
  }
  return VERSION_IN_NAME_RE.exec(fileName)?.[1] ?? ''
}

/** Computes a streaming cryptographic digest of a regular, non-symlink file on disk. */
export async function hashFile(
  filePath: string,
  algorithm: HashAlgorithm,
  encoding: HashEncoding,
  options?: ResumeSecurityOptions,
): Promise<string> {
  await statSafeResumeFile(filePath, options)
  let handle: FileHandle
  try {
    handle = await open(filePath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG)
  } catch (error) {
    if (isNoFollowErrno(error)) {
      throw new UnsafeResumePathError(`Refusing symlink resume file during hash: ${filePath}`)
    }
    throw error
  }
  try {
    await verifyOpenedRegularFile(handle, filePath, options)
    const hash = createHash(algorithm)
    for await (const chunk of handle.createReadStream({
      highWaterMark: 1024 * 1024,
      autoClose: false,
    })) {
      hash.update(chunk as Buffer)
    }
    return hash.digest(encoding)
  } finally {
    await handle.close().catch(() => undefined)
  }
}

function isPartResumeMeta(value: unknown): value is PartResumeMeta {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.version === 'string' &&
    typeof candidate.fileName === 'string' &&
    candidate.fileName.length > 0 &&
    typeof candidate.expectedHash === 'string' &&
    candidate.expectedHash.length > 0 &&
    (candidate.hashAlgorithm === 'sha256' || candidate.hashAlgorithm === 'sha512') &&
    (candidate.hashEncoding === 'hex' || candidate.hashEncoding === 'base64') &&
    (candidate.totalLength === null ||
      (typeof candidate.totalLength === 'number' &&
        Number.isSafeInteger(candidate.totalLength) &&
        candidate.totalLength > 0)) &&
    (candidate.etag === null || typeof candidate.etag === 'string') &&
    (candidate.sourceUrl === null || typeof candidate.sourceUrl === 'string') &&
    typeof candidate.updatedAt === 'number' &&
    Number.isFinite(candidate.updatedAt)
  )
}

export async function readPartMeta(
  metaPath: string,
  options?: ResumeSecurityOptions,
): Promise<PartResumeMeta | null> {
  const existing = await statSafeResumeFile(metaPath, options)
  if (!existing) return null
  if (existing.size > MAX_PART_META_BYTES) return null

  let handle: FileHandle
  try {
    handle = await open(metaPath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    if (isNoFollowErrno(error)) {
      throw new UnsafeResumePathError(`Refusing symlink resume metadata file: ${metaPath}`)
    }
    throw error
  }
  try {
    const st = await verifyOpenedRegularFile(handle, metaPath, options)
    if (st.size > MAX_PART_META_BYTES) return null
    const raw = await handle.readFile('utf8')
    try {
      const parsed: unknown = JSON.parse(raw)
      return isPartResumeMeta(parsed) ? parsed : null
    } catch {
      return null
    }
  } finally {
    await handle.close().catch(() => undefined)
  }
}

export async function writePartMeta(
  metaPath: string,
  meta: PartResumeMeta,
  options?: ResumeSecurityOptions,
): Promise<void> {
  await statSafeResumeFile(metaPath, options)
  const tempPath = `${metaPath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  let handle: FileHandle | null = null
  try {
    handle = await open(
      tempPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW_FLAG,
      0o600,
    )
    await handle.writeFile(`${JSON.stringify(meta)}\n`, 'utf8')
    await handle.close()
    handle = null
    await statSafeResumeFile(metaPath, options)
    await rename(tempPath, metaPath)
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => undefined)
    }
    await unlinkIfExists(tempPath).catch(() => undefined)
    if (isNoFollowErrno(error)) {
      throw new UnsafeResumePathError(`Refusing symlink resume metadata temp path: ${tempPath}`)
    }
    throw error
  }
}

export async function removePartEntry(partPath: string, metaPath: string): Promise<void> {
  await Promise.all([unlinkIfExists(partPath), unlinkIfExists(metaPath)])
}

/** Moves a verified file into place, falling back to copy+remove across devices. */
export async function moveFile(
  source: string,
  destination: string,
  options?: ResumeSecurityOptions,
): Promise<void> {
  try {
    await rename(source, destination)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    await statSafeResumeFile(source, options)
    await copyFile(source, destination)
    await unlinkIfExists(source).catch(() => undefined)
  }
}

async function tryUnlinkStaleEntry(target: string): Promise<void> {
  try {
    const st = await lstat(target)
    // Never remove or recurse into a rogue directory inside the resume folder; skip it instead.
    if (st.isDirectory()) return
    // POSIX unlink removes symlinks directly without following their target.
    await unlinkIfExists(target)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (
      code === 'ENOENT' ||
      code === 'EISDIR' ||
      code === 'EPERM' ||
      code === 'EACCES' ||
      code === 'EBUSY'
    ) {
      return
    }
    throw error
  }
}

async function discardUnrelatedStaleEntry(partPath: string, metaPath: string): Promise<void> {
  await Promise.all([tryUnlinkStaleEntry(partPath), tryUnlinkStaleEntry(metaPath)])
}

function isSkippableStaleInspectionError(error: unknown): boolean {
  if (error instanceof UnsafeResumePathError) return true
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'EACCES' || code === 'EPERM' || code === 'EISDIR'
}

/**
 * Removes expired, orphaned, cross-version, or superseded `.part` and `.part.meta.json` entries
 * inside `resumeDir`. Unrelated unsafe stale entries (such as symlinks, non-regular files, or
 * foreign-owned files) are discarded or skipped without aborting cleanup or future downloads,
 * while the active target (`keepBaseName`) stays strictly fail-closed.
 */
export async function cleanupStaleParts(
  resumeDir: string,
  options: {
    now: number
    ttlMs?: number
    keepBaseName?: string
    currentFileName?: string
    currentVersion?: string
    currentExpectedHash?: string
    maxVersion?: string
    expectedUid?: number
  },
): Promise<void> {
  const ttlMs = options.ttlMs ?? DEFAULT_PART_TTL_MS
  const security: ResumeSecurityOptions | undefined =
    options.expectedUid !== undefined ? { expectedUid: options.expectedUid } : undefined

  let dirStat: Stats
  try {
    dirStat = await lstat(resumeDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new UnsafeResumePathError(
      `Unsafe resume directory (must be a non-symlink directory): ${resumeDir}`,
    )
  }

  let entries: string[]
  try {
    entries = await readdir(resumeDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }

  const bases = new Set<string>()
  for (const name of entries) {
    if (name.endsWith(PART_META_EXT)) {
      bases.add(name.slice(0, -PART_META_EXT.length))
    } else if (name.endsWith(PART_EXT)) {
      bases.add(name.slice(0, -PART_EXT.length))
    } else if (name.endsWith('.tmp')) {
      await tryUnlinkStaleEntry(path.join(resumeDir, name))
    }
  }

  for (const base of bases) {
    const isTarget = options.keepBaseName !== undefined && base === options.keepBaseName
    const partPath = path.join(resumeDir, `${base}${PART_EXT}`)
    const metaPath = path.join(resumeDir, `${base}${PART_META_EXT}`)
    let meta: PartResumeMeta | null
    try {
      meta = await readPartMeta(metaPath, security)
    } catch (error) {
      if (!isTarget && isSkippableStaleInspectionError(error)) {
        await discardUnrelatedStaleEntry(partPath, metaPath)
        continue
      }
      throw error
    }
    if (!meta) {
      if (isTarget) {
        await removePartEntry(partPath, metaPath)
      } else {
        await discardUnrelatedStaleEntry(partPath, metaPath)
      }
      continue
    }

    const expired = options.now - meta.updatedAt > ttlMs
    const isSupersededByMaxVersion =
      options.maxVersion !== undefined &&
      meta.version !== '' &&
      compareVersions(meta.version, options.maxVersion) <= 0
    const isOtherVersionForTarget =
      options.keepBaseName !== undefined &&
      !isTarget &&
      ((options.currentFileName !== undefined && meta.fileName === options.currentFileName) ||
        (options.currentVersion !== undefined &&
          options.currentVersion !== '' &&
          meta.version !== '' &&
          meta.version !== options.currentVersion))

    if (expired || isSupersededByMaxVersion || isOtherVersionForTarget) {
      if (isTarget) {
        await removePartEntry(partPath, metaPath)
      } else {
        await discardUnrelatedStaleEntry(partPath, metaPath)
      }
      continue
    }

    let partStat: Stats | null
    try {
      partStat = await statSafeResumeFile(partPath, security)
    } catch (error) {
      if (!isTarget && isSkippableStaleInspectionError(error)) {
        await discardUnrelatedStaleEntry(partPath, metaPath)
        continue
      }
      throw error
    }
    if (!partStat) {
      if (isTarget) {
        await removePartEntry(partPath, metaPath)
      } else {
        await discardUnrelatedStaleEntry(partPath, metaPath)
      }
    }
  }
}

export interface PreparedResumePart {
  partPath: string
  metaPath: string
  offset: number
  meta: PartResumeMeta | null
  alreadyVerified: boolean
}

/**
 * Prepares the resumable `.part` state for a target update artifact:
 * - enforces private ownership/non-symlink checks on `resumeDir` and target files;
 * - cleans expired, orphaned, and cross-version `.part` entries;
 * - validates existing `.part` size against metadata and `maxBytes`;
 * - if all bytes are already on disk, verifies its full cryptographic hash immediately so an
 *   interrupted completion can finish without re-downloading.
 */
export async function prepareResumePart(
  resumeDir: string,
  spec: {
    version: string
    fileName: string
    expectedHash: string
    hashAlgorithm: HashAlgorithm
    hashEncoding: HashEncoding
    maxBytes: number
    now: number
    ttlMs?: number
    expectedUid?: number
  },
): Promise<PreparedResumePart> {
  const security: ResumeSecurityOptions | undefined =
    spec.expectedUid !== undefined ? { expectedUid: spec.expectedUid } : undefined

  await ensurePrivateResumeDir(resumeDir, security)
  const { partPath, metaPath, baseName } = partFilePaths(resumeDir, spec)
  // Refuse pre-existing symlinks or non-regular files at the target paths before any cleanup.
  await statSafeResumeFile(partPath, security)
  await statSafeResumeFile(metaPath, security)

  await cleanupStaleParts(resumeDir, {
    now: spec.now,
    ttlMs: spec.ttlMs,
    keepBaseName: baseName,
    currentFileName: spec.fileName,
    currentVersion: spec.version,
    currentExpectedHash: spec.expectedHash,
    expectedUid: spec.expectedUid,
  })

  const meta = await readPartMeta(metaPath, security)
  const partStat = await statSafeResumeFile(partPath, security)
  if (!meta || !partStat || partStat.size <= 0) {
    await removePartEntry(partPath, metaPath)
    return { partPath, metaPath, offset: 0, meta: null, alreadyVerified: false }
  }

  const metaMatches =
    meta.version === spec.version &&
    meta.fileName === spec.fileName &&
    meta.expectedHash === spec.expectedHash &&
    meta.hashAlgorithm === spec.hashAlgorithm &&
    meta.hashEncoding === spec.hashEncoding

  if (
    !metaMatches ||
    partStat.size > spec.maxBytes ||
    (meta.totalLength !== null && partStat.size > meta.totalLength)
  ) {
    await removePartEntry(partPath, metaPath)
    return { partPath, metaPath, offset: 0, meta: null, alreadyVerified: false }
  }

  if (meta.totalLength !== null && partStat.size === meta.totalLength) {
    let actual: string | null
    try {
      actual = await hashFile(partPath, spec.hashAlgorithm, spec.hashEncoding, security)
    } catch (error) {
      if (error instanceof UnsafeResumePathError) throw error
      actual = null
    }
    if (actual === spec.expectedHash) {
      return { partPath, metaPath, offset: partStat.size, meta, alreadyVerified: true }
    }
    await removePartEntry(partPath, metaPath)
    return { partPath, metaPath, offset: 0, meta: null, alreadyVerified: false }
  }

  return { partPath, metaPath, offset: partStat.size, meta, alreadyVerified: false }
}
