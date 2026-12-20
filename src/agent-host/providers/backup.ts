// 各智能体模型服务商适配器共用的安全校验、脱敏、自定义请求头编解码与端点匹配工具。

import {
  maskKeyLast4,
  normalizeProtocolEndpointUrl,
  type ProviderEndpoints,
  type ProviderProtocol,
} from '@shared/providers'
import type { ProviderPresetHint } from './port'

const MAX_URL_CHARS = 2048
const MAX_MODEL_CHARS = 256
const MAX_KEY_CHARS = 4096
const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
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

/** 校验模型 ID 为非空、无空白与控制字符的单个标识。 */
export function validateModelId(raw: string): string {
  const trimmed = raw.trim()
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_MODEL_CHARS ||
    /\s/.test(trimmed) ||
    hasControlChar(trimmed)
  ) {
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

/** 规范化地址以便与预设服务商及既有服务商进行主机与路径匹配。 */
export function normalizeEndpointForMatch(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    const path = parsed.pathname.replace(/\/+$/, '')
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${path.toLowerCase()}`
  } catch {
    return null
  }
}

/** 判断 `rawUrl` 是否与 `endpoints` 中的任意协议地址一致（兼容尾随 `/v1` 与 `/v1beta` 差异）。 */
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

/** 为各智能体配置表生成稳定且安全的 Kettu 托管服务商键名。 */
export function managedProviderKey(providerId: string): string {
  const slug = providerId
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40)
  return `kettu_${slug || 'provider'}`
}
