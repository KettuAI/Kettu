// `ssh-secrets.json`: private keys, passphrases and passwords for Managed SSH Servers, kept apart
// from metadata, encrypted by the OS keychain in the desktop app, and written with 0600 mode in
// either runtime. Secrets are pushed strictly to agent-host memory and never returned to clients.

import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { utils as sshUtils } from 'ssh2'
import type { SshCredentialSecret, SshSecretsPush } from '@shared/ssh-vault'
import { quarantineFile, readJsonFile, writeFileAtomic } from './json-file'
import type { Logger } from './log'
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
    const canEncrypt = options.cipher ? await options.cipher.available() : false
    const defaultPlainText = !canEncrypt || (options.cipher?.plainText() ?? true)

    if (read.kind === 'missing') {
      return new SshSecretsStore(
        options.file,
        options.cipher,
        options.changed,
        options.log,
        {},
        defaultPlainText,
      )
    }

    if (read.kind === 'ok' && isRecord(read.value)) {
      const version = read.value.version
      if (typeof version === 'number' && version > VERSION) {
        throw new Error('ssh-secrets.json is from a newer version of Kettu.')
      }
      const encrypted = read.value.encrypted === true
      const payload = read.value.payload
      let decoded: Record<string, SshCredentialSecret> | null = null
      let shouldReEncrypt = false

      if (encrypted) {
        if (typeof payload === 'string' && payload.length <= MAX_SEALED_CHARS && options.cipher) {
          try {
            const dec = await options.cipher.decrypt(Buffer.from(payload, 'base64'))
            shouldReEncrypt = dec.shouldReEncrypt
            decoded = sanitizeSecretsMap(JSON.parse(dec.result) as unknown)
          } catch (error) {
            options.log.error('Could not decrypt ssh-secrets.json', error)
            throw new Error('Could not decrypt SSH credentials from system keychain.', {
              cause: error,
            })
          }
        }
      } else {
        decoded = sanitizeSecretsMap(payload)
      }

      if (decoded) {
        const store = new SshSecretsStore(
          options.file,
          options.cipher,
          options.changed,
          options.log,
          decoded,
          !encrypted || read.value.plainText === true,
        )
        if (shouldReEncrypt) await store.persist()
        return store
      }
    }

    const reason = read.kind === 'unreadable' ? `: ${read.reason}` : ''
    options.log.warn(`ssh-secrets.json is invalid${reason}; quarantining`)
    await quarantineFile(options.file)
    return new SshSecretsStore(
      options.file,
      options.cipher,
      options.changed,
      options.log,
      {},
      defaultPlainText,
    )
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
