// Pure presentation, catalog search, family grouping, and error-mapping helpers for Model Providers.

import {
  currencySymbolPrefix,
  formatContextWindowCompact,
  formatInlineModelPrice,
  formatModelPriceAmount,
  resolveModelRowAction,
} from '@shared/provider-model-display'
import {
  PROVIDER_MAX_BALANCE_SCALE,
  PROVIDER_PROTOCOLS,
  parseBalanceJsonPath,
  providerProtocols,
  type ModelProvider,
  type ProviderBalanceSpec,
  type ProviderCatalogGroup,
  type ProviderEndpoints,
  type ProviderErrorKind,
  type ProviderModel,
  type ProviderPreset,
  type ProviderPresetRoute,
  type ProviderProtocol,
  type ProviderQuotaMode,
  type ProviderQuotaSpec,
  type ProviderTestResult,
} from '@shared/providers'
import { brandKeyForModelFamily, resolveBrandKey } from '@renderer/components/providers/brand-icons'
import { money } from '@renderer/lib/format'
import { currentLocale } from '@renderer/lib/i18n'

export const CONTEXT_WINDOW_PRESETS: readonly number[] = [
  32_000, 64_000, 128_000, 200_000, 256_000, 400_000, 1_000_000,
]

export const QUICK_AGENT_PRESET_IDS: readonly string[] = [
  'deepseek',
  'kimi',
  'zhipu',
  'minimax',
  'openrouter',
  'siliconflow',
]

export const PARTNER_APPLY_URL = 'https://kettu.sh/partners'

export function isZhLocale(): boolean {
  return currentLocale().toLowerCase().startsWith('zh')
}

export function presetDisplayName(preset: Pick<ProviderPreset, 'id' | 'name' | 'zhName'>): string {
  if (isZhLocale() && preset.zhName) return preset.zhName
  return preset.name
}

export function presetDescription(
  preset: Pick<ProviderPreset, 'description' | 'zhDescription'>,
): string | null {
  if (isZhLocale() && preset.zhDescription) return preset.zhDescription
  return preset.description ?? null
}

export function presetBadge(preset: Pick<ProviderPreset, 'badge' | 'zhBadge'>): string | null {
  if (isZhLocale() && preset.zhBadge) return preset.zhBadge
  return preset.badge ?? null
}

export function presetEndpointHint(
  preset: Pick<ProviderPreset, 'endpointHint' | 'zhEndpointHint'>,
): string | null {
  if (isZhLocale() && preset.zhEndpointHint) return preset.zhEndpointHint
  return preset.endpointHint ?? null
}

/**
 * Returns the preset's localized endpoint hint only when the active endpoint host still matches
 * one of the preset's own endpoints or routes, so manual custom-domain overrides do not inherit
 * an official-domain explanation.
 */
export function activePresetEndpointHint(
  preset:
    | Pick<ProviderPreset, 'endpoints' | 'routes' | 'endpointHint' | 'zhEndpointHint'>
    | null
    | undefined,
  endpoints: ProviderEndpoints,
): string | null {
  if (!preset) return null
  const hint = presetEndpointHint(preset)
  if (!hint) return null
  const currentHost = hostOfEndpoints(endpoints).toLowerCase()
  if (!currentHost) return null
  const presetHosts = new Set<string>()
  const collect = (ep: ProviderEndpoints) => {
    for (const proto of PROVIDER_PROTOCOLS) {
      const value = ep[proto]?.trim()
      if (!value) continue
      try {
        presetHosts.add(new URL(value).host.toLowerCase())
      } catch {
        // Ignore malformed URLs.
      }
    }
  }
  collect(preset.endpoints)
  for (const route of preset.routes ?? []) {
    collect(route.endpoints)
  }
  return presetHosts.has(currentHost) ? hint : null
}

export function presetConsoleName(
  preset: Pick<ProviderPreset, 'name' | 'zhName' | 'consoleName' | 'zhConsoleName'>,
): string {
  if (isZhLocale()) return preset.zhConsoleName || preset.zhName || preset.name
  return preset.consoleName || preset.name
}

export function presetRouteDisplayName(
  route: Pick<ProviderPresetRoute, 'name' | 'zhName'>,
): string {
  if (isZhLocale() && route.zhName) return route.zhName
  return route.name
}

export function resolveActivePresetRoute(
  preset: Pick<ProviderPreset, 'routes'> | null | undefined,
  endpoints: ProviderEndpoints,
  preferredRouteId?: string | null,
): ProviderPresetRoute | null {
  const routes = preset?.routes
  if (!routes || routes.length === 0) return null
  const matchesExact = (candidate: ProviderEndpoints): boolean => {
    let compared = 0
    for (const proto of PROVIDER_PROTOCOLS) {
      const a = endpoints[proto]?.trim().replace(/\/+$/, '') || ''
      const b = candidate[proto]?.trim().replace(/\/+$/, '') || ''
      if (a !== b) return false
      if (a) compared++
    }
    return compared > 0
  }
  if (preferredRouteId) {
    const preferred = routes.find((r) => r.id === preferredRouteId)
    if (preferred && matchesExact(preferred.endpoints)) return preferred
  }
  for (const route of routes) {
    if (matchesExact(route.endpoints)) return route
  }
  return null
}

export function catalogGroupOf(preset: ProviderPreset): ProviderCatalogGroup {
  if (preset.catalogGroup) return preset.catalogGroup
  if (preset.category === 'partner') return 'partner'
  if (preset.category === 'coding_plan' || preset.isCodingPlan) return 'coding_plan'
  if (preset.category === 'local') return 'local'
  return 'common'
}

export interface CatalogSearchResult {
  nameMatches: ProviderPreset[]
  modelMatches: Array<{ preset: ProviderPreset; count: number | null }>
}

/** Searches the 44-entry catalog by both provider name/host and served model families. */
export function searchCatalogPresets(
  presets: readonly ProviderPreset[],
  rawQuery: string,
): CatalogSearchResult {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return { nameMatches: [], modelMatches: [] }

  const nameMatches: ProviderPreset[] = []
  const modelMatches: Array<{ preset: ProviderPreset; count: number | null }> = []
  const nameMatchedIds = new Set<string>()

  for (const preset of presets) {
    const host = hostOfEndpoints(preset.endpoints).toLowerCase()
    const routeHosts = (preset.routes ?? [])
      .map((r) => `${r.name} ${r.zhName ?? ''} ${hostOfEndpoints(r.endpoints)}`)
      .join(' ')
    const haystack = [
      preset.id,
      preset.name,
      preset.zhName ?? '',
      preset.badge ?? '',
      preset.zhBadge ?? '',
      preset.description ?? '',
      preset.zhDescription ?? '',
      host,
      routeHosts,
    ]
      .join(' ')
      .toLowerCase()
    if (haystack.includes(q)) {
      nameMatches.push(preset)
      nameMatchedIds.add(preset.id)
    }
  }

  for (const preset of presets) {
    if (nameMatchedIds.has(preset.id)) continue
    const kwMatch = (preset.modelKeywords ?? []).some((kw) => kw.includes(q) || q.includes(kw))
    const directModelMatches = preset.models.filter(
      (m) => m.id.toLowerCase().includes(q) || (m.name?.toLowerCase().includes(q) ?? false),
    )
    if (!kwMatch && directModelMatches.length === 0) continue

    let count: number | null = null
    if (preset.servedModelCounts) {
      for (const [kw, n] of Object.entries(preset.servedModelCounts)) {
        if (kw.includes(q) || q.includes(kw)) {
          count = n
          break
        }
      }
    }
    if (count === null && directModelMatches.length > 0) {
      count = directModelMatches.length
    }
    modelMatches.push({ preset, count })
  }

  // Sort model matches with partners first, then higher counts first.
  modelMatches.sort((a, b) => {
    const aPartner = a.preset.category === 'partner' ? 0 : 1
    const bPartner = b.preset.category === 'partner' ? 0 : 1
    if (aPartner !== bPartner) return aPartner - bPartner
    return (b.count ?? 0) - (a.count ?? 0)
  })

  return { nameMatches, modelMatches }
}

export function formatNameList(names: readonly string[]): string {
  if (names.length === 0) return ''
  try {
    return new Intl.ListFormat(currentLocale(), { type: 'conjunction', style: 'narrow' }).format(
      names,
    )
  } catch {
    return names.join(', ')
  }
}

export {
  currencySymbolPrefix,
  formatContextWindowCompact,
  formatInlineModelPrice,
  formatModelPriceAmount,
  resolveModelRowAction,
}

export function formatContextWindow(tokens: number): string {
  return formatContextWindowCompact(tokens) ?? String(tokens)
}

export function formatCurrencyAmount(amount: number, currency: string): string {
  if (!Number.isFinite(amount)) return ''
  const upper = currency.trim().toUpperCase()
  const fixed = amount.toFixed(2)
  if (upper === 'CNY' || upper === 'RMB' || upper === 'JPY') return `¥${fixed}`
  if (upper === 'USD') return `$${fixed}`
  if (upper === 'EUR') return `€${fixed}`
  if (upper === 'GBP') return `£${fixed}`
  return money(amount, currency)
}

export function enabledModelsCount(models: readonly ProviderModel[]): number {
  return models.filter((m) => m.enabled).length
}

export function hostOfEndpoints(endpoints: ProviderEndpoints): string {
  for (const proto of PROVIDER_PROTOCOLS) {
    const value = endpoints[proto]?.trim()
    if (!value) continue
    try {
      const parsed = new URL(value.includes('://') ? value : `https://${value}`)
      return parsed.host
    } catch {
      return value
    }
  }
  return ''
}

/** Strips scheme & trailing slash for compact display in protocol tables (e.g. `api.deepseek.com/v1`). */
export function shortEndpointUrl(url: string | null | undefined): string {
  if (!url) return '—'
  const trimmed = url.trim().replace(/\/+$/, '')
  return trimmed.replace(/^https?:\/\//i, '')
}

export function keyUrlHost(keyUrl: string | undefined): string | null {
  if (!keyUrl) return null
  try {
    return new URL(keyUrl).host
  } catch {
    return keyUrl
  }
}

export function headersToRecord(
  rows: readonly { name: string; value: string }[],
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const row of rows) {
    const k = row.name.trim()
    if (k) out[k] = row.value.trim()
  }
  return out
}

export function recordToHeaders(
  headers: Readonly<Record<string, string>>,
): { name: string; value: string }[] {
  return Object.entries(headers).map(([name, value]) => ({ name, value }))
}

export function endpointsProtocols(endpoints: ProviderEndpoints) {
  return providerProtocols({ endpoints })
}

export function protocolBrandId(protocol: ProviderProtocol): string {
  if (protocol === 'gemini') return 'gemini'
  return protocol === 'anthropic' ? 'anthropic' : 'openai'
}

export function protocolShortName(protocol: ProviderProtocol): string {
  if (protocol === 'anthropic') return 'Anthropic'
  if (protocol === 'responses') return 'OpenAI Responses'
  if (protocol === 'gemini') return 'Gemini'
  return 'OpenAI Chat'
}

export function protocolPathHint(protocol: ProviderProtocol): string {
  if (protocol === 'anthropic') return '/v1/messages'
  if (protocol === 'responses') return '/v1/responses'
  if (protocol === 'gemini') return '/v1beta/models'
  return '/v1/chat/completions'
}

/** The endpoints that did not pass a test which still read the model list, else none. */
export function failedEndpointsWithModels(
  result: ProviderTestResult | null,
): { protocols: ProviderProtocol[]; endpoints: ProviderEndpoints } | null {
  if (!result || result.outcome === 'ok' || result.models.length === 0) return null
  const protocols = PROVIDER_PROTOCOLS.filter((proto) => result.protocols?.[proto]?.url)
  // A route the server says it lacks is saved only when no other one is left.
  const reachable = protocols.filter((proto) => result.protocols?.[proto]?.status !== 'unsupported')
  const saved = reachable.length > 0 ? reachable : protocols.filter((proto) => proto === 'chat')
  const endpoints: ProviderEndpoints = {}
  for (const proto of saved) endpoints[proto] = result.protocols![proto]!.url!
  return protocols.length > 0 ? { protocols, endpoints } : null
}

export function providerErrorKindOf(
  provider: Pick<ModelProvider, 'status' | 'isLocal'>,
): ProviderErrorKind | null {
  if (provider.status.state === 'connected' || provider.status.state === 'unknown') return null
  if (provider.status.errorKind) return provider.status.errorKind
  if (provider.status.state === 'auth_error') {
    return provider.status.httpStatus === 403 ? 'auth_forbidden' : 'auth_invalid'
  }
  if (provider.status.state === 'unreachable') {
    return provider.isLocal ? 'not_running' : 'timeout'
  }
  if (provider.status.httpStatus === 402) return 'insufficient_balance'
  if (provider.status.httpStatus === 429) return 'rate_limited'
  if (provider.status.httpStatus === 404) return 'invalid_address'
  return 'error'
}

/** Extracts a concise human-readable reason from an upstream HTTP error body, skipping HTML/generic stubs. */
export function extractReadableServerError(rawMessage?: string | null): string | null {
  const trimmed = rawMessage?.trim()
  if (!trimmed) return null
  if (/^<!doctype\s+html|^<html\b/i.test(trimmed)) return null
  let extracted = trimmed
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>
        const errObj =
          rec.error && typeof rec.error === 'object' && !Array.isArray(rec.error)
            ? (rec.error as Record<string, unknown>)
            : null
        const candidate =
          (typeof errObj?.message === 'string' && errObj.message) ||
          (typeof rec.message === 'string' && rec.message) ||
          (typeof rec.detail === 'string' && rec.detail) ||
          (typeof rec.error === 'string' && rec.error) ||
          null
        if (candidate) extracted = candidate
      }
    } catch {
      // Keep raw trimmed text when not valid JSON.
    }
  }
  const normalized = extracted.replace(/\s+/g, ' ').trim()
  if (!normalized || /^(?:http\s*403|403|forbidden)$/i.test(normalized)) return null
  return normalized.length > 180 ? `${normalized.slice(0, 179)}…` : normalized
}

// ---------------------------------------------------------------------------
// Model family & aggregator vendor grouping for the shared family chip picker
// ---------------------------------------------------------------------------

export interface ModelChipItem {
  model: ProviderModel
  variant: string
  family: string
  vendorKey: string | null
  vendorName: string | null
  brandKey: string | null
  /** Brand inferred solely from the model id/family (never `defaultBrandKey`). */
  modelBrandKey?: string | null
}

export interface ModelFamilyGroup {
  key: string
  name: string
  brandKey: string | null
  items: ModelChipItem[]
}

export interface ModelVendorGroup {
  key: string
  name: string
  brandKey: string | null
  families: ModelFamilyGroup[]
  totalCount: number
  selectedCount: number
}

const VENDOR_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  openai: 'OpenAI',
  codex: 'Codex',
  'openai-codex': 'Codex',
  anthropic: 'Anthropic',
  claude: 'Anthropic',
  claudecode: 'Claude Code',
  'claude-code': 'Claude Code',
  google: 'Google',
  gemini: 'Google',
  aistudio: 'Google',
  'ai-studio': 'Google',
  'google-ai-studio': 'Google',
  'google-aistudio': 'Google',
  geminicli: 'Gemini CLI',
  'gemini-cli': 'Gemini CLI',
  antigravity: 'Antigravity',
  copilot: 'GitHub Copilot',
  'github-copilot': 'GitHub Copilot',
  githubcopilot: 'GitHub Copilot',
  cursor: 'Cursor',
  'cursor-local': 'Cursor',
  devin: 'Devin',
  droid: 'Factory',
  factory: 'Factory',
  cline: 'Cline',
  opencode: 'OpenCode',
  qoder: 'Qoder',
  zcode: 'ZCode',
  github: 'GitHub',
  qwen: 'Qwen',
  bailian: 'Qwen',
  grok: 'xAI',
  'x-ai': 'xAI',
  xai: 'xAI',
  zhipu: 'Z.ai',
  'z-ai': 'Z.ai',
  deepseek: 'DeepSeek',
  'deepseek-ai': 'DeepSeek',
  kimi: 'Kimi',
  moonshot: 'Kimi',
  moonshotai: 'Kimi',
  minimax: 'MiniMax',
  mistral: 'Mistral',
  mistralai: 'Mistral',
  meta: 'Meta',
  'meta-llama': 'Meta',
  ark: 'ByteDance',
  doubao: 'ByteDance',
  hunyuan: 'Tencent',
  tencent: 'Tencent',
  baidu: 'Baidu',
  qianfan: 'Baidu',
  stepfun: 'StepFun',
  baichuan: 'Baichuan',
  '01-ai': '01.AI',
  yi: '01.AI',
  mimo: 'Xiaomi',
  xiaomi: 'Xiaomi',
  longcat: 'LongCat',
  sensenova: 'SenseNova',
  spark: 'Spark',
  cohere: 'Cohere',
  amazon: 'Amazon',
  bedrock: 'AWS Bedrock',
  vertex: 'Vertex AI',
  azure: 'Azure',
  nvidia: 'NVIDIA',
  microsoft: 'Microsoft',
  perplexity: 'Perplexity',
  magpie: 'Magpie',
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
  openrouter: 'OpenRouter',
  siliconflow: 'SiliconFlow',
  together: 'Together AI',
  fireworks: 'Fireworks',
  groq: 'Groq',
  ai2: 'AllenAI',
  ai21: 'AI21',
  ai302: '302.AI',
  ai360: '360 AI',
  aihubmix: 'AiHubMix',
  alibaba: 'Alibaba',
  arcee: 'Arcee',
  baai: 'BAAI',
  baseten: 'Baseten',
  cerebras: 'Cerebras',
  chutes: 'Chutes',
  cloudflare: 'Cloudflare',
  codegeex: 'CodeGeeX',
  cogvideo: 'CogVideo',
  cogview: 'CogView',
  cometapi: 'CometAPI',
  dalle: 'DALL-E',
  dbrx: 'Databricks',
  deepcogito: 'Deep Cogito',
  deepinfra: 'DeepInfra',
  dolphin: 'Dolphin',
  elevenlabs: 'ElevenLabs',
  fal: 'fal',
  fishaudio: 'Fish Audio',
  flux: 'Flux',
  hailuo: 'Hailuo',
  huawei: 'Huawei',
  huggingface: 'Hugging Face',
  hyperbolic: 'Hyperbolic',
  ibm: 'IBM',
  ideogram: 'Ideogram',
  inception: 'Inception',
  inflection: 'Inflection',
  internlm: 'InternLM',
  jimeng: 'Jimeng',
  jina: 'Jina AI',
  kling: 'Kling',
  kolors: 'Kolors',
  kwaikat: 'KwaiKAT',
  leptonai: 'Lepton AI',
  lg: 'LG AI',
  ling: 'Ling',
  liquid: 'Liquid AI',
  llava: 'LLaVA',
  luma: 'Luma',
  meshy: 'Meshy',
  midjourney: 'Midjourney',
  morph: 'Morph',
  muse: 'Muse',
  nanobanana: 'Nano Banana',
  nebius: 'Nebius',
  newapi: 'NewAPI',
  nousresearch: 'Nous Research',
  nova: 'Amazon Nova',
  omlx: 'oMLX',
  openchat: 'OpenChat',
  phind: 'Phind',
  pika: 'Pika',
  pixverse: 'PixVerse',
  recraft: 'Recraft',
  reka: 'Reka',
  relace: 'Relace',
  replicate: 'Replicate',
  runway: 'Runway',
  rwkv: 'RWKV',
  sambanova: 'SambaNova',
  skywork: 'Skywork',
  snowflake: 'Snowflake',
  sora: 'Sora',
  stability: 'Stability AI',
  sub2api: 'Sub2API',
  suno: 'Suno',
  tii: 'TII',
  tripo: 'Tripo',
  typesafe: 'TypeSafe AI',
  udio: 'Udio',
  upstage: 'Upstage',
  v0: 'v0',
  vercel: 'Vercel',
  vidu: 'Vidu',
  voyage: 'Voyage AI',
  zenmux: 'ZenMux',
}

function titleSegment(raw: string): string {
  if (!raw) return raw
  const lower = raw.toLowerCase()
  if (lower === 'gpt') return 'GPT'
  if (lower === 'glm') return 'GLM'
  if (lower === 'ai') return 'AI'
  if (lower === 'pro') return 'Pro'
  if (lower === 'mini') return 'mini'
  if (lower === 'nano') return 'nano'
  if (lower === 'flash') return 'Flash'
  if (lower === 'turbo') return 'Turbo'
  if (lower === 'coder') return 'Coder'
  if (lower === 'max') return 'Max'
  if (lower === 'plus') return 'Plus'
  if (lower === 'air') return 'Air'
  if (lower === 'opus') return 'Opus'
  if (lower === 'sonnet') return 'Sonnet'
  if (lower === 'haiku') return 'Haiku'
  if (lower === 'codex') return 'Codex'
  if (lower === 'r1' || lower === 'v3' || lower === 'v4' || lower === 'k2' || lower === 'm2') {
    return raw.toUpperCase()
  }
  return raw[0]!.toUpperCase() + raw.slice(1)
}

/** Splits a model id into its readable family name and short variant chip label. */
export function parseModelFamilyAndVariant(
  model: ProviderModel,
  defaultBrandKey: string | null = null,
): ModelChipItem {
  const fullId = model.id.trim()
  let vendorRaw: string | null = null
  let bareId = fullId

  const parts = fullId.split('/').filter(Boolean)
  if (parts.length === 2) {
    const head = parts[0]!.toLowerCase()
    bareId = parts[1]!
    // Google/Gemini resource prefix (`models/gemini-2.5-pro`, `models/gemma-...`) is not a vendor.
    vendorRaw = head === 'models' ? brandKeyForModelFamily(bareId) : head
  } else if (parts.length >= 3) {
    // Handle `<vendor>/models/<id>` (e.g. `google/models/gemini-2.5-pro`) as well as
    // `accounts/<vendor>/models/<id>` and `publishers/<vendor>/models/<id>`.
    vendorRaw =
      parts[parts.length - 2]!.toLowerCase() === 'models'
        ? parts[parts.length - 3]!.toLowerCase()
        : parts[0]!.toLowerCase()
    bareId = parts[parts.length - 1]!
  }

  // Strip AWS Bedrock prefixes like `anthropic.claude-...-v1:0` and cross-region `us.anthropic.claude-...`
  const bedrockMatch =
    /^(?:(?:us|eu|apac|global|au|jp)\.)?([a-z0-9-]+)\.(.+?)(?:-v\d+:\d+)?$/i.exec(bareId)
  if (
    !vendorRaw &&
    bedrockMatch &&
    ['anthropic', 'amazon', 'meta', 'mistral', 'deepseek', 'cohere', 'ai21', 'stability'].includes(
      bedrockMatch[1]!.toLowerCase(),
    )
  ) {
    vendorRaw = bedrockMatch[1]!.toLowerCase()
    bareId = bedrockMatch[2]!
  }

  const vendorKey = vendorRaw ? (resolveBrandKey(vendorRaw) ?? vendorRaw) : null
  const vendorName = vendorRaw
    ? (VENDOR_DISPLAY_NAMES[vendorRaw] ??
      (vendorKey ? VENDOR_DISPLAY_NAMES[vendorKey] : undefined) ??
      titleSegment(vendorRaw))
    : null

  // Match well-known model families cleanly.
  let family: string
  let variant: string

  const claudeNew = /^claude-(opus|sonnet|haiku)-(\d+)[.-](\d+)(?:-(.+))?$/i.exec(bareId)
  const claudeVerFirst = /^claude-(\d+)(?:[.-](\d+))?-(opus|sonnet|haiku)(?:-(.+))?$/i.exec(bareId)
  const gptMatch = /^gpt-(\d+(?:\.\d+)?[a-z]?)(?:-(.+))?$/i.exec(bareId)
  const oSeries = /^(o\d+)(?:-(.+))?$/i.exec(bareId)
  const geminiMatch = /^gemini-(\d+(?:\.\d+)?)(?:-(.+))?$/i.exec(bareId)
  const qwenMatch = /^(qwen\d*(?:\.\d+)?|qwq)(?:-(.+))?$/i.exec(bareId)
  const glmMatch = /^glm-(\d+(?:\.\d+)?)(?:-(.+))?$/i.exec(bareId)
  const deepseekMatch = /^deepseek-(.+)$/i.exec(bareId)
  const kimiMatch = /^kimi-(.+)$/i.exec(bareId)
  const grokMatch = /^grok-(\d+(?:\.\d+)?)(?:-(.+))?$/i.exec(bareId)
  const minimaxMatch = /^minimax-(.+)$/i.exec(bareId)

  if (claudeNew) {
    family = `Claude ${claudeNew[2]}.${claudeNew[3]}`
    const extra = claudeNew[4] ? ` ${claudeNew[4]}` : ''
    variant = `${titleSegment(claudeNew[1]!)}${extra}`
  } else if (claudeVerFirst) {
    const ver = claudeVerFirst[2] ? `${claudeVerFirst[1]}.${claudeVerFirst[2]}` : claudeVerFirst[1]!
    family = `Claude ${ver}`
    const extra = claudeVerFirst[4] ? ` ${claudeVerFirst[4]}` : ''
    variant = `${titleSegment(claudeVerFirst[3]!)}${extra}`
  } else if (gptMatch) {
    family = `GPT-${gptMatch[1]}`
    variant = gptMatch[2] ? gptMatch[2].split('-').map(titleSegment).join(' ') : family
  } else if (oSeries) {
    family = oSeries[1]!
    variant = oSeries[2] ? oSeries[2].split('-').map(titleSegment).join(' ') : family
  } else if (geminiMatch) {
    family = `Gemini ${geminiMatch[1]}`
    variant = geminiMatch[2] ? geminiMatch[2].split('-').map(titleSegment).join(' ') : family
  } else if (qwenMatch) {
    const qHead = qwenMatch[1]!
    family = qHead.toLowerCase().startsWith('qwq')
      ? 'QwQ'
      : `Qwen${qHead.slice(4) ? ` ${qHead.slice(4)}` : ''}`
    variant = qwenMatch[2] ? qwenMatch[2].split('-').map(titleSegment).join(' ') : family
  } else if (glmMatch) {
    family = `GLM-${glmMatch[1]}`
    variant = glmMatch[2] ? glmMatch[2].split('-').map(titleSegment).join(' ') : family
  } else if (deepseekMatch) {
    family = 'DeepSeek'
    variant = deepseekMatch[1]!
  } else if (kimiMatch) {
    family = 'Kimi'
    variant = kimiMatch[1]!
  } else if (grokMatch) {
    family = `Grok ${grokMatch[1]}`
    variant = grokMatch[2] ? grokMatch[2].split('-').map(titleSegment).join(' ') : family
  } else if (minimaxMatch) {
    family = 'MiniMax'
    variant = minimaxMatch[1]!
  } else {
    const dash = bareId.indexOf('-')
    if (dash > 0 && dash < bareId.length - 1) {
      family = bareId.slice(0, dash)
      variant = bareId.slice(dash + 1)
    } else {
      family = bareId
      variant = bareId
    }
  }

  const modelBrandKey = brandKeyForModelFamily(bareId) ?? brandKeyForModelFamily(family)
  const brandKey =
    modelBrandKey ?? (vendorKey ? resolveBrandKey(vendorKey) : null) ?? defaultBrandKey

  return {
    model,
    variant,
    family,
    vendorKey,
    vendorName,
    brandKey,
    modelBrandKey,
  }
}

export function groupModelsIntoFamilies(
  models: readonly ProviderModel[],
  defaultBrandKey: string | null = null,
): ModelFamilyGroup[] {
  const byFamily = new Map<string, ModelFamilyGroup>()
  for (const model of models) {
    const item = parseModelFamilyAndVariant(model, defaultBrandKey)
    const key = item.family.toLowerCase()
    const existing = byFamily.get(key)
    if (existing) {
      existing.items.push(item)
    } else {
      byFamily.set(key, {
        key,
        name: item.family,
        brandKey: item.brandKey,
        items: [item],
      })
    }
  }
  return [...byFamily.values()]
}

export function groupModelsByVendor(
  models: readonly ProviderModel[],
  defaultBrandKey: string | null = null,
): ModelVendorGroup[] | null {
  const items = models.map((m) => parseModelFamilyAndVariant(m, defaultBrandKey))
  const vendorKeys = new Set(items.map((i) => i.vendorKey).filter((v): v is string => Boolean(v)))
  if (vendorKeys.size < 2) return null

  const canonicalInferredKey = (brand: string): string => {
    if (brand === 'claude' && vendorKeys.has('anthropic')) return 'anthropic'
    if (brand === 'qwen' && vendorKeys.has('bailian')) return 'bailian'
    return brand
  }

  const byVendor = new Map<
    string,
    { name: string; brandKey: string | null; modelBrands: Set<string>; models: ProviderModel[] }
  >()
  for (const item of items) {
    const inferredKey =
      item.vendorKey ?? (item.modelBrandKey ? canonicalInferredKey(item.modelBrandKey) : null)
    const vKey = inferredKey ?? 'other'
    const vName =
      item.vendorName ??
      (inferredKey ? (VENDOR_DISPLAY_NAMES[inferredKey] ?? titleSegment(inferredKey)) : 'Other')
    const existing = byVendor.get(vKey)
    if (existing) {
      existing.models.push(item.model)
      if (item.modelBrandKey) existing.modelBrands.add(item.modelBrandKey)
    } else {
      const modelBrands = new Set<string>()
      if (item.modelBrandKey) modelBrands.add(item.modelBrandKey)
      byVendor.set(vKey, {
        name: vName,
        brandKey: resolveBrandKey(vKey),
        modelBrands,
        models: [item.model],
      })
    }
  }

  const groups: ModelVendorGroup[] = [...byVendor.entries()].map(([key, data]) => {
    const effectiveBrandKey =
      data.brandKey ?? (data.modelBrands.size === 1 ? [...data.modelBrands][0]! : null)
    const families = groupModelsIntoFamilies(data.models, effectiveBrandKey)
    const selectedCount = data.models.filter((m) => m.enabled).length
    return {
      key,
      name: data.name,
      brandKey: effectiveBrandKey,
      families,
      totalCount: data.models.length,
      selectedCount,
    }
  })

  // Vendors with selected models come first, then larger catalogs.
  groups.sort((a, b) => {
    const aHas = a.selectedCount > 0 ? 0 : 1
    const bHas = b.selectedCount > 0 ? 0 : 1
    if (aHas !== bHas) return aHas - bHas
    return b.totalCount - a.totalCount
  })
  return groups
}

export type ModelPickerFilterTab = 'all' | 'sel' | 'new'

export function filterProviderModels(
  models: readonly ProviderModel[],
  query: string,
  tab: ModelPickerFilterTab,
): ProviderModel[] {
  const q = query.trim().toLowerCase()
  return models.filter((m) => {
    if (tab === 'sel' && !m.enabled) return false
    if (tab === 'new' && !m.isNew) return false
    if (!q) return true
    return m.id.toLowerCase().includes(q) || (m.name?.toLowerCase().includes(q) ?? false)
  })
}

/** Opens an external provider console or dashboard URL in the user's browser. */
export function openExternalUrl(url: string): void {
  if (!url) return
  window.open(url, '_blank', 'noopener,noreferrer')
}

export interface BalanceSpecDraft {
  reader: string
  url: string
  jsonPath: string
  currency: string
  scale: string
}

export function emptyBalanceSpecDraft(): BalanceSpecDraft {
  return { reader: '', url: '', jsonPath: '', currency: '', scale: '' }
}

export function balanceSpecToDraft(spec: ProviderBalanceSpec | null | undefined): BalanceSpecDraft {
  if (!spec) return emptyBalanceSpecDraft()
  return {
    reader: spec.reader,
    url: spec.url ?? '',
    jsonPath: spec.jsonPath ?? '',
    currency: spec.currency ?? '',
    scale: spec.scale !== undefined ? String(spec.scale) : '',
  }
}

export function isValidBalanceHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    if (parsed.username || parsed.password) return false
    return Boolean(parsed.hostname)
  } catch {
    return false
  }
}

export function isBalanceSpecDraftValid(draft: BalanceSpecDraft): boolean {
  if (!draft.reader) return true
  const url = draft.url.trim()
  if (url && !isValidBalanceHttpUrl(url)) return false
  const scaleRaw = draft.scale.trim()
  if (scaleRaw) {
    const scale = Number(scaleRaw)
    if (!Number.isFinite(scale) || scale <= 0 || scale > PROVIDER_MAX_BALANCE_SCALE) return false
  }
  if (draft.reader === 'custom') {
    if (!url) return false
    if (!parseBalanceJsonPath(draft.jsonPath)) return false
  }
  return true
}

export function draftToBalanceSpec(draft: BalanceSpecDraft): ProviderBalanceSpec | null {
  if (!draft.reader) return null
  const url = draft.url.trim()
  const jsonPath = draft.jsonPath.trim()
  const currency = draft.currency.trim().toUpperCase()
  const scaleRaw = draft.scale.trim()
  const scale = scaleRaw ? Number(scaleRaw) : undefined

  const spec: ProviderBalanceSpec = { reader: draft.reader }
  if (url) spec.url = url
  if (draft.reader === 'custom' && jsonPath) spec.jsonPath = jsonPath
  if (currency) spec.currency = currency
  if (
    scale !== undefined &&
    Number.isFinite(scale) &&
    scale > 0 &&
    scale <= PROVIDER_MAX_BALANCE_SCALE
  ) {
    spec.scale = scale
  }
  return spec
}

export interface QuotaSpecDraft {
  mode: '' | Exclude<ProviderQuotaMode, 'off'>
  url: string
}

export function emptyQuotaSpecDraft(): QuotaSpecDraft {
  return { mode: '', url: '' }
}

export function quotaSpecToDraft(spec: ProviderQuotaSpec | null | undefined): QuotaSpecDraft {
  if (!spec || spec.mode === 'off') return emptyQuotaSpecDraft()
  return {
    mode: spec.mode,
    url: spec.url ?? '',
  }
}

export function isQuotaSpecDraftValid(draft: QuotaSpecDraft): boolean {
  if (!draft.mode) return true
  const url = draft.url.trim()
  if (draft.mode === 'kettu-v1') {
    return url.length > 0 && isValidBalanceHttpUrl(url)
  }
  return url === '' || isValidBalanceHttpUrl(url)
}

export function draftToQuotaSpec(draft: QuotaSpecDraft): ProviderQuotaSpec | null {
  if (!draft.mode) return null
  const url = draft.url.trim()
  return {
    mode: draft.mode,
    ...(url ? { url } : {}),
  }
}
