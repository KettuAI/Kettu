// Pure, runtime-agnostic parser and normalizer for Google Antigravity (`agy`) OAuth token files.
//
// Runs identically in Node.js (agent host), browser/Electron renderer, and mobile runtimes without
// DOM or Node globals. Performs strictly offline JSON/JWT decoding — zero outbound HTTP requests.

/** Recognized source formats for an imported Antigravity token file. */
export type AgyTokenFileFormat =
  'native' | 'legacy-oauth' | 'tools-array' | 'tools-object' | 'opencode-v3'

export interface DecodedAgyToken {
  email: string | null
  hasRefreshToken: boolean
  hasAccessToken: boolean
  accessToken: string | null
  refreshToken: string | null
  expiryMs: number | null
  expired: boolean
  authMethod: string | null
  usable: boolean
  rawObject: Record<string, unknown>
}

export interface ParsedAgyTokenCandidate {
  /** 0-based entry index in the imported file. */
  index: number
  email: string | null
  usable: boolean
  /** Serialized `antigravity-oauth-token` JSON ready for `agy`, or null when unusable. */
  normalizedJson: string | null
  format: AgyTokenFileFormat
}

export type ParsedAgyTokenFile =
  | {
      ok: true
      format: AgyTokenFileFormat
      accounts: ParsedAgyTokenCandidate[]
      usableCount: number
    }
  | {
      ok: false
      reason: 'invalid-json' | 'empty-list' | 'no-usable-token'
      totalCount: number
    }

const UTF8_DECODER = new TextDecoder()

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function cleanEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 200 || !trimmed.includes('@')) return null
  const [user, domain] = trimmed.split('@')
  if (!user || !domain || /\s/.test(trimmed)) return null
  return trimmed
}

function cleanString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function stripProjectSuffix(raw: string): string {
  return (raw.split('|')[0] ?? '').trim()
}

function decodeBase64Utf8(encoded: string): string | null {
  try {
    const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '')
    const pad = normalized.length % 4
    const padded = pad === 0 ? normalized : normalized + '='.repeat(4 - pad)
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i)
    }
    return UTF8_DECODER.decode(bytes)
  } catch {
    return null
  }
}

function decodeHexUtf8(encoded: string): string | null {
  const clean = encoded.trim()
  if (clean.length === 0 || clean.length % 2 !== 0 || /[^0-9a-f]/i.test(clean)) {
    return null
  }
  try {
    const bytes = new Uint8Array(clean.length / 2)
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16)
    }
    return UTF8_DECODER.decode(bytes)
  } catch {
    return null
  }
}

/** Unwraps go-keyring prefixes (`go-keyring-base64:` / `go-keyring-encoded:`) into UTF-8 text. */
export function unwrapKeyringEncoding(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('go-keyring-base64:')) {
    return decodeBase64Utf8(trimmed.slice('go-keyring-base64:'.length)) ?? ''
  }
  if (trimmed.startsWith('go-keyring-encoded:')) {
    return decodeHexUtf8(trimmed.slice('go-keyring-encoded:'.length)) ?? ''
  }
  return trimmed
}

function emailFromJwt(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const parts = raw.split('.')
  if (parts.length !== 3 || !parts[1]) return null
  try {
    const json = decodeBase64Utf8(parts[1])
    if (!json) return null
    const payload = asRecord(JSON.parse(json))
    return payload ? cleanEmail(payload.email) : null
  } catch {
    return null
  }
}

function decodeStoredObject(obj: Record<string, unknown>, now: number): DecodedAgyToken | null {
  const token = asRecord(obj.token)
  if (!token) return null
  const refreshToken = cleanString(token.refresh_token) || null
  const accessToken = cleanString(token.access_token) || null
  if (!refreshToken && !accessToken) return null
  const rawExpiry = typeof token.expiry === 'string' ? Date.parse(token.expiry) : Number.NaN
  // Go zero time ("0001-01-01T00:00:00Z") is negative in Unix ms and means "no expiry set".
  const expiryMs = Number.isFinite(rawExpiry) && rawExpiry > 0 ? rawExpiry : null
  const expired = expiryMs !== null && now >= expiryMs
  const email =
    cleanEmail(obj.id_token_email) ?? emailFromJwt(obj.id_token) ?? emailFromJwt(token.id_token)
  const authMethod = cleanString(obj.auth_method) || null
  return {
    email,
    hasRefreshToken: refreshToken !== null,
    hasAccessToken: accessToken !== null,
    accessToken,
    refreshToken,
    expiryMs,
    expired,
    authMethod,
    usable: refreshToken !== null || (accessToken !== null && !expired),
    rawObject: obj,
  }
}

/** Parses an `antigravity-oauth-token` JSON payload (raw or keyring-encoded). */
export function decodeAgyStoredToken(raw: string, now = Date.now()): DecodedAgyToken | null {
  const text = unwrapKeyringEncoding(raw)
  if (!text) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  const obj = asRecord(parsed)
  if (!obj) return null
  return decodeStoredObject(obj, now)
}

function parsePositiveExpiryMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Distinguish Unix seconds (10 digits) from milliseconds (13 digits).
    return value < 1e12 ? value * 1000 : value
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    const numeric = Number(trimmed)
    if (Number.isFinite(numeric) && numeric > 0) {
      return numeric < 1e12 ? numeric * 1000 : numeric
    }
    const parsed = Date.parse(trimmed)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return null
}

function buildNormalizedTokenJson(input: {
  refreshToken: string
  accessToken: string
  expiryMs: number
  tokenType: string
  authMethod: string
  email: string | null
}): string {
  const normalized: Record<string, unknown> = {
    token: {
      access_token: input.accessToken,
      token_type: input.tokenType || 'Bearer',
      refresh_token: input.refreshToken,
      // Epoch 0 ("1970-01-01T00:00:00.000Z") tells `agy` the access token is expired and must be
      // refreshed immediately via `refresh_token`.
      expiry: new Date(input.expiryMs).toISOString(),
    },
    auth_method: input.authMethod || 'consumer',
    ...(input.email ? { id_token_email: input.email } : {}),
  }
  return JSON.stringify(normalized)
}

function normalizeCandidateObject(
  value: unknown,
  index: number,
  fallbackFormat: AgyTokenFileFormat,
  now: number,
): ParsedAgyTokenCandidate {
  const obj = asRecord(value)
  if (!obj) {
    return { index, email: null, usable: false, normalizedJson: null, format: fallbackFormat }
  }

  // 1. Native `antigravity-oauth-token` structure.
  if (asRecord(obj.token)) {
    const decoded = decodeStoredObject(obj, now)
    if (decoded && decoded.usable) {
      return {
        index,
        email: decoded.email,
        usable: true,
        normalizedJson: JSON.stringify(decoded.rawObject),
        format: fallbackFormat === 'tools-object' ? 'native' : fallbackFormat,
      }
    }
    return {
      index,
      email: decoded?.email ?? cleanEmail(obj.id_token_email) ?? cleanEmail(obj.email),
      usable: false,
      normalizedJson: null,
      format: fallbackFormat === 'tools-object' ? 'native' : fallbackFormat,
    }
  }

  const meta = asRecord(obj.metadata)

  // 2. Legacy OAuth export record: { type: "oauth", refresh: "<token>|<project>", ... }.
  if (obj.type === 'oauth' && typeof obj.refresh === 'string') {
    const refresh = stripProjectSuffix(obj.refresh)
    const email = cleanEmail(obj.accountId) ?? cleanEmail(obj.email) ?? cleanEmail(meta?.email)
    if (!refresh) {
      return { index, email, usable: false, normalizedJson: null, format: 'legacy-oauth' }
    }
    const access = cleanString(obj.access)
    const rawExpires = Number(obj.expires)
    const expiryMs = access && Number.isFinite(rawExpires) && rawExpires > 0 ? rawExpires : 0
    return {
      index,
      email,
      usable: true,
      normalizedJson: buildNormalizedTokenJson({
        refreshToken: refresh,
        accessToken: access,
        expiryMs,
        tokenType: 'Bearer',
        authMethod: 'consumer',
        email,
      }),
      format: fallbackFormat === 'tools-object' ? 'legacy-oauth' : fallbackFormat,
    }
  }

  // 3. Flat Antigravity Tools / OpenCode v3 record: { email?, refresh_token | refreshToken, ... }.
  const email =
    cleanEmail(obj.email) ??
    cleanEmail(obj.id_token_email) ??
    cleanEmail(obj.accountId) ??
    cleanEmail(meta?.email) ??
    emailFromJwt(obj.id_token)
  const rawRefresh = cleanString(obj.refresh_token) || cleanString(obj.refreshToken)
  const refresh = rawRefresh ? stripProjectSuffix(rawRefresh) : ''
  const access = cleanString(obj.access_token) || cleanString(obj.accessToken)
  const parsedExpiry =
    parsePositiveExpiryMs(obj.expiry) ??
    parsePositiveExpiryMs(obj.expiry_date) ??
    parsePositiveExpiryMs(obj.expires)
  const accessUsable = Boolean(access && (parsedExpiry === null || now < parsedExpiry))
  const usable = Boolean(refresh) || accessUsable
  if (!usable) {
    return { index, email, usable: false, normalizedJson: null, format: fallbackFormat }
  }
  // Force epoch 0 whenever access_token is absent so `agy` refreshes immediately on first use.
  const expiryMs = access && parsedExpiry !== null ? parsedExpiry : 0
  const tokenType = cleanString(obj.token_type) || cleanString(obj.tokenType) || 'Bearer'
  const authMethod = cleanString(obj.auth_method) || cleanString(obj.authMethod) || 'consumer'
  return {
    index,
    email,
    usable: true,
    normalizedJson: buildNormalizedTokenJson({
      refreshToken: refresh,
      accessToken: access,
      expiryMs,
      tokenType,
      authMethod,
      email,
    }),
    format: fallbackFormat,
  }
}

/**
 * Parses an imported Antigravity token file (native `antigravity-oauth-token`, legacy OAuth
 * object, Antigravity Tools single/multi-account JSON array or flat object, or OpenCode Sync v3
 * `{ version, accounts: [...] }`) into candidate account entries ready for selection and import.
 */
export function parseImportedAgyTokenFile(raw: string, now = Date.now()): ParsedAgyTokenFile {
  const text = unwrapKeyringEncoding(raw)
  if (!text) return { ok: false, reason: 'invalid-json', totalCount: 0 }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'invalid-json', totalCount: 0 }
  }

  if (Array.isArray(parsed)) {
    if (parsed.length === 0) return { ok: false, reason: 'empty-list', totalCount: 0 }
    const accounts = parsed.map((entry, idx) =>
      normalizeCandidateObject(entry, idx, 'tools-array', now),
    )
    const usableCount = accounts.filter((account) => account.usable).length
    if (usableCount === 0) {
      return { ok: false, reason: 'no-usable-token', totalCount: accounts.length }
    }
    return { ok: true, format: 'tools-array', accounts, usableCount }
  }

  const obj = asRecord(parsed)
  if (!obj) return { ok: false, reason: 'invalid-json', totalCount: 0 }

  if (Array.isArray(obj.accounts)) {
    if (obj.accounts.length === 0) return { ok: false, reason: 'empty-list', totalCount: 0 }
    const accounts = obj.accounts.map((entry, idx) =>
      normalizeCandidateObject(entry, idx, 'opencode-v3', now),
    )
    const usableCount = accounts.filter((account) => account.usable).length
    if (usableCount === 0) {
      return { ok: false, reason: 'no-usable-token', totalCount: accounts.length }
    }
    return { ok: true, format: 'opencode-v3', accounts, usableCount }
  }

  const single = normalizeCandidateObject(obj, 0, 'tools-object', now)
  if (!single.usable) {
    return { ok: false, reason: 'no-usable-token', totalCount: 1 }
  }
  return { ok: true, format: single.format, accounts: [single], usableCount: 1 }
}

/**
 * Normalizes an imported token payload into the exact JSON structure `agy` reads from
 * `antigravity-oauth-token`. For multi-account payloads, `accountIndex` must select a specific
 * usable entry; single-account payloads (including 1-element arrays) normalize automatically.
 */
export function normalizeImportedAgyToken(
  raw: string,
  nowOrOptions?: number | { now?: number; accountIndex?: number },
): {
  json: string
  email: string | null
} | null {
  const now = typeof nowOrOptions === 'number' ? nowOrOptions : (nowOrOptions?.now ?? Date.now())
  const accountIndex = typeof nowOrOptions === 'number' ? undefined : nowOrOptions?.accountIndex
  const parsed = parseImportedAgyTokenFile(raw, now)
  if (!parsed.ok) return null

  if (accountIndex !== undefined) {
    const picked = parsed.accounts[accountIndex]
    if (!picked || !picked.usable || !picked.normalizedJson) return null
    return { json: picked.normalizedJson, email: picked.email }
  }

  if (parsed.accounts.length !== 1) return null
  const only = parsed.accounts[0]
  if (!only || !only.usable || !only.normalizedJson) return null
  return { json: only.normalizedJson, email: only.email }
}
