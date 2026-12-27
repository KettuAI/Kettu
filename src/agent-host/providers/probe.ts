// Connectivity testing, single-address 3-protocol detection, and `/v1/models` sync
// for model providers and local gateways. Gemini endpoints are tested when configured, never
// detected from a single address.

import {
  PROVIDER_PROTOCOLS,
  isLocalEndpoints,
  isLoopbackUrl,
  isModelReasoningLevel,
  isProviderProtocol,
  normalizeProtocolEndpointUrl,
  normalizeProviderEndpoints,
  splitGeminiEndpoint,
  type ModelPrice,
  type ModelReasoningLevel,
  type ProviderAuthKind,
  type ProviderDiscoveredModel,
  type ProviderEndpoints,
  type ProviderErrorKind,
  type ProviderProbeMode,
  type ProviderProtocol,
  type ProviderProtocolTestResult,
  type ProviderTestOutcome,
  type ProviderTestResult,
} from '@shared/providers'
import { createRedactor } from '@shared/log/redact'
import { hostFetch } from '../network'
import type { Fetch } from '../proxy-fetch'
import { readLimited } from '../registry'
import { isValidModelId } from './backup'
import { listedModelId, realModelId } from './disguised-ids'
import { readModelPages } from './model-list-pages'
import { createProviderProbeFetch, isProviderRedirectError } from './probe-fetch'

const PROBE_TIMEOUT_MS = 15_000
const LOCAL_MODELS_REFRESH_TIMEOUT_MS = 5_000
const REMOTE_MODELS_REFRESH_TIMEOUT_MS = 10_000
const MAX_MODELS_RESPONSE_BYTES = 2 * 1024 * 1024
const MAX_ERROR_BODY_BYTES = 4 * 1024
const ANTHROPIC_VERSION = '2023-06-01'
/** The protocols a single address is probed for. */
const DETECTED_PROTOCOLS = ['anthropic', 'chat', 'responses'] as const
/** Google lists 50 models a page by default; 1000 is its largest page. */
const GEMINI_MODELS_PAGE_SIZE = 1000
const OPENAI_VERSIONED_PATH_RE = /\/v\d+(?:beta\d*)?(?:\/openai)?$/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function rewriteEndpointPath(
  rawUrl: string,
  transform: (pathname: string) => string,
  extraQuery?: Readonly<Record<string, string>>,
): string {
  const trimmed = rawUrl.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    const fallback = transform(trimmed.replace(/\/+$/, ''))
    if (!extraQuery) return fallback
    const params = new URLSearchParams(extraQuery).toString()
    return params ? `${fallback}${fallback.includes('?') ? '&' : '?'}${params}` : fallback
  }
  const nextPath = transform(parsed.pathname.replace(/\/+$/, '')).replace(/\/+$/, '')
  const normalizedPath = nextPath && !nextPath.startsWith('/') ? `/${nextPath}` : nextPath
  let search = parsed.search
  if (extraQuery) {
    const existing = new URLSearchParams(search)
    const added: string[] = []
    for (const [key, value] of Object.entries(extraQuery)) {
      if (!existing.has(key)) {
        added.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
      }
    }
    if (added.length > 0) {
      search = search ? `${search}&${added.join('&')}` : `?${added.join('&')}`
    }
  }
  const auth =
    parsed.username || parsed.password
      ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@`
      : ''
  return `${parsed.protocol}//${auth}${parsed.host}${normalizedPath}${search}${parsed.hash}`
}

/** Builds the `/models` URL from a protocol base URL. */
export function modelsEndpointUrl(baseUrl: string, protocol: ProviderProtocol): string {
  const normalized = normalizeProtocolEndpointUrl(baseUrl, protocol)
  if (protocol === 'gemini') {
    const { base: root, version } = splitGeminiEndpoint(normalized)
    return rewriteEndpointPath(root, (pathname) => `${pathname}/${version}/models`, {
      pageSize: String(GEMINI_MODELS_PAGE_SIZE),
    })
  }
  if (protocol === 'anthropic') {
    return rewriteEndpointPath(normalized, (pathname) =>
      pathname.endsWith('/v1') ? `${pathname}/models` : `${pathname}/v1/models`,
    )
  }
  return rewriteEndpointPath(normalized, (pathname) =>
    OPENAI_VERSIONED_PATH_RE.test(pathname) ? `${pathname}/models` : `${pathname}/v1/models`,
  )
}

/** Builds the inference endpoint URL for a protocol probe; Gemini names the model in its path. */
export function inferenceEndpointUrl(
  baseUrl: string,
  protocol: ProviderProtocol,
  model = 'test',
): string {
  const normalized = normalizeProtocolEndpointUrl(baseUrl, protocol)
  switch (protocol) {
    case 'gemini': {
      const { base: root, version } = splitGeminiEndpoint(normalized)
      return rewriteEndpointPath(
        root,
        (pathname) => `${pathname}/${version}/models/${encodeURIComponent(model)}:generateContent`,
      )
    }
    case 'anthropic':
      return rewriteEndpointPath(normalized, (pathname) =>
        pathname.endsWith('/v1') ? `${pathname}/messages` : `${pathname}/v1/messages`,
      )
    case 'chat':
      return rewriteEndpointPath(normalized, (pathname) => `${pathname}/chat/completions`)
    case 'responses':
      return rewriteEndpointPath(normalized, (pathname) => `${pathname}/responses`)
  }
}

/**
 * Derives candidate per-protocol base URLs from one user-entered address.
 * Strips pasted endpoint suffixes like `/v1/messages`, `/v1/chat/completions`, `/v1/responses`, or `/v1/models`.
 */
export function deriveProtocolEndpointsFromBaseUrl(rawBaseUrl: string): {
  anthropic: string
  chat: string
  responses: string
  modelsUrl: string
} {
  const cleanPath = (pathname: string): string =>
    pathname
      .replace(/\/+$/, '')
      .replace(/\/v1\/(?:messages|chat\/completions|responses|models)$/i, '/v1')
      .replace(/\/(?:messages|chat\/completions|responses|models)$/i, '')
      .replace(/\/+$/, '')

  const openaiBase = rewriteEndpointPath(rawBaseUrl, (pathname) => {
    const cleaned = cleanPath(pathname)
    return OPENAI_VERSIONED_PATH_RE.test(cleaned) ? cleaned : `${cleaned}/v1`
  })
  const anthropicBase = rewriteEndpointPath(rawBaseUrl, (pathname) => {
    const cleaned = cleanPath(pathname)
    return /\/v1$/i.test(cleaned) ? cleaned.replace(/\/v1$/i, '') : cleaned
  })

  return {
    anthropic: anthropicBase,
    chat: openaiBase,
    responses: openaiBase,
    modelsUrl: rewriteEndpointPath(openaiBase, (pathname) => `${pathname}/models`),
  }
}

export function buildProviderAuthHeaders(
  protocol: ProviderProtocol,
  authKind: ProviderAuthKind,
  apiKey: string | null,
  extraHeaders?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { ...(extraHeaders ?? {}) }
  if (protocol === 'anthropic' && !hasHeader(headers, 'anthropic-version')) {
    headers['anthropic-version'] = ANTHROPIC_VERSION
  }
  if (protocol === 'gemini') {
    if (apiKey) headers['x-goog-api-key'] = apiKey
    return headers
  }
  if (!apiKey || authKind === 'none') return headers
  if (authKind === 'x-api-key') {
    headers['x-api-key'] = apiKey
  } else {
    headers['Authorization'] = `Bearer ${apiKey}`
  }
  return headers
}

function hasHeader(headers: Record<string, string>, target: string): boolean {
  const lower = target.toLowerCase()
  return Object.keys(headers).some((key) => key.toLowerCase() === lower)
}

function areHeadersEqual(
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): boolean {
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (a[key] !== b[key]) return false
  }
  return true
}

function sanitizeErrorText(text: string, apiKey: string | null): string {
  const redact = createRedactor({
    secrets: () => (apiKey ? [apiKey] : []),
  })
  return redact(text).slice(0, 500)
}

function parsePositiveInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value
  return null
}

/** A price per token, in dollars, as the decimal text or number a listing gives; per million here. */
function perMillion(value: unknown): number | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return undefined
  const amount = Number(value)
  // A router that picks the model itself answers -1.
  if (!Number.isFinite(amount) || amount < 0) return undefined
  return Number((amount * 1_000_000).toPrecision(9))
}

/** What a listing with `pricing: { prompt, completion }` charges for a model. */
function listedPrice(value: unknown): ModelPrice | null {
  if (!isRecord(value)) return null
  const input = perMillion(value.prompt)
  const output = perMillion(value.completion)
  if (input === undefined || output === undefined) return null
  const cacheRead = perMillion(value.input_cache_read)
  const cacheWrite = perMillion(value.input_cache_write)
  return {
    currency: 'USD',
    input,
    output,
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
  }
}

function extractDiscoveredModels(body: unknown): ProviderDiscoveredModel[] | null {
  let list: unknown[] | null = null
  if (Array.isArray(body)) {
    list = body
  } else if (isRecord(body)) {
    if (Array.isArray(body.data)) list = body.data
    else if (Array.isArray(body.models)) list = body.models
  }
  if (!list) return null
  const seen = new Set<string>()
  const out: ProviderDiscoveredModel[] = []
  for (const item of list) {
    if (!isRecord(item)) continue
    // Gemini lists `models/<id>` names, including models that cannot generate content; Google's
    // OpenAI-compatible listing uses the same prefix on its ids.
    const geminiListing =
      typeof item.id !== 'string' &&
      typeof item.name === 'string' &&
      item.name.startsWith('models/')
    const rawId = geminiListing ? (item.name as string) : item.id
    if (typeof rawId !== 'string') continue
    if (
      geminiListing &&
      Array.isArray(item.supportedGenerationMethods) &&
      !item.supportedGenerationMethods.includes('generateContent')
    ) {
      continue
    }
    const id = rawId
      .trim()
      .replace(/^models\//, '')
      .trim()
    if (!isValidModelId(id) || seen.has(id)) continue
    seen.add(id)
    const contextWindow =
      parsePositiveInt(item.context_window) ??
      parsePositiveInt(item.contextWindow) ??
      parsePositiveInt(item.context_length) ??
      parsePositiveInt(item.max_context_length) ??
      parsePositiveInt(item.max_input_tokens) ??
      parsePositiveInt(item.inputTokenLimit) ??
      null
    const maxOutputTokens =
      parsePositiveInt(item.max_output_tokens) ??
      parsePositiveInt(item.maxOutputTokens) ??
      parsePositiveInt(item.max_completion_tokens) ??
      parsePositiveInt(item.outputTokenLimit)
    const displayName =
      typeof item.display_name === 'string'
        ? item.display_name
        : typeof item.displayName === 'string'
          ? item.displayName
          : ''
    const name =
      displayName.trim().length > 0
        ? displayName.trim()
        : !geminiListing &&
            typeof item.name === 'string' &&
            item.name.trim().length > 0 &&
            item.name.trim() !== id
          ? item.name.trim()
          : undefined
    const reasoning =
      typeof item.reasoning === 'boolean'
        ? item.reasoning
        : typeof item.supports_reasoning === 'boolean'
          ? item.supports_reasoning
          : typeof item.thinking === 'boolean'
            ? item.thinking
            : undefined
    let reasoningLevels: ModelReasoningLevel[] | undefined
    if (Array.isArray(item.reasoning_levels)) {
      const known = item.reasoning_levels.filter(isModelReasoningLevel)
      // A level Kettu does not know leaves the others; only such levels tell nothing.
      if (known.length > 0 || item.reasoning_levels.length === 0) {
        reasoningLevels = [...new Set(known)]
      }
    }
    let protocols: ProviderProtocol[] | undefined
    if (Array.isArray(item.protocols) && item.protocols.every(isProviderProtocol)) {
      const unique = [...new Set(item.protocols)]
      if (unique.length > 0) protocols = unique
    }
    const price = listedPrice(item.pricing)
    out.push({
      id,
      ...(name ? { name } : {}),
      ...(price ? { price } : {}),
      contextWindow,
      ...(maxOutputTokens !== null ? { maxOutputTokens } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(reasoningLevels ? { reasoningLevels } : {}),
      ...(protocols ? { protocols } : {}),
    })
  }
  return out
}

const INSUFFICIENT_BALANCE_BODY_RE =
  /insufficient[_\s-]?(?:account[_\s-]?)?(?:balance|quota|credit)|quota[_\s-]?exceeded|out of credits|pre-?deduct.*quota|余额不足|额度不足|预扣费额度失败/i

const REGION_BLOCKED_BODY_RE =
  /\bregion_unavailable\b|\bunsupported_country|\bunsupported_location\b|\blocation is not supported\b|\b(?:unavailable|unsupported|not\s+(?:currently\s+)?(?:available|supported|allowed))\s+(?:in|from)\s+(?:your|unsupported)\s+(?:current\s+)?(?:countr|region|location|territor)|(?:当前|所在|您的|你的)的?(?:国家|地区)[^\n。！？；;]{0,16}(?:不可用|不支持|无法使用|未开放|受限)|不支持[^\n。！？；;]{0,8}所在的?(?:国家|地区)/i

/**
 * Whether the server refused where the request came from, usually the exit of a proxy. It answers so
 * before it looks at the key; Google does it with 400.
 */
function isRegionRefusal(status: number, bodyText: string): boolean {
  return (
    (status === 400 || status === 403 || status === 451) && REGION_BLOCKED_BODY_RE.test(bodyText)
  )
}

function classifyHttpError(
  status: number,
  bodyText: string,
): {
  outcome: ProviderTestOutcome
  errorKind: ProviderErrorKind
} {
  if (isRegionRefusal(status, bodyText)) return { outcome: 'error', errorKind: 'region_blocked' }
  if (status === 401) return { outcome: 'auth_error', errorKind: 'auth_invalid' }
  if (status === 402) return { outcome: 'error', errorKind: 'insufficient_balance' }
  if (status === 403) {
    if (INSUFFICIENT_BALANCE_BODY_RE.test(bodyText)) {
      return { outcome: 'error', errorKind: 'insufficient_balance' }
    }
    return { outcome: 'auth_error', errorKind: 'auth_forbidden' }
  }
  if (status === 429) return { outcome: 'error', errorKind: 'rate_limited' }
  if (status === 404) return { outcome: 'no_models_endpoint', errorKind: 'invalid_address' }
  if (status === 400 || status === 422) {
    if (
      /invalid[_\s-]?api[_\s-]?key|unauthorized|authentication[_\s-]?error|incorrect api key/i.test(
        bodyText,
      )
    ) {
      return { outcome: 'auth_error', errorKind: 'auth_invalid' }
    }
    if (INSUFFICIENT_BALANCE_BODY_RE.test(bodyText)) {
      return { outcome: 'error', errorKind: 'insufficient_balance' }
    }
  }
  return { outcome: 'error', errorKind: 'error' }
}

export const NON_CHAT_MODEL_RE =
  /(?:^|[/:_.-])(?:text-embedding|embedding|embed|rerank|whisper|tts|transcribe|realtime|gpt-audio|audio-preview|gpt-3\.5-turbo-instruct|dall-e|gpt-image|chatgpt-image|imagine-image|imagine-video|image-gen|imagen|veo(?=$|[/:_.-]|\d)|moderation|omni-moderation|sora|suno|midjourney|flux|ideogram|recraft|kling(?=$|[/:_.-]|\d)|stable-diffusion|sdxl|seedream|seedance|bge-|m3e-|jina-embeddings|(?:image|video)(?=$|[/:_.-]))/i

const MAX_PROBE_MODEL_ATTEMPTS = 3

const MODEL_SPECIFIC_PROBE_ERROR_RE =
  /(?:\bmodel\b[^\n]{0,120}\b(?:is\s+only\s+supported\s+on|only\s+supports?|does\s+not\s+support|doesn't\s+support|(?:is\s+)?not\s+supported(?:\s+(?:on|for|by|in))?|cannot\s+be\s+used\s+(?:with|on|for)|not\s+found|does\s+not\s+exist|unavailable|not\s+allowed|unauthorized|forbidden)\b|\bnot\s+a\s+chat\s+model\b|\bmodel_not_found\b|\b(?:only\s+supported\s+on|use)\s+\/(?:v\d+\/)?(?:images|audio|embeddings|moderations|videos|realtime|completions)\b|\b(?:no\s+available\s+channel|unknown\s+provider)\s+for\s+model\b|(?:该令牌无权使用模型|无权使用模型|不支持(?:该|此)?模型|模型[^\n。！？；;]{0,32}(?:不存在|不可用|不支持|仅支持|未开放)))/i

function looksModelSpecificProbeError(bodyText: string): boolean {
  return MODEL_SPECIFIC_PROBE_ERROR_RE.test(bodyText)
}

export interface ProbePreferredModel {
  id: string
  enabled?: boolean
  protocols?: readonly ProviderProtocol[]
  missingUpstream?: boolean
}

function matchesProtocolAffinity(protocol: ProviderProtocol, modelId: string): boolean {
  if (protocol === 'anthropic') return /claude/i.test(modelId)
  if (protocol === 'responses') return /(?:^|\/)(?:gpt-|o[1-9](?:[-.]|$)|codex)/i.test(modelId)
  if (protocol === 'gemini') return /gemini/i.test(modelId)
  return !/claude/i.test(modelId)
}

/**
 * Builds an ordered list of candidate model ids suited to the target protocol for zero-token
 * inference probing. Non-chat models (embeddings, audio/realtime, image/video generators) are
 * excluded whenever any generative chat model exists; enabled configured models are preferred
 * over arbitrary `/v1/models` order while keeping protocol affinity.
 */
export function pickProbeModelsForProtocol(
  protocol: ProviderProtocol,
  models: readonly ProviderDiscoveredModel[],
  options?: Pick<ProbeProviderOptions, 'modelId' | 'preferredModels'>,
): string[] {
  const preferredOrder: ProbePreferredModel[] = []
  const preferredById = new Map<string, ProbePreferredModel>()
  const addPreferred = (entry: ProbePreferredModel): void => {
    const id = entry.id.trim()
    if (!id || preferredById.has(id)) return
    const normalized: ProbePreferredModel = { ...entry, id }
    preferredById.set(id, normalized)
    preferredOrder.push(normalized)
  }

  const explicitModelId = options?.modelId?.trim() || ''
  if (explicitModelId) addPreferred({ id: explicitModelId })
  for (const model of options?.preferredModels ?? []) {
    if (model.enabled === false || model.missingUpstream) continue
    addPreferred(model)
  }

  const source: readonly { id: string; protocols?: readonly ProviderProtocol[] }[] =
    models.length > 0 ? models : preferredOrder
  if (source.length === 0) return []

  const generative = source.filter((m) => !NON_CHAT_MODEL_RE.test(m.id))
  const pool = generative.length > 0 ? generative : source

  const effectiveProtocols = (entry: {
    id: string
    protocols?: readonly ProviderProtocol[]
  }): readonly ProviderProtocol[] | undefined => {
    if (entry.protocols && entry.protocols.length > 0) return entry.protocols
    const pref = preferredById.get(entry.id)
    if (pref?.protocols && pref.protocols.length > 0) return pref.protocols
    return undefined
  }

  const excludesProtocol = (entry: {
    id: string
    protocols?: readonly ProviderProtocol[]
  }): boolean => {
    const protos = effectiveProtocols(entry)
    return Boolean(protos && !protos.includes(protocol))
  }

  const includesProtocolExplicitly = (entry: {
    id: string
    protocols?: readonly ProviderProtocol[]
  }): boolean => {
    const protos = effectiveProtocols(entry)
    return Boolean(protos?.includes(protocol))
  }

  const out: string[] = []
  const seen = new Set<string>()
  const push = (id: string): void => {
    if (!seen.has(id)) {
      seen.add(id)
      out.push(id)
    }
  }

  const poolById = new Map(pool.map((entry) => [entry.id, entry]))
  const preferredInPool: { id: string; protocols?: readonly ProviderProtocol[] }[] = []
  for (const pref of preferredOrder) {
    const entry = poolById.get(pref.id)
    if (entry) preferredInPool.push(entry)
  }

  if (explicitModelId && !NON_CHAT_MODEL_RE.test(explicitModelId)) {
    const hintEntry = poolById.get(explicitModelId) ?? { id: explicitModelId }
    if (!excludesProtocol(hintEntry)) push(explicitModelId)
  }

  for (const m of preferredInPool) {
    if (includesProtocolExplicitly(m)) push(m.id)
  }
  for (const m of pool) {
    if (includesProtocolExplicitly(m)) push(m.id)
  }
  for (const m of preferredInPool) {
    if (!excludesProtocol(m) && matchesProtocolAffinity(protocol, m.id)) push(m.id)
  }
  for (const m of pool) {
    if (!excludesProtocol(m) && matchesProtocolAffinity(protocol, m.id)) push(m.id)
  }
  for (const m of preferredInPool) {
    if (!excludesProtocol(m)) push(m.id)
  }
  for (const m of pool) {
    if (!excludesProtocol(m)) push(m.id)
  }
  for (const m of pool) {
    push(m.id)
  }

  return out
}

/**
 * Picks a discovered model id suited to the target protocol for zero-token inference probing.
 * Sending `{ model }` (still missing `messages`/`input`) avoids 403/503 rejections from relays
 * whose token/group middleware validates the requested model before schema validation.
 */
export function pickProbeModelForProtocol(
  protocol: ProviderProtocol,
  models: readonly ProviderDiscoveredModel[],
  options?: Pick<ProbeProviderOptions, 'modelId' | 'preferredModels'>,
): string | undefined {
  return pickProbeModelsForProtocol(protocol, models, options)[0]
}

const UNSUPPORTED_ENDPOINT_EN_RE =
  /\b(?:404|not found|(?:unknown|unsupported|invalid|disabled|deprecated|removed|unavailable)\s+(?:path|endpoint|route|api|protocol|interface)|(?:endpoint|path|route|api|protocol|interface)\s+(?:is\s+|has\s+been\s+)?(?:not\s+supported|unsupported|disabled|deprecated|removed|unavailable|closed)|(?:does\s+not|doesn't|do\s+not)\s+support\s+(?:this\s+|the\s+)?(?:endpoint|path|route|api|protocol|\/v\d+\/\S+)|\/v\d+\/(?:chat\/completions|responses|messages)\b[^.\n]{0,60}\b(?:not\s+supported|unsupported|disabled|deprecated|removed|unavailable))\b/i

const UNSUPPORTED_ENDPOINT_ZH_PREFIX_RE =
  /(?:已停用|停用|已禁用|禁用|已关闭|已關閉|已下线|已下線|已废弃|已廢棄|不支持|不支援|暂不支持|暫不支援|未开放|未開放|未启用|未啟用|无效|無效|未知)[^\n。！？；;,.，]{0,24}(?:接口|介面|端点|端點|路径|路徑|路由|协议|協議|API|\/v\d+\/(?:chat\/completions|responses|messages)|chat\/completions|\/responses|\/messages)/i

const UNSUPPORTED_ENDPOINT_ZH_SUFFIX_RE =
  /(?:接口|介面|端点|端點|路径|路徑|路由|协议|協議|API|\/v\d+\/(?:chat\/completions|responses|messages)|chat\/completions|\/responses|\/messages)[^\n。！？；;,.，]{0,24}(?:已停用|已禁用|已关闭|已關閉|已下线|已下線|已废弃|已廢棄|不可用|不存在|不支持|不支援|暂不支持|暫不支援|未开放|未開放|未启用|未啟用|未实现|未實現)/i

const UNSUPPORTED_ENDPOINT_ZH_REDIRECT_RE =
  /(?:请改用|請改用|请使用|請使用|改用|仅支持|僅支援|仅开放|僅開放)\s*`?\/(?:v\d+\/)?(?:chat\/completions|responses|messages)\b/i

function looksUnsupportedBody(bodyText: string): boolean {
  return (
    UNSUPPORTED_ENDPOINT_EN_RE.test(bodyText) ||
    UNSUPPORTED_ENDPOINT_ZH_PREFIX_RE.test(bodyText) ||
    UNSUPPORTED_ENDPOINT_ZH_SUFFIX_RE.test(bodyText) ||
    UNSUPPORTED_ENDPOINT_ZH_REDIRECT_RE.test(bodyText)
  )
}

function looksLikeAuthBody(bodyText: string): boolean {
  return /invalid[_\s-]?api[_\s-]?key|unauthorized|authentication[_\s-]?error|incorrect api key|missing[_\s-]?(?:api[_\s-]?key|authorization)/i.test(
    bodyText,
  )
}

const VALIDATION_ERROR_CODES: ReadonlySet<unknown> = new Set([
  'invalid_request',
  'invalid_request_error',
])

const MISSING_PROBE_FIELD_RE =
  /\b(?:messages|input)\b['"`]?:?\s+(?:field\s+|parameter\s+)?(?:(?:is|are)\s+)?(?:required|missing)\b|\bmissing\s+(?:required\s+)?(?:(?:field|param|parameter|argument)s?\b:?\s*)?['"`]?(?:messages|input)\b|缺少(?:必填|必要|必需)?(?:的)?(?:字段|参数)?[:：]?\s*['"`]?(?:messages|input)\b/i

const ACCOUNT_ERROR_RE =
  /authenti|authoriz|\bapi[_\s-]?key\b|\btoken\b|credential|permission|forbidden|access denied|balance|quota|credit|billing|payment|令牌|密钥|鉴权|认证|权限|余额|额度|欠费/i

/**
 * Whether an HTTP 500 body plainly says the probe's own missing `messages`/`input` was rejected.
 * Some relays answer a failed parameter check with 500; anything ambiguous stays a failure.
 */
function isValidationErrorBody(bodyText: string): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(bodyText)
  } catch {
    return false
  }
  if (!isRecord(parsed)) return false
  const error = isRecord(parsed.error) ? parsed.error : parsed
  const message = [error.message, parsed.error, parsed.message].find(
    (value) => typeof value === 'string',
  )
  if (!VALIDATION_ERROR_CODES.has(error.code) && !MISSING_PROBE_FIELD_RE.test(message ?? '')) {
    return false
  }
  return !(
    ACCOUNT_ERROR_RE.test(bodyText) ||
    looksLikeAuthBody(bodyText) ||
    INSUFFICIENT_BALANCE_BODY_RE.test(bodyText) ||
    looksUnsupportedBody(bodyText) ||
    looksModelSpecificProbeError(bodyText)
  )
}

const HTML_CONTENT_TYPE_RE = /\b(?:text\/html|application\/xhtml\+xml)\b/i
const HTML_DOCUMENT_BODY_RE = /^\s*<(?:!doctype|html)\b/i
const HTML_PROBE_ERROR_MESSAGE = 'Endpoint returned an HTML page instead of an API response.'

function hasHtmlContentType(response: Response): boolean {
  const contentType = response.headers.get('content-type') ?? ''
  return HTML_CONTENT_TYPE_RE.test(contentType)
}

function looksLikeHtmlResponse(response: Response, bodyText: string): boolean {
  return hasHtmlContentType(response) || HTML_DOCUMENT_BODY_RE.test(bodyText)
}

function requiresInferenceVerificationAfterModels(
  protocol: ProviderProtocol,
  baseUrl: string,
): boolean {
  if (protocol !== 'chat' && protocol !== 'responses') return false
  try {
    const cleanPath = new URL(baseUrl).pathname.replace(/\/+$/, '')
    return !OPENAI_VERSIONED_PATH_RE.test(cleanPath)
  } catch {
    return false
  }
}

function classifyNetworkFailure(
  error: unknown,
  isLocal: boolean,
): {
  errorKind: ProviderErrorKind
  message: string
} {
  const err = error as Error & { code?: string; cause?: { code?: string } }
  const code = err?.code ?? err?.cause?.code ?? ''
  const rawMessage = err?.message ?? 'Connection failed'
  if (isProviderRedirectError(error)) {
    return { errorKind: 'invalid_address', message: rawMessage }
  }
  if (isLocal) {
    return {
      errorKind: 'not_running',
      message: 'Local gateway is not running or could not be reached.',
    }
  }
  if (
    err?.name === 'TimeoutError' ||
    err?.name === 'AbortError' ||
    code === 'ETIMEDOUT' ||
    /timed? out|abort/i.test(rawMessage)
  ) {
    return {
      errorKind: 'timeout',
      message: rawMessage,
    }
  }
  return {
    errorKind: 'timeout',
    message: rawMessage,
  }
}

function mergeDiscoveredModels(
  base: ProviderDiscoveredModel[],
  incoming: readonly ProviderDiscoveredModel[],
): ProviderDiscoveredModel[] {
  if (incoming.length === 0) return base
  const seen = new Set(base.map((m) => m.id))
  const out = [...base]
  for (const model of incoming) {
    if (!seen.has(model.id)) {
      seen.add(model.id)
      out.push(model)
    }
  }
  return out
}

/** Picks the preferred protocol endpoint to probe when running minimal_request mode. */
function pickProbeTarget(
  endpoints: ProviderEndpoints,
): { protocol: ProviderProtocol; baseUrl: string } | null {
  for (const protocol of ['chat', 'responses', 'anthropic', 'gemini'] as const) {
    const url = endpoints[protocol]?.trim()
    if (url) return { protocol, baseUrl: url }
  }
  return null
}

export interface ProbeProviderOptions {
  baseUrl?: string
  endpoints?: ProviderEndpoints
  authKind: ProviderAuthKind
  headers?: Record<string, string>
  apiKey: string | null
  modelId?: string
  preferredModels?: readonly ProbePreferredModel[]
  probeMode?: ProviderProbeMode
  timeoutMs?: number
  fetch?: Fetch
}

async function runMinimalProbe(
  target: { protocol: ProviderProtocol; baseUrl: string },
  options: ProbeProviderOptions,
  isLocal: boolean,
): Promise<ProviderTestResult> {
  const started = Date.now()
  const model = options.modelId || 'test'
  const url = inferenceEndpointUrl(target.baseUrl, target.protocol, model)
  const effectiveAuthKind = isLocal && !options.apiKey ? 'none' : options.authKind
  const headers: Record<string, string> = {
    ...buildProviderAuthHeaders(
      target.protocol,
      effectiveAuthKind,
      options.apiKey,
      options.headers,
    ),
    'content-type': 'application/json',
  }
  const payload =
    target.protocol === 'gemini'
      ? {
          contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
          generationConfig: { maxOutputTokens: 1 },
        }
      : target.protocol === 'anthropic'
        ? { model, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }
        : target.protocol === 'responses'
          ? { model, input: 'hi', max_output_tokens: 1 }
          : { model, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }

  try {
    const response = await createProviderProbeFetch(options.fetch ?? hostFetch)(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(options.timeoutMs ?? PROBE_TIMEOUT_MS),
    })
    const latencyMs = Date.now() - started
    const bodyText = (await readLimited(response, MAX_ERROR_BODY_BYTES)) ?? ''
    if (
      response.status === 401 ||
      response.status === 403 ||
      response.status === 402 ||
      response.status === 429 ||
      isRegionRefusal(response.status, bodyText)
    ) {
      const classified = classifyHttpError(response.status, bodyText)
      return {
        outcome: classified.outcome,
        errorKind: classified.errorKind,
        isLocal,
        latencyMs,
        models: [],
        httpStatus: response.status,
        message: sanitizeErrorText(bodyText || `HTTP ${response.status}`, options.apiKey),
      }
    }
    if (
      (response.ok || response.status === 400 || response.status === 422) &&
      looksLikeHtmlResponse(response, bodyText)
    ) {
      return {
        outcome: 'error',
        errorKind: 'invalid_address',
        isLocal,
        latencyMs,
        models: [],
        httpStatus: response.status,
        message: HTML_PROBE_ERROR_MESSAGE,
        protocols: {
          [target.protocol]: {
            protocol: target.protocol,
            status: 'unsupported',
            url: target.baseUrl,
            latencyMs,
            httpStatus: response.status,
            error: HTML_PROBE_ERROR_MESSAGE,
            errorKind: 'invalid_address',
          },
        },
      }
    }
    if (
      response.ok ||
      (response.status === 400 &&
        !looksLikeAuthBody(bodyText) &&
        !INSUFFICIENT_BALANCE_BODY_RE.test(bodyText) &&
        !looksUnsupportedBody(bodyText))
    ) {
      return {
        outcome: 'ok',
        errorKind: null,
        isLocal,
        latencyMs,
        models: [],
        modelsComplete: false,
        httpStatus: response.status,
        message: null,
        protocols: {
          [target.protocol]: {
            protocol: target.protocol,
            status: 'ok',
            url: target.baseUrl,
            latencyMs,
            httpStatus: response.status,
          },
        },
      }
    }
    const classified = classifyHttpError(response.status, bodyText)
    return {
      outcome: classified.outcome,
      errorKind: classified.errorKind,
      isLocal,
      latencyMs,
      models: [],
      httpStatus: response.status,
      message: sanitizeErrorText(bodyText || `HTTP ${response.status}`, options.apiKey),
    }
  } catch (error) {
    const net = classifyNetworkFailure(error, isLocal)
    const redirectBlocked = isProviderRedirectError(error)
    return {
      outcome: 'unreachable',
      errorKind: net.errorKind,
      isLocal,
      latencyMs: Date.now() - started,
      models: [],
      httpStatus: null,
      message:
        isLocal && !redirectBlocked ? net.message : sanitizeErrorText(net.message, options.apiKey),
    }
  }
}

/** Of two refusals the one to report: the region explains more than a bare 403. */
function clearerRefusal(
  first: ProviderProtocolTestResult | null,
  next: ProviderProtocolTestResult,
): ProviderProtocolTestResult {
  return first && (first.errorKind === 'region_blocked' || next.errorKind !== 'region_blocked')
    ? first
    : next
}

interface SingleProbeOutcome {
  result: ProviderProtocolTestResult
  models: ProviderDiscoveredModel[]
  /** The parsed answer of a model list. */
  body?: unknown
  /** The service may have models that are not in `models`. */
  modelsPartial?: boolean
  networkFailed?: boolean
  redirectBlocked?: boolean
  noModelsEndpoint?: boolean
  modelRejected?: boolean
}

type ModelsUrlProbeState = 'ok' | 'partial' | 'no_models_endpoint' | 'failed' | 'skipped'

const listedState = (probe: SingleProbeOutcome): ModelsUrlProbeState =>
  probe.modelsPartial ? 'partial' : 'ok'

function recordModelsUrlState(
  states: Map<string, ModelsUrlProbeState>,
  url: string,
  next: ModelsUrlProbeState,
): void {
  const prev = states.get(url)
  if (prev === 'ok') return
  if (next === 'ok' || next === 'partial' || next === 'failed') {
    states.set(url, next)
    return
  }
  if (!prev) states.set(url, next)
}

function isModelsCatalogComplete(states: ReadonlyMap<string, ModelsUrlProbeState>): boolean {
  let anyOk = false
  for (const state of states.values()) {
    if (state === 'ok') {
      anyOk = true
    } else if (state !== 'no_models_endpoint') {
      return false
    }
  }
  return anyOk
}

function networkFailureOutcome(
  protocol: ProviderProtocol,
  baseUrl: string,
  started: number,
  error: unknown,
  isLocal: boolean,
  apiKey: string | null,
): SingleProbeOutcome {
  const net = classifyNetworkFailure(error, isLocal)
  const redirectBlocked = isProviderRedirectError(error)
  return {
    models: [],
    networkFailed: true,
    ...(redirectBlocked ? { redirectBlocked: true } : {}),
    result: {
      protocol,
      status: 'error',
      url: baseUrl,
      latencyMs: Date.now() - started,
      httpStatus: null,
      error: isLocal && !redirectBlocked ? net.message : sanitizeErrorText(net.message, apiKey),
      errorKind: net.errorKind,
    },
  }
}

/**
 * Probes an inference endpoint with a zero-token payload (`{}` or `{ model }` without messages/input)
 * to detect whether the protocol route exists and accepts credentials without generating tokens.
 */
async function probeInferenceRoute(
  protocol: ProviderProtocol,
  baseUrl: string,
  options: ProbeProviderOptions,
  isLocal: boolean,
  probeModelId?: string,
): Promise<SingleProbeOutcome> {
  const started = Date.now()
  const url = inferenceEndpointUrl(baseUrl, protocol, probeModelId)
  const effectiveAuthKind = isLocal && !options.apiKey ? 'none' : options.authKind
  const headers: Record<string, string> = {
    ...buildProviderAuthHeaders(protocol, effectiveAuthKind, options.apiKey, options.headers),
    'content-type': 'application/json',
  }
  const body =
    probeModelId && protocol !== 'gemini' ? JSON.stringify({ model: probeModelId }) : '{}'
  try {
    const response = await createProviderProbeFetch(options.fetch ?? hostFetch)(url, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(options.timeoutMs ?? PROBE_TIMEOUT_MS),
    })
    const latencyMs = Date.now() - started
    const bodyText = (await readLimited(response, MAX_ERROR_BODY_BYTES)) ?? ''
    if (
      response.status === 401 ||
      response.status === 403 ||
      response.status === 402 ||
      response.status === 429 ||
      isRegionRefusal(response.status, bodyText)
    ) {
      const classified = classifyHttpError(response.status, bodyText)
      return {
        models: [],
        ...(response.status === 403 &&
        (classified.errorKind === 'auth_forbidden' || classified.errorKind === 'region_blocked') &&
        probeModelId &&
        looksModelSpecificProbeError(bodyText)
          ? { modelRejected: true }
          : {}),
        result: {
          protocol,
          status: 'error',
          url: baseUrl,
          latencyMs,
          httpStatus: response.status,
          error: sanitizeErrorText(bodyText || `HTTP ${response.status}`, options.apiKey),
          errorKind: classified.errorKind,
        },
      }
    }
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      return {
        models: [],
        ...(response.status === 404 && probeModelId && looksModelSpecificProbeError(bodyText)
          ? { modelRejected: true }
          : {}),
        result: {
          protocol,
          status: 'unsupported',
          url: baseUrl,
          latencyMs,
          httpStatus: response.status,
          errorKind: 'invalid_address',
        },
      }
    }
    if (
      response.ok ||
      response.status === 400 ||
      response.status === 422 ||
      (response.status === 500 && isValidationErrorBody(bodyText))
    ) {
      if (looksLikeHtmlResponse(response, bodyText)) {
        return {
          models: [],
          result: {
            protocol,
            status: 'unsupported',
            url: baseUrl,
            latencyMs,
            httpStatus: response.status,
            error: HTML_PROBE_ERROR_MESSAGE,
            errorKind: 'invalid_address',
          },
        }
      }
      if (!response.ok && looksLikeAuthBody(bodyText)) {
        return {
          models: [],
          result: {
            protocol,
            status: 'error',
            url: baseUrl,
            latencyMs,
            httpStatus: response.status,
            error: sanitizeErrorText(bodyText || `HTTP ${response.status}`, options.apiKey),
            errorKind: 'auth_invalid',
          },
        }
      }
      if (!response.ok && INSUFFICIENT_BALANCE_BODY_RE.test(bodyText)) {
        return {
          models: [],
          result: {
            protocol,
            status: 'error',
            url: baseUrl,
            latencyMs,
            httpStatus: response.status,
            error: sanitizeErrorText(bodyText || `HTTP ${response.status}`, options.apiKey),
            errorKind: 'insufficient_balance',
          },
        }
      }
      if (!response.ok && looksUnsupportedBody(bodyText)) {
        const error = sanitizeErrorText(bodyText, options.apiKey)
        return {
          models: [],
          ...(probeModelId && looksModelSpecificProbeError(bodyText)
            ? { modelRejected: true }
            : {}),
          result: {
            protocol,
            status: 'unsupported',
            url: baseUrl,
            latencyMs,
            httpStatus: response.status,
            ...(error ? { error } : {}),
            errorKind: 'invalid_address',
          },
        }
      }
      return {
        models: [],
        result: {
          protocol,
          status: 'ok',
          url: baseUrl,
          latencyMs,
          httpStatus: response.status,
        },
      }
    }
    const classified = classifyHttpError(response.status, bodyText)
    return {
      models: [],
      ...(probeModelId && looksModelSpecificProbeError(bodyText) ? { modelRejected: true } : {}),
      result: {
        protocol,
        status: 'error',
        url: baseUrl,
        latencyMs,
        httpStatus: response.status,
        error: sanitizeErrorText(bodyText || `HTTP ${response.status}`, options.apiKey),
        errorKind: classified.errorKind,
      },
    }
  } catch (error) {
    return networkFailureOutcome(protocol, baseUrl, started, error, isLocal, options.apiKey)
  }
}

async function probeInferenceRouteWithCandidates(
  protocol: ProviderProtocol,
  baseUrl: string,
  options: ProbeProviderOptions,
  isLocal: boolean,
  models: readonly ProviderDiscoveredModel[],
): Promise<SingleProbeOutcome> {
  const candidates = pickProbeModelsForProtocol(protocol, models, options)
  if (candidates.length === 0) {
    return probeInferenceRoute(protocol, baseUrl, options, isLocal, undefined)
  }
  const limit = Math.min(candidates.length, MAX_PROBE_MODEL_ATTEMPTS)
  let lastOutcome!: SingleProbeOutcome
  for (let i = 0; i < limit; i++) {
    const outcome = await probeInferenceRoute(protocol, baseUrl, options, isLocal, candidates[i])
    lastOutcome = outcome
    if (!outcome.modelRejected) {
      return outcome
    }
  }
  return lastOutcome
}

/** Reads a protocol's model list; all of its pages share the time one request has. */
async function probeModelsRoute(
  protocol: ProviderProtocol,
  baseUrl: string,
  options: ProbeProviderOptions,
  isLocal: boolean,
): Promise<SingleProbeOutcome> {
  const signal = AbortSignal.timeout(options.timeoutMs ?? PROBE_TIMEOUT_MS)
  const listUrl = modelsEndpointUrl(baseUrl, protocol)
  const readAs = (asked: ProviderProtocol) =>
    readModelPages(listUrl, asked, (url) =>
      probeModelsPage(asked, baseUrl, url, options, isLocal, signal),
    )
  const list = await readAs(protocol)
  if (protocol !== 'anthropic' || !list.models.some((model) => realModelId(model.id) !== null)) {
    return list
  }
  // The gateway says itself which ids it made up: it lists the real ones to other clients.
  const plainProbe = await readAs('chat')
  if (plainProbe.redirectBlocked) return plainProbe
  const plain = new Set(plainProbe.models.map((model) => model.id))
  const models = list.models.map((model) => ({
    ...model,
    id: listedModelId(model.id, (id) => plain.has(id)),
  }))
  return { ...list, models }
}

async function probeModelsPage(
  protocol: ProviderProtocol,
  baseUrl: string,
  url: string,
  options: ProbeProviderOptions,
  isLocal: boolean,
  signal: AbortSignal,
): Promise<SingleProbeOutcome> {
  const started = Date.now()
  const effectiveAuthKind = isLocal && !options.apiKey ? 'none' : options.authKind
  const headers = buildProviderAuthHeaders(
    protocol,
    effectiveAuthKind,
    options.apiKey,
    options.headers,
  )
  try {
    const response = await createProviderProbeFetch(options.fetch ?? hostFetch)(url, {
      method: 'GET',
      headers,
      signal,
    })
    const latencyMs = Date.now() - started
    if (
      response.status === 401 ||
      response.status === 403 ||
      response.status === 402 ||
      response.status === 429
    ) {
      const bodyText = (await readLimited(response, MAX_ERROR_BODY_BYTES)) ?? ''
      const classified = classifyHttpError(response.status, bodyText)
      return {
        models: [],
        result: {
          protocol,
          status: 'error',
          url: baseUrl,
          latencyMs,
          httpStatus: response.status,
          error: sanitizeErrorText(bodyText || `HTTP ${response.status}`, options.apiKey),
          errorKind: classified.errorKind,
        },
      }
    }
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      void response.body?.cancel()
      return {
        models: [],
        noModelsEndpoint: true,
        result: {
          protocol,
          status: 'error',
          url: baseUrl,
          latencyMs,
          httpStatus: response.status,
          error: 'Endpoint does not expose /v1/models.',
          errorKind: 'invalid_address',
        },
      }
    }
    if (!response.ok) {
      const bodyText = (await readLimited(response, MAX_ERROR_BODY_BYTES)) ?? ''
      if (
        (response.status === 400 || response.status === 422) &&
        looksLikeHtmlResponse(response, bodyText)
      ) {
        return {
          models: [],
          noModelsEndpoint: true,
          result: {
            protocol,
            status: 'error',
            url: baseUrl,
            latencyMs,
            httpStatus: response.status,
            error: HTML_PROBE_ERROR_MESSAGE,
            errorKind: 'invalid_address',
          },
        }
      }
      const classified = classifyHttpError(response.status, bodyText)
      return {
        models: [],
        result: {
          protocol,
          status: 'error',
          url: baseUrl,
          latencyMs,
          httpStatus: response.status,
          error: sanitizeErrorText(bodyText || `HTTP ${response.status}`, options.apiKey),
          errorKind: classified.errorKind,
        },
      }
    }
    if (hasHtmlContentType(response)) {
      void response.body?.cancel()
      return {
        models: [],
        noModelsEndpoint: true,
        result: {
          protocol,
          status: 'error',
          url: baseUrl,
          latencyMs,
          httpStatus: response.status,
          error: HTML_PROBE_ERROR_MESSAGE,
          errorKind: 'invalid_address',
        },
      }
    }
    const text = await readLimited(response, MAX_MODELS_RESPONSE_BYTES)
    if (text === null) {
      return {
        models: [],
        result: {
          protocol,
          status: 'error',
          url: baseUrl,
          latencyMs,
          httpStatus: response.status,
          error: 'Model listing response was too large.',
          errorKind: 'error',
        },
      }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return {
        models: [],
        noModelsEndpoint: true,
        result: {
          protocol,
          status: 'error',
          url: baseUrl,
          latencyMs,
          httpStatus: response.status,
          error: looksLikeHtmlResponse(response, text)
            ? HTML_PROBE_ERROR_MESSAGE
            : 'Model listing endpoint did not return JSON.',
          errorKind: 'invalid_address',
        },
      }
    }
    const models = extractDiscoveredModels(parsed)
    if (models === null) {
      return {
        models: [],
        body: parsed,
        result: {
          protocol,
          status: 'error',
          url: baseUrl,
          latencyMs,
          httpStatus: response.status,
          error: 'Model listing endpoint returned an unrecognized response.',
          errorKind: 'error',
        },
      }
    }
    return {
      models,
      body: parsed,
      result: {
        protocol,
        status: 'ok',
        url: baseUrl,
        latencyMs,
        httpStatus: response.status,
      },
    }
  } catch (error) {
    return networkFailureOutcome(protocol, baseUrl, started, error, isLocal, options.apiKey)
  }
}

/**
 * Probes one base address to auto-detect which of the 3 protocols (Anthropic Messages,
 * OpenAI Chat Completions, OpenAI Responses) it serves, plus its `/v1/models` list.
 */
async function probeSingleBaseUrl(options: ProbeProviderOptions): Promise<ProviderTestResult> {
  const rawBaseUrl = options.baseUrl!.trim()
  const isLocal = isLoopbackUrl(rawBaseUrl)
  const derived = deriveProtocolEndpointsFromBaseUrl(rawBaseUrl)
  const protocols: Partial<Record<ProviderProtocol, ProviderProtocolTestResult>> = {}
  const detectedEndpoints: ProviderEndpoints = {}
  let models: ProviderDiscoveredModel[] = []
  let modelsOk = false
  let modelsPartial = false
  let modelsLatency: number | null = null

  // Step 1: Try reading `/v1/models` once to fetch models and catch network / balance failures early.
  // Do not abort on 401 here: Anthropic-only servers often reject OpenAI-style `/v1/models`
  // with 401 while `/v1/messages` succeeds.
  const modelsProbe = await probeModelsRoute('chat', derived.chat, options, isLocal)
  if (modelsProbe.networkFailed) {
    for (const proto of DETECTED_PROTOCOLS) {
      protocols[proto] = {
        protocol: proto,
        status: proto === 'anthropic' ? 'error' : 'skipped',
        url: derived[proto],
        latencyMs: proto === 'anthropic' ? modelsProbe.result.latencyMs : null,
        httpStatus: null,
        error: proto === 'anthropic' ? modelsProbe.result.error : null,
        errorKind: proto === 'anthropic' ? modelsProbe.result.errorKind : null,
      }
    }
    return {
      outcome: 'unreachable',
      errorKind: modelsProbe.result.errorKind ?? (isLocal ? 'not_running' : 'timeout'),
      isLocal,
      latencyMs: modelsProbe.result.latencyMs,
      models: [],
      httpStatus: null,
      message: modelsProbe.result.error ?? null,
      protocols,
      detectedEndpoints,
    }
  }
  if (modelsProbe.result.errorKind === 'insufficient_balance') {
    for (const proto of DETECTED_PROTOCOLS) {
      protocols[proto] =
        proto === 'anthropic'
          ? { ...modelsProbe.result, protocol: 'anthropic', url: derived.anthropic }
          : {
              protocol: proto,
              status: 'skipped',
              url: derived[proto],
              latencyMs: null,
            }
    }
    return {
      outcome: 'error',
      errorKind: modelsProbe.result.errorKind,
      isLocal,
      latencyMs: modelsProbe.result.latencyMs,
      models: [],
      httpStatus: modelsProbe.result.httpStatus ?? null,
      message: modelsProbe.result.error ?? null,
      protocols,
      detectedEndpoints,
    }
  }
  if (modelsProbe.result.status === 'ok') {
    modelsOk = true
    modelsPartial = modelsProbe.modelsPartial === true
    models = modelsProbe.models
    modelsLatency = modelsProbe.result.latencyMs
  }

  // Step 2: Probe each of the 3 inference routes with a zero-token POST to detect support.
  let abortive: ProviderProtocolTestResult | null = null
  let firstAuthInvalid: ProviderProtocolTestResult | null = null
  let refusal: ProviderProtocolTestResult | null = null
  let firstError: ProviderProtocolTestResult | null = null
  let anyNetworkFailed = false

  for (const proto of DETECTED_PROTOCOLS) {
    if (abortive) {
      protocols[proto] = {
        protocol: proto,
        status: 'skipped',
        url: derived[proto],
        latencyMs: null,
      }
      continue
    }
    const probe = await probeInferenceRouteWithCandidates(
      proto,
      derived[proto],
      options,
      isLocal,
      models,
    )
    protocols[proto] = probe.result
    if (probe.result.status === 'ok') {
      detectedEndpoints[proto] = derived[proto]
    } else if (probe.result.errorKind === 'insufficient_balance') {
      abortive = probe.result
    } else if (probe.result.errorKind === 'auth_invalid') {
      if (!firstAuthInvalid) firstAuthInvalid = probe.result
      if (!firstError) firstError = probe.result
    } else if (
      probe.result.errorKind === 'auth_forbidden' ||
      probe.result.errorKind === 'region_blocked'
    ) {
      refusal = clearerRefusal(refusal, probe.result)
      if (!firstError) firstError = probe.result
    } else if (probe.networkFailed) {
      anyNetworkFailed = true
      if (!firstError) firstError = probe.result
    } else if (probe.result.status === 'error' && !firstError) {
      firstError = probe.result
    }
  }

  const okProtocols = DETECTED_PROTOCOLS.map((p) => protocols[p]).filter(
    (r): r is ProviderProtocolTestResult => r?.status === 'ok',
  )

  if (okProtocols.length > 0) {
    const inferenceLatency = okProtocols.reduce<number | null>((acc, r) => {
      if (r.latencyMs === null) return acc
      return acc === null ? r.latencyMs : Math.min(acc, r.latencyMs)
    }, null)
    return {
      outcome: 'ok',
      errorKind: null,
      isLocal,
      latencyMs: inferenceLatency ?? modelsLatency,
      models,
      modelsComplete: modelsOk && !modelsPartial,
      httpStatus: 200,
      message: null,
      protocols,
      detectedEndpoints,
    }
  }

  const authFailure = abortive ?? firstAuthInvalid
  if (authFailure) {
    return {
      outcome: authFailure.errorKind === 'insufficient_balance' ? 'error' : 'auth_error',
      errorKind: authFailure.errorKind ?? 'auth_invalid',
      isLocal,
      latencyMs: authFailure.latencyMs,
      models: modelsOk ? models : [],
      httpStatus: authFailure.httpStatus ?? null,
      message: authFailure.error ?? null,
      protocols,
      detectedEndpoints,
    }
  }

  if (refusal) {
    return {
      outcome: refusal.errorKind === 'region_blocked' ? 'error' : 'auth_error',
      errorKind: refusal.errorKind ?? 'auth_forbidden',
      isLocal,
      latencyMs: refusal.latencyMs,
      models: modelsOk ? models : [],
      httpStatus: refusal.httpStatus ?? 403,
      message: refusal.error ?? null,
      protocols,
      detectedEndpoints,
    }
  }

  if (anyNetworkFailed) {
    return {
      outcome: 'unreachable',
      errorKind: firstError?.errorKind ?? (isLocal ? 'not_running' : 'timeout'),
      isLocal,
      latencyMs: firstError?.latencyMs ?? null,
      models: modelsOk ? models : [],
      httpStatus: null,
      message: firstError?.error ?? null,
      protocols,
      detectedEndpoints,
    }
  }

  const primary = firstError ?? protocols.chat ?? protocols.anthropic ?? null
  return {
    outcome: primary?.errorKind === 'invalid_address' && !modelsOk ? 'no_models_endpoint' : 'error',
    errorKind: primary?.errorKind ?? 'invalid_address',
    isLocal,
    latencyMs: primary?.latencyMs ?? null,
    models: modelsOk ? models : [],
    httpStatus: primary?.httpStatus ?? 404,
    message: primary?.error ?? 'No supported protocol endpoint was detected at this address.',
    protocols,
    detectedEndpoints,
  }
}

export async function testProviderConnection(
  options: ProbeProviderOptions,
): Promise<ProviderTestResult> {
  if (options.baseUrl && options.baseUrl.trim()) {
    return probeSingleBaseUrl(options)
  }

  const endpoints = normalizeProviderEndpoints(options.endpoints ?? {})
  const isLocal = isLocalEndpoints(endpoints)
  const target = pickProbeTarget(endpoints)
  if (!target) {
    return {
      outcome: 'error',
      errorKind: 'invalid_address',
      isLocal,
      latencyMs: null,
      models: [],
      httpStatus: null,
      message: 'No protocol endpoint is configured.',
    }
  }
  if (options.probeMode === 'minimal_request') {
    return runMinimalProbe(target, options, isLocal)
  }

  const protocols: Partial<Record<ProviderProtocol, ProviderProtocolTestResult>> = {}
  let models: ProviderDiscoveredModel[] = []
  let abortive: ProviderProtocolTestResult | null = null
  let firstAuthInvalid: ProviderProtocolTestResult | null = null
  let refusal: ProviderProtocolTestResult | null = null
  let firstNetworkError: ProviderProtocolTestResult | null = null
  let firstError: ProviderProtocolTestResult | null = null
  let firstUnsupported: ProviderProtocolTestResult | null = null
  let anyNetworkFailed = false
  let anyNoModelsOnly = false
  let anyModelsOk = false
  const effectiveAuthKind = isLocal && !options.apiKey ? 'none' : options.authKind
  const modelsUrlProtocols = new Map<string, ProviderProtocol[]>()
  for (const proto of PROVIDER_PROTOCOLS) {
    const rawUrl = endpoints[proto]?.trim()
    if (!rawUrl) continue
    const modelsUrl = modelsEndpointUrl(rawUrl, proto)
    const list = modelsUrlProtocols.get(modelsUrl)
    if (list) list.push(proto)
    else modelsUrlProtocols.set(modelsUrl, [proto])
  }
  const sharedModelsProbes = new Map<string, SingleProbeOutcome>()
  const modelsUrlStates = new Map<string, ModelsUrlProbeState>()

  for (const proto of PROVIDER_PROTOCOLS) {
    const rawUrl = endpoints[proto]?.trim()
    if (!rawUrl) {
      protocols[proto] = {
        protocol: proto,
        status: 'unsupported',
        url: null,
        latencyMs: null,
      }
      continue
    }
    const modelsUrl = modelsEndpointUrl(rawUrl, proto)
    if (abortive) {
      protocols[proto] = {
        protocol: proto,
        status: 'skipped',
        url: rawUrl,
        latencyMs: null,
      }
      recordModelsUrlState(modelsUrlStates, modelsUrl, 'skipped')
      continue
    }

    const sharingProtos = modelsUrlProtocols.get(modelsUrl) ?? [proto]
    let probe: SingleProbeOutcome
    if (sharingProtos.length > 1) {
      let modelsProbe = sharedModelsProbes.get(modelsUrl)
      if (!modelsProbe) {
        // Prefer a non-Anthropic protocol for the shared `/v1/models` GET so OpenAI-style
        // gateways do not reject `anthropic-version`, then fall back if another sharing
        // protocol sends distinct auth/version headers.
        const primaryProto = sharingProtos.find((p) => p !== 'anthropic') ?? sharingProtos[0]!
        const primaryUrl = endpoints[primaryProto]!.trim()
        modelsProbe = await probeModelsRoute(primaryProto, primaryUrl, options, isLocal)
        if (
          modelsProbe.result.status !== 'ok' &&
          !modelsProbe.networkFailed &&
          !modelsProbe.noModelsEndpoint &&
          modelsProbe.result.errorKind !== 'insufficient_balance'
        ) {
          const primaryHeaders = buildProviderAuthHeaders(
            primaryProto,
            effectiveAuthKind,
            options.apiKey,
            options.headers,
          )
          for (const altProto of sharingProtos) {
            if (altProto === primaryProto) continue
            const altUrl = endpoints[altProto]?.trim()
            if (!altUrl) continue
            const altHeaders = buildProviderAuthHeaders(
              altProto,
              effectiveAuthKind,
              options.apiKey,
              options.headers,
            )
            if (areHeadersEqual(primaryHeaders, altHeaders)) continue
            const retry = await probeModelsRoute(altProto, altUrl, options, isLocal)
            if (
              retry.result.status === 'ok' ||
              retry.result.errorKind === 'insufficient_balance' ||
              retry.networkFailed
            ) {
              modelsProbe = retry
              break
            }
          }
        }
        sharedModelsProbes.set(modelsUrl, modelsProbe)
        if (modelsProbe.result.status === 'ok') {
          anyModelsOk = true
          models = mergeDiscoveredModels(models, modelsProbe.models)
          recordModelsUrlState(modelsUrlStates, modelsUrl, listedState(modelsProbe))
        } else if (modelsProbe.noModelsEndpoint) {
          recordModelsUrlState(modelsUrlStates, modelsUrl, 'no_models_endpoint')
        } else {
          recordModelsUrlState(modelsUrlStates, modelsUrl, 'failed')
        }
      }

      if (modelsProbe.result.errorKind === 'insufficient_balance') {
        probe = {
          models: [],
          result: { ...modelsProbe.result, protocol: proto, url: rawUrl },
        }
      } else if (modelsProbe.networkFailed) {
        probe = {
          models: [],
          networkFailed: true,
          result: { ...modelsProbe.result, protocol: proto, url: rawUrl },
        }
      } else {
        // Shared `/v1/models` cannot prove which protocol inference routes actually exist,
        // so probe each sharing protocol's own inference endpoint independently.
        probe = await probeInferenceRouteWithCandidates(proto, rawUrl, options, isLocal, models)
      }
    } else {
      probe = await probeModelsRoute(proto, rawUrl, options, isLocal)
      recordModelsUrlState(
        modelsUrlStates,
        modelsUrl,
        probe.result.status === 'ok'
          ? listedState(probe)
          : probe.noModelsEndpoint
            ? 'no_models_endpoint'
            : 'failed',
      )
      if (probe.result.status === 'ok') {
        anyModelsOk = true
        models = mergeDiscoveredModels(models, probe.models)
        if (requiresInferenceVerificationAfterModels(proto, rawUrl)) {
          // `/v1/models` synthesized a `/v1` segment absent from `rawUrl`, so verify the
          // protocol's own inference route before reporting it as working.
          probe = await probeInferenceRouteWithCandidates(proto, rawUrl, options, isLocal, models)
        }
      } else if (
        probe.noModelsEndpoint ||
        probe.result.errorKind === 'auth_forbidden' ||
        probe.result.errorKind === 'region_blocked' ||
        probe.result.errorKind === 'auth_invalid'
      ) {
        // Endpoints may omit or restrict `/v1/models` (returning 404/405/501/HTML, 403, or 401)
        // while inference works, or omit both `/v1/models` and the inference route (`unsupported`).
        const fallback = await probeInferenceRouteWithCandidates(
          proto,
          rawUrl,
          options,
          isLocal,
          models,
        )
        if (
          fallback.result.status === 'ok' ||
          fallback.result.status === 'unsupported' ||
          fallback.result.errorKind === 'insufficient_balance' ||
          fallback.result.errorKind === 'auth_invalid' ||
          fallback.result.errorKind === 'auth_forbidden' ||
          fallback.result.errorKind === 'region_blocked'
        ) {
          probe = fallback
        }
      }
    }

    protocols[proto] = probe.result
    if (probe.result.status === 'ok') {
      models = mergeDiscoveredModels(models, probe.models)
    } else if (probe.result.errorKind === 'insufficient_balance') {
      abortive = probe.result
    } else if (probe.result.errorKind === 'auth_invalid') {
      // 401 on one protocol may reflect protocol-specific auth headers or channel permissions,
      // so keep probing the remaining protocols instead of short-circuiting them.
      if (!firstAuthInvalid) firstAuthInvalid = probe.result
      if (!firstError) firstError = probe.result
    } else if (
      probe.result.errorKind === 'auth_forbidden' ||
      probe.result.errorKind === 'region_blocked'
    ) {
      refusal = clearerRefusal(refusal, probe.result)
      if (!firstError) firstError = probe.result
    } else if (probe.networkFailed) {
      anyNetworkFailed = true
      if (!firstNetworkError) firstNetworkError = probe.result
      if (!firstError) firstError = probe.result
    } else if (probe.result.status === 'unsupported') {
      anyNoModelsOnly = true
      if (!firstUnsupported) firstUnsupported = probe.result
    } else {
      if (probe.noModelsEndpoint) {
        anyNoModelsOnly = true
      }
      if (!firstError) firstError = probe.result
    }
  }

  const okResults = PROVIDER_PROTOCOLS.map((p) => protocols[p]).filter(
    (r): r is ProviderProtocolTestResult => r?.status === 'ok',
  )
  if (okResults.length > 0) {
    const bestLatency = okResults.reduce<number | null>((acc, r) => {
      if (r.latencyMs === null) return acc
      return acc === null ? r.latencyMs : Math.min(acc, r.latencyMs)
    }, null)
    return {
      outcome: 'ok',
      errorKind: null,
      isLocal,
      latencyMs: bestLatency,
      models,
      modelsComplete: isModelsCatalogComplete(modelsUrlStates),
      httpStatus: okResults[0]!.httpStatus ?? 200,
      message: null,
      protocols,
    }
  }

  const authFailure = abortive ?? firstAuthInvalid
  if (authFailure) {
    return {
      outcome: authFailure.errorKind === 'insufficient_balance' ? 'error' : 'auth_error',
      errorKind: authFailure.errorKind ?? 'auth_invalid',
      isLocal,
      latencyMs: authFailure.latencyMs,
      models: anyModelsOk ? models : [],
      httpStatus: authFailure.httpStatus ?? null,
      message: authFailure.error ?? null,
      protocols,
    }
  }

  if (refusal) {
    return {
      outcome: refusal.errorKind === 'region_blocked' ? 'error' : 'auth_error',
      errorKind: refusal.errorKind ?? 'auth_forbidden',
      isLocal,
      latencyMs: refusal.latencyMs,
      models: anyModelsOk ? models : [],
      httpStatus: refusal.httpStatus ?? 403,
      message: refusal.error ?? null,
      protocols,
    }
  }

  if (anyNetworkFailed) {
    const netError = firstNetworkError ?? firstError
    return {
      outcome: 'unreachable',
      errorKind: netError?.errorKind ?? (isLocal ? 'not_running' : 'timeout'),
      isLocal,
      latencyMs: netError?.latencyMs ?? null,
      models: anyModelsOk ? models : [],
      httpStatus: null,
      message: netError?.error ?? null,
      protocols,
    }
  }

  const primary = firstError ?? firstUnsupported
  return {
    outcome: anyNoModelsOnly && !anyModelsOk ? 'no_models_endpoint' : 'error',
    errorKind: primary?.errorKind ?? 'error',
    isLocal,
    latencyMs: primary?.latencyMs ?? null,
    models: anyModelsOk ? models : [],
    httpStatus: primary?.httpStatus ?? null,
    message:
      primary?.error ??
      (anyModelsOk ? 'No supported protocol endpoint was detected at this address.' : null),
    protocols,
  }
}

/**
 * The order to ask the endpoints for their models in. Anthropic goes last where another protocol
 * has the same `/v1/models`: some gateways refuse `anthropic-version` there, and CLIProxyAPI
 * answers it with made-up ids. A connection test asks a shared list the same way, since the models
 * one of them lists and the other does not would be marked as gone and come back in turn.
 */
function modelsAskOrder(endpoints: ProviderEndpoints): readonly ProviderProtocol[] {
  const listOf = (proto: ProviderProtocol): string | null => {
    const rawUrl = endpoints[proto]?.trim()
    return rawUrl ? modelsEndpointUrl(rawUrl, proto) : null
  }
  const others = PROVIDER_PROTOCOLS.filter((proto) => proto !== 'anthropic')
  const anthropicList = listOf('anthropic')
  return anthropicList !== null && others.some((proto) => listOf(proto) === anthropicList)
    ? [...others, 'anthropic']
    : PROVIDER_PROTOCOLS
}

/**
 * Fetches upstream `/v1/models` (or Gemini `/v1beta/models`) for configured protocol endpoints
 * without invoking any inference probe. Deduplicates identical model-list URLs once reached or
 * confirmed unreachable so multi-protocol providers only issue the minimum GET requests needed.
 */
export async function fetchProviderModels(
  options: ProbeProviderOptions,
): Promise<ProviderTestResult> {
  const endpoints = normalizeProviderEndpoints(options.endpoints ?? {})
  const isLocal = isLocalEndpoints(endpoints)
  const target = pickProbeTarget(endpoints)
  if (!target) {
    return {
      outcome: 'error',
      errorKind: 'invalid_address',
      isLocal,
      latencyMs: null,
      models: [],
      httpStatus: null,
      message: 'No protocol endpoint is configured.',
    }
  }

  const effectiveOptions: ProbeProviderOptions = {
    ...options,
    timeoutMs:
      options.timeoutMs ??
      (isLocal ? LOCAL_MODELS_REFRESH_TIMEOUT_MS : REMOTE_MODELS_REFRESH_TIMEOUT_MS),
  }

  const protocols: Partial<Record<ProviderProtocol, ProviderProtocolTestResult>> = {}
  let models: ProviderDiscoveredModel[] = []
  let firstAuthError: ProviderProtocolTestResult | null = null
  let firstError: ProviderProtocolTestResult | null = null
  let anyNetworkFailed = false
  let anyNoModelsOnly = false
  let bestLatency: number | null = null
  let okHttpStatus: number | null = null
  const succeededUrls = new Set<string>()
  const unreachableUrls = new Set<string>()
  const attemptedHeadersByUrl = new Map<string, Array<Record<string, string>>>()
  const modelsUrlStates = new Map<string, ModelsUrlProbeState>()
  const effectiveAuthKind = isLocal && !options.apiKey ? 'none' : options.authKind
  const modelsUrlCounts = new Map<string, number>()
  for (const proto of PROVIDER_PROTOCOLS) {
    const rawUrl = endpoints[proto]?.trim()
    if (!rawUrl) continue
    const modelsUrl = modelsEndpointUrl(rawUrl, proto)
    modelsUrlCounts.set(modelsUrl, (modelsUrlCounts.get(modelsUrl) ?? 0) + 1)
  }

  for (const proto of modelsAskOrder(endpoints)) {
    const rawUrl = endpoints[proto]?.trim()
    if (!rawUrl) continue
    const modelsUrl = modelsEndpointUrl(rawUrl, proto)
    // Only Anthropic can page through a shared list that the others got a part of.
    const listed =
      succeededUrls.has(modelsUrl) &&
      (proto !== 'anthropic' || modelsUrlStates.get(modelsUrl) === 'ok')
    if (listed || unreachableUrls.has(modelsUrl)) continue
    const requestHeaders = buildProviderAuthHeaders(
      proto,
      effectiveAuthKind,
      options.apiKey,
      options.headers,
    )
    const previousHeaders = attemptedHeadersByUrl.get(modelsUrl)
    if (previousHeaders?.some((headers) => areHeadersEqual(headers, requestHeaders))) continue
    if (previousHeaders) previousHeaders.push(requestHeaders)
    else attemptedHeadersByUrl.set(modelsUrl, [requestHeaders])

    const probe = await probeModelsRoute(proto, rawUrl, effectiveOptions, isLocal)
    const isSharedModelsUrl = (modelsUrlCounts.get(modelsUrl) ?? 0) > 1
    // A shared `/v1/models` HTTP 200 does not verify which protocol inference routes work.
    if (!isSharedModelsUrl || probe.result.status !== 'ok') {
      protocols[proto] = probe.result
    }
    if (probe.result.status === 'ok') {
      succeededUrls.add(modelsUrl)
      recordModelsUrlState(modelsUrlStates, modelsUrl, listedState(probe))
      models = mergeDiscoveredModels(models, probe.models)
      if (probe.result.latencyMs !== null) {
        bestLatency =
          bestLatency === null
            ? probe.result.latencyMs
            : Math.min(bestLatency, probe.result.latencyMs)
      }
      if (okHttpStatus === null) okHttpStatus = probe.result.httpStatus ?? 200
    } else if (probe.networkFailed) {
      unreachableUrls.add(modelsUrl)
      recordModelsUrlState(modelsUrlStates, modelsUrl, 'failed')
      anyNetworkFailed = true
      if (!firstError) firstError = probe.result
    } else if (
      probe.result.errorKind === 'auth_invalid' ||
      probe.result.errorKind === 'auth_forbidden'
    ) {
      recordModelsUrlState(modelsUrlStates, modelsUrl, 'failed')
      if (!firstAuthError) firstAuthError = probe.result
      if (!firstError) firstError = probe.result
    } else {
      if (probe.noModelsEndpoint) {
        recordModelsUrlState(modelsUrlStates, modelsUrl, 'no_models_endpoint')
        anyNoModelsOnly = true
      } else {
        recordModelsUrlState(modelsUrlStates, modelsUrl, 'failed')
      }
      if (!firstError) firstError = probe.result
    }
  }

  const protocolsField = Object.keys(protocols).length > 0 ? { protocols } : {}
  if (succeededUrls.size > 0) {
    return {
      outcome: 'ok',
      errorKind: null,
      isLocal,
      latencyMs: bestLatency,
      models,
      modelsComplete: isModelsCatalogComplete(modelsUrlStates),
      httpStatus: okHttpStatus ?? 200,
      message: null,
      ...protocolsField,
    }
  }

  if (firstAuthError) {
    return {
      outcome: 'auth_error',
      errorKind: firstAuthError.errorKind ?? 'auth_invalid',
      isLocal,
      latencyMs: firstAuthError.latencyMs,
      models: [],
      httpStatus: firstAuthError.httpStatus ?? null,
      message: firstAuthError.error ?? null,
      ...protocolsField,
    }
  }

  if (anyNetworkFailed) {
    return {
      outcome: 'unreachable',
      errorKind: firstError?.errorKind ?? (isLocal ? 'not_running' : 'timeout'),
      isLocal,
      latencyMs: firstError?.latencyMs ?? null,
      models: [],
      httpStatus: null,
      message: firstError?.error ?? null,
      ...protocolsField,
    }
  }

  return {
    outcome: anyNoModelsOnly ? 'no_models_endpoint' : 'error',
    errorKind: firstError?.errorKind ?? 'error',
    isLocal,
    latencyMs: firstError?.latencyMs ?? null,
    models: [],
    httpStatus: firstError?.httpStatus ?? null,
    message: firstError?.error ?? null,
    ...protocolsField,
  }
}
