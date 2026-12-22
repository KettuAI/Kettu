// Host-local model provider library: persistence (without secrets), signed preset manifest
// refresh, balance lookup, `/v1/models` sync, and loopback local gateway handling.

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { addLogSecret, removeLogSecret } from '@shared/log/process-log'
import { uniqueAtomicTempPath } from '../settings-file'
import type { HostSyncModelProviderItem } from '@shared/config-sync-bridge'
import {
  PROVIDER_ID_RE,
  PROVIDER_MAX_BALANCE_SCALE,
  PROVIDER_MAX_COUNT,
  PROVIDER_MAX_MODELS,
  PROVIDER_PROTOCOLS,
  isLocalEndpoints,
  isLoopbackUrl,
  isProviderAuthKind,
  maskKeyLast4,
  normalizeProtocolEndpointUrl,
  normalizeProviderEndpoints,
  parseBalanceJsonPath,
  providerKeyAddress,
  providerKeyAddresses,
  providerModelsCleared,
  withProviderModels,
  type ModelPrice,
  type ModelProvider,
  type ProviderAuthKind,
  type ProviderBalance,
  type ProviderBalanceSpec,
  type ProviderBudget,
  type ProviderCreateInput,
  type ProviderDiscoveredModel,
  type ProviderEndpoints,
  type ProviderErrorKind,
  type ProviderKind,
  type ProviderModel,
  type ProviderPreset,
  type ProviderPresetManifest,
  type ProviderPresetsState,
  type ProviderProtocol,
  type ProviderProtocolTestResult,
  type ProviderQuotaSpec,
  type ProviderRefreshBalancesInput,
  type ProviderRefreshModelsInput,
  type ProviderRefreshModelsResult,
  type ProviderStatus,
  type ProviderSyncApplyInput,
  type ProviderSyncModelsResult,
  type ProviderTestInput,
  type ProviderTestResult,
  type ProviderUpdatePatch,
} from '@shared/providers'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { Fetch } from '../proxy-fetch'
import { detectProviderBalance, hasBalanceReader, readProviderBalance } from './balance'
import { probeProviderQuota } from './quota'
import type { ProviderLibraryService } from './index'
import {
  PROVIDERS_MANIFEST_KEYS,
  PROVIDERS_MANIFEST_URL,
  endpointsMatchRoute,
  fetchProviderManifest,
  hasLegacyYuyuEndpoints,
  inferPresetRoute,
  loadBundledProviderManifest,
  mergePresetIntoProvider,
  parseProviderManifest,
  presetModelsToProviderModels,
  verifyProviderManifest,
  type SignedProviderManifest,
} from './manifest'
import { fetchProviderModels, testProviderConnection } from './probe'

const STORE_VERSION = 1
/** How long a balance is not asked for again unless the user asks. */
export const BALANCE_FRESH_MS = 2 * 60_000
const MANIFEST_REFRESH_TIMEOUT_MS = 15_000
const MANIFEST_INITIAL_DELAY_MS = 60_000
const MANIFEST_REFRESH_INTERVAL_MS = 60 * 60_000
/** Minimum interval between automatic `/v1/models` checks for loopback local proxies. */
export const LOCAL_MODELS_FRESH_MS = 5_000
/** Minimum interval between automatic `/v1/models` checks for remote providers. */
export const REMOTE_MODELS_FRESH_MS = 60_000
const AUTO_ENABLE_MAX_ADDED = 20
const AUTO_ENABLE_CURATED_MAX_UPSTREAM = 30
/** 敏感请求头名识别正则（与主进程 provider.ts 保持一致，避免同步覆盖本机敏感头或写入远端凭据）。 */
const SENSITIVE_HEADER_NAME_RE =
  /(?:^|[_-])(?:api[_-]?key|apikey|token|secret|password|passwd|passphrase|credential|private[_-]?key|auth|authorization|bearer|cookie|session[_-]?key|gateway[_-]?key|access[_-]?key|client[_-]?secret|pat|jwt)(?:$|[_-])/i
/** 疑似密钥/令牌值特征（与主进程 provider.ts 保持一致）。 */
const SECRET_HEADER_VALUE_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /^Bearer\s+\S{8,}/i,
  /^Basic\s+[A-Za-z0-9+/=]{8,}/i,
  /^sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}/,
  /^gh[pousr]_[A-Za-z0-9]{20,}/,
  /^github_pat_[A-Za-z0-9_]{20,}/,
  /^xox[baprs]-[A-Za-z0-9-]{10,}/,
  /^AIza[0-9A-Za-z_-]{20,}/,
  /^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
]

function isSensitiveHeader(name: string, value: string): boolean {
  if (SENSITIVE_HEADER_NAME_RE.test(name.trim())) return true
  const trimmed = value.trim()
  return trimmed.length > 0 && SECRET_HEADER_VALUE_PATTERNS.some((re) => re.test(trimmed))
}

export function withoutSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).filter(([name, value]) => !isSensitiveHeader(name, value)),
  )
}

function sanitizeSyncEndpointUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim())
    parsed.username = ''
    parsed.password = ''
    return parsed.toString()
  } catch {
    return rawUrl.trim()
  }
}

/** Persisted provider record; never contains API keys. */
interface StoredProvider {
  id: string
  name: string
  icon: string
  kind: ProviderKind
  presetId: string | null
  routeId?: string | null
  endpointsModified?: boolean
  followPresetUpdates: boolean
  endpoints: ProviderEndpoints
  authKind: ProviderAuthKind
  headers: Record<string, string>
  /** The addresses the headers that hold a key were entered for; absent when they still apply. */
  headerAddresses?: string[]
  currency: string | null
  balanceSpec: ProviderBalanceSpec | null
  balance: ProviderBalance | null
  quotaSpec?: ProviderQuotaSpec | null
  budget: ProviderBudget | null
  status: ProviderStatus
  models: ProviderModel[]
  modelsPicked?: boolean
  createdAt: number
  updatedAt: number
}

interface StoredProvidersFile {
  version: typeof STORE_VERSION
  providers: StoredProvider[]
}

interface StoredManifestCache {
  version: 1
  readAt: number
  payload: string
  signature: string
}

export interface ProviderLibraryDeps {
  userDataPath: string
  /** Keeps a key with the addresses it was entered for, or clears it with null. */
  saveSecretKey(
    providerId: string,
    apiKey: string | null,
    addresses?: readonly string[],
  ): Promise<void>
  fetch?: Fetch
  userAgent?: string
  manifestUrl?: string
  manifestKeys?: readonly string[]
  bundledManifest?: ProviderPresetManifest
  /** When false (for example GitHub-only or offline local mode), skips remote manifest requests. */
  canUseDownloadService?: () => boolean
  now?: () => number
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function writeAtomicJson(file: string, data: unknown, mode = 0o600): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const temp = uniqueAtomicTempPath(file)
  try {
    await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, { mode })
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

function slugifyProviderId(raw: string): string {
  const base = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 48)
  return base && PROVIDER_ID_RE.test(base) ? base : 'provider'
}

const VALID_ERROR_KINDS = new Set<ProviderErrorKind>([
  'auth_invalid',
  'auth_forbidden',
  'insufficient_balance',
  'rate_limited',
  'invalid_address',
  'timeout',
  'not_running',
  'error',
])

function sanitizeProtocolResults(
  raw: unknown,
): Partial<Record<ProviderProtocol, ProviderProtocolTestResult>> | undefined {
  if (!isRecord(raw)) return undefined
  const out: Partial<Record<ProviderProtocol, ProviderProtocolTestResult>> = {}
  let count = 0
  for (const proto of PROVIDER_PROTOCOLS) {
    const entry = raw[proto]
    if (!isRecord(entry)) continue
    const st = entry.status
    if (st !== 'ok' && st !== 'error' && st !== 'skipped' && st !== 'unsupported') continue
    out[proto] = {
      protocol: proto,
      status: st,
      url: typeof entry.url === 'string' ? entry.url : null,
      latencyMs: typeof entry.latencyMs === 'number' ? entry.latencyMs : null,
      ...(typeof entry.httpStatus === 'number' ? { httpStatus: entry.httpStatus } : {}),
      ...(typeof entry.error === 'string' ? { error: entry.error } : {}),
      ...(typeof entry.errorKind === 'string' &&
      VALID_ERROR_KINDS.has(entry.errorKind as ProviderErrorKind)
        ? { errorKind: entry.errorKind as ProviderErrorKind }
        : {}),
    }
    count++
  }
  return count > 0 ? out : undefined
}

function defaultStatus(): ProviderStatus {
  return { state: 'unknown', checkedAt: null, latencyMs: null, error: null }
}

function cloneBalanceSpec(
  spec: ProviderBalanceSpec | null | undefined,
): ProviderBalanceSpec | null {
  if (!spec) return null
  return {
    reader: spec.reader,
    ...(spec.url !== undefined ? { url: spec.url } : {}),
    ...(spec.jsonPath !== undefined ? { jsonPath: spec.jsonPath } : {}),
    ...(spec.currency !== undefined ? { currency: spec.currency } : {}),
    ...(spec.scale !== undefined ? { scale: spec.scale } : {}),
  }
}

function cloneQuotaSpec(spec: ProviderQuotaSpec | null | undefined): ProviderQuotaSpec | null {
  if (!spec) return null
  return {
    mode: spec.mode,
    ...(spec.url !== undefined ? { url: spec.url } : {}),
  }
}

function deserializeQuotaSpec(raw: unknown): ProviderQuotaSpec | null {
  if (!isRecord(raw)) return null
  if (raw.mode !== 'off' && raw.mode !== 'auto' && raw.mode !== 'kettu-v1') return null
  const spec: ProviderQuotaSpec = { mode: raw.mode }
  if (typeof raw.url === 'string' && raw.url.trim().length > 0) {
    spec.url = raw.url.trim()
  }
  if (spec.mode === 'kettu-v1' && !spec.url) return null
  return spec
}

function sameBalanceSpec(
  a: ProviderBalanceSpec | null | undefined,
  b: ProviderBalanceSpec | null | undefined,
): boolean {
  const left = a ?? null
  const right = b ?? null
  if (left === null && right === null) return true
  if (left === null || right === null) return false
  return (
    left.reader === right.reader &&
    (left.url ?? '') === (right.url ?? '') &&
    (left.jsonPath ?? '') === (right.jsonPath ?? '') &&
    (left.currency ?? '') === (right.currency ?? '') &&
    left.scale === right.scale
  )
}

function sameEndpoints(a: ProviderEndpoints, b: ProviderEndpoints): boolean {
  for (const proto of PROVIDER_PROTOCOLS) {
    if ((a[proto]?.trim() ?? '') !== (b[proto]?.trim() ?? '')) return false
  }
  return true
}

function hasSensitiveHeaders(headers: Record<string, string>): boolean {
  return Object.entries(headers).some(([name, value]) => isSensitiveHeader(name, value))
}

function originOf(address: string): string | null {
  const match = /^([a-z][a-z0-9+.-]*:\/\/[^/]+)/i.exec(address)
  return match ? match[1]! : null
}

/** Notes what the headers that hold a key were entered for, once the addresses change. */
function keptHeaderAddresses(
  current: Pick<StoredProvider, 'endpoints' | 'headers' | 'headerAddresses'>,
  next: ProviderEndpoints,
): Pick<StoredProvider, 'headerAddresses'> {
  if (current.headerAddresses || !hasSensitiveHeaders(current.headers)) return {}
  return sameEndpoints(current.endpoints, next)
    ? {}
    : { headerAddresses: providerKeyAddresses(current.endpoints) }
}

/** Whether every header that holds a key is new, so all were entered for the addresses given with them. */
function headersReentered(current: Record<string, string>, next: Record<string, string>): boolean {
  const kept = Object.entries(next).filter(([name, value]) => isSensitiveHeader(name, value))
  return kept.length > 0 && kept.every(([name, value]) => current[name] !== value)
}

export function unconfirmedKeyError(name: string): HostError {
  return new HostError('unavailable', t('modelProviders.keyUnconfirmed', { name }))
}

function sameHeaders(a: Record<string, string>, b: Record<string, string>): boolean {
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || a[key] !== b[key]) return false
  }
  return true
}

function deserializeBalanceSpec(raw: unknown): ProviderBalanceSpec | null {
  if (!isRecord(raw) || typeof raw.reader !== 'string' || !PROVIDER_ID_RE.test(raw.reader)) {
    return null
  }
  const spec: ProviderBalanceSpec = { reader: raw.reader }
  if (typeof raw.url === 'string' && raw.url.trim().length > 0) {
    spec.url = raw.url.trim()
  }
  if (typeof raw.jsonPath === 'string' && parseBalanceJsonPath(raw.jsonPath)) {
    spec.jsonPath = raw.jsonPath.trim()
  }
  if (typeof raw.currency === 'string' && /^[A-Z]{3,8}$/.test(raw.currency.trim().toUpperCase())) {
    spec.currency = raw.currency.trim().toUpperCase()
  }
  if (
    typeof raw.scale === 'number' &&
    Number.isFinite(raw.scale) &&
    raw.scale > 0 &&
    raw.scale <= PROVIDER_MAX_BALANCE_SCALE
  ) {
    spec.scale = raw.scale
  }
  if (spec.reader === 'custom' && (!spec.url || !spec.jsonPath)) return null
  return spec
}

function cloneProvider(provider: StoredProvider): StoredProvider {
  return structuredClone(provider)
}

/**
 * Reconciles a provider's cached models against a fresh upstream `/v1/models` listing:
 * - When `complete` is true (default), removes `synced` models that disappeared upstream and flags
 *   `preset`/`custom` models as `missingUpstream` (clearing the flag if they reappear).
 * - When `complete` is false (partial discovery across multi-endpoint providers), preserves absent
 *   models and their flags/enabled state while still refreshing matched models and adding new ones.
 * - Refreshes metadata on unchanged models unless the user edited them (`userModified`).
 * - Appends newly discovered models, auto-enabling them for local/curated catalogs while
 *   keeping explicit user toggles untouched.
 */
export function mergeUpstreamModels(
  currentModels: readonly ProviderModel[],
  upstream: readonly ProviderDiscoveredModel[],
  options: {
    isLocal: boolean
    isLocalPreset?: boolean
    presetId: string | null
    complete?: boolean
    /** The user unticked every model, so new ones arrive unticked too. */
    cleared?: boolean
  },
): { changed: boolean; models: ProviderModel[] } {
  const complete = options.complete !== false
  if (upstream.length === 0) {
    if (!complete || !options.isLocal || currentModels.length === 0) {
      return { changed: false, models: [...currentModels] }
    }
    let changed = false
    const nextModels = currentModels.map((model) => {
      if (model.missingUpstream) return model
      changed = true
      return { ...model, missingUpstream: true }
    })
    return { changed, models: nextModels }
  }

  const upstreamById = new Map<string, ProviderDiscoveredModel>()
  for (const item of upstream) {
    if (!upstreamById.has(item.id)) upstreamById.set(item.id, item)
  }

  const existingIds = new Set(currentModels.map((m) => m.id))
  let addedCount = 0
  for (const id of upstreamById.keys()) {
    if (!existingIds.has(id)) addedCount++
  }

  const existingEnabled = currentModels.filter((m) => m.enabled).length
  const allExistingEnabled = currentModels.length === 0 || existingEnabled === currentModels.length
  const isLocalLike = options.isLocal || options.isLocalPreset === true
  const catalogSize = complete
    ? upstreamById.size
    : Math.max(upstreamById.size, currentModels.length)
  const isSmallCuratedCatalog =
    addedCount <= AUTO_ENABLE_MAX_ADDED &&
    (allExistingEnabled || catalogSize <= AUTO_ENABLE_CURATED_MAX_UPSTREAM)
  const shouldAutoEnableNew =
    options.cleared !== true &&
    (isLocalLike ||
      (options.presetId === null && isSmallCuratedCatalog) ||
      (allExistingEnabled && addedCount <= AUTO_ENABLE_MAX_ADDED))

  const nextModels: ProviderModel[] = []
  for (const model of currentModels) {
    const match = upstreamById.get(model.id)
    if (!match) {
      if (!complete) {
        nextModels.push(model)
        continue
      }
      if (model.source === 'synced') {
        continue
      }
      nextModels.push(model.missingUpstream ? model : { ...model, missingUpstream: true })
      continue
    }
    const base: ProviderModel = { ...model }
    if (base.missingUpstream !== undefined) delete base.missingUpstream
    if (!model.userModified) {
      if (match.name !== undefined) base.name = match.name
      if (match.contextWindow !== null) base.contextWindow = match.contextWindow
      if (match.maxOutputTokens !== undefined) base.maxOutputTokens = match.maxOutputTokens
      if (match.reasoning !== undefined) base.reasoning = match.reasoning
      if (match.reasoningLevels !== undefined) base.reasoningLevels = [...match.reasoningLevels]
      if (match.protocols !== undefined) base.protocols = [...match.protocols]
    }
    nextModels.push(base)
  }

  for (const discovered of upstreamById.values()) {
    if (existingIds.has(discovered.id)) continue
    if (nextModels.length >= PROVIDER_MAX_MODELS) break
    nextModels.push({
      id: discovered.id,
      ...(discovered.name !== undefined ? { name: discovered.name } : {}),
      contextWindow: discovered.contextWindow,
      ...(discovered.maxOutputTokens !== undefined
        ? { maxOutputTokens: discovered.maxOutputTokens }
        : {}),
      ...(discovered.reasoning !== undefined ? { reasoning: discovered.reasoning } : {}),
      ...(discovered.reasoningLevels !== undefined
        ? { reasoningLevels: [...discovered.reasoningLevels] }
        : {}),
      ...(discovered.protocols !== undefined ? { protocols: [...discovered.protocols] } : {}),
      price: null,
      enabled: shouldAutoEnableNew,
      isNew: true,
      source: 'synced',
    })
  }

  const changed = JSON.stringify(nextModels) !== JSON.stringify(currentModels)
  return { changed, models: changed ? nextModels : [...currentModels] }
}

export class ProviderLibrary implements ProviderLibraryService {
  private readonly providersFile: string
  private readonly manifestCacheFile: string
  private readonly bundledManifest: ProviderPresetManifest
  private readonly manifestKeys: readonly string[]
  private readonly manifestUrl: string
  private readonly fetchFn: Fetch
  private readonly now: () => number
  private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void

  private cachedManifest: ProviderPresetManifest | null = null
  private manifestReadAt = 0
  private inFlightRefresh: Promise<boolean> | null = null
  private refreshTimer: ReturnType<typeof setTimeout> | null = null
  private stopped = false
  private readonly entries = new Map<string, StoredProvider>()
  private readonly secretKeys = new Map<string, string>()
  /** The addresses each key was entered for. A key is not used with any other. */
  private readonly keyAddresses = new Map<string, readonly string[]>()
  /** The addresses found on disk, which keys saved without any were in use with. */
  private readonly loadedAddresses = new Map<string, readonly string[]>()
  private nextConfigGeneration = 0
  private readonly configGeneration = new Map<string, number>()
  private readonly modelsCheckedAt = new Map<string, number>()
  private readonly inFlightModelRefresh = new Map<
    string,
    { generation: number; promise: Promise<boolean> }
  >()
  /** When each balance was last asked for, whether or not that worked. */
  private readonly balanceAskedAt = new Map<string, number>()
  private readonly inFlightBalances = new Map<string, Promise<ProviderBalance | null>>()
  private readonly inFlightRemovals = new Map<string, Promise<void>>()
  private readonly pendingRemovalNotify = new Set<string>()
  /** Ids given to providers whose key is still being saved, so another create picks its own. */
  private readonly creatingIds = new Set<string>()
  private secretKeysHydrated = false
  private keysPlainText = false
  private readonly listeners = new Set<() => void>()
  private writeQueue: Promise<void> = Promise.resolve()

  private getConfigGeneration(providerId: string): number {
    return this.configGeneration.get(providerId) ?? 0
  }

  private bumpConfigGeneration(providerId: string): number {
    const next = ++this.nextConfigGeneration
    this.configGeneration.set(providerId, next)
    return next
  }

  private invalidateConnectionCache(providerId: string): void {
    this.bumpConfigGeneration(providerId)
    this.modelsCheckedAt.delete(providerId)
    this.inFlightModelRefresh.delete(providerId)
    this.forgetBalanceReads(providerId)
  }

  constructor(private readonly deps: ProviderLibraryDeps) {
    this.providersFile = path.join(deps.userDataPath, 'state', 'providers.json')
    this.manifestCacheFile = path.join(deps.userDataPath, 'state', 'providers-manifest.json')
    this.bundledManifest = deps.bundledManifest ?? loadBundledProviderManifest()
    this.manifestKeys = deps.manifestKeys ?? PROVIDERS_MANIFEST_KEYS
    this.manifestUrl = deps.manifestUrl ?? PROVIDERS_MANIFEST_URL
    this.fetchFn = deps.fetch ?? fetch
    this.now = deps.now ?? (() => Date.now())
    this.log = deps.log ?? (() => {})
  }

  async load(): Promise<void> {
    await Promise.all([this.loadManifestCache(), this.loadProvidersFile()])
    await this.reconcileLoadedProviders()
  }

  /**
   * Schedules background manifest checks after startup and hourly thereafter, staying out of the
   * critical startup path and respecting `canUseDownloadService`.
   */
  scheduleManifestRefresh(
    delayMs = MANIFEST_INITIAL_DELAY_MS,
    intervalMs = MANIFEST_REFRESH_INTERVAL_MS,
  ): void {
    if (this.stopped || this.refreshTimer) return
    const elapsed = this.manifestReadAt > 0 ? this.now() - this.manifestReadAt : Infinity
    const nextDelay =
      this.manifestReadAt > 0 && elapsed < intervalMs
        ? Math.max(delayMs, intervalMs - elapsed)
        : delayMs
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null
      void this.refreshManifest().then(() => {
        if (!this.stopped) this.scheduleManifestRefresh(intervalMs, intervalMs)
      })
    }, nextDelay)
    this.refreshTimer.unref?.()
  }

  stop(): void {
    this.stopped = true
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer)
      this.refreshTimer = null
    }
  }

  private async loadManifestCache(): Promise<void> {
    try {
      const raw = await readFile(this.manifestCacheFile, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      if (
        !isRecord(parsed) ||
        typeof parsed.payload !== 'string' ||
        typeof parsed.signature !== 'string'
      ) {
        return
      }
      const verified = verifyProviderManifest(
        { payload: parsed.payload, signature: parsed.signature },
        this.bundledManifest.sequence,
        this.manifestKeys,
      )
      if (!verified.ok) {
        this.log('warn', `Ignored cached provider manifest: ${verified.reason}`)
        return
      }
      this.cachedManifest = verified.manifest
      this.manifestReadAt = typeof parsed.readAt === 'number' ? parsed.readAt : 0
    } catch {
      // Missing or unreadable cache falls back cleanly to bundled presets.
    }
  }

  private async loadProvidersFile(): Promise<void> {
    try {
      const raw = await readFile(this.providersFile, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      if (
        !isRecord(parsed) ||
        parsed.version !== STORE_VERSION ||
        !Array.isArray(parsed.providers)
      ) {
        return
      }
      this.entries.clear()
      this.configGeneration.clear()
      this.modelsCheckedAt.clear()
      this.inFlightModelRefresh.clear()
      this.balanceAskedAt.clear()
      this.inFlightBalances.clear()
      this.pendingRemovalNotify.clear()
      this.loadedAddresses.clear()
      for (const item of parsed.providers) {
        const sanitized = this.sanitizeStored(item)
        if (sanitized && !this.entries.has(sanitized.id)) {
          this.entries.set(sanitized.id, sanitized)
          this.loadedAddresses.set(sanitized.id, providerKeyAddresses(sanitized.endpoints))
          this.bumpConfigGeneration(sanitized.id)
        }
      }
      this.adoptEarlierKeys()
    } catch {
      // First start without providers.json starts empty.
    }
  }

  private sanitizeStored(raw: unknown): StoredProvider | null {
    if (!isRecord(raw)) return null
    if (typeof raw.id !== 'string' || !PROVIDER_ID_RE.test(raw.id)) return null
    if (typeof raw.name !== 'string' || raw.name.trim().length === 0) return null
    if (!isRecord(raw.endpoints)) return null
    const endpoints: ProviderEndpoints = {}
    for (const protocol of PROVIDER_PROTOCOLS) {
      if (typeof raw.endpoints[protocol] === 'string' && raw.endpoints[protocol].trim()) {
        endpoints[protocol] = normalizeProtocolEndpointUrl(raw.endpoints[protocol], protocol)
      }
    }
    const local = isLocalEndpoints(endpoints)
    const kind: ProviderKind =
      raw.kind === 'preset' ||
      raw.kind === 'custom' ||
      raw.kind === 'local' ||
      raw.kind === 'plugin'
        ? raw.kind
        : local
          ? 'local'
          : 'custom'
    const authKind: ProviderAuthKind =
      raw.authKind === 'bearer' || raw.authKind === 'x-api-key' || raw.authKind === 'none'
        ? raw.authKind
        : local
          ? 'none'
          : 'bearer'
    const headers: Record<string, string> = {}
    if (isRecord(raw.headers)) {
      for (const [k, v] of Object.entries(raw.headers)) {
        if (typeof v === 'string') headers[k] = v
      }
    }
    const protocols = isRecord(raw.status)
      ? sanitizeProtocolResults(raw.status.protocols)
      : undefined
    const status: ProviderStatus = isRecord(raw.status)
      ? {
          state:
            raw.status.state === 'connected' ||
            raw.status.state === 'unreachable' ||
            raw.status.state === 'auth_error' ||
            raw.status.state === 'error'
              ? raw.status.state
              : 'unknown',
          checkedAt: typeof raw.status.checkedAt === 'number' ? raw.status.checkedAt : null,
          latencyMs: typeof raw.status.latencyMs === 'number' ? raw.status.latencyMs : null,
          error: typeof raw.status.error === 'string' ? raw.status.error : null,
          ...(typeof raw.status.errorKind === 'string' &&
          VALID_ERROR_KINDS.has(raw.status.errorKind as ProviderErrorKind)
            ? { errorKind: raw.status.errorKind as ProviderErrorKind }
            : {}),
          ...(typeof raw.status.httpStatus === 'number'
            ? { httpStatus: raw.status.httpStatus }
            : {}),
          ...(protocols ? { protocols } : {}),
        }
      : defaultStatus()

    return {
      id: raw.id,
      name: raw.name.trim(),
      icon: typeof raw.icon === 'string' && PROVIDER_ID_RE.test(raw.icon) ? raw.icon : 'custom',
      kind,
      presetId:
        typeof raw.presetId === 'string' && PROVIDER_ID_RE.test(raw.presetId) ? raw.presetId : null,
      ...(typeof raw.routeId === 'string' && PROVIDER_ID_RE.test(raw.routeId)
        ? { routeId: raw.routeId }
        : {}),
      ...(typeof raw.endpointsModified === 'boolean'
        ? { endpointsModified: raw.endpointsModified }
        : {}),
      followPresetUpdates: raw.followPresetUpdates === true,
      endpoints,
      authKind,
      headers,
      ...(Array.isArray(raw.headerAddresses)
        ? { headerAddresses: raw.headerAddresses.filter((each) => typeof each === 'string') }
        : {}),
      currency: typeof raw.currency === 'string' ? raw.currency : null,
      balanceSpec: !local ? deserializeBalanceSpec(raw.balanceSpec) : null,
      balance: !local && isRecord(raw.balance) ? (raw.balance as unknown as ProviderBalance) : null,
      quotaSpec: deserializeQuotaSpec(raw.quotaSpec),
      budget: isRecord(raw.budget) ? (raw.budget as unknown as ProviderBudget) : null,
      status,
      models: Array.isArray(raw.models) ? (raw.models as ProviderModel[]) : [],
      ...(raw.modelsPicked === true ? { modelsPicked: true } : {}),
      createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : this.now(),
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : this.now(),
    }
  }

  /** Replaces in-memory provider API keys pushed from main/daemon encrypted store. */
  setSecretKeys(
    keys: Readonly<Record<string, string>>,
    plainText = false,
    addresses: Readonly<Record<string, readonly string[]>> = {},
  ): void {
    const nextPlainText = Boolean(plainText)
    const nextKeys = new Map<string, string>()
    for (const [id, secret] of Object.entries(keys)) {
      if (PROVIDER_ID_RE.test(id) && typeof secret === 'string' && secret.length > 0) {
        nextKeys.set(id, secret)
      }
    }

    const changedKeyIds = new Set<string>()
    for (const [id, oldSecret] of this.secretKeys) {
      if (nextKeys.get(id) !== oldSecret) changedKeyIds.add(id)
    }
    for (const [id, newSecret] of nextKeys) {
      if (this.secretKeys.get(id) !== newSecret) changedKeyIds.add(id)
    }

    const heldBefore = this.heldIds()
    for (const id of [...this.keyAddresses.keys()]) {
      if (nextKeys.get(id) !== this.secretKeys.get(id)) this.keyAddresses.delete(id)
    }
    for (const id of nextKeys.keys()) {
      const entered = Object.hasOwn(addresses, id) ? addresses[id] : undefined
      if (entered) this.keyAddresses.set(id, [...entered])
    }

    const wasHydrated = this.secretKeysHydrated
    const hadPreviousSecret = new Set(this.secretKeys.keys())
    const changed = nextPlainText !== this.keysPlainText || changedKeyIds.size > 0

    for (const old of this.secretKeys.values()) removeLogSecret(old)
    this.secretKeys.clear()
    for (const [id, secret] of nextKeys) {
      this.secretKeys.set(id, secret)
      addLogSecret(secret)
    }
    this.keysPlainText = nextPlainText
    this.secretKeysHydrated = true
    this.adoptEarlierKeys()
    const heldAfter = this.heldIds()
    const heldChanged = [...new Set([...heldBefore, ...heldAfter])].filter(
      (id) => heldBefore.has(id) !== heldAfter.has(id),
    )
    for (const id of heldChanged) this.invalidateConnectionCache(id)

    let balanceCleared = false
    for (const id of changedKeyIds) {
      this.invalidateConnectionCache(id)
      // Preserve persisted balances during the first startup hydration, but clear cached
      // balances whenever a live secret is replaced or cleared.
      if (wasHydrated || hadPreviousSecret.has(id)) {
        const entry = this.entries.get(id)
        if (entry && entry.balance !== null) {
          entry.balance = null
          entry.updatedAt = this.now()
          balanceCleared = true
        }
      }
    }

    if (balanceCleared) {
      void this.persist().catch(() => {})
    }
    if (changed || heldChanged.length > 0) this.notify()
  }

  /**
   * Keys saved before addresses were kept with them belong to the addresses this device had them
   * in use with, which is what is on disk before a preset update or a sync changes it.
   */
  private adoptEarlierKeys(): void {
    for (const [id, secret] of this.secretKeys) {
      const loaded = this.loadedAddresses.get(id)
      if (!loaded || this.keyAddresses.has(id)) continue
      this.keyAddresses.set(id, loaded)
      this.deps.saveSecretKey(id, secret, loaded).catch((error: unknown) => {
        this.log('warn', `Could not keep the address of a key: ${(error as Error).message}`)
      })
    }
  }

  /**
   * Whether what was entered for `entered` may go to `urls`. A preset's own address at a host the
   * key was entered for counts as the same, so an update of its path does not ask again.
   */
  private coversUrls(
    stored: Pick<StoredProvider, 'presetId'>,
    entered: readonly string[],
    urls: readonly string[],
  ): boolean {
    let presetAddresses: Set<string> | null = null
    let origins: Set<string> | null = null
    return urls.map(providerKeyAddress).every((address) => {
      if (entered.includes(address)) return true
      if (!presetAddresses) {
        const preset = stored.presetId ? this.findPreset(stored.presetId) : null
        const own = preset ? [preset, ...(preset.routes ?? [])] : []
        presetAddresses = new Set(own.flatMap((each) => providerKeyAddresses(each.endpoints)))
      }
      origins ??= new Set(entered.map(originOf).filter((origin) => origin !== null))
      const origin = originOf(address)
      return presetAddresses.has(address) && origin !== null && origins.has(origin)
    })
  }

  /** Whether the provider's key, or a header that holds one, was entered for another address. */
  private isHeld(stored: StoredProvider): boolean {
    const urls = providerKeyAddresses(stored.endpoints)
    return (
      (this.secretKeys.has(stored.id) &&
        !this.coversUrls(stored, this.keyAddresses.get(stored.id) ?? [], urls)) ||
      (stored.headerAddresses !== undefined &&
        hasSensitiveHeaders(stored.headers) &&
        !this.coversUrls(stored, stored.headerAddresses, urls))
    )
  }

  private heldIds(): Set<string> {
    return new Set([...this.entries.values()].filter((e) => this.isHeld(e)).map((e) => e.id))
  }

  private assertNotHeld(stored: StoredProvider): void {
    if (this.isHeld(stored)) throw unconfirmedKeyError(stored.name)
  }

  private activeManifest(): { manifest: ProviderPresetManifest; source: 'bundled' | 'cached' } {
    if (this.cachedManifest && this.cachedManifest.sequence >= this.bundledManifest.sequence) {
      return { manifest: this.cachedManifest, source: 'cached' }
    }
    return { manifest: this.bundledManifest, source: 'bundled' }
  }

  private findPreset(presetId: string): ProviderPreset | null {
    return this.activeManifest().manifest.presets.find((preset) => preset.id === presetId) ?? null
  }

  private toPublicView(stored: StoredProvider): ModelProvider {
    const isLocal = isLocalEndpoints(stored.endpoints)
    const secret = this.secretKeys.get(stored.id) ?? null
    return {
      id: stored.id,
      name: stored.name,
      icon: stored.icon,
      kind: isLocal && stored.kind !== 'plugin' ? 'local' : stored.kind,
      presetId: stored.presetId,
      ...(stored.routeId ? { routeId: stored.routeId } : {}),
      ...(stored.endpointsModified ? { endpointsModified: true } : {}),
      followPresetUpdates: stored.followPresetUpdates,
      isLocal,
      endpoints: { ...stored.endpoints },
      authKind: stored.authKind,
      headers: { ...stored.headers },
      key: {
        set: secret !== null,
        last4: maskKeyLast4(secret),
        ...(secret !== null && this.keysPlainText ? { plainText: true } : {}),
        ...(this.isHeld(stored) ? { unconfirmed: true } : {}),
      },
      currency: stored.currency,
      balanceSpec: isLocal ? null : cloneBalanceSpec(stored.balanceSpec),
      balance: isLocal ? null : stored.balance ? structuredClone(stored.balance) : null,
      quotaSpec: cloneQuotaSpec(stored.quotaSpec),
      budget: stored.budget ? { ...stored.budget } : null,
      status: structuredClone(stored.status),
      models: structuredClone(stored.models),
      ...(stored.modelsPicked ? { modelsPicked: true } : {}),
      createdAt: stored.createdAt,
      updatedAt: stored.updatedAt,
    }
  }

  list(): ModelProvider[] {
    return [...this.entries.values()].map((entry) => this.toPublicView(entry))
  }

  get(providerId: string): ModelProvider | null {
    const entry = this.entries.get(providerId)
    return entry ? this.toPublicView(entry) : null
  }

  /** The key to use with the provider's addresses, or null while it was entered for others. */
  getSecretKey(providerId: string): string | null {
    const entry = this.entries.get(providerId)
    if (entry && this.isHeld(entry)) return null
    return this.secretKeys.get(providerId) ?? null
  }

  getModelPrice(providerId: string, modelId: string): ModelPrice | null {
    const entry = this.entries.get(providerId)
    if (!entry) return null
    const model = entry.models.find((m) => m.id === modelId)
    return model?.price ? { ...model.price } : null
  }

  async presets(options?: { refresh?: boolean }): Promise<ProviderPresetsState> {
    if (options?.refresh) {
      await this.refreshManifest()
    }
    const { manifest, source } = this.activeManifest()
    return {
      sequence: manifest.sequence,
      updatedAt: manifest.updatedAt,
      pricesAsOf: manifest.pricesAsOf,
      source,
      presets: structuredClone(manifest.presets),
    }
  }

  async refreshManifest(): Promise<boolean> {
    if (this.deps.canUseDownloadService && !this.deps.canUseDownloadService()) {
      return false
    }
    if (this.inFlightRefresh) return this.inFlightRefresh
    const task = this.runManifestRefresh()
    this.inFlightRefresh = task
    try {
      return await task
    } finally {
      if (this.inFlightRefresh === task) this.inFlightRefresh = null
    }
  }

  private async runManifestRefresh(): Promise<boolean> {
    try {
      const body = await fetchProviderManifest({
        timeoutMs: MANIFEST_REFRESH_TIMEOUT_MS,
        url: this.manifestUrl,
        userAgent: this.deps.userAgent,
        fetch: this.fetchFn,
      })
      const currentSequence = this.activeManifest().manifest.sequence
      const verified = parseProviderManifest(body, currentSequence, this.manifestKeys)
      if (!verified.ok) {
        this.log('warn', `Rejected fetched provider manifest: ${verified.reason}`)
        return false
      }
      await this.saveManifestCache(verified.signed)
      this.cachedManifest = verified.manifest
      const entriesChanged = await this.applyPresetUpdates(verified.manifest, { notify: false })
      if (entriesChanged || verified.manifest.sequence > currentSequence) {
        this.notify()
      }
      return true
    } catch (error) {
      this.log('warn', `Could not refresh provider manifest: ${(error as Error).message}`)
      return false
    }
  }

  private async saveManifestCache(signed: SignedProviderManifest): Promise<void> {
    const readAt = this.now()
    const cache: StoredManifestCache = {
      version: 1,
      readAt,
      payload: signed.payload,
      signature: signed.signature,
    }
    this.manifestReadAt = readAt
    await this.runSerializedWrite(() => writeAtomicJson(this.manifestCacheFile, cache))
  }

  private isPresetStandardEndpoints(preset: ProviderPreset, endpoints: ProviderEndpoints): boolean {
    if (endpointsMatchRoute(endpoints, preset.endpoints)) return true
    if (preset.routes?.some((r) => endpointsMatchRoute(endpoints, r.endpoints))) return true
    return false
  }

  private async reconcileLoadedProviders(): Promise<void> {
    const manifest = this.activeManifest().manifest
    const yuyuPreset = manifest.presets.find((p) => p.id === 'yuyu') ?? null
    let healed = false
    if (yuyuPreset) {
      for (const [id, stored] of this.entries) {
        const legacyEndpoints = hasLegacyYuyuEndpoints(stored.endpoints)
        const needsBalance =
          stored.presetId === 'yuyu' &&
          stored.balanceSpec === null &&
          Boolean(yuyuPreset.balance) &&
          !isLocalEndpoints(stored.endpoints)
        if (!legacyEndpoints && !needsBalance) continue
        const route = yuyuPreset.routes?.[0] ?? null
        this.entries.set(id, {
          ...stored,
          ...(legacyEndpoints
            ? {
                endpoints: { ...yuyuPreset.endpoints },
                ...(route ? { routeId: route.id } : {}),
                endpointsModified: false,
                ...keptHeaderAddresses(stored, yuyuPreset.endpoints),
              }
            : {}),
          ...(needsBalance ? { balanceSpec: cloneBalanceSpec(yuyuPreset.balance) } : {}),
          updatedAt: this.now(),
        })
        healed = true
      }
    }
    const updatedFromManifest = await this.applyPresetUpdates(manifest, { notify: false })
    if (healed && !updatedFromManifest) {
      await this.persist()
    }
  }

  private async applyPresetUpdates(
    manifest: ProviderPresetManifest,
    options?: { notify?: boolean },
  ): Promise<boolean> {
    const byId = new Map(manifest.presets.map((preset) => [preset.id, preset]))
    let anyChanged = false
    for (const [id, stored] of this.entries) {
      if (!stored.followPresetUpdates || !stored.presetId) continue
      const preset = byId.get(stored.presetId)
      if (!preset) continue
      const view = this.toPublicView(stored)
      const merged = mergePresetIntoProvider(view, preset, {
        endpointsModified: stored.endpointsModified === true,
      })
      const adoptBalance =
        stored.balanceSpec === null &&
        Boolean(preset.balance) &&
        !isLocalEndpoints(merged.endpoints)
      if (!merged.changed && !adoptBalance) continue
      const endpointsChanged = !sameEndpoints(stored.endpoints, merged.endpoints)
      const nextIsLocal = isLocalEndpoints(merged.endpoints)
      this.entries.set(id, {
        ...stored,
        endpoints: merged.endpoints,
        ...keptHeaderAddresses(stored, merged.endpoints),
        routeId: merged.routeId,
        ...(hasLegacyYuyuEndpoints(stored.endpoints) ? { endpointsModified: false } : {}),
        ...(adoptBalance ? { balanceSpec: cloneBalanceSpec(preset.balance) } : {}),
        ...(endpointsChanged || nextIsLocal ? { balance: null } : {}),
        models: merged.models,
        updatedAt: this.now(),
      })
      if (endpointsChanged) {
        this.invalidateConnectionCache(id)
      }
      anyChanged = true
    }
    if (anyChanged) {
      await this.persist()
      if (options?.notify !== false) this.notify()
    }
    return anyChanged
  }

  /** Stops masking `secret` in the log, unless another provider still has the same key. */
  private releaseLogSecret(secret: string): void {
    for (const held of this.secretKeys.values()) if (held === secret) return
    removeLogSecret(secret)
  }

  private allocateId(preferred?: string, presetId?: string | null, name?: string): string {
    const taken = (id: string) => this.entries.has(id) || this.creatingIds.has(id)
    if (preferred) {
      if (taken(preferred)) {
        throw new HostError('invalid_params', `Provider "${preferred}" already exists.`)
      }
      return preferred
    }
    // Config sync matches providers by id, so one added on another computer must not get the same.
    const base = slugifyProviderId(presetId || name || 'provider')
    for (;;) {
      const candidate = `${base}-${randomUUID().slice(0, 8)}`
      if (!taken(candidate)) return candidate
    }
  }

  async create(input: ProviderCreateInput): Promise<ModelProvider> {
    if (this.entries.size >= PROVIDER_MAX_COUNT) {
      throw new HostError(
        'invalid_params',
        `At most ${PROVIDER_MAX_COUNT} providers are supported.`,
      )
    }
    const preset = input.presetId ? this.findPreset(input.presetId) : null
    const id = this.allocateId(input.id, preset?.id ?? input.presetId, input.name)
    const normalizedEndpoints = normalizeProviderEndpoints(input.endpoints)
    const isLocal = isLocalEndpoints(normalizedEndpoints)
    const now = this.now()
    const apiKey = input.apiKey?.trim() || null
    const addresses = providerKeyAddresses(normalizedEndpoints)

    if (apiKey) {
      addLogSecret(apiKey)
      this.creatingIds.add(id)
      try {
        await this.deps.saveSecretKey(id, apiKey, addresses)
      } finally {
        this.creatingIds.delete(id)
      }
      this.secretKeys.set(id, apiKey)
      this.keyAddresses.set(id, addresses)
    }

    const models: ProviderModel[] = input.models
      ? structuredClone([...input.models])
      : preset
        ? presetModelsToProviderModels(preset.models)
        : []

    const resolvedRoute = preset
      ? inferPresetRoute(preset, normalizedEndpoints, input.routeId)
      : null
    const endpointsModified =
      preset && !isLocal ? !this.isPresetStandardEndpoints(preset, normalizedEndpoints) : false

    const stored: StoredProvider = {
      id,
      name: input.name,
      icon: input.icon ?? preset?.icon ?? (isLocal ? 'local' : 'custom'),
      kind: isLocal ? 'local' : preset ? 'preset' : 'custom',
      presetId: preset ? preset.id : (input.presetId ?? null),
      ...(resolvedRoute
        ? { routeId: resolvedRoute.id }
        : input.routeId
          ? { routeId: input.routeId }
          : {}),
      ...(endpointsModified ? { endpointsModified: true } : {}),
      followPresetUpdates: input.followPresetUpdates ?? Boolean(preset),
      endpoints: normalizedEndpoints,
      // 本机反代（如 Magpie / CLIProxy / OneAPI）可能要求 Bearer / x-api-key 鉴权，
      // 仅当未提供密钥且未显式指定 authKind 时才默认 none，避免强清本地反代令牌。
      authKind: input.authKind ?? preset?.authKind ?? (isLocal && !apiKey ? 'none' : 'bearer'),
      headers: { ...(preset?.headers ?? {}), ...(input.headers ?? {}) },
      currency: input.currency !== undefined ? input.currency : (preset?.currency ?? null),
      balanceSpec: isLocal
        ? null
        : input.balanceSpec !== undefined
          ? cloneBalanceSpec(input.balanceSpec)
          : cloneBalanceSpec(preset?.balance),
      balance: null,
      quotaSpec: input.quotaSpec !== undefined ? cloneQuotaSpec(input.quotaSpec) : null,
      budget: input.budget ?? null,
      status: defaultStatus(),
      models,
      ...(input.modelsPicked === true ? { modelsPicked: true } : {}),
      createdAt: now,
      updatedAt: now,
    }

    try {
      this.entries.set(id, stored)
      this.pendingRemovalNotify.delete(id)
      this.bumpConfigGeneration(id)
      await this.persist()
    } catch (error) {
      this.entries.delete(id)
      this.configGeneration.delete(id)
      if (apiKey) {
        this.secretKeys.delete(id)
        this.keyAddresses.delete(id)
        await this.deps.saveSecretKey(id, null).catch(() => {})
      }
      throw error
    }

    this.notify()
    return this.toPublicView(stored)
  }

  async update(providerId: string, patch: ProviderUpdatePatch): Promise<ModelProvider> {
    const updated = await this.runSerializedWrite(async () => {
      const current = this.entries.get(providerId)
      if (!current) throw new HostError('not_found', `Provider "${providerId}" was not found.`)

      const nextEndpoints = patch.endpoints
        ? normalizeProviderEndpoints(patch.endpoints)
        : current.endpoints
      const isLocal = isLocalEndpoints(nextEndpoints)
      const preset = current.presetId ? this.findPreset(current.presetId) : null
      const inferredRoute = preset
        ? inferPresetRoute(
            preset,
            nextEndpoints,
            patch.routeId !== undefined ? patch.routeId : current.routeId,
          )
        : null
      const nextRouteId =
        patch.routeId !== undefined
          ? patch.routeId
          : patch.endpoints && preset
            ? (inferredRoute?.id ?? null)
            : (current.routeId ?? null)
      const nextEndpointsModified =
        patch.endpoints && preset && !isLocal
          ? !this.isPresetStandardEndpoints(preset, nextEndpoints)
          : (current.endpointsModified ?? false)

      const nextStatus: ProviderStatus = structuredClone(current.status)
      if (patch.endpoints && nextStatus.protocols) {
        for (const proto of PROVIDER_PROTOCOLS) {
          const prevUrl = current.endpoints[proto]?.trim() ?? ''
          const nextUrl = nextEndpoints[proto]?.trim() ?? ''
          if (prevUrl !== nextUrl) {
            delete nextStatus.protocols[proto]
          }
        }
        if (Object.keys(nextStatus.protocols).length === 0) {
          delete nextStatus.protocols
        }
      }

      const nextAuthKind = patch.authKind ?? current.authKind
      const nextHeaders = patch.headers !== undefined ? { ...patch.headers } : current.headers
      const endpointsChanged = !sameEndpoints(current.endpoints, nextEndpoints)
      const authKindChanged = nextAuthKind !== current.authKind
      const headersChanged = !sameHeaders(current.headers, nextHeaders)
      const connectionConfigChanged = endpointsChanged || authKindChanged || headersChanged

      const nextBalanceSpec = isLocal
        ? null
        : patch.balanceSpec !== undefined
          ? cloneBalanceSpec(patch.balanceSpec)
          : cloneBalanceSpec(current.balanceSpec)
      const balanceSpecChanged = !sameBalanceSpec(current.balanceSpec, nextBalanceSpec)

      const nextEntry: StoredProvider = {
        ...(patch.models !== undefined
          ? withProviderModels(cloneProvider(current), structuredClone([...patch.models]))
          : cloneProvider(current)),
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.icon !== undefined ? { icon: patch.icon } : {}),
        routeId: nextRouteId,
        endpointsModified: nextEndpointsModified,
        ...(patch.followPresetUpdates !== undefined
          ? { followPresetUpdates: patch.followPresetUpdates }
          : {}),
        endpoints: nextEndpoints,
        status: nextStatus,
        authKind: nextAuthKind,
        headers: { ...nextHeaders },
        ...(headersReentered(current.headers, nextHeaders)
          ? { headerAddresses: undefined }
          : keptHeaderAddresses(current, nextEndpoints)),
        ...(patch.currency !== undefined ? { currency: patch.currency } : {}),
        ...(patch.budget !== undefined
          ? { budget: patch.budget ? { ...patch.budget } : null }
          : {}),
        kind:
          isLocal && current.kind !== 'plugin'
            ? 'local'
            : current.kind === 'local' && !isLocal
              ? 'custom'
              : current.kind,
        balanceSpec: nextBalanceSpec,
        balance: isLocal || balanceSpecChanged || connectionConfigChanged ? null : current.balance,
        quotaSpec:
          patch.quotaSpec !== undefined
            ? cloneQuotaSpec(patch.quotaSpec)
            : cloneQuotaSpec(current.quotaSpec),
        updatedAt: this.now(),
      }

      await this.writeEntriesSnapshot(this.withEntry(providerId, nextEntry))
      this.entries.set(providerId, nextEntry)
      if (connectionConfigChanged) {
        this.invalidateConnectionCache(providerId)
      } else if (balanceSpecChanged) {
        this.forgetBalanceReads(providerId)
      }
      return nextEntry
    })
    this.notify()
    return this.toPublicView(updated)
  }

  async setKey(providerId: string, apiKey: string): Promise<ModelProvider> {
    const current = this.entries.get(providerId)
    if (!current) throw new HostError('not_found', `Provider "${providerId}" was not found.`)

    const trimmed = apiKey.trim()
    const prevSecret = this.secretKeys.get(providerId)
    const prevAddresses = this.keyAddresses.get(providerId) ?? []
    const prevBalance = current.balance ? structuredClone(current.balance) : null
    const prevUpdatedAt = current.updatedAt
    // The addresses it was entered for, even when a sync changes them while it is being saved.
    const addresses = providerKeyAddresses(current.endpoints)
    addLogSecret(trimmed)
    await this.deps.saveSecretKey(providerId, trimmed, addresses)

    let updated: StoredProvider
    try {
      updated = await this.runSerializedWrite(async () => {
        const latest = this.entries.get(providerId)
        if (!latest) {
          throw new HostError('not_found', `Provider "${providerId}" was not found.`)
        }
        const nextEntry: StoredProvider = {
          ...cloneProvider(latest),
          // Auto-switch local proxies from `none` to `bearer` when a key is added later.
          authKind: latest.authKind === 'none' ? 'bearer' : latest.authKind,
          balance: null,
          updatedAt: this.now(),
        }
        await this.writeEntriesSnapshot(this.withEntry(providerId, nextEntry))
        const currentSecret = this.secretKeys.get(providerId)
        this.secretKeys.set(providerId, trimmed)
        this.keyAddresses.set(providerId, addresses)
        if (prevSecret && prevSecret !== trimmed) this.releaseLogSecret(prevSecret)
        if (currentSecret && currentSecret !== trimmed && currentSecret !== prevSecret) {
          this.releaseLogSecret(currentSecret)
        }
        this.entries.set(providerId, nextEntry)
        this.invalidateConnectionCache(providerId)
        return nextEntry
      })
    } catch (error) {
      const stillPresent = this.entries.has(providerId)
      const rollbackKey = stillPresent ? (prevSecret ?? null) : null
      await this.deps.saveSecretKey(providerId, rollbackKey, prevAddresses).catch(() => {})
      if (stillPresent) {
        if (prevSecret !== undefined) {
          addLogSecret(prevSecret)
          this.secretKeys.set(providerId, prevSecret)
          this.keyAddresses.set(providerId, prevAddresses)
        } else {
          this.secretKeys.delete(providerId)
        }
        const latest = this.entries.get(providerId)
        if (latest === current) {
          latest.balance = prevBalance
          latest.updatedAt = prevUpdatedAt
        }
      } else {
        this.secretKeys.delete(providerId)
        if (prevSecret) this.releaseLogSecret(prevSecret)
      }
      throw error
    }

    this.notify()
    return this.toPublicView(updated)
  }

  /**
   * Uses the saved key, and the headers that hold one, with `endpoints` from now on. They have to
   * be the provider's own still: the user confirmed what they were shown.
   */
  async confirmKey(providerId: string, endpoints: ProviderEndpoints): Promise<ModelProvider> {
    const current = this.entries.get(providerId)
    if (!current) throw new HostError('not_found', `Provider "${providerId}" was not found.`)
    if (!sameEndpoints(current.endpoints, endpoints)) {
      throw new HostError('invalid_params', t('modelProviders.addressChanged'))
    }
    const confirmed = providerKeyAddresses(current.endpoints)
    const secret = this.secretKeys.get(providerId)
    if (secret !== undefined) {
      const addresses = [
        ...new Set([...(this.keyAddresses.get(providerId) ?? []), ...confirmed]),
      ].sort()
      await this.deps.saveSecretKey(providerId, secret, addresses)
      if (this.secretKeys.get(providerId) === secret) this.keyAddresses.set(providerId, addresses)
    }
    const updated = await this.runSerializedWrite(async () => {
      const latest = this.entries.get(providerId)
      if (!latest) throw new HostError('not_found', `Provider "${providerId}" was not found.`)
      if (latest.headerAddresses === undefined) return latest
      const nextEntry: StoredProvider = {
        ...cloneProvider(latest),
        headerAddresses: [...new Set([...latest.headerAddresses, ...confirmed])].sort(),
      }
      await this.writeEntriesSnapshot(this.withEntry(providerId, nextEntry))
      this.entries.set(providerId, nextEntry)
      return nextEntry
    })
    this.invalidateConnectionCache(providerId)
    this.notify()
    return this.toPublicView(updated)
  }

  async clearKey(providerId: string): Promise<ModelProvider> {
    const current = this.entries.get(providerId)
    if (!current) throw new HostError('not_found', `Provider "${providerId}" was not found.`)

    const prevSecret = this.secretKeys.get(providerId)
    const prevAddresses = this.keyAddresses.get(providerId) ?? []
    const prevBalance = current.balance ? structuredClone(current.balance) : null
    const prevUpdatedAt = current.updatedAt
    await this.deps.saveSecretKey(providerId, null)

    let updated: StoredProvider
    try {
      updated = await this.runSerializedWrite(async () => {
        const latest = this.entries.get(providerId)
        if (!latest) {
          throw new HostError('not_found', `Provider "${providerId}" was not found.`)
        }
        const nextEntry: StoredProvider = {
          ...cloneProvider(latest),
          balance: null,
          updatedAt: this.now(),
        }
        await this.writeEntriesSnapshot(this.withEntry(providerId, nextEntry))
        const currentSecret = this.secretKeys.get(providerId)
        this.secretKeys.delete(providerId)
        this.keyAddresses.delete(providerId)
        if (prevSecret) this.releaseLogSecret(prevSecret)
        if (currentSecret && currentSecret !== prevSecret) this.releaseLogSecret(currentSecret)
        this.entries.set(providerId, nextEntry)
        this.invalidateConnectionCache(providerId)
        return nextEntry
      })
    } catch (error) {
      const stillPresent = this.entries.has(providerId)
      if (stillPresent) {
        if (prevSecret !== undefined) {
          await this.deps.saveSecretKey(providerId, prevSecret, prevAddresses).catch(() => {})
          addLogSecret(prevSecret)
          this.secretKeys.set(providerId, prevSecret)
          this.keyAddresses.set(providerId, prevAddresses)
        }
        const latest = this.entries.get(providerId)
        if (latest === current) {
          latest.balance = prevBalance
          latest.updatedAt = prevUpdatedAt
        }
      } else {
        this.secretKeys.delete(providerId)
        if (prevSecret) this.releaseLogSecret(prevSecret)
      }
      throw error
    }

    this.notify()
    return this.toPublicView(updated)
  }

  async remove(providerId: string): Promise<void> {
    const prev = this.inFlightRemovals.get(providerId)
    const run = (prev ? prev.catch(() => {}) : Promise.resolve()).then(() =>
      this.removeOnce(providerId),
    )
    this.inFlightRemovals.set(providerId, run)
    try {
      await run
    } finally {
      if (this.inFlightRemovals.get(providerId) === run) {
        this.inFlightRemovals.delete(providerId)
      }
    }
  }

  private async removeOnce(providerId: string): Promise<void> {
    const existing = this.entries.get(providerId)
    if (existing) {
      this.entries.delete(providerId)
      try {
        await this.persist()
      } catch (error) {
        if (!this.entries.has(providerId)) {
          this.entries.set(providerId, existing)
        }
        throw error
      }
      this.modelsCheckedAt.delete(providerId)
      this.inFlightModelRefresh.delete(providerId)
      this.forgetBalanceReads(providerId)
      this.configGeneration.delete(providerId)
      this.pendingRemovalNotify.add(providerId)
    }

    // Always clear any stored secret even if metadata was already missing.
    await this.deps.saveSecretKey(providerId, null)
    const prevSecret = this.secretKeys.get(providerId)
    this.secretKeys.delete(providerId)
    this.keyAddresses.delete(providerId)
    this.loadedAddresses.delete(providerId)
    if (prevSecret) this.releaseLogSecret(prevSecret)

    if (this.pendingRemovalNotify.delete(providerId)) {
      this.notify()
    }
  }

  /**
   * 应用来自云同步的脱敏模型服务商结构（无 API Key）：
   * - 若本机已存在同 ID 服务商：仅更新脱敏结构，完整保留本机已有 API Key 与本机敏感 Header，绝不清空或覆盖；
   *   地址变更后，用户确认或重新输入前不使用它们；
   * - 若本机不存在：写入脱敏后的服务商结构（无 API Key，自动呈现待补凭据状态）。
   */
  async syncUpsertStructure(
    item: HostSyncModelProviderItem,
  ): Promise<{ status: 'created' | 'updated' | 'skipped'; warning?: string }> {
    if (
      typeof item.id !== 'string' ||
      !PROVIDER_ID_RE.test(item.id) ||
      typeof item.name !== 'string' ||
      item.name.trim().length === 0
    ) {
      return {
        status: 'skipped',
        warning: `Skipped invalid synced model provider: ${String(item?.id)}`,
      }
    }

    const endpoints: ProviderEndpoints = {}
    for (const protocol of PROVIDER_PROTOCOLS) {
      const raw = item.endpoints?.[protocol]
      if (typeof raw === 'string' && raw.trim().length > 0) {
        endpoints[protocol] = normalizeProtocolEndpointUrl(sanitizeSyncEndpointUrl(raw), protocol)
      }
    }
    if (Object.keys(endpoints).length === 0) {
      return {
        status: 'skipped',
        warning: `Skipped synced model provider "${item.id}" without valid endpoints`,
      }
    }

    const remoteSafeHeaders: Record<string, string> = {}
    for (const [k, v] of Object.entries(item.headers ?? {})) {
      if (typeof v !== 'string' || isSensitiveHeader(k, v)) continue
      remoteSafeHeaders[k] = v
    }

    const isLocal = isLocalEndpoints(endpoints)
    const authKind: ProviderAuthKind = isProviderAuthKind(item.authKind)
      ? item.authKind
      : isLocal
        ? 'none'
        : 'bearer'
    const presetId =
      typeof item.presetId === 'string' && PROVIDER_ID_RE.test(item.presetId) ? item.presetId : null
    const preset = presetId ? this.findPreset(presetId) : null
    // Computers on 0.1.94 and earlier leave the mark out, so an address no preset has is the user's.
    const endpointsModified =
      typeof item.endpointsModified === 'boolean'
        ? item.endpointsModified
        : presetId !== null &&
          !isLocal &&
          !hasLegacyYuyuEndpoints(endpoints) &&
          !(preset && this.isPresetStandardEndpoints(preset, endpoints))
    const routeId =
      typeof item.routeId === 'string' && PROVIDER_ID_RE.test(item.routeId)
        ? item.routeId
        : preset
          ? (inferPresetRoute(preset, endpoints)?.id ?? null)
          : null
    const icon =
      typeof item.icon === 'string' && PROVIDER_ID_RE.test(item.icon) ? item.icon : 'custom'
    const models: ProviderModel[] = Array.isArray(item.models)
      ? item.models
          .filter((m) => m && typeof m.id === 'string' && m.id.trim().length > 0)
          .map((m) => ({
            id: m.id,
            ...(m.name !== undefined ? { name: m.name } : {}),
            contextWindow: typeof m.contextWindow === 'number' ? m.contextWindow : null,
            ...(m.maxOutputTokens !== undefined ? { maxOutputTokens: m.maxOutputTokens } : {}),
            ...(m.reasoning !== undefined ? { reasoning: Boolean(m.reasoning) } : {}),
            ...(m.reasoningLevels !== undefined ? { reasoningLevels: [...m.reasoningLevels] } : {}),
            ...(m.protocols !== undefined ? { protocols: [...m.protocols] } : {}),
            price: m.price ? structuredClone(m.price) : null,
            enabled: Boolean(m.enabled),
            ...(m.recommended !== undefined ? { recommended: Boolean(m.recommended) } : {}),
            source:
              m.source === 'preset' || m.source === 'synced' || m.source === 'custom'
                ? m.source
                : 'custom',
          }))
      : []

    const result = await this.runSerializedWrite<{
      status: 'created' | 'updated' | 'skipped'
      warning?: string
    }>(async () => {
      const now = this.now()
      const current = this.entries.get(item.id)
      if (current) {
        // Keep existing local sensitive headers when merging synced headers; never touch API keys.
        const mergedHeaders: Record<string, string> = { ...remoteSafeHeaders }
        for (const [k, v] of Object.entries(current.headers)) {
          if (isSensitiveHeader(k, v)) {
            mergedHeaders[k] = v
          }
        }
        const nextKind: ProviderKind =
          isLocal && item.providerKind !== 'plugin'
            ? 'local'
            : item.providerKind === 'preset' ||
                item.providerKind === 'custom' ||
                item.providerKind === 'local' ||
                item.providerKind === 'plugin'
              ? item.providerKind
              : current.kind

        const connectionConfigChanged =
          !sameEndpoints(current.endpoints, endpoints) ||
          current.authKind !== authKind ||
          !sameHeaders(current.headers, mergedHeaders)

        const updated: StoredProvider = {
          ...cloneProvider(current),
          name: item.name.trim(),
          icon,
          kind: nextKind,
          presetId,
          routeId,
          endpointsModified,
          followPresetUpdates: Boolean(item.followPresetUpdates),
          endpoints,
          authKind,
          headers: mergedHeaders,
          ...keptHeaderAddresses(current, endpoints),
          currency: typeof item.currency === 'string' ? item.currency : null,
          budget: item.budget ? { ...item.budget } : null,
          models,
          ...(item.modelsPicked === true ? { modelsPicked: true } : {}),
          balanceSpec: isLocal ? null : current.balanceSpec,
          balance: isLocal || connectionConfigChanged ? null : current.balance,
          updatedAt: now,
        }
        await this.writeEntriesSnapshot(this.withEntry(item.id, updated))
        this.entries.set(item.id, updated)
        if (connectionConfigChanged) {
          this.invalidateConnectionCache(item.id)
        }
        return { status: 'updated' }
      }

      if (this.entries.size >= PROVIDER_MAX_COUNT) {
        return {
          status: 'skipped',
          warning: `Skipped synced model provider "${item.id}": provider limit reached`,
        }
      }

      const kind: ProviderKind =
        isLocal && item.providerKind !== 'plugin'
          ? 'local'
          : item.providerKind === 'preset' ||
              item.providerKind === 'custom' ||
              item.providerKind === 'local' ||
              item.providerKind === 'plugin'
            ? item.providerKind
            : preset
              ? 'preset'
              : 'custom'

      const created: StoredProvider = {
        id: item.id,
        name: item.name.trim(),
        icon,
        kind,
        presetId,
        ...(routeId ? { routeId } : {}),
        ...(endpointsModified ? { endpointsModified: true } : {}),
        followPresetUpdates: Boolean(item.followPresetUpdates),
        endpoints,
        authKind,
        headers: remoteSafeHeaders,
        currency: typeof item.currency === 'string' ? item.currency : (preset?.currency ?? null),
        balanceSpec: isLocal ? null : (preset?.balance ?? null),
        balance: null,
        budget: item.budget ? { ...item.budget } : null,
        status: defaultStatus(),
        models,
        ...(item.modelsPicked === true ? { modelsPicked: true } : {}),
        createdAt: now,
        updatedAt: now,
      }
      await this.writeEntriesSnapshot(this.withEntry(item.id, created))
      this.entries.set(item.id, created)
      this.pendingRemovalNotify.delete(item.id)
      this.bumpConfigGeneration(item.id)
      return { status: 'created' }
    })
    if (result.status !== 'skipped') {
      this.notify()
    }
    return result
  }

  /**
   * Gives a provider another id and moves its key there. The old id must not keep the key, which
   * would go to the address of whichever provider takes that id next, so a key that cannot be
   * moved leaves everything as it was.
   */
  async move(fromId: string, toId: string): Promise<void> {
    if (!PROVIDER_ID_RE.test(toId) || this.entries.has(toId)) {
      throw new HostError('invalid_params', `Provider id "${toId}" cannot be used.`)
    }
    await this.runSerializedWrite(async () => {
      const current = this.entries.get(fromId)
      if (!current) throw new HostError('not_found', `Provider "${fromId}" was not found.`)
      if (!this.secretKeysHydrated) {
        throw new HostError('unavailable', 'The provider keys are not loaded yet.')
      }
      const secret = this.secretKeys.get(fromId)
      const addresses = this.keyAddresses.get(fromId) ?? []
      const before = [...this.entries.values()].map(cloneProvider)
      const moved: StoredProvider = { ...cloneProvider(current), id: toId, updatedAt: this.now() }
      try {
        if (secret !== undefined) await this.deps.saveSecretKey(toId, secret, addresses)
        await this.writeEntriesSnapshot(
          before.map((entry) => (entry.id === fromId ? moved : entry)),
        )
        if (secret !== undefined) await this.deps.saveSecretKey(fromId, null)
      } catch (error) {
        await this.writeEntriesSnapshot(before).catch(() => {})
        if (secret !== undefined) {
          // The old key first: the provider is back under its old id.
          await this.deps.saveSecretKey(fromId, secret, addresses).catch(() => {})
          await this.deps.saveSecretKey(toId, null).catch(() => {})
        }
        throw error
      }
      const entries = [...this.entries.values()]
      this.entries.clear()
      for (const entry of entries) {
        if (entry.id === fromId) this.entries.set(toId, moved)
        else this.entries.set(entry.id, entry)
      }
      this.secretKeys.delete(fromId)
      this.keyAddresses.delete(fromId)
      this.loadedAddresses.delete(fromId)
      if (secret !== undefined) {
        this.secretKeys.set(toId, secret)
        this.keyAddresses.set(toId, addresses)
      }
      this.modelsCheckedAt.delete(fromId)
      this.inFlightModelRefresh.delete(fromId)
      this.configGeneration.delete(fromId)
      this.bumpConfigGeneration(toId)
    })
    this.notify()
  }

  /** 移除远端同步删除的模型服务商结构，并按安全规范清理对应孤儿密钥与广播刷新。 */
  async syncRemoveStructure(providerId: string): Promise<boolean> {
    if (!this.entries.has(providerId) && !this.pendingRemovalNotify.has(providerId)) return false
    await this.remove(providerId)
    return true
  }

  async test(input: ProviderTestInput): Promise<ProviderTestResult> {
    const existing = input.providerId ? this.entries.get(input.providerId) : undefined
    if (input.providerId && !existing) {
      throw new HostError('not_found', `Provider "${input.providerId}" was not found.`)
    }
    const startGeneration = existing ? this.getConfigGeneration(existing.id) : null
    const startBalanceSpec = existing ? cloneBalanceSpec(existing.balanceSpec) : null
    const storedApiKey = existing ? (this.secretKeys.get(existing.id) ?? null) : null
    const normalizedInputEndpoints =
      input.endpoints !== undefined ? normalizeProviderEndpoints(input.endpoints) : undefined
    const endpoints = normalizedInputEndpoints
      ? { ...normalizedInputEndpoints }
      : existing
        ? { ...existing.endpoints }
        : {}
    const isLocal = input.baseUrl ? isLoopbackUrl(input.baseUrl) : isLocalEndpoints(endpoints)
    const apiKey = input.apiKey !== undefined ? input.apiKey?.trim() || null : storedApiKey
    const authKind =
      input.authKind ?? existing?.authKind ?? (isLocal && !apiKey ? 'none' : 'bearer')
    const headers = input.headers ? { ...input.headers } : existing ? { ...existing.headers } : {}
    const overridesConnection = Boolean(
      existing &&
      (input.baseUrl !== undefined ||
        (normalizedInputEndpoints !== undefined &&
          !sameEndpoints(normalizedInputEndpoints, existing.endpoints)) ||
        (input.authKind !== undefined && input.authKind !== existing.authKind) ||
        (input.headers !== undefined && !sameHeaders(input.headers, existing.headers)) ||
        (input.apiKey !== undefined && apiKey !== storedApiKey)),
    )
    const overridesBalanceSpec = Boolean(
      existing &&
      input.balanceSpec !== undefined &&
      !sameBalanceSpec(input.balanceSpec, existing.balanceSpec),
    )

    const sameEndpointTarget = Boolean(
      existing &&
      input.baseUrl === undefined &&
      (normalizedInputEndpoints === undefined ||
        sameEndpoints(normalizedInputEndpoints, existing.endpoints)),
    )

    if (existing) {
      const urls = input.baseUrl ? [input.baseUrl] : providerKeyAddresses(endpoints)
      const usesKey = input.apiKey === undefined && storedApiKey !== null
      const usesHeaders = input.headers === undefined && hasSensitiveHeaders(existing.headers)
      const headerAddresses = existing.headerAddresses ?? providerKeyAddresses(existing.endpoints)
      if (
        (usesKey && !this.coversUrls(existing, this.keyAddresses.get(existing.id) ?? [], urls)) ||
        (usesHeaders && !this.coversUrls(existing, headerAddresses, urls))
      ) {
        throw unconfirmedKeyError(existing.name)
      }
    }

    if (apiKey) addLogSecret(apiKey)
    const result = await testProviderConnection({
      ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
      endpoints,
      authKind,
      headers,
      apiKey,
      modelId: input.modelId,
      ...(sameEndpointTarget && existing ? { preferredModels: existing.models } : {}),
      probeMode: input.probeMode,
      fetch: this.fetchFn,
    })

    // Optionally read balance on a passing non-local connection test so Add dialog / Detail view show it immediately.
    const preset = input.presetId
      ? this.findPreset(input.presetId)
      : existing?.presetId
        ? this.findPreset(existing.presetId)
        : null
    const balanceSpec =
      input.balanceSpec !== undefined
        ? input.balanceSpec
        : existing
          ? existing.balanceSpec
          : (preset?.balance ?? null)
    const hasNonGeminiEndpoint = Boolean(
      endpoints.anthropic || endpoints.chat || endpoints.responses || input.baseUrl,
    )
    const shouldAutoDetectBalance =
      balanceSpec?.reader === 'auto' ||
      (Boolean(existing) &&
        balanceSpec === null &&
        input.balanceSpec === undefined &&
        !preset?.noBalanceApi &&
        hasNonGeminiEndpoint)
    const testStillCurrent =
      !existing ||
      overridesConnection ||
      (!this.stopped &&
        this.entries.has(existing.id) &&
        this.getConfigGeneration(existing.id) === startGeneration)
    let balance: ProviderBalance | null | undefined
    let detectedBalanceSpec: ProviderBalanceSpec | null = null
    if (
      testStillCurrent &&
      result.outcome === 'ok' &&
      !result.isLocal &&
      (balanceSpec || shouldAutoDetectBalance) &&
      (apiKey || authKind === 'none')
    ) {
      const balanceEndpoints: ProviderEndpoints =
        Object.keys(endpoints).length > 0
          ? endpoints
          : (result.detectedEndpoints ?? (input.baseUrl ? { chat: input.baseUrl } : {}))
      try {
        if (shouldAutoDetectBalance) {
          const detected = await detectProviderBalance(
            {
              isLocal: false,
              endpoints: balanceEndpoints,
              authKind,
              balanceSpec,
              currency: existing?.currency ?? preset?.currency ?? null,
              headers,
            },
            apiKey,
            this.fetchFn,
            this.now(),
          )
          if (detected) {
            balance = detected.balance
            detectedBalanceSpec = detected.spec
            result.balance = detected.balance
            result.detectedBalanceSpec = detected.spec
          }
        } else if (balanceSpec) {
          balance = await readProviderBalance(
            {
              isLocal: false,
              endpoints: balanceEndpoints,
              authKind,
              balanceSpec,
              currency: existing?.currency ?? preset?.currency ?? null,
              headers,
            },
            apiKey,
            this.fetchFn,
            this.now(),
          )
          if (balance && (balance.total !== null || balance.unlimited)) {
            result.balance = balance
          }
        }
      } catch {
        // Balance lookup is best-effort and must not fail a passing connection test.
      }
    }

    const effectiveQuotaSpec =
      input.quotaSpec !== undefined ? input.quotaSpec : (existing?.quotaSpec ?? null)
    if (effectiveQuotaSpec && effectiveQuotaSpec.mode !== 'off') {
      const quotaEndpoints: ProviderEndpoints =
        Object.keys(endpoints).length > 0
          ? endpoints
          : (result.detectedEndpoints ?? (input.baseUrl ? { chat: input.baseUrl } : {}))
      try {
        const quotaProbe = await probeProviderQuota(
          {
            providerId: existing?.id,
            name: existing?.name,
            endpoints: quotaEndpoints,
            authKind,
            headers,
            quotaSpec: effectiveQuotaSpec,
            baseUrl: input.baseUrl,
          },
          apiKey,
          this.fetchFn,
          this.now(),
        )
        if (quotaProbe) result.quotaProbe = quotaProbe
      } catch {
        // Quota probing is best-effort and must not fail a passing connection test.
      }
    }

    if (existing && !overridesConnection) {
      const current = this.entries.get(existing.id)
      if (current && !this.stopped && this.getConfigGeneration(existing.id) === startGeneration) {
        const checkedAt = this.now()
        const state: ProviderStatus['state'] =
          result.outcome === 'ok'
            ? 'connected'
            : result.outcome === 'auth_error'
              ? 'auth_error'
              : result.outcome === 'unreachable'
                ? 'unreachable'
                : 'error'
        current.status = {
          state,
          checkedAt,
          latencyMs: result.latencyMs,
          error: state === 'connected' ? null : result.message,
          errorKind: state === 'connected' ? null : (result.errorKind ?? null),
          httpStatus: result.httpStatus ?? null,
          ...(result.protocols ? { protocols: result.protocols } : {}),
        }
        const balanceSpecMatches =
          !overridesBalanceSpec && sameBalanceSpec(current.balanceSpec, startBalanceSpec)
        if (balanceSpecMatches) {
          if (
            detectedBalanceSpec &&
            (!current.balanceSpec || current.balanceSpec.reader === 'auto')
          ) {
            current.balanceSpec = cloneBalanceSpec(detectedBalanceSpec)
          } else if (
            shouldAutoDetectBalance &&
            !detectedBalanceSpec &&
            result.outcome === 'ok' &&
            current.balanceSpec?.reader === 'auto'
          ) {
            current.balanceSpec = null
          }
          const hasValidExistingBalance =
            current.balance !== null &&
            (current.balance.total !== null || current.balance.unlimited === true)
          if (
            balance &&
            (balance.total !== null || balance.unlimited || !hasValidExistingBalance)
          ) {
            current.balance = balance
          }
        }
        if (
          result.outcome === 'ok' &&
          input.probeMode !== 'minimal_request' &&
          input.endpoints === undefined &&
          input.baseUrl === undefined
        ) {
          this.modelsCheckedAt.set(current.id, checkedAt)
          const merged = mergeUpstreamModels(current.models, result.models, {
            isLocal: isLocalEndpoints(current.endpoints),
            isLocalPreset: preset?.category === 'local',
            presetId: current.presetId,
            complete: result.modelsComplete !== false,
            cleared: providerModelsCleared(current),
          })
          if (merged.changed) {
            current.models = merged.models
            current.updatedAt = checkedAt
          }
        }
        await this.persist()
        this.notify()
      }
    }
    return result
  }

  /** Reads the balance now, whenever it was read last, sharing a read that is under way. */
  async refreshBalance(providerId: string): Promise<ProviderBalance | null> {
    const current = this.entries.get(providerId)
    if (!current) throw new HostError('not_found', `Provider "${providerId}" was not found.`)
    if (isLocalEndpoints(current.endpoints) || !current.balanceSpec) return null
    this.assertNotHeld(current)
    return this.startBalanceRead(current)
  }

  /**
   * Reads the balances that are due: after a turn, or when a client opens a view that needs them.
   * Each provider is read at most once per `BALANCE_FRESH_MS`, failures included, whichever client
   * asks. Never rejects: a failed read is kept with the balance.
   */
  async refreshBalances(input?: ProviderRefreshBalancesInput): Promise<void> {
    if (this.stopped) return
    const ids = input?.providerIds ? new Set(input.providerIds) : this.entries.keys()
    const reads: Promise<unknown>[] = []
    for (const id of ids) {
      const entry = this.entries.get(id)
      if (entry && this.balanceDue(entry)) reads.push(this.startBalanceRead(entry))
    }
    for (const read of await Promise.allSettled(reads)) {
      if (read.status === 'rejected') {
        this.log('warn', `Could not save a balance: ${(read.reason as Error).message}`)
      }
    }
  }

  private balanceDue(entry: StoredProvider): boolean {
    if (isLocalEndpoints(entry.endpoints) || !hasBalanceReader(entry.balanceSpec)) return false
    if (entry.authKind !== 'none' && !this.secretKeys.has(entry.id)) return false
    if (this.isHeld(entry)) return false
    const since =
      this.now() - Math.max(this.balanceAskedAt.get(entry.id) ?? 0, entry.balance?.fetchedAt ?? 0)
    // A time ahead of the clock, which was set back, does not hold the reads off.
    return since < 0 || since >= BALANCE_FRESH_MS
  }

  private startBalanceRead(entry: StoredProvider): Promise<ProviderBalance | null> {
    const underWay = this.inFlightBalances.get(entry.id)
    if (underWay) return underWay
    this.balanceAskedAt.set(entry.id, this.now())
    const read = this.readBalance(entry).finally(() => {
      if (this.inFlightBalances.get(entry.id) === read) this.inFlightBalances.delete(entry.id)
    })
    this.inFlightBalances.set(entry.id, read)
    return read
  }

  /** What was read belongs to another account or query, so neither it nor its time counts. */
  private forgetBalanceReads(providerId: string): void {
    this.balanceAskedAt.delete(providerId)
    this.inFlightBalances.delete(providerId)
  }

  private async readBalance(current: StoredProvider): Promise<ProviderBalance | null> {
    const providerId = current.id
    const view = this.toPublicView(current)
    if (!view.balanceSpec) return null
    const generation = this.getConfigGeneration(providerId)
    const balanceSpecSnapshot = cloneBalanceSpec(current.balanceSpec)
    const apiKey = this.secretKeys.get(providerId) ?? null
    const now = this.now()
    let balance: ProviderBalance | null
    let detectedSpec: ProviderBalanceSpec | null = null
    if (view.balanceSpec.reader === 'auto') {
      const detected = await detectProviderBalance(view, apiKey, this.fetchFn, now)
      if (detected) {
        detectedSpec = detected.spec
        balance = detected.balance
      } else {
        balance = {
          total: null,
          currency: view.balanceSpec.currency ?? view.currency ?? 'USD',
          fetchedAt: now,
          error: 'No supported balance endpoint was detected.',
        }
      }
    } else {
      balance = await readProviderBalance(view, apiKey, this.fetchFn, now)
    }

    // In the write queue, so a change being saved meanwhile is neither lost nor given this balance.
    const saved = await this.runSerializedWrite(async () => {
      const latest = this.entries.get(providerId)
      if (
        !latest ||
        this.stopped ||
        this.getConfigGeneration(providerId) !== generation ||
        !sameBalanceSpec(latest.balanceSpec, balanceSpecSnapshot)
      ) {
        return { balance: latest?.balance ?? null, changed: false }
      }
      if (detectedSpec) latest.balanceSpec = cloneBalanceSpec(detectedSpec)
      const last = latest.balance
      latest.balance =
        balance?.error && last && (last.total !== null || last.unlimited)
          ? { ...last, error: balance.error }
          : balance
      const next = latest.balance
      await this.writeEntriesSnapshot([...this.entries.values()].map(cloneProvider))
      return { balance: next, changed: true }
    })
    if (saved.changed) this.notify()
    return saved.balance ? structuredClone(saved.balance) : null
  }

  async syncModels(providerId: string): Promise<ProviderSyncModelsResult> {
    const current = this.entries.get(providerId)
    if (!current) throw new HostError('not_found', `Provider "${providerId}" was not found.`)
    this.assertNotHeld(current)
    const generation = this.getConfigGeneration(providerId)
    const apiKey = this.secretKeys.get(providerId) ?? null
    const probe = await fetchProviderModels({
      endpoints: { ...current.endpoints },
      authKind: current.authKind,
      headers: { ...current.headers },
      apiKey,
      fetch: this.fetchFn,
    })

    if (probe.outcome !== 'ok') {
      throw new HostError(
        'unavailable',
        probe.message ?? 'Could not fetch /v1/models from provider.',
      )
    }

    const latest = this.entries.get(providerId)
    if (!latest) throw new HostError('not_found', `Provider "${providerId}" was not found.`)
    if (this.stopped || this.getConfigGeneration(providerId) !== generation) {
      throw new HostError('unavailable', 'Provider configuration changed while syncing models.')
    }

    const checkedAt = this.now()
    this.modelsCheckedAt.set(providerId, checkedAt)

    const catalogComplete = probe.modelsComplete !== false
    const upstreamIds = new Set(probe.models.map((model) => model.id))
    const currentIds = new Set(latest.models.map((model) => model.id))

    const added = probe.models.filter((model) => !currentIds.has(model.id))
    const missing: string[] = []
    const unchanged: string[] = []
    for (const model of latest.models) {
      if (upstreamIds.has(model.id)) {
        unchanged.push(model.id)
      } else if (catalogComplete) {
        missing.push(model.id)
      }
    }

    // Flag missing models in state so UI reflects them immediately even before removal.
    let flaggedChanged = false
    for (const model of latest.models) {
      if (upstreamIds.has(model.id)) {
        if (model.missingUpstream) {
          delete model.missingUpstream
          flaggedChanged = true
        }
      } else if (catalogComplete && !model.missingUpstream) {
        model.missingUpstream = true
        flaggedChanged = true
      }
    }
    // `/v1/models` sync never probes inference routes, so preserve existing per-protocol probe
    // results instead of overwriting verified `unsupported`/`error`/`ok` states.
    latest.status = {
      state: 'connected',
      checkedAt,
      latencyMs: probe.latencyMs,
      error: null,
      errorKind: null,
      httpStatus: probe.httpStatus ?? 200,
      ...(latest.status.protocols ? { protocols: latest.status.protocols } : {}),
    }
    if (flaggedChanged) {
      latest.updatedAt = checkedAt
    }
    await this.persist()
    this.notify()

    return {
      providerId,
      upstreamCount: probe.models.length,
      added,
      missing,
      unchanged,
      modelsComplete: catalogComplete,
    }
  }

  async applyModelSync(input: ProviderSyncApplyInput): Promise<ModelProvider> {
    const updated = await this.runSerializedWrite(async () => {
      const current = this.entries.get(input.providerId)
      if (!current)
        throw new HostError('not_found', `Provider "${input.providerId}" was not found.`)

      const removeSet = new Set(input.remove ?? [])
      const nextModels = current.models.filter((model) => !removeSet.has(model.id))
      const existingIds = new Set(nextModels.map((model) => model.id))

      for (const model of input.add ?? []) {
        if (!existingIds.has(model.id)) {
          nextModels.push(structuredClone(model))
          existingIds.add(model.id)
        }
      }

      // Taking away the last ticked model must not offer all the unticked ones instead.
      const lastTickedRemoved =
        current.models.some((m) => m.enabled) && !nextModels.some((m) => m.enabled)
      const nextEntry: StoredProvider = {
        ...cloneProvider(current),
        models: nextModels,
        ...(lastTickedRemoved ? { modelsPicked: true } : {}),
        updatedAt: this.now(),
      }
      await this.writeEntriesSnapshot(this.withEntry(input.providerId, nextEntry))
      this.entries.set(input.providerId, nextEntry)
      return nextEntry
    })
    this.notify()
    return this.toPublicView(updated)
  }

  /**
   * Refreshes upstream `/v1/models` for selected (or all) providers using per-provider freshness
   * cooldowns and in-flight deduplication, persisting and notifying only when models or reachability
   * actually changed.
   */
  async refreshModels(input?: ProviderRefreshModelsInput): Promise<ProviderRefreshModelsResult> {
    if (this.stopped) return { updatedIds: [] }
    const force = input?.force === true
    const targetIds = input?.providerIds
      ? [...new Set(input.providerIds)].filter((id) => this.entries.has(id))
      : [...this.entries.keys()]
    if (targetIds.length === 0) return { updatedIds: [] }

    const results = await Promise.allSettled(
      targetIds.map(async (providerId) => {
        const updated = await this.refreshSingleProviderModels(providerId, force)
        return updated ? providerId : null
      }),
    )

    const updatedIds: string[] = []
    for (const res of results) {
      if (res.status === 'fulfilled' && res.value !== null) {
        updatedIds.push(res.value)
      }
    }
    return { updatedIds }
  }

  private refreshSingleProviderModels(providerId: string, force: boolean): Promise<boolean> {
    const entry = this.entries.get(providerId)
    if (!entry) return Promise.resolve(false)
    const generation = this.getConfigGeneration(providerId)
    const existingTask = this.inFlightModelRefresh.get(providerId)
    if (existingTask && existingTask.generation === generation) {
      return existingTask.promise
    }

    const isLocal = isLocalEndpoints(entry.endpoints)
    const freshMs = isLocal ? LOCAL_MODELS_FRESH_MS : REMOTE_MODELS_FRESH_MS
    const lastChecked = this.modelsCheckedAt.get(providerId) ?? 0
    if (!force && lastChecked > 0 && this.now() - lastChecked < freshMs) {
      return Promise.resolve(false)
    }

    const promise = this.runSingleProviderModelsRefresh(providerId, generation)
    const inFlight = { generation, promise }
    this.inFlightModelRefresh.set(providerId, inFlight)
    return promise.finally(() => {
      if (this.inFlightModelRefresh.get(providerId) === inFlight) {
        this.inFlightModelRefresh.delete(providerId)
      }
    })
  }

  private async runSingleProviderModelsRefresh(
    providerId: string,
    generation: number,
  ): Promise<boolean> {
    const snapshot = this.entries.get(providerId)
    if (!snapshot || this.getConfigGeneration(providerId) !== generation) return false
    if (this.isHeld(snapshot)) return false
    const endpointsSnapshot = { ...snapshot.endpoints }
    const isLocal = isLocalEndpoints(endpointsSnapshot)
    const apiKey = this.secretKeys.get(providerId) ?? null
    const authKind = snapshot.authKind
    const headers = { ...snapshot.headers }

    const probe = await fetchProviderModels({
      endpoints: endpointsSnapshot,
      authKind,
      headers,
      apiKey,
      fetch: this.fetchFn,
    })

    const current = this.entries.get(providerId)
    // Skip applying stale probe results (and avoid stamping freshness) if the provider's
    // endpoints, auth configuration, or API key changed while the request was in flight.
    if (!current || this.stopped || this.getConfigGeneration(providerId) !== generation) {
      return false
    }

    const checkedAt = this.now()
    this.modelsCheckedAt.set(providerId, checkedAt)

    if (probe.outcome === 'ok') {
      const preset = current.presetId ? this.findPreset(current.presetId) : null
      const merged = mergeUpstreamModels(current.models, probe.models, {
        isLocal: isLocalEndpoints(current.endpoints),
        isLocalPreset: preset?.category === 'local',
        presetId: current.presetId,
        complete: probe.modelsComplete !== false,
        cleared: providerModelsCleared(current),
      })
      const statusChanged = current.status.state !== 'connected'
      if (!merged.changed && !statusChanged) {
        return false
      }
      if (merged.changed) {
        current.models = merged.models
        current.updatedAt = checkedAt
      }
      if (statusChanged) {
        current.status = {
          state: 'connected',
          checkedAt,
          latencyMs: probe.latencyMs,
          error: null,
          errorKind: null,
          httpStatus: probe.httpStatus ?? 200,
          ...(current.status.protocols ? { protocols: current.status.protocols } : {}),
        }
      }
      await this.persist()
      this.notify()
      return true
    }

    if (probe.outcome === 'unreachable' && isLocal && current.status.state !== 'unreachable') {
      current.status = {
        state: 'unreachable',
        checkedAt,
        latencyMs: probe.latencyMs,
        error: probe.message,
        errorKind: probe.errorKind ?? 'not_running',
        httpStatus: null,
        ...(current.status.protocols ? { protocols: current.status.protocols } : {}),
      }
      await this.persist()
      this.notify()
      return true
    }

    return false
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private notify(): void {
    for (const listener of this.listeners) listener()
  }

  private runSerializedWrite<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(task)
    this.writeQueue = next.then(
      () => {},
      () => {},
    )
    return next
  }

  private withEntry(providerId: string, entry: StoredProvider): StoredProvider[] {
    const providers: StoredProvider[] = []
    let replaced = false
    for (const [id, existing] of this.entries) {
      if (id === providerId) {
        providers.push(cloneProvider(entry))
        replaced = true
      } else {
        providers.push(cloneProvider(existing))
      }
    }
    if (!replaced) {
      providers.push(cloneProvider(entry))
    }
    return providers
  }

  private async writeEntriesSnapshot(providers: StoredProvider[]): Promise<void> {
    const snapshot: StoredProvidersFile = {
      version: STORE_VERSION,
      providers,
    }
    await writeAtomicJson(this.providersFile, snapshot)
  }

  private async persist(): Promise<void> {
    await this.runSerializedWrite(async () => {
      await this.writeEntriesSnapshot([...this.entries.values()].map(cloneProvider))
    })
  }

  /** Waits for the writes under way, and for those asked for while it waits. */
  async flush(): Promise<void> {
    let waited: Promise<void>
    do {
      waited = this.writeQueue
      await waited
    } while (waited !== this.writeQueue)
  }
}
