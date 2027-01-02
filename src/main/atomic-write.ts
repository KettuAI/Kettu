// How Kettu replaces a file: a temporary file beside it that only this write can have made, flushed
// to disk and renamed over it. Writes of one file take turns in this process; other files never wait.

import { randomBytes, randomInt, randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { link, lstat, mkdir, open, readFile, realpath, rm, stat } from 'node:fs/promises'
import path from 'node:path'

/** The names `temporaryPath` gives, and no others: what a crash left is found by them. */
export const TEMPORARY_NAME = /\.kettu-[0-9a-f]{12}\.tmp$/

/** File systems take names of up to 255 bytes, so a long name is left out of its temporary one. */
const LONGEST_STEM = 220

function temporaryPath(file: string): string {
  const name = path.basename(file)
  const stem = Buffer.byteLength(name) > LONGEST_STEM ? '' : name
  return path.join(path.dirname(file), `${stem}.kettu-${randomBytes(6).toString('hex')}.tmp`)
}

/** Paths that differ only in case are taken for one where the file system usually does. */
function folded(file: string): string {
  return process.platform === 'darwin' || process.platform === 'win32'
    ? file.normalize('NFC').toLowerCase()
    : file
}

/** The path without its links, as far as it exists. */
async function withoutLinks(file: string): Promise<string> {
  const missing: string[] = []
  for (let at = file; ; at = path.dirname(at)) {
    try {
      return path.join(await realpath(at), ...missing)
    } catch {
      if (path.dirname(at) === at) return file
      missing.unshift(path.basename(at))
    }
  }
}

/**
 * Runs the tasks of one path one after the other, in the order they were asked for, whether or not
 * the ones before failed. Each waits first for its path as given, which keeps that order, and then
 * for the path without links, so two spellings never run at once. Always in that order, and a task
 * must not ask for its own path again, so none waits for itself.
 */
export class PathQueue {
  private readonly tails = new Map<string, Promise<void>>()

  run<T>(file: string, task: () => Promise<T>): Promise<T> {
    const given = path.resolve(file)
    return this.turn(`given:${folded(given)}`, async () =>
      this.turn(`real:${folded(await withoutLinks(given))}`, task),
    )
  }

  private turn<T>(key: string, task: () => Promise<T>): Promise<T> {
    const result = (this.tails.get(key) ?? Promise.resolve()).then(task)
    const settled = (): void => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    }
    const tail: Promise<void> = result.then(settled, settled)
    this.tails.set(key, tail)
    return result
  }
}

const writes = new PathQueue()

/** Waits for the writes of the same file asked for before. */
export function inWriteTurn<T>(file: string, write: () => Promise<T>): Promise<T> {
  return writes.run(file, write)
}

/**
 * Writes a new file beside `file`, flushed to disk, and returns its path. It never opens a file or
 * link that is already there, and leaves nothing behind when it fails.
 */
export async function writeTemporary(
  file: string,
  contents: string | Buffer,
  mode?: number,
): Promise<string> {
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = temporaryPath(file)
  const handle = await open(temporary, 'wx', mode)
  try {
    try {
      // The umask may have taken some of the mode away.
      if (mode !== undefined) await handle.chmod(mode)
      await handle.writeFile(contents, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
  return temporary
}

/** Replaces `file` in its turn. Until `rename` succeeds, what was there stays as it is. */
export function replaceFile(
  file: string,
  contents: string,
  rename: (from: string, to: string) => Promise<void>,
  mode?: number,
): Promise<void> {
  return inWriteTurn(file, () => replaceNow(file, contents, rename, mode))
}

/**
 * `replaceFile`, but a file that holds `contents` already is left alone. The file itself is
 * compared, not what was written last, as it may have been removed or changed from outside.
 */
export function replaceFileIfChanged(
  file: string,
  contents: string,
  rename: (from: string, to: string) => Promise<void>,
): Promise<void> {
  return inWriteTurn(file, async () => {
    const bytes = Buffer.from(contents, 'utf8')
    if (!(await holds(file, bytes))) await replaceNow(file, bytes, rename)
  })
}

/** Whether the file is exactly `bytes`. One that cannot be read counts as different. */
async function holds(file: string, bytes: Buffer): Promise<boolean> {
  try {
    const { size } = await stat(file)
    return size === bytes.length && bytes.equals(await readFile(file))
  } catch {
    return false
  }
}

async function replaceNow(
  file: string,
  contents: string | Buffer,
  rename: (from: string, to: string) => Promise<void>,
  mode?: number,
): Promise<void> {
  const temporary = await writeTemporary(file, contents, mode)
  try {
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

const fileLocks = new PathQueue()
const activeFileLockOwners = new Set<string>()
const LOCK_MODE = 0o600
const DEFAULT_LOCK_TIMEOUT_MS = 10_000
const DEFAULT_LOCK_STALE_MS = 30_000
const DEFAULT_LOCK_CORRUPT_GRACE_MS = 2_000
const DEFAULT_LOCK_RETRY_MS = 15
const HARDLINK_UNSUPPORTED_CODES = new Set(['EPERM', 'EXDEV', 'ENOTSUP', 'ENOSYS', 'EACCES'])
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0

export interface FileLockOptions {
  /** Maximum time to wait for another process to release the lock (default 10s). */
  timeoutMs?: number
  /** Age after which a lock file is treated as stale even if its PID is alive (default 30s). */
  staleMs?: number
  /** Grace window before an unreadable/empty lock file is reclaimed as corrupt (default 2s). */
  corruptGraceMs?: number
  /** Base polling wait between lock retries in milliseconds (default 15ms). */
  retryMs?: number
}

interface LockFileRecord {
  pid: number
  owner: string
  createdAt: number
}

interface LockIdentity {
  dev: number
  ino: number
  mtimeMs: number
  owner: string | null
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function parseLockRecord(text: string): LockFileRecord | null {
  try {
    const raw = JSON.parse(text) as Record<string, unknown>
    if (
      typeof raw === 'object' &&
      raw !== null &&
      typeof raw.pid === 'number' &&
      Number.isSafeInteger(raw.pid) &&
      raw.pid > 0 &&
      typeof raw.owner === 'string' &&
      raw.owner.length > 0 &&
      typeof raw.createdAt === 'number' &&
      Number.isFinite(raw.createdAt)
    ) {
      return { pid: raw.pid, owner: raw.owner, createdAt: raw.createdAt }
    }
  } catch {
    // Handled as corrupt/incomplete below.
  }
  return null
}

async function readLockText(lockPath: string): Promise<string | null> {
  let handle
  try {
    handle = await open(lockPath, fsConstants.O_RDONLY | O_NOFOLLOW)
  } catch {
    return null
  }
  try {
    return await handle.readFile('utf8')
  } catch {
    return null
  } finally {
    await handle.close().catch(() => {})
  }
}

async function createLockFile(
  lockPath: string,
  payload: string,
): Promise<{ acquired: true; dev: number; ino: number } | { acquired: false }> {
  const tempPath = await writeTemporary(lockPath, payload, LOCK_MODE)
  try {
    const tempInfo = await lstat(tempPath)
    try {
      await link(tempPath, lockPath)
      return { acquired: true, dev: tempInfo.dev, ino: tempInfo.ino }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST') return { acquired: false }
      if (!code || !HARDLINK_UNSUPPORTED_CODES.has(code)) throw error
    }
    // Fallback for filesystems that do not support hard links (e.g. some network or FAT mounts).
    let handle
    try {
      handle = await open(lockPath, 'wx', LOCK_MODE)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { acquired: false }
      throw error
    }
    try {
      await handle.writeFile(payload, 'utf8')
      const info = await handle.stat()
      return { acquired: true, dev: info.dev, ino: info.ino }
    } catch (error) {
      await rm(lockPath, { force: true }).catch(() => {})
      throw error
    } finally {
      await handle.close().catch(() => {})
    }
  } finally {
    await rm(tempPath, { force: true }).catch(() => {})
  }
}

async function reclaimStaleLock(
  lockPath: string,
  target: LockIdentity,
  staleMs: number,
  corruptGraceMs: number,
): Promise<boolean> {
  const reclaimPath = `${lockPath}.reclaim.${target.dev}-${target.ino}`
  let handle
  try {
    handle = await open(reclaimPath, 'wx', LOCK_MODE)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false
    const info = await lstat(reclaimPath).catch(() => null)
    if (info?.isFile() && Date.now() - info.mtimeMs >= Math.min(staleMs, corruptGraceMs)) {
      await rm(reclaimPath, { force: true }).catch(() => {})
    }
    return false
  }
  try {
    await handle.close().catch(() => {})
    let current
    try {
      current = await lstat(lockPath)
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT'
    }
    if (
      current.isFile() &&
      current.dev === target.dev &&
      current.ino === target.ino &&
      current.mtimeMs === target.mtimeMs
    ) {
      const raw = await readLockText(lockPath)
      const currentOwner = raw ? (parseLockRecord(raw)?.owner ?? null) : null
      if (currentOwner === target.owner) {
        try {
          await rm(lockPath, { force: true })
          return true
        } catch {
          return false
        }
      }
    }
    return false
  } finally {
    await rm(reclaimPath, { force: true }).catch(() => {})
  }
}

async function releaseLockFile(
  lockPath: string,
  owner: string,
  identity: { dev: number; ino: number },
): Promise<void> {
  try {
    const info = await lstat(lockPath)
    if (!info.isFile()) return
    if (info.dev === identity.dev && info.ino === identity.ino) {
      await rm(lockPath, { force: true }).catch(() => {})
      return
    }
    const raw = await readFile(lockPath, 'utf8')
    if (parseLockRecord(raw)?.owner === owner) {
      await rm(lockPath, { force: true }).catch(() => {})
    }
  } catch {
    // Already removed.
  }
}

function lockTimeoutError(file: string): NodeJS.ErrnoException {
  return Object.assign(
    new Error(`Timed out waiting for lock on ${path.basename(file)}; nothing was saved.`),
    { code: 'ELOCKTIMEOUT' },
  )
}

/**
 * Serializes access to `file` both in-process and across local processes using `<file>.lock`.
 * Fails loudly when the lock cannot be acquired (such as read-only storage or timeout) so callers
 * never run an unlocked read-modify-write silently.
 */
export function withFileLock<T>(
  file: string,
  task: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
  const staleMs = options.staleMs ?? DEFAULT_LOCK_STALE_MS
  const corruptGraceMs = options.corruptGraceMs ?? DEFAULT_LOCK_CORRUPT_GRACE_MS
  const retryMs = Math.max(1, options.retryMs ?? DEFAULT_LOCK_RETRY_MS)

  return fileLocks.run(file, async () => {
    const lockPath = `${await withoutLinks(path.resolve(file))}.lock`
    await mkdir(path.dirname(lockPath), { recursive: true })
    const owner = randomUUID()
    const deadline = Date.now() + timeoutMs
    let identity: { dev: number; ino: number }

    for (;;) {
      const payload = JSON.stringify({ pid: process.pid, owner, createdAt: Date.now() })
      const attempt = await createLockFile(lockPath, payload)
      if (attempt.acquired) {
        identity = { dev: attempt.dev, ino: attempt.ino }
        activeFileLockOwners.add(owner)
        break
      }

      let info
      try {
        info = await lstat(lockPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          if (Date.now() < deadline) continue
          throw lockTimeoutError(file)
        }
        throw error
      }
      if (!info.isFile()) {
        throw new Error(`Refusing to use non-file lock at ${lockPath}`)
      }

      const raw = await readLockText(lockPath)
      const record = raw ? parseLockRecord(raw) : null
      const now = Date.now()
      if (now >= deadline) throw lockTimeoutError(file)

      const stale = record
        ? !activeFileLockOwners.has(record.owner) &&
          (record.pid === process.pid ||
            !isPidAlive(record.pid) ||
            now - record.createdAt >= staleMs)
        : now - info.mtimeMs >= corruptGraceMs

      if (stale) {
        const reclaimed = await reclaimStaleLock(
          lockPath,
          { dev: info.dev, ino: info.ino, mtimeMs: info.mtimeMs, owner: record?.owner ?? null },
          staleMs,
          corruptGraceMs,
        )
        if (reclaimed) {
          if (Date.now() < deadline) continue
          throw lockTimeoutError(file)
        }
        if (Date.now() >= deadline) throw lockTimeoutError(file)
      }

      const remaining = deadline - Date.now()
      if (remaining <= 0) throw lockTimeoutError(file)
      const delayMs = Math.min(retryMs + randomInt(0, retryMs), remaining)
      await new Promise((resolve) => setTimeout(resolve, delayMs))
    }

    try {
      return await task()
    } finally {
      activeFileLockOwners.delete(owner)
      await releaseLockFile(lockPath, owner, identity)
    }
  })
}
