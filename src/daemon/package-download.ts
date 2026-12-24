// Daemon package downloader with HTTP Range resume:
// Streams release packages via Node fetch with connect/stall/slow-source timeouts, preserves
// partial downloads across retries and source switches using a stable resume cache, validates
// 206 Content-Range / 200 / 416 responses safely, and requires full-file SHA-256 verification
// before atomically moving the package into an exclusive staging directory.

import { constants as fsConstants } from 'node:fs'
import { access, chmod, mkdtemp, rm, rmdir, type FileHandle } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { failureDetail, failureWords } from '../agent-host/download-failure'
import {
  buildRangeHeaders,
  DAEMON_RESUME_DIR_NAME,
  DEFAULT_PART_TTL_MS,
  ensurePrivateResumeDir,
  evaluateRangeResponse,
  hashFile,
  moveFile,
  openResumePartForWrite,
  prepareResumePart,
  readPartMeta,
  removePartEntry,
  statSafeResumeFile,
  UnsafeResumePathError,
  writePartMeta,
  type PartResumeMeta,
} from '../main/update-range-resume'

/** Prefix for exclusive staging directories holding verified packages (shared with cleanup). */
export const STAGE_DIR_PREFIX = 'kettu-daemon-stage-'

/** Subdirectory under tmpDir storing resumable partial downloads and metadata. */
export const RESUME_CACHE_DIR_NAME = DAEMON_RESUME_DIR_NAME

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
const DEFAULT_STALL_TIMEOUT_MS = 15_000
const DEFAULT_SLOW_SOURCE_WINDOW_MS = 15_000
/** Minimum throughput threshold (64 KB/s) before switching to a backup source. */
const DEFAULT_MIN_BYTES_PER_SECOND = 64 * 1024
/** Hard package size limit (512 MiB) to protect disk space against malformed responses. */
const DEFAULT_MAX_PACKAGE_BYTES = 512 * 1024 * 1024
/** Scale factor (40 MiB) for estimating progress when Content-Length is absent. */
const UNKNOWN_TOTAL_SCALE_BYTES = 40 * 1024 * 1024

export interface PackageDownloadProgress {
  /** Cumulative bytes received (including resumed prefix). */
  received: number
  /** Total expected bytes from Content-Length / Content-Range, or null if unknown. */
  total: number | null
  /** Normalized progress percentage (0..100). */
  percent: number
  /** Current download source URL. */
  source: string
}

export interface PackagePartHandle {
  write(
    buffer: Uint8Array,
    offset?: number,
    length?: number,
    position?: number | null,
  ): Promise<{ bytesWritten: number }>
  truncate(len?: number): Promise<void>
  sync(): Promise<void>
  stat(): Promise<{ size: number }>
  close(): Promise<void>
}

export interface DownloadPackageOptions {
  /** Target release version without a leading `v`. */
  version: string
  /** Package archive file name, e.g. `kettu-daemon-linux-x64.tar.gz`. */
  fileName: string
  /** 64-character hex SHA-256 checksum from verified checksums. */
  expectedSha256: string
  /** Candidate download sources ordered by priority. */
  sources: readonly string[]
  userAgent: string
  fetch: typeof fetch
  /** Parent directory for staging directories (defaults to `os.tmpdir()`). */
  tmpDir?: string
  /** Directory holding resumable `.part` files (defaults to a user-private cache dir, or `<tmpDir>/kettu-daemon-resume` when `tmpDir` is set). */
  resumeDir?: string
  /** Retention period for incomplete `.part` files in milliseconds (defaults to 7 days). */
  partTtlMs?: number
  /** External abort signal (user cancel or daemon shutdown). */
  signal?: AbortSignal
  /** Connection and response-header timeout in milliseconds. */
  connectTimeoutMs?: number
  /** Stall timeout when no new bytes arrive (milliseconds). */
  stallTimeoutMs?: number
  /** Sliding throughput window when backup sources exist (milliseconds). */
  slowSourceWindowMs?: number
  /** Minimum throughput threshold when backup sources exist (bytes/sec). */
  minBytesPerSecond?: number
  /** Hard package size ceiling in bytes. */
  maxBytes?: number
  /** Progress callback. */
  onProgress?: (progress: PackageDownloadProgress) => void
  /** Diagnostic log callback. */
  onLog?: (message: string) => void
  /** Clock function for deterministic tests. */
  now?: () => number
  /** Wraps the `.part` FileHandle opened for writing, for deterministic tests. */
  wrapPartHandle?: (handle: FileHandle, partPath: string) => PackagePartHandle
}

export interface DownloadedPackage {
  /** Exclusive staging directory path (caller cleans up after installing or discarding). */
  stageDir: string
  /** Path to the verified complete package archive inside `stageDir`. */
  filePath: string
  /** Source URL that completed the download. */
  source: string
  /** Verified package size in bytes. */
  bytes: number
  /** Verified lowercase hex SHA-256 digest. */
  sha256: string
}

/** Package download, timeout, integrity, or verification failure. */
export class PackageDownloadError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PackageDownloadError'
  }
}

/** Internal error marking a slow-source switch that can still be retried as a last fallback. */
class SlowSourceError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SlowSourceError'
  }
}

/** Internal error signalling that the `.part` file was corrupted and must be deleted. */
class CorruptPartError extends PackageDownloadError {
  constructor(message: string) {
    super(message)
    this.name = 'CorruptPartError'
  }
}

function hostOf(url: string): string {
  return URL.parse(url)?.host ?? url
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function formatRate(bytesPerSecond: number): string {
  if (bytesPerSecond < 1024) return `${Math.round(bytesPerSecond)} B/s`
  if (bytesPerSecond < 1024 * 1024) return `${(bytesPerSecond / 1024).toFixed(1)} KB/s`
  return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`
}

function computePercent(received: number, total: number | null): number {
  if (total !== null && total > 0) {
    return Math.max(0, Math.min(99, Math.floor((received * 100) / total)))
  }
  if (received <= 0) return 0
  return Math.min(95, Math.floor(95 * (1 - Math.exp(-received / UNKNOWN_TOTAL_SCALE_BYTES))))
}

function uniqueSources(sources: readonly string[]): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  for (const raw of sources) {
    const trimmed = raw.trim().replace(/\/+$/, '')
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

function packageUrl(source: string, version: string, fileName: string): string {
  return `${source}/download/v${encodeURIComponent(version)}/${encodeURIComponent(fileName)}`
}

/**
 * Writes every byte of `data` to `handle` starting at `startOffset`, looping across short
 * `FileHandle.write()` calls and failing on zero-progress or out-of-range `bytesWritten`.
 */
export async function writeAll(
  handle: Pick<PackagePartHandle, 'write'>,
  data: Uint8Array,
  startOffset: number,
  signal?: AbortSignal,
): Promise<number> {
  if (
    !Number.isSafeInteger(startOffset) ||
    startOffset < 0 ||
    !Number.isSafeInteger(startOffset + data.byteLength)
  ) {
    throw new RangeError(`Invalid write start offset: ${startOffset}`)
  }
  let written = 0
  while (written < data.byteLength) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('Download aborted')
    }
    const remaining = data.byteLength - written
    const slice = written === 0 ? data : data.subarray(written)
    const result = await handle.write(slice, 0, remaining, startOffset + written)
    const bytesWritten = result?.bytesWritten
    if (!Number.isInteger(bytesWritten) || bytesWritten <= 0 || bytesWritten > remaining) {
      throw new CorruptPartError(
        bytesWritten === 0
          ? `Short write made no progress at offset ${startOffset + written} (${written} of ${data.byteLength} bytes written)`
          : `Invalid bytesWritten (${bytesWritten}) at offset ${startOffset + written} (${remaining} bytes remaining)`,
      )
    }
    written += bytesWritten
  }
  return written
}

async function openPartHandle(
  partPath: string,
  mode: 'append' | 'truncate',
  wrapPartHandle?: (handle: FileHandle, partPath: string) => PackagePartHandle,
): Promise<PackagePartHandle> {
  const rawHandle = await openResumePartForWrite(partPath, mode)
  if (!wrapPartHandle) return rawHandle
  try {
    return wrapPartHandle(rawHandle, partPath)
  } catch (error) {
    await rawHandle.close().catch(() => {})
    throw error
  }
}

/** Flushes a `.part` handle to disk, reads its persisted byte length, and closes it. */
async function finalizePartHandle(handle: PackagePartHandle): Promise<number> {
  let closed = false
  try {
    await handle.sync()
    const { size } = await handle.stat()
    closed = true
    await handle.close()
    return size
  } finally {
    if (!closed) {
      await handle.close().catch(() => {})
    }
  }
}

type StreamReadResult = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>

/** Awaits a stream read or AbortSignal abort so custom streams ignoring fetch signal cannot hang. */
function readChunkOrAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<StreamReadResult> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error('Download aborted'),
    )
  }
  return new Promise<StreamReadResult>((resolve, reject) => {
    const onAbort = (): void => {
      const reason = signal.reason instanceof Error ? signal.reason : new Error('Download aborted')
      void reader.cancel(reason).catch(() => {})
      reject(reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    reader.read().then(
      (chunk) => {
        signal.removeEventListener('abort', onAbort)
        resolve(chunk)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/**
 * Resolves the default user-private directory for daemon resumable `.part` downloads,
 * avoiding world-shared paths such as `/tmp/kettu-daemon-resume` on multi-user POSIX hosts.
 */
export function defaultDaemonResumeDir(options?: {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
  tmpDir?: string
  uid?: number
}): string {
  const platform = options?.platform ?? process.platform
  const env = options?.env ?? process.env
  const tmpDir = options?.tmpDir ?? os.tmpdir()
  let home = options?.home
  if (home === undefined) {
    try {
      home = os.homedir()
    } catch {
      home = ''
    }
  }
  const trimmedHome = home.trim()

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim()
    if (localAppData) return path.join(localAppData, RESUME_CACHE_DIR_NAME)
    if (trimmedHome) return path.join(trimmedHome, 'AppData', 'Local', RESUME_CACHE_DIR_NAME)
    return path.join(tmpDir, RESUME_CACHE_DIR_NAME)
  }

  if (platform === 'darwin') {
    if (trimmedHome) return path.join(trimmedHome, 'Library', 'Caches', RESUME_CACHE_DIR_NAME)
  } else {
    const xdgCache = env.XDG_CACHE_HOME?.trim()
    if (xdgCache && path.isAbsolute(xdgCache)) {
      return path.join(xdgCache, RESUME_CACHE_DIR_NAME)
    }
    if (trimmedHome) return path.join(trimmedHome, '.cache', RESUME_CACHE_DIR_NAME)
  }

  const uid = options?.uid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined)
  return uid !== undefined
    ? path.join(tmpDir, `${RESUME_CACHE_DIR_NAME}-${uid}`)
    : path.join(tmpDir, RESUME_CACHE_DIR_NAME)
}

/** Active in-process downloads per resolved `resumeDir`, preventing concurrent `rmdir` races. */
const activeResumeDirUsers = new Map<string, number>()
/** In-flight `rmdir` cleanups per resolved `resumeDir` so a new download waits before recreating it. */
const pendingResumeDirCleanup = new Map<string, Promise<void>>()

function acquireResumeDirUser(resumeDir: string): string {
  const key = path.resolve(resumeDir)
  activeResumeDirUsers.set(key, (activeResumeDirUsers.get(key) ?? 0) + 1)
  return key
}

function releaseResumeDirUser(key: string): number {
  const next = (activeResumeDirUsers.get(key) ?? 1) - 1
  if (next <= 0) {
    activeResumeDirUsers.delete(key)
    return 0
  }
  activeResumeDirUsers.set(key, next)
  return next
}

async function resolvePrivateResumeDir(options: {
  tmpRoot: string
  explicitTmpDir?: string
  explicitResumeDir?: string
  onLog?: (message: string) => void
}): Promise<{ dir: string; ephemeral: boolean; lockKey: string | null }> {
  const candidates: string[] = []
  if (options.explicitResumeDir) {
    candidates.push(options.explicitResumeDir)
  } else if (options.explicitTmpDir) {
    candidates.push(path.join(options.explicitTmpDir, RESUME_CACHE_DIR_NAME))
  } else {
    const primary = defaultDaemonResumeDir({ tmpDir: options.tmpRoot })
    candidates.push(primary)
    if (process.platform !== 'win32') {
      const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
      if (uid !== undefined) {
        const uidTemp = path.join(options.tmpRoot, `${RESUME_CACHE_DIR_NAME}-${uid}`)
        if (uidTemp !== primary) candidates.push(uidTemp)
      }
    }
  }

  for (const candidate of candidates) {
    const lockKey = acquireResumeDirUser(candidate)
    let holdLock = true
    try {
      const pending = pendingResumeDirCleanup.get(lockKey)
      if (pending) await pending
      await ensurePrivateResumeDir(candidate)
      await access(candidate, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK)
      holdLock = false
      return { dir: candidate, ephemeral: false, lockKey }
    } catch (error) {
      options.onLog?.(
        `Refusing unsafe or inaccessible resume directory ${candidate} (${errorMessage(error)}); using isolated fallback`,
      )
    } finally {
      if (holdLock) {
        releaseResumeDirUser(lockKey)
      }
    }
  }

  const fallback = await mkdtemp(path.join(options.tmpRoot, `${RESUME_CACHE_DIR_NAME}-`))
  if (process.platform !== 'win32') {
    await chmod(fallback, 0o700)
  }
  await ensurePrivateResumeDir(fallback)
  return { dir: fallback, ephemeral: true, lockKey: null }
}

async function currentResumeState(
  partPath: string,
  metaPath: string,
  spec: { version: string; fileName: string; expectedSha256: string; maxBytes: number },
): Promise<{ offset: number; meta: PartResumeMeta | null }> {
  const meta = await readPartMeta(metaPath)
  const st = await statSafeResumeFile(partPath)
  if (
    !meta ||
    !st ||
    st.size <= 0 ||
    st.size > spec.maxBytes ||
    meta.version !== spec.version ||
    meta.fileName !== spec.fileName ||
    meta.expectedHash !== spec.expectedSha256 ||
    (meta.totalLength !== null && st.size >= meta.totalLength)
  ) {
    return { offset: 0, meta: null }
  }
  return { offset: st.size, meta }
}

interface SingleAttemptOptions {
  source: string
  url: string
  version: string
  fileName: string
  partPath: string
  metaPath: string
  expectedSha256: string
  userAgent: string
  fetch: typeof fetch
  signal?: AbortSignal
  connectTimeoutMs: number
  stallTimeoutMs: number
  slowSourceWindowMs: number
  minBytesPerSecond: number
  enforceSlowThreshold: boolean
  maxBytes: number
  onProgress?: (progress: PackageDownloadProgress) => void
  onLog?: (message: string) => void
  now: () => number
  wrapPartHandle?: (handle: FileHandle, partPath: string) => PackagePartHandle
}

async function downloadFromSingleSource(
  options: SingleAttemptOptions,
): Promise<{ bytes: number; sha256: string }> {
  const {
    source,
    url,
    version,
    fileName,
    partPath,
    metaPath,
    expectedSha256,
    userAgent,
    fetch: doFetch,
    signal: externalSignal,
    connectTimeoutMs,
    stallTimeoutMs,
    slowSourceWindowMs,
    minBytesPerSecond,
    enforceSlowThreshold,
    maxBytes,
    onProgress,
    onLog,
    now,
    wrapPartHandle,
  } = options

  let forceFullRestart = false

  for (let pass = 0; pass < 2; pass++) {
    const existing = forceFullRestart
      ? { offset: 0, meta: null }
      : await currentResumeState(partPath, metaPath, {
          version,
          fileName,
          expectedSha256,
          maxBytes,
        })
    const sentRange = existing.offset > 0
    const headers: Record<string, string> = {
      'User-Agent': userAgent,
      ...buildRangeHeaders({ offset: existing.offset, meta: existing.meta, url }),
    }

    const attemptAbort = new AbortController()
    const onExternalAbort = (): void => {
      attemptAbort.abort(externalSignal?.reason ?? new Error('Download cancelled'))
    }
    if (externalSignal) {
      if (externalSignal.aborted) onExternalAbort()
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }

    let connectTimer: ReturnType<typeof setTimeout> | null = null
    let stallTimer: ReturnType<typeof setTimeout> | null = null
    let slowTimer: ReturnType<typeof setTimeout> | null = null
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
    let answer: Response | undefined
    let handle: PackagePartHandle | null = null
    let activeMeta: PartResumeMeta | null = existing.meta
    let wroteBytes = existing.offset
    let touchedPart = false

    const clearTimers = (): void => {
      if (connectTimer) {
        clearTimeout(connectTimer)
        connectTimer = null
      }
      if (stallTimer) {
        clearTimeout(stallTimer)
        stallTimer = null
      }
      if (slowTimer) {
        clearTimeout(slowTimer)
        slowTimer = null
      }
    }

    try {
      connectTimer = setTimeout(() => {
        attemptAbort.abort(
          new PackageDownloadError(`Timed out connecting to ${url} after ${connectTimeoutMs}ms`),
        )
      }, connectTimeoutMs)
      connectTimer.unref?.()

      const response = await doFetch(url, {
        headers,
        signal: attemptAbort.signal,
      })
      answer = response

      if (connectTimer) {
        clearTimeout(connectTimer)
        connectTimer = null
      }

      const decision = evaluateRangeResponse({
        status: response.status,
        sentRange,
        expectedOffset: existing.offset,
        expectedTotal: existing.meta?.totalLength ?? null,
        contentRange: response.headers.get('content-range'),
        contentLength: response.headers.get('content-length'),
        etag: response.headers.get('etag'),
        maxBytes,
      })

      if (decision.kind === 'retry_from_zero') {
        await response.body?.cancel().catch(() => {})
        await removePartEntry(partPath, metaPath)
        if (!forceFullRestart) {
          onLog?.(`Range resume rejected (${decision.reason}) on ${source}; restarting from byte 0`)
          forceFullRestart = true
          continue
        }
        throw new CorruptPartError(
          `Could not download ${url}: range resume failed (${decision.reason})`,
        )
      }

      if (decision.kind === 'exceeds_limit') {
        await response.body?.cancel().catch(() => {})
        throw new CorruptPartError(
          `Could not download ${url}: package size ${decision.total} exceeds limit ${maxBytes}`,
        )
      }

      if (decision.kind === 'http_error') {
        await response.body?.cancel().catch(() => {})
        throw new PackageDownloadError(`Could not download ${url}: it answered ${decision.status}`)
      }

      if (!response.body) {
        throw new PackageDownloadError(`Could not download ${url}: it answered with nothing`)
      }

      const isAppend = decision.kind === 'append'
      const resumedFrom = isAppend ? existing.offset : 0
      const total = decision.total

      if (sentRange && !isAppend) {
        onLog?.(`${source} returned 200 OK for Range request; restarting download from byte 0`)
      }

      if (isAppend) {
        handle = await openPartHandle(partPath, 'append', wrapPartHandle)
        touchedPart = true
        await handle.truncate(resumedFrom)
      } else {
        handle = await openPartHandle(partPath, 'truncate', wrapPartHandle)
        touchedPart = true
      }

      activeMeta = {
        version,
        fileName,
        expectedHash: expectedSha256,
        hashAlgorithm: 'sha256',
        hashEncoding: 'hex',
        totalLength: total,
        etag:
          decision.etag ??
          (isAppend && existing.meta?.sourceUrl === url ? existing.meta.etag : null),
        sourceUrl: url,
        updatedAt: now(),
      }
      await writePartMeta(metaPath, activeMeta)

      reader = response.body.getReader()
      let bytes = resumedFrom
      wroteBytes = resumedFrom
      let windowStart = now()
      let windowBytes = 0

      const armStallTimer = (): void => {
        if (stallTimer) clearTimeout(stallTimer)
        stallTimer = setTimeout(() => {
          attemptAbort.abort(
            new PackageDownloadError(
              `Download stalled on ${source} (no data for ${stallTimeoutMs}ms)`,
            ),
          )
        }, stallTimeoutMs)
        stallTimer.unref?.()
      }

      const armSlowTimer = (): void => {
        if (!enforceSlowThreshold) return
        if (slowTimer) clearTimeout(slowTimer)
        slowTimer = setTimeout(() => {
          const elapsedMs = Math.max(1, now() - windowStart)
          const rate = (windowBytes * 1000) / elapsedMs
          if (rate < minBytesPerSecond) {
            attemptAbort.abort(
              new SlowSourceError(
                `Slow download on ${source} (${formatRate(rate)} < ${formatRate(minBytesPerSecond)})`,
              ),
            )
            return
          }
          // Window throughput met threshold; reset sliding window for continued monitoring.
          windowStart = now()
          windowBytes = 0
          armSlowTimer()
        }, slowSourceWindowMs)
        slowTimer.unref?.()
      }

      armStallTimer()
      armSlowTimer()
      onProgress?.({
        received: bytes,
        total,
        percent: computePercent(bytes, total),
        source,
      })

      for (;;) {
        const { done, value } = await readChunkOrAbort(reader, attemptAbort.signal)
        if (done) break
        if (!value || value.byteLength === 0) continue

        if (bytes + value.byteLength > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new CorruptPartError(
            `Could not download ${url}: package exceeded limit of ${maxBytes} bytes`,
          )
        }

        let chunkWritten: number
        try {
          chunkWritten = await writeAll(handle, value, bytes, attemptAbort.signal)
        } catch (error) {
          if (attemptAbort.signal.aborted || error instanceof CorruptPartError) {
            throw error
          }
          throw new CorruptPartError(
            `Could not write downloaded chunk for ${url}: ${errorMessage(error)}`,
          )
        }
        bytes += chunkWritten
        wroteBytes = bytes
        windowBytes += chunkWritten
        armStallTimer()

        if (enforceSlowThreshold) {
          const elapsedMs = now() - windowStart
          if (elapsedMs >= slowSourceWindowMs) {
            const rate = (windowBytes * 1000) / Math.max(1, elapsedMs)
            if (rate < minBytesPerSecond) {
              throw new SlowSourceError(
                `Slow download on ${source} (${formatRate(rate)} < ${formatRate(minBytesPerSecond)})`,
              )
            }
            windowStart = now()
            windowBytes = 0
            armSlowTimer()
          }
        }

        onProgress?.({
          received: bytes,
          total,
          percent: computePercent(bytes, total),
          source,
        })
      }

      clearTimers()

      if (bytes === 0) {
        await handle.close().catch(() => {})
        handle = null
        throw new CorruptPartError(`Could not download ${url}: empty package archive`)
      }
      if (total !== null && bytes > total) {
        await handle.close().catch(() => {})
        handle = null
        throw new CorruptPartError(
          `Corrupted download from ${url}: received ${bytes} bytes exceeding declared ${total}`,
        )
      }

      const activeHandle = handle
      handle = null
      let diskBytes: number
      try {
        diskBytes = await finalizePartHandle(activeHandle)
      } catch (error) {
        if (attemptAbort.signal.aborted) throw attemptAbort.signal.reason
        throw new CorruptPartError(
          `Could not finalize downloaded file for ${url}: ${errorMessage(error)}`,
        )
      }

      if (diskBytes !== bytes) {
        throw new CorruptPartError(
          `Persisted download size mismatch for ${url}: expected ${bytes} bytes on disk, found ${diskBytes}`,
        )
      }

      if (total !== null && bytes < total) {
        // Partial stream ended early: keep `.part` + metadata so retry or backup source can resume.
        await writePartMeta(metaPath, { ...activeMeta, updatedAt: now() }).catch(() => {})
        throw new PackageDownloadError(
          `Incomplete download from ${url}: received ${bytes} of ${total} bytes`,
        )
      }

      // Always hash the persisted `.part` file on disk rather than in-memory stream chunks so
      // short writes, silent truncations, or storage corruption cannot bypass SHA-256 verification.
      let actualSha256: string
      try {
        actualSha256 = await hashFile(partPath, 'sha256', 'hex')
      } catch (error) {
        if (error instanceof UnsafeResumePathError) throw error
        throw new CorruptPartError(
          `Could not verify downloaded file for ${url}: ${errorMessage(error)}`,
        )
      }
      if (actualSha256 !== expectedSha256) {
        await removePartEntry(partPath, metaPath)
        if (resumedFrom > 0 && !forceFullRestart) {
          onLog?.(
            `Checksum mismatch after resuming ${fileName} on ${source}; discarding .part and restarting from byte 0`,
          )
          forceFullRestart = true
          continue
        }
        throw new CorruptPartError(
          `Checksum mismatch for ${url}: expected ${expectedSha256}, got ${actualSha256}`,
        )
      }

      onProgress?.({ received: bytes, total: total ?? bytes, percent: 100, source })
      return { bytes, sha256: actualSha256 }
    } catch (error) {
      if (reader) {
        await reader.cancel().catch(() => {})
      }
      if (handle) {
        await handle.close().catch(() => {})
        handle = null
      }
      if (!(error instanceof UnsafeResumePathError)) {
        if (error instanceof CorruptPartError) {
          await removePartEntry(partPath, metaPath).catch(() => {})
        } else if (wroteBytes > 0 && activeMeta) {
          await writePartMeta(metaPath, { ...activeMeta, updatedAt: now() }).catch(() => {})
        } else if (touchedPart && wroteBytes === 0) {
          await removePartEntry(partPath, metaPath).catch(() => {})
        }
      }
      if (externalSignal?.aborted) throw externalSignal.reason
      if (attemptAbort.signal.aborted && attemptAbort.signal.reason instanceof Error) {
        throw attemptAbort.signal.reason
      }
      if (
        error instanceof UnsafeResumePathError ||
        error instanceof SlowSourceError ||
        error instanceof PackageDownloadError
      ) {
        throw error
      }
      const failure = failureWords(error, url, answer)
      if (!failure.network) {
        throw new PackageDownloadError(`Could not download ${url}: ${failure.log}`)
      }
      onLog?.(failureDetail(error))
      throw new PackageDownloadError(`Could not download from ${hostOf(url)}: ${failure.log}`)
    } finally {
      clearTimers()
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort)
      if (handle) {
        await handle.close().catch(() => {})
      }
    }
  }

  throw new PackageDownloadError(`Could not download ${url}`)
}

/**
 * Downloads a verified daemon package archive across prioritized sources with HTTP Range resume:
 * - Reuses incomplete `.part` files keyed by `(version, fileName, expectedSha256)` across retries
 *   and source switches while cleaning up expired or cross-version `.part` leftovers;
 * - Falls back automatically to a clean byte-0 download on `200`, `416`, `Content-Range` mismatch,
 *   or checksum mismatch on a resumed partial file;
 * - Moves the verified archive atomically into an exclusive staging directory only after full
 *   SHA-256 verification succeeds.
 */
export async function downloadVerifiedPackage(
  options: DownloadPackageOptions,
): Promise<DownloadedPackage> {
  const expectedSha256 = options.expectedSha256.trim().toLowerCase()
  if (!SHA256_HEX_RE.test(expectedSha256)) {
    throw new PackageDownloadError(`Invalid SHA-256 checksum for ${options.fileName}`)
  }
  const sources = uniqueSources(options.sources)
  if (sources.length === 0) {
    throw new PackageDownloadError('No download sources configured for daemon package')
  }
  if (options.signal?.aborted) {
    throw options.signal.reason
  }

  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
  const stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS
  const slowSourceWindowMs = options.slowSourceWindowMs ?? DEFAULT_SLOW_SOURCE_WINDOW_MS
  const minBytesPerSecond = options.minBytesPerSecond ?? DEFAULT_MIN_BYTES_PER_SECOND
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_PACKAGE_BYTES
  const now = options.now ?? (() => Date.now())
  const tmpRoot = options.tmpDir ?? os.tmpdir()
  const resolvedResume = await resolvePrivateResumeDir({
    tmpRoot,
    explicitTmpDir: options.tmpDir,
    explicitResumeDir: options.resumeDir,
    onLog: options.onLog,
  })
  const resumeDir = resolvedResume.dir

  try {
    const prepared = await prepareResumePart(resumeDir, {
      version: options.version,
      fileName: options.fileName,
      expectedHash: expectedSha256,
      hashAlgorithm: 'sha256',
      hashEncoding: 'hex',
      maxBytes,
      now: now(),
      ttlMs: options.partTtlMs ?? DEFAULT_PART_TTL_MS,
    })

    if (prepared.alreadyVerified) {
      const stageDir = await mkdtemp(path.join(tmpRoot, STAGE_DIR_PREFIX))
      const finalPath = path.join(stageDir, options.fileName)
      try {
        await moveFile(prepared.partPath, finalPath)
        await rm(prepared.metaPath, { force: true }).catch(() => {})
        const source = sources[0]!
        options.onProgress?.({
          received: prepared.offset,
          total: prepared.offset,
          percent: 100,
          source,
        })
        return {
          stageDir,
          filePath: finalPath,
          source,
          bytes: prepared.offset,
          sha256: expectedSha256,
        }
      } catch (error) {
        await rm(stageDir, { recursive: true, force: true }).catch(() => {})
        throw error
      }
    }

    const queue: { source: string; allowSlowFallback: boolean }[] = sources.map((source) => ({
      source,
      allowSlowFallback: true,
    }))
    const slowFallbacks: { source: string; allowSlowFallback: boolean }[] = []
    const failures: string[] = []

    let index = 0
    while (index < queue.length) {
      if (options.signal?.aborted) throw options.signal.reason
      const current = queue[index]!
      const remainingFastSources = queue.length - 1 - index
      const enforceSlowThreshold = current.allowSlowFallback && remainingFastSources > 0
      const url = packageUrl(current.source, options.version, options.fileName)

      try {
        const result = await downloadFromSingleSource({
          source: current.source,
          url,
          version: options.version,
          fileName: options.fileName,
          partPath: prepared.partPath,
          metaPath: prepared.metaPath,
          expectedSha256,
          userAgent: options.userAgent,
          fetch: options.fetch,
          signal: options.signal,
          connectTimeoutMs,
          stallTimeoutMs,
          slowSourceWindowMs,
          minBytesPerSecond,
          enforceSlowThreshold,
          maxBytes,
          onProgress: options.onProgress,
          onLog: options.onLog,
          now,
          wrapPartHandle: options.wrapPartHandle,
        })

        const stageDir = await mkdtemp(path.join(tmpRoot, STAGE_DIR_PREFIX))
        const finalPath = path.join(stageDir, options.fileName)
        try {
          await moveFile(prepared.partPath, finalPath)
          await rm(prepared.metaPath, { force: true }).catch(() => {})
        } catch (moveError) {
          await rm(stageDir, { recursive: true, force: true }).catch(() => {})
          throw moveError
        }
        return {
          stageDir,
          filePath: finalPath,
          source: current.source,
          bytes: result.bytes,
          sha256: result.sha256,
        }
      } catch (error) {
        if (options.signal?.aborted) throw options.signal.reason
        if (error instanceof UnsafeResumePathError) throw error
        const detail = errorMessage(error)
        failures.push(detail.replace(/\.$/, ''))
        if (error instanceof SlowSourceError) {
          slowFallbacks.push({ source: current.source, allowSlowFallback: false })
        }
        const nextSource = queue[index + 1]?.source
        if (nextSource) {
          options.onLog?.(`${detail}; switching to ${nextSource}`)
        } else if (slowFallbacks.length > 0) {
          // Retry previously skipped slow sources without speed limits when all fast sources fail.
          const fallback = slowFallbacks.shift()!
          queue.push(fallback)
          options.onLog?.(`${detail}; retrying slow source ${fallback.source} without speed limit`)
        }
      }
      index++
    }

    throw new PackageDownloadError(
      `Could not download ${options.fileName} for ${options.version}: ${failures.join('; ')}`,
    )
  } finally {
    if (resolvedResume.ephemeral) {
      await rm(resumeDir, { recursive: true, force: true }).catch(() => {})
    } else if (resolvedResume.lockKey) {
      const key = resolvedResume.lockKey
      if (releaseResumeDirUser(key) === 0) {
        // Only remove an empty resumeDir once no other in-process download uses it.
        const cleanup = rmdir(resumeDir)
          .catch(() => {})
          .finally(() => {
            if (pendingResumeDirCleanup.get(key) === cleanup) {
              pendingResumeDirCleanup.delete(key)
            }
          })
        pendingResumeDirCleanup.set(key, cleanup)
        await cleanup
      }
    }
  }
}
