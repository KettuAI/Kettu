// 零知识端到端加密内核：256-bit 同步主密钥、防输错恢复码、HKDF 分域子密钥派生、
// 严格 AAD 绑定的 AES-256-GCM 二进制密文信封、配对设备密钥交接信封以及本机安全存储适配。

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  isConfigSyncDomain,
  type ConfigSyncDomain,
  type EncryptedSyncBlob,
  type SyncKeyHandoffEnvelope,
} from '@shared/config-sync'
import { quarantineFile, readJsonFile, UnreadFileError, writeFileAtomic } from '../json-file'
import type { IdentityCipher } from '../remote-identity'

export const SYNC_MASTER_KEY_BYTES = 32
export const SYNC_IV_BYTES = 12
export const SYNC_AUTH_TAG_BYTES = 16
export const SYNC_ENVELOPE_VERSION = 1
export const SYNC_RECOVERY_PREFIX = 'KTSK'
export const SYNC_DEFAULT_HANDOFF_TTL_MS = 5 * 60_000

const ENVELOPE_MAGIC = Buffer.from('KTSY', 'ascii')
const ENVELOPE_HEADER_BYTES = ENVELOPE_MAGIC.length + 1 + 1 + SYNC_IV_BYTES
const ENVELOPE_MIN_BYTES = ENVELOPE_HEADER_BYTES + SYNC_AUTH_TAG_BYTES
const HKDF_DEFAULT_SALT = Buffer.from('kettu-sync/hkdf-salt/1', 'utf8')
const RECOVERY_VERSION = 1
const RECOVERY_CHECKSUM_BYTES = 2
const RECOVERY_PAYLOAD_BYTES = 1 + SYNC_MASTER_KEY_BYTES + RECOVERY_CHECKSUM_BYTES
// 35 字节 * 8 = 280 位，正好映射为 56 个 5-bit 字符（无尾部填充位）
const RECOVERY_ENCODED_CHARS = 56
// 排除易混淆字符 I、L、O、U 的 32 字符表
const BASE32_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const BASE32_LOOKUP = new Map<string, number>([...BASE32_ALPHABET].map((ch, index) => [ch, index]))
const KEY_FILE_MODE = 0o600
const KEY_FILE_VERSION = 1
const MAX_KEY_FILE_CHARS = 4096
const MAX_HANDOFF_CLOCK_SKEW_MS = 60_000

export type SyncCryptoErrorCode =
  | 'invalid_key'
  | 'invalid_domain'
  | 'invalid_aad'
  | 'invalid_recovery_code'
  | 'invalid_checksum'
  | 'invalid_envelope'
  | 'decrypt_failed'
  | 'invalid_handoff'
  | 'handoff_expired'
  | 'handoff_replay'

export class SyncCryptoError extends Error {
  readonly code: SyncCryptoErrorCode

  constructor(code: SyncCryptoErrorCode, message: string) {
    super(message)
    this.name = 'SyncCryptoError'
    this.code = code
  }
}

/** 校验并断言输入为合法的 256-bit 主密钥。 */
function assertMasterKey(key: Uint8Array): void {
  if (!(key instanceof Uint8Array) || key.byteLength !== SYNC_MASTER_KEY_BYTES) {
    throw new SyncCryptoError(
      'invalid_key',
      `Sync master key must be exactly ${SYNC_MASTER_KEY_BYTES} bytes`,
    )
  }
}

/** 生成 256-bit 随机同步主密钥。 */
export function generateMasterKey(): Uint8Array {
  return new Uint8Array(randomBytes(SYNC_MASTER_KEY_BYTES))
}

/** 计算主密钥的非敏感 16 位十六进制展示指纹（不可逆推主密钥）。 */
export function masterKeyFingerprint(masterKey: Uint8Array): string {
  assertMasterKey(masterKey)
  return createHash('sha256')
    .update('kettu-sync/fingerprint/1\n')
    .update(masterKey)
    .digest('hex')
    .slice(0, 16)
}

function recoveryChecksum(versionAndKey: Uint8Array): Buffer {
  return createHash('sha256')
    .update('kettu-sync/recovery/1\n')
    .update(versionAndKey)
    .digest()
    .subarray(0, RECOVERY_CHECKSUM_BYTES)
}

function encodeBase32NoPad(bytes: Uint8Array): string {
  let out = ''
  let buffer = 0
  let bits = 0
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      out += BASE32_ALPHABET[(buffer >>> bits) & 0x1f]!
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(buffer << (5 - bits)) & 0x1f]!
  }
  return out
}

function decodeBase32Exact(encoded: string, expectedBytes: number): Uint8Array | null {
  const out = new Uint8Array(expectedBytes)
  let buffer = 0
  let bits = 0
  let offset = 0
  for (const ch of encoded) {
    const value = BASE32_LOOKUP.get(ch)
    if (value === undefined) return null
    buffer = (buffer << 5) | value
    bits += 5
    while (bits >= 8) {
      bits -= 8
      if (offset >= expectedBytes) return null
      out[offset++] = (buffer >>> bits) & 0xff
    }
  }
  if (offset !== expectedBytes || bits !== 0) return null
  return out
}

/**
 * 将 256-bit 同步主密钥编码为带 16-bit SHA-256 校验和的人类可读恢复码（`KTSK-XXXX-...`）。
 */
export function encodeRecoveryCode(masterKey: Uint8Array): string {
  assertMasterKey(masterKey)
  const payload = new Uint8Array(RECOVERY_PAYLOAD_BYTES)
  payload[0] = RECOVERY_VERSION
  payload.set(masterKey, 1)
  const checksum = recoveryChecksum(payload.subarray(0, 1 + SYNC_MASTER_KEY_BYTES))
  payload.set(checksum, 1 + SYNC_MASTER_KEY_BYTES)
  const encoded = encodeBase32NoPad(payload)
  const groups: string[] = [SYNC_RECOVERY_PREFIX]
  for (let i = 0; i < encoded.length; i += 4) {
    groups.push(encoded.slice(i, i + 4))
  }
  return groups.join('-')
}

/**
 * 解析并校验恢复码：忽略大小写、空白与连字符，立即捕获非法字符、版本不符或校验和错误。
 */
export function decodeRecoveryCode(code: string): Uint8Array {
  if (typeof code !== 'string') {
    throw new SyncCryptoError('invalid_recovery_code', 'Recovery code must be a string')
  }
  const normalized = code.replace(/[\s-]+/g, '').toUpperCase()
  if (!normalized.startsWith(SYNC_RECOVERY_PREFIX)) {
    throw new SyncCryptoError(
      'invalid_recovery_code',
      `Recovery code must start with ${SYNC_RECOVERY_PREFIX}`,
    )
  }
  const body = normalized.slice(SYNC_RECOVERY_PREFIX.length)
  if (body.length !== RECOVERY_ENCODED_CHARS) {
    throw new SyncCryptoError(
      'invalid_recovery_code',
      `Recovery code has invalid length (${body.length})`,
    )
  }
  const payload = decodeBase32Exact(body, RECOVERY_PAYLOAD_BYTES)
  if (!payload) {
    throw new SyncCryptoError('invalid_recovery_code', 'Recovery code contains invalid characters')
  }
  if (payload[0] !== RECOVERY_VERSION) {
    throw new SyncCryptoError(
      'invalid_recovery_code',
      `Unsupported recovery code version: ${payload[0]}`,
    )
  }
  const expected = recoveryChecksum(payload.subarray(0, 1 + SYNC_MASTER_KEY_BYTES))
  const actual = Buffer.from(
    payload.buffer,
    payload.byteOffset + 1 + SYNC_MASTER_KEY_BYTES,
    RECOVERY_CHECKSUM_BYTES,
  )
  if (!timingSafeEqual(expected, actual)) {
    throw new SyncCryptoError('invalid_checksum', 'Recovery code checksum mismatch')
  }
  return new Uint8Array(payload.slice(1, 1 + SYNC_MASTER_KEY_BYTES))
}

/**
 * 通过 HKDF-SHA256 按同步域派生独立的 256-bit 子密钥，隔离各域加密上下文。
 */
export function deriveDomainKey(
  masterKey: Uint8Array,
  domain: ConfigSyncDomain,
  salt: Uint8Array | string = HKDF_DEFAULT_SALT,
): Uint8Array {
  assertMasterKey(masterKey)
  if (!isConfigSyncDomain(domain)) {
    throw new SyncCryptoError('invalid_domain', `Unknown sync domain: ${String(domain)}`)
  }
  const saltBuf = typeof salt === 'string' ? Buffer.from(salt, 'utf8') : Buffer.from(salt)
  const info = Buffer.from(`kettu-sync/domain/1/${domain}`, 'utf8')
  const derived = hkdfSync('sha256', masterKey, saltBuf, info, SYNC_MASTER_KEY_BYTES)
  return new Uint8Array(derived)
}

export interface SyncAadParams {
  accountId: string
  domain: ConfigSyncDomain
  schemaVersion: number
  itemId: string
}

function assertAadToken(name: string, value: string): void {
  if (typeof value !== 'string' || value.length === 0 || /[\r\n\0]/.test(value)) {
    throw new SyncCryptoError('invalid_aad', `Invalid ${name} for sync AAD`)
  }
}

/**
 * 构造严格绑定账号、同步域、协议版本与条目 ID 的 AAD 字符串，防止跨账号/跨域/跨条目替换。
 */
export function buildSyncAad(params: SyncAadParams): string {
  assertAadToken('accountId', params.accountId)
  if (!isConfigSyncDomain(params.domain)) {
    throw new SyncCryptoError('invalid_domain', `Unknown sync domain: ${String(params.domain)}`)
  }
  if (!Number.isInteger(params.schemaVersion) || params.schemaVersion < 1) {
    throw new SyncCryptoError('invalid_aad', 'schemaVersion must be a positive integer')
  }
  assertAadToken('itemId', params.itemId)
  return `kettu-sync/1\n${params.accountId}\n${params.domain}\n${params.schemaVersion}\n${params.itemId}`
}

export interface SyncEnvelopeParts {
  version: number
  flags: number
  iv: Uint8Array
  ciphertext: Uint8Array
  authTag: Uint8Array
}

/** 将 IV、密文体与认证标签编码为带魔数和版本头的二进制信封。 */
export function encodeSyncEnvelope(parts: {
  iv: Uint8Array
  ciphertext: Uint8Array
  authTag: Uint8Array
}): Uint8Array {
  if (parts.iv.byteLength !== SYNC_IV_BYTES) {
    throw new SyncCryptoError('invalid_envelope', `IV must be ${SYNC_IV_BYTES} bytes`)
  }
  if (parts.authTag.byteLength !== SYNC_AUTH_TAG_BYTES) {
    throw new SyncCryptoError('invalid_envelope', `Auth tag must be ${SYNC_AUTH_TAG_BYTES} bytes`)
  }
  const out = new Uint8Array(
    ENVELOPE_HEADER_BYTES + parts.ciphertext.byteLength + SYNC_AUTH_TAG_BYTES,
  )
  out.set(ENVELOPE_MAGIC, 0)
  out[4] = SYNC_ENVELOPE_VERSION
  out[5] = 0
  out.set(parts.iv, 6)
  out.set(parts.ciphertext, ENVELOPE_HEADER_BYTES)
  out.set(parts.authTag, ENVELOPE_HEADER_BYTES + parts.ciphertext.byteLength)
  return out
}

/** 解码二进制密文信封并严格校验魔数、版本、保留位与最小长度。 */
export function decodeSyncEnvelope(bytes: Uint8Array): SyncEnvelopeParts {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < ENVELOPE_MIN_BYTES) {
    throw new SyncCryptoError('invalid_envelope', 'Encrypted sync envelope is truncated')
  }
  for (let i = 0; i < ENVELOPE_MAGIC.length; i++) {
    if (bytes[i] !== ENVELOPE_MAGIC[i]) {
      throw new SyncCryptoError('invalid_envelope', 'Invalid sync envelope magic header')
    }
  }
  const version = bytes[4]!
  if (version !== SYNC_ENVELOPE_VERSION) {
    throw new SyncCryptoError('invalid_envelope', `Unsupported sync envelope version: ${version}`)
  }
  const flags = bytes[5]!
  if (flags !== 0) {
    throw new SyncCryptoError('invalid_envelope', `Unsupported sync envelope flags: ${flags}`)
  }
  const iv = bytes.subarray(6, ENVELOPE_HEADER_BYTES)
  const tagStart = bytes.byteLength - SYNC_AUTH_TAG_BYTES
  const ciphertext = bytes.subarray(ENVELOPE_HEADER_BYTES, tagStart)
  const authTag = bytes.subarray(tagStart)
  return { version, flags, iv, ciphertext, authTag }
}

export interface EncryptSyncBlobParams extends SyncAadParams {
  masterKey: Uint8Array
  vaultGeneration: number
  plaintext: Uint8Array
}

/** 使用 HKDF 域子密钥与 AES-256-GCM（严格 AAD）加密原始字节载荷。 */
export function encryptSyncBytes(params: EncryptSyncBlobParams): EncryptedSyncBlob {
  const aad = buildSyncAad(params)
  const subkey = deriveDomainKey(params.masterKey, params.domain)
  const iv = new Uint8Array(randomBytes(SYNC_IV_BYTES))
  const cipher = createCipheriv('aes-256-gcm', subkey, iv)
  cipher.setAAD(Buffer.from(aad, 'utf8'))
  const encrypted = Buffer.concat([cipher.update(params.plaintext), cipher.final()])
  const authTag = cipher.getAuthTag()
  const envelope = encodeSyncEnvelope({
    iv,
    ciphertext: new Uint8Array(encrypted),
    authTag: new Uint8Array(authTag),
  })
  return {
    domain: params.domain,
    itemId: params.itemId,
    schemaVersion: params.schemaVersion,
    vaultGeneration: params.vaultGeneration,
    ciphertext: envelope,
    aad,
  }
}

export interface DecryptSyncBlobParams extends SyncAadParams {
  masterKey: Uint8Array
  ciphertext: Uint8Array
}

/** 校验信封格式与严格 AAD 后解密 AES-256-GCM 密文；任何篡改均直接拒绝。 */
export function decryptSyncBytes(params: DecryptSyncBlobParams): Uint8Array {
  const aad = buildSyncAad(params)
  const subkey = deriveDomainKey(params.masterKey, params.domain)
  const envelope = decodeSyncEnvelope(params.ciphertext)
  try {
    const decipher = createDecipheriv('aes-256-gcm', subkey, envelope.iv)
    decipher.setAAD(Buffer.from(aad, 'utf8'))
    decipher.setAuthTag(envelope.authTag)
    const decrypted = Buffer.concat([decipher.update(envelope.ciphertext), decipher.final()])
    return new Uint8Array(decrypted)
  } catch {
    throw new SyncCryptoError(
      'decrypt_failed',
      `Failed to authenticate or decrypt sync item ${params.domain}/${params.itemId}`,
    )
  }
}

/** 将 JSON 可序列化对象编码为 UTF-8 并加密为同步密文对象。 */
export function encryptSyncJson(
  params: Omit<EncryptSyncBlobParams, 'plaintext'> & { payload: unknown },
): EncryptedSyncBlob {
  const plaintext = Buffer.from(JSON.stringify(params.payload), 'utf8')
  return encryptSyncBytes({
    ...params,
    plaintext: new Uint8Array(plaintext),
  })
}

/** 解密同步密文对象并解析为 JSON 值。 */
export function decryptSyncJson<T = unknown>(params: DecryptSyncBlobParams): T {
  const bytes = decryptSyncBytes(params)
  try {
    return JSON.parse(Buffer.from(bytes).toString('utf8')) as T
  } catch {
    throw new SyncCryptoError(
      'decrypt_failed',
      `Decrypted sync item ${params.domain}/${params.itemId} is not valid JSON`,
    )
  }
}

export interface EncodeKeyHandoffParams {
  masterKey: Uint8Array
  accountId: string
  sourceDeviceId: string
  targetDeviceId: string
  ttlMs?: number
  now?: number
}

/**
 * 编码用于已配对在线设备间（经 Noise 加密通道）转交同步主密钥的限时防重放信封。
 */
export function encodeKeyHandoff(params: EncodeKeyHandoffParams): string {
  assertMasterKey(params.masterKey)
  assertAadToken('accountId', params.accountId)
  assertAadToken('sourceDeviceId', params.sourceDeviceId)
  assertAadToken('targetDeviceId', params.targetDeviceId)
  const now = params.now ?? Date.now()
  const ttlMs = params.ttlMs ?? SYNC_DEFAULT_HANDOFF_TTL_MS
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new SyncCryptoError('invalid_handoff', 'Handoff TTL must be positive')
  }
  const envelope: SyncKeyHandoffEnvelope = {
    version: 1,
    accountId: params.accountId,
    sourceDeviceId: params.sourceDeviceId,
    targetDeviceId: params.targetDeviceId,
    nonce: randomBytes(16).toString('base64url'),
    issuedAt: now,
    expiresAt: now + ttlMs,
    masterKeyBase64: Buffer.from(params.masterKey).toString('base64'),
    keyFingerprint: masterKeyFingerprint(params.masterKey),
  }
  return JSON.stringify(envelope)
}

export interface DecodeKeyHandoffOptions {
  expectedAccountId: string
  expectedTargetDeviceId?: string
  now?: number
  maxClockSkewMs?: number
  /** 可选已见 nonce 集合；命中时视为重放攻击拒绝，校验通过后会记录当前 nonce。 */
  seenNonces?: Set<string>
}

/**
 * 解码并严格校验来自已配对设备的同步主密钥交接信封（验证账号、目标设备、过期时间、指纹与防重放）。
 */
export function decodeKeyHandoff(
  raw: string,
  options: DecodeKeyHandoffOptions,
): { masterKey: Uint8Array; envelope: SyncKeyHandoffEnvelope } {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new SyncCryptoError('invalid_handoff', 'Key handoff payload is not valid JSON')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new SyncCryptoError('invalid_handoff', 'Key handoff payload must be an object')
  }
  const record = parsed as Record<string, unknown>
  if (record.version !== 1) {
    throw new SyncCryptoError('invalid_handoff', 'Unsupported key handoff version')
  }
  const {
    accountId,
    sourceDeviceId,
    targetDeviceId,
    nonce,
    issuedAt,
    expiresAt,
    masterKeyBase64,
    keyFingerprint,
  } = record
  if (
    typeof accountId !== 'string' ||
    typeof sourceDeviceId !== 'string' ||
    typeof targetDeviceId !== 'string' ||
    typeof nonce !== 'string' ||
    nonce.length < 16 ||
    typeof issuedAt !== 'number' ||
    !Number.isFinite(issuedAt) ||
    typeof expiresAt !== 'number' ||
    !Number.isFinite(expiresAt) ||
    typeof masterKeyBase64 !== 'string' ||
    typeof keyFingerprint !== 'string'
  ) {
    throw new SyncCryptoError('invalid_handoff', 'Key handoff envelope has malformed fields')
  }
  if (accountId !== options.expectedAccountId) {
    throw new SyncCryptoError('invalid_handoff', 'Key handoff accountId mismatch')
  }
  if (options.expectedTargetDeviceId && targetDeviceId !== options.expectedTargetDeviceId) {
    throw new SyncCryptoError('invalid_handoff', 'Key handoff targetDeviceId mismatch')
  }
  if (expiresAt <= issuedAt) {
    throw new SyncCryptoError('invalid_handoff', 'Key handoff expiry window is invalid')
  }
  const now = options.now ?? Date.now()
  const maxSkew = options.maxClockSkewMs ?? MAX_HANDOFF_CLOCK_SKEW_MS
  if (now > expiresAt) {
    throw new SyncCryptoError('handoff_expired', 'Key handoff envelope has expired')
  }
  if (issuedAt > now + maxSkew) {
    throw new SyncCryptoError('invalid_handoff', 'Key handoff issuedAt is too far in the future')
  }
  if (options.seenNonces?.has(nonce)) {
    throw new SyncCryptoError('handoff_replay', 'Key handoff nonce has already been used')
  }

  const keyBytes = Buffer.from(masterKeyBase64, 'base64')
  if (
    keyBytes.length !== SYNC_MASTER_KEY_BYTES ||
    keyBytes.toString('base64') !== masterKeyBase64
  ) {
    throw new SyncCryptoError('invalid_handoff', 'Key handoff masterKey is invalid')
  }
  const masterKey = new Uint8Array(keyBytes)
  if (masterKeyFingerprint(masterKey) !== keyFingerprint) {
    throw new SyncCryptoError('invalid_handoff', 'Key handoff fingerprint mismatch')
  }

  options.seenNonces?.add(nonce)
  return {
    masterKey,
    envelope: {
      version: 1,
      accountId,
      sourceDeviceId,
      targetDeviceId,
      nonce,
      issuedAt,
      expiresAt,
      masterKeyBase64,
      keyFingerprint,
    },
  }
}

/** 同步主密钥的本机安全存储抽象（桌面端接入系统钥匙串，daemon 使用 0600 权限文件）。 */
export interface SyncKeyStore {
  hasKey(accountId: string): Promise<boolean>
  loadKey(accountId: string): Promise<{ masterKey: Uint8Array; plainText: boolean } | null>
  saveKey(accountId: string, masterKey: Uint8Array): Promise<{ plainText: boolean }>
  deleteKey(accountId: string): Promise<void>
}

interface StoredKeyFile {
  version: 1
  masterKey: string
  encrypted: boolean
  plainText: boolean
}

function keyFilePath(dir: string, accountId: string): string {
  const hash = createHash('sha256').update(accountId).digest('hex').slice(0, 16)
  return join(dir, `sync-key-${hash}.json`)
}

function isBase64MasterKey(text: unknown): text is string {
  if (typeof text !== 'string') return false
  const buf = Buffer.from(text, 'base64')
  return buf.length === SYNC_MASTER_KEY_BYTES && buf.toString('base64') === text
}

function parseStoredKeyFile(raw: unknown): StoredKeyFile | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const { version, masterKey, encrypted, plainText } = raw as Record<string, unknown>
  if (
    version !== KEY_FILE_VERSION ||
    typeof masterKey !== 'string' ||
    masterKey.length > MAX_KEY_FILE_CHARS ||
    typeof encrypted !== 'boolean' ||
    typeof plainText !== 'boolean'
  ) {
    return null
  }
  if (!encrypted && !isBase64MasterKey(masterKey)) return null
  return { version, masterKey, encrypted, plainText }
}

/**
 * 桌面端安全存储适配器：优先通过 `IdentityCipher`（Electron safeStorage / 系统钥匙串）加密，
 * 无可用系统钥匙串时退化为仅当前用户可读的 0600 文件，并在系统提示重加密时自动回写。
 */
export class SafeStorageSyncKeyStore implements SyncKeyStore {
  constructor(
    private readonly dir: string,
    private readonly cipher: IdentityCipher,
  ) {}

  async hasKey(accountId: string): Promise<boolean> {
    const loaded = await this.loadKey(accountId)
    return loaded !== null
  }

  async loadKey(accountId: string): Promise<{ masterKey: Uint8Array; plainText: boolean } | null> {
    const path = keyFilePath(this.dir, accountId)
    const read = await readJsonFile(path)
    if (read.kind === 'missing') return null
    if (read.kind === 'failed') throw new UnreadFileError(path, read.reason)
    const parsed = read.kind === 'ok' ? parseStoredKeyFile(read.value) : null
    if (!parsed) {
      await quarantineFile(path).catch(() => undefined)
      return null
    }
    if (!parsed.encrypted) {
      return {
        masterKey: new Uint8Array(Buffer.from(parsed.masterKey, 'base64')),
        plainText: true,
      }
    }
    const { result, shouldReEncrypt } = await this.cipher.decrypt(
      Buffer.from(parsed.masterKey, 'base64'),
    )
    if (!isBase64MasterKey(result)) {
      await quarantineFile(path).catch(() => undefined)
      return null
    }
    const masterKey = new Uint8Array(Buffer.from(result, 'base64'))
    if (shouldReEncrypt) {
      await this.saveKey(accountId, masterKey)
    }
    return { masterKey, plainText: parsed.plainText }
  }

  async saveKey(accountId: string, masterKey: Uint8Array): Promise<{ plainText: boolean }> {
    assertMasterKey(masterKey)
    const rawBase64 = Buffer.from(masterKey).toString('base64')
    const encrypted = await this.cipher.available()
    const plainText = !encrypted || this.cipher.plainText()
    const stored = encrypted ? (await this.cipher.encrypt(rawBase64)).toString('base64') : rawBase64
    const record: StoredKeyFile = {
      version: KEY_FILE_VERSION,
      masterKey: stored,
      encrypted,
      plainText,
    }
    await writeFileAtomic(
      keyFilePath(this.dir, accountId),
      `${JSON.stringify(record, null, 2)}\n`,
      KEY_FILE_MODE,
    )
    return { plainText }
  }

  async deleteKey(accountId: string): Promise<void> {
    await rm(keyFilePath(this.dir, accountId), { force: true })
  }
}

/**
 * Daemon 模式专用主密钥文件存储：直接以 0600 权限原子落盘（无系统钥匙串依赖）。
 */
export class FileSyncKeyStore implements SyncKeyStore {
  constructor(private readonly dir: string) {}

  async hasKey(accountId: string): Promise<boolean> {
    return (await this.loadKey(accountId)) !== null
  }

  async loadKey(accountId: string): Promise<{ masterKey: Uint8Array; plainText: boolean } | null> {
    const path = keyFilePath(this.dir, accountId)
    const read = await readJsonFile(path)
    if (read.kind === 'missing') return null
    if (read.kind === 'failed') throw new UnreadFileError(path, read.reason)
    const parsed = read.kind === 'ok' ? parseStoredKeyFile(read.value) : null
    if (!parsed || parsed.encrypted) {
      await quarantineFile(path).catch(() => undefined)
      return null
    }
    return {
      masterKey: new Uint8Array(Buffer.from(parsed.masterKey, 'base64')),
      plainText: true,
    }
  }

  async saveKey(accountId: string, masterKey: Uint8Array): Promise<{ plainText: boolean }> {
    assertMasterKey(masterKey)
    const record: StoredKeyFile = {
      version: KEY_FILE_VERSION,
      masterKey: Buffer.from(masterKey).toString('base64'),
      encrypted: false,
      plainText: true,
    }
    await writeFileAtomic(
      keyFilePath(this.dir, accountId),
      `${JSON.stringify(record, null, 2)}\n`,
      KEY_FILE_MODE,
    )
    return { plainText: true }
  }

  async deleteKey(accountId: string): Promise<void> {
    await rm(keyFilePath(this.dir, accountId), { force: true })
  }
}

/** 内存密钥存储实现，适合测试或临时无落盘场景。 */
export class InMemorySyncKeyStore implements SyncKeyStore {
  private readonly keys = new Map<string, Uint8Array>()

  async hasKey(accountId: string): Promise<boolean> {
    return this.keys.has(accountId)
  }

  async loadKey(accountId: string): Promise<{ masterKey: Uint8Array; plainText: boolean } | null> {
    const key = this.keys.get(accountId)
    return key ? { masterKey: new Uint8Array(key), plainText: false } : null
  }

  async saveKey(accountId: string, masterKey: Uint8Array): Promise<{ plainText: boolean }> {
    assertMasterKey(masterKey)
    this.keys.set(accountId, new Uint8Array(masterKey))
    return { plainText: false }
  }

  async deleteKey(accountId: string): Promise<void> {
    this.keys.delete(accountId)
  }
}
