// Pure formatting and row-action helpers for Model Provider model lists.
// Shared across desktop/web UI and tests without DOM or Node dependencies.

import type { ModelPrice } from './providers'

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

export interface FloatingTooltipRect {
  readonly top: number
  readonly bottom: number
  readonly left: number
  readonly right: number
}

export interface FloatingTooltipSize {
  readonly width: number
  readonly height: number
}

export interface FloatingTooltipViewport {
  readonly width: number
  readonly height: number
  /** Top inset reserving window chrome (such as custom title bars). Defaults to `edgePadding`. */
  readonly topPadding?: number
  /** Minimum margin kept from the left, right, and bottom viewport edges. Defaults to 8. */
  readonly edgePadding?: number
  /** Gap between the anchor chip and the floating tooltip. Defaults to 6. */
  readonly offset?: number
}

export interface FloatingTooltipPosition {
  readonly top: number
  readonly left: number
  readonly placement: 'bottom' | 'top'
}

/**
 * Computes viewport-fixed coordinates for a portaled model-chip tooltip so it never renders inside
 * the picker's scroll container (which would expand `scrollHeight`, trigger scroll-clamp jumps,
 * and oscillate hover state when unchecking models near the bottom of a dialog).
 */
export function resolveFloatingTooltipPosition(
  anchor: FloatingTooltipRect,
  tooltip: FloatingTooltipSize,
  viewport: FloatingTooltipViewport,
): FloatingTooltipPosition {
  const edge =
    Number.isFinite(viewport.edgePadding) && (viewport.edgePadding ?? 8) >= 0
      ? (viewport.edgePadding ?? 8)
      : 8
  const topPad = Math.max(
    edge,
    Number.isFinite(viewport.topPadding) && (viewport.topPadding ?? edge) >= 0
      ? (viewport.topPadding ?? edge)
      : edge,
  )
  const offset =
    Number.isFinite(viewport.offset) && (viewport.offset ?? 6) >= 0 ? (viewport.offset ?? 6) : 6
  const vw = Number.isFinite(viewport.width) && viewport.width > 0 ? viewport.width : 0
  const vh = Number.isFinite(viewport.height) && viewport.height > 0 ? viewport.height : 0
  const tipW = Number.isFinite(tooltip.width) && tooltip.width > 0 ? tooltip.width : 0
  const tipH = Number.isFinite(tooltip.height) && tooltip.height > 0 ? tooltip.height : 0

  const maxLeft = Math.max(edge, vw - edge - tipW)
  const rawLeft = Number.isFinite(anchor.left) ? anchor.left : edge
  const left = Math.min(Math.max(edge, rawLeft), maxLeft)

  const anchorTop = Number.isFinite(anchor.top) ? anchor.top : topPad
  const anchorBottom = Number.isFinite(anchor.bottom) ? anchor.bottom : anchorTop
  const belowTop = anchorBottom + offset
  const aboveTop = anchorTop - offset - tipH
  const fitsBelow = belowTop + tipH <= vh - edge
  const fitsAbove = aboveTop >= topPad
  const spaceBelow = Math.max(0, vh - edge - belowTop)
  const spaceAbove = Math.max(0, anchorTop - offset - topPad)

  const placement: 'bottom' | 'top' = fitsBelow
    ? 'bottom'
    : fitsAbove
      ? 'top'
      : spaceAbove > spaceBelow
        ? 'top'
        : 'bottom'

  const maxTop = Math.max(topPad, vh - edge - tipH)
  const rawTop = placement === 'bottom' ? belowTop : aboveTop
  const top = Math.min(Math.max(topPad, rawTop), maxTop)

  return { top, left, placement }
}

export interface ModelOriginItem {
  /** Unique row identifier used as the map key in the returned origins. */
  readonly key: string
  /** The model's name as its row shows it. */
  readonly displayName: string
  /** Raw model ID, whose prefix names the upstream (e.g. `sjb-cpa/minimax-m4`). */
  readonly modelId: string
  /** Stable identifier of the source (`''` for the agent's own account, or `provider.id`). */
  readonly sourceId: string
  /** What the source is called (e.g. `Magpie`, `OpenRouter`, `Claude Max`). */
  readonly sourceName: string
  /** Tells apart two sources of one name (e.g. the endpoint's host). */
  readonly sourceHint?: string
  /** The source's own word for the upstream, over the ID's prefix (e.g. `ChatGPT` for `codex`). */
  readonly upstreamName?: string
}

/** Extracts the namespace prefix before the last `/` in a model ID, or null when unprefixed. */
export function modelIdNamespace(modelId: string): string | null {
  const trimmed = modelId.trim()
  const slash = trimmed.lastIndexOf('/')
  if (slash <= 0 || slash === trimmed.length - 1) return null
  const prefix = trimmed.slice(0, slash).trim()
  return prefix || null
}

/** Where a model comes from: what it comes in through, and who serves it behind that. */
export interface ModelOrigin {
  /** The account, provider or gateway, with its address where another has the same name. */
  readonly source: string
  /** The source's word for it, else the model ID's prefix; empty when its source has just one. */
  readonly upstream: string
}

/**
 * The upstream as its source calls it, else as the model ID does: its prefix, without the source's
 * own name some agents put first.
 */
function upstreamOf({ modelId, sourceName, upstreamName }: ModelOriginItem): string {
  if (upstreamName) return upstreamName
  // As in `openrouter/anthropic/<model>`, an ID of an agent signed in to OpenRouter.
  const own = `${sourceName.trim()}/`.toLowerCase()
  const bare = modelId.trim()
  const rest = own !== '/' && bare.toLowerCase().startsWith(own) ? bare.slice(own.length) : bare
  return modelIdNamespace(rest) ?? ''
}

/** Each source's label: its name, and its address too when several sources have that name. */
function sourceLabels(items: readonly ModelOriginItem[]): Map<string, string> {
  const sources = new Map(items.map((item) => [item.sourceId, item]))
  const times = (values: string[], value: string): number =>
    values.filter((one) => one.toLowerCase() === value.toLowerCase()).length
  const names = [...sources.values()].map((one) => one.sourceName.trim())
  return new Map(
    [...sources.values()].map((one) => {
      const name = one.sourceName.trim()
      const hint = one.sourceHint?.trim() ?? ''
      if (!name || times(names, name) < 2) return [one.sourceId, name || hint]
      const namesakes = [...sources.values()].filter(
        (other) => other.sourceName.trim().toLowerCase() === name.toLowerCase(),
      )
      const hints = namesakes.map((other) => other.sourceHint?.trim() ?? '')
      const apart = times(hints, hint) < 2 ? hint : one.sourceId
      return [one.sourceId, apart ? `${name} · ${apart}` : name]
    }),
  )
}

/**
 * The origin of every model of a menu, by one rule however the others read: its source, and its
 * upstream when the source has several. Models of one source, upstream and name take their full ID
 * as the upstream.
 */
export function resolveModelOrigins(items: readonly ModelOriginItem[]): Map<string, ModelOrigin> {
  const labels = sourceLabels(items)
  const upstreams = new Map<string, Set<string>>()
  for (const item of items) {
    const known = upstreams.get(item.sourceId) ?? new Set()
    upstreams.set(item.sourceId, known.add(upstreamOf(item).toLowerCase()))
  }
  const read = items.map((item) => {
    const upstream = (upstreams.get(item.sourceId)?.size ?? 0) > 1 ? upstreamOf(item) : ''
    const reading = [item.sourceId, upstream, item.displayName.trim()].join('\0').toLowerCase()
    return { item, upstream, reading }
  })
  const ids = new Map<string, Set<string>>()
  for (const { item, reading } of read)
    ids.set(reading, (ids.get(reading) ?? new Set()).add(item.modelId.trim()))
  return new Map(
    read.map(({ item, upstream, reading }) => [
      item.key,
      {
        source: labels.get(item.sourceId) ?? '',
        upstream: (ids.get(reading)?.size ?? 0) > 1 ? item.modelId.trim() : upstream,
      },
    ]),
  )
}
