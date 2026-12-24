// `ssh-secrets.json`: private keys, passphrases and passwords for Managed SSH Servers, kept apart
// from metadata, encrypted by the OS keychain in the desktop app, and written with 0600 mode in
// either runtime. Secrets are pushed strictly to agent-host memory and never returned to clients.

import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { utils as sshUtils } from 'ssh2'
import type { SshCredentialSecret, SshSecretsPush } from '@shared/ssh-vault'
import { quarantineFile, readJsonFile, writeFileAtomic } from './json-file'
import { describeError, type Logger } from './log'
import { noteUnread } from './unread-files'
import type { IdentityCipher } from './remote-identity'

const VERSION = 1
const FILE_MODE = 0o600
const MAX_KEY_BYTES = 64 * 1024
const MAX_PUBLIC_KEY_BYTES = 16 * 1024
const MAX_PASS_BYTES = 4096
const MAX_SEALED_CHARS = 32 * 1024 * 1024
const SHA256_FINGERPRINT_RE = /^SHA256:([A-Za-z0-9+/]+={0,2})$/i

interface SecretsFile {
  version: 1
  encrypted: boolean
  plainText: boolean
  /** Base64 ciphertext when `encrypted` is true; JSON payload otherwise. */
  payload: string | Record<string, SshCredentialSecret>
}

export type SshSecretsReadOnlyReason = 'unreadable' | 'newer' | 'undecryptable'

/** Rejected write when `ssh-secrets.json` is in read-only protection mode. */
export class SshSecretsError extends Error {
  constructor(
    readonly code: 'unavailable',
    message: string,
  ) {
    super(message)
    this.name = 'SshSecretsError'
  }
}

function readOnlyMessage(reason: SshSecretsReadOnlyReason): string {
  switch (reason) {
    case 'unreadable':
      return 'Could not read ssh-secrets.json; existing SSH credentials are read-only to prevent data loss.'
    case 'newer':
      return 'ssh-secrets.json was saved by a newer version of Kettu; existing SSH credentials are read-only to prevent data loss.'
    case 'undecryptable':
      return 'Could not decrypt SSH credentials from the system keychain; existing SSH credentials are read-only to prevent data loss.'
  }
}

export interface DerivedKeyInfo {
  algorithm: string
  fingerprint: string
}

export function sshSecretsFile(dataPath: string): string {
  return join(dataPath, 'ssh-secrets.json')
}

/**
 * Validates an OpenSSH/PEM private key (and optional passphrase) using ssh2's pure-JS parser and
 * derives its public key algorithm and SHA-256 fingerprint without writing any temporary file.
 */
export function deriveSshKeyFingerprint(privateKey: string, passphrase?: string): DerivedKeyInfo {
  const trimmed = privateKey.trim()
  if (!trimmed) throw new Error('Private key is empty.')
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_KEY_BYTES) {
    throw new Error('Private key exceeds the 64 KB limit.')
  }
  const parsed = sshUtils.parseKey(trimmed, passphrase || undefined)
  if (parsed instanceof Error) {
    throw new Error(`Invalid private key or passphrase: ${parsed.message}`)
  }
  const first = Array.isArray(parsed) ? parsed[0] : parsed
  if (!first) throw new Error('No key found in private key input.')
  const pubBlob = first.getPublicSSH()
  const digest = createHash('sha256').update(pubBlob).digest('base64').replace(/=+$/, '')
  return {
    algorithm: first.type || 'ssh-key',
    fingerprint: `SHA256:${digest}`,
  }
}

/** Formats a raw host public key buffer into `SHA256:<base64>` matching OpenSSH display. */
export function formatHostKeyFingerprint(keyBuffer: Buffer): string {
  const digest = createHash('sha256').update(keyBuffer).digest('base64').replace(/=+$/, '')
  return `SHA256:${digest}`
}

/** 解析并校验可选的 SSH Agent 公钥过滤项（支持 OpenSSH 公钥行或 `SHA256:...` 指纹）。 */
export interface ParsedPublicKeyFilter {
  normalized: string
  algorithm?: string
  fingerprint: string
}

/**
 * 解析并校验 SSH Agent 凭据的公钥过滤输入，拒绝私钥 PEM 以防私钥落入明文元数据文件。
 */
export function parseSshPublicKeyFilter(raw: string): ParsedPublicKeyFilter {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error('Public key filter is empty.')
  }
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_PUBLIC_KEY_BYTES) {
    throw new Error('Public key exceeds the 16 KB limit.')
  }
  if (/PRIVATE KEY/i.test(trimmed)) {
    throw new Error('Paste an OpenSSH public key or SHA256 fingerprint here, not a private key.')
  }

  const fpMatch = SHA256_FINGERPRINT_RE.exec(trimmed)
  if (fpMatch) {
    const rawBase64 = fpMatch[1]!
    const digestBuf = Buffer.from(rawBase64, 'base64')
    const canonical = digestBuf.toString('base64').replace(/=+$/, '')
    if (digestBuf.length !== 32 || canonical !== rawBase64.replace(/=+$/, '')) {
      throw new Error('Invalid SHA256 SSH key fingerprint.')
    }
    const fingerprint = `SHA256:${canonical}`
    return { normalized: fingerprint, fingerprint }
  }

  const parsed = sshUtils.parseKey(trimmed)
  if (parsed instanceof Error) {
    throw new Error(`Invalid SSH public key or SHA256 fingerprint: ${parsed.message}`)
  }
  const first = Array.isArray(parsed) ? parsed[0] : parsed
  if (!first) {
    throw new Error('No public key found in input.')
  }
  if (first.isPrivateKey()) {
    throw new Error('Paste an OpenSSH public key or SHA256 fingerprint here, not a private key.')
  }
  const pubBlob = first.getPublicSSH()
  return {
    normalized: trimmed,
    algorithm: first.type || 'ssh-key',
    fingerprint: formatHostKeyFingerprint(pubBlob),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sanitizeSecretsMap(raw: unknown): Record<string, SshCredentialSecret> | null {
  if (!isRecord(raw)) return null
  const out: Record<string, SshCredentialSecret> = {}
  for (const [id, entry] of Object.entries(raw)) {
    if (!id || id.length > 128 || !isRecord(entry)) continue
    const clean: SshCredentialSecret = {}
    if (typeof entry.privateKey === 'string' && entry.privateKey.length > 0) {
      clean.privateKey = entry.privateKey
    }
    if (typeof entry.passphrase === 'string' && entry.passphrase.length > 0) {
      clean.passphrase = entry.passphrase
    }
    if (typeof entry.password === 'string' && entry.password.length > 0) {
      clean.password = entry.password
    }
    if (clean.privateKey || clean.passphrase || clean.password) {
      out[id] = clean
    }
  }
  return out
}

export class SshSecretsStore {
  private secrets: Record<string, SshCredentialSecret>
  private plainText: boolean
  private writeQueue: Promise<void> = Promise.resolve()

  private constructor(
    private readonly file: string,
    private readonly cipher: IdentityCipher | null,
    private readonly onChanged: (push: SshSecretsPush) => void,
    _log: Logger,
    secrets: Record<string, SshCredentialSecret>,
    plainText: boolean,
    private readOnly: SshSecretsReadOnlyReason | null = null,
  ) {
    this.secrets = secrets
    this.plainText = plainText
  }

  static async load(options: {
    file: string
    cipher: IdentityCipher | null
    changed: (push: SshSecretsPush) => void
    log: Logger
  }): Promise<SshSecretsStore> {
    const read = await readJsonFile(options.file)
    let canEncrypt = false
    if (options.cipher) {
      try {
        canEncrypt = await options.cipher.available()
      } catch (error) {
        options.log.warn(
          `Could not check system keychain availability for ssh-secrets.json: ${describeError(error)}`,
        )
      }
    }
    const defaultPlainText = !canEncrypt || (options.cipher?.plainText() ?? true)

    const makeStore = (
      secrets: Record<string, SshCredentialSecret>,
      plainText: boolean,
      readOnly: SshSecretsReadOnlyReason | null = null,
    ): SshSecretsStore =>
      new SshSecretsStore(
        options.file,
        options.cipher,
        options.changed,
        options.log,
        secrets,
        plainText,
        readOnly,
      )

    const quarantine = async (reason: string): Promise<SshSecretsStore> => {
      options.log.warn(`${options.file} is invalid (${reason}); quarantining`)
      try {
        const moved = await quarantineFile(options.file)
        options.log.warn(`Moved the invalid ssh-secrets.json to ${moved}`)
        return makeStore({}, defaultPlainText)
      } catch (error) {
        options.log.error(`Could not move the invalid ${options.file} aside`, error)
        return makeStore({}, defaultPlainText, 'unreadable')
      }
    }

    if (read.kind === 'missing') {
      return makeStore({}, defaultPlainText)
    }

    if (read.kind === 'unreadable') {
      // The parser's message quotes the text, which may hold secrets.
      return quarantine('not JSON')
    }
    if (read.kind === 'failed') {
      options.log.warn(
        `Could not read ${options.file}: ${read.reason}; SSH credentials are read-only until it reads`,
      )
      const store = makeStore({}, defaultPlainText, 'unreadable')
      const retry = async (): Promise<boolean> => {
        const again = await SshSecretsStore.load(options)
        if (again.readOnly === 'unreadable') return false
        store.secrets = again.secrets
        store.plainText = again.plainText
        store.readOnly = again.readOnly
        store.onChanged(store.pushPayload())
        return true
      }
      noteUnread(options.file, retry)
      return store
    }

    const raw = read.value
    if (!isRecord(raw)) {
      return quarantine('not a secrets file')
    }

    const version = raw.version
    if (typeof version === 'number' && version > VERSION) {
      options.log.warn(
        `${options.file} comes from a newer version of Kettu; SSH credentials are read-only this run`,
      )
      const plainText =
        raw.encrypted === true
          ? raw.plainText === true
          : raw.encrypted === false
            ? true
            : defaultPlainText
      return makeStore({}, plainText, 'newer')
    }

    if (version !== VERSION || typeof raw.encrypted !== 'boolean') {
      return quarantine('not a secrets file')
    }

    const encrypted = raw.encrypted
    const payload = raw.payload

    if (encrypted) {
      const plainText = raw.plainText === true
      if (!options.cipher || !canEncrypt) {
        options.log.warn(
          `${options.file} is encrypted, which this system cannot decrypt now; SSH credentials are read-only this run`,
        )
        return makeStore({}, plainText, 'undecryptable')
      }
      if (typeof payload !== 'string' || payload.length > MAX_SEALED_CHARS) {
        return quarantine('the payload is not sealed')
      }
      try {
        const dec = await options.cipher.decrypt(Buffer.from(payload, 'base64'))
        const parsed = sanitizeSecretsMap(JSON.parse(dec.result) as unknown)
        if (!parsed) {
          options.log.error(
            'Decrypted ssh-secrets.json payload is invalid; entering read-only mode to preserve existing secrets',
          )
          return makeStore({}, plainText, 'undecryptable')
        }
        const store = makeStore(parsed, plainText)
        if (dec.shouldReEncrypt) {
          try {
            await store.persist()
          } catch (error) {
            options.log.warn(
              `Could not re-encrypt ssh-secrets.json during load: ${describeError(error)}`,
            )
          }
        }
        return store
      } catch (error) {
        options.log.error(
          'Could not decrypt ssh-secrets.json; entering read-only mode to preserve existing secrets',
          error,
        )
        return makeStore({}, plainText, 'undecryptable')
      }
    }

    const decoded = sanitizeSecretsMap(payload)
    if (!decoded) {
      return quarantine('the payload is not valid')
    }
    return makeStore(decoded, true)
  }

  /** True when `ssh-secrets.json` could not be read or decrypted; writes fail and sync skips this scope. */
  isReadOnly(): boolean {
    return this.readOnly !== null
  }

  /** Why `ssh-secrets.json` is read-only this run, or null when writable. */
  readOnlyReason(): SshSecretsReadOnlyReason | null {
    return this.readOnly
  }

  /** Throws `SshSecretsError('unavailable', ...)` when the store is in read-only protection mode. */
  assertWritable(): void {
    if (!this.readOnly) return
    throw new SshSecretsError('unavailable', readOnlyMessage(this.readOnly))
  }

  isPlainText(): boolean {
    return this.plainText
  }

  has(id: string): boolean {
    return id in this.secrets
  }

  get(id: string): SshCredentialSecret | undefined {
    const entry = this.secrets[id]
    return entry ? { ...entry } : undefined
  }

  pushPayload(): SshSecretsPush {
    const copy: Record<string, SshCredentialSecret> = {}
    for (const [id, entry] of Object.entries(this.secrets)) {
      copy[id] = { ...entry }
    }
    return { byId: copy, plainText: this.plainText }
  }

  async set(id: string, secret: SshCredentialSecret): Promise<void> {
    this.assertWritable()
    if (secret.privateKey && Buffer.byteLength(secret.privateKey, 'utf8') > MAX_KEY_BYTES) {
      throw new Error('Private key exceeds size limit.')
    }
    if (secret.passphrase && Buffer.byteLength(secret.passphrase, 'utf8') > MAX_PASS_BYTES) {
      throw new Error('Passphrase exceeds size limit.')
    }
    if (secret.password && Buffer.byteLength(secret.password, 'utf8') > MAX_PASS_BYTES) {
      throw new Error('Password exceeds size limit.')
    }
    const clean: SshCredentialSecret = {}
    if (secret.privateKey) clean.privateKey = secret.privateKey
    if (secret.passphrase) clean.passphrase = secret.passphrase
    if (secret.password) clean.password = secret.password

    const hadPrev = id in this.secrets
    const prev = hadPrev ? this.secrets[id] : undefined
    const clearing = !clean.privateKey && !clean.passphrase && !clean.password
    if (clearing) {
      delete this.secrets[id]
    } else {
      this.secrets[id] = clean
    }
    try {
      await this.persist()
    } catch (error) {
      const untouched = clearing ? !(id in this.secrets) : this.secrets[id] === clean
      if (untouched) {
        if (hadPrev && prev) this.secrets[id] = prev
        else delete this.secrets[id]
      }
      throw error
    }
    this.onChanged(this.pushPayload())
  }

  async delete(id: string): Promise<void> {
    this.assertWritable()
    if (!(id in this.secrets)) return
    const prev = this.secrets[id]!
    delete this.secrets[id]
    try {
      await this.persist()
    } catch (error) {
      if (!(id in this.secrets)) {
        this.secrets[id] = prev
      }
      throw error
    }
    this.onChanged(this.pushPayload())
  }

  async prune(validIds: ReadonlySet<string>): Promise<void> {
    this.assertWritable()
    const removed: Array<[string, SshCredentialSecret]> = []
    for (const id of Object.keys(this.secrets)) {
      if (!validIds.has(id)) {
        removed.push([id, this.secrets[id]!])
        delete this.secrets[id]
      }
    }
    if (removed.length === 0) return
    try {
      await this.persist()
    } catch (error) {
      for (const [id, secret] of removed) {
        if (!(id in this.secrets)) {
          this.secrets[id] = secret
        }
      }
      throw error
    }
    this.onChanged(this.pushPayload())
  }

  private persist(): Promise<void> {
    const run = async (): Promise<void> => {
      this.assertWritable()
      const canEncrypt = this.cipher ? await this.cipher.available() : false
      this.plainText = !canEncrypt || (this.cipher?.plainText() ?? true)
      const data: SecretsFile =
        canEncrypt && this.cipher
          ? {
              version: VERSION,
              encrypted: true,
              plainText: this.plainText,
              payload: (await this.cipher.encrypt(JSON.stringify(this.secrets))).toString('base64'),
            }
          : {
              version: VERSION,
              encrypted: false,
              plainText: true,
              payload: this.secrets,
            }
      await writeFileAtomic(this.file, `${JSON.stringify(data, null, 2)}\n`, FILE_MODE)
    }
    const next = this.writeQueue.then(run, run)
    this.writeQueue = next.catch(() => {})
    return next
  }
}
