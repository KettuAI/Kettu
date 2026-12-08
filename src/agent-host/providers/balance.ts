// Built-in balance readers for official vendors and aggregators with a balance API.
// Local gateways and providers without a balance spec always return null.

import type {
  ModelProvider,
  ProviderBalance,
  ProviderBalancePart,
  ProviderBalanceSpec,
} from '@shared/providers'
import { createRedactor } from '@shared/log/redact'
import type { Fetch } from '../proxy-fetch'
import { readLimited } from '../registry'

const BALANCE_TIMEOUT_MS = 10_000
const MAX_BALANCE_BYTES = 128 * 1024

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
  const remaining = Math.max(0, Number((totalCredits - totalUsage).toFixed(4)))
  return {
    total: remaining,
    currency: 'USD',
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
    ...(parts.length > 0 ? { parts } : {}),
    fetchedAt: now,
    error: null,
  }
}

interface ReaderDef {
  defaultUrl: string
  defaultCurrency: string
  parse(body: unknown, now: number): ProviderBalance | null
}

const BALANCE_READERS: Readonly<Record<string, ReaderDef>> = {
  deepseek: {
    defaultUrl: 'https://api.deepseek.com/user/balance',
    defaultCurrency: 'CNY',
    parse: parseDeepSeekBalance,
  },
  openrouter: {
    defaultUrl: 'https://openrouter.ai/api/v1/credits',
    defaultCurrency: 'USD',
    parse: parseOpenRouterBalance,
  },
  siliconflow: {
    defaultUrl: 'https://api.siliconflow.cn/v1/user/info',
    defaultCurrency: 'CNY',
    parse: parseSiliconFlowBalance,
  },
  moonshot: {
    defaultUrl: 'https://api.moonshot.cn/v1/users/me/balance',
    defaultCurrency: 'CNY',
    parse: parseMoonshotBalance,
  },
}

export function hasBalanceReader(spec: ProviderBalanceSpec | null | undefined): boolean {
  return Boolean(spec && Object.hasOwn(BALANCE_READERS, spec.reader))
}

export async function readProviderBalance(
  provider: Pick<ModelProvider, 'isLocal' | 'balanceSpec' | 'currency' | 'headers'>,
  apiKey: string | null,
  fetchFn: Fetch = fetch,
  now = Date.now(),
): Promise<ProviderBalance | null> {
  if (provider.isLocal || !provider.balanceSpec || !apiKey) return null
  const def = BALANCE_READERS[provider.balanceSpec.reader]
  if (!def) return null

  const url = provider.balanceSpec.url ?? def.defaultUrl
  const currency = provider.currency ?? def.defaultCurrency
  const redact = createRedactor({ secrets: () => [apiKey] })

  try {
    const response = await fetchFn(url, {
      method: 'GET',
      headers: {
        ...provider.headers,
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(BALANCE_TIMEOUT_MS),
    })
    if (!response.ok) {
      void response.body?.cancel()
      return {
        total: null,
        currency,
        fetchedAt: now,
        error: `Balance request failed (HTTP ${response.status}).`,
      }
    }
    const text = await readLimited(response, MAX_BALANCE_BYTES)
    if (text === null) {
      return {
        total: null,
        currency,
        fetchedAt: now,
        error: 'Balance response was too large.',
      }
    }
    const parsed = def.parse(JSON.parse(text) as unknown, now)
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
