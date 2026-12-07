import { GATEWAY_KEY_MIN_LENGTH } from '@shared/gateway'
import {
  PROVIDER_PROTOCOLS,
  providerProtocols,
  type ModelProvider,
  type ProviderEndpoints,
  type ProviderModel,
} from '@shared/providers'
import { money, monthDay } from '@renderer/lib/format'
import { currentLocale } from '@renderer/lib/i18n'

export const CONTEXT_WINDOW_PRESETS: readonly number[] = [
  32_000, 64_000, 128_000, 200_000, 256_000, 400_000, 1_000_000,
]

export const QUICK_PRESET_IDS: readonly string[] = [
  'deepseek',
  'kimi',
  'zhipu',
  'minimax',
  'bailian',
  'openrouter',
]

export type ExpiryChoice = 'never' | '30d' | '90d' | 'custom'

export interface SnippetToken {
  text: string
  syntax?: 'comment' | 'type' | 'string'
}

export type SnippetLine = readonly SnippetToken[]

const DAY_MS = 24 * 60 * 60 * 1000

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

export function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000 && tokens % 1_000_000 === 0) return `${tokens / 1_000_000}M`
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`
  return String(tokens)
}

export function formatCurrencyAmount(amount: number, currency: string): string {
  return money(amount, currency)
}

export function currencySymbolPrefix(currency: string | null | undefined): string {
  const upper = (currency ?? '').trim().toUpperCase()
  if (upper === 'CNY' || upper === 'RMB') return '¥'
  if (upper === 'USD' || !upper) return '$'
  if (upper === 'EUR') return '€'
  if (upper === 'GBP') return '£'
  return upper
}

export function currencyUnitCode(currency: string | null | undefined): string {
  const upper = (currency ?? '').trim().toUpperCase()
  return upper || 'USD'
}

export function inferCapCurrency(
  providerIds: readonly string[] | null,
  providers: readonly ModelProvider[],
): string {
  const scope =
    providerIds === null
      ? providers
      : providers.filter((provider) => providerIds.includes(provider.id))
  const currencies = new Set(
    scope
      .map((provider) => provider.currency ?? provider.balance?.currency)
      .filter((code): code is string => !!code && code.trim().length > 0)
      .map((code) => code.trim().toUpperCase()),
  )
  if (currencies.size === 1) return [...currencies][0]!
  return 'USD'
}

export function computeExpiryTimestamp(
  choice: ExpiryChoice,
  customDate: string,
  now = Date.now(),
): number | null {
  if (choice === 'never') return null
  if (choice === '30d') return now + 30 * DAY_MS
  if (choice === '90d') return now + 90 * DAY_MS
  if (!customDate) return null
  const parsed = new Date(`${customDate}T23:59:59`)
  return Number.isNaN(parsed.getTime()) ? null : parsed.getTime()
}

export function expiryDateInputValue(expiresAt: number | null): string {
  if (expiresAt === null) return ''
  const d = new Date(expiresAt)
  const yyyy = d.getFullYear()
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd}`
}

export function formatExpiryOptionDate(days: number, now = Date.now()): string {
  return monthDay(now + days * DAY_MS)
}

export function validateSelfKey(value: string): boolean {
  return value.trim().length >= GATEWAY_KEY_MIN_LENGTH
}

export function formatModelPriceAmount(amount: number, currency: string): string {
  const prefix = currencySymbolPrefix(currency)
  const text = Number.isInteger(amount) ? String(amount) : amount.toFixed(2).replace(/\.?0+$/, '')
  return `${prefix}${text}`
}

export function pickExampleModel(
  providerIds: readonly string[] | null,
  providers: readonly ModelProvider[],
): { providerId: string; modelId: string; singleProvider: boolean } {
  const scoped =
    providerIds === null
      ? providers
      : providers.filter((provider) => providerIds.includes(provider.id))
  const singleProvider = providerIds !== null && providerIds.length === 1
  const chosen = scoped[0] ?? providers[0]
  if (!chosen) {
    return { providerId: 'deepseek', modelId: 'deepseek-chat', singleProvider }
  }
  const enabled = chosen.models.find((m) => m.enabled) ?? chosen.models[0]
  return {
    providerId: chosen.id,
    modelId: enabled?.id ?? 'model-id',
    singleProvider,
  }
}

export function buildUsageSnippet(
  protocol: 'anthropic' | 'openai',
  params: {
    gatewayUrl: string
    secret: string
    qualifiedModel: string
    comment: string
  },
): SnippetLine[] {
  if (protocol === 'anthropic') {
    return [
      [{ text: params.comment, syntax: 'comment' }],
      [
        { text: 'ANTHROPIC_BASE_URL', syntax: 'type' },
        { text: '=' },
        { text: params.gatewayUrl, syntax: 'string' },
      ],
      [
        { text: 'ANTHROPIC_AUTH_TOKEN', syntax: 'type' },
        { text: '=' },
        { text: params.secret, syntax: 'string' },
      ],
      [
        { text: 'ANTHROPIC_MODEL', syntax: 'type' },
        { text: '=' },
        { text: params.qualifiedModel, syntax: 'string' },
      ],
    ]
  }
  return [
    [{ text: params.comment, syntax: 'comment' }],
    [
      { text: 'OPENAI_BASE_URL', syntax: 'type' },
      { text: '=' },
      { text: `${params.gatewayUrl.replace(/\/+$/, '')}/v1`, syntax: 'string' },
    ],
    [
      { text: 'OPENAI_API_KEY', syntax: 'type' },
      { text: '=' },
      { text: params.secret, syntax: 'string' },
    ],
    [
      { text: 'OPENAI_MODEL', syntax: 'type' },
      { text: '=' },
      { text: params.qualifiedModel, syntax: 'string' },
    ],
  ]
}

export function snippetToPlainText(lines: readonly SnippetLine[]): string {
  return lines.map((line) => line.map((token) => token.text).join('')).join('\n')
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

const LOCALIZED_PRESET_IDS = new Set([
  'zhipu',
  'bailian',
  'ark',
  'kimi',
  'zhipu-coding',
  'siliconflow',
])

export function presetDisplayName(
  preset: { id: string; name: string },
  translate: (key: string) => string,
): string {
  if (LOCALIZED_PRESET_IDS.has(preset.id)) {
    return translate(`providers.presetNames.${preset.id}`)
  }
  return preset.name
}
