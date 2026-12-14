// Pure formatting and row-action helpers for Model Provider model lists.
// Shared across desktop/web UI and tests without DOM or Node dependencies.

import type { ModelPrice, ProviderModel } from './providers'

export interface ModelRowAction {
  /** Whether the model row exposes an edit trigger opening the metadata/pricing dialog. */
  readonly showEditAction: boolean
  /** Guides users to fill unknown context length, or offers a general edit entry otherwise. */
  readonly editKind: 'fill-context' | 'edit'
  /** Compact context window badge (e.g. `256K`, `1M`), or null when unknown. */
  readonly contextLabel: string | null
  /** Compact inline input/output price label (e.g. `$2.5 / $10`, `¥1 / ¥4`), or null when unpriced. */
  readonly priceLabel: string | null
}

/** Returns a compact currency symbol for common codes, or the uppercase ISO code otherwise. */
export function currencySymbolPrefix(currency: string | null | undefined): string {
  const upper = (currency ?? '').trim().toUpperCase()
  if (upper === 'CNY' || upper === 'RMB' || upper === 'JPY') return '¥'
  if (upper === 'USD' || !upper) return '$'
  if (upper === 'EUR') return '€'
  if (upper === 'GBP') return '£'
  return upper
}

/**
 * Formats a per-1M-token price amount cleanly without trailing zeros.
 * Preserves up to 4 decimals for sub-unit pricing (e.g. `$0.075`) and 2 decimals otherwise.
 */
export function formatModelPriceAmount(
  amount: number,
  currency: string | null | undefined,
): string {
  if (!Number.isFinite(amount) || amount < 0) return ''
  const normalized = Object.is(amount, -0) ? 0 : amount
  const text = Number.isInteger(normalized)
    ? String(normalized)
    : Math.abs(normalized) < 1
      ? normalized.toFixed(4).replace(/\.?0+$/, '')
      : normalized.toFixed(2).replace(/\.?0+$/, '')
  const prefix = currencySymbolPrefix(currency)
  const needsSpace = prefix.length > 1
  return needsSpace ? `${prefix} ${text}` : `${prefix}${text}`
}

/** Formats a model's input / output price pair for compact inline display (e.g. `$2.5 / $10`). */
export function formatInlineModelPrice(
  price: Pick<ModelPrice, 'input' | 'output' | 'currency'> | null | undefined,
): string | null {
  if (!price) return null
  if (
    !Number.isFinite(price.input) ||
    !Number.isFinite(price.output) ||
    price.input < 0 ||
    price.output < 0
  ) {
    return null
  }
  const inputText = formatModelPriceAmount(price.input, price.currency)
  const outputText = formatModelPriceAmount(price.output, price.currency)
  if (!inputText || !outputText) return null
  return `${inputText} / ${outputText}`
}

/** Formats a token count into a compact context label (`256K`, `1M`, `1.5M`), or null if unknown. */
export function formatContextWindowCompact(tokens: number | null | undefined): string | null {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens) || tokens <= 0) {
    return null
  }
  if (tokens >= 1_000_000 && tokens % 1_000_000 === 0) return `${tokens / 1_000_000}M`
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`
  return String(Math.round(tokens))
}

/**
 * Resolves the display badges and edit action for any provider model row.
 * Every model exposes an edit action when `editable` is true, regardless of whether its
 * context length is already known, so pricing and metadata can always be configured.
 */
export function resolveModelRowAction(
  model: Pick<ProviderModel, 'contextWindow' | 'price'>,
  editable: boolean,
): ModelRowAction {
  const contextLabel = formatContextWindowCompact(model.contextWindow)
  const priceLabel = formatInlineModelPrice(model.price)
  return {
    showEditAction: editable,
    editKind: contextLabel === null ? 'fill-context' : 'edit',
    contextLabel,
    priceLabel,
  }
}
