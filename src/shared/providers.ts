// Model provider contracts shared across main, agent host, daemon, preload, and clients.
// Secrets never travel in these views; clients only receive masked key state.

import type { AgentId, HarnessId } from './thread'

export type ProviderProtocol = 'anthropic' | 'chat' | 'responses'

export const PROVIDER_PROTOCOLS: readonly ProviderProtocol[] = ['anthropic', 'chat', 'responses']

/** Base URL per protocol (up to the API version segment, e.g. `/v1` or `/anthropic`). */
export type ProviderEndpoints = Partial<Record<ProviderProtocol, string>>

export type ProviderAuthKind = 'bearer' | 'x-api-key' | 'none'

export type ProviderPresetCategory = 'official' | 'coding_plan' | 'aggregator'

export type ProviderKind = 'preset' | 'custom' | 'local' | 'plugin'

export type ModelReasoningLevel = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export const MODEL_REASONING_LEVELS: readonly ModelReasoningLevel[] = [
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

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

export type ProviderModelSource = 'preset' | 'synced' | 'custom'

export interface ProviderModel {
  /** Upstream model id without any `<provider>/` prefix. */
  id: string
  /** Optional display label; falls back to `id`. */
  name?: string
  /** Context window in tokens, or null when unknown and awaiting user input. */
  contextWindow: number | null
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
  /** Whether this model is shown in session model menus. */
  enabled: boolean
  /** Highlighted during preset setup. */
  recommended?: boolean
  source: ProviderModelSource
  /** Flagged when a `/v1/models` sync no longer sees this model upstream. */
  missingUpstream?: boolean
  /** Preserves user edits when following preset manifest updates. */
  userModified?: boolean
}

/** Public key state sent to clients; never contains the secret. */
export interface ProviderKeySummary {
  set: boolean
  /** Last 4 characters of the stored key for display, or null when unset or too short. */
  last4: string | null
  /** True when kept in an unencrypted owner-only file (such as on the daemon). */
  plainText?: boolean
}

export interface ProviderBalancePart {
  kind: 'topped_up' | 'granted' | 'credit' | 'remaining' | 'other'
  label?: string
  amount: number
  currency: string
}

export interface ProviderBalance {
  total: number | null
  currency: string
  parts?: readonly ProviderBalancePart[]
  fetchedAt: number
  error: string | null
}

export interface ProviderBalanceSpec {
  /** Built-in balance reader identifier, e.g. `deepseek`, `openrouter`, `siliconflow`. */
  reader: string
  /** Optional balance endpoint override. */
  url?: string
}

export type ProviderConnectionState =
  'unknown' | 'connected' | 'unreachable' | 'auth_error' | 'error'

export interface ProviderStatus {
  state: ProviderConnectionState
  checkedAt: number | null
  latencyMs: number | null
  error: string | null
}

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

export interface ProviderPreset {
  id: string
  name: string
  icon: string
  category: ProviderPresetCategory
  currency?: string
  /** Console or API key creation page hint for onboarding. */
  keyUrl?: string
  isCodingPlan?: boolean
  endpoints: ProviderEndpoints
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
  followPresetUpdates: boolean
  /** True when endpoints target loopback (`127.0.0.1`, `localhost`, `[::1]`). */
  isLocal: boolean
  endpoints: ProviderEndpoints
  authKind: ProviderAuthKind
  /** Non-secret static headers added by the gateway when forwarding requests. */
  headers: Record<string, string>
  key: ProviderKeySummary
  currency: string | null
  balanceSpec: ProviderBalanceSpec | null
  balance: ProviderBalance | null
  budget: ProviderBudget | null
  status: ProviderStatus
  models: readonly ProviderModel[]
  createdAt: number
  updatedAt: number
}

export interface ProviderCreateInput {
  /** Optional explicit slug id; generated from presetId or name when omitted. */
  id?: string
  name: string
  icon?: string
  presetId?: string | null
  followPresetUpdates?: boolean
  endpoints: ProviderEndpoints
  authKind?: ProviderAuthKind
  headers?: Record<string, string>
  /** Stored encrypted by the host; optional for local gateways. */
  apiKey?: string | null
  currency?: string | null
  balanceSpec?: ProviderBalanceSpec | null
  budget?: ProviderBudget | null
  models?: readonly ProviderModel[]
}

export interface ProviderUpdatePatch {
  name?: string
  icon?: string
  followPresetUpdates?: boolean
  endpoints?: ProviderEndpoints
  authKind?: ProviderAuthKind
  headers?: Record<string, string>
  currency?: string | null
  budget?: ProviderBudget | null
  models?: readonly ProviderModel[]
}

export type ProviderProbeMode = 'models' | 'minimal_request'

export interface ProviderTestInput {
  /** Test an already configured provider (using its stored key unless `apiKey` overrides it). */
  providerId?: string
  endpoints?: ProviderEndpoints
  authKind?: ProviderAuthKind
  headers?: Record<string, string>
  apiKey?: string | null
  /** Optional model id for `minimal_request` probes. */
  modelId?: string
  probeMode?: ProviderProbeMode
}

export interface ProviderDiscoveredModel {
  id: string
  name?: string
  contextWindow: number | null
  maxOutputTokens?: number | null
  reasoning?: boolean
  reasoningLevels?: readonly ModelReasoningLevel[]
  protocols?: readonly ProviderProtocol[]
}

export type ProviderTestOutcome =
  'ok' | 'no_models_endpoint' | 'auth_error' | 'unreachable' | 'error'

export interface ProviderTestResult {
  outcome: ProviderTestOutcome
  isLocal: boolean
  latencyMs: number | null
  models: readonly ProviderDiscoveredModel[]
  message: string | null
  httpStatus?: number | null
}

export interface ProviderSyncModelsResult {
  providerId: string
  upstreamCount: number
  added: readonly ProviderDiscoveredModel[]
  missing: readonly string[]
  unchanged: readonly string[]
}

export interface ProviderSyncApplyInput {
  providerId: string
  add?: readonly ProviderModel[]
  remove?: readonly string[]
}

/** One model extracted from a harness's external config file during discovery. */
export interface DiscoveredConfigModel {
  id: string
  name?: string
  contextWindow?: number | null
  maxOutputTokens?: number | null
  reasoning?: boolean
  reasoningLevels?: readonly ModelReasoningLevel[]
  protocols?: readonly ProviderProtocol[]
  price?: ModelPrice | null
}

/** One agent config file entry contributing to a discovered provider (possibly merged across agents). */
export interface DiscoveredProviderSource {
  agentId: AgentId
  harnessId: HarnessId
  discoveredId: string
  sourceFile: string
  sourceFileName: string
  protocol: ProviderProtocol
  baseUrl: string
  endpointField: string
  model?: string | null
  fastModel?: string | null
  subagentModel?: string | null
  contextWindow?: number | null
}

/** Safe, redacted view of a third-party provider found in a harness's own config file. */
export interface DiscoveredConfigProvider {
  /** Stable identifier within the agent for import actions. */
  id: string
  agentId: AgentId
  harnessId: HarnessId
  /** Absolute path on the host to the config file containing this entry. */
  sourceFile: string
  /** Short filename shown in UI copy (e.g. "settings.json", "config.toml"). */
  sourceFileName: string
  protocol: ProviderProtocol
  baseUrl: string
  /** All protocol endpoints found across this config (or merged across multiple agents). */
  endpoints?: ProviderEndpoints
  /** Hostname + path summary shown in notices (e.g. "open.bigmodel.cn/api/anthropic"). */
  hostLabel: string
  /** Env var or config field that held the endpoint (e.g. "ANTHROPIC_BASE_URL"). */
  endpointField: string
  /** Env var or config field that held the key/token, if any. */
  keyField?: string | null
  keyFound: boolean
  /** Last four characters of the key when found and not a local gateway signature. */
  keyLast4?: string | null
  /** True when `baseUrl` targets loopback (127.0.0.1 / localhost / ::1). */
  isLocalGateway: boolean
  /** Non-secret client signature found in a local gateway token field, if any. */
  localSignature?: string | null
  model?: string | null
  modelField?: string | null
  fastModel?: string | null
  subagentModel?: string | null
  contextWindow?: number | null
  /** Full model list extracted from config files (e.g. Pi models.json / OpenCode / Claude Code). */
  discoveredModels?: readonly DiscoveredConfigModel[]
  /** All agent config sources merged into this discovered provider when found across multiple agents. */
  sources?: readonly DiscoveredProviderSource[]
  /** Known provider key in the harness's config table (e.g. Codex `[model_providers.<key>]`). */
  configKey?: string | null
  /** Preset id matched by endpoint host/path, if any. */
  matchedPresetId?: string | null
  matchedPresetName?: string | null
  /** Existing provider id in Kettu's library if the same endpoint is already configured. */
  matchedProviderId?: string | null
  matchedProviderName?: string | null
}

export interface ProviderDiscoverInput {
  /** When set, scans only this agent's config folder; otherwise scans all supported agents. */
  agentId?: AgentId
}

export interface ProviderImportInput {
  agentId: AgentId
  discoveredId: string
  name: string
  /** Also attach the imported provider to `agentId` (defaults to true). */
  bindAgent?: boolean
  /** Also attach the imported provider to every other agent whose config points to the same provider. */
  bindAllMatchedAgents?: boolean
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
  clearKey(providerId: string): Promise<ModelProvider>
  remove(providerId: string): Promise<void>
  test(input: ProviderTestInput): Promise<ProviderTestResult>
  refreshBalance(providerId: string): Promise<ProviderBalance | null>
  syncModels(providerId: string): Promise<ProviderSyncModelsResult>
  applyModelSync(input: ProviderSyncApplyInput): Promise<ModelProvider>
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

export function isProviderProtocol(value: unknown): value is ProviderProtocol {
  return value === 'anthropic' || value === 'chat' || value === 'responses'
}

export function isProviderAuthKind(value: unknown): value is ProviderAuthKind {
  return value === 'bearer' || value === 'x-api-key' || value === 'none'
}

export function isModelReasoningLevel(value: unknown): value is ModelReasoningLevel {
  return (
    value === 'none' ||
    value === 'low' ||
    value === 'medium' ||
    value === 'high' ||
    value === 'xhigh' ||
    value === 'max'
  )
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
