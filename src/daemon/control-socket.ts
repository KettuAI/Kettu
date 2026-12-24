// Cross-process locking and ownership-checked release for the daemon's POSIX control socket.
//
// On POSIX (macOS / Linux), a daemon holds `<socketPath>.lock` for its entire lifetime, from before
// probing/unlinking any stale socket until after the listening server closes, the owned socket
// inode is unlinked, and post-close cleanup finishes. This prevents two concurrent starts from
// racing over `control.sock` and prevents an exiting daemon from unlinking a newer daemon's socket.

import { execFile } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { constants as fsConstants, type Stats } from 'node:fs'
import { chmod, link, lstat, open, readFile, rename, rm, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { callControl, ConnectionLost, NotRunning, type ControlServer } from './control'

const execFileAsync = promisify(execFile)

const LOCK_FILE_MODE = 0o600
const SOCKET_FILE_MODE = 0o600
const MAX_LOCK_BYTES = 4096
const MAX_SOCKET_PATH = 103
const DEFAULT_STATUS_TIMEOUT_MS = 5000
const DEFAULT_CONTENTION_WAIT_MS = 3000
const DEFAULT_CORRUPT_LOCK_GRACE_MS = 2000
const DEFAULT_RETRY_INTERVAL_MS = 25
const DROPPED_RETRY_MS = 500
const MAX_STALE_RECLAIMS = 16
const MAX_STAGED_BIND_ATTEMPTS = 4
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0

const HARDLINK_UNSUPPORTED_CODES = new Set(['EPERM', 'EXDEV', 'ENOTSUP', 'ENOSYS', 'EACCES'])
const NON_REGULAR_OPEN_CODES = new Set(['ELOOP', 'EMLINK', 'EISDIR'])
const NOT_LISTENING_CODES = new Set(['ENOENT', 'ECONNREFUSED', 'ENOTSOCK'])

/** Something already listens on the data folder's control socket. */
export class AlreadyRunning extends Error {
  constructor(readonly pid: number | null) {
    super(
      pid === null
        ? 'Something already listens on the control socket'
        : `A Kettu daemon is already running on this data folder (pid ${pid})`,
    )
    this.name = 'AlreadyRunning'
  }
}

export interface ProcessIdentity {
  zombie: boolean
  start: string
}

export interface ClaimedControlSocket {
  readonly server: ControlServer
  readonly socketPath: string
  readonly lockPath: string | null
  /**
   * Stops listening, unlinks the control socket only when this instance still owns it, runs
   * optional cleanup while the lock is still held, and releases the lock last. Idempotent.
   */
  release(afterSocketClosed?: () => Promise<void>): Promise<void>
}

export interface ClaimControlSocketOptions {
  platform?: NodeJS.Platform
  pid?: number
  owner?: string
  statusTimeoutMs?: number
  contentionWaitMs?: number
  corruptLockGraceMs?: number
  retryIntervalMs?: number
  probeStatus?: (socketPath: string, timeoutMs: number) => Promise<number>
  isPidAlive?: (pid: number) => boolean
  readBootId?: () => Promise<string | null>
  readProcessIdentity?: (pid: number) => Promise<ProcessIdentity | null>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  /** Test hook invoked after acquiring the lock and before probing/removing/binding the socket. */
  beforeBind?: () => Promise<void>
  /** Test hook that bypasses hardlink-staged socket publishing to test direct-bind fallback. */
  directBind?: boolean
}

interface ControlLockRecord {
  pid: number
  owner: string
  createdAt: number
  bootId?: string
  procStart?: string
}

interface FileIdentity {
  dev: number
  ino: number
}

type InspectedLock =
  | { kind: 'missing' }
  | { kind: 'invalid_type' }
  | {
      kind: 'file'
      dev: number
      ino: number
      size: number
      mtimeMs: number
      record: ControlLockRecord | null
    }

interface ResolvedLockDeps {
  platform: NodeJS.Platform
  pid: number
  owner: string
  statusTimeoutMs: number
  contentionWaitMs: number
  corruptLockGraceMs: number
  retryIntervalMs: number
  probeStatus: (socketPath: string, timeoutMs: number) => Promise<number>
  isPidAlive: (pid: number) => boolean
  readBootId: () => Promise<string | null>
  readProcessIdentity: (pid: number) => Promise<ProcessIdentity | null>
  now: () => number
  sleep: (ms: number) => Promise<void>
}

// Tracks locks currently held by this process so same-PID leftovers from an earlier dead process
// (such as PID 1 after a container restart) are recognized as stale while live in-process claims
// are recognized as active.
const activeLockOwners = new Set<string>()
const activeReclaimOwners = new Set<string>()

let cachedBootId: Promise<string | null> | null = null

/** Path of the cross-process lock file guarding a POSIX control socket. */
export function controlLockPath(socketPath: string): string {
  return `${socketPath}.lock`
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function defaultProbeStatus(socketPath: string, timeoutMs: number): Promise<number> {
  return (await callControl(socketPath, 'status', undefined, timeoutMs)).pid
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    // Keeps the process alive: a start that waits for the lock has nothing else that would.
    setTimeout(resolve, ms)
  })
}

/** Parses Linux `/proc/<pid>/stat` into zombie status and immutable process start ticks. */
export function parseLinuxProcStat(raw: string): ProcessIdentity | null {
  const closeParen = raw.lastIndexOf(')')
  if (closeParen < 0) return null
  const fields = raw
    .slice(closeParen + 1)
    .trim()
    .split(/\s+/)
  // After `comm)`, field (3) is state at index 0 and field (22) is starttime at index 19.
  const state = fields[0]
  const start = fields[19]
  if (!state || !start || !/^\d+$/.test(start)) return null
  return {
    zombie: state === 'Z' || state === 'X' || state === 'x',
    start,
  }
}

/** Parses macOS `LC_ALL=C TZ=UTC /bin/ps -o state=,lstart= -p <pid>` output. */
export function parseDarwinPsOutput(raw: string): ProcessIdentity | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const match = /^(\S+)\s+(.+)$/.exec(trimmed)
  if (!match) return null
  const state = match[1]!
  const start = match[2]!.trim()
  if (!start) return null
  return {
    zombie: state.startsWith('Z'),
    start,
  }
}

async function readSystemBootId(platform: NodeJS.Platform): Promise<string | null> {
  if (platform === 'linux') {
    try {
      const value = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim()
      return value || null
    } catch {
      return null
    }
  }
  if (platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], {
        timeout: 1000,
        encoding: 'utf8',
      })
      const value = stdout.trim()
      return value || null
    } catch {
      return null
    }
  }
  return null
}

function defaultReadBootId(platform: NodeJS.Platform): Promise<string | null> {
  if (platform === process.platform) {
    cachedBootId ??= readSystemBootId(platform)
    return cachedBootId
  }
  return readSystemBootId(platform)
}

async function defaultReadProcessIdentity(
  platform: NodeJS.Platform,
  pid: number,
): Promise<ProcessIdentity | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  if (platform === 'linux') {
    try {
      const raw = await readFile(`/proc/${pid}/stat`, 'utf8')
      return parseLinuxProcStat(raw)
    } catch {
      return null
    }
  }
  if (platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync(
        '/bin/ps',
        ['-o', 'state=,lstart=', '-p', String(pid)],
        {
          timeout: 1000,
          encoding: 'utf8',
          env: { LC_ALL: 'C', TZ: 'UTC' },
        },
      )
      return parseDarwinPsOutput(stdout)
    } catch {
      return null
    }
  }
  return null
}

function parseLockRecord(raw: string): ControlLockRecord | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const { pid, owner, createdAt, bootId, procStart } = parsed as Record<string, unknown>
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return null
  if (typeof owner !== 'string' || owner.length === 0 || owner.length > 128) return null
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return null
  if (
    bootId !== undefined &&
    (typeof bootId !== 'string' || bootId.length === 0 || bootId.length > 128)
  ) {
    return null
  }
  if (
    procStart !== undefined &&
    (typeof procStart !== 'string' || procStart.length === 0 || procStart.length > 128)
  ) {
    return null
  }
  return {
    pid,
    owner,
    createdAt,
    ...(bootId !== undefined ? { bootId } : {}),
    ...(procStart !== undefined ? { procStart } : {}),
  }
}

async function inspectLockFile(filePath: string): Promise<InspectedLock> {
  let handle: FileHandle
  try {
    handle = await open(filePath, fsConstants.O_RDONLY | O_NOFOLLOW)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { kind: 'missing' }
    if (code && NON_REGULAR_OPEN_CODES.has(code)) return { kind: 'invalid_type' }
    throw error
  }
  try {
    const info = await handle.stat()
    if (!info.isFile()) return { kind: 'invalid_type' }
    if (info.size > MAX_LOCK_BYTES) {
      return {
        kind: 'file',
        dev: info.dev,
        ino: info.ino,
        size: info.size,
        mtimeMs: info.mtimeMs,
        record: null,
      }
    }
    const content = await handle.readFile('utf8')
    return {
      kind: 'file',
      dev: info.dev,
      ino: info.ino,
      size: info.size,
      mtimeMs: info.mtimeMs,
      record: parseLockRecord(content),
    }
  } finally {
    await handle.close().catch(() => undefined)
  }
}

async function isSameInode(filePath: string, expected: FileIdentity): Promise<boolean> {
  try {
    const info = await lstat(filePath)
    if (info.isSymbolicLink()) return false
    return info.dev === expected.dev && info.ino === expected.ino
  } catch {
    return false
  }
}

async function removeFileIfSameInode(filePath: string, expected: FileIdentity): Promise<void> {
  if (await isSameInode(filePath, expected)) {
    await rm(filePath, { force: true }).catch(() => undefined)
  }
}

async function stillOwnsLock(
  lockPath: string,
  expected: FileIdentity,
  owner: string,
): Promise<boolean> {
  const inspected = await inspectLockFile(lockPath).catch(() => ({ kind: 'missing' }) as const)
  return (
    inspected.kind === 'file' &&
    inspected.dev === expected.dev &&
    inspected.ino === expected.ino &&
    inspected.record?.owner === owner
  )
}

async function releaseLockIfOwned(
  lockPath: string,
  expected: FileIdentity,
  owner: string,
): Promise<void> {
  try {
    if (await stillOwnsLock(lockPath, expected, owner)) {
      await rm(lockPath, { force: true }).catch(() => undefined)
    }
  } finally {
    activeLockOwners.delete(owner)
  }
}

/**
 * Atomically creates `filePath` with the complete JSON lock record.
 * Prefers writing a private sibling temp file and placing it via `link(2)` so readers never
 * observe an empty or partially written lock file. On filesystems that do not support hard links
 * an empty file made with `O_CREAT | O_EXCL | O_NOFOLLOW` takes the place, and the temp file is
 * renamed over it, so a lock is empty or complete and never cut short.
 */
async function tryCreateLockFile(
  filePath: string,
  record: ControlLockRecord,
): Promise<({ kind: 'acquired' } & FileIdentity) | { kind: 'exists' }> {
  const payload = `${JSON.stringify(record)}\n`
  const tempPath = `${filePath}.${record.pid}.${randomBytes(6).toString('hex')}.tmp`
  let tempHandle: FileHandle | null = null
  let tempIdentity: FileIdentity
  try {
    tempHandle = await open(
      tempPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW,
      LOCK_FILE_MODE,
    )
    await tempHandle.writeFile(payload, 'utf8')
    const info = await tempHandle.stat()
    tempIdentity = { dev: info.dev, ino: info.ino }
  } catch (error) {
    await tempHandle?.close().catch(() => undefined)
    await rm(tempPath, { force: true }).catch(() => undefined)
    throw error
  }
  await tempHandle.close()

  let placeholder: FileIdentity | null = null
  try {
    try {
      await link(tempPath, filePath)
      return { kind: 'acquired', ...tempIdentity }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST') return { kind: 'exists' }
      if (!code || !HARDLINK_UNSUPPORTED_CODES.has(code)) throw error
    }

    let handle: FileHandle
    try {
      handle = await open(
        filePath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW,
        LOCK_FILE_MODE,
      )
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { kind: 'exists' }
      throw error
    }
    try {
      const info = await handle.stat()
      placeholder = { dev: info.dev, ino: info.ino }
    } finally {
      await handle.close().catch(() => undefined)
    }
    // Another start took over the empty file, as when this process was suspended here.
    if (!(await isSameInode(filePath, placeholder))) return { kind: 'exists' }
    await rename(tempPath, filePath)
    return { kind: 'acquired', ...tempIdentity }
  } catch (error) {
    if (placeholder) await removeFileIfSameInode(filePath, placeholder)
    throw error
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined)
  }
}

async function isLockRecordStale(
  record: ControlLockRecord,
  currentBootId: string | null,
  deps: ResolvedLockDeps,
  inProcessOwners: ReadonlySet<string>,
): Promise<boolean> {
  if (inProcessOwners.has(record.owner)) return false
  if (record.pid === deps.pid) return true
  if (!deps.isPidAlive(record.pid)) return true
  if (record.bootId && currentBootId && record.bootId !== currentBootId) return true
  if (record.procStart) {
    const identity = await deps.readProcessIdentity(record.pid)
    if (identity !== null && (identity.zombie || identity.start !== record.procStart)) {
      return true
    }
  }
  return false
}

function isNotListeningError(error: unknown): boolean {
  if (error instanceof NotRunning) return true
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code
  return typeof code === 'string' && NOT_LISTENING_CODES.has(code)
}

function isConnectionLost(error: unknown): boolean {
  if (error instanceof ConnectionLost) return true
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code
  return code === 'ECONNRESET' || code === 'EPIPE'
}

async function assertSafeSocketPath(socketPath: string): Promise<boolean> {
  let info: Stats
  try {
    info = await lstat(socketPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
  if (info.isSymbolicLink()) {
    throw new Error(`Refusing to use symlinked control socket at ${socketPath}`)
  }
  if (!info.isSocket() && !info.isFile()) {
    throw new Error(`Refusing to use non-socket control path at ${socketPath}`)
  }
  return true
}

async function probeSocketOrThrow(
  socketPath: string,
  deps: ResolvedLockDeps,
  options: { waitForClosing?: boolean } = {},
): Promise<void> {
  if (deps.platform !== 'win32' && !socketPath.startsWith('\\\\.\\pipe\\')) {
    await assertSafeSocketPath(socketPath)
  }
  const droppedDeadline = deps.now() + DROPPED_RETRY_MS
  for (;;) {
    let pid: number
    try {
      pid = await deps.probeStatus(socketPath, deps.statusTimeoutMs)
    } catch (error) {
      if (isNotListeningError(error)) return
      if (isConnectionLost(error)) {
        if (options.waitForClosing) return
        // A killed daemon's socket still takes connections while a child process that is just
        // starting holds a copy of it, and drops them a moment later.
        if (deps.now() < droppedDeadline) {
          await deps.sleep(deps.retryIntervalMs)
          continue
        }
      }
      // Anything else listens but does not answer as a daemon would, so it is left alone.
      throw new AlreadyRunning(null)
    }
    throw new AlreadyRunning(pid)
  }
}

/**
 * Serializes stale-lock removal per `(dev, ino)` so two concurrent starters that both observe the
 * same stale lock cannot unlink each other's newly created lock file.
 */
async function reclaimStaleLock(
  lockPath: string,
  target: Extract<InspectedLock, { kind: 'file' }>,
  reclaimerRecord: ControlLockRecord,
  currentBootId: string | null,
  deps: ResolvedLockDeps,
): Promise<'reclaimed' | 'busy' | 'retry'> {
  const reclaimPath = `${lockPath}.reclaim.${target.dev}-${target.ino}`
  activeReclaimOwners.add(reclaimerRecord.owner)
  try {
    const created = await tryCreateLockFile(reclaimPath, reclaimerRecord)
    if (created.kind === 'acquired') {
      try {
        const current = await inspectLockFile(lockPath)
        if (
          current.kind === 'file' &&
          current.dev === target.dev &&
          current.ino === target.ino &&
          current.size === target.size &&
          current.mtimeMs === target.mtimeMs &&
          (current.record?.owner ?? null) === (target.record?.owner ?? null)
        ) {
          await rm(lockPath, { force: true })
        }
        return 'reclaimed'
      } finally {
        await removeFileIfSameInode(reclaimPath, created)
      }
    }

    const existing = await inspectLockFile(reclaimPath)
    if (existing.kind === 'missing') return 'retry'
    if (existing.kind === 'invalid_type') return 'busy'
    if (existing.record) {
      const stale = await isLockRecordStale(
        existing.record,
        currentBootId,
        deps,
        activeReclaimOwners,
      )
      if (stale) {
        await removeFileIfSameInode(reclaimPath, { dev: existing.dev, ino: existing.ino })
        return 'retry'
      }
      return 'busy'
    }
    if (deps.now() - existing.mtimeMs >= deps.corruptLockGraceMs) {
      await removeFileIfSameInode(reclaimPath, { dev: existing.dev, ino: existing.ino })
      return 'retry'
    }
    return 'busy'
  } finally {
    activeReclaimOwners.delete(reclaimerRecord.owner)
  }
}

async function acquireControlLock(
  socketPath: string,
  lockPath: string,
  deps: ResolvedLockDeps,
): Promise<{ identity: FileIdentity; owner: string }> {
  const [bootId, procIdentity] = await Promise.all([
    deps.readBootId(),
    deps.readProcessIdentity(deps.pid),
  ])
  const myRecord: ControlLockRecord = {
    pid: deps.pid,
    owner: deps.owner,
    createdAt: deps.now(),
    ...(bootId ? { bootId } : {}),
    ...(procIdentity?.start ? { procStart: procIdentity.start } : {}),
  }

  const startedWaitingAt = deps.now()
  const contentionDeadline = startedWaitingAt + deps.contentionWaitMs
  const corruptDeadline =
    startedWaitingAt + Math.max(deps.contentionWaitMs, deps.corruptLockGraceMs + 250)
  const firstSeenCorrupt = new Map<string, number>()
  let reclaimCount = 0

  for (;;) {
    // Listed before the lock can be seen: another start in this process, which reads its own pid in
    // it, would take it for one left behind.
    activeLockOwners.add(deps.owner)
    let acquired = false
    try {
      const attempt = await tryCreateLockFile(lockPath, myRecord)
      if (attempt.kind === 'acquired') {
        acquired = true
        return { identity: { dev: attempt.dev, ino: attempt.ino }, owner: deps.owner }
      }
    } finally {
      if (!acquired) activeLockOwners.delete(deps.owner)
    }

    const inspected = await inspectLockFile(lockPath)
    if (inspected.kind === 'missing') continue
    if (inspected.kind === 'invalid_type') {
      throw new Error(`Refusing to use non-regular control lock file at ${lockPath}`)
    }

    if (inspected.record) {
      const stale = await isLockRecordStale(inspected.record, bootId, deps, activeLockOwners)
      if (stale) {
        if (reclaimCount >= MAX_STALE_RECLAIMS) {
          throw new Error(`Could not reclaim stale control lock at ${lockPath}`)
        }
        reclaimCount += 1
        const outcome = await reclaimStaleLock(lockPath, inspected, myRecord, bootId, deps)
        if (outcome === 'busy') {
          if (deps.now() >= contentionDeadline) throw new AlreadyRunning(inspected.record.pid)
          await deps.sleep(deps.retryIntervalMs)
        }
        continue
      }

      // Holder appears alive. Probe control.sock: if a daemon answers, fail immediately; if
      // NotRunning, the holder may be mid-startup or mid-release(), so wait briefly and re-check.
      // A holder that drops the request without an answer is closing its socket: wait for it too.
      await probeSocketOrThrow(socketPath, deps, { waitForClosing: true })
      if (deps.now() >= contentionDeadline) {
        throw new AlreadyRunning(inspected.record.pid)
      }
      await deps.sleep(deps.retryIntervalMs)
      continue
    }

    // Unreadable or empty lock file: never override a live daemon, and give fallback writers a
    // short grace period to finish writing before treating it as corrupt/stale.
    await probeSocketOrThrow(socketPath, deps, { waitForClosing: true })
    const key = `${inspected.dev}:${inspected.ino}`
    const firstSeen = firstSeenCorrupt.get(key) ?? deps.now()
    if (!firstSeenCorrupt.has(key)) firstSeenCorrupt.set(key, firstSeen)
    const mtimeElapsed = deps.now() - inspected.mtimeMs
    const observedElapsed = deps.now() - firstSeen
    if (mtimeElapsed >= deps.corruptLockGraceMs || observedElapsed >= deps.corruptLockGraceMs) {
      if (reclaimCount >= MAX_STALE_RECLAIMS) {
        throw new Error(`Could not reclaim corrupt control lock at ${lockPath}`)
      }
      reclaimCount += 1
      const outcome = await reclaimStaleLock(lockPath, inspected, myRecord, bootId, deps)
      if (outcome === 'busy') {
        if (deps.now() >= corruptDeadline) throw new AlreadyRunning(null)
        await deps.sleep(deps.retryIntervalMs)
      }
      continue
    }
    if (deps.now() >= corruptDeadline) throw new AlreadyRunning(null)
    await deps.sleep(deps.retryIntervalMs)
  }
}

async function bindControlSocket(
  socketPath: string,
  serve: (bindPath: string) => Promise<ControlServer>,
  directBind: boolean,
): Promise<{ server: ControlServer; socketIdentity: FileIdentity | null }> {
  const dir = path.dirname(socketPath)
  const sampleStaged = path.join(dir, '.s00000000')
  const canStage = !directBind && Buffer.byteLength(sampleStaged) <= MAX_SOCKET_PATH

  if (canStage) {
    // Binding to a private sibling name and publishing via `link` + `rm(staged)` ensures libuv's
    // `uv__pipe_close` only tries to unlink the already-removed staged name, so `server.close()`
    // can never blindly unlink a newer daemon's socket at `socketPath`.
    for (let attempt = 0; attempt < MAX_STAGED_BIND_ATTEMPTS; attempt += 1) {
      const stagedPath = path.join(dir, `.s${randomBytes(4).toString('hex')}`)
      let server: ControlServer
      try {
        server = await serve(stagedPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') continue
        throw error
      }
      const stagedInfo = await lstat(stagedPath).catch(() => null)
      if (!stagedInfo) {
        // Test stub ignored bindPath; capture socketPath identity if it created one directly.
        const directInfo = await lstat(socketPath).catch(() => null)
        return {
          server,
          socketIdentity:
            directInfo && !directInfo.isSymbolicLink()
              ? { dev: directInfo.dev, ino: directInfo.ino }
              : null,
        }
      }
      try {
        if (stagedInfo.isSocket() || stagedInfo.isFile()) {
          await chmod(stagedPath, SOCKET_FILE_MODE)
        }
        await link(stagedPath, socketPath)
      } catch (error) {
        await server.close().catch(() => undefined)
        await rm(stagedPath, { force: true }).catch(() => undefined)
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'EEXIST') throw new AlreadyRunning(null)
        if (code && HARDLINK_UNSUPPORTED_CODES.has(code)) break
        throw error
      }
      await rm(stagedPath, { force: true }).catch(() => undefined)
      return {
        server,
        socketIdentity: { dev: stagedInfo.dev, ino: stagedInfo.ino },
      }
    }
  }

  let server: ControlServer
  try {
    server = await serve(socketPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') throw new AlreadyRunning(null)
    throw error
  }
  const info = await lstat(socketPath).catch(() => null)
  return {
    server,
    socketIdentity: info && !info.isSymbolicLink() ? { dev: info.dev, ino: info.ino } : null,
  }
}

/**
 * Claims the daemon's control socket under a cross-process lock (POSIX) held until `release()`
 * completes. Throws `AlreadyRunning` when another daemon or listener owns the socket.
 */
export async function claimControlSocket(
  socketPath: string,
  serve: (bindPath: string) => Promise<ControlServer>,
  options: ClaimControlSocketOptions = {},
): Promise<ClaimedControlSocket> {
  const platform = options.platform ?? process.platform
  const deps: ResolvedLockDeps = {
    platform,
    pid: options.pid ?? process.pid,
    owner: options.owner ?? randomUUID(),
    statusTimeoutMs: options.statusTimeoutMs ?? DEFAULT_STATUS_TIMEOUT_MS,
    contentionWaitMs: options.contentionWaitMs ?? DEFAULT_CONTENTION_WAIT_MS,
    corruptLockGraceMs: options.corruptLockGraceMs ?? DEFAULT_CORRUPT_LOCK_GRACE_MS,
    retryIntervalMs: options.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS,
    probeStatus: options.probeStatus ?? defaultProbeStatus,
    isPidAlive: options.isPidAlive ?? defaultIsPidAlive,
    readBootId: options.readBootId ?? (() => defaultReadBootId(platform)),
    readProcessIdentity:
      options.readProcessIdentity ?? ((pid) => defaultReadProcessIdentity(platform, pid)),
    now: options.now ?? (() => Date.now()),
    sleep: options.sleep ?? defaultSleep,
  }

  if (platform === 'win32' || socketPath.startsWith('\\\\.\\pipe\\')) {
    await probeSocketOrThrow(socketPath, deps)
    let server: ControlServer
    try {
      server = await serve(socketPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') throw new AlreadyRunning(null)
      throw error
    }
    let releasing: Promise<void> | null = null
    return {
      server,
      socketPath,
      lockPath: null,
      release: (afterSocketClosed) => {
        releasing ??= (async () => {
          await server.close()
          if (afterSocketClosed) await afterSocketClosed()
        })()
        return releasing
      },
    }
  }

  const lockPath = controlLockPath(socketPath)
  const lock = await acquireControlLock(socketPath, lockPath, deps)

  let server: ControlServer
  let socketIdentity: FileIdentity | null
  try {
    if (options.beforeBind) await options.beforeBind()
    await probeSocketOrThrow(socketPath, deps)
    // Left by a daemon that was killed, or a stray regular file occupying the socket path.
    if (await assertSafeSocketPath(socketPath)) {
      await rm(socketPath, { force: true })
    }
    const bound = await bindControlSocket(socketPath, serve, options.directBind === true)
    server = bound.server
    socketIdentity = bound.socketIdentity
  } catch (error) {
    await releaseLockIfOwned(lockPath, lock.identity, lock.owner)
    throw error
  }

  let releasing: Promise<void> | null = null
  return {
    server,
    socketPath,
    lockPath,
    release: (afterSocketClosed) => {
      releasing ??= (async () => {
        let closeError: unknown = null
        try {
          await server.close()
        } catch (error) {
          closeError = error
        }
        try {
          if (await stillOwnsLock(lockPath, lock.identity, lock.owner)) {
            if (socketIdentity && (await isSameInode(socketPath, socketIdentity))) {
              await rm(socketPath, { force: true })
            }
          }
          if (afterSocketClosed) {
            await afterSocketClosed()
          }
        } finally {
          await releaseLockIfOwned(lockPath, lock.identity, lock.owner)
        }
        if (closeError !== null) throw closeError
      })()
      return releasing
    },
  }
}
