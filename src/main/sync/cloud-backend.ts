// 官方 Kettu 云端加密密文库后端客户端：实现 SyncStorageBackend 契约，
// 对接 `<accountUrl>/api/v1/sync` REST 接口并清晰处理 403/409/410/412 等业务响应。

import { ACCOUNT_URL } from '@shared/account-api'
import {
  CONFIG_SYNC_SCHEMA_VERSION,
  encodeSyncItemId,
  isConfigSyncDomain,
  type ConfigSyncDomain,
  type SyncDeleteResult,
  type SyncPutResult,
  type SyncRemoteGetResult,
  type SyncRemoteItemMeta,
  type SyncRemoteStatus,
  type SyncStorageBackend,
} from '@shared/config-sync'

const DEFAULT_TIMEOUT_MS = 30_000

export type SyncBackendErrorCode =
  | 'pro_required'
  | 'unauthorized'
  | 'etag_mismatch'
  | 'vault_generation_mismatch'
  | 'quota_exceeded'
  | 'http_error'
  | 'network'

export class SyncBackendError extends Error {
  readonly code: SyncBackendErrorCode
  readonly status?: number
  readonly currentEtag?: string | null
  readonly serverGeneration?: number

  constructor(
    code: SyncBackendErrorCode,
    message: string,
    extra: { status?: number; currentEtag?: string | null; serverGeneration?: number } = {},
  ) {
    super(message)
    this.name = 'SyncBackendError'
    this.code = code
    this.status = extra.status
    this.currentEtag = extra.currentEtag
    this.serverGeneration = extra.serverGeneration
  }
}

export interface KettuCloudSyncBackendOptions {
  /** 可选自定义后端 ID（默认 `'kettu-cloud'`；自建 Relay 使用 `'own-relay'`）。 */
  id?: string
  /** 账号服务基地址，默认 `https://www.kettu.sh`。 */
  accountUrl?: string
  /** 可选直接指定同步 API 基地址（如自建 Relay 的 `${ownRelayUrl}/v1/sync`），覆盖 `accountUrl`。 */
  syncBaseUrl?: string
  /** 动态获取当前有效的 Bearer Token（官方云 OAuth Access Token 或自建 Relay Access Key）。 */
  getAccessToken: () => Promise<string | null>
  /** 当前安装设备的稳定标识，随写请求透传至 `X-Sync-Device-Id`。 */
  deviceId?: string
  /** 可注入自定义 fetch 以便测试、代理或自签证书 TLS Pin 校验适配。 */
  fetch?: typeof fetch
  timeoutMs?: number
}

interface ParsedErrorBody {
  error?: string
  code?: string
  message?: string
  currentEtag?: string | null
  etag?: string | null
  vaultGeneration?: number
  serverGeneration?: number
  usedBytes?: number
  quotaBytes?: number | null
  revision?: number
  updatedAt?: number
}

function normalizeEtag(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : null
}

function parseIntHeader(headers: Headers, name: string, fallback = 0): number {
  const raw = headers.get(name)
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? Math.trunc(n) : fallback
}

async function readJsonSafe(response: Response): Promise<ParsedErrorBody | null> {
  try {
    const text = await response.text()
    if (!text.trim()) return null
    const parsed = JSON.parse(text) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as ParsedErrorBody) : null
  } catch {
    return null
  }
}

function isProRequiredResponse(status: number, body: ParsedErrorBody | null): boolean {
  if (status !== 403) return false
  const tag = (body?.error ?? body?.code ?? '').toLowerCase()
  return tag === 'pro_required' || tag === 'subscription_required'
}

/** 复制为独立的 ArrayBuffer 视图，确保严格类型下可直接作为 fetch BodyInit 传入。 */
function toFetchBody(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength))
  copy.set(bytes)
  return copy
}

export class KettuCloudSyncBackend implements SyncStorageBackend {
  readonly id: string
  private readonly syncBaseUrl: string
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number

  constructor(private readonly options: KettuCloudSyncBackendOptions) {
    this.id = options.id ?? 'kettu-cloud'
    if (options.syncBaseUrl) {
      this.syncBaseUrl = options.syncBaseUrl.replace(/\/+$/, '')
    } else {
      const base = (options.accountUrl ?? ACCOUNT_URL).replace(/\/+$/, '')
      this.syncBaseUrl = `${base}/api/v1/sync`
    }
    this.fetchImpl = options.fetch ?? fetch
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  }

  private async request(
    path: string,
    init: {
      method: string
      headers?: Record<string, string>
      body?: Uint8Array<ArrayBuffer> | string
    },
  ): Promise<Response> {
    const token = await this.options.getAccessToken()
    if (!token) {
      throw new SyncBackendError('unauthorized', 'Missing Kettu account access token', {
        status: 401,
      })
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      ...init.headers,
    }
    try {
      return await this.fetchImpl(`${this.syncBaseUrl}${path}`, {
        method: init.method,
        headers,
        body: init.body,
        signal: controller.signal,
      })
    } catch (error) {
      throw new SyncBackendError(
        'network',
        `Cloud sync request failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    } finally {
      clearTimeout(timer)
    }
  }

  private itemPath(domain: ConfigSyncDomain, itemId: string): string {
    const wireItemId = encodeSyncItemId(itemId)
    return `/items/${encodeURIComponent(domain)}/${encodeURIComponent(wireItemId)}`
  }

  async status(): Promise<SyncRemoteStatus> {
    const res = await this.request('/status', { method: 'GET' })
    const body = (await readJsonSafe(res)) as (Partial<SyncRemoteStatus> & ParsedErrorBody) | null
    if (isProRequiredResponse(res.status, body)) {
      return {
        enabled: false,
        proRequired: true,
        vaultGeneration: 0,
        cursor: 0,
        usedBytes: 0,
        quotaBytes: null,
      }
    }
    if (res.status === 401) {
      throw new SyncBackendError('unauthorized', body?.message ?? 'Unauthorized', { status: 401 })
    }
    if (!res.ok || !body) {
      throw new SyncBackendError(
        'http_error',
        body?.message ?? `Sync status failed with HTTP ${res.status}`,
        { status: res.status },
      )
    }
    return {
      enabled: body.enabled ?? true,
      ...(body.proRequired ? { proRequired: true } : {}),
      vaultGeneration: typeof body.vaultGeneration === 'number' ? body.vaultGeneration : 1,
      cursor: typeof body.cursor === 'number' ? body.cursor : 0,
      usedBytes: typeof body.usedBytes === 'number' ? body.usedBytes : 0,
      quotaBytes: typeof body.quotaBytes === 'number' ? body.quotaBytes : null,
      ...(typeof body.itemCount === 'number' ? { itemCount: body.itemCount } : {}),
    }
  }

  async list(
    params: { domain?: ConfigSyncDomain; since?: number; includeDeleted?: boolean } = {},
  ): Promise<{ vaultGeneration: number; nextCursor: number; items: SyncRemoteItemMeta[] }> {
    const query = new URLSearchParams()
    if (params.domain) query.set('domain', params.domain)
    if (params.since !== undefined) query.set('since', String(params.since))
    if (params.includeDeleted) query.set('includeDeleted', '1')
    const suffix = query.toString() ? `?${query.toString()}` : ''
    const res = await this.request(`/items${suffix}`, { method: 'GET' })
    const body = (await readJsonSafe(res)) as
      | ({
          vaultGeneration?: number
          nextCursor?: number
          items?: unknown[]
        } & ParsedErrorBody)
      | null

    if (isProRequiredResponse(res.status, body)) {
      throw new SyncBackendError('pro_required', body?.message ?? 'Pro subscription required', {
        status: 403,
      })
    }
    if (res.status === 401) {
      throw new SyncBackendError('unauthorized', body?.message ?? 'Unauthorized', { status: 401 })
    }
    if (!res.ok || !body) {
      throw new SyncBackendError(
        'http_error',
        body?.message ?? `Sync list failed with HTTP ${res.status}`,
        { status: res.status },
      )
    }
    const items: SyncRemoteItemMeta[] = []
    for (const raw of Array.isArray(body.items) ? body.items : []) {
      if (!raw || typeof raw !== 'object') continue
      const entry = raw as Record<string, unknown>
      if (!isConfigSyncDomain(entry.domain) || typeof entry.itemId !== 'string') continue
      items.push({
        domain: entry.domain,
        itemId: entry.itemId,
        schemaVersion:
          typeof entry.schemaVersion === 'number'
            ? entry.schemaVersion
            : CONFIG_SYNC_SCHEMA_VERSION,
        etag: typeof entry.etag === 'string' ? entry.etag : '',
        revision: typeof entry.revision === 'number' ? entry.revision : 0,
        updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : 0,
        deleted: Boolean(entry.deleted),
        sizeBytes: typeof entry.sizeBytes === 'number' ? entry.sizeBytes : 0,
        deviceId: typeof entry.deviceId === 'string' ? entry.deviceId : null,
      })
    }
    return {
      vaultGeneration: typeof body.vaultGeneration === 'number' ? body.vaultGeneration : 1,
      nextCursor: typeof body.nextCursor === 'number' ? body.nextCursor : (params.since ?? 0),
      items,
    }
  }

  async get(domain: ConfigSyncDomain, itemId: string): Promise<SyncRemoteGetResult> {
    const wireItemId = encodeSyncItemId(itemId)
    const res = await this.request(this.itemPath(domain, wireItemId), { method: 'GET' })
    if (res.status === 404) return null

    if (res.status === 410) {
      const body = await readJsonSafe(res)
      return {
        deleted: true,
        revision:
          typeof body?.revision === 'number'
            ? body.revision
            : parseIntHeader(res.headers, 'X-Sync-Revision', 0),
        updatedAt:
          typeof body?.updatedAt === 'number'
            ? body.updatedAt
            : parseIntHeader(res.headers, 'X-Sync-Updated-At', 0),
        etag: normalizeEtag(body?.etag ?? res.headers.get('ETag')),
      }
    }

    if (!res.ok) {
      const body = await readJsonSafe(res)
      if (isProRequiredResponse(res.status, body)) {
        throw new SyncBackendError('pro_required', body?.message ?? 'Pro subscription required', {
          status: 403,
        })
      }
      if (res.status === 401) {
        throw new SyncBackendError('unauthorized', body?.message ?? 'Unauthorized', { status: 401 })
      }
      throw new SyncBackendError(
        'http_error',
        body?.message ?? `Sync get failed with HTTP ${res.status}`,
        { status: res.status },
      )
    }

    const contentType = (res.headers.get('Content-Type') ?? '').toLowerCase()
    if (contentType.includes('application/json')) {
      const body = (await res.json()) as Record<string, unknown>
      const rawCipher = typeof body.ciphertext === 'string' ? body.ciphertext : ''
      return {
        deleted: false,
        domain,
        itemId: wireItemId,
        schemaVersion:
          typeof body.schemaVersion === 'number'
            ? body.schemaVersion
            : parseIntHeader(res.headers, 'X-Sync-Schema-Version', CONFIG_SYNC_SCHEMA_VERSION),
        vaultGeneration:
          typeof body.vaultGeneration === 'number'
            ? body.vaultGeneration
            : parseIntHeader(res.headers, 'X-Sync-Vault-Generation', 1),
        etag:
          normalizeEtag(typeof body.etag === 'string' ? body.etag : res.headers.get('ETag')) ?? '',
        revision:
          typeof body.revision === 'number'
            ? body.revision
            : parseIntHeader(res.headers, 'X-Sync-Revision', 0),
        updatedAt:
          typeof body.updatedAt === 'number'
            ? body.updatedAt
            : parseIntHeader(res.headers, 'X-Sync-Updated-At', 0),
        ciphertext: new Uint8Array(Buffer.from(rawCipher, 'base64')),
        deviceId:
          typeof body.deviceId === 'string' ? body.deviceId : res.headers.get('X-Sync-Device-Id'),
      }
    }

    const bytes = new Uint8Array(await res.arrayBuffer())
    return {
      deleted: false,
      domain,
      itemId: wireItemId,
      schemaVersion: parseIntHeader(
        res.headers,
        'X-Sync-Schema-Version',
        CONFIG_SYNC_SCHEMA_VERSION,
      ),
      vaultGeneration: parseIntHeader(res.headers, 'X-Sync-Vault-Generation', 1),
      etag: normalizeEtag(res.headers.get('ETag')) ?? '',
      revision: parseIntHeader(res.headers, 'X-Sync-Revision', 0),
      updatedAt: parseIntHeader(res.headers, 'X-Sync-Updated-At', 0),
      ciphertext: bytes,
      deviceId: res.headers.get('X-Sync-Device-Id'),
    }
  }

  async put(params: {
    domain: ConfigSyncDomain
    itemId: string
    schemaVersion: number
    vaultGeneration: number
    ciphertext: Uint8Array
    ifMatch?: string
    ifNoneMatch?: '*'
    deviceId?: string
  }): Promise<SyncPutResult> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/octet-stream',
      'X-Sync-Schema-Version': String(params.schemaVersion),
      'X-Sync-Vault-Generation': String(params.vaultGeneration),
    }
    if (params.ifMatch) headers['If-Match'] = params.ifMatch
    if (params.ifNoneMatch) headers['If-None-Match'] = params.ifNoneMatch
    const deviceId = params.deviceId ?? this.options.deviceId
    if (deviceId) headers['X-Sync-Device-Id'] = deviceId

    const res = await this.request(this.itemPath(params.domain, params.itemId), {
      method: 'PUT',
      headers,
      body: toFetchBody(params.ciphertext),
    })
    const body = await readJsonSafe(res)

    if (isProRequiredResponse(res.status, body)) {
      return { ok: false, reason: 'pro_required' }
    }
    if (res.status === 412) {
      return {
        ok: false,
        reason: 'etag_mismatch',
        currentEtag: normalizeEtag(body?.currentEtag ?? body?.etag ?? res.headers.get('ETag')),
      }
    }
    if (res.status === 409) {
      const serverGeneration =
        typeof body?.serverGeneration === 'number'
          ? body.serverGeneration
          : typeof body?.vaultGeneration === 'number'
            ? body.vaultGeneration
            : parseIntHeader(res.headers, 'X-Sync-Vault-Generation', 0)
      return {
        ok: false,
        reason: 'vault_generation_mismatch',
        serverGeneration,
      }
    }
    const errorTag = (body?.error ?? body?.code ?? '').toLowerCase()
    if (res.status === 413 || res.status === 507 || errorTag === 'quota_exceeded') {
      return {
        ok: false,
        reason: 'quota_exceeded',
        ...(typeof body?.usedBytes === 'number' && Number.isFinite(body.usedBytes)
          ? { usedBytes: body.usedBytes }
          : {}),
        ...(typeof body?.quotaBytes === 'number' && Number.isFinite(body.quotaBytes)
          ? { quotaBytes: body.quotaBytes }
          : body?.quotaBytes === null
            ? { quotaBytes: null }
            : {}),
        ...(typeof body?.message === 'string' && body.message.trim().length > 0
          ? { message: body.message.trim() }
          : {}),
      }
    }
    if (res.status === 401) {
      throw new SyncBackendError('unauthorized', body?.message ?? 'Unauthorized', { status: 401 })
    }
    if (!res.ok) {
      throw new SyncBackendError(
        'http_error',
        body?.message ?? `Sync put failed with HTTP ${res.status}`,
        { status: res.status },
      )
    }

    return {
      ok: true,
      etag: normalizeEtag(body?.etag ?? res.headers.get('ETag')) ?? '',
      revision:
        typeof body?.revision === 'number'
          ? body.revision
          : parseIntHeader(res.headers, 'X-Sync-Revision', 0),
      updatedAt:
        typeof body?.updatedAt === 'number'
          ? body.updatedAt
          : parseIntHeader(res.headers, 'X-Sync-Updated-At', Date.now()),
      vaultGeneration:
        typeof body?.vaultGeneration === 'number'
          ? body.vaultGeneration
          : parseIntHeader(res.headers, 'X-Sync-Vault-Generation', params.vaultGeneration),
      ...(typeof body?.usedBytes === 'number' ? { usedBytes: body.usedBytes } : {}),
    }
  }

  async delete(params: {
    domain: ConfigSyncDomain
    itemId: string
    vaultGeneration: number
    ifMatch?: string
  }): Promise<SyncDeleteResult> {
    const headers: Record<string, string> = {
      'X-Sync-Vault-Generation': String(params.vaultGeneration),
    }
    if (params.ifMatch) headers['If-Match'] = params.ifMatch
    if (this.options.deviceId) headers['X-Sync-Device-Id'] = this.options.deviceId

    const res = await this.request(this.itemPath(params.domain, params.itemId), {
      method: 'DELETE',
      headers,
    })
    const body = await readJsonSafe(res)

    if (isProRequiredResponse(res.status, body)) {
      return { ok: false, reason: 'pro_required' }
    }
    if (res.status === 404) {
      return { ok: false, reason: 'not_found' }
    }
    if (res.status === 412) {
      return {
        ok: false,
        reason: 'etag_mismatch',
        currentEtag: normalizeEtag(body?.currentEtag ?? body?.etag ?? res.headers.get('ETag')),
      }
    }
    if (res.status === 409) {
      const serverGeneration =
        typeof body?.serverGeneration === 'number'
          ? body.serverGeneration
          : typeof body?.vaultGeneration === 'number'
            ? body.vaultGeneration
            : parseIntHeader(res.headers, 'X-Sync-Vault-Generation', 0)
      return {
        ok: false,
        reason: 'vault_generation_mismatch',
        serverGeneration,
      }
    }
    if (res.status === 401) {
      throw new SyncBackendError('unauthorized', body?.message ?? 'Unauthorized', { status: 401 })
    }
    if (!res.ok) {
      throw new SyncBackendError(
        'http_error',
        body?.message ?? `Sync delete failed with HTTP ${res.status}`,
        { status: res.status },
      )
    }

    return {
      ok: true,
      revision:
        typeof body?.revision === 'number'
          ? body.revision
          : parseIntHeader(res.headers, 'X-Sync-Revision', 0),
      updatedAt:
        typeof body?.updatedAt === 'number'
          ? body.updatedAt
          : parseIntHeader(res.headers, 'X-Sync-Updated-At', Date.now()),
      vaultGeneration:
        typeof body?.vaultGeneration === 'number'
          ? body.vaultGeneration
          : parseIntHeader(res.headers, 'X-Sync-Vault-Generation', params.vaultGeneration),
      ...(typeof body?.usedBytes === 'number' ? { usedBytes: body.usedBytes } : {}),
    }
  }

  async reset(): Promise<{ vaultGeneration: number; usedBytes: number }> {
    const res = await this.request('/reset', { method: 'POST' })
    const body = await readJsonSafe(res)
    if (isProRequiredResponse(res.status, body)) {
      throw new SyncBackendError('pro_required', body?.message ?? 'Pro subscription required', {
        status: 403,
      })
    }
    if (res.status === 401) {
      throw new SyncBackendError('unauthorized', body?.message ?? 'Unauthorized', { status: 401 })
    }
    if (!res.ok) {
      throw new SyncBackendError(
        'http_error',
        body?.message ?? `Sync reset failed with HTTP ${res.status}`,
        { status: res.status },
      )
    }
    return {
      vaultGeneration: typeof body?.vaultGeneration === 'number' ? body.vaultGeneration : 1,
      usedBytes: typeof body?.usedBytes === 'number' ? body.usedBytes : 0,
    }
  }
}
