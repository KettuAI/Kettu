// Built-in balance readers for official vendors, common open-source gateways (Sub2API, New-API / One-API),
// and user-configured JSON endpoints. Local loopback gateways and providers without a balance spec return null.

import {
  deriveBalanceEndpointUrl,
  deriveProviderOriginBase,
  parseBalanceJsonPath,
  type ModelProvider,
  type ProviderAuthKind,
  type ProviderBalance,
  type ProviderBalancePart,
  type ProviderBalanceSpec,
  type ProviderEndpoints,
} from '@shared/providers'
import { createRedactor } from '@shared/log/redact'
import { hostFetch } from '../network'
import type { Fetch } from '../proxy-fetch'
import { readLimited } from '../registry'
import { createProviderProbeFetch } from './probe-fetch'

const BALANCE_TIMEOUT_MS = 10_000
const AUTO_DETECT_TIMEOUT_MS = 5_000
const MAX_BALANCE_BYTES = 128 * 1024
const NEW_API_DEFAULT_QUOTA_PER_UNIT = 500_000
// One-API / New-API report 100,000,000 USD as hard_limit_usd when a token has unlimited quota.
const OPENAI_BILLING_UNLIMITED_THRESHOLD_USD = 100_000_000
const CURRENCY_CODE_RE = /^[A-Z]{3,8}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function roundAmount(value: number): number {
  return Number(value.toFixed(4))
}

function normalizeCurrency(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  if (!trimmed) return fallback
  if (trimmed === '$') return 'USD'
  if (trimmed === '¥' || trimmed === '￥') return 'CNY'
  if (trimmed === '€') return 'EUR'
  if (trimmed === '£') return 'GBP'
  const upper = trimmed.toUpperCase()
  if (upper === 'RMB') return 'CNY'
  return CURRENCY_CODE_RE.test(upper) ? upper : fallback
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const target = name.toLowerCase()
  return Object.keys(headers).some((key) => key.toLowerCase() === target)
}

function buildBalanceHeaders(
  extraHeaders: Record<string, string> | undefined,
  authKind: ProviderAuthKind,
  apiKey: string | null,
): Record<string, string> {
  const headers: Record<string, string> = { ...(extraHeaders ?? {}) }
  if (!hasHeader(headers, 'accept')) {
    headers['Accept'] = 'application/json'
  }
  if (apiKey) {
    if (authKind === 'x-api-key') {
      if (!hasHeader(headers, 'x-api-key')) headers['x-api-key'] = apiKey
    } else if (authKind === 'bearer') {
      if (!hasHeader(headers, 'authorization')) headers['Authorization'] = `Bearer ${apiKey}`
    }
  }
  return headers
}

type JsonFetchResult = { ok: true; body: unknown } | { ok: false; status?: number; error: string }

async function fetchBalanceJson(
  url: string,
  headers: Record<string, string>,
  fetchFn: Fetch,
  timeoutMs = BALANCE_TIMEOUT_MS,
): Promise<JsonFetchResult> {
  const response = await createProviderProbeFetch(fetchFn)(url, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) {
    void response.body?.cancel()
    return {
      ok: false,
      status: response.status,
      error: `Balance request failed (HTTP ${response.status}).`,
    }
  }
  const text = await readLimited(response, MAX_BALANCE_BYTES)
  if (text === null) {
    return { ok: false, error: 'Balance response was too large.' }
  }
  try {
    return { ok: true, body: JSON.parse(text) as unknown }
  } catch {
    return { ok: false, error: 'Balance response format was not recognized.' }
  }
}

function parseDeepSeekBalance(body: unknown, now: number): ProviderBalance | null {
  if (!isRecord(body) || !Array.isArray(body.balance_infos) || body.balance_infos.length === 0) {
    return null
  }
  const preferred =
    body.balance_infos.find((item) => isRecord(item) && item.currency === 'CNY') ??
    body.balance_infos[0]
  if (!isRecord(preferred)) return null
  const currency = typeof preferred.currency === 'string' ? preferred.currency : 'CNY'
  const total = toNumber(preferred.total_balance)
  const toppedUp = toNumber(preferred.topped_up_balance)
  const granted = toNumber(preferred.granted_balance)
  const parts: ProviderBalancePart[] = []
  if (toppedUp !== null) parts.push({ kind: 'topped_up', amount: toppedUp, currency })
  if (granted !== null) parts.push({ kind: 'granted', amount: granted, currency })
  return {
    total,
    currency,
    scope: 'account',
    ...(parts.length > 0 ? { parts } : {}),
    fetchedAt: now,
    error: null,
  }
}

function parseOpenRouterBalance(body: unknown, now: number): ProviderBalance | null {
  if (!isRecord(body) || !isRecord(body.data)) return null
  const totalCredits = toNumber(body.data.total_credits)
  const totalUsage = toNumber(body.data.total_usage)
  if (totalCredits === null || totalUsage === null) return null
  const remaining = Math.max(0, roundAmount(totalCredits - totalUsage))
  return {
    total: remaining,
    currency: 'USD',
    scope: 'account',
    parts: [{ kind: 'remaining', amount: remaining, currency: 'USD' }],
    fetchedAt: now,
    error: null,
  }
}

function parseSiliconFlowBalance(body: unknown, now: number): ProviderBalance | null {
  if (!isRecord(body) || !isRecord(body.data)) return null
  const total = toNumber(body.data.totalBalance) ?? toNumber(body.data.balance)
  const charge = toNumber(body.data.chargeBalance)
  const grant = toNumber(body.data.balance)
  const parts: ProviderBalancePart[] = []
  if (charge !== null) parts.push({ kind: 'topped_up', amount: charge, currency: 'CNY' })
  if (grant !== null && total !== null && charge !== null) {
    parts.push({ kind: 'granted', amount: grant, currency: 'CNY' })
  }
  return {
    total,
    currency: 'CNY',
    scope: 'account',
    ...(parts.length > 0 ? { parts } : {}),
    fetchedAt: now,
    error: null,
  }
}

function parseMoonshotBalance(body: unknown, now: number): ProviderBalance | null {
  if (!isRecord(body) || !isRecord(body.data)) return null
  const total = toNumber(body.data.available_balance)
  const cash = toNumber(body.data.cash_balance)
  const voucher = toNumber(body.data.voucher_balance)
  const parts: ProviderBalancePart[] = []
  if (cash !== null) parts.push({ kind: 'topped_up', amount: cash, currency: 'CNY' })
  if (voucher !== null) parts.push({ kind: 'granted', amount: voucher, currency: 'CNY' })
  return {
    total,
    currency: 'CNY',
    scope: 'account',
    ...(parts.length > 0 ? { parts } : {}),
    fetchedAt: now,
    error: null,
  }
}

function windowRemaining(value: unknown): number | null {
  if (!isRecord(value)) return null
  const direct = toNumber(value.remaining)
  if (direct !== null) return direct
  const limit = toNumber(value.limit) ?? toNumber(value.total)
  const used = toNumber(value.used)
  if (limit !== null && used !== null) return Math.max(0, roundAmount(limit - used))
  return null
}

function parseSub2ApiBalance(
  body: unknown,
  spec: ProviderBalanceSpec,
  fallbackCurrency: string,
  now: number,
): ProviderBalance | null {
  if (!isRecord(body)) return null
  const data = isRecord(body.data) ? body.data : null
  const root = body
  const quota = isRecord(root.quota) ? root.quota : isRecord(data?.quota) ? data.quota : null
  const subscription = isRecord(root.subscription)
    ? root.subscription
    : isRecord(data?.subscription)
      ? data.subscription
      : null
  const windows = isRecord(root.windows)
    ? root.windows
    : isRecord(data?.windows)
      ? data.windows
      : null

  const payloadCurrency = normalizeCurrency(
    root.unit ?? quota?.unit ?? subscription?.unit ?? root.currency ?? data?.unit ?? data?.currency,
    fallbackCurrency,
  )
  const currency = spec.currency
    ? normalizeCurrency(spec.currency, payloadCurrency)
    : payloadCurrency

  if (
    root.unlimited === true ||
    root.unlimited_quota === true ||
    data?.unlimited === true ||
    data?.unlimited_quota === true ||
    quota?.unlimited === true
  ) {
    return {
      total: null,
      currency,
      unlimited: true,
      scope: 'key',
      fetchedAt: now,
      error: null,
    }
  }

  let amount =
    toNumber(root.remaining) ??
    toNumber(quota?.remaining) ??
    toNumber(root.balance) ??
    toNumber(subscription?.remaining) ??
    toNumber(data?.remaining) ??
    toNumber(data?.balance)

  if (amount === null && quota) {
    amount = windowRemaining(quota)
  }
  if (amount === null && subscription) {
    amount = windowRemaining(subscription)
  }
  if (amount === null && windows) {
    amount =
      windowRemaining(windows.daily) ??
      windowRemaining(windows.weekly) ??
      windowRemaining(windows.monthly)
  }
  if (amount === null) return null

  const divisor =
    spec.scale !== undefined && Number.isFinite(spec.scale) && spec.scale > 0 ? spec.scale : 1
  const total = roundAmount(amount / divisor)
  return {
    total,
    currency,
    scope: 'key',
    parts: [{ kind: 'remaining', amount: total, currency }],
    fetchedAt: now,
    error: null,
  }
}

function parseNewApiTokenUsage(
  body: unknown,
  spec: ProviderBalanceSpec,
  currency: string,
  now: number,
): ProviderBalance | null {
  if (!isRecord(body)) return null
  if (body.code === false || body.success === false) return null
  const d = isRecord(body.data) ? body.data : body
  if (d.unlimited_quota === true) {
    return {
      total: null,
      currency,
      unlimited: true,
      scope: 'key',
      fetchedAt: now,
      error: null,
    }
  }
  const divisor =
    spec.scale !== undefined && Number.isFinite(spec.scale) && spec.scale > 0
      ? spec.scale
      : NEW_API_DEFAULT_QUOTA_PER_UNIT
  const available = toNumber(d.total_available)
  if (available !== null) {
    const total = roundAmount(available / divisor)
    return {
      total,
      currency,
      scope: 'key',
      parts: [{ kind: 'remaining', amount: total, currency }],
      fetchedAt: now,
      error: null,
    }
  }
  const granted = toNumber(d.total_granted)
  const used = toNumber(d.total_used)
  if (granted !== null && used !== null) {
    const total = Math.max(0, roundAmount((granted - used) / divisor))
    return {
      total,
      currency,
      scope: 'key',
      parts: [{ kind: 'remaining', amount: total, currency }],
      fetchedAt: now,
      error: null,
    }
  }
  return null
}

function parseOpenAiBillingSubscription(
  body: unknown,
): { unlimited: true } | { unlimited: false; hardLimit: number } | null {
  if (!isRecord(body)) return null
  const hardLimit =
    toNumber(body.hard_limit_usd) ??
    toNumber(body.system_hard_limit_usd) ??
    toNumber(body.soft_limit_usd)
  if (hardLimit === null) return null
  if (hardLimit >= OPENAI_BILLING_UNLIMITED_THRESHOLD_USD) {
    return { unlimited: true }
  }
  return { unlimited: false, hardLimit }
}

function formatIsoDateUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

function billingUsageUrlFromSubscription(subscriptionUrl: string, now: number): string | null {
  try {
    const parsed = new URL(subscriptionUrl)
    if (!/\/subscription\/?$/i.test(parsed.pathname)) return null
    parsed.pathname = parsed.pathname.replace(/\/subscription\/?$/i, '/usage')
    // Stay within the 100-day OpenAI billing query window; One-API/New-API return total token usage.
    const start = formatIsoDateUtc(now - 99 * 24 * 60 * 60 * 1000)
    const end = formatIsoDateUtc(now + 24 * 60 * 60 * 1000)
    parsed.searchParams.set('start_date', start)
    parsed.searchParams.set('end_date', end)
    return parsed.toString()
  } catch {
    return null
  }
}

async function fetchOpenAiBillingBalance(
  subscriptionUrl: string,
  currency: string,
  headers: Record<string, string>,
  fetchFn: Fetch,
  now: number,
  timeoutMs = BALANCE_TIMEOUT_MS,
): Promise<{ ok: true; balance: ProviderBalance } | { ok: false; error: string }> {
  const subRes = await fetchBalanceJson(subscriptionUrl, headers, fetchFn, timeoutMs)
  if (!subRes.ok) return { ok: false, error: subRes.error }
  const sub = parseOpenAiBillingSubscription(subRes.body)
  if (!sub) return { ok: false, error: 'Balance response format was not recognized.' }
  if (sub.unlimited) {
    return {
      ok: true,
      balance: {
        total: null,
        currency,
        unlimited: true,
        scope: 'key',
        fetchedAt: now,
        error: null,
      },
    }
  }
  const usageUrl = billingUsageUrlFromSubscription(subscriptionUrl, now)
  if (!usageUrl) return { ok: false, error: 'Balance response format was not recognized.' }
  const usageRes = await fetchBalanceJson(usageUrl, headers, fetchFn, timeoutMs)
  if (!usageRes.ok) return { ok: false, error: usageRes.error }
  const totalUsageCents = isRecord(usageRes.body) ? toNumber(usageRes.body.total_usage) : null
  if (totalUsageCents === null) {
    return { ok: false, error: 'Balance response format was not recognized.' }
  }
  const remaining = Math.max(0, roundAmount(sub.hardLimit - totalUsageCents / 100))
  return {
    ok: true,
    balance: {
      total: remaining,
      currency,
      scope: 'key',
      parts: [{ kind: 'remaining', amount: remaining, currency }],
      fetchedAt: now,
      error: null,
    },
  }
}

async function readNewApiBalance(
  spec: ProviderBalanceSpec,
  endpoints: ProviderEndpoints,
  currency: string,
  headers: Record<string, string>,
  apiKey: string | null,
  fetchFn: Fetch,
  now: number,
  timeoutMs = BALANCE_TIMEOUT_MS,
): Promise<ProviderBalance> {
  // New-API / One-API billing and token usage middleware require Bearer auth even when Anthropic uses x-api-key.
  const effectiveHeaders =
    apiKey && !hasHeader(headers, 'authorization')
      ? { ...headers, Authorization: `Bearer ${apiKey}` }
      : headers

  if (spec.url) {
    const res = await fetchBalanceJson(spec.url, effectiveHeaders, fetchFn, timeoutMs)
    if (!res.ok) {
      return { total: null, currency, fetchedAt: now, error: res.error }
    }
    const tokenParsed = parseNewApiTokenUsage(res.body, spec, currency, now)
    if (tokenParsed) return tokenParsed

    const sub = parseOpenAiBillingSubscription(res.body)
    if (sub) {
      if (sub.unlimited) {
        return { total: null, currency, unlimited: true, scope: 'key', fetchedAt: now, error: null }
      }
      const usageUrl = billingUsageUrlFromSubscription(spec.url, now)
      if (usageUrl) {
        const usageRes = await fetchBalanceJson(usageUrl, effectiveHeaders, fetchFn, timeoutMs)
        if (!usageRes.ok) {
          return { total: null, currency, fetchedAt: now, error: usageRes.error }
        }
        const totalUsageCents = isRecord(usageRes.body) ? toNumber(usageRes.body.total_usage) : null
        if (totalUsageCents !== null) {
          const remaining = Math.max(0, roundAmount(sub.hardLimit - totalUsageCents / 100))
          return {
            total: remaining,
            currency,
            scope: 'key',
            parts: [{ kind: 'remaining', amount: remaining, currency }],
            fetchedAt: now,
            error: null,
          }
        }
      }
    }
    return {
      total: null,
      currency,
      fetchedAt: now,
      error: 'Balance response format was not recognized.',
    }
  }

  const base = deriveProviderOriginBase(endpoints)
  if (!base) {
    return {
      total: null,
      currency,
      fetchedAt: now,
      error: 'Balance endpoint URL could not be derived.',
    }
  }

  const billing = await fetchOpenAiBillingBalance(
    `${base}/v1/dashboard/billing/subscription`,
    currency,
    effectiveHeaders,
    fetchFn,
    now,
    timeoutMs,
  )
  if (billing.ok) return billing.balance

  const tokenRes = await fetchBalanceJson(
    `${base}/api/usage/token`,
    effectiveHeaders,
    fetchFn,
    timeoutMs,
  )
  if (tokenRes.ok) {
    const parsed = parseNewApiTokenUsage(tokenRes.body, spec, currency, now)
    if (parsed) return parsed
  }

  return {
    total: null,
    currency,
    fetchedAt: now,
    error: billing.error,
  }
}

function readJsonPathValue(root: unknown, segments: readonly string[]): unknown {
  let cursor: unknown = root
  for (const segment of segments) {
    if (Array.isArray(cursor) && /^\d+$/.test(segment)) {
      const idx = Number(segment)
      if (!Number.isSafeInteger(idx) || idx < 0 || idx >= cursor.length) return undefined
      cursor = cursor[idx]
    } else if (isRecord(cursor) && Object.hasOwn(cursor, segment)) {
      cursor = cursor[segment]
    } else {
      return undefined
    }
  }
  return cursor
}

function parseCustomJsonBalance(
  body: unknown,
  spec: ProviderBalanceSpec,
  currency: string,
  now: number,
): ProviderBalance | null {
  const segments = spec.jsonPath ? parseBalanceJsonPath(spec.jsonPath) : null
  if (!segments) return null
  const value = readJsonPathValue(body, segments)
  const raw = toNumber(value)
  if (raw === null) return null
  const divisor =
    spec.scale !== undefined && Number.isFinite(spec.scale) && spec.scale > 0 ? spec.scale : 1
  const total = roundAmount(raw / divisor)
  return {
    total,
    currency,
    parts: [{ kind: 'remaining', amount: total, currency }],
    fetchedAt: now,
    error: null,
  }
}

interface ReaderDef {
  defaultUrl?: string
  defaultCurrency: string
  parse(
    body: unknown,
    spec: ProviderBalanceSpec,
    currency: string,
    now: number,
  ): ProviderBalance | null
}

const SINGLE_REQUEST_READERS: Readonly<Record<string, ReaderDef>> = {
  deepseek: {
    defaultUrl: 'https://api.deepseek.com/user/balance',
    defaultCurrency: 'CNY',
    parse: (body, _spec, _currency, now) => parseDeepSeekBalance(body, now),
  },
  openrouter: {
    defaultUrl: 'https://openrouter.ai/api/v1/credits',
    defaultCurrency: 'USD',
    parse: (body, _spec, _currency, now) => parseOpenRouterBalance(body, now),
  },
  siliconflow: {
    defaultUrl: 'https://api.siliconflow.cn/v1/user/info',
    defaultCurrency: 'CNY',
    parse: (body, _spec, _currency, now) => parseSiliconFlowBalance(body, now),
  },
  moonshot: {
    defaultUrl: 'https://api.moonshot.cn/v1/users/me/balance',
    defaultCurrency: 'CNY',
    parse: (body, _spec, _currency, now) => parseMoonshotBalance(body, now),
  },
  sub2api: {
    defaultCurrency: 'USD',
    parse: parseSub2ApiBalance,
  },
  custom: {
    defaultCurrency: 'USD',
    parse: parseCustomJsonBalance,
  },
}

export function hasBalanceReader(spec: ProviderBalanceSpec | null | undefined): boolean {
  if (!spec) return false
  if (spec.reader === 'auto' || spec.reader === 'new-api') return true
  if (spec.reader === 'custom') {
    return Boolean(spec.url && spec.jsonPath && parseBalanceJsonPath(spec.jsonPath))
  }
  return Object.hasOwn(SINGLE_REQUEST_READERS, spec.reader)
}

function isUsableBalance(balance: ProviderBalance | null): balance is ProviderBalance {
  return Boolean(balance && !balance.error && (balance.total !== null || balance.unlimited))
}

const AUTO_DETECT_CANDIDATES = ['sub2api', 'new-api'] as const

/**
 * Probes common open-source gateway balance endpoints (Sub2API and New-API / One-API) in parallel
 * and returns the first matching reader and parsed balance, or null if none respond with a balance.
 */
export async function detectProviderBalance(
  provider: Pick<ModelProvider, 'isLocal' | 'currency' | 'headers'> &
    Partial<Pick<ModelProvider, 'endpoints' | 'authKind' | 'balanceSpec'>>,
  apiKey: string | null,
  fetchFn: Fetch = hostFetch,
  now = Date.now(),
): Promise<{ spec: ProviderBalanceSpec; balance: ProviderBalance } | null> {
  if (provider.isLocal) return null
  const authKind: ProviderAuthKind = provider.authKind ?? 'bearer'
  if (authKind !== 'none' && !apiKey) return null
  const endpoints = provider.endpoints ?? {}
  if (!deriveProviderOriginBase(endpoints)) return null

  const overrideCurrency = provider.balanceSpec?.currency
  const attempts = await Promise.all(
    AUTO_DETECT_CANDIDATES.map(async (reader) => {
      const candidateSpec: ProviderBalanceSpec = {
        reader,
        ...(overrideCurrency ? { currency: overrideCurrency } : {}),
      }
      const balance = await readProviderBalanceWithTimeout(
        { ...provider, balanceSpec: candidateSpec },
        apiKey,
        fetchFn,
        now,
        AUTO_DETECT_TIMEOUT_MS,
      )
      return { spec: candidateSpec, balance }
    }),
  )

  for (const attempt of attempts) {
    if (isUsableBalance(attempt.balance)) {
      return { spec: attempt.spec, balance: attempt.balance }
    }
  }
  return null
}

async function readProviderBalanceWithTimeout(
  provider: Pick<ModelProvider, 'isLocal' | 'balanceSpec' | 'currency' | 'headers'> &
    Partial<Pick<ModelProvider, 'endpoints' | 'authKind'>>,
  apiKey: string | null,
  fetchFn: Fetch,
  now: number,
  timeoutMs: number,
): Promise<ProviderBalance | null> {
  const spec = provider.balanceSpec
  if (provider.isLocal || !spec) return null
  if (!hasBalanceReader(spec)) return null

  const authKind: ProviderAuthKind = provider.authKind ?? 'bearer'
  if (authKind !== 'none' && !apiKey) return null

  if (spec.reader === 'auto') {
    const detected = await detectProviderBalance(provider, apiKey, fetchFn, now)
    if (detected) return detected.balance
    const currency = normalizeCurrency(spec.currency ?? provider.currency, 'USD')
    return {
      total: null,
      currency,
      fetchedAt: now,
      error: 'No supported balance endpoint was detected.',
    }
  }

  const headers = buildBalanceHeaders(provider.headers, authKind, apiKey)
  const redact = createRedactor({ secrets: () => (apiKey ? [apiKey] : []) })
  const endpoints = provider.endpoints ?? {}

  if (spec.reader === 'new-api') {
    const currency = normalizeCurrency(spec.currency ?? provider.currency, 'USD')
    try {
      return await readNewApiBalance(
        spec,
        endpoints,
        currency,
        headers,
        apiKey,
        fetchFn,
        now,
        timeoutMs,
      )
    } catch (error) {
      return {
        total: null,
        currency,
        fetchedAt: now,
        error: redact((error as Error).message).slice(0, 300),
      }
    }
  }

  const def = SINGLE_REQUEST_READERS[spec.reader]
  if (!def) return null

  const currency = normalizeCurrency(spec.currency ?? provider.currency, def.defaultCurrency)
  const url = spec.url ?? def.defaultUrl ?? deriveBalanceEndpointUrl(spec.reader, endpoints)
  if (!url) {
    return {
      total: null,
      currency,
      fetchedAt: now,
      error: 'Balance endpoint URL could not be derived.',
    }
  }

  try {
    const res = await fetchBalanceJson(url, headers, fetchFn, timeoutMs)
    if (!res.ok) {
      return { total: null, currency, fetchedAt: now, error: res.error }
    }
    const parsed = def.parse(res.body, spec, currency, now)
    if (!parsed) {
      return {
        total: null,
        currency,
        fetchedAt: now,
        error: 'Balance response format was not recognized.',
      }
    }
    return parsed
  } catch (error) {
    return {
      total: null,
      currency,
      fetchedAt: now,
      error: redact((error as Error).message).slice(0, 300),
    }
  }
}

export async function readProviderBalance(
  provider: Pick<ModelProvider, 'isLocal' | 'balanceSpec' | 'currency' | 'headers'> &
    Partial<Pick<ModelProvider, 'endpoints' | 'authKind'>>,
  apiKey: string | null,
  fetchFn: Fetch = hostFetch,
  now = Date.now(),
): Promise<ProviderBalance | null> {
  return readProviderBalanceWithTimeout(provider, apiKey, fetchFn, now, BALANCE_TIMEOUT_MS)
}
