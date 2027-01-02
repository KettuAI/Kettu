// 各智能体模型服务商适配器共用的安全校验、脱敏、自定义请求头编解码与端点匹配工具。

import {
  PROVIDER_MAX_MODEL_ID_CHARS,
  maskKeyLast4,
  matchesEndpointMap,
  normalizeProtocolEndpointUrl,
  providerModelsCleared,
  type DiscoveredConfigProvider,
  type ModelProvider,
  type ProviderAuthKind,
  type ProviderProtocol,
} from '@shared/providers'
import { resolveProviderRoute, type AgentProviderBinding } from '@shared/agent-providers'
import type { HarnessId } from '@shared/agents'
import type { ProviderPresetHint } from './port'

const MAX_URL_CHARS = 2048
const MAX_KEY_CHARS = 4096
const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function hasDisallowedModelChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      return true
    }
  }
  return false
}

/** Validates an http(s) base URL, strips trailing slashes, preserves queries, and strips protocol suffixes when given. */
export function validateBaseUrl(raw: string, protocol?: ProviderProtocol): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_URL_CHARS) {
    throw new Error('Invalid provider base URL')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Invalid provider base URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Provider base URL must use http or https')
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '')
  const auth =
    parsed.username || parsed.password
      ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@`
      : ''
  const validated = `${parsed.protocol}//${auth}${parsed.host}${cleanPath}${parsed.search}${parsed.hash}`
  return protocol ? normalizeProtocolEndpointUrl(validated, protocol) : validated
}

/** Whether `id` is a trimmed, non-empty model identifier free of control characters and line breaks. */
export function isValidModelId(id: string): boolean {
  return (
    id.length > 0 &&
    id.length <= PROVIDER_MAX_MODEL_ID_CHARS &&
    id.trim() === id &&
    !hasDisallowedModelChar(id)
  )
}

/** Validates a model identifier as non-empty and free of control characters or line breaks. */
export function validateModelId(raw: string): string {
  const trimmed = raw.trim()
  if (!isValidModelId(trimmed)) {
    throw new Error('Invalid model identifier')
  }
  return trimmed
}

/** 校验凭据密钥/令牌为非空、无空白与控制字符的单个字符串。 */
export function validateSecretToken(raw: string): string {
  const trimmed = raw.trim()
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_KEY_CHARS ||
    /\s/.test(trimmed) ||
    hasControlChar(trimmed)
  ) {
    throw new Error('Invalid credential token')
  }
  return trimmed
}

/** 校验并清洗自定义 HTTP 请求头，剔除空键并防御换行与控制字符注入。 */
export function sanitizeCustomHeaders(
  headers: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  if (!headers) return {}
  const clean: Record<string, string> = {}
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = rawKey.trim()
    const val = typeof rawVal === 'string' ? rawVal.trim() : ''
    if (!key || !val) continue
    if (!HEADER_NAME_RE.test(key) || hasControlChar(val)) {
      throw new Error(`Invalid custom header "${key}"`)
    }
    clean[key] = val
  }
  return clean
}

/** 将自定义请求头编码为 Claude Code `ANTHROPIC_CUSTOM_HEADERS` 所需的多行 `Name: Value` 格式。 */
export function formatAnthropicCustomHeaders(
  headers: Readonly<Record<string, string>> | undefined,
): string | null {
  const clean = sanitizeCustomHeaders(headers)
  const lines = Object.entries(clean).map(([k, v]) => `${k}: ${v}`)
  return lines.length > 0 ? lines.join('\n') : null
}

/** 解析 Claude Code `ANTHROPIC_CUSTOM_HEADERS` 多行文本为请求头字典，忽略非法行。 */
export function parseAnthropicCustomHeaders(raw: unknown): Record<string, string> {
  if (typeof raw !== 'string' || raw.trim() === '') return {}
  const out: Record<string, string> = {}
  for (const line of raw.split(/\r?\n/)) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim()
    const val = line.slice(colon + 1).trim()
    if (!key || !val || !HEADER_NAME_RE.test(key) || hasControlChar(val)) continue
    out[key] = val
  }
  return out
}

/** 仅返回密钥末四位用于脱敏展示，长度不足或为空时返回 null。 */
export function redactKeyLast4(secret: string | null | undefined): string | null {
  return maskKeyLast4(secret?.trim())
}

/** 将上游地址格式化为无协议头与凭据的 `host/path` 摘要，用于界面提示与默认命名。 */
export function hostLabelOf(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim())
    const path = parsed.pathname.replace(/\/+$/, '')
    return `${parsed.host}${path}`
  } catch {
    return rawUrl.trim()
  }
}

/**
 * The provider a configuration with `baseUrl` and `key` stands for. Several can share an address, so
 * the key tells them apart, and `boundIds` go first among equals; a key none of them has is no match.
 * A provider alone at its address with no saved key is matched by the address.
 */
export async function matchExistingProvider<T extends Pick<ModelProvider, 'id' | 'endpoints'>>(
  baseUrl: string,
  key: string | null,
  providers: readonly T[],
  readKey: (providerId: string) => Promise<string | null>,
  boundIds: readonly string[] = [],
): Promise<T | undefined> {
  const atAddress = providers.filter((p) => matchesEndpointMap(baseUrl, p.endpoints))
  if (atAddress.length === 0) return undefined
  const ordered = [
    ...atAddress.filter((p) => boundIds.includes(p.id)),
    ...atAddress.filter((p) => !boundIds.includes(p.id)),
  ]
  const keys = await Promise.all(ordered.map((p) => readKey(p.id).catch(() => null)))
  if (ordered.length === 1 && keys[0] === null) return ordered[0]
  const sameKey = ordered.find((_, i) => (keys[i] ?? null) === key)
  return sameKey ?? (key === null ? ordered[0] : undefined)
}

/** 根据发现的上游地址查找匹配的预设服务商（含预设声明的多条可选线路）。 */
export function matchPresetByEndpoint(
  rawUrl: string,
  presets: readonly ProviderPresetHint[],
): ProviderPresetHint | null {
  for (const preset of presets) {
    if (matchesEndpointMap(rawUrl, preset.endpoints)) return preset
    if (preset.routes?.some((route) => matchesEndpointMap(rawUrl, route.endpoints))) return preset
  }
  return null
}

/** Case-insensitive comparison of sanitized custom HTTP headers for provider compatibility checks. */
export function equivalentCustomHeaders(
  a: Readonly<Record<string, string>> | undefined,
  b: Readonly<Record<string, string>> | undefined,
): boolean {
  const norm = (h: Readonly<Record<string, string>> | undefined): Map<string, string> => {
    const map = new Map<string, string>()
    if (!h) return map
    for (const [k, v] of Object.entries(h)) {
      const key = k.trim().toLowerCase()
      const val = typeof v === 'string' ? v.trim() : ''
      if (key && val) map.set(key, val)
    }
    return map
  }
  const left = norm(a)
  const right = norm(b)
  if (left.size !== right.size) return false
  for (const [k, v] of left) {
    if (right.get(k) !== v) return false
  }
  return true
}

/** True when `existing` serves `discovered.protocol` at the same endpoint, `authKind`, and headers. */
export function canReuseProviderForMerge(
  existing: Pick<ModelProvider, 'endpoints' | 'authKind' | 'headers'>,
  discovered: {
    protocol: ProviderProtocol
    baseUrl: string
    authKind: ProviderAuthKind
    headers?: Readonly<Record<string, string>>
  },
): boolean {
  const existingUrl = existing.endpoints[discovered.protocol]?.trim()
  if (!existingUrl) return false
  if (
    normalizeProtocolEndpointUrl(existingUrl, discovered.protocol) !==
    normalizeProtocolEndpointUrl(discovered.baseUrl, discovered.protocol)
  ) {
    return false
  }
  if (existing.authKind !== discovered.authKind) return false
  return equivalentCustomHeaders(existing.headers, discovered.headers)
}

/**
 * True when `item` matches a provider already bound to the agent and every discovered model in
 * `item.modelIds` (when present) is already stored on that provider.
 */
export function shouldSuppressBoundDiscoveredProvider(
  item: Pick<DiscoveredConfigProvider, 'matchedProviderId' | 'modelIds'>,
  boundIds: ReadonlySet<string>,
  existingProviders: readonly Pick<ModelProvider, 'id' | 'models'>[],
): boolean {
  if (!item.matchedProviderId || !boundIds.has(item.matchedProviderId)) return false
  if (!item.modelIds || item.modelIds.length === 0) return true
  const existing = existingProviders.find((p) => p.id === item.matchedProviderId)
  if (!existing) return false
  const have = new Set(existing.models.map((m) => m.id))
  return item.modelIds.every((id) => have.has(id))
}

/** 为各智能体配置表生成稳定且安全的 Kettu 托管服务商键名。 */
export function managedProviderKey(providerId: string): string {
  const slug = providerId
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40)
  return `kettu_${slug || 'provider'}`
}

export function isManagedProviderKey(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('kettu_')
}

/** Strips a redundant `${managedProviderKey(providerId)}/` prefix from a model ID, if present. */
export function stripManagedProviderPrefix(providerId: string, modelId: string): string {
  const trimmed = modelId.trim()
  const prefix = `${managedProviderKey(providerId)}/`
  if (trimmed.startsWith(prefix)) {
    const bare = trimmed.slice(prefix.length).trim()
    if (bare) return bare
  }
  return trimmed
}

/**
 * Resolves a synthetic Kettu-managed model identifier (`kettu_<slug>/<model>`) against bound
 * providers on `harnessId`, returning the matching `{ providerId, model }` when routable.
 */
export function resolveManagedModelBinding(input: {
  harnessId: HarnessId
  rawModel: string
  bindings: readonly AgentProviderBinding[]
  getProviderSync?: (providerId: string) => ModelProvider | null | undefined
}): { providerId: string; model: string } | null {
  const trimmed = input.rawModel.trim()
  const slash = trimmed.indexOf('/')
  if (slash <= 0 || !isManagedProviderKey(trimmed.slice(0, slash))) return null
  const key = trimmed.slice(0, slash).toLowerCase()
  const bare = trimmed.slice(slash + 1).trim()
  if (!bare) return null
  for (const binding of input.bindings) {
    if (managedProviderKey(binding.providerId) !== key) continue
    if (!input.getProviderSync) return { providerId: binding.providerId, model: bare }
    const provider = input.getProviderSync(binding.providerId)
    if (!provider || providerModelsCleared(provider)) continue
    const modelMeta = provider.models.find((m) => m.id === bare) ?? null
    if (
      resolveProviderRoute(input.harnessId, provider, binding, modelMeta).kind === 'unavailable'
    ) {
      continue
    }
    return { providerId: binding.providerId, model: bare }
  }
  return null
}
