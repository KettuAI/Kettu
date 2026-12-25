// Atomic file writes for user-chosen export and Save As destinations: stage into an exclusive
// temporary file beside the resolved target, sync and close before renaming into place, and
// clean up the temporary file on any failure so an existing file is never truncated or half-written.

import { randomBytes } from 'node:crypto'
import type { Stats } from 'node:fs'
import { lstat, open, realpath, rename, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'

const MAX_TEMP_ATTEMPTS = 8
const WIN_RENAME_RETRIES = 5
const WIN_RENAME_BASE_DELAY_MS = 20
const WRITE_CHUNK_BYTES = 4 * 1024 * 1024
const COPY_BUFFER_BYTES = 256 * 1024

// Windows scanners and search indexers can briefly hold a destination handle open during rename.
const WIN_RENAME_TRANSIENT: ReadonlySet<string> = new Set(['EPERM', 'EACCES', 'EBUSY'])

// Filesystems without POSIX mode support (e.g. FAT/exFAT, SMB/CIFS, WSL 9P, some FUSE mounts)
// reject fchmod on a freshly created temporary file.
const CHMOD_UNSUPPORTED: ReadonlySet<string> = new Set([
  'EPERM',
  'ENOTSUP',
  'EOPNOTSUPP',
  'EINVAL',
  'ENOSYS',
])

export interface ExportFileHandle {
  write(
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number | null,
  ): Promise<{ bytesWritten: number }>
  chmod(mode: number): Promise<void>
  sync(): Promise<void>
  close(): Promise<void>
}

export interface ExportReadHandle {
  read(
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number | null,
  ): Promise<{ bytesRead: number }>
  close(): Promise<void>
}

export interface ExportWriteDeps {
  platform?: Platform
  /** Optional explicit POSIX file mode to apply to the exported file (ignored on win32). */
  mode?: number
  lstat?: (
    filePath: string,
  ) => Promise<Pick<Stats, 'isDirectory' | 'isFile' | 'isSymbolicLink' | 'mode' | 'nlink'>>
  stat?: (filePath: string) => Promise<Pick<Stats, 'isDirectory' | 'isFile' | 'mode' | 'nlink'>>
  realpath?: (filePath: string) => Promise<string>
  openWrite?: (filePath: string, flags: string, mode?: number) => Promise<ExportFileHandle>
  openRead?: (filePath: string) => Promise<ExportReadHandle>
  rename?: (from: string, to: string) => Promise<void>
  unlink?: (filePath: string) => Promise<void>
  randomHex?: () => string
  sleep?: (ms: number) => Promise<void>
}

interface ResolvedOps {
  platform: Platform
  mode: number | undefined
  lstat: NonNullable<ExportWriteDeps['lstat']>
  stat: NonNullable<ExportWriteDeps['stat']>
  realpath: NonNullable<ExportWriteDeps['realpath']>
  openWrite: NonNullable<ExportWriteDeps['openWrite']>
  openRead: NonNullable<ExportWriteDeps['openRead']>
  rename: NonNullable<ExportWriteDeps['rename']>
  unlink: NonNullable<ExportWriteDeps['unlink']>
  randomHex: NonNullable<ExportWriteDeps['randomHex']>
  sleep: NonNullable<ExportWriteDeps['sleep']>
}

interface ResolvedDestination {
  destination: string
  mode: number | undefined
  special: boolean
}

function currentPlatform(): Platform {
  if (process.platform === 'win32') return 'win32'
  if (process.platform === 'darwin') return 'darwin'
  return 'linux'
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException | undefined)?.code ?? ''
}

function isDirError(targetPath: string): NodeJS.ErrnoException {
  const error = new Error(
    `EISDIR: illegal operation on a directory, open '${targetPath}'`,
  ) as NodeJS.ErrnoException
  error.code = 'EISDIR'
  return error
}

function resolveOps(deps: ExportWriteDeps = {}): ResolvedOps {
  return {
    platform: deps.platform ?? currentPlatform(),
    mode: deps.mode,
    lstat: deps.lstat ?? lstat,
    stat: deps.stat ?? stat,
    realpath: deps.realpath ?? realpath,
    openWrite:
      deps.openWrite ??
      ((filePath, flags, mode) =>
        open(filePath, flags, mode) as unknown as Promise<ExportFileHandle>),
    openRead:
      deps.openRead ?? ((filePath) => open(filePath, 'r') as unknown as Promise<ExportReadHandle>),
    rename: deps.rename ?? rename,
    unlink: deps.unlink ?? unlink,
    randomHex: deps.randomHex ?? (() => randomBytes(8).toString('hex')),
    sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
  }
}

async function resolveDestination(
  targetPath: string,
  ops: ResolvedOps,
): Promise<ResolvedDestination> {
  let linkInfo: Pick<Stats, 'isDirectory' | 'isFile' | 'isSymbolicLink' | 'mode' | 'nlink'>
  try {
    linkInfo = await ops.lstat(targetPath)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return { destination: targetPath, mode: undefined, special: false }
    }
    throw error
  }
  if (linkInfo.isDirectory()) throw isDirError(targetPath)
  if (linkInfo.isSymbolicLink()) {
    let realTarget: string
    try {
      realTarget = await ops.realpath(targetPath)
    } catch (error) {
      // Replace a dangling symlink in place rather than following it to a missing target.
      if (errorCode(error) === 'ENOENT') {
        return { destination: targetPath, mode: undefined, special: false }
      }
      throw error
    }
    const realInfo = await ops.stat(realTarget)
    if (realInfo.isDirectory()) throw isDirError(targetPath)
    if (realInfo.isFile()) {
      return { destination: realTarget, mode: realInfo.mode & 0o777, special: false }
    }
    return { destination: realTarget, mode: undefined, special: true }
  }
  if (linkInfo.isFile()) {
    return { destination: targetPath, mode: linkInfo.mode & 0o777, special: false }
  }
  return { destination: targetPath, mode: undefined, special: true }
}

async function preserveMode(
  handle: Pick<ExportFileHandle, 'chmod'>,
  mode: number,
  platform: Platform,
): Promise<void> {
  if (platform === 'win32') return
  const bits = mode & 0o777
  if (bits === 0) return
  try {
    await handle.chmod(bits)
  } catch (error) {
    if (!CHMOD_UNSUPPORTED.has(errorCode(error))) throw error
  }
}

async function writeAll(
  handle: Pick<ExportFileHandle, 'write'>,
  bytes: Uint8Array,
  startOffset: number | null,
): Promise<number | null> {
  let written = 0
  while (written < bytes.byteLength) {
    const remaining = bytes.byteLength - written
    const chunkLength = Math.min(remaining, WRITE_CHUNK_BYTES)
    const position = startOffset === null ? null : startOffset + written
    const { bytesWritten } = await handle.write(bytes, written, chunkLength, position)
    if (!Number.isInteger(bytesWritten) || bytesWritten <= 0 || bytesWritten > chunkLength) {
      throw new Error(
        bytesWritten === 0
          ? `Short write made no progress at offset ${position ?? written} (${remaining} bytes remaining)`
          : `Invalid bytesWritten (${bytesWritten}) at offset ${position ?? written} (${remaining} bytes remaining)`,
      )
    }
    written += bytesWritten
  }
  return startOffset === null ? null : startOffset + written
}

async function openExclusiveTemp(
  dir: string,
  openMode: number,
  ops: ResolvedOps,
): Promise<{ tempPath: string; handle: ExportFileHandle }> {
  for (let attempt = 0; ; attempt++) {
    // Keep the temporary name short and ASCII so 255-byte multi-byte filenames never hit ENAMETOOLONG.
    const tempPath = path.join(dir, `.kettu-export-${ops.randomHex()}.tmp`)
    try {
      const handle = await ops.openWrite(tempPath, 'wx', openMode)
      return { tempPath, handle }
    } catch (error) {
      if (errorCode(error) === 'EEXIST' && attempt + 1 < MAX_TEMP_ATTEMPTS) continue
      throw error
    }
  }
}

async function renameIntoPlace(
  tempPath: string,
  destination: string,
  ops: ResolvedOps,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await ops.rename(tempPath, destination)
      return
    } catch (error) {
      const transient = ops.platform === 'win32' && WIN_RENAME_TRANSIENT.has(errorCode(error))
      if (!transient || attempt >= WIN_RENAME_RETRIES) throw error
      await ops.sleep(WIN_RENAME_BASE_DELAY_MS * (attempt + 1))
    }
  }
}

/**
 * Streams chunks into an exclusive temporary file in the resolved target directory, fsyncs and
 * closes it, then atomically renames it over the destination. Always replaces via rename (even for
 * hard-linked targets, leaving sibling hard links intact) and fails closed on rename errors such as
 * EXDEV after cleaning up the temporary file, so an existing destination is never truncated.
 */
export async function streamExportFileAtomic(
  targetPath: string,
  write: (writeChunk: (chunk: Uint8Array) => Promise<void>) => Promise<void>,
  deps?: ExportWriteDeps,
): Promise<void> {
  const ops = resolveOps(deps)
  const resolved = await resolveDestination(targetPath, ops)

  if (resolved.special) {
    const handle = await ops.openWrite(resolved.destination, 'w')
    let activeHandle: ExportFileHandle | null = handle
    try {
      await write(async (chunk) => {
        await writeAll(handle, chunk, null)
      })
      activeHandle = null
      await handle.close()
    } catch (error) {
      if (activeHandle) await activeHandle.close().catch(() => {})
      throw error
    }
    return
  }

  const dir = path.dirname(resolved.destination)
  const targetMode = ops.mode ?? resolved.mode
  const openMode = ops.platform === 'win32' ? 0o666 : (targetMode ?? 0o666)
  const { tempPath, handle } = await openExclusiveTemp(dir, openMode, ops)
  let activeHandle: ExportFileHandle | null = handle
  let offset = 0
  try {
    await write(async (chunk) => {
      offset = (await writeAll(handle, chunk, offset)) as number
    })
    if (targetMode !== undefined) {
      await preserveMode(handle, targetMode, ops.platform)
    }
    await handle.sync()
    activeHandle = null
    await handle.close()
  } catch (error) {
    if (activeHandle) await activeHandle.close().catch(() => {})
    await ops.unlink(tempPath).catch(() => {})
    throw error
  }

  try {
    await renameIntoPlace(tempPath, resolved.destination, ops)
  } catch (error) {
    await ops.unlink(tempPath).catch(() => {})
    throw error
  }
}

/** Atomically writes UTF-8 text or binary bytes to a user-chosen export path. */
export async function writeExportFileAtomic(
  targetPath: string,
  data: string | Uint8Array,
  deps?: ExportWriteDeps,
): Promise<void> {
  const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
  await streamExportFileAtomic(
    targetPath,
    async (writeChunk) => {
      await writeChunk(bytes)
    },
    deps,
  )
}

/** Atomically copies `sourcePath` to a user-chosen export path without truncating an existing file on failure. */
export async function copyExportFileAtomic(
  sourcePath: string,
  targetPath: string,
  deps?: ExportWriteDeps,
): Promise<void> {
  const ops = resolveOps(deps)
  const srcHandle = await ops.openRead(sourcePath)
  try {
    await streamExportFileAtomic(
      targetPath,
      async (writeChunk) => {
        const buffer = Buffer.allocUnsafe(COPY_BUFFER_BYTES)
        for (;;) {
          const { bytesRead } = await srcHandle.read(buffer, 0, buffer.length, null)
          if (bytesRead === 0) break
          await writeChunk(buffer.subarray(0, bytesRead))
        }
      },
      deps,
    )
  } finally {
    await srcHandle.close().catch(() => {})
  }
}
