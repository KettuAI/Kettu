// Gateway key store: generates `kgw_` keys (shown once) or validates self-filled keys (>=16 chars,
// unique), persists only SHA-256 hashes in an owner-only file, and never exposes hashes to clients.

import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  GATEWAY_KEY_ID_RE,
  GATEWAY_KEY_MAX_LENGTH,
  GATEWAY_KEY_MIN_LENGTH,
  GATEWAY_KEY_PREFIX,
  GATEWAY_MAX_KEYS,
  type GatewayControlKey,
  type GatewayKeyCap,
  type GatewayKeyCreateInput,
  type GatewayKeyCreateResult,
  type GatewayKeyInfo,
  type GatewayKeyOrigin,
  type GatewayKeyUpdatePatch,
} from '@shared/gateway'
import { addLogSecret } from '@shared/log/process-log'
import type { AgentId } from '@shared/thread'
import { HostError } from '../errors'

const STORE_VERSION = 1
const FILE_MODE = 0o600
const SHA256_HEX = /^[0-9a-f]{64}$/
const USE_FLUSH_DEBOUNCE_MS = 5_000

interface StoredGatewayKey {
  id: string
  name: string
  origin: GatewayKeyOrigin
  /** Lowercase hex SHA-256 of the raw key; never sent to clients. */
  hash: string
  providers: string[] | null
  monthlyCap: GatewayKeyCap | null
  expiresAt: number | null
  blocked: boolean
  blockedReason: string | null
  managedForAgentId: AgentId | null
  createdAt: number
  lastUsedAt: number | null
  revokedAt: number | null
}

interface StoredGatewayKeysFile {
  version: typeof STORE_VERSION
  keys: StoredGatewayKey[]
}

export function hashGatewayKey(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex')
}

export function generateGatewayKeySecret(): string {
  return `${GATEWAY_KEY_PREFIX}${randomBytes(24).toString('base64url')}`
}

function generateKeyId(): string {
  return `gw_${randomBytes(9).toString('hex')}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function writeAtomicJson(file: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: FILE_MODE })
  await rename(temp, file)
}

function toPublicInfo(record: StoredGatewayKey): GatewayKeyInfo {
  return {
    id: record.id,
    name: record.name,
    origin: record.origin,
    providers: record.providers ? [...record.providers] : null,
    monthlyCap: record.monthlyCap ? { ...record.monthlyCap } : null,
    expiresAt: record.expiresAt,
    blocked: record.blocked,
    blockedReason: record.blockedReason,
    managedForAgentId: record.managedForAgentId,
    createdAt: record.createdAt,
    lastUsedAt: record.lastUsedAt,
    revokedAt: record.revokedAt,
  }
}

function sanitizeStored(raw: unknown): StoredGatewayKey | null {
  if (!isRecord(raw)) return null
  if (typeof raw.id !== 'string' || !GATEWAY_KEY_ID_RE.test(raw.id)) return null
  if (typeof raw.name !== 'string' || raw.name.trim().length === 0) return null
  if (raw.origin !== 'generated' && raw.origin !== 'self_filled') return null
  if (typeof raw.hash !== 'string' || !SHA256_HEX.test(raw.hash)) return null
  const providers =
    raw.providers === null
      ? null
      : Array.isArray(raw.providers) && raw.providers.every((item) => typeof item === 'string')
        ? [...new Set(raw.providers)]
        : null
  const monthlyCap =
    isRecord(raw.monthlyCap) &&
    typeof raw.monthlyCap.amount === 'number' &&
    Number.isFinite(raw.monthlyCap.amount) &&
    raw.monthlyCap.amount > 0 &&
    typeof raw.monthlyCap.currency === 'string'
      ? { amount: raw.monthlyCap.amount, currency: raw.monthlyCap.currency }
      : null
  return {
    id: raw.id,
    name: raw.name.trim(),
    origin: raw.origin,
    hash: raw.hash,
    providers,
    monthlyCap,
    expiresAt:
      typeof raw.expiresAt === 'number' && Number.isFinite(raw.expiresAt) ? raw.expiresAt : null,
    blocked: raw.blocked === true,
    blockedReason: typeof raw.blockedReason === 'string' ? raw.blockedReason : null,
    managedForAgentId:
      typeof raw.managedForAgentId === 'string' ? (raw.managedForAgentId as AgentId) : null,
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now(),
    lastUsedAt: typeof raw.lastUsedAt === 'number' ? raw.lastUsedAt : null,
    revokedAt: typeof raw.revokedAt === 'number' ? raw.revokedAt : null,
  }
}

export interface GatewayKeyStoreOptions {
  userDataPath: string
  now?: () => number
}

export class GatewayKeyStore {
  private readonly file: string
  private readonly now: () => number
  private readonly records = new Map<string, StoredGatewayKey>()
  private writeQueue: Promise<void> = Promise.resolve()
  private useFlushTimer: ReturnType<typeof setTimeout> | null = null

  constructor(options: GatewayKeyStoreOptions) {
    this.file = path.join(options.userDataPath, 'state', 'gateway-keys.json')
    this.now = options.now ?? (() => Date.now())
  }

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.file, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      if (!isRecord(parsed) || parsed.version !== STORE_VERSION || !Array.isArray(parsed.keys)) {
        return
      }
      this.records.clear()
      for (const entry of parsed.keys) {
        const clean = sanitizeStored(entry)
        if (clean && !this.records.has(clean.id)) {
          this.records.set(clean.id, clean)
        }
      }
    } catch {
      // Missing file starts empty.
    }
  }

  hasActiveKeys(): boolean {
    for (const record of this.records.values()) {
      if (record.revokedAt === null) return true
    }
    return false
  }

  /** Active keys as public metadata; never exposes SHA-256 hashes or secrets. */
  listPublic(): GatewayKeyInfo[] {
    return [...this.records.values()]
      .filter((record) => record.revokedAt === null)
      .map(toPublicInfo)
  }

  /** Active keys formatted for the gateway helper's `keys` control message. */
  toControlKeys(): GatewayControlKey[] {
    const out: GatewayControlKey[] = []
    for (const record of this.records.values()) {
      if (record.revokedAt !== null) continue
      out.push({
        id: record.id,
        name: record.name,
        hash: record.hash,
        providers: record.providers ? [...record.providers] : null,
        blocked: record.blocked,
        ...(record.blockedReason ? { blocked_reason: record.blockedReason } : {}),
        expires: record.expiresAt,
      })
    }
    return out
  }

  private hasHash(hash: string): boolean {
    for (const record of this.records.values()) {
      if (record.revokedAt === null && record.hash === hash) return true
    }
    return false
  }

  async create(input: GatewayKeyCreateInput): Promise<GatewayKeyCreateResult> {
    const activeCount = this.listPublic().length
    if (activeCount >= GATEWAY_MAX_KEYS) {
      throw new HostError(
        'invalid_params',
        `At most ${GATEWAY_MAX_KEYS} active gateway keys are allowed.`,
      )
    }

    const isSelfFilled = typeof input.secret === 'string' && input.secret.length > 0
    if (isSelfFilled && input.managedForAgentId) {
      throw new HostError(
        'invalid_params',
        'Managed terminal config keys must be automatically generated.',
      )
    }

    let rawSecret: string
    let origin: GatewayKeyOrigin
    let hash: string

    if (isSelfFilled) {
      const secret = input.secret!
      if (secret.length < GATEWAY_KEY_MIN_LENGTH || secret.length > GATEWAY_KEY_MAX_LENGTH) {
        throw new HostError(
          'invalid_params',
          `Gateway key must be between ${GATEWAY_KEY_MIN_LENGTH} and ${GATEWAY_KEY_MAX_LENGTH} characters.`,
        )
      }
      if (/[\s\0]/.test(secret)) {
        throw new HostError('invalid_params', 'Gateway key must not contain whitespace or NUL.')
      }
      hash = hashGatewayKey(secret)
      if (this.hasHash(hash)) {
        throw new HostError('invalid_params', 'A gateway key with the same secret already exists.')
      }
      rawSecret = secret
      origin = 'self_filled'
    } else {
      origin = 'generated'
      let generated = generateGatewayKeySecret()
      let candidateHash = hashGatewayKey(generated)
      while (this.hasHash(candidateHash)) {
        generated = generateGatewayKeySecret()
        candidateHash = hashGatewayKey(generated)
      }
      rawSecret = generated
      hash = candidateHash
    }

    addLogSecret(rawSecret)

    let id = generateKeyId()
    while (this.records.has(id)) id = generateKeyId()

    const record: StoredGatewayKey = {
      id,
      name: input.name.trim(),
      origin,
      hash,
      providers: input.providers ? [...input.providers] : null,
      monthlyCap: input.monthlyCap ? { ...input.monthlyCap } : null,
      expiresAt: input.expiresAt ?? null,
      blocked: false,
      blockedReason: null,
      managedForAgentId: input.managedForAgentId ?? null,
      createdAt: this.now(),
      lastUsedAt: null,
      revokedAt: null,
    }

    this.records.set(id, record)
    await this.persist()
    return {
      key: toPublicInfo(record),
      secret: origin === 'generated' ? rawSecret : null,
    }
  }

  async update(patch: GatewayKeyUpdatePatch): Promise<GatewayKeyInfo> {
    const current = this.records.get(patch.id)
    if (!current || current.revokedAt !== null) {
      throw new HostError('not_found', `Gateway key "${patch.id}" was not found.`)
    }
    if (patch.name !== undefined) current.name = patch.name.trim()
    if (patch.providers !== undefined) {
      current.providers = patch.providers ? [...patch.providers] : null
    }
    if (patch.monthlyCap !== undefined) {
      current.monthlyCap = patch.monthlyCap ? { ...patch.monthlyCap } : null
      if (current.monthlyCap === null && current.blocked) {
        current.blocked = false
        current.blockedReason = null
      }
    }
    if (patch.expiresAt !== undefined) current.expiresAt = patch.expiresAt
    await this.persist()
    return toPublicInfo(current)
  }

  /** Revokes a key immediately and returns its metadata, or null if already missing/revoked. */
  async revoke(keyId: string): Promise<GatewayKeyInfo | null> {
    const current = this.records.get(keyId)
    if (!current || current.revokedAt !== null) return null
    current.revokedAt = this.now()
    await this.persist()
    return toPublicInfo(current)
  }

  async setBlocked(keyId: string, blocked: boolean, reason: string | null): Promise<boolean> {
    const current = this.records.get(keyId)
    if (!current || current.revokedAt !== null) return false
    const nextReason = blocked ? (reason ?? null) : null
    if (current.blocked === blocked && current.blockedReason === nextReason) return false
    current.blocked = blocked
    current.blockedReason = nextReason
    await this.persist()
    return true
  }

  /** Records last-used timestamp with debounced persistence to keep hot request paths fast. */
  recordUse(keyId: string, at: number): void {
    const current = this.records.get(keyId)
    if (!current || current.revokedAt !== null) return
    if (current.lastUsedAt !== null && at <= current.lastUsedAt) return
    current.lastUsedAt = at
    if (!this.useFlushTimer) {
      this.useFlushTimer = setTimeout(() => {
        this.useFlushTimer = null
        void this.persist().catch(() => {})
      }, USE_FLUSH_DEBOUNCE_MS)
      this.useFlushTimer.unref?.()
    }
  }

  private async persist(): Promise<void> {
    // Only keep active keys on disk; revoked keys are dropped so no stale hash lingers.
    const snapshot: StoredGatewayKeysFile = {
      version: STORE_VERSION,
      keys: [...this.records.values()]
        .filter((record) => record.revokedAt === null)
        .map((record) => ({
          ...record,
          providers: record.providers ? [...record.providers] : null,
          monthlyCap: record.monthlyCap ? { ...record.monthlyCap } : null,
        })),
    }
    const next = this.writeQueue.then(() => writeAtomicJson(this.file, snapshot))
    this.writeQueue = next.catch(() => {})
    await next
  }

  async flush(): Promise<void> {
    if (this.useFlushTimer) {
      clearTimeout(this.useFlushTimer)
      this.useFlushTimer = null
      await this.persist()
      return
    }
    await this.writeQueue
  }
}
