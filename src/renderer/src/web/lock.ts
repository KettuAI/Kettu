// Browser-local encrypted lock screen vault for all three web client builds (self-hosted relay,
// hosted app.kettu.sh, and host-served direct).
//
// Security model:
// - Enabling lock creates a random 256-bit DEK and wraps it with a KEK derived from the user's
//   password (PBKDF2-SHA256 + AES-256-GCM).
// - All paired host records (`device.host`, `hosted.hosts:*`) and the hosted OAuth refresh record
//   (`hosted.account`) are atomically encrypted at rest with the DEK, while the device's X25519
//   private key stays intact as a non-extractable WebCrypto CryptoKey (no re-pairing required).
// - While unlocked, the ephemeral DEK lives in module memory and this tab's `sessionStorage`:
//   same-tab F5 refreshes stay unlocked, while manual lock, idle timeout, closing the tab, or
//   opening a new tab require entering the password again.
// - Cross-tab BroadcastChannel + localStorage fallback immediately locks every other open tab on
//   the same origin when any tab locks.

import type { WebLockState, WebLockTimeoutMinutes } from '@shared/ipc'
import {
  IV_BYTES,
  KEY_BYTES,
  PBKDF2_ITERATIONS,
  SALT_BYTES,
  defaultCryptoBackend,
  isLockedEnvelope,
  openJsonValue,
  randomBytes,
  sealJsonValue,
  type LockCryptoBackend,
} from './lock-crypto'
import { getActiveLockKey, readSessionLockKey, setActiveLockKey } from './lock-session'
import {
  HOSTED_STORE,
  applyProtectedSnapshot,
  clearAll,
  readProtectedSnapshot,
  run,
  type ProtectedStorageBatch,
  type ProtectedStorageSnapshot,
} from './storage'
import { unsubscribePush } from './push'
import { clearPushStore } from './push-store'

export const WEB_LOCK_HEADER_KEY = 'webLock'
export const WEB_LOCK_META_KEY = 'webLockMeta'
export const WEB_LOCK_CHANNEL = 'kettu.webLock'
export const WEB_LOCK_SIGNAL_KEY = 'kettu.webLock.signal'
export const MIN_LOCK_PASSWORD_LENGTH = 4
export const MAX_LOCK_PASSWORD_LENGTH = 256
export const WEB_LOCK_TIMEOUTS: readonly WebLockTimeoutMinutes[] = [0, 5, 15, 30]

const VERIFIER_PLAINTEXT = new TextEncoder().encode('kettu-web-lock-v1')

/** IndexedDB header describing the browser lock configuration and wrapped DEK. */
export interface WebLockHeader {
  version: 1
  salt: Uint8Array
  iterations: number
  iv: Uint8Array
  wrappedKey: Uint8Array
  verifierIv: Uint8Array
  verifier: Uint8Array
  autoLockMinutes: WebLockTimeoutMinutes
}

/** Persistent brute-force backoff state stored alongside the lock header. */
export interface WebLockAttemptMeta {
  attempts: number
  lockedUntil: number
}

export type WebLockErrorCode =
  'invalid_password' | 'wrong_password' | 'cooldown' | 'not_enabled' | 'already_enabled' | 'locked'

export class WebLockError extends Error {
  constructor(
    readonly code: WebLockErrorCode,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message)
    this.name = 'WebLockError'
  }
}

export interface WebLockSignal {
  type: 'lock' | 'changed' | 'reset'
  from: string
  at: number
  state?: WebLockState
}

/** Injectable persistence & runtime environment so unit tests run cleanly without IndexedDB. */
export interface WebLockEnv {
  readHeader(): Promise<WebLockHeader | null>
  writeHeader(header: WebLockHeader): Promise<void>
  readMeta(): Promise<WebLockAttemptMeta>
  writeMeta(meta: WebLockAttemptMeta): Promise<void>
  readSnapshot(): Promise<ProtectedStorageSnapshot>
  applySnapshot(batch: ProtectedStorageBatch): Promise<void>
  session: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null
  local: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null
  backend?: LockCryptoBackend
  iterations?: number
  now?: () => number
  broadcast?: (signal: WebLockSignal) => void
  onSignal?: (listener: (signal: WebLockSignal) => void) => () => void
  clearEverything?: () => Promise<void>
}

export function isWebLockTimeout(value: unknown): value is WebLockTimeoutMinutes {
  return value === 0 || value === 5 || value === 15 || value === 30
}

export function normalizeTimeout(value: unknown): WebLockTimeoutMinutes {
  return isWebLockTimeout(value) ? value : 15
}

export function isWebLockHeader(value: unknown): value is WebLockHeader {
  if (typeof value !== 'object' || value === null) return false
  const h = value as Partial<WebLockHeader>
  return (
    h.version === 1 &&
    h.salt instanceof Uint8Array &&
    h.salt.length === SALT_BYTES &&
    typeof h.iterations === 'number' &&
    h.iterations > 0 &&
    h.iv instanceof Uint8Array &&
    h.iv.length === IV_BYTES &&
    h.wrappedKey instanceof Uint8Array &&
    h.wrappedKey.length >= KEY_BYTES + 16 &&
    h.verifierIv instanceof Uint8Array &&
    h.verifierIv.length === IV_BYTES &&
    h.verifier instanceof Uint8Array &&
    h.verifier.length >= 16 &&
    isWebLockTimeout(h.autoLockMinutes)
  )
}

function parseMeta(value: unknown): WebLockAttemptMeta {
  if (typeof value !== 'object' || value === null) return { attempts: 0, lockedUntil: 0 }
  const raw = value as Partial<WebLockAttemptMeta>
  const attempts =
    typeof raw.attempts === 'number' && Number.isFinite(raw.attempts) && raw.attempts > 0
      ? Math.floor(raw.attempts)
      : 0
  const lockedUntil =
    typeof raw.lockedUntil === 'number' && Number.isFinite(raw.lockedUntil) && raw.lockedUntil > 0
      ? raw.lockedUntil
      : 0
  return { attempts, lockedUntil }
}

/** Exponential cooldown after consecutive failed unlocks (5th=5s, 6th=15s, 7th=30s, 8+=60s). */
export function cooldownMsForAttempts(attempts: number): number {
  if (attempts < 5) return 0
  if (attempts === 5) return 5_000
  if (attempts === 6) return 15_000
  if (attempts === 7) return 30_000
  return 60_000
}

export function validateLockPassword(password: string): void {
  if (
    typeof password !== 'string' ||
    password.length < MIN_LOCK_PASSWORD_LENGTH ||
    password.length > MAX_LOCK_PASSWORD_LENGTH
  ) {
    throw new WebLockError(
      'invalid_password',
      `Password must be between ${MIN_LOCK_PASSWORD_LENGTH} and ${MAX_LOCK_PASSWORD_LENGTH} characters.`,
    )
  }
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!
  return diff === 0
}

function makeTabId(): string {
  const bytes = randomBytes(8)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

function safeStorage(kind: 'localStorage' | 'sessionStorage'): Storage | null {
  try {
    return typeof window !== 'undefined' ? window[kind] : null
  } catch {
    return null
  }
}

export function createBrowserLockEnv(): WebLockEnv {
  const channel =
    typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(WEB_LOCK_CHANNEL) : null
  const local = safeStorage('localStorage')
  const session = safeStorage('sessionStorage')

  return {
    async readHeader() {
      const raw = await run('readonly', (store) => store.get(WEB_LOCK_HEADER_KEY), HOSTED_STORE)
      return isWebLockHeader(raw) ? raw : null
    },
    async writeHeader(header) {
      await run('readwrite', (store) => store.put(header, WEB_LOCK_HEADER_KEY), HOSTED_STORE)
    },
    async readMeta() {
      const raw = await run('readonly', (store) => store.get(WEB_LOCK_META_KEY), HOSTED_STORE)
      return parseMeta(raw)
    },
    async writeMeta(meta) {
      await run('readwrite', (store) => store.put(meta, WEB_LOCK_META_KEY), HOSTED_STORE)
    },
    readSnapshot: readProtectedSnapshot,
    applySnapshot: applyProtectedSnapshot,
    session,
    local,
    broadcast(signal) {
      try {
        channel?.postMessage(signal)
      } catch {
        // Ignore closed channel errors.
      }
      try {
        local?.setItem(WEB_LOCK_SIGNAL_KEY, JSON.stringify(signal))
      } catch {
        // Ignore storage quota / privacy mode errors.
      }
    },
    onSignal(listener) {
      const seen = new Set<string>()
      const emit = (signal: WebLockSignal): void => {
        const dedup = `${signal.from}:${signal.at}:${signal.type}`
        if (seen.has(dedup)) return
        seen.add(dedup)
        if (seen.size > 64) {
          const first = seen.values().next().value
          if (first) seen.delete(first)
        }
        listener(signal)
      }
      const onChannel = (event: MessageEvent): void => {
        const data = event.data as Partial<WebLockSignal> | null
        if (data && typeof data.type === 'string' && typeof data.from === 'string') {
          emit(data as WebLockSignal)
        }
      }
      const onStorage = (event: StorageEvent): void => {
        if (event.key !== WEB_LOCK_SIGNAL_KEY || !event.newValue) return
        try {
          const data = JSON.parse(event.newValue) as Partial<WebLockSignal> | null
          if (data && typeof data.type === 'string' && typeof data.from === 'string') {
            emit(data as WebLockSignal)
          }
        } catch {
          // Ignore malformed storage events.
        }
      }
      channel?.addEventListener('message', onChannel)
      if (typeof window !== 'undefined') window.addEventListener('storage', onStorage)
      return () => {
        channel?.removeEventListener('message', onChannel)
        if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage)
      }
    },
    async clearEverything() {
      await unsubscribePush().catch(() => {})
      await Promise.all([clearAll(), clearPushStore()]).catch((error: unknown) =>
        console.error('Could not clear IndexedDB', error),
      )
      try {
        localStorage.clear()
        sessionStorage.clear()
      } catch {
        // Ignore storage errors in restricted contexts.
      }
      const workers = (await navigator.serviceWorker?.getRegistrations?.().catch(() => [])) ?? []
      await Promise.all(workers.map((worker) => worker.unregister()))
    },
  }
}

export class WebLockManager {
  readonly tabId = makeTabId()
  private readonly changeListeners = new Set<(state: WebLockState) => void>()
  private readonly lockListeners = new Set<() => void>()
  private readonly resetListeners = new Set<() => void>()
  private stopSignals: (() => void) | null = null
  private lastState: WebLockState = { enabled: false, autoLockMinutes: 15 }

  constructor(private readonly env: WebLockEnv = createBrowserLockEnv()) {
    this.stopSignals =
      this.env.onSignal?.((signal) => {
        if (signal.from === this.tabId) return
        if (signal.type === 'lock') {
          setActiveLockKey(null, this.env.session)
          if (signal.state) this.publishState(signal.state)
          for (const listener of this.lockListeners) listener()
        } else if (signal.type === 'changed' && signal.state) {
          if (!signal.state.enabled) {
            setActiveLockKey(null, this.env.session)
          }
          this.publishState(signal.state)
        } else if (signal.type === 'reset') {
          setActiveLockKey(null, this.env.session)
          this.publishState({ enabled: false, autoLockMinutes: 15 })
          for (const listener of this.resetListeners) listener()
        }
      }) ?? null
  }

  dispose(): void {
    this.stopSignals?.()
    this.stopSignals = null
    this.changeListeners.clear()
    this.lockListeners.clear()
    this.resetListeners.clear()
  }

  private now(): number {
    return this.env.now ? this.env.now() : Date.now()
  }

  private async crypto(): Promise<LockCryptoBackend> {
    return this.env.backend ?? defaultCryptoBackend()
  }

  private iterations(): number {
    return this.env.iterations ?? PBKDF2_ITERATIONS
  }

  private publishState(state: WebLockState): void {
    this.lastState = state
    for (const listener of this.changeListeners) listener(state)
  }

  private broadcast(type: WebLockSignal['type'], state?: WebLockState): void {
    this.env.broadcast?.({
      type,
      from: this.tabId,
      at: this.now(),
      ...(state ? { state } : {}),
    })
  }

  onChanged(listener: (state: WebLockState) => void): () => void {
    this.changeListeners.add(listener)
    return () => this.changeListeners.delete(listener)
  }

  onLocked(listener: () => void): () => void {
    this.lockListeners.add(listener)
    return () => this.lockListeners.delete(listener)
  }

  onReset(listener: () => void): () => void {
    this.resetListeners.add(listener)
    return () => this.resetListeners.delete(listener)
  }

  async getState(): Promise<WebLockState> {
    const header = await this.env.readHeader()
    const state: WebLockState = header
      ? { enabled: true, autoLockMinutes: header.autoLockMinutes }
      : { enabled: false, autoLockMinutes: 15 }
    this.lastState = state
    return state
  }

  /**
   * Checks lock status at page boot:
   * - If lock is disabled, ensures active key is null and returns `'disabled'`.
   * - If lock is enabled and this tab's `sessionStorage` holds a valid DEK matching the header
   *   verifier, activates the key in memory and returns `'unlocked'` (same-tab F5 refresh).
   * - Otherwise clears any stale session key and returns `'locked'`.
   */
  async checkBootState(): Promise<'disabled' | 'unlocked' | 'locked'> {
    const header = await this.env.readHeader()
    if (!header) {
      setActiveLockKey(null, this.env.session)
      this.publishState({ enabled: false, autoLockMinutes: 15 })
      return 'disabled'
    }
    this.publishState({ enabled: true, autoLockMinutes: header.autoLockMinutes })
    const candidate = readSessionLockKey(this.env.session)
    if (candidate && (await this.verifyDek(header, candidate))) {
      setActiveLockKey(candidate, this.env.session)
      return 'unlocked'
    }
    setActiveLockKey(null, this.env.session)
    return 'locked'
  }

  async getCooldownRemainingMs(): Promise<number> {
    const meta = await this.env.readMeta()
    return Math.max(0, meta.lockedUntil - this.now())
  }

  private async verifyDek(header: WebLockHeader, dek: Uint8Array): Promise<boolean> {
    try {
      const backend = await this.crypto()
      const decrypted = await backend.decrypt(dek, header.verifierIv, header.verifier)
      return equalBytes(decrypted, VERIFIER_PLAINTEXT)
    } catch {
      return false
    }
  }

  private async unwrapDekWithPassword(
    header: WebLockHeader,
    password: string,
  ): Promise<Uint8Array> {
    const meta = await this.env.readMeta()
    const remaining = meta.lockedUntil - this.now()
    if (remaining > 0) {
      throw new WebLockError('cooldown', 'Too many failed unlock attempts.', remaining)
    }
    const backend = await this.crypto()
    try {
      const kek = await backend.deriveKey(password, header.salt, header.iterations)
      const dek = await backend.decrypt(kek, header.iv, header.wrappedKey)
      if (dek.length !== KEY_BYTES || !(await this.verifyDek(header, dek))) {
        throw new Error('verifier mismatch')
      }
      if (meta.attempts > 0 || meta.lockedUntil > 0) {
        await this.env.writeMeta({ attempts: 0, lockedUntil: 0 })
      }
      return dek
    } catch {
      const nextAttempts = meta.attempts + 1
      const cooldown = cooldownMsForAttempts(nextAttempts)
      const lockedUntil = cooldown > 0 ? this.now() + cooldown : 0
      await this.env.writeMeta({ attempts: nextAttempts, lockedUntil })
      if (cooldown > 0) {
        throw new WebLockError('cooldown', 'Too many failed unlock attempts.', cooldown)
      }
      throw new WebLockError('wrong_password', 'Incorrect lock password.')
    }
  }

  async unlock(password: string): Promise<void> {
    const header = await this.env.readHeader()
    if (!header) {
      setActiveLockKey(null, this.env.session)
      return
    }
    const dek = await this.unwrapDekWithPassword(header, password)
    setActiveLockKey(dek, this.env.session)
    this.publishState({ enabled: true, autoLockMinutes: header.autoLockMinutes })
  }

  async enable(password: string, autoLockMinutes: WebLockTimeoutMinutes = 15): Promise<void> {
    validateLockPassword(password)
    const existing = await this.env.readHeader()
    if (existing) {
      throw new WebLockError('already_enabled', 'Browser lock is already enabled.')
    }
    const timeout = normalizeTimeout(autoLockMinutes)
    const backend = await this.crypto()
    const dek = randomBytes(KEY_BYTES)
    const salt = randomBytes(SALT_BYTES)
    const iterations = this.iterations()
    const kek = await backend.deriveKey(password, salt, iterations)
    const iv = randomBytes(IV_BYTES)
    const wrappedKey = await backend.encrypt(kek, iv, dek)
    const verifierIv = randomBytes(IV_BYTES)
    const verifier = await backend.encrypt(dek, verifierIv, VERIFIER_PLAINTEXT)

    const header: WebLockHeader = {
      version: 1,
      salt,
      iterations,
      iv,
      wrappedKey,
      verifierIv,
      verifier,
      autoLockMinutes: timeout,
    }

    // Read all existing protected records before encrypting outside the transaction.
    const snapshot = await this.env.readSnapshot()
    const batch: ProtectedStorageBatch = {
      hostedPuts: [
        { key: WEB_LOCK_HEADER_KEY, value: header },
        { key: WEB_LOCK_META_KEY, value: { attempts: 0, lockedUntil: 0 } },
      ],
    }

    if (
      snapshot.device &&
      snapshot.device.host !== null &&
      !isLockedEnvelope(snapshot.device.host)
    ) {
      batch.device = {
        key: snapshot.device.key,
        host: await sealJsonValue(dek, snapshot.device.host, backend),
      }
    }
    if (snapshot.account !== undefined && !isLockedEnvelope(snapshot.account)) {
      batch.hostedPuts!.push({
        key: 'account',
        value: await sealJsonValue(dek, snapshot.account, backend),
      })
    }
    for (const entry of snapshot.hosts) {
      if (!isLockedEnvelope(entry.value)) {
        batch.hostedPuts!.push({
          key: entry.key,
          value: await sealJsonValue(dek, entry.value, backend),
        })
      }
    }

    await this.env.applySnapshot(batch)
    setActiveLockKey(dek, this.env.session)
    const nextState: WebLockState = { enabled: true, autoLockMinutes: timeout }
    this.publishState(nextState)
    // Lock any other already-open tabs in this browser so they cannot stay unlocked without DEK.
    this.broadcast('lock', nextState)
  }

  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    validateLockPassword(newPassword)
    const header = await this.env.readHeader()
    if (!header) {
      throw new WebLockError('not_enabled', 'Browser lock is not enabled.')
    }
    const dek = await this.unwrapDekWithPassword(header, currentPassword)
    const backend = await this.crypto()
    const salt = randomBytes(SALT_BYTES)
    const iterations = this.iterations()
    const kek = await backend.deriveKey(newPassword, salt, iterations)
    const iv = randomBytes(IV_BYTES)
    const wrappedKey = await backend.encrypt(kek, iv, dek)
    const nextHeader: WebLockHeader = {
      ...header,
      salt,
      iterations,
      iv,
      wrappedKey,
    }
    await this.env.writeHeader(nextHeader)
    setActiveLockKey(dek, this.env.session)
  }

  async disable(currentPassword: string): Promise<void> {
    const header = await this.env.readHeader()
    if (!header) {
      throw new WebLockError('not_enabled', 'Browser lock is not enabled.')
    }
    const dek = await this.unwrapDekWithPassword(header, currentPassword)
    const backend = await this.crypto()
    const snapshot = await this.env.readSnapshot()
    const batch: ProtectedStorageBatch = {
      hostedPuts: [],
      hostedDeletes: [WEB_LOCK_HEADER_KEY, WEB_LOCK_META_KEY],
    }

    if (snapshot.device && isLockedEnvelope(snapshot.device.host)) {
      const openedHost = await openJsonValue(dek, snapshot.device.host, backend)
      batch.device = {
        key: snapshot.device.key,
        host: openedHost as typeof snapshot.device.host,
      }
    }
    if (isLockedEnvelope(snapshot.account)) {
      batch.hostedPuts!.push({
        key: 'account',
        value: await openJsonValue(dek, snapshot.account, backend),
      })
    }
    for (const entry of snapshot.hosts) {
      if (isLockedEnvelope(entry.value)) {
        batch.hostedPuts!.push({
          key: entry.key,
          value: await openJsonValue(dek, entry.value, backend),
        })
      }
    }

    await this.env.applySnapshot(batch)
    setActiveLockKey(null, this.env.session)
    const nextState: WebLockState = { enabled: false, autoLockMinutes: 15 }
    this.publishState(nextState)
    this.broadcast('changed', nextState)
  }

  async setAutoLock(minutes: WebLockTimeoutMinutes): Promise<void> {
    const header = await this.env.readHeader()
    if (!header) {
      throw new WebLockError('not_enabled', 'Browser lock is not enabled.')
    }
    if (!getActiveLockKey()) {
      throw new WebLockError('locked', 'Unlock before changing auto-lock settings.')
    }
    const timeout = normalizeTimeout(minutes)
    const nextHeader: WebLockHeader = { ...header, autoLockMinutes: timeout }
    await this.env.writeHeader(nextHeader)
    const nextState: WebLockState = { enabled: true, autoLockMinutes: timeout }
    this.publishState(nextState)
    this.broadcast('changed', nextState)
  }

  /** Immediately wipes the session key and notifies this tab and all other same-origin tabs. */
  lockNow(): void {
    setActiveLockKey(null, this.env.session)
    this.broadcast('lock', this.lastState)
    for (const listener of this.lockListeners) listener()
  }

  /** Escape hatch when the user forgets their lock password: wipes all browser-local Kettu data. */
  async clearBrowserAndReset(): Promise<void> {
    setActiveLockKey(null, this.env.session)
    this.broadcast('reset')
    await this.env.clearEverything?.()
    this.publishState({ enabled: false, autoLockMinutes: 15 })
  }
}

export interface IdleMonitorOptions {
  getTimeoutMs(): number
  onTimeout(): void
  now?: () => number
  checkIntervalMs?: number
  activityThrottleMs?: number
}

/**
 * Wall-clock idle auto-lock monitor. Uses timestamps rather than relying solely on setTimeout
 * intervals so sleeping the computer or switching tabs for longer than the timeout triggers an
 * immediate lock as soon as the page becomes visible again.
 */
export function startIdleAutoLock(options: IdleMonitorOptions): () => void {
  const now = options.now ?? (() => Date.now())
  const checkIntervalMs = options.checkIntervalMs ?? 15_000
  const activityThrottleMs = options.activityThrottleMs ?? 5_000
  let lastActiveAt = now()
  let lastMarkedAt = lastActiveAt
  let fired = false

  const check = (): boolean => {
    if (fired) return true
    const limit = options.getTimeoutMs()
    if (limit <= 0) return false
    if (now() - lastActiveAt >= limit) {
      fired = true
      options.onTimeout()
      return true
    }
    return false
  }

  const onActivity = (): void => {
    const t = now()
    if (t - lastMarkedAt < activityThrottleMs) return
    // If the user returned after already exceeding the idle threshold, lock before refreshing!
    if (check()) return
    lastActiveAt = t
    lastMarkedAt = t
  }

  const onVisibility = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      check()
    }
  }

  const events: Array<keyof WindowEventMap> = [
    'pointerdown',
    'keydown',
    'wheel',
    'touchstart',
    'focus',
  ]
  if (typeof window !== 'undefined') {
    for (const ev of events) window.addEventListener(ev, onActivity, { passive: true })
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibility)
  }
  const timer = setInterval(check, checkIntervalMs)

  return () => {
    clearInterval(timer)
    if (typeof window !== 'undefined') {
      for (const ev of events) window.removeEventListener(ev, onActivity)
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }
}
