// What the web client keeps in this browser, in IndexedDB: its device key and the host it paired
// with, and in the hosted build its Kettu sign-in and each account's hosts. The key is stored as
// the channel's primitives made it, a non-extractable WebCrypto key where the page has WebCrypto,
// which IndexedDB keeps without ever exposing its bytes. When the browser lock screen is enabled,
// paired host metadata (and hosted hosts/account records) are stored as AES-GCM LockedEnvelopes
// while the device key itself remains non-extractable.

import type { KeyPair } from '@shared/remote/noise'
import { isLockedEnvelope, type LockedEnvelope } from './lock-crypto'
import { openIfLocked, sealIfLocked } from './lock-session'

export interface PairedHost {
  /** The host's X25519 public key, which every handshake is encrypted to. */
  hostKey: Uint8Array
  /** The host's name and this browser's name there, as the last welcome said. */
  name: string
  deviceName: string
}

export interface WebDevice {
  key: KeyPair
  host: PairedHost | null
}

/** Stored representation of `WebDevice` where `host` may be sealed under the browser lock key. */
export interface StoredWebDevice {
  key: KeyPair
  host: PairedHost | LockedEnvelope | null
}

/** Snapshot of all lock-protected records in IndexedDB for atomic migration. */
export interface ProtectedStorageSnapshot {
  device: StoredWebDevice | null
  account: unknown
  hosts: Array<{ key: string; value: unknown }>
}

/** Atomic write batch across device and hosted object stores. */
export interface ProtectedStorageBatch {
  device?: StoredWebDevice
  hostedPuts?: Array<{ key: string; value: unknown }>
  hostedDeletes?: string[]
}

const DATABASE = 'kettu'
const STORE = 'device'
/** The hosted build's: its sign-in, and the hosts of each account. */
export const HOSTED_STORE = 'hosted'
const STORES = [STORE, HOSTED_STORE]
const RECORD = 'this'

function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 2)
    request.onupgradeneeded = () => {
      for (const name of STORES) {
        if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name)
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function run<T>(
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => IDBRequest<T>,
  name = STORE,
): Promise<T> {
  const db = await database()
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(name, mode)
      const request = work(transaction.objectStore(name))
      transaction.oncomplete = () => resolve(request.result)
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
  } finally {
    db.close()
  }
}

function isPairedHost(value: unknown): value is PairedHost {
  const paired = value as Partial<PairedHost> | null | undefined
  return (
    paired?.hostKey instanceof Uint8Array &&
    typeof paired.name === 'string' &&
    typeof paired.deviceName === 'string'
  )
}

function hasValidKeyPair(value: unknown): value is { key: KeyPair; host?: unknown } {
  if (typeof value !== 'object' || value === null) return false
  const { key } = value as Record<string, unknown>
  const pair = key as Partial<KeyPair> | null
  return Boolean(pair?.privateKey && pair.publicKey instanceof Uint8Array)
}

/** The device as this browser keeps it, or null before it ever paired or once it was cleared. */
export async function loadDevice(): Promise<WebDevice | null> {
  const value = await run('readonly', (store) => store.get(RECORD))
  if (!hasValidKeyPair(value)) return null
  if (value.host === null) return { key: value.key, host: null }
  if (isLockedEnvelope(value.host)) {
    const opened = await openIfLocked(value.host)
    if (!isPairedHost(opened)) return null
    return { key: value.key, host: opened }
  }
  return isPairedHost(value.host) ? { key: value.key, host: value.host } : null
}

export async function saveDevice(device: WebDevice): Promise<void> {
  const stored: StoredWebDevice = {
    key: device.key,
    host: device.host === null ? null : await sealIfLocked(device.host),
  }
  await run('readwrite', (store) => store.put(stored, RECORD))
}

/**
 * Reads all lock-protected IndexedDB records (`device.host`, `hosted.account`, `hosted.hosts:*`)
 * in a single readonly transaction so encryption/decryption can run outside the IDB transaction.
 */
export async function readProtectedSnapshot(): Promise<ProtectedStorageSnapshot> {
  const db = await database()
  try {
    return await new Promise<ProtectedStorageSnapshot>((resolve, reject) => {
      const tx = db.transaction([STORE, HOSTED_STORE], 'readonly')
      const deviceStore = tx.objectStore(STORE)
      const hostedStore = tx.objectStore(HOSTED_STORE)
      let rawDevice: unknown
      let account: unknown
      const hosts: Array<{ key: string; value: unknown }> = []

      const devReq = deviceStore.get(RECORD)
      devReq.onsuccess = () => {
        rawDevice = devReq.result
      }

      const cursorReq = hostedStore.openCursor()
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result
        if (!cursor) return
        const key = String(cursor.key)
        if (key === 'account') {
          account = cursor.value
        } else if (key.startsWith('hosts:')) {
          hosts.push({ key, value: cursor.value })
        }
        cursor.continue()
      }

      tx.oncomplete = () => {
        const device = hasValidKeyPair(rawDevice)
          ? ({
              key: rawDevice.key,
              host:
                rawDevice.host === null
                  ? null
                  : isLockedEnvelope(rawDevice.host) || isPairedHost(rawDevice.host)
                    ? rawDevice.host
                    : null,
            } satisfies StoredWebDevice)
          : null
        resolve({ device, account, hosts })
      }
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

/** Atomically writes migrated protected records and lock metadata in one readwrite transaction. */
export async function applyProtectedSnapshot(batch: ProtectedStorageBatch): Promise<void> {
  const db = await database()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE, HOSTED_STORE], 'readwrite')
      const deviceStore = tx.objectStore(STORE)
      const hostedStore = tx.objectStore(HOSTED_STORE)
      if (batch.device) {
        deviceStore.put(batch.device, RECORD)
      }
      for (const entry of batch.hostedPuts ?? []) {
        hostedStore.put(entry.value, entry.key)
      }
      for (const key of batch.hostedDeletes ?? []) {
        hostedStore.delete(key)
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

/** Deletes everything the web client keeps in this browser's IndexedDB. */
export function clearAll(): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DATABASE)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
    // Another tab holds the database open; it closes it after each use, so the delete goes on.
    request.onblocked = () => {}
  })
}

/**
 * Asks the browser not to clear this site's storage on its own, as Safari does for a site not
 * opened in seven days; a browser may say no, and the client then just pairs again.
 */
export async function keepStorage(): Promise<boolean> {
  try {
    return (await navigator.storage?.persist?.()) ?? false
  } catch {
    return false
  }
}
