// Model provider contracts shared across main, agent host, daemon, preload, and clients.
// Secrets never travel in these views; clients only receive masked key state.

import type { AgentId, HarnessId } from './agents'

export type ProviderProtocol = 'anthropic' | 'chat' | 'responses' | 'gemini'

export const PROVIDER_PROTOCOLS: readonly ProviderProtocol[] = [
  'anthropic',
  'chat',
  'responses',
  'gemini',
]

/**
 * Base URL per protocol (up to the API version segment, e.g. `/v1`, `/anthropic` or `/v1beta`).
 * Gemini endpoints always take the key in `x-goog-api-key`; `authKind` applies to the others.
 */
export type ProviderEndpoints = Partial<Record<ProviderProtocol, string>>

export type ProviderAuthKind = 'bearer' | 'x-api-key' | 'none'

export type ProviderPresetCategory = 'partner' | 'official' | 'coding_plan' | 'aggregator' | 'local'

export type ProviderCatalogGroup = 'partner' | 'common' | 'coding_plan' | 'more' | 'local'

export type ProviderKind = 'preset' | 'custom' | 'local' | 'plugin'

export const MODEL_REASONING_LEVELS = [
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
] as const

export type ModelReasoningLevel = (typeof MODEL_REASONING_LEVELS)[number]

/** Price per million tokens in the provider's own currency without conversion. */
export interface ModelPrice {
  /** ISO 4217 currency code, e.g. `CNY` or `USD`. */
  currency: string
  /** Input tokens (excluding cache) per 1M tokens. */
  input: number
  /** Output tokens per 1M tokens. */
  output: number
  /** Cache read tokens per 1M tokens when priced separately. */
  cacheRead?: number
  /** Cache write tokens per 1M tokens when priced separately. */
  cacheWrite?: number
}

/**
 * What the company that makes a model says about it. The provider's own prices and limits may
 * differ, so it is only shown, as a reference: nothing is counted or launched with it.
 */
export interface ModelMakerFacts {
  /** The maker's list price. */
  price?: ModelPrice
  maxOutputTokens?: number
  reasoning?: boolean
  reasoningLevels?: readonly ModelReasoningLevel[]
  /** Whether the model reads images. */
  images?: boolean
}

export type ProviderModelSource = 'preset' | 'synced' | 'custom'

/** What the user can edit of a model, apart from its tick. */
export type ModelEditField = 'name' | 'contextWindow' | 'price' | 'reasoning'

/**
 * True for a field the user set and false for one the user gave back to the provider. A field of a
 * model that an earlier version marked as a whole is `maybe` edited, and so keeps its value, until
 * a listing or a preset tells whether it is the provider's own.
 */
export type ModelEdits = Partial<Record<ModelEditField, boolean | 'maybe'>>

export interface ProviderModel {
  /** Upstream model id without any `<provider>/` prefix. */
  id: string
  /** Optional display label; falls back to `id`. */
  name?: string
  /** Context window in tokens, or null when unknown. */
  contextWindow: number | null
  /** True when `contextWindow` comes from public model data, not from the provider or the user. */
  contextFilled?: boolean
  /** Codex runs the model with a window of its own instead. Sent by the host and never stored. */
  codexKeepsWindow?: true
  /** Maximum output tokens when known. */
  maxOutputTokens?: number | null
  /** Whether this model supports reasoning / extended thinking. */
  reasoning?: boolean
  /** Supported reasoning effort levels in ascending order when tunable. */
  reasoningLevels?: readonly ModelReasoningLevel[]
  /** Protocols this model supports; inherits the provider's endpoints when omitted. */
  protocols?: readonly ProviderProtocol[]
  /** Price per million tokens in the provider's currency, or null when unpriced. */
  price: ModelPrice | null
  /** True when the user took the price out, so no listing or preset fills it in again. */
  priceCleared?: boolean
  /** Whether this model is shown in session model menus. */
  enabled: boolean
  /** Highlighted during preset setup. */
  recommended?: boolean
  source: ProviderModelSource
  /** Flagged when a `/v1/models` sync newly discovered this model. */
  isNew?: boolean
  /** When `isNew` was set, in ms since the epoch; a model stops being new after a week. */
  newSince?: number
  /** Flagged when a `/v1/models` sync no longer sees this model upstream. */
  missingUpstream?: boolean
  /** When a sync first missed this model, in ms since the epoch. */
  missingSince?: number
  /** The user changed the model: some of its fields, as `edits` tells, or its tick. */
  userModified?: boolean
  /** Set by the host on a `userModified` model whose tick is all the user is known to have changed. */
  onlyTicked?: boolean
  /** The fields the user edited, kept by the host. Read it through `modelEdits`. */
  edits?: ModelEdits
  /** Sent by the host from public model data and never stored; absent for a model it does not know. */
  makerFacts?: ModelMakerFacts
  /** What the provider last said about the edited fields, kept by the host. */
  reported?: Partial<
    Pick<ProviderModel, 'name' | 'contextWindow' | 'price' | 'reasoning' | 'reasoningLevels'>
  >
}

/** Public key state sent to clients; never contains the secret. */
export interface ProviderKeySummary {
  set: boolean
  /** Last 4 characters of the stored key for display, or null when unset or too short. */
  last4: string | null
  /** True when kept in an unencrypted owner-only file (such as on the daemon). */
  plainText?: boolean
  /**
   * True while the key, or a header that holds one, was entered for another address: it is not used
   * until the user confirms it for this one or enters it again.
   */
  unconfirmed?: boolean
}

export interface ProviderBalancePart {
  kind: 'topped_up' | 'granted' | 'credit' | 'remaining' | 'other'
  label?: string
  amount: number
  currency: string
}

export type ProviderBalanceScope = 'account' | 'key'

export interface ProviderBalance {
  total: number | null
  currency: string
  /** True when the upstream reports unlimited quota for this API key. */
  unlimited?: boolean
  /**
   * Whether the reading reflects the upstream account balance (`account`) or the API key's
   * quota limit (`key`, e.g. New-API / One-API token quota or Sub2API key usage).
   */
  scope?: ProviderBalanceScope
  parts?: readonly ProviderBalancePart[]
  /** When the amount was read. */
  fetchedAt: number
  /** Why the last read failed. An amount beside it is the last one read, at `fetchedAt`. */
  error: string | null
}

export interface ProviderBalanceSpec {
  /** Built-in balance reader id (`auto`, `deepseek`, `openrouter`, `siliconflow`, `moonshot`, `sub2api`, `new-api`, `custom`). */
  reader: string
  /** Optional balance endpoint override (required for `custom`). */
  url?: string
  /** Dot-separated JSON field path for `custom` reader (e.g. `data.balance` or `items.0.remaining`). */
  jsonPath?: string
  /** Optional ISO 4217 currency override (e.g. `USD`, `CNY`). */
  currency?: string
  /** Optional positive divisor for raw numeric balance values (e.g. `100` for cents, `500000` for quota points). */
  scale?: number
}

/** Mode for querying structured multi-window quotas via Kettu's open HTTP quota protocol (v1). */
export type ProviderQuotaMode = 'off' | 'auto' | 'kettu-v1'

export interface ProviderQuotaSpec {
  /** `'off'` disables quota polling; `'auto'` derives `<origin>/v1/kettu/quotas`; `'kettu-v1'` uses `url`. */
  mode: ProviderQuotaMode
  /** Optional read-only GET endpoint URL (required when `mode === 'kettu-v1'`). */
  url?: string
}

export interface ProviderQuotaProbeResult {
  ok: boolean
  url: string | null
  cardCount: number
  windowCount: number
  latencyMs: number | null
  error?: string | null
}

export type ProviderConnectionState =
  'unknown' | 'connected' | 'unreachable' | 'auth_error' | 'error'

export type ProviderErrorKind =
  | 'auth_invalid'
  | 'auth_forbidden'
  | 'region_blocked' // the server refuses where the request comes from, whatever the key
  | 'insufficient_balance'
  | 'rate_limited'
  | 'invalid_address'
  | 'timeout'
  | 'not_running'
  | 'error'

export type ProviderProtocolProbeStatus = 'ok' | 'error' | 'skipped' | 'unsupported'

export interface ProviderProtocolTestResult {
  protocol: ProviderProtocol
  status: ProviderProtocolProbeStatus
  /** Resolved endpoint URL for this protocol, or null when unsupported. */
  url: string | null
  latencyMs: number | null
  httpStatus?: number | null
  error?: string | null
  errorKind?: ProviderErrorKind | null
}

export interface ProviderStatus {
  state: ProviderConnectionState
  checkedAt: number | null
  latencyMs: number | null
  error: string | null
  errorKind?: ProviderErrorKind | null
  httpStatus?: number | null
  protocols?: Partial<Record<ProviderProtocol, ProviderProtocolTestResult>>
}

/**
 * What happens with models the provider adds later: all of them go into the menu, only the ones of
 * a series that is already in it, or none.
 */
export type ProviderNewModels = 'all' | 'series' | 'none'

export const PROVIDER_NEW_MODELS: readonly ProviderNewModels[] = ['all', 'series', 'none']

export interface ProviderBudget {
  monthlyAmount: number
  currency: string
}

export interface ProviderPresetModel {
  id: string
  name?: string
  contextWindow: number | null
  maxOutputTokens?: number | null
  reasoning?: boolean
  reasoningLevels?: readonly ModelReasoningLevel[]
  protocols?: readonly ProviderProtocol[]
  price: ModelPrice | null
  recommended?: boolean
}

export interface ProviderPresetRoute {
  id: string
  name: string
  /** Optional localized route label (for example Simplified Chinese). */
  zhName?: string
  endpoints: ProviderEndpoints
}

/** A figure of a partner's strip, such as "97%" above "Uptime". */
export interface ProviderPresetBannerFact {
  value: string
  label: string
  zhLabel?: string
}

/** The strip across the partner cards that a partner can have in place of a card of its own. */
export interface ProviderPresetBanner {
  text: string
  zhText?: string
  /** A second, quieter line. */
  note?: string
  zhNote?: string
  /** What the ticket at the end says, for example a discount. */
  offer?: string
  zhOffer?: string
  facts?: readonly ProviderPresetBannerFact[]
}

export interface ProviderPreset {
  id: string
  name: string
  /** Optional localized display name (for example Simplified Chinese). */
  zhName?: string
  icon: string
  /** Optional inline static vector SVG icon carried by signed remote manifests for hot-added presets. */
  iconSvg?: string
  category: ProviderPresetCategory
  /** Display section in the add-provider catalog. */
  catalogGroup?: ProviderCatalogGroup
  /** Short corner badge shown beside the name on partner cards (for example promo credit or feature). */
  badge?: string
  zhBadge?: string
  /** Short one-line description (shown on partner cards or catalog hints). */
  description?: string
  zhDescription?: string
  /** Shown in place of the partner card; the card's own fields stay for clients that do not know it. */
  banner?: ProviderPresetBanner
  /** Optional tooltip hint explaining the preset's API domain (shown beside the address). */
  endpointHint?: string
  zhEndpointHint?: string
  currency?: string
  /** Console or API key creation page hint for onboarding. */
  keyUrl?: string
  /** Friendly console name for "Create at <consoleName>" links. */
  consoleName?: string
  zhConsoleName?: string
  /** Billing or balance dashboard URL when the provider has no balance API. */
  dashboardUrl?: string
  /** True when the provider does not offer a programmatic balance endpoint. */
  noBalanceApi?: boolean
  isCodingPlan?: boolean
  /** Searchable model families / keywords served by this provider. */
  modelKeywords?: readonly string[]
  /** Approximate counts by model keyword (for catalog model-search results). */
  servedModelCounts?: Record<string, number>
  endpoints: ProviderEndpoints
  /** Optional signed endpoint routes (such as regional acceleration lines) selectable in the UI. */
  routes?: readonly ProviderPresetRoute[]
  authKind: ProviderAuthKind
  headers?: Record<string, string>
  balance?: ProviderBalanceSpec | null
  models: readonly ProviderPresetModel[]
}

export interface ProviderPresetManifest {
  sequence: number
  updatedAt: string
  pricesAsOf: string
  presets: readonly ProviderPreset[]
}

export interface ProviderPresetsState {
  sequence: number
  updatedAt: string
  pricesAsOf: string
  source: 'bundled' | 'cached'
  presets: readonly ProviderPreset[]
}

/** A configured model provider on one host, safe to expose to clients. */
export interface ModelProvider {
  id: string
  name: string
  icon: string
  kind: ProviderKind
  presetId: string | null
  /** Optional selected route id from `preset.routes` when configured from a multi-route preset. */
  routeId?: string | null
  /** True when the user set addresses of their own, which preset updates leave alone. */
  endpointsModified?: boolean
  followPresetUpdates: boolean
  /** True when endpoints target loopback (`127.0.0.1`, `localhost`, `[::1]`). */
  isLocal: boolean
  endpoints: ProviderEndpoints
  authKind: ProviderAuthKind
  /** 非敏感静态自定义请求头，直连上游或测试连通性时一并发送。 */
  headers: Record<string, string>
  key: ProviderKeySummary
  currency: string | null
  balanceSpec: ProviderBalanceSpec | null
  balance: ProviderBalance | null
  quotaSpec?: ProviderQuotaSpec | null
  budget: ProviderBudget | null
  status: ProviderStatus
  models: readonly ProviderModel[]
  /**
   * True once the user has ticked or unticked a model, so that ticking none means none. Absent on
   * a provider nobody picked from, whose unticked models are still offered.
   */
  modelsPicked?: boolean
  /** Switched off by the user: no menu and nothing automatic offers its models. */
  disabled?: boolean
  /** The user's choice for models added later; absent while the catalog's size decides. */
  newModels?: ProviderNewModels
  /** When the provider last answered with its models, in ms since the epoch. */
  modelsCheckedAt?: number | null
  createdAt: number
  updatedAt: number
}

/** The part of a provider that says which of its models are offered. */
export type ProviderModelSelection = Pick<ModelProvider, 'models' | 'modelsPicked' | 'disabled'>

/** Whether the provider offers no model: it is switched off, or the user unticked all of them. */
export function providerModelsCleared(provider: Partial<ProviderModelSelection>): boolean {
  if (provider.disabled === true) return true
  const models = provider.models ?? []
  return provider.modelsPicked === true && models.length > 0 && !models.some((m) => m.enabled)
}

/** Whether a model is unavailable because upstream stopped listing it; manually added models never are. */
export function isModelMissingUpstream(
  model: Pick<ProviderModel, 'missingUpstream'> & { source?: ProviderModelSource },
): boolean {
  return model.missingUpstream === true && model.source !== 'custom'
}

/**
 * The models a provider offers in menus and automatic picks: the ticked ones, or all of them while
 * the user has not picked any, since a large catalog arrives unticked.
 */
export function offeredProviderModels(provider: ProviderModelSelection): ProviderModel[] {
  if (provider.disabled === true) return []
  const available = provider.models.filter((m) => !isModelMissingUpstream(m))
  const enabled = available.filter((m) => m.enabled)
  return enabled.length > 0 || provider.modelsPicked === true ? enabled : available
}

/** The model a provider starts with when none is named, or '' when it offers none. */
export function defaultProviderModelId(provider: ProviderModelSelection): string {
  if (providerModelsCleared(provider)) return ''
  const model =
    offeredProviderModels(provider)[0] ??
    provider.models.find((m) => m.enabled) ??
    provider.models[0]
  return model?.id ?? ''
}

/** Replaces a provider's models, noting a pick when a model it already had is ticked or unticked. */
export function withProviderModels<T extends ProviderModelSelection>(
  provider: T,
  models: readonly ProviderModel[],
): T {
  const before = new Map(provider.models.map((m) => [m.id, m.enabled]))
  const picked = models.some((m) => before.has(m.id) && before.get(m.id) !== m.enabled)
  return { ...provider, models: [...models], ...(picked ? { modelsPicked: true } : {}) }
}

/** An endpoint as a key remembers it: without sign-in data, query, or a trailing slash. */
export function providerKeyAddress(url: string): string {
  try {
    const parsed = new URL(url.trim())
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, '')
  } catch {
    return url
      .trim()
      .replace(/[?#].*$/, '')
      .replace(/\/+$/, '')
  }
}

/** The addresses of `endpoints` as a key entered for them remembers them. */
export function providerKeyAddresses(endpoints: ProviderEndpoints): string[] {
  const urls = Object.values(endpoints).filter(
    (url) => typeof url === 'string' && url.trim() !== '',
  )
  return [...new Set(urls.map(providerKeyAddress))].sort()
}

export interface ProviderCreateInput {
  /** Optional explicit slug id; generated from presetId or name when omitted. */
  id?: string
  name: string
  icon?: string
  presetId?: string | null
  routeId?: string | null
  followPresetUpdates?: boolean
  endpoints: ProviderEndpoints
  authKind?: ProviderAuthKind
  headers?: Record<string, string>
  /** Stored encrypted by the host; optional for local gateways. */
  apiKey?: string | null
  currency?: string | null
  balanceSpec?: ProviderBalanceSpec | null
  quotaSpec?: ProviderQuotaSpec | null
  budget?: ProviderBudget | null
  models?: readonly ProviderModel[]
  /** The user ticked or unticked a model while adding it (see `ModelProvider.modelsPicked`). */
  modelsPicked?: boolean
  newModels?: ProviderNewModels
}

export interface ProviderUpdatePatch {
  name?: string
  icon?: string
  routeId?: string | null
  followPresetUpdates?: boolean
  endpoints?: ProviderEndpoints
  authKind?: ProviderAuthKind
  headers?: Record<string, string>
  currency?: string | null
  balanceSpec?: ProviderBalanceSpec | null
  quotaSpec?: ProviderQuotaSpec | null
  budget?: ProviderBudget | null
  models?: readonly ProviderModel[]
  /** Those of `models` that are new: refused when the provider has one with the same id by now. */
  addedModelIds?: readonly string[]
  disabled?: boolean
  /** Null goes back to what suits the catalog's size. */
  newModels?: ProviderNewModels | null
}

export type ProviderProbeMode = 'models' | 'minimal_request'

export interface ProviderTestInput {
  /** Test an already configured provider (using its stored key unless `apiKey` overrides it). */
  providerId?: string
  /** Optional preset id so balance lookup works before saving. */
  presetId?: string | null
  /** Single base address for automatic 3-protocol detection (custom providers). */
  baseUrl?: string
  endpoints?: ProviderEndpoints
  authKind?: ProviderAuthKind
  headers?: Record<string, string>
  apiKey?: string | null
  balanceSpec?: ProviderBalanceSpec | null
  quotaSpec?: ProviderQuotaSpec | null
  /** Optional model id for `minimal_request` probes. */
  modelId?: string
  probeMode?: ProviderProbeMode
}

export interface ProviderDiscoveredModel {
  id: string
  name?: string
  contextWindow: number | null
  /** True when `contextWindow` comes from public model data, not from the provider. */
  contextFilled?: boolean
  maxOutputTokens?: number | null
  reasoning?: boolean
  reasoningLevels?: readonly ModelReasoningLevel[]
  protocols?: readonly ProviderProtocol[]
  /** What the provider charges, when its listing says so. */
  price?: ModelPrice
  makerFacts?: ModelMakerFacts
}

export type ProviderTestOutcome =
  'ok' | 'no_models_endpoint' | 'auth_error' | 'unreachable' | 'error'

export interface ProviderTestResult {
  outcome: ProviderTestOutcome
  isLocal: boolean
  latencyMs: number | null
  models: readonly ProviderDiscoveredModel[]
  /**
   * True when every configured models endpoint either returned a listing or explicitly has no
   * models endpoint, so absence from `models` reflects upstream removal. False on partial
   * discovery (when at least one distinct models URL failed or was skipped) or when no models
   * endpoint succeeded.
   */
  modelsComplete?: boolean
  message: string | null
  httpStatus?: number | null
  errorKind?: ProviderErrorKind | null
  protocols?: Partial<Record<ProviderProtocol, ProviderProtocolTestResult>>
  detectedEndpoints?: ProviderEndpoints
  balance?: ProviderBalance | null
  /** Populated when automatic balance probing detects a supported gateway reader (e.g. `sub2api`, `new-api`). */
  detectedBalanceSpec?: ProviderBalanceSpec | null
  /** Populated when `quotaSpec` is explicitly configured during connection testing. */
  quotaProbe?: ProviderQuotaProbeResult | null
}

export interface ProviderSyncModelsResult {
  providerId: string
  upstreamCount: number
  added: readonly ProviderDiscoveredModel[]
  missing: readonly string[]
  unchanged: readonly string[]
  /** False when at least one distinct models endpoint failed, so absent models were not marked missing. */
  modelsComplete?: boolean
}

export interface ProviderSyncApplyInput {
  providerId: string
  add?: readonly ProviderModel[]
  remove?: readonly string[]
}

export interface ProviderRefreshBalancesInput {
  /** The providers whose balance is about to be shown or was just spent from; omit for all. */
  providerIds?: readonly string[]
}

export interface ProviderRefreshModelsInput {
  /** Specific provider ids to refresh; omit to refresh all configured providers. */
  providerIds?: readonly string[]
  /** Bypass freshness cooldown and query upstream `/v1/models` immediately. */
  force?: boolean
}

export interface ProviderRefreshModelsResult {
  updatedIds: readonly string[]
  /** The providers that did not answer with their models; absent from an older host. */
  failedIds?: readonly string[]
}

/** 从智能体配置文件中只读发现的第三方服务商或本地反代脱敏视图（不含明文密钥）。 */
export interface DiscoveredConfigProvider {
  /** 智能体作用域内稳定的发现项标识，用于导入操作。 */
  id: string
  agentId: AgentId
  harnessId: HarnessId
  /** 主机上该配置文件的绝对路径。 */
  sourceFile: string
  /** 供界面文案展示的短文件名（如 settings.json、config.toml）。 */
  sourceFileName: string
  protocol: ProviderProtocol
  baseUrl: string
  /** 供提示展示的域名与路径摘要（如 open.bigmodel.cn/api/anthropic）。 */
  hostLabel: string
  /** 记录地址的环境变量或配置键名（如 ANTHROPIC_BASE_URL）。 */
  endpointField: string
  /** 记录密钥或令牌的环境变量或配置键名（如有）。 */
  keyField?: string | null
  /** 根据配置字段推断出的上游鉴权方式（绝不因本机地址强行清零）。 */
  authKind: ProviderAuthKind
  keyFound: boolean
  /** 密钥末四位脱敏展示（长度不足或未设置时为 null）。 */
  keyLast4?: string | null
  /** 若配置文件中声明了额外自定义请求头，原样携带（仅展示键/非敏感值）。 */
  headers?: Record<string, string>
  /** 当 baseUrl 指向本机环回地址（127.0.0.1 / localhost / ::1）时为 true。 */
  isLocal: boolean
  model?: string | null
  modelField?: string | null
  fastModel?: string | null
  subagentModel?: string | null
  contextWindow?: number | null
  /** 在智能体配置表中的原始键名（如 Codex 的 `[model_providers.<key>]`）。 */
  configKey?: string | null
  /** 按地址匹配到的预设服务商 ID 与名称（如有）。 */
  matchedPresetId?: string | null
  matchedPresetName?: string | null
  /** 若 Kettu 服务商库中已存在同地址条目，对应的服务商 ID 与名称。 */
  matchedProviderId?: string | null
  matchedProviderName?: string | null
  /** Multi-model IDs extracted from a grouped external config entry (such as Droid customModels). */
  modelIds?: readonly string[]
}

export interface ProviderDiscoverInput {
  /** 指定时仅扫描该智能体的配置目录；省略时扫描全部支持模型服务商的智能体。 */
  agentId?: AgentId
}

export interface ProviderImportInput {
  agentId: AgentId
  discoveredId: string
  name: string
  /** 导入后是否同时绑定到该智能体（默认 true）。 */
  bindAgent?: boolean
}

export interface ProviderImportResult {
  provider: ModelProvider
  agentId: AgentId
}

export interface ProvidersApi {
  list(): Promise<ModelProvider[]>
  get(providerId: string): Promise<ModelProvider | null>
  presets(options?: { refresh?: boolean }): Promise<ProviderPresetsState>
  create(input: ProviderCreateInput): Promise<ModelProvider>
  update(providerId: string, patch: ProviderUpdatePatch): Promise<ModelProvider>
  setKey(providerId: string, apiKey: string): Promise<ModelProvider>
  /** Uses the saved key with the addresses the user was shown. */
  confirmKey(providerId: string, endpoints: ProviderEndpoints): Promise<ModelProvider>
  clearKey(providerId: string): Promise<ModelProvider>
  remove(providerId: string): Promise<void>
  test(input: ProviderTestInput): Promise<ProviderTestResult>
  refreshBalance(providerId: string): Promise<ProviderBalance | null>
  syncModels(providerId: string): Promise<ProviderSyncModelsResult>
  applyModelSync(input: ProviderSyncApplyInput): Promise<ModelProvider>
  refreshModels(input?: ProviderRefreshModelsInput): Promise<ProviderRefreshModelsResult>
  discover(input?: ProviderDiscoverInput): Promise<DiscoveredConfigProvider[]>
  import(input: ProviderImportInput): Promise<ProviderImportResult>
  onChanged(listener: () => void): () => void
}

export const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
export const PROVIDER_MAX_COUNT = 128
export const PROVIDER_MAX_MODELS = 500
export const PROVIDER_MAX_HEADERS = 32
export const PROVIDER_MAX_NAME_CHARS = 128
export const PROVIDER_MAX_MODEL_ID_CHARS = 256
export const PROVIDER_MAX_URL_CHARS = 2048
export const PROVIDER_MAX_KEY_BYTES = 8192
export const PROVIDER_MAX_HEADER_NAME_CHARS = 128
export const PROVIDER_MAX_HEADER_VALUE_CHARS = 4096
export const PROVIDER_MIN_MASKED_KEY_LEN = 8
export const PROVIDER_MAX_BALANCE_JSON_PATH_CHARS = 128
export const PROVIDER_MAX_BALANCE_JSON_PATH_DEPTH = 16
export const PROVIDER_MAX_BALANCE_SCALE = 1e12

export type CustomBalanceReaderId = 'auto' | 'sub2api' | 'new-api' | 'custom'

export const CUSTOM_BALANCE_READERS: readonly CustomBalanceReaderId[] = [
  'auto',
  'sub2api',
  'new-api',
  'custom',
]

const BALANCE_JSON_PATH_SEGMENT_RE = /^[A-Za-z0-9_$-]+$/
const BALANCE_JSON_PATH_FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor'])

/**
 * Validates and splits a dot-separated JSON field path for custom balance readers.
 * Rejects prototype keys, empty segments, and excessive depth.
 */
export function parseBalanceJsonPath(raw: string): string[] | null {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > PROVIDER_MAX_BALANCE_JSON_PATH_CHARS) return null
  const segments = trimmed.split('.')
  if (segments.length === 0 || segments.length > PROVIDER_MAX_BALANCE_JSON_PATH_DEPTH) return null
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      BALANCE_JSON_PATH_FORBIDDEN.has(segment) ||
      !BALANCE_JSON_PATH_SEGMENT_RE.test(segment)
    ) {
      return null
    }
  }
  return segments
}

const BALANCE_BASE_SUFFIX_RE =
  /\/(?:v\d+(?:beta\d*)?(?:\/(?:openai|messages|chat\/completions|responses|models))?|anthropic|openai|messages|chat\/completions|responses|models)$/i

/**
 * Extracts a clean origin + optional subpath prefix for deriving gateway balance endpoints
 * (e.g. `https://relay.example.com/v1` -> `https://relay.example.com`).
 */
export function deriveProviderOriginBase(
  endpoints: ProviderEndpoints,
  fallbackBaseUrl?: string,
): string | null {
  const candidates: string[] = []
  const shared = sharedEndpointsBaseAddress(endpoints)
  if (shared) candidates.push(shared)
  if (fallbackBaseUrl?.trim()) candidates.push(fallbackBaseUrl.trim())
  for (const proto of PROVIDER_PROTOCOLS) {
    const val = endpoints[proto]?.trim()
    if (val) candidates.push(val)
  }

  for (const candidate of candidates) {
    let clean = candidate.trim().replace(/\/+$/, '')
    try {
      const parsed = new URL(clean)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue
      if (parsed.username || parsed.password) continue
      clean = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`
    } catch {
      continue
    }
    let prev = ''
    while (clean !== prev) {
      prev = clean
      clean = clean.replace(BALANCE_BASE_SUFFIX_RE, '').replace(/\/+$/, '')
    }
    if (clean) return clean
  }
  return null
}

/** Derives the default balance query URL for a reader from endpoints or a base URL. */
export function deriveBalanceEndpointUrl(
  reader: string,
  endpoints: ProviderEndpoints,
  fallbackBaseUrl?: string,
): string | null {
  switch (reader) {
    case 'deepseek':
      return 'https://api.deepseek.com/user/balance'
    case 'openrouter':
      return 'https://openrouter.ai/api/v1/credits'
    case 'siliconflow':
      return 'https://api.siliconflow.cn/v1/user/info'
    case 'moonshot':
      return 'https://api.moonshot.cn/v1/users/me/balance'
    case 'sub2api': {
      const base = deriveProviderOriginBase(endpoints, fallbackBaseUrl)
      return base ? `${base}/v1/usage` : null
    }
    case 'new-api': {
      const base = deriveProviderOriginBase(endpoints, fallbackBaseUrl)
      return base ? `${base}/v1/dashboard/billing/subscription` : null
    }
    default:
      return null
  }
}

/** Derives the default read-only Kettu quota endpoint (`<origin>/v1/kettu/quotas`) for a provider. */
export function deriveQuotaEndpointUrl(
  endpoints: ProviderEndpoints,
  fallbackBaseUrl?: string,
): string | null {
  const base = deriveProviderOriginBase(endpoints, fallbackBaseUrl)
  return base ? `${base}/v1/kettu/quotas` : null
}

/** Resolves the effective GET URL for a configured `ProviderQuotaSpec`, or null when disabled/unresolved. */
export function resolveProviderQuotaUrl(
  spec: ProviderQuotaSpec | null | undefined,
  endpoints: ProviderEndpoints,
  fallbackBaseUrl?: string,
): string | null {
  if (!spec || spec.mode === 'off') return null
  if (spec.mode === 'kettu-v1') {
    const custom = spec.url?.trim()
    return custom ? custom : deriveQuotaEndpointUrl(endpoints, fallbackBaseUrl)
  }
  return deriveQuotaEndpointUrl(endpoints, fallbackBaseUrl)
}

export function isProviderProtocol(value: unknown): value is ProviderProtocol {
  return value === 'anthropic' || value === 'chat' || value === 'responses' || value === 'gemini'
}

export function isProviderAuthKind(value: unknown): value is ProviderAuthKind {
  return value === 'bearer' || value === 'x-api-key' || value === 'none'
}

export function isModelReasoningLevel(value: unknown): value is ModelReasoningLevel {
  return (MODEL_REASONING_LEVELS as readonly unknown[]).includes(value)
}

const IPV4_LOOPBACK = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/

/** Whether a hostname refers to the local loopback interface. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1') return true
  if (host.endsWith('.localhost')) return true
  return IPV4_LOOPBACK.test(host)
}

/** Whether a URL points to a loopback address (treated as a local gateway). */
export function isLoopbackUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return isLoopbackHost(parsed.hostname)
  } catch {
    return false
  }
}

/** Whether every configured endpoint in `endpoints` targets a loopback address. */
export function isLocalEndpoints(endpoints: ProviderEndpoints): boolean {
  const urls = PROVIDER_PROTOCOLS.map((protocol) => endpoints[protocol]).filter(
    (url): url is string => typeof url === 'string' && url.trim().length > 0,
  )
  return urls.length > 0 && urls.every(isLoopbackUrl)
}

const PROTOCOL_ENDPOINT_SUFFIX_RE = /\/(?:messages|chat\/completions|responses|models)$/i
const ANTHROPIC_V1_ENDPOINT_SUFFIX_RE = /\/v1\/(?:messages|chat\/completions|responses|models)$/i
const GEMINI_MODEL_ACTION_SUFFIX_RE = /\/models\/[^/]+:(?:stream)?generatecontent$/i

/** Normalizes an address for comparing its host and path with a provider's or a preset's. */
function normalizeEndpointForMatch(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    const path = parsed.pathname.replace(/\/+$/, '')
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${path.toLowerCase()}`
  } catch {
    return null
  }
}

/** Whether `rawUrl` is any of the `endpoints`, with or without a trailing `/v1` or `/v1beta`. */
export function matchesEndpointMap(rawUrl: string, endpoints: ProviderEndpoints): boolean {
  const target = normalizeEndpointForMatch(rawUrl)
  if (!target) return false
  for (const candidate of [
    endpoints.anthropic,
    endpoints.chat,
    endpoints.responses,
    endpoints.gemini,
  ]) {
    if (!candidate) continue
    const normalized = normalizeEndpointForMatch(candidate)
    if (!normalized) continue
    if (target === normalized) return true
    if (target.replace(/\/v1(?:beta)?$/, '') === normalized.replace(/\/v1(?:beta)?$/, '')) {
      return true
    }
  }
  return false
}

/** Whether two provider names read the same in a list. */
export function sameProviderName(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase()
}

/** `name`, or with the first free number after it ("Magpie 2") when a provider already has it. */
export function freeProviderName(
  name: string,
  providers: readonly Pick<ModelProvider, 'name'>[],
): string {
  const base = name.trim()
  const taken = (candidate: string) =>
    providers.some((provider) => sameProviderName(provider.name, candidate))
  if (!base || !taken(base)) return base
  for (let i = 2; ; i++) {
    const suffix = ` ${i}`
    const candidate = `${base.slice(0, PROVIDER_MAX_NAME_CHARS - suffix.length)}${suffix}`
    if (!taken(candidate)) return candidate
  }
}

/**
 * Strips mistakenly pasted trailing API operation paths (such as `/messages`, `/chat/completions`,
 * `/responses`, `/models`, or Gemini `:generateContent`) from a per-protocol endpoint base URL
 * while preserving query strings, hashes, and intentional version/prefix segments.
 */
export function normalizeProtocolEndpointUrl(rawUrl: string, protocol: ProviderProtocol): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) return trimmed
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return trimmed
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return trimmed

  const cleanPath = parsed.pathname.replace(/\/+$/, '')
  let nextPath = cleanPath
  if (protocol === 'gemini') {
    nextPath = nextPath.replace(GEMINI_MODEL_ACTION_SUFFIX_RE, '').replace(/\/models$/i, '')
  } else if (protocol === 'anthropic') {
    nextPath = nextPath
      .replace(ANTHROPIC_V1_ENDPOINT_SUFFIX_RE, '')
      .replace(PROTOCOL_ENDPOINT_SUFFIX_RE, '')
  } else {
    nextPath = nextPath.replace(PROTOCOL_ENDPOINT_SUFFIX_RE, '')
  }
  nextPath = nextPath.replace(/\/+$/, '')

  const normalizedPath = nextPath && !nextPath.startsWith('/') ? `/${nextPath}` : nextPath
  const auth =
    parsed.username || parsed.password
      ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@`
      : ''
  return `${parsed.protocol}//${auth}${parsed.host}${normalizedPath}${parsed.search}${parsed.hash}`
}

/** Normalizes every configured protocol URL in an endpoint map. */
export function normalizeProviderEndpoints(endpoints: ProviderEndpoints): ProviderEndpoints {
  const out: ProviderEndpoints = {}
  for (const protocol of PROVIDER_PROTOCOLS) {
    const raw = endpoints[protocol]
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    out[protocol] = normalizeProtocolEndpointUrl(trimmed, protocol)
  }
  return out
}

/**
 * Splits a Gemini endpoint into its base and API version segment (`v1beta`, `v1`, ...). Google's
 * SDKs add `v1beta` to a base without one, so that is the version assumed then.
 */
export function splitGeminiEndpoint(url: string): { base: string; version: string } {
  const trimmed = url.trim()
  try {
    const parsed = new URL(trimmed)
    const cleanPath = parsed.pathname.replace(/\/+$/, '')
    const match = /^(.*)\/(v\d+(?:alpha|beta)?\d*)$/i.exec(cleanPath)
    const basePath = match ? match[1]! : cleanPath
    const version = match ? match[2]! : 'v1beta'
    const auth =
      parsed.username || parsed.password
        ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@`
        : ''
    return {
      base: `${parsed.protocol}//${auth}${parsed.host}${basePath}${parsed.search}${parsed.hash}`,
      version,
    }
  } catch {
    const clean = trimmed.replace(/\/+$/, '')
    const match = /^(.*)\/(v\d+(?:alpha|beta)?\d*)$/i.exec(clean)
    return match ? { base: match[1]!, version: match[2]! } : { base: clean, version: 'v1beta' }
  }
}

/** Protocols that a provider has a non-empty endpoint for. */
export function providerProtocols(provider: Pick<ModelProvider, 'endpoints'>): ProviderProtocol[] {
  return PROVIDER_PROTOCOLS.filter((protocol) => {
    const url = provider.endpoints[protocol]
    return typeof url === 'string' && url.trim().length > 0
  })
}

/** Protocols a model can be called with on its provider. */
export function modelProtocols(
  provider: Pick<ModelProvider, 'endpoints'>,
  model: Pick<ProviderModel, 'protocols'>,
): ProviderProtocol[] {
  const available = providerProtocols(provider)
  if (!model.protocols || model.protocols.length === 0) return available
  const allowed = new Set(available)
  return model.protocols.filter((protocol) => allowed.has(protocol))
}

/** Last 4 characters of a secret key when long enough to mask safely, else null. */
export function maskKeyLast4(secret: string | null | undefined): string | null {
  if (!secret || secret.length < PROVIDER_MIN_MASKED_KEY_LEN) return null
  return secret.slice(-4)
}

function endpointPathSegments(pathname: string): string[] {
  return pathname
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .filter(Boolean)
}

/**
 * Returns the shared base address (origin + common path prefix) when all configured endpoints
 * live on the same HTTP(S) host, or null if endpoints are empty, malformed, or span multiple hosts.
 */
export function sharedEndpointsBaseAddress(endpoints: ProviderEndpoints): string | null {
  const entries: { proto: ProviderProtocol; url: URL; segments: string[] }[] = []
  for (const proto of PROVIDER_PROTOCOLS) {
    const raw = endpoints[proto]?.trim()
    if (!raw) continue
    try {
      const parsed = new URL(raw)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
      entries.push({ proto, url: parsed, segments: endpointPathSegments(parsed.pathname) })
    } catch {
      return null
    }
  }
  if (entries.length === 0) return null

  const origin = entries[0].url.origin
  if (entries.some((entry) => entry.url.origin !== origin)) return null

  const common = [...entries[0].segments]
  for (let i = 1; i < entries.length; i++) {
    const segs = entries[i].segments
    let len = 0
    while (len < common.length && len < segs.length && common[len] === segs[len]) len++
    common.length = len
  }

  if (
    common.length > 0 &&
    /^v\d+(?:beta\d*)?$/i.test(common[common.length - 1]) &&
    entries.every((entry) => entry.proto === 'chat' || entry.proto === 'responses')
  ) {
    common.pop()
  }

  return common.length > 0 ? `${origin}/${common.join('/')}` : origin
}

/** Extracts the editable base address for a local preset (e.g. `http://127.0.0.1:11434`). */
export function presetBaseAddress(endpoints: ProviderEndpoints): string {
  const shared = sharedEndpointsBaseAddress(endpoints)
  if (shared) return shared
  for (const proto of PROVIDER_PROTOCOLS) {
    const value = endpoints[proto]?.trim()
    if (!value) continue
    const clean = value.replace(/\/+$/, '')
    if (proto === 'chat' || proto === 'responses') {
      return clean.replace(/\/v\d+(?:beta\d*)?$/i, '')
    }
    return clean
  }
  return ''
}

/**
 * Rewrites per-protocol endpoints when the user edits their shared base address (host/port),
 * preserving each protocol's relative suffix (e.g. `/v1` on chat/responses, `/anthropic` or empty
 * on anthropic). Returns empty strings for configured protocols when `rawBaseUrl` is cleared so
 * callers don't silently fall back to preset defaults.
 */
export function rewritePresetEndpointsBaseUrl(
  presetEndpoints: ProviderEndpoints,
  rawBaseUrl: string,
): ProviderEndpoints {
  const trimmed = rawBaseUrl.trim()
  if (!trimmed) {
    const cleared: ProviderEndpoints = {}
    for (const proto of PROVIDER_PROTOCOLS) {
      if (presetEndpoints[proto]) cleared[proto] = ''
    }
    return cleared
  }

  const clean = trimmed
    .replace(/\/+$/, '')
    .replace(/\/v1\/(?:messages|chat\/completions|responses|models)$/i, '/v1')
    .replace(/\/(?:messages|chat\/completions|responses|models)$/i, '')
    .replace(/\/+$/, '')

  const origBase = presetBaseAddress(presetEndpoints)
  const origEndsWithV1 = /\/v1$/i.test(origBase)
  const out: ProviderEndpoints = {}
  for (const proto of PROVIDER_PROTOCOLS) {
    const orig = presetEndpoints[proto]?.trim()
    if (!orig) continue
    let suffix = ''
    if (origBase && orig.startsWith(origBase)) {
      suffix = orig.slice(origBase.length).replace(/\/+$/, '')
    } else {
      try {
        suffix = new URL(orig).pathname.replace(/\/+$/, '')
      } catch {
        // Keep empty suffix for malformed URLs.
      }
    }
    if (!suffix) {
      out[proto] =
        !origEndsWithV1 && /\/v1$/i.test(clean) && clean.length > 3
          ? clean.replace(/\/v1$/i, '')
          : clean
    } else if (clean.toLowerCase().endsWith(suffix.toLowerCase())) {
      out[proto] = clean
    } else if (!origEndsWithV1 && !/^\/v\d+/i.test(suffix) && /\/v1$/i.test(clean)) {
      out[proto] = `${clean.replace(/\/v1$/i, '')}${suffix}`
    } else {
      out[proto] = `${clean}${suffix}`
    }
  }
  return out
}

/** Maximum serialized length (characters) accepted for a signed preset's inline vector SVG icon. */
export const PRESET_ICON_SVG_MAX_LENGTH = 8192

const UNSAFE_PRESET_SVG_RE =
  /<(?:script|foreignobject|iframe|object|embed|meta|image|use|animate|animatemotion|animatetransform|set|link|style|audio|video|canvas|a)\b|<!(?:entity|doctype)\b|\bon[a-z]+\s*=|\b(?:javascript|vbscript|data)\s*:|\b(?:xlink:)?href\s*=\s*['"]?\s*(?!#)|\burl\s*\(\s*['"]?\s*(?!#)/i

/**
 * Validates an inline SVG icon string from a signed provider manifest so only self-contained
 * static vector markup is accepted (no scripts, event handlers, embedded images, or external URLs).
 */
export function sanitizePresetIconSvg(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > PRESET_ICON_SVG_MAX_LENGTH) return null
  if (trimmed.includes('\0')) return null
  if (!/^<svg\b/i.test(trimmed) || !/<\/svg>$/i.test(trimmed)) return null
  const closingTags = trimmed.match(/<\/svg\s*>/gi)
  if (!closingTags || closingTags.length !== 1) return null
  if (UNSAFE_PRESET_SVG_RE.test(trimmed)) return null
  return trimmed
}

/** Encodes a validated inline preset SVG icon as an isolated `<img>` data URL. */
export function presetIconSvgDataUrl(value: unknown): string | null {
  const clean = sanitizePresetIconSvg(value)
  return clean ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(clean)}` : null
}
