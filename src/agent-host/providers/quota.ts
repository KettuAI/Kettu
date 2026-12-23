// Read-only HTTP reader for Kettu's open external quota protocol (`GET /v1/kettu/quotas` or custom
// configured URL on a Model Provider). Explicitly configured loopback gateways are supported while
// unconfigured local providers are never silently probed.

import {
  EXTERNAL_QUOTA_LIMITS,
  parseExternalQuotaResponse,
  providerQuotaSourceKey,
  type ExternalQuotaCard,
} from '@shared/external-quotas'
import { createRedactor } from '@shared/log/redact'
import {
  resolveProviderQuotaUrl,
  type ModelProvider,
  type ProviderAuthKind,
  type ProviderEndpoints,
  type ProviderQuotaProbeResult,
  type ProviderQuotaSpec,
} from '@shared/providers'
import { hostFetch } from '../network'
import type { Fetch } from '../proxy-fetch'
import { readLimited } from '../registry'

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const target = name.toLowerCase()
  return Object.keys(headers).some((key) => key.toLowerCase() === target)
}

function buildQuotaHeaders(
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

function validateSafeQuotaUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (parsed.username || parsed.password) return null
    return parsed.toString()
  } catch {
    return null
  }
}

export type ProviderQuotaReadResult =
  | {
      ok: true
      url: string
      cards: ExternalQuotaCard[]
      nextRefreshSeconds?: number
      readAt: number
      latencyMs: number
    }
  | {
      ok: false
      url: string | null
      error: string
      latencyMs: number | null
    }

/**
 * Fetches and validates external quota cards from a Model Provider with an explicit `quotaSpec`
 * (`mode: 'auto' | 'kettu-v1'`). Never runs when `quotaSpec` is absent or `'off'`.
 */
export async function readProviderQuotas(
  provider: Pick<ModelProvider, 'id' | 'name' | 'headers' | 'endpoints' | 'authKind'> & {
    quotaSpec?: ProviderQuotaSpec | null
  },
  apiKey: string | null,
  fetchFn: Fetch = hostFetch,
  now = Date.now(),
  fallbackBaseUrl?: string,
): Promise<ProviderQuotaReadResult | null> {
  const spec = provider.quotaSpec
  if (!spec || spec.mode === 'off') return null

  const resolvedUrl = resolveProviderQuotaUrl(spec, provider.endpoints, fallbackBaseUrl)
  if (!resolvedUrl) {
    return {
      ok: false,
      url: null,
      error: 'Quota endpoint URL could not be derived.',
      latencyMs: null,
    }
  }
  const safeUrl = validateSafeQuotaUrl(resolvedUrl)
  if (!safeUrl) {
    return {
      ok: false,
      url: null,
      error: 'Quota endpoint URL must be a valid http(s) URL without embedded credentials.',
      latencyMs: null,
    }
  }

  const headers = buildQuotaHeaders(provider.headers, provider.authKind, apiKey)
  const redact = createRedactor({ secrets: () => (apiKey ? [apiKey] : []) })
  const startedAt = Date.now()

  try {
    const response = await fetchFn(safeUrl, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(EXTERNAL_QUOTA_LIMITS.readDeadlineMs),
    })
    const latencyMs = Math.max(0, Date.now() - startedAt)
    if (!response.ok) {
      void response.body?.cancel()
      return {
        ok: false,
        url: safeUrl,
        error: `Quota request failed (HTTP ${response.status}).`,
        latencyMs,
      }
    }
    const text = await readLimited(response, EXTERNAL_QUOTA_LIMITS.maxHttpBytes)
    if (text === null) {
      return {
        ok: false,
        url: safeUrl,
        error: 'Quota response exceeded the 128 KiB limit.',
        latencyMs,
      }
    }

    let body: unknown
    try {
      body = JSON.parse(text) as unknown
    } catch {
      return {
        ok: false,
        url: safeUrl,
        error: 'Quota response was not valid JSON.',
        latencyMs,
      }
    }

    const sourceKey = providerQuotaSourceKey(provider.id)
    const parsed = parseExternalQuotaResponse(body, {
      sourceKey,
      sourceKind: 'provider',
      sourceTitle: provider.name,
      now,
      defaultProviderId: provider.id,
      redactError: redact,
    })

    if (!parsed.ok) {
      return {
        ok: false,
        url: safeUrl,
        error: redact(parsed.error).slice(0, EXTERNAL_QUOTA_LIMITS.maxErrorChars),
        latencyMs,
      }
    }

    return {
      ok: true,
      url: safeUrl,
      cards: parsed.value.cards,
      ...(parsed.value.nextRefreshSeconds !== undefined
        ? { nextRefreshSeconds: parsed.value.nextRefreshSeconds }
        : {}),
      readAt: now,
      latencyMs,
    }
  } catch (error) {
    const latencyMs = Math.max(0, Date.now() - startedAt)
    const message = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      url: safeUrl,
      error: redact(message).slice(0, EXTERNAL_QUOTA_LIMITS.maxErrorChars),
      latencyMs,
    }
  }
}

/** Probes an explicitly configured `quotaSpec` during `providers.test` and returns a compact summary. */
export async function probeProviderQuota(
  input: {
    providerId?: string
    name?: string
    endpoints: ProviderEndpoints
    authKind: ProviderAuthKind
    headers?: Record<string, string>
    quotaSpec?: ProviderQuotaSpec | null
    baseUrl?: string
  },
  apiKey: string | null,
  fetchFn: Fetch = hostFetch,
  now = Date.now(),
): Promise<ProviderQuotaProbeResult | null> {
  if (!input.quotaSpec || input.quotaSpec.mode === 'off') return null
  const result = await readProviderQuotas(
    {
      id: input.providerId ?? 'preview',
      name: input.name ?? 'Model Provider',
      endpoints: input.endpoints,
      authKind: input.authKind,
      headers: input.headers ?? {},
      quotaSpec: input.quotaSpec,
    },
    apiKey,
    fetchFn,
    now,
    input.baseUrl,
  )
  if (!result) return null
  if (!result.ok) {
    return {
      ok: false,
      url: result.url,
      cardCount: 0,
      windowCount: 0,
      latencyMs: result.latencyMs,
      error: result.error,
    }
  }
  const windowCount = result.cards.reduce((sum, card) => sum + card.limits.length, 0)
  return {
    ok: true,
    url: result.url,
    cardCount: result.cards.length,
    windowCount,
    latencyMs: result.latencyMs,
    error: null,
  }
}
