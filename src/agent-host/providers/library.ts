// Host-local model provider library: persistence (without secrets), signed preset manifest
// refresh, balance lookup, `/v1/models` sync, and loopback local gateway handling.

import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { addLogSecret, removeLogSecret } from '@shared/log/process-log'
import { hostFetch } from '../network'
import type { HostSyncModelProviderItem } from '@shared/config-sync-bridge'
import { pluginProvider } from '@shared/plugin-additions'
import { providerNewModels } from '@shared/provider-new-models'
import { keepPriceCleared } from '@shared/provider-price'
import {
  PROVIDER_ID_RE,
  PROVIDER_MAX_COUNT,
  PROVIDER_PROTOCOLS,
  isLocalEndpoints,
  isLoopbackUrl,
  isProviderAuthKind,
  maskKeyLast4,
  normalizeProtocolEndpointUrl,
  normalizeProviderEndpoints,
  providerKeyAddress,
  providerKeyAddresses,
  providerModelsCleared,
  withProviderModels,
  type ModelPrice,
  type ModelProvider,
  type ProviderAuthKind,
  type ProviderBalance,
  type ProviderBalanceSpec,
  type ProviderCreateInput,
  type ProviderEndpoints,
  type ProviderKind,
  type ProviderModel,
  type ProviderPreset,
  type ProviderPresetManifest,
  type ProviderPresetsState,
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
import { CodexKnownModels, type CodexKnownModelsDeps } from '../codex/known-models'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { Fetch } from '../proxy-fetch'
import { UnreadableEntries, type UnreadableEntry } from '../unreadable'
import { sameProviderBalanceContent } from '../agent-manager/status-dedup'
import { detectProviderBalance, hasBalanceReader, readProviderBalance } from './balance'
import { probeProviderQuota } from './quota'
import type { ProviderLibraryService } from './index'
import {
  PROVIDERS_MANIFEST_KEYS,
  PROVIDERS_MANIFEST_URL,
  cachedManifestWins,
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
import {
  agentModelsOf,
  knownModels,
  storedModel,
  withMakerFacts,
  withPublicContext,
} from './model-facts'
import { ModelFactsFeed } from './model-facts-feed'
import { fetchProviderModels, testProviderConnection } from './probe'
import { createProviderProbeFetch } from './probe-fetch'
import { appendMissingModels, refuseTakenModelIds } from './model-additions'
import { markEdits, syncedModels } from './model-edits'
import {
  READ_RETRY_MS,
  STORE_VERSION,
  cloneBalanceSpec,
  cloneQuotaSpec,
  defaultStatus,
  isRecord,
  readProvidersFileText,
  sanitizeStoredPrice,
  sanitizeStoredProvider,
  validCurrencyCode,
  writeAtomicJson,
  type StoredProvider,
  type StoredProvidersFile,
} from './stored-file'
import { withoutRedundantDisguisedIds } from './disguised-ids'
import {
  applySyncedModels,
  mergeUpstreamModels,
  reconcileModelSync,
  type MergeUpstreamOptions,
} from './upstream-models'

/** How long a balance is not asked for again unless the user asks. */
export const BALANCE_FRESH_MS = 2 * 60_000
const MANIFEST_REFRESH_TIMEOUT_MS = 15_000
const MANIFEST_INITIAL_DELAY_MS = 60_000
const MANIFEST_REFRESH_INTERVAL_MS = 60 * 60_000
/** Minimum interval between automatic `/v1/models` checks for loopback local proxies. */
export const LOCAL_MODELS_FRESH_MS = 5_000
/** How often clients hear that a provider's models were checked and are the same. */
const CHECK_TOLD_EVERY_MS = 60_000
/** Minimum interval between automatic `/v1/models` checks for remote providers. */
export const REMOTE_MODELS_FRESH_MS = 60_000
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

/** How asking a provider for its models went. */
interface ModelsRefreshOutcome {
  changed: boolean
  failed?: boolean
}

const UNCHANGED: ModelsRefreshOutcome = { changed: false }

/** Gets the new ids of a provider's models by the old ones. */
type ModelsRenamedListener = (providerId: string, models: Readonly<Record<string, string>>) => void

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
  /** Backoff waits between transient read retries for providers.json. */
  readRetryMs?: readonly number[]
  now?: () => number
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
  /** Where the installed Codex is asked which models it knows. */
  codex?: Pick<CodexKnownModelsDeps, 'platform' | 'agents' | 'run'>
}

function slugifyProviderId(raw: string): string {
  const base = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 48)
  return base && PROVIDER_ID_RE.test(base) ? base : 'provider'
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

function exactRouteId(preset: ProviderPreset | null, urls: ProviderEndpoints, id: string): string {
  const match = preset && inferPresetRoute(preset, urls, id)
  return match && endpointsMatchRoute(urls, match.endpoints) ? match.id : id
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

/** Why a provider that is not there any more cannot be used. */
export function providerGoneError(providerId: string): Error {
  return pluginProvider(providerId)
    ? new HostError('unavailable', t('modelProviders.pluginGone'))
    : new Error(`Provider ${providerId} not found`)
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

function cloneProvider(provider: StoredProvider): StoredProvider {
  return structuredClone(provider)
}

export class ProviderLibrary implements ProviderLibraryService {
  private readonly providersFile: string
  private readonly manifestCacheFile: string
  private readonly bundledManifest: ProviderPresetManifest
  private readonly manifestKeys: readonly string[]
  private readonly manifestUrl: string
  private readonly fetchFn: Fetch
  readonly modelFacts: ModelFactsFeed
  readonly codexModels: CodexKnownModels
  readonly unreadable: UnreadableEntries
  private readonly readRetryMs: readonly number[]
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
  /** When each provider last answered with its models. */
  private readonly modelsCheckedAt = new Map<string, number>()
  /** Providers whose key or address changed since they last answered. */
  private readonly reconnected = new Set<string>()
  /** When each was last asked for them, whether or not that worked. */
  private readonly modelsAskedAt = new Map<string, number>()
  /** The last of those times the clients were told, so that asking often does not tell often. */
  private readonly modelsCheckTold = new Map<string, number>()
  private readonly inFlightModelRefresh = new Map<
    string,
    { generation: number; promise: Promise<ModelsRefreshOutcome> }
  >()
  /** When each balance was last asked for, whether or not that worked. */
  private readonly balanceAskedAt = new Map<string, number>()
  private readonly inFlightBalances = new Map<string, Promise<ProviderBalance | null>>()
  private readonly inFlightRemovals = new Map<string, Promise<void>>()
  private readonly pendingRemovalNotify = new Set<string>()
  /** Ids given to providers whose key is still being saved, so another create picks its own. */
  private readonly creatingIds = new Set<string>()
  private secretKeysHydrated = false
  private wholeList = false
  private readOnlyReason: 'unreadable' | 'newer' | null = null
  private healedOnLoad = false
  private keysPlainText = false
  private readonly listeners = new Set<() => void>()
  private readonly checkedListeners = new Set<() => void>()
  private readonly renamedListeners = new Set<ModelsRenamedListener>()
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
    this.forgetModelChecks(providerId)
    this.forgetBalanceReads(providerId)
  }

  private forgetModelChecks(providerId: string): void {
    this.modelsCheckedAt.delete(providerId)
    this.modelsAskedAt.delete(providerId)
    this.modelsCheckTold.delete(providerId)
    this.inFlightModelRefresh.delete(providerId)
  }

  private noteModelsAnswer(providerId: string, at: number): void {
    this.modelsCheckedAt.set(providerId, at)
    this.modelsAskedAt.set(providerId, at)
  }

  constructor(private readonly deps: ProviderLibraryDeps) {
    this.providersFile = path.join(deps.userDataPath, 'state', 'providers.json')
    this.manifestCacheFile = path.join(deps.userDataPath, 'state', 'providers-manifest.json')
    this.bundledManifest = deps.bundledManifest ?? loadBundledProviderManifest()
    this.manifestKeys = deps.manifestKeys ?? PROVIDERS_MANIFEST_KEYS
    this.manifestUrl = deps.manifestUrl ?? PROVIDERS_MANIFEST_URL
    this.fetchFn = createProviderProbeFetch(deps.fetch ?? hostFetch)
    this.readRetryMs = deps.readRetryMs ?? READ_RETRY_MS
    this.now = deps.now ?? (() => Date.now())
    this.log = deps.log ?? (() => {})
    this.unreadable = new UnreadableEntries(this.providersFile, 'providers', this.log, this.now)
    this.modelFacts = new ModelFactsFeed({
      file: path.join(deps.userDataPath, 'state', 'model-facts.json'),
      fetch: this.fetchFn,
      userAgent: deps.userAgent,
      now: this.now,
      log: this.log,
      wanted: () => this.entries.size > 0,
      save: (file, kept) => writeAtomicJson(file, kept),
      changed: () => this.takeUpModelFacts(),
    })
    this.codexModels = new CodexKnownModels({
      platform: deps.codex?.platform ?? process.platform,
      agents: () => deps.codex?.agents(),
      ...(deps.codex?.run ? { run: deps.codex.run } : {}),
      now: this.now,
      wanted: () =>
        [...this.entries.values()].some(({ models }) => models.some((one) => one.contextFilled)),
      changed: () => this.tellChecked(),
    })
  }

  async load(): Promise<void> {
    await Promise.all([this.loadManifestCache(), this.loadProvidersFile(), this.modelFacts.load()])
    await this.reconcileLoadedProviders()
  }

  /** Fills in what newer public data says, and tells the clients. */
  private async takeUpModelFacts(): Promise<void> {
    if (this.readOnlyReason !== null) return
    for (const stored of this.entries.values()) {
      stored.models = stored.models.map((model) => withPublicContext(model))
    }
    await this.persist()
    this.notify()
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
    this.modelFacts.stop()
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
        0, // Kept even when the bundled list is newer: served lists must not go back behind it.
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

  private readOnlyError(): HostError {
    return new HostError(
      'unavailable',
      t(this.readOnlyReason === 'newer' ? 'modelProviders.newer' : 'modelProviders.unreadable'),
    )
  }

  private assertWritable(): void {
    if (this.readOnlyReason !== null) throw this.readOnlyError()
  }

  private async loseCorruptFile(reason: string): Promise<boolean> {
    try {
      const backup = await this.unreadable.lose()
      this.log(
        'error',
        `providers.json could not be read (${reason}); the original is kept as ${path.basename(backup)} and Kettu started from an empty provider list`,
      )
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.log(
        'error',
        `providers.json could not be read (${reason}) and could not be backed up (${message}); it stays as it is and nothing is saved to it`,
      )
      this.unreadable.noteUntouched()
      return false
    }
  }

  private async loadProvidersFile(): Promise<void> {
    this.readOnlyReason = null
    this.healedOnLoad = false
    this.wholeList = false
    this.unreadable.clearUntouched()
    this.entries.clear()
    this.configGeneration.clear()
    this.modelsCheckedAt.clear()
    this.modelsAskedAt.clear()
    this.inFlightModelRefresh.clear()
    this.balanceAskedAt.clear()
    this.inFlightBalances.clear()
    this.pendingRemovalNotify.clear()
    this.loadedAddresses.clear()

    try {
      await this.unreadable.load()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.log(
        'error',
        `Could not read providers.json state: ${message}; it stays as it is and nothing is saved to it`,
      )
      this.readOnlyReason = 'unreadable'
      this.unreadable.noteUntouched()
      return
    }

    const read = await readProvidersFileText(this.providersFile, this.readRetryMs)
    if (read.kind === 'missing') {
      // First start without providers.json starts empty.
      return
    }
    if (read.kind === 'failed') {
      this.log(
        'error',
        `Could not read providers.json: ${read.reason}; it stays as it is and nothing is saved to it`,
      )
      this.readOnlyReason = 'unreadable'
      this.unreadable.noteUntouched()
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(read.text) as unknown
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!(await this.loseCorruptFile(`invalid JSON: ${message}`))) {
        this.readOnlyReason = 'unreadable'
      }
      return
    }

    if (
      isRecord(parsed) &&
      typeof parsed.version === 'number' &&
      Number.isInteger(parsed.version) &&
      parsed.version > STORE_VERSION
    ) {
      this.log(
        'warn',
        `providers.json has version ${parsed.version}, newer than this app understands (${STORE_VERSION}); it is left untouched and changes are not saved this run`,
      )
      this.readOnlyReason = 'newer'
      this.unreadable.noteUntouched('providers.json:newer')
      return
    }

    if (!isRecord(parsed) || parsed.version !== STORE_VERSION || !Array.isArray(parsed.providers)) {
      if (!(await this.loseCorruptFile('invalid providers.json shape'))) {
        this.readOnlyReason = 'unreadable'
      }
      return
    }

    const joined = this.unreadable.join(parsed)
    const items = Array.isArray(joined.providers) ? joined.providers : parsed.providers
    const left: UnreadableEntry[] = []
    let whole = parsed.partial !== true
    let healed = false
    for (const item of items) {
      const sanitized = sanitizeStoredProvider(item, (id) => this.findPreset(id), this.now)
      if (!sanitized) {
        left.push({ list: 'providers', value: item })
        whole = false
        continue
      }
      if (sanitized.healed) healed = true
      if (!this.entries.has(sanitized.provider.id)) {
        this.entries.set(sanitized.provider.id, sanitized.provider)
        this.loadedAddresses.set(
          sanitized.provider.id,
          providerKeyAddresses(sanitized.provider.endpoints),
        )
        this.bumpConfigGeneration(sanitized.provider.id)
      }
    }
    this.adoptEarlierKeys()
    this.healedOnLoad = healed
    this.wholeList = whole && !this.unreadable.any
    if (left.length > 0 || this.unreadable.any) {
      const settled = await this.unreadable.settleWith(left, async () => {
        try {
          await this.persist()
          return true
        } catch (error) {
          this.log('error', `Could not write providers.json: ${(error as Error).message}`)
          return false
        }
      })
      if (!settled) {
        this.readOnlyReason = 'unreadable'
        this.wholeList = false
        this.unreadable.noteUntouched()
      }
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

    if (balanceCleared && this.readOnlyReason === null) {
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
    const { cachedManifest: cached, bundledManifest: bundled } = this
    return cached && cachedManifestWins(cached, bundled)
      ? { manifest: cached, source: 'cached' }
      : { manifest: bundled, source: 'bundled' }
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
      models: structuredClone(stored.models).map((model) => ({
        ...withMakerFacts(model),
        ...(this.codexModels.keepsWindow(model) ? { codexKeepsWindow: true as const } : {}),
      })),
      ...(stored.modelsPicked ? { modelsPicked: true } : {}),
      ...(stored.disabled ? { disabled: true } : {}),
      ...(stored.newModels ? { newModels: stored.newModels } : {}),
      modelsCheckedAt: this.modelsCheckedAt.get(stored.id) ?? null,
      createdAt: stored.createdAt,
      updatedAt: stored.updatedAt,
    }
  }

  /** Whether the saved list was read in full, so that a provider not in it is really gone. */
  get listComplete(): boolean {
    return this.wholeList
  }

  /** Whether providers.json could not be read and writes are refused to protect it. */
  get isUnread(): boolean {
    return this.readOnlyReason !== null
  }

  /** Call when nothing refers to a provider that is not in the list. */
  trustList(): void {
    if (this.readOnlyReason !== null || this.unreadable.any) return
    this.wholeList = true
  }

  /**
   * The saved providers themselves, never to be changed or kept. `list` copies every model of every
   * provider, which is too much for what is asked with each agent's status and each new process.
   */
  current(): readonly Readonly<StoredProvider>[] {
    return [...this.entries.values()]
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
      const before = this.activeManifest()
      const servedSequence = this.cachedManifest?.sequence ?? 0
      const verified = parseProviderManifest(body, servedSequence, this.manifestKeys)
      if (!verified.ok) {
        this.log('warn', `Rejected fetched provider manifest: ${verified.reason}`)
        return false
      }
      await this.saveManifestCache(verified.signed)
      this.cachedManifest = verified.manifest
      const { manifest, source } = this.activeManifest()
      const entriesChanged = await this.applyPresetUpdates(manifest, { notify: false })
      const { sequence } = before.manifest
      if (entriesChanged || source !== before.source || manifest.sequence !== sequence) {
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
    if (this.readOnlyReason !== null) return
    const manifest = this.activeManifest().manifest
    const yuyuPreset = manifest.presets.find((p) => p.id === 'yuyu') ?? null
    let healed = this.healedOnLoad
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
    for (const stored of this.entries.values()) {
      const { presetId, routeId, endpoints } = stored
      if (!stored.followPresetUpdates && presetId && routeId) {
        const preset = manifest.presets.find((p) => p.id === presetId)
        if (preset) stored.routeId = exactRouteId(preset, endpoints, routeId)
        if (stored.routeId !== routeId) healed = true
      }
      const models = this.catchUpModels(stored)
      if (JSON.stringify(models) === JSON.stringify(stored.models)) continue
      stored.models = models
      healed = true
    }
    const updatedFromManifest = await this.applyPresetUpdates(manifest, { notify: false })
    if (healed && !updatedFromManifest) {
      await this.persist()
    }
  }

  /** The models an earlier version saved, as this one would have saved them. */
  private catchUpModels(stored: StoredProvider): ProviderModel[] {
    const models = knownModels(stored.models)
    // Models that came later were left out of the menu, which only the user's own ticks explain.
    if (stored.modelsPicked || providerNewModels({ ...stored, models }) !== 'all') return models
    if (!models.some((model) => model.enabled)) return models
    return models.map((model) =>
      model.isNew && model.newSince === undefined && !model.enabled
        ? { ...model, enabled: true, newSince: this.now() }
        : model,
    )
  }

  private mergeOptions(entry: StoredProvider, now: number): MergeUpstreamOptions {
    return {
      isLocal: isLocalEndpoints(entry.endpoints),
      // Being switched off says nothing about the models wanted once it is on again.
      cleared: providerModelsCleared({ models: entry.models, modelsPicked: entry.modelsPicked }),
      picked: entry.modelsPicked === true,
      newModels: entry.newModels,
      reconnected: this.reconnected.has(entry.id),
      now,
    }
  }

  private async applyPresetUpdates(
    manifest: ProviderPresetManifest,
    options?: { notify?: boolean },
  ): Promise<boolean> {
    if (this.readOnlyReason !== null) return false
    const byId = new Map(manifest.presets.map((preset) => [preset.id, preset]))
    let anyChanged = false
    for (const [id, stored] of this.entries) {
      if (!stored.followPresetUpdates || !stored.presetId) continue
      const preset = byId.get(stored.presetId)
      if (!preset) continue
      // The merged models are stored, so they start from the stored ones.
      const view = { ...this.toPublicView(stored), models: structuredClone(stored.models) }
      const merged = mergePresetIntoProvider(view, preset, {
        endpointsModified: stored.endpointsModified === true,
        now: this.now(),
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
    this.assertWritable()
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
      kind: pluginProvider(id) ? 'plugin' : isLocal ? 'local' : preset ? 'preset' : 'custom',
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
      models: models.map(storedModel),
      ...(input.modelsPicked === true ? { modelsPicked: true } : {}),
      ...(input.newModels ? { newModels: input.newModels } : {}),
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
    this.assertWritable()
    const updated = await this.runSerializedWrite(async () => {
      this.assertWritable()
      const current = this.entries.get(providerId)
      if (!current) throw new HostError('not_found', `Provider "${providerId}" was not found.`)
      refuseTakenModelIds(patch, current.models)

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
          ? patch.routeId && patch.endpoints
            ? exactRouteId(preset, nextEndpoints, patch.routeId)
            : patch.routeId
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
          ? withProviderModels(
              cloneProvider(current),
              markEdits(
                keepPriceCleared(structuredClone([...patch.models]), current.models),
                current.models,
              ),
            )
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
      if (patch.models !== undefined) {
        nextEntry.models = nextEntry.models.map(storedModel)
      }
      if (patch.disabled !== undefined) nextEntry.disabled = patch.disabled
      if (patch.newModels !== undefined) nextEntry.newModels = patch.newModels ?? undefined

      await this.writeEntriesSnapshot(this.withEntry(providerId, nextEntry))
      this.entries.set(providerId, nextEntry)
      if (connectionConfigChanged) {
        this.invalidateConnectionCache(providerId)
        this.reconnected.add(providerId)
      } else if (balanceSpecChanged) {
        this.forgetBalanceReads(providerId)
      }
      return nextEntry
    })
    this.notify()
    return this.toPublicView(updated)
  }

  async mergeModels(
    providerId: string,
    incoming: readonly ProviderModel[],
  ): Promise<ModelProvider> {
    this.assertWritable()
    let changed = false
    const updated = await this.runSerializedWrite(async () => {
      this.assertWritable()
      const current = this.entries.get(providerId)
      if (!current) throw new HostError('not_found', `Provider "${providerId}" was not found.`)
      const merged = appendMissingModels(current.models, incoming)
      if (!merged) return current
      changed = true
      const next: StoredProvider = {
        ...withProviderModels(cloneProvider(current), merged),
        models: merged.map(storedModel),
        updatedAt: this.now(),
      }
      await this.writeEntriesSnapshot(this.withEntry(providerId, next))
      this.entries.set(providerId, next)
      return next
    })
    if (changed) this.notify()
    return this.toPublicView(updated)
  }

  async setKey(providerId: string, apiKey: string): Promise<ModelProvider> {
    this.assertWritable()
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
        this.reconnected.add(providerId)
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
    this.assertWritable()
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
    this.assertWritable()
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
    const run = prev
      ? prev.catch(() => {}).then(() => this.removeOnce(providerId))
      : this.removeOnce(providerId)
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
    this.assertWritable()
    await this.runSerializedWrite(async () => {
      this.assertWritable()
      const existing = this.entries.get(providerId)
      if (!existing) return
      const remaining: StoredProvider[] = []
      for (const [id, entry] of this.entries) {
        if (id !== providerId) remaining.push(cloneProvider(entry))
      }
      await this.writeEntriesSnapshot(remaining)
      this.entries.delete(providerId)
      this.forgetModelChecks(providerId)
      this.forgetBalanceReads(providerId)
      this.configGeneration.delete(providerId)
      this.pendingRemovalNotify.add(providerId)
    })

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
    this.assertWritable()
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
        ? exactRouteId(preset, endpoints, item.routeId)
        : preset
          ? (inferPresetRoute(preset, endpoints)?.id ?? null)
          : null
    const icon =
      typeof item.icon === 'string' && PROVIDER_ID_RE.test(item.icon) ? item.icon : 'custom'
    const defaultPriceCurrency =
      validCurrencyCode(item.currency) ??
      validCurrencyCode(item.budget?.currency) ??
      validCurrencyCode(preset?.currency) ??
      'USD'
    const models: ProviderModel[] = Array.isArray(item.models)
      ? item.models
          .filter((m) => m && typeof m.id === 'string' && m.id.trim().length > 0)
          .map((m) => {
            const sanitizedPrice = m.price
              ? sanitizeStoredPrice(structuredClone(m.price), defaultPriceCurrency).price
              : null
            return {
              id: m.id,
              ...(m.name !== undefined ? { name: m.name } : {}),
              contextWindow: typeof m.contextWindow === 'number' ? m.contextWindow : null,
              ...(m.maxOutputTokens !== undefined ? { maxOutputTokens: m.maxOutputTokens } : {}),
              ...(m.reasoning !== undefined ? { reasoning: Boolean(m.reasoning) } : {}),
              ...(m.reasoningLevels !== undefined
                ? { reasoningLevels: [...m.reasoningLevels] }
                : {}),
              ...(m.protocols !== undefined ? { protocols: [...m.protocols] } : {}),
              price: sanitizedPrice,
              ...(m.priceCleared === true && !sanitizedPrice ? { priceCleared: true } : {}),
              enabled: Boolean(m.enabled),
              ...(m.recommended !== undefined ? { recommended: Boolean(m.recommended) } : {}),
              source:
                m.source === 'preset' || m.source === 'synced' || m.source === 'custom'
                  ? m.source
                  : 'custom',
            }
          })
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
          models: syncedModels(models, item, current.models),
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
        models: syncedModels(models, item, []),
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
    this.assertWritable()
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
      this.forgetModelChecks(fromId)
      this.configGeneration.delete(fromId)
      this.bumpConfigGeneration(toId)
    })
    this.notify()
  }

  /** 移除远端同步删除的模型服务商结构，并按安全规范清理对应孤儿密钥与广播刷新。 */
  async syncRemoveStructure(providerId: string): Promise<boolean> {
    this.assertWritable()
    if (!this.entries.has(providerId) && !this.pendingRemovalNotify.has(providerId)) return false
    await this.remove(providerId)
    return true
  }

  async test(input: ProviderTestInput): Promise<ProviderTestResult> {
    const existing = input.providerId ? this.entries.get(input.providerId) : undefined
    if (input.providerId && !existing) {
      this.assertWritable()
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
    if (existing && !overridesConnection) {
      this.assertWritable()
    }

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
    const listed = withoutRedundantDisguisedIds(result.models)
    result.models = agentModelsOf(listed).map((model) => withMakerFacts(withPublicContext(model)))
    this.modelFacts.offered(listed, existing?.models)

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
      const committed = await this.runSerializedWrite(async () => {
        const current = this.entries.get(existing.id)
        if (!current || this.stopped || this.getConfigGeneration(existing.id) !== startGeneration) {
          return false
        }
        const checkedAt = this.now()
        const state: ProviderStatus['state'] =
          result.outcome === 'ok'
            ? 'connected'
            : result.outcome === 'auth_error'
              ? 'auth_error'
              : result.outcome === 'unreachable'
                ? 'unreachable'
                : 'error'
        const nextEntry = cloneProvider(current)
        nextEntry.status = {
          state,
          checkedAt,
          latencyMs: result.latencyMs,
          error: state === 'connected' ? null : result.message,
          errorKind: state === 'connected' ? null : (result.errorKind ?? null),
          httpStatus: result.httpStatus ?? null,
          ...(result.protocols ? { protocols: result.protocols } : {}),
        }
        const balanceSpecMatches =
          !overridesBalanceSpec && sameBalanceSpec(nextEntry.balanceSpec, startBalanceSpec)
        if (balanceSpecMatches) {
          if (
            detectedBalanceSpec &&
            (!nextEntry.balanceSpec || nextEntry.balanceSpec.reader === 'auto')
          ) {
            nextEntry.balanceSpec = cloneBalanceSpec(detectedBalanceSpec)
          } else if (
            shouldAutoDetectBalance &&
            !detectedBalanceSpec &&
            result.outcome === 'ok' &&
            nextEntry.balanceSpec?.reader === 'auto'
          ) {
            nextEntry.balanceSpec = null
          }
          const hasValidExistingBalance =
            nextEntry.balance !== null &&
            (nextEntry.balance.total !== null || nextEntry.balance.unlimited === true)
          if (
            balance &&
            (balance.total !== null || balance.unlimited || !hasValidExistingBalance)
          ) {
            nextEntry.balance = balance
          }
        }
        const updatesModels =
          result.outcome === 'ok' &&
          input.probeMode !== 'minimal_request' &&
          input.endpoints === undefined &&
          input.baseUrl === undefined
        let renamed = {}
        if (updatesModels) {
          const merged = mergeUpstreamModels(nextEntry.models, listed, {
            ...this.mergeOptions(nextEntry, checkedAt),
            complete: result.modelsComplete !== false,
          })
          if (merged.changed) {
            nextEntry.models = merged.models
            nextEntry.updatedAt = checkedAt
          }
          renamed = merged.renamed
        }
        await this.writeEntriesSnapshot(this.withEntry(existing.id, nextEntry))
        this.entries.set(existing.id, nextEntry)
        this.tellRenamed(existing.id, renamed)
        if (updatesModels) {
          this.noteModelsAnswer(existing.id, checkedAt)
          if (result.modelsComplete !== false) this.reconnected.delete(existing.id)
        }
        return true
      })
      if (committed) this.notify()
    }
    return result
  }

  /** Reads the balance now, whenever it was read last, sharing a read that is under way. */
  async refreshBalance(providerId: string): Promise<ProviderBalance | null> {
    this.assertWritable()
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
    if (this.stopped || this.readOnlyReason !== null) return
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
    if (entry.disabled) return false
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
      const nextEntry = cloneProvider(latest)
      if (detectedSpec) nextEntry.balanceSpec = cloneBalanceSpec(detectedSpec)
      const last = nextEntry.balance
      nextEntry.balance =
        balance?.error && last && (last.total !== null || last.unlimited)
          ? { ...last, error: balance.error }
          : balance
      const contentChanged =
        detectedSpec !== null || !sameProviderBalanceContent(last, nextEntry.balance)
      if (contentChanged) await this.writeEntriesSnapshot(this.withEntry(providerId, nextEntry))
      this.entries.set(providerId, nextEntry)
      return { balance: nextEntry.balance, changed: contentChanged }
    })
    if (saved.changed) this.notify()
    return saved.balance ? structuredClone(saved.balance) : null
  }

  async syncModels(providerId: string): Promise<ProviderSyncModelsResult> {
    this.assertWritable()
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

    const result = await this.runSerializedWrite(async () => {
      this.assertWritable()
      const latest = this.entries.get(providerId)
      if (!latest) throw new HostError('not_found', `Provider "${providerId}" was not found.`)
      if (this.stopped || this.getConfigGeneration(providerId) !== generation) {
        throw new HostError('unavailable', 'Provider configuration changed while syncing models.')
      }

      const checkedAt = this.now()
      const catalogComplete = probe.modelsComplete !== false
      const reconciled = reconcileModelSync(latest.models, probe.models, {
        complete: catalogComplete,
        newModels: latest.newModels,
        checkedAt,
      })

      // Apply sync updates on a clone first so disk write failures leave in-memory state intact.
      const nextEntry = cloneProvider(latest)
      nextEntry.models = reconciled.models
      // `/v1/models` sync never probes inference routes, so preserve existing per-protocol probe
      // results instead of overwriting verified `unsupported`/`error`/`ok` states.
      nextEntry.status = {
        state: 'connected',
        checkedAt,
        latencyMs: probe.latencyMs,
        error: null,
        errorKind: null,
        httpStatus: probe.httpStatus ?? 200,
        ...(nextEntry.status.protocols ? { protocols: nextEntry.status.protocols } : {}),
      }
      if (reconciled.modelsChanged) {
        nextEntry.updatedAt = checkedAt
      }
      await this.writeEntriesSnapshot(this.withEntry(providerId, nextEntry))
      this.entries.set(providerId, nextEntry)
      this.tellRenamed(providerId, reconciled.renamed)
      this.noteModelsAnswer(providerId, checkedAt)

      return {
        providerId,
        upstreamCount: reconciled.upstreamCount,
        added: reconciled.added,
        missing: reconciled.missing,
        unchanged: reconciled.unchanged,
        modelsComplete: catalogComplete,
      }
    })
    this.notify()
    return result
  }

  async applyModelSync(input: ProviderSyncApplyInput): Promise<ModelProvider> {
    this.assertWritable()
    const updated = await this.runSerializedWrite(async () => {
      this.assertWritable()
      const current = this.entries.get(input.providerId)
      if (!current)
        throw new HostError('not_found', `Provider "${input.providerId}" was not found.`)

      const { models: nextModels, renamed } = applySyncedModels(
        current.models,
        input,
        current.newModels,
      )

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
      this.tellRenamed(input.providerId, renamed)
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
    if (this.stopped || this.readOnlyReason !== null) return { updatedIds: [] }
    const force = input?.force === true
    const targetIds = input?.providerIds
      ? [...new Set(input.providerIds)].filter((id) => this.entries.has(id))
      : [...this.entries.values()].filter((entry) => !entry.disabled).map((entry) => entry.id)
    if (targetIds.length === 0) return { updatedIds: [] }

    const results = await Promise.allSettled(
      targetIds.map((providerId) => this.refreshSingleProviderModels(providerId, force)),
    )

    const updatedIds: string[] = []
    const failedIds: string[] = []
    results.forEach((result, index) => {
      const id = targetIds[index]!
      if (result.status === 'rejected' || result.value.failed) failedIds.push(id)
      if (result.status === 'fulfilled' && result.value.changed) updatedIds.push(id)
    })
    return { updatedIds, failedIds }
  }

  private refreshSingleProviderModels(
    providerId: string,
    force: boolean,
  ): Promise<ModelsRefreshOutcome> {
    const entry = this.entries.get(providerId)
    if (!entry) return Promise.resolve(UNCHANGED)
    const generation = this.getConfigGeneration(providerId)
    const existingTask = this.inFlightModelRefresh.get(providerId)
    if (existingTask && existingTask.generation === generation) {
      return existingTask.promise
    }

    const isLocal = isLocalEndpoints(entry.endpoints)
    const freshMs = isLocal ? LOCAL_MODELS_FRESH_MS : REMOTE_MODELS_FRESH_MS
    const lastAsked = this.modelsAskedAt.get(providerId) ?? 0
    if (!force && lastAsked > 0 && this.now() - lastAsked < freshMs) {
      return Promise.resolve(UNCHANGED)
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
  ): Promise<ModelsRefreshOutcome> {
    const snapshot = this.entries.get(providerId)
    if (!snapshot || this.getConfigGeneration(providerId) !== generation) return UNCHANGED
    if (this.isHeld(snapshot)) return { changed: false, failed: true }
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

    if (probe.outcome === 'ok') {
      const committed = await this.runSerializedWrite(async () => {
        const current = this.entries.get(providerId)
        // Skip applying stale probe results (and avoid stamping freshness) if the provider's
        // endpoints, auth configuration, or API key changed while the request was in flight.
        if (!current || this.stopped || this.getConfigGeneration(providerId) !== generation) {
          return { changed: false, shouldTellChecked: false }
        }
        const checkedAt = this.now()
        this.modelsAskedAt.set(providerId, checkedAt)
        this.modelFacts.offered(probe.models, current.models)
        const merged = mergeUpstreamModels(current.models, probe.models, {
          ...this.mergeOptions(current, checkedAt),
          complete: probe.modelsComplete !== false,
        })
        const statusChanged = current.status.state !== 'connected'
        if (!merged.changed && !statusChanged) {
          this.modelsCheckedAt.set(providerId, checkedAt)
          if (probe.modelsComplete !== false) this.reconnected.delete(providerId)
          const told = this.modelsCheckTold.get(providerId)
          const shouldTellChecked = told === undefined || checkedAt - told >= CHECK_TOLD_EVERY_MS
          if (shouldTellChecked) this.modelsCheckTold.set(providerId, checkedAt)
          return { changed: false, shouldTellChecked }
        }
        const nextEntry = cloneProvider(current)
        if (merged.changed) {
          nextEntry.models = merged.models
          nextEntry.updatedAt = checkedAt
        }
        if (statusChanged) {
          nextEntry.status = {
            state: 'connected',
            checkedAt,
            latencyMs: probe.latencyMs,
            error: null,
            errorKind: null,
            httpStatus: probe.httpStatus ?? 200,
            ...(nextEntry.status.protocols ? { protocols: nextEntry.status.protocols } : {}),
          }
        }
        await this.writeEntriesSnapshot(this.withEntry(providerId, nextEntry))
        this.entries.set(providerId, nextEntry)
        this.modelsCheckedAt.set(providerId, checkedAt)
        if (probe.modelsComplete !== false) this.reconnected.delete(providerId)
        this.modelsCheckTold.set(providerId, checkedAt)
        this.tellRenamed(providerId, merged.renamed)
        return { changed: true, shouldTellChecked: false }
      })
      if (committed.shouldTellChecked) this.tellChecked()
      if (committed.changed) this.notify()
      return { changed: committed.changed }
    }

    // A remote address that does not answer may be this computer's connection. A refused key counts
    // only where the models were listed before, since some providers refuse everyone there. One that
    // was not running and now answers, though not with models, runs again.
    const changed = await this.runSerializedWrite(async () => {
      const current = this.entries.get(providerId)
      if (!current || this.stopped || this.getConfigGeneration(providerId) !== generation) {
        return false
      }
      const checkedAt = this.now()
      this.modelsAskedAt.set(providerId, checkedAt)
      const runsAgain = current.status.state === 'unreachable' && probe.outcome !== 'unreachable'
      const state =
        probe.outcome === 'unreachable' && isLocal
          ? 'unreachable'
          : probe.outcome === 'auth_error' &&
              this.secretKeysHydrated &&
              current.models.some((m) => m.source === 'synced')
            ? 'auth_error'
            : runsAgain
              ? 'unknown'
              : null
      if (state !== null && current.status.state !== state) {
        const nextEntry = cloneProvider(current)
        nextEntry.status = {
          state,
          checkedAt,
          latencyMs: probe.latencyMs,
          error: state === 'unknown' ? null : probe.message,
          errorKind:
            state === 'unknown'
              ? null
              : (probe.errorKind ?? (state === 'unreachable' ? 'not_running' : null)),
          httpStatus: state === 'unreachable' ? null : (probe.httpStatus ?? null),
          ...(nextEntry.status.protocols ? { protocols: nextEntry.status.protocols } : {}),
        }
        await this.writeEntriesSnapshot(this.withEntry(providerId, nextEntry))
        this.entries.set(providerId, nextEntry)
        return true
      }
      return false
    })
    if (changed) this.notify()
    return { changed, failed: true }
  }

  /** Asks the providers that were last asked a while ago, whoever has the app open. */
  async refreshDueModels(localMs: number, remoteMs: number): Promise<void> {
    if (!this.secretKeysHydrated) return
    const due = [...this.entries.values()].filter((entry) => {
      if (entry.disabled || this.isHeld(entry)) return false
      if (entry.authKind !== 'none' && !this.secretKeys.has(entry.id)) return false
      const asked = this.modelsAskedAt.get(entry.id)
      const since = asked === undefined ? Infinity : this.now() - asked
      return since < 0 || since >= (isLocalEndpoints(entry.endpoints) ? localMs : remoteMs)
    })
    if (due.length > 0) await this.refreshModels({ providerIds: due.map((entry) => entry.id) })
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Hears when only what is shown beside the models changed, such as when they were last read. */
  onModelsChecked(listener: () => void): () => void {
    this.checkedListeners.add(listener)
    return () => {
      this.checkedListeners.delete(listener)
    }
  }

  /** Hears when models a provider listed under other ids got their own, once that is saved. */
  onModelsRenamed(listener: ModelsRenamedListener): () => void {
    this.renamedListeners.add(listener)
    return () => {
      this.renamedListeners.delete(listener)
    }
  }

  private tellRenamed(providerId: string, models: Readonly<Record<string, string>>): void {
    if (Object.keys(models).length === 0) return
    for (const listener of this.renamedListeners) listener(providerId, models)
  }

  private notify(): void {
    for (const listener of this.listeners) listener()
    void this.codexModels.refresh()
  }

  private tellChecked(): void {
    for (const listener of this.checkedListeners) listener()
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
    const providers = [...this.entries.entries()].map(([id, item]) =>
      cloneProvider(id === providerId ? entry : item),
    )
    if (!this.entries.has(providerId)) providers.push(cloneProvider(entry))
    return providers
  }

  private async writeEntriesSnapshot(providers: StoredProvider[]): Promise<void> {
    this.assertWritable()
    const snapshot: StoredProvidersFile = {
      version: STORE_VERSION,
      providers,
      ...(this.wholeList ? {} : { partial: true }),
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
