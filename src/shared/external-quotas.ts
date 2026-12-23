// Unified external quota contract (v1), strict runtime validator, global N-to-1 identity
// deduplication, sidebar de-noise selector, and deterministic composer route matching.
//
// Shared across Agent Host, Daemon, Desktop, Web, and plugin API definitions. Contains no
// Node-only imports so browser/renderer bundles can execute the exact same reconciliation logic.

import { sha256 } from '@noble/hashes/sha2.js'
import type { PlanLimit, ProviderBalance } from './agent-host'
import { holdingLimit, limitsForModel } from './plan-limits'
import type { PluginTexts } from './plugins'
import type { ConfigOption } from './thread'

/** External quota protocol schema version. */
export const EXTERNAL_QUOTA_SCHEMA_VERSION = 1 as const

/** Valid short identifier for `extensions["sh.kettu"].quotaSource.id`. */
export const PLUGIN_QUOTA_SOURCE_ID = /^[a-z][a-z0-9-]{0,39}$/

/** Activation trigger prefix that wakes a `quotaSource` plugin script on demand. */
export const PLUGIN_QUOTA_TRIGGER_PREFIX = 'quotaSource:'

/** Hook event name invoked on `quotaSource` plugins. */
export const PLUGIN_QUOTA_EVENTS = {
  read: 'quota.read',
} as const

/** Valid card identifier inside a single external quota source. */
export const EXTERNAL_QUOTA_CARD_ID = /^[A-Za-z0-9._:/-]{1,96}$/

/** Canonical SHA-256 hex digest (64 lowercase hex characters). */
export const QUOTA_IDENTITY_HASH_RE = /^[0-9a-f]{64}$/i

/** Domain separator prefix for privacy-preserving cross-source account deduplication. */
export const QUOTA_ACCOUNT_HASH_PREFIX = 'kettu:quota-account:v1\0'

/** Manifest, payload, and runtime bounds for external quota sources. */
export const EXTERNAL_QUOTA_LIMITS = {
  manifestTitle: 80,
  manifestDescription: 300,
  maxCardsPerSource: 64,
  maxWindowsPerCard: 16,
  maxBalancesPerCard: 8,
  maxModelsPerWindow: 32,
  maxTitleChars: 120,
  maxTierChars: 48,
  maxBrandChars: 32,
  maxWindowIdChars: 80,
  maxWindowLabelChars: 80,
  maxBalanceLabelChars: 64,
  maxCurrencyChars: 16,
  maxUnitChars: 24,
  maxModelChars: 80,
  maxErrorChars: 300,
  minRefreshSeconds: 15,
  maxRefreshSeconds: 3_600,
  defaultRefreshSeconds: 60,
  invalidateThrottleMs: 5_000,
  readDeadlineMs: 10_000,
  maxHttpBytes: 128 * 1024,
} as const

/** Manifest `extensions["sh.kettu"].quotaSource` declaration. */
export interface PluginQuotaSourceDecl {
  id: string
  /** Localized display names, with at least one non-empty locale. */
  title: PluginTexts
  /** Optional localized descriptions. */
  description?: PluginTexts
  /** Optional minimum refresh interval in seconds (clamped by host to `[15, 3600]`). */
  minRefreshSeconds?: number
}

/** Activation trigger string for a declared `quotaSource`. */
export function quotaSourceTrigger(sourceId: string): string {
  return `${PLUGIN_QUOTA_TRIGGER_PREFIX}${sourceId}`
}

/** Globally unique source key for a Tier 2 plugin quota source. */
export function pluginQuotaSourceKey(pluginId: string, sourceId: string): string {
  return `plugin:${pluginId}:${sourceId}`
}

/** Globally unique source key for a Model Provider HTTP quota endpoint. */
export function providerQuotaSourceKey(providerId: string): string {
  return `provider:${providerId}`
}

/** Globally unique normalized card key with source namespace prefix. */
export function buildExternalQuotaCardKey(sourceKey: string, cardId: string): string {
  return `ext:${sourceKey}:${cardId}`
}

export type ExternalQuotaSourceKind = 'plugin' | 'provider'

export type ExternalQuotaSourceState = 'ready' | 'reading' | 'needs_setup' | 'disabled' | 'error'

/** Live host-evaluated metadata and status for one external quota source. */
export interface ExternalQuotaSourceRef {
  sourceKey: string
  kind: ExternalQuotaSourceKind
  /** Short source id (`quotaSource.id` for plugins, `providerId` for model providers). */
  id: string
  pluginId?: string
  providerId?: string
  title: string
  description?: string | null
  state: ExternalQuotaSourceState
  readAt: number | null
  error: string | null
  minRefreshSeconds: number
}

/** Optional route association linking an external quota card to a Kettu Model Provider. */
export interface ExternalQuotaCardRoute {
  providerId?: string | null
  active?: boolean
}

/** One raw external quota card emitted by a plugin `quota.read` hook or HTTP `GET /v1/kettu/quotas`. */
export interface ExternalQuotaCardInput {
  id: string
  title: string
  brand?: string | null
  tier?: string | null
  pooled?: { count: number } | null
  /**
   * Optional SHA-256 hex digest of `kettu:quota-account:v1\0<canonicalBrand>\0<email.toLowerCase()>`
   * for zero-PII N-to-1 deduplication against native accounts and other external sources.
   * Must be omitted for pooled summary cards.
   */
  accountIdentityHash?: string | null
  /**
   * Optional raw account email (e.g. from trusted local/private HTTP gateways). The host hashes
   * it immediately into `accountIdentityHash` and never persists or forwards the raw email.
   */
  accountEmail?: string | null
  limits: PlanLimit[]
  balances?: ProviderBalance[]
  state?: 'ready' | 'stale' | 'error'
  error?: string | null
  observedAt: number
  route?: ExternalQuotaCardRoute | null
}

/** Wire payload returned by both `quota.read` plugin hooks and HTTP `GET /v1/kettu/quotas`. */
export interface ExternalQuotaResponse {
  version: 1
  nextRefreshSeconds?: number
  cards: ExternalQuotaCardInput[]
}

/** Normalized, host-validated external quota card delivered to all clients. */
export interface ExternalQuotaCard {
  /** Namespaced unique key (`ext:plugin:...` or `ext:provider:...`). */
  key: string
  id: string
  sourceKey: string
  sourceKind: ExternalQuotaSourceKind
  sourceTitle: string
  title: string
  brand: string | null
  tier: string | null
  pooled: { count: number } | null
  /** 64-char lowercase SHA-256 hex for N-to-1 deduplication; always null for pooled cards. */
  accountIdentityHash: string | null
  limits: PlanLimit[]
  balances: ProviderBalance[]
  state: 'ready' | 'stale' | 'error'
  error: string | null
  observedAt: number
  route: ExternalQuotaCardRoute | null
}

/** Full external quota snapshot returned by `usage.externalQuotas` on one host. */
export interface ExternalQuotaSnapshot {
  sources: ExternalQuotaSourceRef[]
  cards: ExternalQuotaCard[]
  updatedAt: number
}

/** Parameters for `usage.refreshExternalQuotas`. */
export interface ExternalQuotaRefreshInput {
  sourceKey?: string
  force?: boolean
}

/** Sanitized Model Provider summary exposed to plugins holding `providers.read` (zero secrets). */
export interface PluginProviderSummary {
  id: string
  name: string
  kind: 'preset' | 'custom' | 'local' | 'plugin'
  presetId: string | null
  isLocal: boolean
  endpoints: Partial<Record<'anthropic' | 'chat' | 'responses' | 'gemini', string>>
  models: string[]
}

const BRAND_ALIASES: Readonly<Record<string, string>> = {
  claude: 'claude',
  'claude-code': 'claude',
  anthropic: 'claude',
  codex: 'codex',
  openai: 'codex',
  chatgpt: 'codex',
  antigravity: 'antigravity',
  agy: 'antigravity',
  'agy-cli': 'antigravity',
  gemini: 'gemini',
  'gemini-cli': 'gemini',
  google: 'gemini',
  copilot: 'copilot',
  'github-copilot': 'copilot',
  'copilot-cli': 'copilot',
  deepseek: 'deepseek',
  kimi: 'kimi',
  'kimi-code': 'kimi',
  glm: 'glm',
  zhipu: 'glm',
  grok: 'grok',
  'grok-build': 'grok',
  minimax: 'minimax',
  'minimax-code': 'minimax',
  qwen: 'qwen',
  'qwen-code': 'qwen',
  qoder: 'qoder',
  'qoder-cn': 'qoder-cn',
  cursor: 'cursor',
  'cursor-cli': 'cursor',
}

/** Maps a harness id or vendor brand string to its canonical cross-source brand token. */
export function canonicalQuotaBrand(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (!normalized || normalized.length > EXTERNAL_QUOTA_LIMITS.maxBrandChars) return null
  return BRAND_ALIASES[normalized] ?? normalized
}

const UTF8_ENCODER = new TextEncoder()

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0')
  }
  return out
}

/**
 * Computes the canonical privacy-preserving SHA-256 identity fingerprint for a single subscription
 * account (`sha256("kettu:quota-account:v1\0" + canonicalBrand + "\0" + normalizedEmail)`).
 * Returns null when either brand or email is missing/invalid.
 */
export function quotaAccountIdentityHash(
  brand: string | null | undefined,
  email: string | null | undefined,
): string | null {
  const canonicalBrand = canonicalQuotaBrand(brand)
  if (!canonicalBrand || typeof email !== 'string') return null
  const normalizedEmail = email.trim().toLowerCase()
  if (!normalizedEmail || !normalizedEmail.includes('@') || normalizedEmail.length > 320) {
    return null
  }
  const input = `${QUOTA_ACCOUNT_HASH_PREFIX}${canonicalBrand}\0${normalizedEmail}`
  return bytesToHex(sha256(UTF8_ENCODER.encode(input)))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cleanText(value: unknown, maxChars: number): string | null {
  if (typeof value !== 'string') return null
  // Collapse whitespace and strip ASCII control characters.
  let stripped = ''
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    stripped += code <= 0x1f || code === 0x7f ? ' ' : value[i]
  }
  const cleaned = stripped.replace(/\s+/g, ' ').trim()
  if (!cleaned) return null
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars) : cleaned
}

function clampRefreshSeconds(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const rounded = Math.round(value)
  return Math.min(
    EXTERNAL_QUOTA_LIMITS.maxRefreshSeconds,
    Math.max(EXTERNAL_QUOTA_LIMITS.minRefreshSeconds, rounded),
  )
}

function parsePlanLimit(raw: unknown, fallbackNow: number): PlanLimit | null {
  if (!isRecord(raw)) return null
  const window = cleanText(raw.window, EXTERNAL_QUOTA_LIMITS.maxWindowIdChars)
  if (!window) return null
  const label = cleanText(raw.label, EXTERNAL_QUOTA_LIMITS.maxWindowLabelChars) ?? window

  let usedPercent: number | null = null
  if (raw.usedPercent !== null && raw.usedPercent !== undefined) {
    if (typeof raw.usedPercent !== 'number' || !Number.isFinite(raw.usedPercent)) return null
    usedPercent = Math.round(Math.min(100, Math.max(0, raw.usedPercent)) * 100) / 100
  }

  let resetsAt: number | null = null
  if (raw.resetsAt !== null && raw.resetsAt !== undefined) {
    if (typeof raw.resetsAt !== 'number' || !Number.isFinite(raw.resetsAt) || raw.resetsAt <= 0) {
      return null
    }
    resetsAt = Math.trunc(raw.resetsAt)
  }

  const observedAt =
    typeof raw.observedAt === 'number' && Number.isFinite(raw.observedAt) && raw.observedAt > 0
      ? Math.trunc(raw.observedAt)
      : fallbackNow

  const state: PlanLimit['state'] =
    raw.state === 'ok' || raw.state === 'warning' || raw.state === 'reached'
      ? raw.state
      : usedPercent !== null && usedPercent >= 100
        ? 'reached'
        : usedPercent !== null && usedPercent >= 90
          ? 'warning'
          : 'ok'

  const out: PlanLimit = {
    window,
    label,
    usedPercent,
    resetsAt,
    state,
    observedAt,
  }

  if (raw.amount !== undefined && raw.amount !== null) {
    if (!isRecord(raw.amount)) return null
    const used = raw.amount.used
    const total = raw.amount.total
    const unit = cleanText(raw.amount.unit, EXTERNAL_QUOTA_LIMITS.maxUnitChars)
    if (
      typeof used !== 'number' ||
      !Number.isFinite(used) ||
      used < 0 ||
      typeof total !== 'number' ||
      !Number.isFinite(total) ||
      total < 0 ||
      !unit
    ) {
      return null
    }
    out.amount = { used, total, unit }
  }

  if (Array.isArray(raw.models)) {
    const models = raw.models
      .slice(0, EXTERNAL_QUOTA_LIMITS.maxModelsPerWindow)
      .map((item) => cleanText(item, EXTERNAL_QUOTA_LIMITS.maxModelChars))
      .filter((item): item is string => item !== null)
    if (models.length > 0) out.models = models
  }

  if (raw.extraUsage === true) {
    out.extraUsage = true
  }

  return out
}

function parseProviderBalance(raw: unknown): ProviderBalance | null {
  if (!isRecord(raw)) return null
  const label = cleanText(raw.label, EXTERNAL_QUOTA_LIMITS.maxBalanceLabelChars)
  const currency = cleanText(raw.currency, EXTERNAL_QUOTA_LIMITS.maxCurrencyChars)
  if (!label || !currency) return null
  if (typeof raw.amount !== 'number' || !Number.isFinite(raw.amount)) return null
  return {
    label,
    amount: Number(raw.amount.toFixed(4)),
    currency,
  }
}

export interface ParsedExternalQuotaResponse {
  version: 1
  nextRefreshSeconds?: number
  cards: ExternalQuotaCard[]
}

/**
 * Strictly validates and normalizes an external quota response payload (v1) from either a
 * `quotaSource` plugin hook or a Model Provider HTTP `GET /v1/kettu/quotas` endpoint.
 */
export function parseExternalQuotaResponse(
  raw: unknown,
  opts: {
    sourceKey: string
    sourceKind: ExternalQuotaSourceKind
    sourceTitle: string
    now: number
    defaultProviderId?: string | null
    redactError?: (text: string) => string
  },
): { ok: true; value: ParsedExternalQuotaResponse } | { ok: false; error: string } {
  if (!isRecord(raw)) {
    return { ok: false, error: 'External quota payload must be an object' }
  }
  if (raw.version !== EXTERNAL_QUOTA_SCHEMA_VERSION) {
    return {
      ok: false,
      error: `Unsupported external quota schema version (expected ${EXTERNAL_QUOTA_SCHEMA_VERSION})`,
    }
  }
  if (!Array.isArray(raw.cards)) {
    return { ok: false, error: 'External quota payload must include a cards array' }
  }

  const nextRefreshSeconds = clampRefreshSeconds(raw.nextRefreshSeconds)
  const seenIds = new Set<string>()
  const cards: ExternalQuotaCard[] = []

  for (const rawCard of raw.cards.slice(0, EXTERNAL_QUOTA_LIMITS.maxCardsPerSource)) {
    if (!isRecord(rawCard)) continue
    const id = typeof rawCard.id === 'string' ? rawCard.id.trim() : ''
    if (!id || !EXTERNAL_QUOTA_CARD_ID.test(id) || seenIds.has(id)) continue
    const title = cleanText(rawCard.title, EXTERNAL_QUOTA_LIMITS.maxTitleChars)
    if (!title) continue

    const brand = canonicalQuotaBrand(typeof rawCard.brand === 'string' ? rawCard.brand : null)
    const tier = cleanText(rawCard.tier, EXTERNAL_QUOTA_LIMITS.maxTierChars)

    let pooled: { count: number } | null = null
    if (isRecord(rawCard.pooled)) {
      const count = rawCard.pooled.count
      if (typeof count === 'number' && Number.isInteger(count) && count >= 2 && count <= 10_000) {
        pooled = { count }
      }
    }

    const observedAt =
      typeof rawCard.observedAt === 'number' &&
      Number.isFinite(rawCard.observedAt) &&
      rawCard.observedAt > 0
        ? Math.trunc(rawCard.observedAt)
        : opts.now

    const limits: PlanLimit[] = []
    if (Array.isArray(rawCard.limits)) {
      const seenWindows = new Set<string>()
      for (const rawLimit of rawCard.limits.slice(0, EXTERNAL_QUOTA_LIMITS.maxWindowsPerCard)) {
        const parsed = parsePlanLimit(rawLimit, observedAt)
        if (!parsed || seenWindows.has(parsed.window)) continue
        seenWindows.add(parsed.window)
        limits.push(parsed)
      }
    }

    const balances: ProviderBalance[] = []
    if (Array.isArray(rawCard.balances)) {
      for (const rawBal of rawCard.balances.slice(0, EXTERNAL_QUOTA_LIMITS.maxBalancesPerCard)) {
        const parsed = parseProviderBalance(rawBal)
        if (parsed) balances.push(parsed)
      }
    }

    const state: ExternalQuotaCard['state'] =
      rawCard.state === 'ready' || rawCard.state === 'stale' || rawCard.state === 'error'
        ? rawCard.state
        : 'ready'

    const rawError = cleanText(rawCard.error, EXTERNAL_QUOTA_LIMITS.maxErrorChars)
    const error = rawError ? (opts.redactError ? opts.redactError(rawError) : rawError) : null

    // Cards must have at least one limit, balance, or explicit error state.
    if (limits.length === 0 && balances.length === 0 && state !== 'error') continue

    // Pooled summary cards never carry an individual identity hash.
    let accountIdentityHash: string | null = null
    if (!pooled) {
      if (
        typeof rawCard.accountIdentityHash === 'string' &&
        QUOTA_IDENTITY_HASH_RE.test(rawCard.accountIdentityHash.trim())
      ) {
        accountIdentityHash = rawCard.accountIdentityHash.trim().toLowerCase()
      } else if (typeof rawCard.accountEmail === 'string' && brand) {
        accountIdentityHash = quotaAccountIdentityHash(brand, rawCard.accountEmail)
      }
    }

    let route: ExternalQuotaCardRoute | null = null
    const rawRoute = isRecord(rawCard.route) ? rawCard.route : null
    const explicitProviderId =
      typeof rawRoute?.providerId === 'string' &&
      /^[a-z0-9][a-z0-9_-]{0,63}$/.test(rawRoute.providerId.trim())
        ? rawRoute.providerId.trim()
        : null
    const providerId = opts.defaultProviderId ?? explicitProviderId
    const active = typeof rawRoute?.active === 'boolean' ? rawRoute.active : undefined
    if (providerId || active !== undefined) {
      route = {
        ...(providerId ? { providerId } : {}),
        ...(active !== undefined ? { active } : {}),
      }
    }

    seenIds.add(id)
    cards.push({
      key: buildExternalQuotaCardKey(opts.sourceKey, id),
      id,
      sourceKey: opts.sourceKey,
      sourceKind: opts.sourceKind,
      sourceTitle: opts.sourceTitle,
      title,
      brand,
      tier,
      pooled,
      accountIdentityHash,
      limits,
      balances,
      state,
      error,
      observedAt,
      route,
    })
  }

  return {
    ok: true,
    value: {
      version: EXTERNAL_QUOTA_SCHEMA_VERSION,
      ...(nextRefreshSeconds !== undefined ? { nextRefreshSeconds } : {}),
      cards,
    },
  }
}

/**
 * Applies the per-source sidebar/summary de-noise rule:
 * - Groups external cards by `sourceKey`.
 * - Within each source, if any card is a pooled summary (`pooled !== null`) or explicitly marked
 *   as an active route (`route?.active === true`), only those representative cards participate in
 *   summary/main-ring aggregation, preventing idle standby pools from tripping red alerts.
 * - Otherwise all cards of that source participate.
 */
export function selectDenoisedExternalCards(
  cards: readonly ExternalQuotaCard[],
): ExternalQuotaCard[] {
  const bySource = new Map<string, ExternalQuotaCard[]>()
  for (const card of cards) {
    const bucket = bySource.get(card.sourceKey)
    if (bucket) bucket.push(card)
    else bySource.set(card.sourceKey, [card])
  }
  const selected: ExternalQuotaCard[] = []
  for (const bucket of bySource.values()) {
    const representatives = bucket.filter(
      (card) => card.pooled !== null || card.route?.active === true,
    )
    selected.push(...(representatives.length > 0 ? representatives : bucket))
  }
  return selected
}

/** One contributing source attached to a deduplicated quota card for transparent provenance UI. */
export interface MergedQuotaProvenance {
  kind: 'native' | ExternalQuotaSourceKind
  sourceKey: string
  title: string
  hostId: string | null
  observedAt: number | null
  /** True for the source whose reading won (`latest observedAt`, tie-break `native > provider > plugin`). */
  winner: boolean
}

/** Host-scoped external card input for multi-host global N-to-1 reconciliation. */
export interface HostExternalQuotaCard {
  hostId: string | null
  card: ExternalQuotaCard
}

/** Host-scoped external source input for multi-host global N-to-1 reconciliation. */
export interface HostExternalQuotaSource {
  hostId: string | null
  source: ExternalQuotaSourceRef
}

/** Minimal shape of a native subscription card participating in global N-to-1 deduplication. */
export interface NativeDedupCardInput {
  key: string
  harnessId: string
  name: string
  email: string | null
  /** The vendor's own id for the account, hashed, where its email may have several workspaces. */
  accountId?: string | null
  hostId: string | null
  limits: PlanLimit[]
  balances?: ProviderBalance[]
  readAt: number | null
}

/** Reconciliation overlay attached to a native card when one or more external sources match it. */
export interface NativeCardMergeOverlay {
  /** Winning limits reading (from newest `observedAt`; native wins on tie). */
  limits: PlanLimit[]
  readAt: number | null
  /** Supplemental balances carried over when native reported none. */
  balances: ProviderBalance[]
  /** All contributing sources (native + merged external sources). */
  provenance: MergedQuotaProvenance[]
  /** Provider routes inherited from merged external cards for composer matching. */
  inheritedRoutes: ExternalQuotaCardRoute[]
  /** Count of external cards merged into this native card. */
  mergedExternalCount: number
}

/** One deduplicated external card kept in its owning external source group. */
export interface ReconciledExternalCard {
  hostId: string | null
  card: ExternalQuotaCard
  provenance: MergedQuotaProvenance[]
  inheritedRoutes: ExternalQuotaCardRoute[]
}

/** One external source group after global N-to-1 deduplication. */
export interface ReconciledExternalSourceGroup {
  hostId: string | null
  source: ExternalQuotaSourceRef
  /** Unique cards remaining in this source group (deduplicated accounts removed). */
  cards: ReconciledExternalCard[]
  /** Number of cards from this source that were merged into a native card or higher-priority source. */
  mergedCount: number
  /** True when the source reported cards that were ALL merged elsewhere and no error needs showing. */
  hiddenBecauseAllMerged: boolean
}

export interface ReconciledExternalQuotas {
  /** Native card key -> merge overlay when at least one external source matched the same account. */
  nativeOverlays: Map<string, NativeCardMergeOverlay>
  /** External source groups in display order (including `hiddenBecauseAllMerged` metadata). */
  groups: ReconciledExternalSourceGroup[]
  /** Sources hidden solely because 100% of their accounts were already merged into native/other groups. */
  hiddenMergedSources: ReconciledExternalSourceGroup[]
  /** Total count of external cards absorbed by global N-to-1 deduplication. */
  totalMergedCount: number
}

const SOURCE_PRIORITY: Readonly<Record<'native' | ExternalQuotaSourceKind, number>> = {
  native: 3,
  provider: 2,
  plugin: 1,
}

function isNewerReading(
  candidateAt: number | null,
  candidateKind: 'native' | ExternalQuotaSourceKind,
  currentAt: number | null,
  currentKind: 'native' | ExternalQuotaSourceKind,
): boolean {
  const a = candidateAt ?? -1
  const b = currentAt ?? -1
  if (a !== b) return a > b
  return SOURCE_PRIORITY[candidateKind] > SOURCE_PRIORITY[currentKind]
}

function hostSourceGroupId(hostId: string | null, sourceKey: string): string {
  return `${hostId ?? ''}\0${sourceKey}`
}

/**
 * Global N-to-1 multi-source deduplication engine:
 * - Indexes native subscription cards by `quotaAccountIdentityHash(harnessId, email)`.
 * - Merges matching single-account external cards into the native card (picking the newest full
 *   `limits` reading by `observedAt`, tie-breaking `native > provider > plugin`, inheriting
 *   `route.providerId` for composer matching, and recording full provenance). An email with several
 *   workspaces matches none of them, since an external card names only the email.
 * - Deduplicates matching single-account external cards across multiple external tools/plugins into
 *   one winning card (same recency + priority tie-break), keeping pooled summary cards and
 *   unidentified anonymous cards untouched.
 * - Flags external source groups whose cards were 100% merged elsewhere (`hiddenBecauseAllMerged`)
 *   so the UI can auto-collapse empty groups cleanly.
 */
export function reconcileExternalQuotas(input: {
  nativeCards: readonly NativeDedupCardInput[]
  externalSources: readonly HostExternalQuotaSource[]
  externalCards: readonly HostExternalQuotaCard[]
}): ReconciledExternalQuotas {
  const nativeByHash = new Map<string, NativeDedupCardInput>()
  const ambiguous = new Set<string>()
  for (const native of input.nativeCards) {
    const hash = quotaAccountIdentityHash(native.harnessId, native.email)
    if (!hash) continue
    const first = nativeByHash.get(hash)
    if (!first) nativeByHash.set(hash, native)
    else if (first.accountId && native.accountId && first.accountId !== native.accountId) {
      ambiguous.add(hash)
    }
  }
  for (const hash of ambiguous) nativeByHash.delete(hash)

  const nativeOverlays = new Map<string, NativeCardMergeOverlay>()
  const mergedCountByGroup = new Map<string, number>()
  const totalInputByGroup = new Map<string, number>()

  // Track non-native deduplicated winners by identity hash.
  const externalWinnerByHash = new Map<
    string,
    {
      hostId: string | null
      groupId: string
      card: ExternalQuotaCard
      provenance: MergedQuotaProvenance[]
      inheritedRoutes: ExternalQuotaCardRoute[]
    }
  >()

  // Non-hashable (pooled or anonymous) external cards always stay in their own group.
  const standaloneByGroup = new Map<string, ReconciledExternalCard[]>()

  const bump = (map: Map<string, number>, key: string) => {
    map.set(key, (map.get(key) ?? 0) + 1)
  }

  let totalMergedCount = 0

  for (const entry of input.externalCards) {
    const { hostId, card } = entry
    const groupId = hostSourceGroupId(hostId, card.sourceKey)
    bump(totalInputByGroup, groupId)

    const hash = card.pooled === null ? card.accountIdentityHash : null
    if (hash) {
      const native = nativeByHash.get(hash)
      if (native) {
        totalMergedCount += 1
        bump(mergedCountByGroup, groupId)

        let overlay = nativeOverlays.get(native.key)
        if (!overlay) {
          overlay = {
            limits: native.limits,
            readAt: native.readAt,
            balances: native.balances ? [...native.balances] : [],
            provenance: [
              {
                kind: 'native',
                sourceKey: native.key,
                title: native.name,
                hostId: native.hostId,
                observedAt: native.readAt,
                winner: true,
              },
            ],
            inheritedRoutes: [],
            mergedExternalCount: 0,
          }
          nativeOverlays.set(native.key, overlay)
        }

        overlay.mergedExternalCount += 1
        if (card.route) overlay.inheritedRoutes.push(card.route)
        if (overlay.balances.length === 0 && card.balances.length > 0) {
          overlay.balances = [...card.balances]
        }

        const currentWinner = overlay.provenance.find((p) => p.winner)
        const cardHasLimits = card.state !== 'error' && card.limits.length > 0
        const currentHasLimits = overlay.limits.length > 0
        const wins =
          cardHasLimits &&
          (!currentHasLimits ||
            isNewerReading(
              card.observedAt,
              card.sourceKind,
              overlay.readAt,
              currentWinner?.kind ?? 'native',
            ))

        if (wins) {
          for (const p of overlay.provenance) p.winner = false
          overlay.limits = card.limits
          overlay.readAt = card.observedAt
        }
        overlay.provenance.push({
          kind: card.sourceKind,
          sourceKey: card.sourceKey,
          title: card.sourceTitle,
          hostId,
          observedAt: card.observedAt,
          winner: wins,
        })
        continue
      }

      // Check deduplication across multiple external sources.
      const existing = externalWinnerByHash.get(hash)
      if (existing) {
        totalMergedCount += 1
        const existingWinner = existing.provenance.find((p) => p.winner)
        const cardHasLimits = card.state !== 'error' && card.limits.length > 0
        const existingHasLimits = existing.card.state !== 'error' && existing.card.limits.length > 0
        const wins =
          cardHasLimits &&
          (!existingHasLimits ||
            isNewerReading(
              card.observedAt,
              card.sourceKind,
              existing.card.observedAt,
              existingWinner?.kind ?? existing.card.sourceKind,
            ))

        if (card.route) existing.inheritedRoutes.push(card.route)

        if (wins) {
          // Previous owner's card gets absorbed into the new winner's group.
          bump(mergedCountByGroup, existing.groupId)
          for (const p of existing.provenance) p.winner = false
          existing.provenance.push({
            kind: card.sourceKind,
            sourceKey: card.sourceKey,
            title: card.sourceTitle,
            hostId,
            observedAt: card.observedAt,
            winner: true,
          })
          existing.hostId = hostId
          existing.groupId = groupId
          existing.card =
            card.balances.length === 0 && existing.card.balances.length > 0
              ? { ...card, balances: existing.card.balances }
              : card
        } else {
          bump(mergedCountByGroup, groupId)
          if (existing.card.balances.length === 0 && card.balances.length > 0) {
            existing.card = { ...existing.card, balances: card.balances }
          }
          existing.provenance.push({
            kind: card.sourceKind,
            sourceKey: card.sourceKey,
            title: card.sourceTitle,
            hostId,
            observedAt: card.observedAt,
            winner: false,
          })
        }
        continue
      }

      externalWinnerByHash.set(hash, {
        hostId,
        groupId,
        card,
        provenance: [
          {
            kind: card.sourceKind,
            sourceKey: card.sourceKey,
            title: card.sourceTitle,
            hostId,
            observedAt: card.observedAt,
            winner: true,
          },
        ],
        inheritedRoutes: card.route ? [card.route] : [],
      })
      continue
    }

    const list = standaloneByGroup.get(groupId) ?? []
    list.push({
      hostId,
      card,
      provenance: [
        {
          kind: card.sourceKind,
          sourceKey: card.sourceKey,
          title: card.sourceTitle,
          hostId,
          observedAt: card.observedAt,
          winner: true,
        },
      ],
      inheritedRoutes: card.route ? [card.route] : [],
    })
    standaloneByGroup.set(groupId, list)
  }

  // Group winning external cards back into their owning source groups.
  const cardsByGroup = new Map<string, ReconciledExternalCard[]>()
  for (const [groupId, items] of standaloneByGroup) {
    cardsByGroup.set(groupId, [...items])
  }
  for (const winner of externalWinnerByHash.values()) {
    const list = cardsByGroup.get(winner.groupId) ?? []
    list.push({
      hostId: winner.hostId,
      card: winner.card,
      provenance: winner.provenance,
      inheritedRoutes: winner.inheritedRoutes,
    })
    cardsByGroup.set(winner.groupId, list)
  }

  // Build ordered source groups, preserving registered source order and adding any orphan groups.
  const groups: ReconciledExternalSourceGroup[] = []
  const seenGroups = new Set<string>()

  for (const { hostId, source } of input.externalSources) {
    const groupId = hostSourceGroupId(hostId, source.sourceKey)
    if (seenGroups.has(groupId)) continue
    seenGroups.add(groupId)
    const cards = cardsByGroup.get(groupId) ?? []
    const mergedCount = mergedCountByGroup.get(groupId) ?? 0
    const totalInput = totalInputByGroup.get(groupId) ?? 0
    const hiddenBecauseAllMerged =
      cards.length === 0 && mergedCount > 0 && mergedCount >= totalInput && source.state !== 'error'
    groups.push({
      hostId,
      source,
      cards,
      mergedCount,
      hiddenBecauseAllMerged,
    })
  }

  for (const [groupId, cards] of cardsByGroup) {
    if (seenGroups.has(groupId) || cards.length === 0) continue
    const first = cards[0]!
    groups.push({
      hostId: first.hostId,
      source: {
        sourceKey: first.card.sourceKey,
        kind: first.card.sourceKind,
        id: first.card.sourceKey,
        title: first.card.sourceTitle,
        state: first.card.state === 'error' ? 'error' : 'ready',
        readAt: first.card.observedAt,
        error: first.card.error,
        minRefreshSeconds: EXTERNAL_QUOTA_LIMITS.defaultRefreshSeconds,
      },
      cards,
      mergedCount: mergedCountByGroup.get(groupId) ?? 0,
      hiddenBecauseAllMerged: false,
    })
  }

  const hiddenMergedSources = groups.filter((group) => group.hiddenBecauseAllMerged)
  return {
    nativeOverlays,
    groups,
    hiddenMergedSources,
    totalMergedCount,
  }
}

/** Candidate card evaluated for deterministic provider-route quota matching. */
export interface ComposerQuotaCandidate {
  key: string
  sourceTitle: string
  pooled: boolean
  limits: readonly PlanLimit[]
  routes: readonly ExternalQuotaCardRoute[]
  /** True when the candidate carries balance wallets (used by surfaces that display balance-only cards). */
  hasBalances?: boolean
}

export interface SelectedComposerQuotaCandidate {
  cardKey: string
  sourceTitle: string
  applicable: PlanLimit[]
}

export interface ComposerExternalLimitMatch {
  cardKey: string
  sourceTitle: string
  holding: { limit: PlanLimit; reached: boolean }
}

/**
 * Deterministically selects the external quota candidate bound to a Kettu Model Provider
 * (`providerId`):
 * 1. Considers only cards explicitly bound to `providerId` (including merged native cards that
 *    inherited a matching external route).
 * 2. Keeps cards with at least one applicable window via `limitsForModel(limits, model)`, or
 *    balance-only cards (`limits.length === 0 && hasBalances`) when `allowBalanceOnly` is true.
 * 3. Prefers a unique non-pooled card with `route.active === true`.
 * 4. Otherwise succeeds only when there is a unique applicable card (single or pooled, preferring a
 *    unique active pooled card then a unique pooled summary card when individual cards are
 *    ambiguous).
 * 5. Returns `null` on ambiguity rather than guessing among multiple active/unmarked accounts.
 */
export function selectComposerQuotaCandidate(input: {
  providerId: string
  model: ConfigOption | undefined
  candidates: readonly ComposerQuotaCandidate[]
  allowBalanceOnly?: boolean
}): SelectedComposerQuotaCandidate | null {
  const matched: {
    candidate: ComposerQuotaCandidate
    active: boolean
    applicable: PlanLimit[]
  }[] = []

  for (const candidate of input.candidates) {
    const providerRoutes = candidate.routes.filter((r) => r.providerId === input.providerId)
    if (providerRoutes.length === 0) continue
    const applicable = limitsForModel(candidate.limits, input.model)
    const balanceOnly =
      input.allowBalanceOnly === true &&
      candidate.limits.length === 0 &&
      candidate.hasBalances === true
    if (applicable.length === 0 && !balanceOnly) continue
    matched.push({
      candidate,
      active: providerRoutes.some((r) => r.active === true),
      applicable,
    })
  }

  if (matched.length === 0) return null

  const activeNonPooled = matched.filter((m) => m.active && !m.candidate.pooled)
  const activePooled = matched.filter((m) => m.active && m.candidate.pooled)
  const pooled = matched.filter((m) => m.candidate.pooled)

  let chosen: (typeof matched)[number] | null
  if (activeNonPooled.length === 1) {
    chosen = activeNonPooled[0]!
  } else if (activeNonPooled.length > 1) {
    // Multiple active individual cards -> ambiguous; fall back only if a unique pooled card exists.
    chosen = activePooled.length === 1 ? activePooled[0]! : pooled.length === 1 ? pooled[0]! : null
  } else if (matched.length === 1) {
    chosen = matched[0]!
  } else if (activePooled.length === 1) {
    chosen = activePooled[0]!
  } else {
    // Multiple non-active cards -> prefer a unique pooled summary card, else do not guess.
    chosen = pooled.length === 1 ? pooled[0]! : null
  }

  if (!chosen) return null

  return {
    cardKey: chosen.candidate.key,
    sourceTitle: chosen.candidate.sourceTitle,
    applicable: chosen.applicable,
  }
}

/** Minimal sidebar ring card descriptor evaluated for provider-route matching. */
export interface PlanRingRouteCard {
  key: string
  hostId: string | null
  hostIds: readonly (string | null)[]
  name: string
  externalSourceTitle?: string | null
  externalPooled?: boolean
  externalRoutes?: readonly ExternalQuotaCardRoute[]
  limits: readonly PlanLimit[]
  hasBalances: boolean
  hasDisplay: boolean
}

/**
 * Resolves the card key in the sidebar main ring matching a custom Model Provider (`providerId`)
 * on `hostId`, using the same strict route and ambiguity rules as composer external quota matching.
 */
export function selectPlanRingExternalCardKey(input: {
  cards: readonly PlanRingRouteCard[]
  hostId: string | null
  providerId: string
  model: ConfigOption | undefined
}): string | null {
  const candidates: ComposerQuotaCandidate[] = []
  for (const card of input.cards) {
    if (!card.hasDisplay) continue
    if (!card.externalRoutes || card.externalRoutes.length === 0) continue
    if (card.hostId !== input.hostId && !card.hostIds.includes(input.hostId)) continue
    candidates.push({
      key: card.key,
      sourceTitle: card.externalSourceTitle ?? card.name,
      pooled: card.externalPooled === true,
      limits: card.limits,
      routes: card.externalRoutes,
      hasBalances: card.hasBalances,
    })
  }
  const selected = selectComposerQuotaCandidate({
    providerId: input.providerId,
    model: input.model,
    candidates,
    allowBalanceOnly: true,
  })
  return selected?.cardKey ?? null
}

/**
 * Deterministic composer limit matching for a session using a Kettu Model Provider (`providerId`),
 * returning the holding (near or reached) window when one is currently throttling the session.
 */
export function matchComposerExternalLimit(input: {
  providerId: string
  model: ConfigOption | undefined
  candidates: readonly ComposerQuotaCandidate[]
  now: number
}): ComposerExternalLimitMatch | null {
  const selected = selectComposerQuotaCandidate(input)
  if (!selected) return null
  const holding = holdingLimit(selected.applicable, input.model, input.now)
  if (!holding) return null

  return {
    cardKey: selected.cardKey,
    sourceTitle: selected.sourceTitle,
    holding,
  }
}
