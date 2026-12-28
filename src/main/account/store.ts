// `remote/account.json`: the Kettu account a client signed in to and its refresh token, beside the
// host's private key and kept the same way: encrypted by the system where it can, and in a file
// only the user can read either way. The access token is never written down.

import { randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { lstat, mkdir, open, readFile, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { normalizeDeviceId, REFRESH_RETRY_WINDOW_MS, REFRESH_TIMEOUT_MS } from '@shared/account-api'
import type { IdentityCipher } from '../remote-identity'
import { quarantineFile, readJsonFile, UnreadFileError, writeFileAtomic } from '../json-file'
import { forgetUnread } from '../unread-files'

const VERSION = 1
const DEVICE_ID_VERSION = 1
const FILE_MODE = 0o600
const MAX_STORED_CHARS = 8192

const deviceIdLoads = new Map<string, Promise<string>>()

export interface StoredProfile {
  id: string
  email: string
  name: string | null
  avatarUrl: string | null
}

export interface StoredAccount {
  profile: StoredProfile
  subscription: string
  /** The refresh token as kept: the system's encryption of it in base64, or itself. */
  token: string
  encrypted: boolean
  /** Kept without the system's encryption, as on Linux without a keyring. */
  plainText: boolean
}

export function accountFile(dataPath: string): string {
  return join(dataPath, 'remote', 'account.json')
}

/** Path of the unencrypted stable installation identifier shared across sign-ins on this machine. */
export function accountDeviceIdFile(dataPath: string): string {
  return join(dataPath, 'remote', 'device-id.json')
}

function parseDeviceIdFile(raw: unknown): string | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const { version, deviceId } = raw as Record<string, unknown>
  if (version !== DEVICE_ID_VERSION) return null
  return normalizeDeviceId(deviceId)
}

/**
 * Reads or creates the stable installation identifier stored beside `account.json` without system
 * keychain encryption so upgrades, sign-outs, or keychain resets keep the same device identity.
 */
export function loadAccountDeviceId(
  dataPath: string,
  warn: (message: string) => void = () => {},
): Promise<string> {
  const path = accountDeviceIdFile(dataPath)
  const pending = deviceIdLoads.get(path)
  if (pending) return pending
  const load = (async (): Promise<string> => {
    const read = await readJsonFile(path)
    if (read.kind === 'failed') throw new UnreadFileError(path, read.reason)
    if (read.kind === 'ok') {
      const parsed = parseDeviceIdFile(read.value)
      if (parsed) return parsed
    }
    if (read.kind !== 'missing') {
      warn(
        `${path} is invalid${read.kind === 'unreadable' ? `: ${read.reason}` : ''}; generating a new device id`,
      )
      await quarantineFile(path).catch(() => undefined)
    }
    const created = randomUUID()
    await writeFileAtomic(
      path,
      `${JSON.stringify({ version: DEVICE_ID_VERSION, deviceId: created }, null, 2)}\n`,
      FILE_MODE,
    )
    return created
  })().catch((error: unknown) => {
    deviceIdLoads.delete(path)
    throw error
  })
  deviceIdLoads.set(path, load)
  return load
}

const isText = (value: unknown, max = 1024): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max

const isNullableText = (value: unknown): value is string | null =>
  value === null || isText(value, 2048)

function parse(raw: unknown): StoredAccount | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const { version, profile, subscription, token, encrypted, plainText } = raw as Record<
    string,
    unknown
  >
  if (version !== VERSION || typeof encrypted !== 'boolean' || typeof plainText !== 'boolean') {
    return null
  }
  if (!isText(token, MAX_STORED_CHARS) || !isText(subscription, 64)) return null
  if (typeof profile !== 'object' || profile === null) return null
  const { id, email, name, avatarUrl } = profile as Record<string, unknown>
  if (!isText(id) || !isText(email) || !isNullableText(name) || !isNullableText(avatarUrl)) {
    return null
  }
  return {
    profile: { id, email, name, avatarUrl },
    subscription,
    token,
    encrypted,
    plainText,
  }
}

/**
 * The stored account, or null when none is; a file that is not one is moved aside. Rejects with an
 * `UnreadFileError` when it could not be read, which does not mean signed out.
 */
export async function readAccount(
  path: string,
  warn: (message: string) => void,
): Promise<StoredAccount | null> {
  const read = await readJsonFile(path)
  if (read.kind === 'missing') return null
  if (read.kind === 'failed') throw new UnreadFileError(path, read.reason)
  if (read.kind === 'ok') {
    const version = (read.value as { version?: unknown } | null)?.version
    if (typeof version === 'number' && version > VERSION) {
      warn(`${path} is from a newer version of Kettu; signed out until signing in again`)
      return null
    }
  }
  const stored = read.kind === 'ok' ? parse(read.value) : null
  if (stored) return stored
  warn(`${path} is invalid${read.kind === 'unreadable' ? `: ${read.reason}` : ''}; signed out`)
  warn(`Moved the invalid file to ${await quarantineFile(path)}`)
  return null
}

/** The refresh token kept as the system can keep it. */
export async function sealToken(
  token: string,
  cipher: IdentityCipher,
): Promise<Pick<StoredAccount, 'token' | 'encrypted' | 'plainText'>> {
  const encrypted = await cipher.available()
  return {
    token: encrypted ? (await cipher.encrypt(token)).toString('base64') : token,
    encrypted,
    plainText: !encrypted || cipher.plainText(),
  }
}

export async function openToken(stored: StoredAccount, cipher: IdentityCipher): Promise<string> {
  if (!stored.encrypted) return stored.token
  const { result } = await cipher.decrypt(Buffer.from(stored.token, 'base64'))
  return result
}

export async function writeAccount(path: string, stored: StoredAccount): Promise<void> {
  const file = { version: VERSION, ...stored }
  await writeFileAtomic(path, `${JSON.stringify(file, null, 2)}\n`, FILE_MODE)
  forgetUnread(path)
}

export type AccountPeekResult =
  | { kind: 'ok'; account: StoredAccount }
  | { kind: 'missing' }
  | { kind: 'newer-version' }
  | { kind: 'unreadable' }

/**
 * Reads the stored account without quarantining on transient read errors, for re-checking whether
 * another process rotated or removed the refresh token before a refresh attempt.
 */
export async function peekAccount(path: string): Promise<AccountPeekResult> {
  const read = await readJsonFile(path)
  if (read.kind === 'missing') return { kind: 'missing' }
  if (read.kind !== 'ok') return { kind: 'unreadable' }
  const version = (read.value as { version?: unknown } | null)?.version
  if (typeof version === 'number' && version > VERSION) return { kind: 'newer-version' }
  const stored = parse(read.value)
  return stored ? { kind: 'ok', account: stored } : { kind: 'unreadable' }
}

const O_NOFOLLOW_FLAG =
  process.platform !== 'win32' && typeof fsConstants.O_NOFOLLOW === 'number'
    ? fsConstants.O_NOFOLLOW
    : 0

const REFRESH_LOCK_RETRY_MS = 50
/**
 * Covers the full refresh retry window plus one final HTTP refresh timeout and persistence margin
 * so concurrent local processes wait for a live holder instead of timing out early.
 */
export const REFRESH_LOCK_WAIT_MS = REFRESH_RETRY_WINDOW_MS + REFRESH_TIMEOUT_MS + 10_000
export const REFRESH_LOCK_STALE_MS = 180_000
const REFRESH_LOCK_CORRUPT_GRACE_MS = 2_000

const inProcessRefreshLocks = new Map<string, Promise<void>>()
const activeRefreshLockOwners = new Set<string>()

export interface AccountRefreshLockOptions {
  /** Maximum time to wait for another process to release the lock (defaults to `REFRESH_LOCK_WAIT_MS`). */
  waitMs?: number
  /** Age without heartbeat after which a lock file is treated as stale (defaults to `REFRESH_LOCK_STALE_MS`). */
  staleMs?: number
  /** Polling delay between retries in milliseconds (default 50ms). */
  retryMs?: number
  /** Optional heartbeat interval while holding the lock in milliseconds (disabled by default). */
  heartbeatMs?: number
  /** Grace window before an unreadable or empty lock file is reclaimed as corrupt (default 2s). */
  corruptGraceMs?: number
  /** Optional clock override for deterministic tests. */
  now?: () => number
  /** Optional abort signal to cancel waiting for lock acquisition (never interrupts after acquire). */
  signal?: AbortSignal
  /** Optional PID liveness check override for deterministic cross-process tests. */
  isPidRunning?: (pid: number) => boolean
}

/** Raised when the cross-process account refresh lock cannot be acquired (fail-closed). */
export class AccountRefreshLockError extends Error {
  readonly code: string

  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'AccountRefreshLockError'
    this.code = code
  }
}

interface RefreshLockRecord {
  pid: number
  owner: string
  createdAt: number
  updatedAt: number
}

interface RefreshLockIdentity {
  dev: number
  ino: number
  createdAt: number
}

function refreshLockKey(path: string): string {
  const resolved = resolve(path)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isPidRunning(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function parseRefreshLockRecord(raw: string): RefreshLockRecord | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof parsed.pid === 'number' &&
      Number.isSafeInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.owner === 'string' &&
      parsed.owner.length > 0 &&
      typeof parsed.createdAt === 'number' &&
      Number.isFinite(parsed.createdAt)
    ) {
      const updatedAt =
        typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
          ? parsed.updatedAt
          : parsed.createdAt
      return {
        pid: parsed.pid,
        owner: parsed.owner,
        createdAt: parsed.createdAt,
        updatedAt,
      }
    }
  } catch {
    // Handled as corrupt/incomplete by caller.
  }
  return null
}

async function readRefreshLockText(lockPath: string): Promise<string | null> {
  let handle
  try {
    handle = await open(lockPath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG)
  } catch {
    return null
  }
  try {
    return await handle.readFile('utf8')
  } catch {
    return null
  } finally {
    await handle.close().catch(() => undefined)
  }
}

async function createRefreshLockFile(
  lockPath: string,
  payload: string,
): Promise<{ acquired: true; dev: number; ino: number } | { acquired: false }> {
  let handle
  try {
    handle = await open(lockPath, 'wx', FILE_MODE)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { acquired: false }
    throw error
  }
  try {
    await handle.writeFile(payload, 'utf8')
    const info = await handle.stat()
    return { acquired: true, dev: info.dev, ino: info.ino }
  } catch (error) {
    await rm(lockPath, { force: true }).catch(() => undefined)
    throw error
  } finally {
    await handle.close().catch(() => undefined)
  }
}

async function reclaimStaleRefreshLock(
  lockPath: string,
  target: { dev: number; ino: number; owner: string | null },
  staleMs: number,
  corruptGraceMs: number,
  now: () => number,
): Promise<boolean> {
  const reclaimPath = `${lockPath}.reclaim.${target.dev}-${target.ino}`
  let handle
  try {
    handle = await open(reclaimPath, 'wx', FILE_MODE)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false
    const info = await lstat(reclaimPath).catch(() => null)
    if (info?.isFile() && now() - info.mtimeMs >= Math.min(staleMs, corruptGraceMs)) {
      await rm(reclaimPath, { force: true }).catch(() => undefined)
    }
    return false
  }
  try {
    await handle.close().catch(() => undefined)
    let current
    try {
      current = await lstat(lockPath)
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT'
    }
    if (current.isFile() && current.dev === target.dev && current.ino === target.ino) {
      const raw = await readRefreshLockText(lockPath)
      const currentOwner = raw ? (parseRefreshLockRecord(raw)?.owner ?? null) : null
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
    await rm(reclaimPath, { force: true }).catch(() => undefined)
  }
}

function lockAbortedError(lockPath: string, reason: unknown): AccountRefreshLockError {
  return new AccountRefreshLockError(
    `Aborted while waiting for account refresh lock on ${lockPath}`,
    'ELOCKABORTED',
    { cause: reason },
  )
}

function sleepAbortable(ms: number, lockPath: string, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(lockAbortedError(lockPath, signal.reason))
  }
  // Keep the wait timer ref'd so a short-lived CLI waiting for a refresh lock does not drain its
  // event loop and exit before work runs.
  return new Promise<void>((resolveSleep, rejectSleep) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      rejectSleep(lockAbortedError(lockPath, signal?.reason))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolveSleep()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function acquireRefreshLockFile(
  lockPath: string,
  owner: string,
  options: AccountRefreshLockOptions,
): Promise<RefreshLockIdentity> {
  const now = options.now ?? Date.now
  const waitMs = options.waitMs ?? REFRESH_LOCK_WAIT_MS
  const staleMs = options.staleMs ?? REFRESH_LOCK_STALE_MS
  const retryMs = Math.max(1, options.retryMs ?? REFRESH_LOCK_RETRY_MS)
  const corruptGraceMs = options.corruptGraceMs ?? REFRESH_LOCK_CORRUPT_GRACE_MS
  const checkPidRunning = options.isPidRunning ?? isPidRunning
  const signal = options.signal

  if (signal?.aborted) {
    throw lockAbortedError(lockPath, signal.reason)
  }

  try {
    await mkdir(dirname(lockPath), { recursive: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code ?? 'ELOCKFAILED'
    throw new AccountRefreshLockError(
      `Could not prepare directory for account refresh lock ${lockPath}: ${(error as Error).message}`,
      code,
      { cause: error },
    )
  }

  const deadline = now() + waitMs
  let corruptKey: string | null = null
  let corruptFirstSeenAt = 0

  for (;;) {
    if (signal?.aborted) {
      throw lockAbortedError(lockPath, signal.reason)
    }
    const createdAt = now()
    const payload = JSON.stringify({
      pid: process.pid,
      owner,
      createdAt,
      updatedAt: createdAt,
    })
    let attempt: { acquired: true; dev: number; ino: number } | { acquired: false }
    try {
      attempt = await createRefreshLockFile(lockPath, payload)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code ?? 'ELOCKFAILED'
      throw new AccountRefreshLockError(
        `Could not acquire account refresh lock ${lockPath}: ${(error as Error).message}`,
        code,
        { cause: error },
      )
    }
    if (attempt.acquired) {
      return { dev: attempt.dev, ino: attempt.ino, createdAt }
    }

    let info
    try {
      info = await lstat(lockPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        if (now() < deadline) continue
        throw new AccountRefreshLockError(
          `Timed out waiting for account refresh lock on ${lockPath}`,
          'ELOCKTIMEOUT',
        )
      }
      const code = (error as NodeJS.ErrnoException | null)?.code ?? 'ELOCKFAILED'
      throw new AccountRefreshLockError(
        `Could not inspect account refresh lock ${lockPath}: ${(error as Error).message}`,
        code,
        { cause: error },
      )
    }
    if (!info.isFile()) {
      throw new AccountRefreshLockError(
        `Refusing non-file account refresh lock at ${lockPath}`,
        'ELOCKINVALID',
      )
    }

    const raw = await readRefreshLockText(lockPath)
    const record = raw ? parseRefreshLockRecord(raw) : null
    const currentNow = now()

    let stale: boolean
    if (record) {
      corruptKey = null
      stale =
        !activeRefreshLockOwners.has(record.owner) &&
        (record.pid === process.pid ||
          !checkPidRunning(record.pid) ||
          currentNow - record.updatedAt >= staleMs)
    } else {
      const key = `${info.dev}:${info.ino}`
      if (corruptKey !== key) {
        corruptKey = key
        corruptFirstSeenAt = currentNow
      }
      const mtimeAge = currentNow - info.mtimeMs
      const observedAge = currentNow - corruptFirstSeenAt
      stale = mtimeAge >= corruptGraceMs || observedAge >= corruptGraceMs
    }

    if (stale) {
      const reclaimed = await reclaimStaleRefreshLock(
        lockPath,
        { dev: info.dev, ino: info.ino, owner: record?.owner ?? null },
        staleMs,
        corruptGraceMs,
        now,
      )
      if (reclaimed) {
        if (now() < deadline) continue
        throw new AccountRefreshLockError(
          `Timed out waiting for account refresh lock on ${lockPath}`,
          'ELOCKTIMEOUT',
        )
      }
    }

    const remaining = deadline - now()
    if (remaining <= 0) {
      throw new AccountRefreshLockError(
        `Timed out waiting for account refresh lock on ${lockPath}`,
        'ELOCKTIMEOUT',
      )
    }
    await sleepAbortable(Math.min(retryMs, remaining), lockPath, signal)
  }
}

async function heartbeatRefreshLockFile(
  lockPath: string,
  owner: string,
  identity: RefreshLockIdentity,
  now: () => number,
): Promise<boolean> {
  let handle
  try {
    handle = await open(lockPath, fsConstants.O_RDWR | O_NOFOLLOW_FLAG)
  } catch {
    return false
  }
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.dev !== identity.dev || info.ino !== identity.ino) {
      return false
    }
    const raw = await handle.readFile('utf8')
    if (parseRefreshLockRecord(raw)?.owner !== owner) return false
    const payload = JSON.stringify({
      pid: process.pid,
      owner,
      createdAt: identity.createdAt,
      updatedAt: now(),
    })
    await handle.truncate(0)
    await handle.write(payload, 0, 'utf8')
    return true
  } catch {
    return false
  } finally {
    await handle.close().catch(() => undefined)
  }
}

async function releaseRefreshLockFile(
  lockPath: string,
  owner: string,
  identity: RefreshLockIdentity,
): Promise<void> {
  try {
    const info = await lstat(lockPath)
    if (!info.isFile()) return
    if (info.dev === identity.dev && info.ino === identity.ino) {
      await rm(lockPath, { force: true }).catch(() => undefined)
      return
    }
    const raw = await readFile(lockPath, 'utf8')
    if (parseRefreshLockRecord(raw)?.owner === owner) {
      await rm(lockPath, { force: true }).catch(() => undefined)
    }
  } catch {
    // Already removed.
  }
}

/**
 * Serializes refresh-token exchanges targeting the same `account.json` both in-process and across
 * separate local processes (e.g. daemon + CLI) so two callers never spend the same refresh token.
 * Fails closed with `AccountRefreshLockError` if the lock cannot be acquired; never runs `work`
 * unlocked while another live process may still be rotating the refresh token.
 */
export async function withAccountRefreshLock<T>(
  path: string,
  work: () => Promise<T>,
  options: AccountRefreshLockOptions = {},
): Promise<T> {
  const lockPath = `${path}.refresh.lock`
  if (options.signal?.aborted) {
    throw lockAbortedError(lockPath, options.signal.reason)
  }
  const key = refreshLockKey(path)
  const previous = inProcessRefreshLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolveLock) => {
    release = resolveLock
  })
  const queued = previous.then(() => current)
  inProcessRefreshLocks.set(key, queued)
  await previous
  const owner = randomUUID()
  const now = options.now ?? Date.now
  const heartbeatMs = options.heartbeatMs ?? 0
  let identity: RefreshLockIdentity | null = null
  const heartbeat: {
    active: boolean
    timer: ReturnType<typeof setTimeout> | null
    inFlight: Promise<void> | null
  } = {
    active: false,
    timer: null,
    inFlight: null,
  }

  const scheduleHeartbeat = (): void => {
    if (!heartbeat.active || !identity || !(heartbeatMs > 0 && Number.isFinite(heartbeatMs))) return
    const activeIdentity = identity
    heartbeat.timer = setTimeout(() => {
      heartbeat.timer = null
      if (!heartbeat.active) return
      const pulse = heartbeatRefreshLockFile(lockPath, owner, activeIdentity, now)
        .then((kept) => {
          if (kept && heartbeat.active) scheduleHeartbeat()
        })
        .catch(() => undefined)
        .finally(() => {
          if (heartbeat.inFlight === pulse) heartbeat.inFlight = null
        })
      heartbeat.inFlight = pulse
    }, heartbeatMs)
    heartbeat.timer.unref?.()
  }

  try {
    identity = await acquireRefreshLockFile(lockPath, owner, options)
    activeRefreshLockOwners.add(owner)
    heartbeat.active = true
    scheduleHeartbeat()
    return await work()
  } finally {
    heartbeat.active = false
    if (heartbeat.timer !== null) {
      clearTimeout(heartbeat.timer)
      heartbeat.timer = null
    }
    if (heartbeat.inFlight) {
      await heartbeat.inFlight.catch(() => undefined)
    }
    activeRefreshLockOwners.delete(owner)
    if (identity) await releaseRefreshLockFile(lockPath, owner, identity)
    release()
    if (inProcessRefreshLocks.get(key) === queued) inProcessRefreshLocks.delete(key)
  }
}

export async function removeAccount(path: string): Promise<void> {
  await rm(path, { force: true })
}
