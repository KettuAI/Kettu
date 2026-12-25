// Data Lane `core:file-transfer` bidirectional streaming service:
// - `pull-file`: stream any host file (project-relative or absolute) with optional offset/length
//   and trailing SHA-256 verification frame; no extension whitelist or size limit.
// - `pull-archive`: stream one or more files/directories as a standard ZIP archive with zero
//   temporary disk copies and immediate cancellation on StreamCancel.
// - `push-file`: stream any file from a paired device directly into either the host's inbox or an
//   explicit target directory on the host using `.part` atomic writes and optional resume offset.

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import {
  link,
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  rm,
  stat,
  type FileHandle,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isDirectoryReadError } from '@shared/files'
import { PortRequestError, type PortError } from '@shared/port-rpc'
import type { LaneTarget } from '@shared/remote/data-lane'
import {
  formatCollisionFilename,
  INBOX_SEND_TIMEOUT_MS,
  sanitizeInboxFilename,
} from '@shared/remote/inbox'
import type { MuxStream } from '@shared/remote/stream-mux'
import { DEFAULT_INBOX_DIR_NAME, type RemoteInboxSettings } from '@shared/settings'
import { wholeJson } from '@shared/whole-text'
import type { LogFn } from '../agent-host/storage'
import type { DataLaneRouter, IncomingLaneRequest, OpenDataStreamOptions } from './data-lane'
import { askToReceive, type RequestInboxConfirmation } from './inbox'
import {
  ZipArchiveError,
  buildZipInputTargets,
  collectZipEntries,
  isZipLimitError,
  isZipPermissionError,
  streamZipEntries,
  type ArchiveTargetSource,
  type ResolvedZipEntry,
} from './zip-stream'

const CHUNK_BYTES = 64 * 1024
const MAX_CONTROL_FRAME_BYTES = 16 * 1024
const MAX_ARCHIVE_PATHS = 200
const MAX_COLLISION_ATTEMPTS = 10_000
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0
const UPLOAD_FILE_MODE = 0o600
const UPLOAD_RM_RETRY_OPTIONS = { force: true, maxRetries: 3, retryDelay: 50 } as const
const HARDLINK_UNSUPPORTED_CODES = new Set(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV'])
const HARDLINK_FALLBACK_CODES = new Set([
  'EPERM',
  'EACCES',
  'EXDEV',
  'ENOTSUP',
  'EOPNOTSUPP',
  'ENOSYS',
  'EINVAL',
  'EMLINK',
])
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

export type FileTransferOpenStreamFn = (
  hostId: string,
  target: LaneTarget,
  meta?: Record<string, unknown>,
  options?: OpenDataStreamOptions,
) => Promise<MuxStream>

export type FileTransferMeta =
  | {
      op: 'pull-file'
      path: string
      projectPath?: string
      offset?: number
      length?: number
    }
  | {
      op: 'pull-archive'
      format?: 'zip'
      paths: string[]
      projectPath?: string
      archiveName?: string
    }
  | {
      op: 'push-file'
      transferId?: string
      filename: string
      sizeBytes: number
      sha256?: string
      targetDir?: string
      projectPath?: string
      overwrite?: 'rename' | 'replace'
    }

export interface PullFileAck {
  ok: true
  filename: string
  sizeBytes: number
  offset: number
  length: number
  mtimeMs: number
}

export interface PullArchiveAck {
  ok: true
  archiveName: string
  entryCount: number
}

export interface PushFileAck {
  ok: true
  resumeOffset: number
}

export interface PushFileDone {
  done: true
  savedPath: string
  savedName: string
  bytesWritten: number
  sha256: string
}

export interface TransferErrorFrame {
  ok?: false
  done?: false
  error: string
  message?: string
}

export interface TransferWriteHandle {
  write(
    buffer: Uint8Array,
    offset?: number,
    length?: number,
    position?: number | null,
  ): Promise<{ bytesWritten: number }>
  sync(): Promise<void>
  stat(): Promise<{ size: number }>
  close(): Promise<void>
}

export interface UploadFinalizeFs {
  link: typeof link
  lstat: typeof lstat
  open: typeof open
  rename: typeof rename
  rm: typeof rm
}

const DEFAULT_UPLOAD_FINALIZE_FS: UploadFinalizeFs = {
  link,
  lstat,
  open,
  rename,
  rm,
}

export interface HostFileTransferServiceOptions {
  getInboxConfig: () => RemoteInboxSettings
  defaultInboxDir?: () => string
  /**
   * Asks the user about an upload into the inbox while `requireConfirm` is on; without it such an
   * upload is declined.
   */
  requestConfirmation?: RequestInboxConfirmation
  /** How long the user has to answer; no answer in time declines the upload. */
  confirmTimeoutMs?: number
  log?: LogFn
  /** Wraps the temporary `.part` FileHandle opened for incoming uploads, for tests. */
  wrapPartHandle?: (handle: FileHandle, partPath: string) => TransferWriteHandle
  /** Overrides filesystem operations used when finalizing uploaded files, for tests. */
  finalizeFs?: Partial<UploadFinalizeFs>
}

const defaultInboxDir = (): string => path.join(os.homedir(), 'Downloads', DEFAULT_INBOX_DIR_NAME)

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** Whether two existing folders are one, also through links, mounts and other spellings. */
async function isSameFolder(a: string, b: string): Promise<boolean> {
  try {
    if ((await realpath(a)) === (await realpath(b))) return true
    const [first, second] = await Promise.all([
      stat(a, { bigint: true }),
      stat(b, { bigint: true }),
    ])
    return first.ino !== 0n && first.ino === second.ino && first.dev === second.dev
  } catch {
    return false
  }
}

function encodeNdjson(frame: unknown): Uint8Array<ArrayBuffer> {
  return textEncoder.encode(`${wholeJson(JSON.stringify(frame))}\n`)
}

function expandAbsoluteOrHomeHostPath(targetPath: string): string | null {
  if (!targetPath || targetPath.includes('\0')) return null
  const expanded =
    targetPath === '~'
      ? os.homedir()
      : targetPath.startsWith('~/') || targetPath.startsWith('~\\')
        ? path.join(os.homedir(), targetPath.slice(2))
        : targetPath
  return path.isAbsolute(expanded) ? path.normalize(expanded) : null
}

function hasUsableProjectPath(projectPath?: string): projectPath is string {
  return (
    typeof projectPath === 'string' &&
    projectPath.length > 0 &&
    !projectPath.includes('\0') &&
    projectPath.trim() !== ''
  )
}

export function resolveHostPath(targetPath: string, projectPath?: string): string | null {
  if (!targetPath || targetPath.includes('\0')) return null
  const absolute = expandAbsoluteOrHomeHostPath(targetPath)
  if (absolute !== null) return absolute
  if (hasUsableProjectPath(projectPath)) {
    const root = path.resolve(projectPath)
    const resolved = path.resolve(root, targetPath)
    const rel = path.relative(root, resolved)
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return null
    }
    return resolved
  }
  return null
}

/**
 * When `rawPath` is relative to `projectPath`, verifies that its canonical realpath remains inside
 * `realpath(projectPath)` so symlinks cannot escape project or Bot-granted roots during downloads.
 */
export async function verifyProjectScopedRealPath(
  resolved: string,
  rawPath: string,
  projectPath?: string,
): Promise<{ ok: true; fsPath: string } | { ok: false; reason: 'not_found' | 'outside' }> {
  if (!hasUsableProjectPath(projectPath)) return { ok: true, fsPath: resolved }
  if (expandAbsoluteOrHomeHostPath(rawPath) !== null) {
    return { ok: true, fsPath: resolved }
  }
  let canonicalRoot: string
  let canonicalTarget: string
  try {
    canonicalRoot = await realpath(path.resolve(projectPath))
    canonicalTarget = await realpath(resolved)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: false, reason: 'not_found' }
    return { ok: false, reason: 'outside' }
  }
  const win = process.platform === 'win32'
  const rootKey = win ? canonicalRoot.toLowerCase() : canonicalRoot
  const targetKey = win ? canonicalTarget.toLowerCase() : canonicalTarget
  const prefix = rootKey.endsWith(path.sep) ? rootKey : `${rootKey}${path.sep}`
  if (targetKey !== rootKey && !targetKey.startsWith(prefix)) {
    return { ok: false, reason: 'outside' }
  }
  return { ok: true, fsPath: canonicalTarget }
}

/**
 * Builds a short, fixed-length temporary `.part` path in the same directory as `destPath` so long
 * target filenames (e.g. 205–255 chars) never exceed filesystem path component limits.
 */
export function downloadPartPathFor(destPath: string): string {
  return path.join(path.dirname(destPath), `.kettu-dl-${randomBytes(8).toString('hex')}.part`)
}

export function defaultArchiveFilename(paths: readonly string[]): string {
  if (paths.length === 1) {
    const base = path.basename(paths[0]!.replace(/[\\/]+$/, ''))
    const safe = sanitizeInboxFilename(base || 'archive')
    if (safe) return `${safe}.zip`
  }
  return 'kettu-archive.zip'
}

export class HostFileTransferService {
  private readonly getDefaultInboxDir: () => string
  private readonly finalizeFs: UploadFinalizeFs
  private readonly finalizeLocks = new Map<string, Promise<void>>()

  constructor(private readonly options: HostFileTransferServiceOptions) {
    this.getDefaultInboxDir = options.defaultInboxDir ?? defaultInboxDir
    this.finalizeFs = { ...DEFAULT_UPLOAD_FINALIZE_FS, ...options.finalizeFs }
  }

  register(router: DataLaneRouter): () => void {
    return router.registerCore('file-transfer', (req) => this.handleIncoming(req))
  }

  private async handleIncoming(request: IncomingLaneRequest): Promise<void> {
    const meta = request.meta
    if (!isPlainObject(meta) || typeof meta.op !== 'string') {
      request.reject({ code: 'invalid_params', message: 'file-transfer meta.op is required' })
      return
    }
    switch (meta.op) {
      case 'pull-file':
        await this.handlePullFile(request, meta)
        return
      case 'pull-archive':
        await this.handlePullArchive(request, meta)
        return
      case 'push-file':
        await this.handlePushFile(request, meta)
        return
      default:
        request.reject({
          code: 'invalid_params',
          message: `Unsupported file-transfer op: ${meta.op}`,
        })
    }
  }

  private async handlePullFile(
    request: IncomingLaneRequest,
    meta: Record<string, unknown>,
  ): Promise<void> {
    const rawPath = typeof meta.path === 'string' ? meta.path : ''
    const projectPath = typeof meta.projectPath === 'string' ? meta.projectPath : undefined
    const resolved = resolveHostPath(rawPath, projectPath)
    if (!resolved) {
      request.reject({ code: 'invalid_params', message: 'Invalid file path' })
      return
    }
    const scoped = await verifyProjectScopedRealPath(resolved, rawPath, projectPath)
    if (!scoped.ok) {
      request.reject(
        scoped.reason === 'not_found'
          ? { code: 'not_found', message: 'File not found' }
          : { code: 'invalid_params', message: 'File path escapes project root' },
      )
      return
    }
    const targetPath = scoped.fsPath
    const offset =
      typeof meta.offset === 'number' && Number.isSafeInteger(meta.offset) && meta.offset >= 0
        ? meta.offset
        : 0
    const requestedLen =
      typeof meta.length === 'number' && Number.isSafeInteger(meta.length) && meta.length >= 0
        ? meta.length
        : undefined

    let info
    try {
      info = await stat(targetPath)
    } catch {
      request.reject({ code: 'not_found', message: 'File not found' })
      return
    }
    if (info.isDirectory()) {
      request.reject({
        code: 'invalid_params',
        message: 'Target path is a directory',
        data: { reason: 'is_directory' },
      })
      return
    }
    if (!info.isFile()) {
      request.reject({ code: 'invalid_params', message: 'Target path is not a regular file' })
      return
    }
    if (offset > info.size) {
      request.reject({ code: 'invalid_params', message: 'offset exceeds file size' })
      return
    }
    const length = Math.min(requestedLen ?? info.size - offset, info.size - offset)

    let handle: FileHandle
    try {
      handle = await open(targetPath, 'r')
    } catch {
      request.reject({ code: 'forbidden', message: 'Unable to open file for reading' })
      return
    }

    const stream = request.accept()
    let cancelled = false
    stream.onClose(() => {
      cancelled = true
    })

    try {
      const ack: PullFileAck = {
        ok: true,
        filename: path.basename(resolved),
        sizeBytes: info.size,
        offset,
        length,
        mtimeMs: info.mtimeMs,
      }
      await stream.write(encodeNdjson(ack))

      const buf = Buffer.allocUnsafe(CHUNK_BYTES)
      let remaining = length
      let pos = offset
      while (remaining > 0 && !cancelled && !stream.closed) {
        const toRead = Math.min(CHUNK_BYTES, remaining)
        const { bytesRead } = await handle.read(buf, 0, toRead, pos)
        if (cancelled || stream.closed) break
        if (bytesRead === 0) {
          throw new Error(
            `File ended early while reading (sent ${length - remaining} of ${length} bytes)`,
          )
        }
        const chunk = new Uint8Array(bytesRead)
        chunk.set(buf.subarray(0, bytesRead))
        await stream.write(chunk)
        pos += bytesRead
        remaining -= bytesRead
      }
      if (!cancelled && !stream.closed) {
        if (remaining !== 0) {
          throw new Error(
            `File ended early while reading (sent ${length - remaining} of ${length} bytes)`,
          )
        }
        await stream.end()
      }
    } catch (error) {
      if (!stream.closed) {
        void stream.cancel({
          code: 'internal',
          message: error instanceof Error ? error.message : 'File read failed',
        })
      }
    } finally {
      await handle.close().catch(() => {})
    }
  }

  private async handlePullArchive(
    request: IncomingLaneRequest,
    meta: Record<string, unknown>,
  ): Promise<void> {
    if (
      !Array.isArray(meta.paths) ||
      meta.paths.length === 0 ||
      meta.paths.length > MAX_ARCHIVE_PATHS
    ) {
      request.reject({ code: 'invalid_params', message: 'paths must be a non-empty array' })
      return
    }
    const projectPath = typeof meta.projectPath === 'string' ? meta.projectPath : undefined
    const targetSources: ArchiveTargetSource[] = []
    for (const raw of meta.paths) {
      if (typeof raw !== 'string') {
        request.reject({ code: 'invalid_params', message: 'Every path must be a string' })
        return
      }
      const resolved = resolveHostPath(raw, projectPath)
      if (!resolved) {
        request.reject({ code: 'invalid_params', message: `Invalid path: ${raw}` })
        return
      }
      const scoped = await verifyProjectScopedRealPath(resolved, raw, projectPath)
      if (!scoped.ok) {
        if (scoped.reason === 'outside') {
          request.reject({ code: 'invalid_params', message: `Path escapes project root: ${raw}` })
          return
        }
        continue
      }
      targetSources.push({ fsPath: scoped.fsPath, resolvedPath: resolved })
    }
    const targets = buildZipInputTargets(targetSources)

    const abort = new AbortController()
    let entries: ResolvedZipEntry[]
    try {
      entries = await collectZipEntries(targets, abort.signal)
    } catch (error) {
      if (error instanceof ZipArchiveError) {
        request.reject({
          code: isZipPermissionError(error)
            ? 'forbidden'
            : isZipLimitError(error)
              ? 'invalid_params'
              : 'internal',
          message: error.message,
          data: { archivePath: error.archivePath, errno: error.code },
        })
      } else {
        request.reject({
          code: isZipPermissionError(error) ? 'forbidden' : 'internal',
          message:
            error instanceof Error && error.message
              ? error.message
              : 'Unable to read files for archive',
        })
      }
      return
    }
    if (entries.length === 0) {
      request.reject({ code: 'not_found', message: 'No readable files found for archive' })
      return
    }

    const rawName =
      typeof meta.archiveName === 'string' ? sanitizeInboxFilename(meta.archiveName) : null
    const archiveName = rawName
      ? rawName.toLowerCase().endsWith('.zip')
        ? rawName
        : `${rawName}.zip`
      : defaultArchiveFilename(targets.map((t) => t.fsPath))

    const stream = request.accept()
    stream.onClose(() => abort.abort())

    try {
      const ack: PullArchiveAck = {
        ok: true,
        archiveName,
        entryCount: entries.length,
      }
      await stream.write(encodeNdjson(ack))
      for await (const chunk of streamZipEntries(entries, abort.signal)) {
        if (abort.signal.aborted || stream.closed) break
        await stream.write(chunk)
      }
      if (!abort.signal.aborted && !stream.closed) {
        await stream.end()
      }
    } catch (error) {
      if (!stream.closed) {
        const portError: PortError =
          error instanceof ZipArchiveError
            ? {
                code: isZipPermissionError(error)
                  ? 'forbidden'
                  : isZipLimitError(error)
                    ? 'invalid_params'
                    : 'internal',
                message: error.message,
                data: { archivePath: error.archivePath, errno: error.code },
              }
            : {
                code: isZipPermissionError(error) ? 'forbidden' : 'internal',
                message: error instanceof Error ? error.message : 'Archive stream failed',
              }
        void stream.cancel(portError)
      }
    }
  }

  private async handlePushFile(
    request: IncomingLaneRequest,
    meta: Record<string, unknown>,
  ): Promise<void> {
    const rawName = typeof meta.filename === 'string' ? sanitizeInboxFilename(meta.filename) : null
    if (!rawName) {
      request.reject({ code: 'invalid_params', message: 'Invalid filename' })
      return
    }
    const sizeBytes =
      typeof meta.sizeBytes === 'number' &&
      Number.isSafeInteger(meta.sizeBytes) &&
      meta.sizeBytes >= 0
        ? meta.sizeBytes
        : -1
    if (sizeBytes < 0) {
      request.reject({ code: 'invalid_params', message: 'Invalid sizeBytes' })
      return
    }
    const expectedSha256 =
      typeof meta.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(meta.sha256)
        ? meta.sha256.toLowerCase()
        : null
    const overwrite = meta.overwrite === 'replace' ? 'replace' : 'rename'
    const transferId =
      typeof meta.transferId === 'string' && /^[a-zA-Z0-9_-]{8,64}$/.test(meta.transferId)
        ? meta.transferId
        : randomUUID()

    const inboxConfig = this.options.getInboxConfig()
    const inboxRoot = inboxConfig.dir?.trim() || this.getDefaultInboxDir()
    let targetRoot: string
    const projectPath = typeof meta.projectPath === 'string' ? meta.projectPath : undefined
    if (typeof meta.targetDir === 'string' && meta.targetDir.length > 0) {
      const resolved = resolveHostPath(meta.targetDir, projectPath)
      if (!resolved) {
        request.reject({ code: 'invalid_params', message: 'Invalid targetDir' })
        return
      }
      targetRoot = resolved
    } else if (hasUsableProjectPath(projectPath)) {
      targetRoot = path.resolve(projectPath)
    } else {
      targetRoot = inboxRoot
    }

    try {
      await mkdir(targetRoot, { recursive: true })
      targetRoot = await realpath(targetRoot)
    } catch {
      request.reject({ code: 'forbidden', message: 'Unable to prepare target directory' })
      return
    }

    const partPath = path.join(targetRoot, `.kettu-upload-${transferId}-${randomUUID()}.part`)
    const askFirst = inboxConfig.requireConfirm && (await isSameFolder(targetRoot, inboxRoot))
    const stream = request.accept()
    if (askFirst) {
      const { requestConfirmation, confirmTimeoutMs } = this.options
      const answer = requestConfirmation
        ? await askToReceive(
            requestConfirmation,
            { transferId, filename: rawName, sizeBytes, sha256: expectedSha256 ?? '' },
            request.device,
            stream,
            confirmTimeoutMs ?? INBOX_SEND_TIMEOUT_MS,
          )
        : 'declined'
      if (answer === 'cancelled') return
      if (answer === 'declined') {
        try {
          await stream.write(
            encodeNdjson({
              ok: false,
              error: 'declined',
              message: requestConfirmation
                ? 'Inbox transfer declined or timed out'
                : 'Host requires confirmation for inbox transfers',
            } satisfies TransferErrorFrame),
          )
          await stream.end()
        } catch {
          if (!stream.closed) void stream.cancel().catch(() => {})
        }
        return
      }
    }
    let handle: TransferWriteHandle | null = null
    const hasher = createHash('sha256')
    let bytesReceived = 0
    let bytesWritten = 0
    let writeError: { code: 'size_overflow' | 'disk_full' | 'io_error'; message: string } | null =
      null
    let aborted = false
    let remoteEnded = false
    let writeChain: Promise<void> = Promise.resolve()

    const closeHandle = async (): Promise<void> => {
      const active = handle
      handle = null
      await active?.close().catch(() => {})
    }

    try {
      handle = await openPartHandle(
        partPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW,
        UPLOAD_FILE_MODE,
        this.options.wrapPartHandle,
      )

      let resolveStreamDone!: () => void
      const streamDone = new Promise<void>((resolve) => {
        resolveStreamDone = resolve
      })

      // Bind data and lifecycle listeners before sending the ack to avoid racing the first chunk.
      stream.onData((chunk) => {
        if (writeError || aborted || chunk.byteLength === 0) return
        bytesReceived += chunk.byteLength
        if (bytesReceived > sizeBytes) {
          writeError = {
            code: 'size_overflow',
            message: 'Received more bytes than declared sizeBytes',
          }
          resolveStreamDone()
          return
        }
        const copy = chunk.slice()
        writeChain = writeChain.then(async () => {
          if (writeError || aborted || !handle) return
          try {
            const written = await writeAll(handle, copy, bytesWritten)
            hasher.update(copy)
            bytesWritten += written
            stream.consume(copy.byteLength)
          } catch (err) {
            const errno = (err as NodeJS.ErrnoException | null)?.code
            writeError = {
              code: errno === 'ENOSPC' ? 'disk_full' : 'io_error',
              message: err instanceof Error ? err.message : String(err),
            }
            resolveStreamDone()
          }
        })
      })
      stream.onEnd(() => {
        remoteEnded = true
        resolveStreamDone()
      })
      stream.onClose((err) => {
        if (err || !remoteEnded) aborted = true
        resolveStreamDone()
      })

      await stream.write(encodeNdjson({ ok: true, resumeOffset: 0 } satisfies PushFileAck))

      await streamDone
      await writeChain

      if (writeError) {
        const failedWrite: { code: 'size_overflow' | 'disk_full' | 'io_error'; message: string } =
          writeError
        await closeHandle()
        await rm(partPath, { force: true }).catch(() => {})
        if (!stream.closed && !stream.localEnded) {
          try {
            await stream.write(
              encodeNdjson({
                done: false,
                error: failedWrite.code,
                message: failedWrite.message,
              }),
            )
            await stream.end()
          } catch {
            // Fall through to cancel below if the stream cannot deliver the error frame.
          }
        }
        if (!stream.closed) {
          await stream
            .cancel({
              code: failedWrite.code === 'size_overflow' ? 'invalid_params' : 'internal',
              message: failedWrite.message,
            })
            .catch(() => {})
        }
        return
      }
      if (aborted) {
        await closeHandle()
        await rm(partPath, { force: true }).catch(() => {})
        return
      }
      if (bytesWritten !== sizeBytes) {
        await closeHandle()
        await rm(partPath, { force: true }).catch(() => {})
        await stream.write(
          encodeNdjson({ done: false, error: 'size_mismatch', message: 'Incomplete file upload' }),
        )
        await stream.end()
        return
      }
      const actualSha = hasher.digest('hex')
      if (expectedSha256 && actualSha !== expectedSha256) {
        await closeHandle()
        await rm(partPath, { force: true }).catch(() => {})
        await stream.write(
          encodeNdjson({ done: false, error: 'checksum_mismatch', message: 'SHA-256 mismatch' }),
        )
        await stream.end()
        return
      }

      try {
        const activeHandle = handle
        handle = null
        await finalizePartHandle(activeHandle, sizeBytes)
      } catch (err) {
        await rm(partPath, { force: true }).catch(() => {})
        await stream.write(
          encodeNdjson({
            done: false,
            error: 'io_error',
            message: err instanceof Error ? err.message : 'Failed to persist uploaded file',
          }),
        )
        await stream.end()
        return
      }

      let final: { savedName: string; savedPath: string }
      try {
        final = await this.finalizeUpload(partPath, targetRoot, rawName, overwrite)
      } catch (err) {
        await rm(partPath, UPLOAD_RM_RETRY_OPTIONS).catch(() => {})
        await stream.write(
          encodeNdjson({
            done: false,
            error: 'io_error',
            message: err instanceof Error ? err.message : 'Failed to finalize uploaded file',
          }),
        )
        await stream.end()
        return
      }
      await stream.write(
        encodeNdjson({
          done: true,
          savedPath: final.savedPath,
          savedName: final.savedName,
          bytesWritten,
          sha256: actualSha,
        } satisfies PushFileDone),
      )
      await stream.end()
    } catch (error) {
      await closeHandle()
      await rm(partPath, { force: true }).catch(() => {})
      if (!stream.closed) {
        void stream.cancel({
          code: 'internal',
          message: error instanceof Error ? error.message : 'Upload failed',
        })
      }
    }
  }

  private async withDirectoryFinalizeLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
    const key =
      process.platform === 'win32' || process.platform === 'darwin' ? root.toLowerCase() : root
    const prev = this.finalizeLocks.get(key) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.then(() => gate)
    this.finalizeLocks.set(key, tail)
    await prev
    try {
      return await fn()
    } finally {
      release()
      if (this.finalizeLocks.get(key) === tail) {
        this.finalizeLocks.delete(key)
      }
    }
  }

  private async finalizeUpload(
    partPath: string,
    root: string,
    safeName: string,
    overwrite: 'rename' | 'replace',
  ): Promise<{ savedName: string; savedPath: string }> {
    return this.withDirectoryFinalizeLock(root, async () => {
      if (overwrite === 'replace') {
        const dest = path.join(root, safeName)
        if (path.dirname(dest) !== root || path.basename(dest) !== safeName) {
          throw new Error('Resolved destination path escaped target directory')
        }
        await this.finalizeFs.rename(partPath, dest)
        return { savedName: safeName, savedPath: dest }
      }
      return commitUploadWithoutOverwrite(partPath, root, safeName, this.finalizeFs)
    })
  }
}

async function commitUploadWithoutOverwrite(
  partPath: string,
  root: string,
  safeName: string,
  fsOps: UploadFinalizeFs,
): Promise<{ savedName: string; savedPath: string }> {
  let hardLinkUnsupported = false
  for (let i = 0; i < MAX_COLLISION_ATTEMPTS; i++) {
    const candidate = formatCollisionFilename(safeName, i)
    const dest = path.join(root, candidate)
    if (path.dirname(dest) !== root || path.basename(dest) !== candidate) {
      throw new Error('Resolved destination path escaped target directory')
    }

    if (!hardLinkUnsupported) {
      try {
        await fsOps.link(partPath, dest)
        await fsOps.rm(partPath, UPLOAD_RM_RETRY_OPTIONS).catch(() => {})
        return { savedName: candidate, savedPath: dest }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code === 'EEXIST' || code === 'EISDIR') {
          continue
        }
        if (!code || !HARDLINK_FALLBACK_CODES.has(code)) {
          throw error
        }
        if (HARDLINK_UNSUPPORTED_CODES.has(code)) {
          hardLinkUnsupported = true
        }
      }
    }

    // Fallback when hard links are unsupported (e.g. FAT32/exFAT/SMB) or blocked by a directory
    // collision: atomically reserve an exclusive placeholder so rename never clobbers an existing
    // file, directory, or symlink.
    let placeholder: FileHandle
    try {
      placeholder = await fsOps.open(
        dest,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW,
        UPLOAD_FILE_MODE,
      )
    } catch (openErr) {
      const openCode = (openErr as NodeJS.ErrnoException | undefined)?.code
      if (openCode === 'EEXIST' || openCode === 'EISDIR') {
        continue
      }
      if (openCode === 'EPERM' || openCode === 'EACCES') {
        const existing = await fsOps.lstat(dest).catch(() => null)
        if (existing) continue
      }
      throw openErr
    }
    try {
      await placeholder.close()
    } catch (closeErr) {
      await fsOps.rm(dest, UPLOAD_RM_RETRY_OPTIONS).catch(() => {})
      throw closeErr
    }
    try {
      await fsOps.rename(partPath, dest)
      return { savedName: candidate, savedPath: dest }
    } catch (renameErr) {
      await fsOps.rm(dest, UPLOAD_RM_RETRY_OPTIONS).catch(() => {})
      throw renameErr
    }
  }
  throw new Error('Too many filename collisions in target directory')
}

function transferCancelledError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason
  return new PortRequestError({ code: 'unavailable', message: 'Cancelled by user' })
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw transferCancelledError(signal)
}

/** Writes all bytes of `data`, looping across short writes and failing on zero progress or invalid counts. */
export async function writeAll(
  handle: Pick<TransferWriteHandle, 'write'>,
  data: Uint8Array,
  startOffset?: number,
  signal?: AbortSignal,
): Promise<number> {
  if (startOffset !== undefined && (!Number.isSafeInteger(startOffset) || startOffset < 0)) {
    throw new RangeError(`Invalid write start offset: ${startOffset}`)
  }
  let written = 0
  while (written < data.byteLength) {
    throwIfAborted(signal)
    const remaining = data.byteLength - written
    const slice = written === 0 ? data : data.subarray(written)
    const result =
      startOffset !== undefined
        ? await handle.write(slice, 0, remaining, startOffset + written)
        : await handle.write(slice, 0, remaining)
    const bytesWritten = result?.bytesWritten
    if (!Number.isInteger(bytesWritten) || bytesWritten <= 0 || bytesWritten > remaining) {
      throw new Error(
        bytesWritten === 0
          ? `Short write made no progress (${written} of ${data.byteLength} bytes written)`
          : `Invalid bytesWritten (${bytesWritten}) while writing ${remaining} remaining bytes`,
      )
    }
    written += bytesWritten
  }
  return written
}

async function openPartHandle(
  partPath: string,
  flags: string | number,
  mode: number,
  wrapPartHandle?: (handle: FileHandle, partPath: string) => TransferWriteHandle,
): Promise<TransferWriteHandle> {
  const rawHandle = await open(partPath, flags, mode)
  if (!wrapPartHandle) return rawHandle
  try {
    return wrapPartHandle(rawHandle, partPath)
  } catch (err) {
    await rawHandle.close().catch(() => {})
    throw err
  }
}

/** Flushes a temporary `.part` handle, verifies its on-disk byte length, and closes it. */
async function finalizePartHandle(
  handle: TransferWriteHandle,
  expectedBytes: number,
  signal?: AbortSignal,
): Promise<void> {
  let closed = false
  try {
    throwIfAborted(signal)
    await handle.sync()
    throwIfAborted(signal)
    const { size: diskBytes } = await handle.stat()
    if (diskBytes !== expectedBytes) {
      throw new Error(
        `Persisted file size mismatch: expected ${expectedBytes} bytes on disk, found ${diskBytes}`,
      )
    }
    throwIfAborted(signal)
    closed = true
    await handle.close()
  } finally {
    if (!closed) {
      await handle.close().catch(() => {})
    }
  }
}

async function openTransferStream(
  openDataStream: FileTransferOpenStreamFn,
  hostId: string,
  meta: FileTransferMeta,
  signal?: AbortSignal,
): Promise<MuxStream> {
  throwIfAborted(signal)
  const openPromise = openDataStream(
    hostId,
    { kind: 'core', service: 'file-transfer' },
    meta,
    signal ? { signal } : undefined,
  )
  if (!signal) return openPromise

  let settled = false
  return new Promise<MuxStream>((resolve, reject) => {
    const cancelLateStream = (stream: MuxStream): void => {
      if (!stream.closed) {
        void stream.cancel({ code: 'unavailable', message: 'Cancelled by user' })
      }
    }
    const onAbort = (): void => {
      if (settled) return
      settled = true
      reject(transferCancelledError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    openPromise.then(
      (stream) => {
        signal.removeEventListener('abort', onAbort)
        if (settled || signal.aborted) {
          cancelLateStream(stream)
          if (!settled) {
            settled = true
            reject(transferCancelledError(signal))
          }
          return
        }
        settled = true
        resolve(stream)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        if (settled) return
        settled = true
        reject(signal.aborted ? transferCancelledError(signal) : err)
      },
    )
  })
}

function parsePullFileAck(rawHeader: unknown): PullFileAck {
  if (!isPlainObject(rawHeader) || rawHeader.ok !== true) {
    throw new Error(
      isPlainObject(rawHeader) && typeof rawHeader.message === 'string'
        ? rawHeader.message
        : 'Remote file pull rejected',
    )
  }
  if (
    typeof rawHeader.length !== 'number' ||
    !Number.isSafeInteger(rawHeader.length) ||
    rawHeader.length < 0
  ) {
    throw new Error('Remote file pull ACK missing valid length')
  }
  return rawHeader as unknown as PullFileAck
}

/** Reads the first NDJSON control line from a MuxStream and preserves any trailing binary bytes. */
async function readFirstFrameAndRemainder<T>(
  stream: MuxStream,
  parseHeader: (raw: unknown) => T,
  onBodyChunk: (chunk: Uint8Array) => Promise<void>,
  onDone: () => void,
  onAbort: (err: Error) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let headerSettled = false
    let failed = false
    let headerBuf = new Uint8Array(0)
    let chain: Promise<void> = Promise.resolve()

    const fail = (err: Error): void => {
      if (failed) return
      failed = true
      if (!headerSettled) {
        headerSettled = true
        reject(err)
      } else {
        onAbort(err)
      }
    }

    stream.onData((chunk) => {
      chain = chain.then(async () => {
        try {
          if (failed) return
          if (!headerSettled) {
            const merged = new Uint8Array(headerBuf.length + chunk.length)
            merged.set(headerBuf)
            merged.set(chunk, headerBuf.length)
            const nl = merged.indexOf(10)
            if (nl < 0) {
              if (merged.length > MAX_CONTROL_FRAME_BYTES) {
                fail(new Error('Control frame exceeded limit'))
                return
              }
              headerBuf = merged
              return
            }
            const line = textDecoder.decode(merged.subarray(0, nl))
            const rest = merged.subarray(nl + 1)
            let parsed: T
            try {
              const raw = JSON.parse(line) as unknown
              parsed = parseHeader(raw)
            } catch (err) {
              fail(err instanceof Error ? err : new Error('Malformed control frame'))
              return
            }
            headerSettled = true
            resolve(parsed)
            if (rest.length > 0) {
              await onBodyChunk(rest)
            }
            return
          }
          await onBodyChunk(chunk)
        } catch (err) {
          fail(err instanceof Error ? err : new Error(String(err)))
        } finally {
          stream.consume(chunk.byteLength)
        }
      })
    })

    stream.onEnd(() => {
      void chain.then(() => {
        if (failed) return
        if (!headerSettled) {
          fail(new Error('Stream ended before control header'))
          return
        }
        onDone()
      })
    })

    stream.onClose((error) => {
      if (error || !stream.remoteEnded) {
        if (failed) return
        failed = true
        const err = new PortRequestError(
          error ?? { code: 'unavailable', message: 'Transfer cancelled' },
        )
        void chain.then(() => {
          if (!headerSettled) {
            headerSettled = true
            reject(err)
          } else {
            onAbort(err)
          }
        })
      }
    })
  })
}

export interface PullTransferProgress {
  bytesReceived: number
  totalBytes: number | null
}

export type RemoteTransferTargetKind = 'file' | 'directory' | 'unknown'

/** Returns true when a `pull-file` rejection indicates the remote path is a directory. */
export function isPullFileDirectoryError(error: unknown): boolean {
  if (isDirectoryReadError(error)) return true
  if (error instanceof PortRequestError) {
    return error.code === 'invalid_params' && error.message === 'Target path is not a regular file'
  }
  return false
}

/**
 * Probes whether a remote transfer path is a regular file or a directory using a zero-byte
 * `pull-file` request so no file data is transferred and older hosts remain supported.
 */
export async function probeRemoteFileTarget(
  openDataStream: FileTransferOpenStreamFn,
  hostId: string,
  params: { path: string; projectPath?: string },
  options?: { signal?: AbortSignal },
): Promise<RemoteTransferTargetKind> {
  const signal = options?.signal
  let stream: MuxStream
  try {
    stream = await openTransferStream(
      openDataStream,
      hostId,
      {
        op: 'pull-file',
        path: params.path,
        ...(params.projectPath ? { projectPath: params.projectPath } : {}),
        offset: 0,
        length: 0,
      },
      signal,
    )
  } catch (error) {
    return isPullFileDirectoryError(error) ? 'directory' : 'unknown'
  }

  const onAbortSignal = (): void => {
    if (!stream.closed) {
      void stream.cancel({ code: 'unavailable', message: 'Probe cancelled' })
    }
  }
  if (signal?.aborted) {
    onAbortSignal()
    return 'unknown'
  }
  signal?.addEventListener('abort', onAbortSignal, { once: true })

  try {
    let doneResolve!: () => void
    let doneReject!: (err: Error) => void
    const finished = new Promise<void>((res, rej) => {
      doneResolve = res
      doneReject = rej
    })
    finished.catch(() => {})

    await readFirstFrameAndRemainder(
      stream,
      (rawHeader) => parsePullFileAck(rawHeader),
      async () => {},
      () => doneResolve(),
      (err) => doneReject(err),
    )
    await finished
    await stream.end()
    return 'file'
  } catch {
    if (!stream.closed) {
      void stream.cancel({ code: 'unavailable', message: 'Probe closed' })
    }
    return 'unknown'
  } finally {
    signal?.removeEventListener('abort', onAbortSignal)
  }
}

/** Pulls any remote file over Data Lane directly into `destPath` on local disk. */
export async function pullRemoteFileToPath(
  openDataStream: FileTransferOpenStreamFn,
  hostId: string,
  params: { path: string; projectPath?: string; destPath: string },
  options?: {
    signal?: AbortSignal
    onProgress?: (progress: PullTransferProgress) => void
    /** Wraps the temporary `.part` FileHandle opened for downloads, for tests. */
    wrapPartHandle?: (handle: FileHandle, partPath: string) => TransferWriteHandle
  },
): Promise<{ filename: string; bytesWritten: number; sha256: string }> {
  const signal = options?.signal
  const stream = await openTransferStream(
    openDataStream,
    hostId,
    {
      op: 'pull-file',
      path: params.path,
      ...(params.projectPath ? { projectPath: params.projectPath } : {}),
    },
    signal,
  )
  const onAbortSignal = (): void => {
    if (!stream.closed) {
      void stream.cancel({ code: 'unavailable', message: 'Cancelled by user' })
    }
  }
  signal?.addEventListener('abort', onAbortSignal, { once: true })

  const partPath = downloadPartPathFor(params.destPath)
  let handle: TransferWriteHandle | null = null
  let partOpened = false
  let renamed = false
  try {
    throwIfAborted(signal)
    await mkdir(path.dirname(params.destPath), { recursive: true })
    throwIfAborted(signal)
    handle = await openPartHandle(
      partPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW,
      0o644,
      options?.wrapPartHandle,
    )
    partOpened = true
    throwIfAborted(signal)

    const hasher = createHash('sha256')
    let bytesWritten = 0
    let expectedLength: number | null = null
    let doneResolve!: () => void
    let doneReject!: (err: Error) => void
    const finished = new Promise<void>((res, rej) => {
      doneResolve = res
      doneReject = rej
    })
    finished.catch(() => {})

    const ack = await readFirstFrameAndRemainder(
      stream,
      (rawHeader) => {
        const parsed = parsePullFileAck(rawHeader)
        expectedLength = parsed.length
        return parsed
      },
      async (chunk) => {
        throwIfAborted(signal)
        if (expectedLength !== null && bytesWritten + chunk.byteLength > expectedLength) {
          throw new Error(`Remote file download exceeded declared length (${expectedLength} bytes)`)
        }
        const written = await writeAll(handle!, chunk, bytesWritten, signal)
        hasher.update(chunk)
        bytesWritten += written
        options?.onProgress?.({ bytesReceived: bytesWritten, totalBytes: expectedLength })
      },
      () => doneResolve(),
      (err) => doneReject(err),
    )
    options?.onProgress?.({ bytesReceived: bytesWritten, totalBytes: ack.length })
    await finished
    throwIfAborted(signal)
    if (bytesWritten !== ack.length) {
      throw new Error(
        `Incomplete remote file download: received ${bytesWritten} of ${ack.length} bytes`,
      )
    }
    const activeHandle = handle
    handle = null
    await finalizePartHandle(activeHandle, ack.length, signal)
    // Half-close local sending direction so both endpoints release the logical stream slot.
    await stream.end()
    throwIfAborted(signal)
    await rename(partPath, params.destPath)
    renamed = true
    return { filename: ack.filename, bytesWritten, sha256: hasher.digest('hex') }
  } catch (err) {
    if (!stream.closed) {
      void stream.cancel({
        code: 'unavailable',
        message: err instanceof Error ? err.message : 'Transfer failed',
      })
    }
    await handle?.close().catch(() => {})
    handle = null
    if (!renamed && (partOpened || (err as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST')) {
      await rm(partPath, { force: true }).catch(() => {})
    }
    throw err
  } finally {
    signal?.removeEventListener('abort', onAbortSignal)
  }
}

/** Pulls one or more remote files/directories as a streaming ZIP directly into `destPath`. */
export async function pullRemoteArchiveToPath(
  openDataStream: FileTransferOpenStreamFn,
  hostId: string,
  params: { paths: string[]; projectPath?: string; archiveName?: string; destPath: string },
  options?: {
    signal?: AbortSignal
    onProgress?: (progress: PullTransferProgress) => void
    /** Wraps the temporary `.part` FileHandle opened for archive downloads, for tests. */
    wrapPartHandle?: (handle: FileHandle, partPath: string) => TransferWriteHandle
  },
): Promise<{ archiveName: string; entryCount: number; bytesWritten: number }> {
  const signal = options?.signal
  const stream = await openTransferStream(
    openDataStream,
    hostId,
    {
      op: 'pull-archive',
      format: 'zip',
      paths: params.paths,
      ...(params.projectPath ? { projectPath: params.projectPath } : {}),
      ...(params.archiveName ? { archiveName: params.archiveName } : {}),
    },
    signal,
  )
  const onAbortSignal = (): void => {
    if (!stream.closed) {
      void stream.cancel({ code: 'unavailable', message: 'Cancelled by user' })
    }
  }
  signal?.addEventListener('abort', onAbortSignal, { once: true })

  const partPath = downloadPartPathFor(params.destPath)
  let handle: TransferWriteHandle | null = null
  let partOpened = false
  let renamed = false
  try {
    throwIfAborted(signal)
    await mkdir(path.dirname(params.destPath), { recursive: true })
    throwIfAborted(signal)
    handle = await openPartHandle(
      partPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW,
      0o644,
      options?.wrapPartHandle,
    )
    partOpened = true
    throwIfAborted(signal)

    let bytesWritten = 0
    let doneResolve!: () => void
    let doneReject!: (err: Error) => void
    const finished = new Promise<void>((res, rej) => {
      doneResolve = res
      doneReject = rej
    })
    finished.catch(() => {})

    const ack = await readFirstFrameAndRemainder(
      stream,
      (rawHeader) => {
        if (!isPlainObject(rawHeader) || rawHeader.ok !== true) {
          throw new Error(
            isPlainObject(rawHeader) && typeof rawHeader.message === 'string'
              ? rawHeader.message
              : 'Remote archive pull rejected',
          )
        }
        return rawHeader as unknown as PullArchiveAck
      },
      async (chunk) => {
        throwIfAborted(signal)
        const written = await writeAll(handle!, chunk, bytesWritten, signal)
        bytesWritten += written
        options?.onProgress?.({ bytesReceived: bytesWritten, totalBytes: null })
      },
      () => doneResolve(),
      (err) => doneReject(err),
    )
    await finished
    throwIfAborted(signal)
    const activeHandle = handle
    handle = null
    await finalizePartHandle(activeHandle, bytesWritten, signal)
    // Half-close local sending direction so both endpoints release the logical stream slot.
    await stream.end()
    throwIfAborted(signal)
    await rename(partPath, params.destPath)
    renamed = true
    return { archiveName: ack.archiveName, entryCount: ack.entryCount, bytesWritten }
  } catch (err) {
    if (!stream.closed) {
      void stream.cancel({
        code: 'unavailable',
        message: err instanceof Error ? err.message : 'Transfer failed',
      })
    }
    await handle?.close().catch(() => {})
    handle = null
    if (!renamed && (partOpened || (err as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST')) {
      await rm(partPath, { force: true }).catch(() => {})
    }
    throw err
  } finally {
    signal?.removeEventListener('abort', onAbortSignal)
  }
}

/** Pushes any local file directly to a remote host's targetDir (or default inbox) over Data Lane. */
export async function pushLocalFileToRemote(
  openDataStream: FileTransferOpenStreamFn,
  hostId: string,
  params: {
    localPath: string
    filename?: string
    targetDir?: string
    projectPath?: string
    overwrite?: 'rename' | 'replace'
  },
  options?: {
    signal?: AbortSignal
    onProgress?: (progress: { bytesSent: number; totalBytes: number }) => void
  },
): Promise<PushFileDone> {
  const signal = options?.signal
  throwIfAborted(signal)
  const info = await stat(params.localPath)
  if (!info.isFile()) throw new Error('Only regular files can be pushed')
  throwIfAborted(signal)

  // Compute SHA-256 first for end-to-end integrity.
  const hasher = createHash('sha256')
  const hashHandle = await open(params.localPath, 'r')
  try {
    const buf = Buffer.allocUnsafe(CHUNK_BYTES)
    for (;;) {
      throwIfAborted(signal)
      const { bytesRead } = await hashHandle.read(buf, 0, buf.length, null)
      if (bytesRead === 0) break
      hasher.update(buf.subarray(0, bytesRead))
    }
  } finally {
    await hashHandle.close()
  }
  const sha256 = hasher.digest('hex')
  const filename = params.filename ?? path.basename(params.localPath)

  const stream = await openTransferStream(
    openDataStream,
    hostId,
    {
      op: 'push-file',
      transferId: randomUUID(),
      filename,
      sizeBytes: info.size,
      sha256,
      ...(params.targetDir ? { targetDir: params.targetDir } : {}),
      ...(params.projectPath ? { projectPath: params.projectPath } : {}),
      ...(params.overwrite ? { overwrite: params.overwrite } : {}),
    },
    signal,
  )
  const onAbortSignal = (): void => {
    if (!stream.closed) {
      void stream.cancel({ code: 'unavailable', message: 'Cancelled by user' })
    }
  }
  signal?.addEventListener('abort', onAbortSignal, { once: true })

  const frames: unknown[] = []
  let frameWaiter: (() => void) | null = null
  let streamError: Error | null = null
  let buf = ''
  stream.onData((chunk) => {
    buf += textDecoder.decode(chunk, { stream: true })
    stream.consume(chunk.byteLength)
    for (;;) {
      const nl = buf.indexOf('\n')
      if (nl < 0) break
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (line) {
        try {
          frames.push(JSON.parse(line))
        } catch (err) {
          streamError = err instanceof Error ? err : new Error('Malformed server frame')
        }
        frameWaiter?.()
      }
    }
  })
  stream.onClose((error) => {
    if (error || frames.length === 0) {
      streamError = new PortRequestError(
        error ?? { code: 'unavailable', message: 'Upload cancelled' },
      )
      frameWaiter?.()
    }
  })

  const nextFrame = async (): Promise<unknown> => {
    while (frames.length === 0) {
      if (streamError) throw streamError
      throwIfAborted(signal)
      await new Promise<void>((res) => {
        frameWaiter = () => {
          frameWaiter = null
          res()
        }
      })
    }
    return frames.shift()
  }

  try {
    throwIfAborted(signal)
    const ack = await nextFrame()
    if (!isPlainObject(ack) || ack.ok !== true) {
      throw new Error(
        isPlainObject(ack) && typeof ack.message === 'string' ? ack.message : 'Upload rejected',
      )
    }
    const readHandle = await open(params.localPath, 'r')
    let bytesSent = 0
    try {
      const chunkBuf = Buffer.allocUnsafe(CHUNK_BYTES)
      for (;;) {
        throwIfAborted(signal)
        const { bytesRead } = await readHandle.read(chunkBuf, 0, chunkBuf.length, null)
        if (bytesRead === 0) break
        const slice = new Uint8Array(bytesRead)
        slice.set(chunkBuf.subarray(0, bytesRead))
        await stream.write(slice, signal ? { signal } : undefined)
        bytesSent += bytesRead
        options?.onProgress?.({ bytesSent, totalBytes: info.size })
      }
    } finally {
      await readHandle.close()
    }
    throwIfAborted(signal)
    await stream.end()

    const done = await nextFrame()
    if (!isPlainObject(done) || done.done !== true) {
      throw new Error(
        isPlainObject(done) && typeof done.message === 'string' ? done.message : 'Upload failed',
      )
    }
    return done as unknown as PushFileDone
  } catch (err) {
    if (!stream.closed) {
      void stream.cancel({
        code: 'unavailable',
        message: err instanceof Error ? err.message : 'Upload failed',
      })
    }
    throw err
  } finally {
    signal?.removeEventListener('abort', onAbortSignal)
  }
}
