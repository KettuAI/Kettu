// `remote/identity.json`: the X25519 key pair devices know this computer by;
// `remote/relay-key.json`: the Ed25519 key it signs in to the Kettu relay with, whose hash is its
// id there; and `remote/device-key.json`: the pair this computer connects to other hosts with as a
// device, separate so that resetting remote access leaves those hosts connected. Main makes each
// the first time it is needed, keeps the private key encrypted by the system, and hands it to the
// remote host alone. `remote/relay-access-key.json` keeps the access key of the owner's own relay
// the same way, once one was given.

import { join } from 'node:path'
import { generateKeyPair } from '@shared/remote/noise'
import { rm } from 'node:fs/promises'
import { isAccessKey } from '@shared/remote/own-relay'
import { isOwnRelayId, newRelaySeed } from '@shared/remote/relay'
import { quarantineFile, readJsonFile, UnreadFileError, writeFileAtomic } from './json-file'
import { createLogger } from './log'
import { noteUnread } from './unread-files'

const log = createLogger('remote-identity')

const IDENTITY_FILE = 'identity.json'
const RELAY_KEY_FILE = 'relay-key.json'
const DEVICE_KEY_FILE = 'device-key.json'
const ACCESS_KEY_FILE = 'relay-access-key.json'

/** X25519 for the channel, Ed25519 for the relay; both kept as their 32 private bytes. */
type KeyKind = 'x25519' | 'ed25519'

const VERSION = 1
const ACCESS_KEYS_VERSION = 2
const KEY_BYTES = 32
// Only the user may read the file, which is all that guards the key where the system cannot.
const FILE_MODE = 0o600
const MAX_STORED_CHARS = 4096
const MAX_ACCESS_KEYS_STORED_CHARS = 64 * 1024

/** The asynchronous half of Electron's safeStorage, which only main has. */
export interface IdentityCipher {
  available(): Promise<boolean>
  encrypt(plainText: string): Promise<Buffer>
  decrypt(encrypted: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>
  /** Whether the system's encryption protects nothing, as on Linux without a keyring. */
  plainText(): boolean
}

export interface RemoteIdentity {
  /** The 32 bytes of the private key, in base64: an X25519 key, or an Ed25519 seed. */
  privateKey: string
  /** The key is kept in a file only the user can read, without the system's encryption. */
  plainText: boolean
}

interface IdentityFile {
  version: 1
  /** The system's encryption of the key's base64, in base64; the key's base64 when not `encrypted`. */
  privateKey: string
  encrypted: boolean
  plainText: boolean
}

function isKey(text: unknown): text is string {
  if (typeof text !== 'string') return false
  const bytes = Buffer.from(text, 'base64')
  return bytes.length === KEY_BYTES && bytes.toString('base64') === text
}

function parseFile(raw: unknown, valid: (text: unknown) => boolean = isKey): IdentityFile | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const { version, privateKey, encrypted, plainText } = raw as Record<string, unknown>
  if (version !== VERSION || typeof encrypted !== 'boolean' || typeof plainText !== 'boolean') {
    return null
  }
  if (typeof privateKey !== 'string' || privateKey.length > MAX_STORED_CHARS) return null
  if (!encrypted && !valid(privateKey)) return null
  return { version, privateKey, encrypted, plainText }
}

async function newKey(kind: KeyKind = 'x25519'): Promise<string> {
  if (kind === 'ed25519') return Buffer.from(await newRelaySeed()).toString('base64')
  const pair = await generateKeyPair(true)
  // PKCS #8 ends with the 32 raw bytes of the key.
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))
  return Buffer.from(pkcs8.subarray(pkcs8.length - KEY_BYTES)).toString('base64')
}

async function keep(
  path: string,
  privateKey: string,
  cipher: IdentityCipher,
): Promise<RemoteIdentity> {
  const encrypted = await cipher.available()
  const plainText = !encrypted || cipher.plainText()
  const stored = encrypted ? (await cipher.encrypt(privateKey)).toString('base64') : privateKey
  const file: IdentityFile = { version: VERSION, privateKey: stored, encrypted, plainText }
  await writeFileAtomic(path, `${JSON.stringify(file, null, 2)}\n`, FILE_MODE)
  return { privateKey, plainText }
}

/** A key file under `remote/`, made and kept on first use; `lost` says who has to pair again. */
async function loadKey(
  userDataPath: string,
  name: string,
  cipher: IdentityCipher,
  lost: string,
  kind: KeyKind = 'x25519',
): Promise<RemoteIdentity> {
  const path = join(userDataPath, 'remote', name)
  const read = await readJsonFile(path)
  // It is tried again when next asked for; a new one in its place would lose the one in the file.
  if (read.kind === 'failed') throw new UnreadFileError(path, read.reason)
  if (read.kind === 'missing') return keep(path, await newKey(kind), cipher)
  if (read.kind === 'ok') {
    const version = (read.value as { version?: unknown } | null)?.version
    if (typeof version === 'number' && version > VERSION) {
      throw new Error(`remote/${name} is from a newer version of Kettu`)
    }
  }
  const file = read.kind === 'ok' ? parseFile(read.value) : null
  if (!file) {
    const reason = read.kind === 'unreadable' ? `: ${read.reason}` : ''
    log.warn(`remote/${name} is invalid${reason}; ${lost}`)
    log.warn(`Moved the invalid file to ${await quarantineFile(path)}`)
    return keep(path, await newKey(kind), cipher)
  }
  if (!file.encrypted) return { privateKey: file.privateKey, plainText: true }
  const { result, shouldReEncrypt } = await cipher.decrypt(Buffer.from(file.privateKey, 'base64'))
  if (!isKey(result)) throw new Error(`remote/${name} does not decrypt to a key`)
  if (shouldReEncrypt) return keep(path, result, cipher)
  return { privateKey: result, plainText: file.plainText }
}

/**
 * The identity, made and kept on first use. A key the system cannot decrypt, as in a data folder
 * copied from another computer, is an error rather than the start of a new identity, which would
 * leave every paired device out.
 */
export function loadIdentity(
  userDataPath: string,
  cipher: IdentityCipher,
): Promise<RemoteIdentity> {
  return loadKey(userDataPath, IDENTITY_FILE, cipher, 'devices have to pair again')
}

/**
 * The key the host signs in to the relay with, made and kept on first use the same way. One that
 * is lost or replaced gives the host another id there, which its devices learn on their next
 * direct connection or from a new code.
 */
export function loadRelayKey(
  userDataPath: string,
  cipher: IdentityCipher,
): Promise<RemoteIdentity> {
  return loadKey(
    userDataPath,
    RELAY_KEY_FILE,
    cipher,
    'devices reach this computer through the relay again once they learn its new id',
    'ed25519',
  )
}

/**
 * The device key, made and kept on first use the same way; one the system cannot decrypt is an
 * error too, as a new key would leave every host this computer was added to.
 */
export function loadDeviceKey(
  userDataPath: string,
  cipher: IdentityCipher,
): Promise<RemoteIdentity> {
  return loadKey(
    userDataPath,
    DEVICE_KEY_FILE,
    cipher,
    'this computer has to be added to its hosts again',
  )
}

/** Replaces the identity with a new key, as resetting remote access does. */
export async function newIdentity(
  userDataPath: string,
  cipher: IdentityCipher,
): Promise<RemoteIdentity> {
  return keep(join(userDataPath, 'remote', IDENTITY_FILE), await newKey(), cipher)
}

/** Replaces the relay key too, as resetting remote access does, so the host's id changes. */
export async function newRelayKey(
  userDataPath: string,
  cipher: IdentityCipher,
): Promise<RemoteIdentity> {
  return keep(join(userDataPath, 'remote', RELAY_KEY_FILE), await newKey('ed25519'), cipher)
}

interface AccessKeysFileV2 {
  version: 2
  /** Encrypted JSON string (base64) of `Record<string, string>`, or plaintext object when not encrypted. */
  keys: string | Record<string, string>
  encrypted: boolean
  plainText: boolean
}

function validateAccessKeyMap(raw: unknown): Record<string, string> | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const out: Record<string, string> = {}
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isOwnRelayId(id) || !isAccessKey(value)) return null
    out[id] = value
  }
  return out
}

function parseAccessKeysV2(raw: unknown): AccessKeysFileV2 | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const { version, keys, encrypted, plainText } = raw as Record<string, unknown>
  if (
    version !== ACCESS_KEYS_VERSION ||
    typeof encrypted !== 'boolean' ||
    typeof plainText !== 'boolean'
  ) {
    return null
  }
  if (encrypted) {
    if (typeof keys !== 'string' || keys.length > MAX_ACCESS_KEYS_STORED_CHARS) return null
    return { version: ACCESS_KEYS_VERSION, keys, encrypted: true, plainText }
  }
  const map = validateAccessKeyMap(keys)
  if (!map) return null
  return { version: ACCESS_KEYS_VERSION, keys: map, encrypted: false, plainText }
}

/**
 * Loads all per-entry self-hosted relay access keys keyed by `OwnRelayConfig.id`.
 * Automatically migrates legacy v1 single-key files under `'default'`.
 */
export async function loadAccessKeys(
  userDataPath: string,
  cipher: IdentityCipher,
): Promise<Record<string, string>> {
  const path = join(userDataPath, 'remote', ACCESS_KEY_FILE)
  const read = await readJsonFile(path)
  // It is tried again when next asked for; a new one in its place would lose the one in the file.
  if (read.kind === 'failed') throw new UnreadFileError(path, read.reason)
  if (read.kind === 'missing') return {}
  if (read.kind === 'ok') {
    const version = (read.value as { version?: unknown } | null)?.version
    if (version === ACCESS_KEYS_VERSION) {
      const file = parseAccessKeysV2(read.value)
      if (!file) {
        log.warn(`remote/${ACCESS_KEY_FILE} is invalid; self-hosted relay keys are needed again`)
        log.warn(`Moved the invalid file to ${await quarantineFile(path)}`)
        return {}
      }
      if (!file.encrypted) return { ...(file.keys as Record<string, string>) }
      const { result, shouldReEncrypt } = await cipher.decrypt(
        Buffer.from(file.keys as string, 'base64'),
      )
      let parsed: unknown
      try {
        parsed = JSON.parse(result)
      } catch {
        throw new Error(`remote/${ACCESS_KEY_FILE} does not decrypt to valid relay keys`)
      }
      const map = validateAccessKeyMap(parsed)
      if (!map) throw new Error(`remote/${ACCESS_KEY_FILE} does not decrypt to valid relay keys`)
      if (shouldReEncrypt) await saveAccessKeys(userDataPath, cipher, map)
      return map
    }
  }
  // Legacy v1 single-key format: migrate transparently under `'default'`.
  const file = read.kind === 'ok' ? parseFile(read.value, isAccessKey) : null
  if (!file) {
    log.warn(`remote/${ACCESS_KEY_FILE} is invalid; the relay's access key is needed again`)
    log.warn(`Moved the invalid file to ${await quarantineFile(path)}`)
    return {}
  }
  if (!file.encrypted) return { default: file.privateKey }
  const { result, shouldReEncrypt } = await cipher.decrypt(Buffer.from(file.privateKey, 'base64'))
  if (!isAccessKey(result)) throw new Error(`remote/${ACCESS_KEY_FILE} does not decrypt to a key`)
  const migrated = { default: result }
  if (shouldReEncrypt) await saveAccessKeys(userDataPath, cipher, migrated)
  return migrated
}

/** Saves the entire per-entry access key map (version 2); removes the file when empty. */
export async function saveAccessKeys(
  userDataPath: string,
  cipher: IdentityCipher,
  keys: Readonly<Record<string, string>>,
): Promise<void> {
  const path = join(userDataPath, 'remote', ACCESS_KEY_FILE)
  const clean: Record<string, string> = {}
  for (const [id, value] of Object.entries(keys)) {
    if (!isOwnRelayId(id)) throw new Error(`Invalid relay id "${id}"`)
    if (!isAccessKey(value)) throw new Error('Not an access key')
    clean[id] = value
  }
  if (Object.keys(clean).length === 0) {
    await rm(path, { force: true })
    return
  }
  const encrypted = await cipher.available()
  const plainText = !encrypted || cipher.plainText()
  const stored = encrypted
    ? (await cipher.encrypt(JSON.stringify(clean))).toString('base64')
    : clean
  const file: AccessKeysFileV2 = {
    version: ACCESS_KEYS_VERSION,
    keys: stored,
    encrypted,
    plainText,
  }
  await writeFileAtomic(path, `${JSON.stringify(file, null, 2)}\n`, FILE_MODE)
}

/** Stores or replaces the access key for a single self-hosted relay ID without disturbing others. */
export async function setAccessKeyFor(
  userDataPath: string,
  cipher: IdentityCipher,
  id: string,
  key: string,
): Promise<Record<string, string>> {
  if (!isOwnRelayId(id)) throw new Error(`Invalid relay id "${id}"`)
  if (!isAccessKey(key)) throw new Error('Not an access key')
  const current = await loadAccessKeys(userDataPath, cipher)
  const next = { ...current, [id]: key }
  await saveAccessKeys(userDataPath, cipher, next)
  return next
}

/** Immediately purges the access key for `id` from storage (removing the file if none remain). */
export async function deleteAccessKeyFor(
  userDataPath: string,
  cipher: IdentityCipher,
  id: string,
): Promise<Record<string, string>> {
  const current = await loadAccessKeys(userDataPath, cipher)
  if (!Object.hasOwn(current, id)) return current
  const next = { ...current }
  delete next[id]
  await saveAccessKeys(userDataPath, cipher, next)
  return next
}

/**
 * Legacy single-key reader: returns the `'default'` key (or first stored key) for older callers.
 */
export async function loadAccessKey(
  userDataPath: string,
  cipher: IdentityCipher,
): Promise<string | null> {
  const keys = await loadAccessKeys(userDataPath, cipher)
  return keys.default ?? Object.values(keys)[0] ?? null
}

/** Legacy single-key writer: updates or removes `'default'` (or clears the store when null). */
export async function saveAccessKey(
  userDataPath: string,
  cipher: IdentityCipher,
  key: string | null,
): Promise<void> {
  if (key === null) {
    await deleteAccessKeyFor(userDataPath, cipher, 'default')
    return
  }
  await setAccessKeyFor(userDataPath, cipher, 'default', key)
}

/**
 * Holds self-hosted relay access keys in memory alongside unreadable-state tracking so a startup
 * keychain/DPAPI decryption failure degrades to an unavailable sync scope instead of an empty map,
 * and recovers automatically once decryption succeeds again.
 */
export class OwnRelayAccessKeysStore {
  private keys: Record<string, string>
  private unreadable: boolean
  private mutationSeq = 0
  private reloadInFlight: Promise<Record<string, string>> | null = null

  private constructor(
    private readonly userDataPath: string,
    private readonly cipher: IdentityCipher,
    keys: Record<string, string>,
    unreadable: boolean,
  ) {
    this.keys = keys
    this.unreadable = unreadable
  }

  static async load(
    userDataPath: string,
    cipher: IdentityCipher,
    onError?: (error: unknown) => void,
  ): Promise<OwnRelayAccessKeysStore> {
    try {
      const keys = await loadAccessKeys(userDataPath, cipher)
      return new OwnRelayAccessKeysStore(userDataPath, cipher, keys, false)
    } catch (error) {
      onError?.(error)
      const store = new OwnRelayAccessKeysStore(userDataPath, cipher, {}, true)
      if (error instanceof UnreadFileError) {
        noteUnread(join(userDataPath, 'remote', ACCESS_KEY_FILE), async () => {
          await store.readForSync()
          return true
        })
      }
      return store
    }
  }

  /** Current in-memory snapshot for runtime callers (empty while unreadable). */
  current(): Readonly<Record<string, string>> {
    return this.keys
  }

  /** True when the last load failed to read or decrypt `remote/relay-access-key.json`. */
  isUnreadable(): boolean {
    return this.unreadable
  }

  /**
   * Reads keys for config sync. When previously unreadable, retries `loadAccessKeys()` so sync
   * either stays guarded by `secrets.ownRelay` (on throw) or resumes automatically once OS
   * keychain/DPAPI decryption recovers.
   */
  async readForSync(
    onRecovered?: (keys: Readonly<Record<string, string>>) => void,
  ): Promise<Record<string, string>> {
    if (this.unreadable) {
      const startSeq = this.mutationSeq
      if (!this.reloadInFlight) {
        this.reloadInFlight = loadAccessKeys(this.userDataPath, this.cipher).finally(() => {
          this.reloadInFlight = null
        })
      }
      const reloaded = await this.reloadInFlight
      if (this.unreadable && this.mutationSeq === startSeq) {
        this.keys = reloaded
        this.unreadable = false
        onRecovered?.(reloaded)
      }
    }
    return { ...this.keys }
  }

  async set(id: string, key: string): Promise<Record<string, string>> {
    const next = await setAccessKeyFor(this.userDataPath, this.cipher, id, key)
    this.mutationSeq += 1
    this.keys = next
    this.unreadable = false
    return { ...next }
  }

  async delete(id: string): Promise<Record<string, string>> {
    const next = await deleteAccessKeyFor(this.userDataPath, this.cipher, id)
    this.mutationSeq += 1
    this.keys = next
    this.unreadable = false
    return { ...next }
  }
}
