import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  isLockedEnvelope,
  loadNobleBackend,
  openJsonValue,
  randomBytes,
  sealJsonValue,
  webCryptoBackend,
} from './lock-crypto'
import {
  SESSION_DEK_KEY,
  getActiveLockKey,
  openIfLocked,
  sealIfLocked,
  setActiveLockKey,
} from './lock-session'
import {
  WEB_LOCK_HEADER_KEY,
  WEB_LOCK_META_KEY,
  WebLockError,
  WebLockManager,
  cooldownMsForAttempts,
  startIdleAutoLock,
  type WebLockEnv,
  type WebLockHeader,
  type WebLockSignal,
} from './lock'
import type { ProtectedStorageBatch, ProtectedStorageSnapshot, StoredWebDevice } from './storage'

function createMemoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear() {
      map.clear()
    },
    getItem(key: string) {
      return map.get(key) ?? null
    },
    key(index: number) {
      return [...map.keys()][index] ?? null
    },
    removeItem(key: string) {
      map.delete(key)
    },
    setItem(key: string, value: string) {
      map.set(key, value)
    },
  }
}

interface MockDb {
  device: StoredWebDevice | null
  hosted: Map<string, unknown>
}

function createTestEnv(
  db: MockDb,
  options: {
    now?: () => number
    bus?: Set<(signal: WebLockSignal) => void>
    cleared?: { count: number }
    session?: Storage
  } = {},
): WebLockEnv {
  const session = options.session ?? createMemoryStorage()
  const local = createMemoryStorage()
  const bus = options.bus ?? new Set()
  return {
    async readHeader() {
      return (db.hosted.get(WEB_LOCK_HEADER_KEY) as WebLockHeader | undefined) ?? null
    },
    async writeHeader(header) {
      db.hosted.set(WEB_LOCK_HEADER_KEY, header)
    },
    async readMeta() {
      const raw = db.hosted.get(WEB_LOCK_META_KEY) as
        { attempts: number; lockedUntil: number } | undefined
      return raw ?? { attempts: 0, lockedUntil: 0 }
    },
    async writeMeta(meta) {
      db.hosted.set(WEB_LOCK_META_KEY, meta)
    },
    async readSnapshot(): Promise<ProtectedStorageSnapshot> {
      const hosts: Array<{ key: string; value: unknown }> = []
      for (const [key, value] of db.hosted.entries()) {
        if (key.startsWith('hosts:')) hosts.push({ key, value })
      }
      return {
        device: db.device,
        account: db.hosted.get('account'),
        hosts,
      }
    },
    async applySnapshot(batch: ProtectedStorageBatch) {
      if (batch.device) db.device = batch.device
      for (const entry of batch.hostedPuts ?? []) {
        db.hosted.set(entry.key, entry.value)
      }
      for (const key of batch.hostedDeletes ?? []) {
        db.hosted.delete(key)
      }
    },
    session,
    local,
    iterations: 1_000,
    now: options.now,
    broadcast(signal) {
      for (const listener of bus) listener(signal)
    },
    onSignal(listener) {
      bus.add(listener)
      return () => bus.delete(listener)
    },
    async clearEverything() {
      db.device = null
      db.hosted.clear()
      session.clear()
      local.clear()
      if (options.cleared) options.cleared.count += 1
    },
  }
}

function sampleDevice(): StoredWebDevice {
  return {
    key: {
      privateKey: { x25519: new Uint8Array(32).fill(7) },
      publicKey: new Uint8Array(32).fill(9),
    },
    host: {
      hostKey: new Uint8Array(32).fill(3),
      name: 'Workstation',
      deviceName: 'Chrome · macOS',
    },
  }
}

afterEach(() => {
  setActiveLockKey(null, null)
  vi.useRealTimers()
})

describe('lock-crypto WebCrypto and noble parity', () => {
  it('derives identical PBKDF2-SHA256 keys and cross-decrypts AES-GCM envelopes preserving Uint8Array', async () => {
    const noble = await loadNobleBackend()
    const salt = randomBytes(16)
    const webKey = await webCryptoBackend.deriveKey('office-pin-1234', salt, 2_000)
    const nobleKey = await noble.deriveKey('office-pin-1234', salt, 2_000)
    expect(nobleKey).toEqual(webKey)

    const payload = {
      hosts: [
        {
          hostKey: new Uint8Array([1, 2, 3, 254, 255]),
          relay: { id: 'relay-1', urls: ['https://relay.example.com'] },
          name: 'Home Mac',
          deviceName: 'Chrome',
        },
      ],
      current: 'relay-1',
    }

    const sealedByWeb = await sealJsonValue(webKey, payload, webCryptoBackend)
    expect(isLockedEnvelope(sealedByWeb)).toBe(true)
    const openedByNoble = await openJsonValue(nobleKey, sealedByWeb, noble)
    expect(openedByNoble).toEqual(payload)

    const sealedByNoble = await sealJsonValue(nobleKey, payload, noble)
    const openedByWeb = await openJsonValue(webKey, sealedByNoble, webCryptoBackend)
    expect(openedByWeb).toEqual(payload)

    // Tampering with ciphertext fails authentication cleanly.
    const tampered = {
      ...sealedByWeb,
      ciphertext: sealedByWeb.ciphertext.slice(),
    }
    tampered.ciphertext[0]! ^= 0xff
    await expect(openJsonValue(webKey, tampered, webCryptoBackend)).rejects.toThrow()
  })
})

describe('WebLockManager vault lifecycle and storage encryption', () => {
  it('encrypts device.host, hosts:*, and account atomically while keeping device.key intact', async () => {
    const device = sampleDevice()
    const relayHosts = {
      hosts: [
        {
          hostKey: new Uint8Array(32).fill(11),
          relay: { id: 'host-a', urls: ['https://my-relay.example.com'] },
          name: 'My Mac Studio',
          deviceName: 'Chrome · Work',
        },
      ],
      current: 'host-a',
    }
    const accountRecord = {
      refreshToken: 'rt_secret_token_value',
      profile: { id: 'u1', email: 'me@example.com', name: 'Me', avatarUrl: null },
      subscription: 'free',
      plan: null,
      usage: null,
    }
    const db: MockDb = {
      device,
      hosted: new Map<string, unknown>([
        ['hosts:relay:https://my-relay.example.com', relayHosts],
        ['account', accountRecord],
      ]),
    }
    const session = createMemoryStorage()
    const env = createTestEnv(db, { session })
    const manager = new WebLockManager(env)

    expect(await manager.checkBootState()).toBe('disabled')

    await manager.enable('secret-42', 15)

    // Device key stays untouched (never extracted/replaced); host metadata is encrypted.
    expect(db.device?.key).toBe(device.key)
    expect(isLockedEnvelope(db.device?.host)).toBe(true)
    expect(isLockedEnvelope(db.hosted.get('hosts:relay:https://my-relay.example.com'))).toBe(true)
    expect(isLockedEnvelope(db.hosted.get('account'))).toBe(true)

    // Same-tab refresh (sessionStorage intact) stays unlocked and transparently decrypts records.
    expect(session.getItem(SESSION_DEK_KEY)).toBeTruthy()
    expect(await manager.checkBootState()).toBe('unlocked')
    expect(await openIfLocked(db.device?.host)).toEqual(device.host)
    expect(await openIfLocked(db.hosted.get('hosts:relay:https://my-relay.example.com'))).toEqual(
      relayHosts,
    )
    expect(await openIfLocked(db.hosted.get('account'))).toEqual(accountRecord)

    // Newly written records while unlocked are automatically sealed.
    const sealedNew = await sealIfLocked({ hostKey: new Uint8Array([9, 8, 7]), name: 'Mini' })
    expect(isLockedEnvelope(sealedNew)).toBe(true)

    // Closing tab / opening a brand-new tab (empty sessionStorage) requires password and fails closed.
    const freshTabEnv = createTestEnv(db, { session: createMemoryStorage() })
    const freshTab = new WebLockManager(freshTabEnv)
    expect(await freshTab.checkBootState()).toBe('locked')
    expect(getActiveLockKey()).toBeNull()
    expect(await openIfLocked(db.hosted.get('hosts:relay:https://my-relay.example.com'))).toBe(
      undefined,
    )

    // Wrong password rejected; right password unlocks and decrypts cleanly.
    await expect(freshTab.unlock('wrong-pass')).rejects.toMatchObject({ code: 'wrong_password' })
    await freshTab.unlock('secret-42')
    expect(await openIfLocked(db.hosted.get('hosts:relay:https://my-relay.example.com'))).toEqual(
      relayHosts,
    )

    // Changing password re-wraps DEK without re-encrypting records; old password stops working.
    await freshTab.changePassword('secret-42', 'new-pass-99')
    freshTab.lockNow()
    await expect(freshTab.unlock('secret-42')).rejects.toMatchObject({ code: 'wrong_password' })
    await freshTab.unlock('new-pass-99')

    // Disabling lock decrypts everything back to plaintext and removes the lock header.
    await freshTab.disable('new-pass-99')
    expect(db.hosted.has(WEB_LOCK_HEADER_KEY)).toBe(false)
    expect(db.device?.host).toEqual(device.host)
    expect(db.hosted.get('hosts:relay:https://my-relay.example.com')).toEqual(relayHosts)
    expect(db.hosted.get('account')).toEqual(accountRecord)
    expect(await freshTab.checkBootState()).toBe('disabled')

    manager.dispose()
    freshTab.dispose()
  })

  it('enforces exponential brute-force cooldown and resets on successful unlock', async () => {
    let clock = 100_000
    const db: MockDb = { device: sampleDevice(), hosted: new Map() }
    const manager = new WebLockManager(createTestEnv(db, { now: () => clock }))
    await manager.enable('correct-pass', 0)
    manager.lockNow()

    expect(cooldownMsForAttempts(4)).toBe(0)
    expect(cooldownMsForAttempts(5)).toBe(5_000)
    expect(cooldownMsForAttempts(6)).toBe(15_000)
    expect(cooldownMsForAttempts(7)).toBe(30_000)
    expect(cooldownMsForAttempts(8)).toBe(60_000)

    for (let i = 1; i <= 4; i++) {
      await expect(manager.unlock('nope')).rejects.toMatchObject({ code: 'wrong_password' })
    }
    // 5th failure triggers 5s cooldown.
    let err: unknown
    try {
      await manager.unlock('nope')
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(WebLockError)
    expect((err as WebLockError).code).toBe('cooldown')
    expect((err as WebLockError).retryAfterMs).toBe(5_000)

    // Even the right password is blocked until cooldown elapses.
    clock += 2_000
    await expect(manager.unlock('correct-pass')).rejects.toMatchObject({ code: 'cooldown' })
    expect(await manager.getCooldownRemainingMs()).toBe(3_000)

    // After cooldown expires, correct password succeeds and resets attempt counter.
    clock += 3_500
    await manager.unlock('correct-pass')
    expect(await manager.getCooldownRemainingMs()).toBe(0)
    manager.lockNow()
    await expect(manager.unlock('nope')).rejects.toMatchObject({ code: 'wrong_password' })
    manager.dispose()
  })

  it('synchronizes lock and forgot-password reset across tabs', async () => {
    const db: MockDb = { device: sampleDevice(), hosted: new Map() }
    const bus = new Set<(signal: WebLockSignal) => void>()
    const cleared = { count: 0 }
    const tabASession = createMemoryStorage()
    const tabBSession = createMemoryStorage()
    const tabA = new WebLockManager(createTestEnv(db, { bus, cleared, session: tabASession }))
    const tabB = new WebLockManager(createTestEnv(db, { bus, cleared, session: tabBSession }))

    const tabBLocked = vi.fn()
    const tabBReset = vi.fn()
    tabB.onLocked(tabBLocked)
    tabB.onReset(tabBReset)

    // Enabling lock on tab A locks already-open tab B.
    await tabA.enable('pin-2026', 15)
    expect(tabBLocked).toHaveBeenCalledTimes(1)

    // Unlock tab B, then lock from tab A -> tab B clears its session key and locks immediately.
    await tabB.unlock('pin-2026')
    expect(tabBSession.getItem(SESSION_DEK_KEY)).toBeTruthy()
    tabA.lockNow()
    expect(tabBLocked).toHaveBeenCalledTimes(2)
    expect(tabBSession.getItem(SESSION_DEK_KEY)).toBeNull()

    // Forgot-password clear wipes storage and signals tab B to reset.
    await tabA.clearBrowserAndReset()
    expect(cleared.count).toBe(1)
    expect(tabBReset).toHaveBeenCalledTimes(1)

    tabA.dispose()
    tabB.dispose()
  })

  it('rejects too-short passwords and ignores stale sessionStorage keys', async () => {
    const db: MockDb = { device: sampleDevice(), hosted: new Map() }
    const session = createMemoryStorage()
    const manager = new WebLockManager(createTestEnv(db, { session }))
    await expect(manager.enable('123', 15)).rejects.toMatchObject({ code: 'invalid_password' })

    await manager.enable('1234', 15)
    // Tamper sessionStorage key -> checkBootState rejects and locks.
    session.setItem(SESSION_DEK_KEY, 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')
    expect(await manager.checkBootState()).toBe('locked')
    expect(session.getItem(SESSION_DEK_KEY)).toBeNull()
    manager.dispose()
  })
})

describe('startIdleAutoLock', () => {
  it('fires on wall-clock inactivity and does not fire when timeout is disabled', () => {
    vi.useFakeTimers()
    let clock = 1_000
    const onTimeout = vi.fn()
    let timeoutMs = 0
    const stop = startIdleAutoLock({
      getTimeoutMs: () => timeoutMs,
      onTimeout,
      now: () => clock,
      checkIntervalMs: 1_000,
      activityThrottleMs: 100,
    })

    clock += 600_000
    vi.advanceTimersByTime(5_000)
    expect(onTimeout).not.toHaveBeenCalled()

    timeoutMs = 5 * 60_000
    clock += 5 * 60_000
    vi.advanceTimersByTime(1_000)
    expect(onTimeout).toHaveBeenCalledTimes(1)
    stop()
  })
})
