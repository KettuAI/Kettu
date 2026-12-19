// Active per-tab unlocked key holder for the web client's lock screen.
// The random 256-bit data encryption key (DEK) is kept in module memory and mirrored into this
// tab's sessionStorage while unlocked so same-tab refreshes (F5) stay unlocked, while closing the
// tab, opening a new tab, locking manually, or timing out clears it immediately.

import {
  decodeKeyBase64Url,
  encodeKeyBase64Url,
  isLockedEnvelope,
  openJsonValue,
  sealJsonValue,
  type LockCryptoBackend,
  type LockedEnvelope,
} from './lock-crypto'

export const SESSION_DEK_KEY = 'kettu.webLock.sessionKey'

let activeKey: Uint8Array | null = null

function defaultSessionStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null
  } catch {
    return null
  }
}

export function getActiveLockKey(): Uint8Array | null {
  return activeKey
}

export function setActiveLockKey(
  key: Uint8Array | null,
  session: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null = defaultSessionStorage(),
): void {
  activeKey = key ? key.slice() : null
  try {
    if (!session) return
    if (activeKey) {
      session.setItem(SESSION_DEK_KEY, encodeKeyBase64Url(activeKey))
    } else {
      session.removeItem(SESSION_DEK_KEY)
    }
  } catch {
    // Private browsing or blocked storage keeps the key in memory alone.
  }
}

export function readSessionLockKey(
  session: Pick<Storage, 'getItem'> | null = defaultSessionStorage(),
): Uint8Array | null {
  try {
    const raw = session?.getItem(SESSION_DEK_KEY)
    return raw ? decodeKeyBase64Url(raw) : null
  } catch {
    return null
  }
}

/**
 * Encrypts `value` into a `LockedEnvelope` when the browser lock is currently active and unlocked;
 * otherwise returns `value` untouched.
 */
export async function sealIfLocked<T>(
  value: T,
  backend?: LockCryptoBackend,
): Promise<T | LockedEnvelope> {
  if (!activeKey) return value
  return sealJsonValue(activeKey, value, backend)
}

/**
 * Transparently decrypts a `LockedEnvelope` using the active unlocked key.
 * Fails closed (`undefined`) if an encrypted record is read while no active key is unlocked or
 * authentication fails.
 */
export async function openIfLocked(value: unknown, backend?: LockCryptoBackend): Promise<unknown> {
  if (!isLockedEnvelope(value)) return value
  if (!activeKey) return undefined
  try {
    return await openJsonValue(activeKey, value, backend)
  } catch {
    return undefined
  }
}
