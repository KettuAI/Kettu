// External deep-link protocol (`kettu://provider/import`) for one-click model provider setup.
// Shared across main, preload, and renderer without Node.js or DOM globals.

import {
  PROVIDER_ID_RE,
  PROVIDER_MAX_BALANCE_SCALE,
  PROVIDER_MAX_HEADERS,
  PROVIDER_MAX_HEADER_NAME_CHARS,
  PROVIDER_MAX_HEADER_VALUE_CHARS,
  PROVIDER_MAX_KEY_BYTES,
  PROVIDER_MAX_MODELS,
  PROVIDER_MAX_MODEL_ID_CHARS,
  PROVIDER_MAX_NAME_CHARS,
  PROVIDER_MAX_URL_CHARS,
  PROVIDER_PROTOCOLS,
  isProviderAuthKind,
  parseBalanceJsonPath,
  type ProviderAuthKind,
  type ProviderBalanceSpec,
  type ProviderEndpoints,
  type ProviderPreset,
  type ProviderPresetRoute,
  type ProviderProtocol,
} from './providers'

export const KETTU_URL_SCHEME = 'kettu'
export const KETTU_URL_PREFIX = `${KETTU_URL_SCHEME}://`
export const PROVIDER_IMPORT_LINK_PREFIX = `${KETTU_URL_PREFIX}provider/import`

/** Hard cap on incoming deep-link length to prevent oversized URLs or payloads. */
export const PROVIDER_IMPORT_LINK_MAX_CHARS = 16_384

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const CURRENCY_RE = /^[A-Z]{3}$/
const SENSITIVE_HEADER_NAME_RE =
  /(?:^|[_-])(?:api[_-]?key|apikey|token|secret|password|passwd|passphrase|credential|private[_-]?key|auth|authorization|bearer|cookie|set[_-]?cookie|proxy[_-]?authorization|session[_-]?key|gateway[_-]?key|access[_-]?key|client[_-]?secret|pat|jwt)(?:$|[_-])/i

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function stripControlChars(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code > 0x1f && code !== 0x7f) out += value[i]
  }
  return out
}

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

export interface ProviderImportLink {
  /** Bundled or signed preset id (endpoints stay locked to the signed preset when matched). */
  presetId?: string
  /** Optional signed preset route id (such as `cn` or `cf` in `preset.routes`). */
  routeId?: string
  /** Optional display name. */
  name?: string
  /** Single base address for automatic multi-protocol detection (custom providers). */
  baseUrl?: string
  /** Explicit per-protocol endpoints (custom providers). */
  endpoints?: ProviderEndpoints
  /** Upstream authentication method. */
  authKind?: ProviderAuthKind
  /** Non-sensitive static HTTP headers. */
  headers?: Record<string, string>
  /** Pre-populated upstream model ids. */
  models?: string[]
  /** Optional API key carried in the link (prefer `#key=...`; never logged). */
  apiKey?: string
  /** Optional ISO 4217 currency code (e.g. `CNY`, `USD`). */
  currency?: string
  /** Optional balance query specification for custom providers. */
  balanceSpec?: ProviderBalanceSpec
}

export type ProviderImportLinkErrorReason =
  | 'not_provider_import'
  | 'too_long'
  | 'invalid_url'
  | 'invalid_data'
  | 'missing_target'
  | 'invalid_endpoint'
  | 'invalid_auth'

export type ProviderImportLinkParseResult =
  { ok: true; draft: ProviderImportLink } | { ok: false; reason: ProviderImportLinkErrorReason }

export type ResolvedProviderImport =
  | {
      kind: 'preset'
      preset: ProviderPreset
      /** Matched signed route from `preset.routes`, when specified or inferred from a signed route host. */
      route?: ProviderPresetRoute
      /** Display name override when the link supplied one distinct from the preset. */
      name?: string
      apiKey?: string
      currency?: string
      /** Non-sensitive custom headers appended by the link, if any. */
      headers?: Record<string, string>
    }
  | {
      kind: 'custom'
      name: string
      baseUrl?: string
      endpoints: ProviderEndpoints
      authKind: ProviderAuthKind
      headers?: Record<string, string>
      models: string[]
      apiKey?: string
      currency?: string
      balanceSpec?: ProviderBalanceSpec
      /** Set when the link named a preset id not present in the local manifest and fell back. */
      unknownPresetId?: string
    }
  | {
      kind: 'unknown_preset'
      presetId: string
    }

/** True when `raw` starts with the `kettu://` custom URL scheme (case-insensitive). */
export function isKettuDeepLink(raw: string): boolean {
  return raw.trim().toLowerCase().startsWith(KETTU_URL_PREFIX)
}

/** Finds the first `kettu://` argument in a process `argv` array, or null when none is present. */
export function findKettuDeepLinkInArgv(argv: readonly string[]): string | null {
  for (const arg of argv) {
    if (typeof arg === 'string' && isKettuDeepLink(arg)) {
      return arg.trim()
    }
  }
  return null
}

/** Strips `kettu://` deep-link arguments before relaunching the app. */
export function stripKettuDeepLinksFromArgv(argv: readonly string[]): string[] {
  return argv.filter((arg) => !isKettuDeepLink(arg))
}

/**
 * Returns a log-safe summary of a `kettu://` URL containing only scheme, host, and path.
 * Never includes query parameters, fragments, or embedded secrets.
 */
export function redactKettuDeepLink(raw: string): string {
  const trimmed = raw.trim()
  if (!isKettuDeepLink(trimmed)) return '[non-kettu-url]'
  try {
    const parsed = new URL(trimmed)
    const host = parsed.hostname.toLowerCase()
    const pathname = parsed.pathname.replace(/\/+$/, '') || ''
    // Whoever has the code of a Marketplace listing can see it, so logs leave the listing out.
    if (host === 'marketplace') return `${KETTU_URL_PREFIX}marketplace/[listing]`
    // Session and request links can name a computer before the id, which logs leave out like `?host=`.
    let safePath = pathname
    if (host === 'session' || host === 'request') {
      safePath = pathname.replace(/^\/+.*\/(?=[^/]+$)/, '/[host]/')
    } else if (host === 'artifact') {
      // Artifact links can carry a heading slug, sheet name, or file path after the artifact id.
      safePath = pathname.replace(/^(\/+[^/]+)\/.+$/, '$1/[place]')
    }
    return `${KETTU_URL_PREFIX}${host}${safePath}`
  } catch {
    return `${KETTU_URL_PREFIX}[invalid]`
  }
}

function decodeBase64UrlUtf8(encoded: string): string | null {
  const compact = encoded.replace(/\s+/g, '')
  if (!compact) return null
  const standard = compact.replace(/-/g, '+').replace(/_/g, '/')
  const rem = standard.length % 4
  if (rem === 1) return null
  const padded = rem === 0 ? standard : standard + '='.repeat(4 - rem)
  try {
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i)
    }
    return utf8Decoder.decode(bytes)
  } catch {
    return null
  }
}

function encodeBase64UrlUtf8(text: string): string {
  const bytes = utf8Encoder.encode(text)
  let binary = ''
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/**
 * Parses `a=b&c=d` from a URL fragment without turning `+` into a space, so unencoded
 * base64-style API keys pasted into `#key=...` remain intact.
 */
function parseFragmentParams(hash: string): Map<string, string> {
  const out = new Map<string, string>()
  const body = hash.startsWith('#') ? hash.slice(1) : hash
  if (!body) return out
  for (const part of body.split('&')) {
    if (!part) continue
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const rawName = part.slice(0, eq)
    const rawValue = part.slice(eq + 1)
    try {
      const name = decodeURIComponent(rawName).trim()
      const value = decodeURIComponent(rawValue)
      if (name) out.set(name, value)
    } catch {
      const name = rawName.trim()
      if (name) out.set(name, rawValue)
    }
  }
  return out
}

function readKeyFromRecord(record: Record<string, unknown>): string | null {
  for (const field of ['key', 'apiKey', 'api_key']) {
    const val = record[field]
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  return null
}

/**
 * Extracts any API key candidates carried in a deep link (fragment, query, or base64url `data`)
 * so the main process can register them with the log redactor before any further processing.
 */
export function extractDeepLinkSecrets(raw: string): string[] {
  const trimmed = raw.trim()
  if (!trimmed || !isKettuDeepLink(trimmed) || trimmed.length > PROVIDER_IMPORT_LINK_MAX_CHARS) {
    return []
  }
  const secrets = new Set<string>()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return []
  }

  const fragment = parseFragmentParams(parsed.hash)
  for (const field of ['key', 'apiKey', 'api_key']) {
    const val = fragment.get(field)?.trim()
    if (val && !hasControlChars(val)) secrets.add(val)
  }

  for (const field of ['key', 'apiKey', 'api_key']) {
    const val = parsed.searchParams.get(field)?.trim()
    if (val && !hasControlChars(val)) secrets.add(val)
  }

  const dataParam = parsed.searchParams.get('data')?.trim()
  if (dataParam) {
    const jsonText = decodeBase64UrlUtf8(dataParam)
    if (jsonText) {
      try {
        const obj: unknown = JSON.parse(jsonText)
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          const key = readKeyFromRecord(obj as Record<string, unknown>)
          if (key && !hasControlChars(key)) secrets.add(key)
        }
      } catch {
        // Ignore malformed data here; full parser reports `invalid_data`.
      }
    }
  }

  return [...secrets]
}

function validateHttpUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > PROVIDER_MAX_URL_CHARS || hasControlChars(trimmed)) {
    return null
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (!parsed.hostname) return null
  // Reject URLs with embedded credentials (`https://user:pass@host`).
  if (parsed.username || parsed.password) return null
  return trimmed.replace(/\/+$/, '')
}

function sanitizeHeaders(input: unknown): Record<string, string> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  const out: Record<string, string> = {}
  let count = 0
  for (const [rawName, rawValue] of Object.entries(input as Record<string, unknown>)) {
    if (count >= PROVIDER_MAX_HEADERS) break
    if (typeof rawValue !== 'string') continue
    const name = rawName.trim()
    const value = rawValue.trim()
    if (!name || !value) continue
    if (
      name.length > PROVIDER_MAX_HEADER_NAME_CHARS ||
      value.length > PROVIDER_MAX_HEADER_VALUE_CHARS
    ) {
      continue
    }
    if (!HEADER_NAME_RE.test(name) || hasControlChars(value)) continue
    if (SENSITIVE_HEADER_NAME_RE.test(name)) continue
    out[name] = value
    count++
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function sanitizeModels(input: unknown): string[] | undefined {
  const rawList: string[] = []
  if (typeof input === 'string') {
    for (const part of input.split(',')) rawList.push(part)
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === 'string') rawList.push(item)
    }
  } else {
    return undefined
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of rawList) {
    const id = item.trim()
    if (!id || id.length > PROVIDER_MAX_MODEL_ID_CHARS || hasControlChars(id)) continue
    if (seen.has(id)) continue
    seen.add(id)
    out.push(id)
    if (out.length >= PROVIDER_MAX_MODELS) break
  }
  return out.length > 0 ? out : undefined
}

function sanitizeApiKey(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed || hasControlChars(trimmed)) return undefined
  if (utf8Encoder.encode(trimmed).byteLength > PROVIDER_MAX_KEY_BYTES) return undefined
  return trimmed
}

function sanitizeName(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined
  const cleaned = stripControlChars(raw).trim()
  if (!cleaned) return undefined
  return cleaned.slice(0, PROVIDER_MAX_NAME_CHARS)
}

function sanitizeCurrency(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined
  const upper = raw.trim().toUpperCase()
  return CURRENCY_RE.test(upper) ? upper : undefined
}

function isProviderImportUrl(parsed: URL): boolean {
  if (parsed.protocol !== `${KETTU_URL_SCHEME}:`) return false
  const host = parsed.hostname.toLowerCase()
  const path = parsed.pathname.toLowerCase().replace(/\/+$/, '')
  return host === 'provider' && path === '/import'
}

/** Parses and validates a `kettu://provider/import` deep link. */
export function parseProviderImportLink(raw: string): ProviderImportLinkParseResult {
  const trimmed = raw.trim()
  if (!isKettuDeepLink(trimmed)) {
    return { ok: false, reason: 'not_provider_import' }
  }
  if (trimmed.length > PROVIDER_IMPORT_LINK_MAX_CHARS) {
    return { ok: false, reason: 'too_long' }
  }
  if (hasControlChars(trimmed)) {
    return { ok: false, reason: 'invalid_url' }
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, reason: 'invalid_url' }
  }

  if (!isProviderImportUrl(parsed)) {
    return { ok: false, reason: 'not_provider_import' }
  }

  const sp = parsed.searchParams
  const fragment = parseFragmentParams(parsed.hash)

  // Optional structured `data` payload (base64url JSON); explicit query params override it.
  let dataObj: Record<string, unknown> | null = null
  const dataRaw = sp.get('data')?.trim()
  if (dataRaw) {
    const decoded = decodeBase64UrlUtf8(dataRaw)
    if (!decoded) return { ok: false, reason: 'invalid_data' }
    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(decoded)
    } catch {
      return { ok: false, reason: 'invalid_data' }
    }
    if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
      return { ok: false, reason: 'invalid_data' }
    }
    dataObj = parsedJson as Record<string, unknown>
  }

  const pickStr = (queryKeys: readonly string[], dataKeys: readonly string[]): string | null => {
    for (const key of queryKeys) {
      const val = sp.get(key)
      if (val !== null && val.trim() !== '') return val.trim()
    }
    if (dataObj) {
      for (const key of dataKeys) {
        const val = dataObj[key]
        if (typeof val === 'string' && val.trim() !== '') return val.trim()
      }
    }
    return null
  }

  const rawPreset = pickStr(['preset', 'presetId'], ['preset', 'presetId'])
  let presetId: string | undefined
  if (rawPreset) {
    const normalized = rawPreset.toLowerCase()
    if (!PROVIDER_ID_RE.test(normalized)) return { ok: false, reason: 'invalid_data' }
    presetId = normalized
  }

  const rawRoute = pickStr(['route', 'routeId'], ['route', 'routeId'])
  let routeId: string | undefined
  if (rawRoute) {
    const normalized = rawRoute.toLowerCase()
    if (!PROVIDER_ID_RE.test(normalized)) return { ok: false, reason: 'invalid_data' }
    routeId = normalized
  }

  const name = sanitizeName(pickStr(['name'], ['name']))
  const currency = sanitizeCurrency(pickStr(['currency'], ['currency']))

  // Auth kind
  const rawAuth = pickStr(['auth', 'authKind'], ['auth', 'authKind'])
  let authKind: ProviderAuthKind | undefined
  if (rawAuth) {
    const lowered = rawAuth.toLowerCase()
    if (!isProviderAuthKind(lowered)) return { ok: false, reason: 'invalid_auth' }
    authKind = lowered
  }

  // Base URL (for automatic 3-protocol probing)
  const rawBaseUrl = pickStr(['baseUrl', 'base_url', 'url'], ['baseUrl', 'base_url', 'url'])
  let baseUrl: string | undefined
  if (rawBaseUrl) {
    const valid = validateHttpUrl(rawBaseUrl)
    if (!valid) return { ok: false, reason: 'invalid_endpoint' }
    baseUrl = valid
  }

  // Explicit per-protocol endpoints
  const endpoints: ProviderEndpoints = {}
  const dataEndpoints =
    dataObj?.['endpoints'] &&
    typeof dataObj['endpoints'] === 'object' &&
    !Array.isArray(dataObj['endpoints'])
      ? (dataObj['endpoints'] as Record<string, unknown>)
      : null

  const protoAliases: Record<ProviderProtocol, readonly string[]> = {
    anthropic: ['anthropic'],
    chat: ['chat', 'openai'],
    responses: ['responses'],
    gemini: ['gemini'],
  }

  for (const proto of PROVIDER_PROTOCOLS) {
    let rawVal: string | null = null
    for (const alias of protoAliases[proto]) {
      const qVal = sp.get(alias)?.trim()
      if (qVal) {
        rawVal = qVal
        break
      }
    }
    if (!rawVal && dataEndpoints) {
      for (const alias of protoAliases[proto]) {
        const dVal = dataEndpoints[alias]
        if (typeof dVal === 'string' && dVal.trim()) {
          rawVal = dVal.trim()
          break
        }
      }
    }
    if (!rawVal && dataObj) {
      for (const alias of protoAliases[proto]) {
        const dVal = dataObj[alias]
        if (typeof dVal === 'string' && dVal.trim()) {
          rawVal = dVal.trim()
          break
        }
      }
    }
    if (rawVal) {
      const valid = validateHttpUrl(rawVal)
      if (!valid) return { ok: false, reason: 'invalid_endpoint' }
      endpoints[proto] = valid
    }
  }

  // Headers: query JSON overrides/merges over `data.headers`
  let headers: Record<string, string> | undefined
  if (dataObj?.['headers'] !== undefined) {
    headers = sanitizeHeaders(dataObj['headers'])
  }
  const rawHeadersQuery = sp.get('headers')?.trim()
  if (rawHeadersQuery) {
    let parsedHeaders: unknown
    try {
      parsedHeaders = JSON.parse(rawHeadersQuery)
    } catch {
      return { ok: false, reason: 'invalid_data' }
    }
    if (!parsedHeaders || typeof parsedHeaders !== 'object' || Array.isArray(parsedHeaders)) {
      return { ok: false, reason: 'invalid_data' }
    }
    const queryHeaders = sanitizeHeaders(parsedHeaders)
    if (queryHeaders) {
      headers = { ...(headers ?? {}), ...queryHeaders }
    }
  }

  // Models: query comma-separated overrides `data.models`
  const modelsQuery = sp.get('models')
  const models =
    modelsQuery !== null && modelsQuery.trim() !== ''
      ? sanitizeModels(modelsQuery)
      : sanitizeModels(dataObj?.['models'])

  // Optional balance specification (custom providers only; signed presets keep their manifest spec).
  const dataBalance =
    dataObj?.['balance'] &&
    typeof dataObj['balance'] === 'object' &&
    !Array.isArray(dataObj['balance'])
      ? (dataObj['balance'] as Record<string, unknown>)
      : null
  const pickBalanceStr = (
    queryKeys: readonly string[],
    dataKeys: readonly string[],
  ): string | null => {
    for (const key of queryKeys) {
      const val = sp.get(key)
      if (val !== null && val.trim() !== '') return val.trim()
    }
    if (dataBalance) {
      for (const key of dataKeys) {
        const val = dataBalance[key]
        if (typeof val === 'string' && val.trim() !== '') return val.trim()
      }
    }
    if (dataObj) {
      for (const key of queryKeys) {
        const val = dataObj[key]
        if (typeof val === 'string' && val.trim() !== '') return val.trim()
      }
    }
    return null
  }
  const rawBalanceReader = pickBalanceStr(['balanceReader', 'balance_reader'], ['reader'])
  let balanceSpec: ProviderBalanceSpec | undefined
  if (rawBalanceReader) {
    const reader = rawBalanceReader.toLowerCase()
    if (!PROVIDER_ID_RE.test(reader)) return { ok: false, reason: 'invalid_data' }
    const rawBalanceUrl = pickBalanceStr(['balanceUrl', 'balance_url'], ['url'])
    let balanceUrl: string | undefined
    if (rawBalanceUrl) {
      const valid = validateHttpUrl(rawBalanceUrl)
      if (!valid) return { ok: false, reason: 'invalid_endpoint' }
      balanceUrl = valid
    }
    const rawBalancePath = pickBalanceStr(
      ['balancePath', 'balance_path', 'balanceJsonPath'],
      ['jsonPath', 'path'],
    )
    let balanceJsonPath: string | undefined
    if (rawBalancePath) {
      if (!parseBalanceJsonPath(rawBalancePath)) return { ok: false, reason: 'invalid_data' }
      balanceJsonPath = rawBalancePath.trim()
    }
    const balanceCurrency = sanitizeCurrency(
      pickBalanceStr(['balanceCurrency', 'balance_currency'], ['currency']),
    )
    const rawScale =
      sp.get('balanceScale') ??
      sp.get('balance_scale') ??
      (dataBalance?.['scale'] !== undefined ? String(dataBalance['scale']) : null) ??
      (dataObj?.['balanceScale'] !== undefined ? String(dataObj['balanceScale']) : null)
    let balanceScale: number | undefined
    if (rawScale !== null && rawScale.trim() !== '') {
      const num = Number(rawScale.trim())
      if (!Number.isFinite(num) || num <= 0 || num > PROVIDER_MAX_BALANCE_SCALE) {
        return { ok: false, reason: 'invalid_data' }
      }
      balanceScale = num
    }
    if (reader === 'custom' && (!balanceUrl || !balanceJsonPath)) {
      return { ok: false, reason: 'invalid_data' }
    }
    balanceSpec = {
      reader,
      ...(balanceUrl ? { url: balanceUrl } : {}),
      ...(balanceJsonPath ? { jsonPath: balanceJsonPath } : {}),
      ...(balanceCurrency ? { currency: balanceCurrency } : {}),
      ...(balanceScale !== undefined ? { scale: balanceScale } : {}),
    }
  }

  // API key: fragment (`#key=...`) has highest priority, then query (`?key=...`), then `data.key`.
  const fragmentKey =
    fragment.get('key') ?? fragment.get('apiKey') ?? fragment.get('api_key') ?? null
  const queryKey = sp.get('key') ?? sp.get('apiKey') ?? sp.get('api_key') ?? null
  const dataKey = dataObj ? readKeyFromRecord(dataObj) : null
  const apiKey = sanitizeApiKey(fragmentKey ?? queryKey ?? dataKey)

  const hasEndpoints = Object.keys(endpoints).length > 0
  if (!presetId && !baseUrl && !hasEndpoints) {
    return { ok: false, reason: 'missing_target' }
  }

  const draft: ProviderImportLink = {
    ...(presetId ? { presetId } : {}),
    ...(routeId ? { routeId } : {}),
    ...(name ? { name } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(hasEndpoints ? { endpoints } : {}),
    ...(authKind ? { authKind } : {}),
    ...(headers ? { headers } : {}),
    ...(models ? { models } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(currency ? { currency } : {}),
    ...(balanceSpec ? { balanceSpec } : {}),
  }

  return { ok: true, draft }
}

function hostOfUrl(raw: string): string | null {
  try {
    return new URL(raw).host
  } catch {
    return null
  }
}

function originOfUrl(raw: string): string | null {
  try {
    return new URL(raw).origin.toLowerCase()
  } catch {
    return null
  }
}

function normalizedUrlKey(raw: string): string | null {
  try {
    const parsed = new URL(raw)
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/'
    const origin = parsed.origin.toLowerCase()
    return parsed.search ? `${origin}${pathname}${parsed.search}` : `${origin}${pathname}`
  } catch {
    return null
  }
}

function collectDraftUrls(draft: ProviderImportLink): string[] {
  const urls: string[] = []
  if (draft.baseUrl) urls.push(draft.baseUrl)
  if (draft.endpoints) {
    for (const proto of PROVIDER_PROTOCOLS) {
      const val = draft.endpoints[proto]
      if (val) urls.push(val)
    }
  }
  if (draft.balanceSpec?.url) urls.push(draft.balanceSpec.url)
  return urls
}

function collectPresetSignedUrls(preset: ProviderPreset): {
  origins: Set<string>
  urls: Set<string>
} {
  const origins = new Set<string>()
  const urls = new Set<string>()
  const addEndpoints = (ep: ProviderEndpoints) => {
    for (const proto of PROVIDER_PROTOCOLS) {
      const raw = ep[proto]
      if (!raw) continue
      const origin = originOfUrl(raw)
      if (origin) origins.add(origin)
      const key = normalizedUrlKey(raw)
      if (key) urls.add(key)
    }
  }
  addEndpoints(preset.endpoints)
  for (const route of preset.routes ?? []) {
    addEndpoints(route.endpoints)
  }
  return { origins, urls }
}

/**
 * Matches a link without an explicit `preset` against the local signed catalog when every URL
 * in the link belongs strictly to one non-local signed preset's whitelisted origins (and no
 * conflicting auth mode or custom balance reader was requested).
 */
function matchSignedPresetByUrl(
  draft: ProviderImportLink,
  presets: readonly ProviderPreset[],
): ProviderPreset | undefined {
  if (draft.balanceSpec?.reader === 'custom') return undefined

  const draftUrls = collectDraftUrls(draft)
  if (draftUrls.length === 0) return undefined

  const draftOrigins: string[] = []
  const draftUrlKeys: string[] = []
  for (const raw of draftUrls) {
    const origin = originOfUrl(raw)
    const key = normalizedUrlKey(raw)
    if (!origin || !key) return undefined
    draftOrigins.push(origin)
    draftUrlKeys.push(key)
  }

  const candidates: Array<{ preset: ProviderPreset; urls: Set<string> }> = []
  for (const preset of presets) {
    if (preset.category === 'local') continue
    if (draft.authKind && draft.authKind !== preset.authKind) continue
    const signed = collectPresetSignedUrls(preset)
    if (signed.origins.size === 0) continue
    if (draftOrigins.every((origin) => signed.origins.has(origin))) {
      candidates.push({ preset, urls: signed.urls })
    }
  }

  if (candidates.length === 1) {
    return candidates[0]!.preset
  }
  if (candidates.length > 1) {
    const exact = candidates.filter((candidate) =>
      draftUrlKeys.every((key) => candidate.urls.has(key)),
    )
    if (exact.length === 1) {
      return exact[0]!.preset
    }
  }
  return undefined
}

function matchSignedPresetRoute(
  preset: ProviderPreset,
  draft: ProviderImportLink,
): ProviderPresetRoute | undefined {
  const routes = preset.routes
  if (!routes || routes.length === 0) return undefined
  if (draft.routeId) {
    const byId = routes.find((r) => r.id.toLowerCase() === draft.routeId!.toLowerCase())
    if (byId) return byId
  }
  const candidateHosts = new Set<string>()
  if (draft.baseUrl) {
    const h = hostOfUrl(draft.baseUrl)?.toLowerCase()
    if (h) candidateHosts.add(h)
  }
  if (draft.endpoints) {
    for (const proto of PROVIDER_PROTOCOLS) {
      const val = draft.endpoints[proto]
      if (!val) continue
      const h = hostOfUrl(val)?.toLowerCase()
      if (h) candidateHosts.add(h)
    }
  }
  if (candidateHosts.size > 0) {
    for (const route of routes) {
      for (const proto of PROVIDER_PROTOCOLS) {
        const url = route.endpoints[proto]
        if (!url) continue
        const routeHost = hostOfUrl(url)?.toLowerCase()
        if (routeHost && candidateHosts.has(routeHost)) return route
      }
    }
  }
  return undefined
}

function buildMatchedPresetImport(
  preset: ProviderPreset,
  draft: ProviderImportLink,
): ResolvedProviderImport {
  const route = matchSignedPresetRoute(preset, draft)
  return {
    kind: 'preset',
    preset,
    ...(route ? { route } : {}),
    ...(draft.name ? { name: draft.name } : {}),
    ...(draft.apiKey ? { apiKey: draft.apiKey } : {}),
    ...(draft.currency ? { currency: draft.currency } : {}),
    ...(draft.headers ? { headers: draft.headers } : {}),
  }
}

/**
 * Resolves a parsed import link against the local signed preset catalog.
 * Security invariants:
 * - When a signed preset matches `draft.presetId`, its endpoints stay locked to the signed
 *   preset manifest so external links cannot impersonate an official preset while redirecting
 *   requests to another host.
 * - When `draft.presetId` is omitted and every URL in the link uniquely matches a non-local
 *   signed preset's whitelisted origins, it resolves to that signed preset (and matching route).
 */
export function resolveProviderImportTarget(
  draft: ProviderImportLink,
  presets: readonly ProviderPreset[],
): ResolvedProviderImport {
  if (draft.presetId) {
    const matched = presets.find((p) => p.id.toLowerCase() === draft.presetId!.toLowerCase())
    if (matched) {
      return buildMatchedPresetImport(matched, draft)
    }
    const hasCustomFallback =
      Boolean(draft.baseUrl) || Object.keys(draft.endpoints ?? {}).length > 0
    if (!hasCustomFallback) {
      return { kind: 'unknown_preset', presetId: draft.presetId }
    }
  } else {
    const matchedByUrl = matchSignedPresetByUrl(draft, presets)
    if (matchedByUrl) {
      return buildMatchedPresetImport(matchedByUrl, draft)
    }
  }

  const endpoints: ProviderEndpoints = { ...(draft.endpoints ?? {}) }
  const firstUrl =
    draft.baseUrl ??
    endpoints.anthropic ??
    endpoints.chat ??
    endpoints.responses ??
    endpoints.gemini ??
    ''
  const fallbackName = (firstUrl ? hostOfUrl(firstUrl) : null) ?? ''

  return {
    kind: 'custom',
    name: draft.name ?? fallbackName,
    ...(draft.baseUrl ? { baseUrl: draft.baseUrl } : {}),
    endpoints,
    authKind: draft.authKind ?? 'bearer',
    ...(draft.headers ? { headers: draft.headers } : {}),
    models: draft.models ?? [],
    ...(draft.apiKey ? { apiKey: draft.apiKey } : {}),
    ...(draft.currency ? { currency: draft.currency } : {}),
    ...(draft.balanceSpec ? { balanceSpec: draft.balanceSpec } : {}),
    ...(draft.presetId ? { unknownPresetId: draft.presetId } : {}),
  }
}

/** Collects distinct `host[:port]` strings that an imported provider will send requests to. */
export function summarizeImportTargetHosts(
  endpoints: ProviderEndpoints,
  baseUrl?: string,
  balanceUrl?: string,
): string[] {
  const hosts = new Set<string>()
  if (baseUrl) {
    const h = hostOfUrl(baseUrl)
    if (h) hosts.add(h)
  }
  for (const proto of PROVIDER_PROTOCOLS) {
    const url = endpoints[proto]
    if (!url) continue
    const h = hostOfUrl(url)
    if (h) hosts.add(h)
  }
  if (balanceUrl) {
    const h = hostOfUrl(balanceUrl)
    if (h) hosts.add(h)
  }
  return [...hosts]
}

/** Builds a canonical `kettu://provider/import` link, placing any API key in `#key=...`. */
export function buildProviderImportLink(
  draft: ProviderImportLink,
  options?: { useDataPayload?: boolean },
): string {
  const sp = new URLSearchParams()
  if (options?.useDataPayload) {
    const payload: Record<string, unknown> = {}
    if (draft.presetId) payload['preset'] = draft.presetId
    if (draft.routeId) payload['route'] = draft.routeId
    if (draft.name) payload['name'] = draft.name
    if (draft.baseUrl) payload['baseUrl'] = draft.baseUrl
    if (draft.endpoints && Object.keys(draft.endpoints).length > 0) {
      payload['endpoints'] = draft.endpoints
    }
    if (draft.authKind) payload['auth'] = draft.authKind
    if (draft.headers && Object.keys(draft.headers).length > 0) {
      payload['headers'] = draft.headers
    }
    if (draft.models && draft.models.length > 0) payload['models'] = draft.models
    if (draft.currency) payload['currency'] = draft.currency
    if (draft.balanceSpec) payload['balance'] = draft.balanceSpec
    sp.set('data', encodeBase64UrlUtf8(JSON.stringify(payload)))
  } else {
    if (draft.presetId) sp.set('preset', draft.presetId)
    if (draft.routeId) sp.set('route', draft.routeId)
    if (draft.name) sp.set('name', draft.name)
    if (draft.baseUrl) sp.set('baseUrl', draft.baseUrl)
    if (draft.endpoints) {
      for (const proto of PROVIDER_PROTOCOLS) {
        const val = draft.endpoints[proto]
        if (val) sp.set(proto, val)
      }
    }
    if (draft.authKind) sp.set('auth', draft.authKind)
    if (draft.headers && Object.keys(draft.headers).length > 0) {
      sp.set('headers', JSON.stringify(draft.headers))
    }
    if (draft.models && draft.models.length > 0) {
      sp.set('models', draft.models.join(','))
    }
    if (draft.currency) sp.set('currency', draft.currency)
    if (draft.balanceSpec) {
      sp.set('balanceReader', draft.balanceSpec.reader)
      if (draft.balanceSpec.url) sp.set('balanceUrl', draft.balanceSpec.url)
      if (draft.balanceSpec.jsonPath) sp.set('balancePath', draft.balanceSpec.jsonPath)
      if (draft.balanceSpec.currency) sp.set('balanceCurrency', draft.balanceSpec.currency)
      if (draft.balanceSpec.scale !== undefined) {
        sp.set('balanceScale', String(draft.balanceSpec.scale))
      }
    }
  }

  const query = sp.toString()
  const hash = draft.apiKey ? `#key=${encodeURIComponent(draft.apiKey)}` : ''
  return `${PROVIDER_IMPORT_LINK_PREFIX}${query ? `?${query}` : ''}${hash}`
}
