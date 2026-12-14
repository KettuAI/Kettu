// Shared HTTP Range resume primitives and partial-file cache management used by both the
// desktop updater (`electron-updater` / link-mode DMG) and the daemon package downloader.

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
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

/** Computes a streaming cryptographic digest of a file on disk. */
export async function hashFile(
  filePath: string,
  algorithm: HashAlgorithm,
  encoding: HashEncoding,
): Promise<string> {
  const hash = createHash(algorithm)
  for await (const chunk of createReadStream(filePath, { highWaterMark: 1024 * 1024 })) {
    hash.update(chunk as Buffer)
  }
  return hash.digest(encoding)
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

export async function readPartMeta(metaPath: string): Promise<PartResumeMeta | null> {
  try {
    const raw = await readFile(metaPath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    return isPartResumeMeta(parsed) ? parsed : null
  } catch {
    return null
  }
}

export async function writePartMeta(metaPath: string, meta: PartResumeMeta): Promise<void> {
  const tempPath = `${metaPath}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tempPath, `${JSON.stringify(meta)}\n`, { mode: 0o600 })
  await rename(tempPath, metaPath)
}

export async function removePartEntry(partPath: string, metaPath: string): Promise<void> {
  await Promise.all([
    rm(partPath, { force: true }).catch(() => undefined),
    rm(metaPath, { force: true }).catch(() => undefined),
  ])
}

/** Moves a verified file into place, falling back to copy+remove across devices. */
export async function moveFile(source: string, destination: string): Promise<void> {
  try {
    await rename(source, destination)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    await copyFile(source, destination)
    await rm(source, { force: true }).catch(() => undefined)
  }
}

/**
 * Removes expired, orphaned, cross-version, or superseded `.part` and `.part.meta.json` entries
 * inside `resumeDir`.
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
  },
): Promise<void> {
  const ttlMs = options.ttlMs ?? DEFAULT_PART_TTL_MS
  let entries: string[]
  try {
    entries = await readdir(resumeDir)
  } catch {
    return
  }

  const bases = new Set<string>()
  for (const name of entries) {
    if (name.endsWith(PART_META_EXT)) {
      bases.add(name.slice(0, -PART_META_EXT.length))
    } else if (name.endsWith(PART_EXT)) {
      bases.add(name.slice(0, -PART_EXT.length))
    } else if (name.endsWith('.tmp')) {
      await rm(path.join(resumeDir, name), { force: true }).catch(() => undefined)
    }
  }

  for (const base of bases) {
    const partPath = path.join(resumeDir, `${base}${PART_EXT}`)
    const metaPath = path.join(resumeDir, `${base}${PART_META_EXT}`)
    const meta = await readPartMeta(metaPath)
    if (!meta) {
      await removePartEntry(partPath, metaPath)
      continue
    }

    const expired = options.now - meta.updatedAt > ttlMs
    const isSupersededByMaxVersion =
      options.maxVersion !== undefined &&
      meta.version !== '' &&
      compareVersions(meta.version, options.maxVersion) <= 0
    const isOtherVersionForTarget =
      options.keepBaseName !== undefined &&
      base !== options.keepBaseName &&
      ((options.currentFileName !== undefined && meta.fileName === options.currentFileName) ||
        (options.currentVersion !== undefined &&
          options.currentVersion !== '' &&
          meta.version !== '' &&
          meta.version !== options.currentVersion))

    if (expired || isSupersededByMaxVersion || isOtherVersionForTarget) {
      await removePartEntry(partPath, metaPath)
      continue
    }

    const partStat = await stat(partPath).catch(() => null)
    if (!partStat || !partStat.isFile()) {
      await removePartEntry(partPath, metaPath)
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
  },
): Promise<PreparedResumePart> {
  await mkdir(resumeDir, { recursive: true })
  const { partPath, metaPath, baseName } = partFilePaths(resumeDir, spec)
  await cleanupStaleParts(resumeDir, {
    now: spec.now,
    ttlMs: spec.ttlMs,
    keepBaseName: baseName,
    currentFileName: spec.fileName,
    currentVersion: spec.version,
    currentExpectedHash: spec.expectedHash,
  })

  const meta = await readPartMeta(metaPath)
  const partStat = await stat(partPath).catch(() => null)
  if (!meta || !partStat || !partStat.isFile() || partStat.size <= 0) {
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
    const actual = await hashFile(partPath, spec.hashAlgorithm, spec.hashEncoding).catch(() => null)
    if (actual === spec.expectedHash) {
      return { partPath, metaPath, offset: partStat.size, meta, alreadyVerified: true }
    }
    await removePartEntry(partPath, metaPath)
    return { partPath, metaPath, offset: 0, meta: null, alreadyVerified: false }
  }

  return { partPath, metaPath, offset: partStat.size, meta, alreadyVerified: false }
}
