// Safe config validation, redaction, and endpoint matching helpers shared by all harness adapters.

import { isLoopbackUrl, maskKeyLast4, type ProviderEndpoints } from '@shared/providers'
import type { ProviderPresetHint } from './port'

const MAX_URL_CHARS = 2048
const MAX_MODEL_CHARS = 256
const MAX_KEY_CHARS = 4096

/** Validates an http(s) endpoint URL before writing or storing it. */
export function validateBaseUrl(raw: string): string {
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
  return trimmed.replace(/\/+$/, '')
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/** Validates a model id is a single non-empty token without whitespace or control chars. */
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

/** Validates a secret key or token is a single non-empty non-whitespace string. */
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

/** Returns only the last 4 characters of a secret when long enough to mask safely. */
export function redactKeyLast4(secret: string | null | undefined): string | null {
  return maskKeyLast4(secret?.trim())
}

/**
 * Formats an endpoint URL as `host/path` without scheme or credentials for notices and labels.
 */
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
 * Heuristic distinguishing a non-secret client signature on a loopback gateway (such as a short
 * slug like `local-claude-code` with no typical key prefix) from an API key.
 */
export function detectLocalSignature(baseUrl: string, token: string | null): string | null {
  if (!token || !isLoopbackUrl(baseUrl)) return null
  const trimmed = token.trim()
  if (!trimmed) return null
  if (/^(sk-|kgw_|pk_|ak_|Bearer\s)/i.test(trimmed)) return null
  if (trimmed.length <= 48 && /^[a-z0-9._-]+$/i.test(trimmed)) {
    return trimmed
  }
  return null
}

const PROTOCOL_PATH_SUFFIX_RE =
  /(?:\/v\d+(?:\/(?:chat\/completions|messages|responses))?|\/(?:chat\/completions|messages|responses)|\/anthropic(?:\/v\d+)?|\/openai(?:\/v\d+)?|\/v1beta)$/i

/** Normalizes loopback hostnames (`localhost`, `[::1]`, `127.0.0.1`) to one canonical host for matching. */
function canonicalHost(parsed: URL): string {
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const normalizedHost =
    host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1' ? '127.0.0.1' : host
  return parsed.port ? `${normalizedHost}:${parsed.port}` : normalizedHost
}

/** Normalizes a URL for endpoint host/path matching against presets and existing providers. */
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

/**
 * Canonical provider root key ignoring trailing protocol suffixes (`/v1`, `/anthropic`, `/openai`,
 * `/chat/completions`, `/messages`, `/responses`) and loopback hostname aliases (`localhost` vs
 * `127.0.0.1`), while preserving custom path prefixes (e.g. `/team-a` vs `/team-b`) and ports.
 */
export function canonicalProviderEndpointKey(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    const path = parsed.pathname.replace(/\/+$/, '').replace(PROTOCOL_PATH_SUFFIX_RE, '')
    return `${parsed.protocol}//${canonicalHost(parsed)}${path.toLowerCase()}`
  } catch {
    return null
  }
}

/** Checks whether `rawUrl` matches any endpoint in `endpoints`. */
export function matchesEndpointMap(rawUrl: string, endpoints: ProviderEndpoints): boolean {
  const target = normalizeEndpointForMatch(rawUrl)
  if (!target) return false
  const targetCanonical = canonicalProviderEndpointKey(rawUrl)
  for (const candidate of [endpoints.anthropic, endpoints.chat, endpoints.responses]) {
    if (!candidate) continue
    const normalized = normalizeEndpointForMatch(candidate)
    if (!normalized) continue
    if (target === normalized) return true
    if (target.replace(/\/v1$/, '') === normalized.replace(/\/v1$/, '')) return true
    if (targetCanonical && targetCanonical === canonicalProviderEndpointKey(candidate)) return true
  }
  return false
}

/** Finds a matching preset for a discovered endpoint URL. */
export function matchPresetByEndpoint(
  rawUrl: string,
  presets: readonly ProviderPresetHint[],
): ProviderPresetHint | null {
  for (const preset of presets) {
    if (matchesEndpointMap(rawUrl, preset.endpoints)) return preset
  }
  return null
}

/** Safe, stable config key derived from a provider id for harness config tables. */
export function managedProviderKey(providerId: string): string {
  const slug = providerId
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40)
  return `kettu_${slug || 'provider'}`
}

/** Whether `rawUrl` targets the active local Kettu gateway. */
export function isKettuGatewayUrl(rawUrl: string, gatewayBaseUrl: string | null): boolean {
  if (!gatewayBaseUrl) return false
  const a = normalizeEndpointForMatch(rawUrl)
  const b = normalizeEndpointForMatch(gatewayBaseUrl)
  if (!a || !b) return false
  return a === b || a.startsWith(`${b}/`)
}
