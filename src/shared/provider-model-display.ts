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

/**
 * Resolves the currently visible model chip matching `hoveredModelId`.
 * Returns null immediately when the model leaves the visible list (such as after unchecking on
 * the Selected tab, filtering, or collapsing its vendor), and always reflects the latest model
 * state when it remains visible.
 */
export function resolveVisibleHoveredModel<T extends { readonly model: Pick<ProviderModel, 'id'> }>(
  hoveredModelId: string | null,
  visibleItems: readonly T[],
): T | null {
  if (!hoveredModelId) return null
  for (const item of visibleItems) {
    if (item.model.id === hoveredModelId) return item
  }
  return null
}

export interface ModelDisambiguationItem {
  /** Unique row identifier used as the map key in the returned disambiguator map. */
  readonly key: string
  /** Visible model display name used to detect name collisions. */
  readonly displayName: string
  /** Raw upstream model ID (e.g. `sjb-cpa/minimax-m4`, `minimax-m4`). */
  readonly modelId: string
  /** Stable identifier of the model source (e.g. `''` for official login, or `provider.id`). */
  readonly sourceId: string
  /** Human-readable source label (e.g. `Magpie`, `OpenRouter`, `Official login`). */
  readonly sourceName: string
  /** Optional secondary source hint (e.g. endpoint host) used only if source names and model IDs still collide. */
  readonly sourceHint?: string
}

/** Extracts the namespace prefix before the last `/` in a model ID, or null when unprefixed. */
export function modelIdNamespace(modelId: string): string | null {
  const trimmed = modelId.trim()
  const slash = trimmed.lastIndexOf('/')
  if (slash <= 0 || slash === trimmed.length - 1) return null
  const prefix = trimmed.slice(0, slash).trim()
  return prefix || null
}

function resolveWithinSourceParts(items: readonly ModelDisambiguationItem[]): Map<string, string> {
  const initial = items.map((item) => {
    const raw = item.modelId.trim()
    const ns = modelIdNamespace(raw)
    return { key: item.key, raw, candidate: ns ?? raw }
  })
  const counts = new Map<string, number>()
  for (const entry of initial) {
    const norm = entry.candidate.toLowerCase()
    counts.set(norm, (counts.get(norm) ?? 0) + 1)
  }
  const result = new Map<string, string>()
  for (const entry of initial) {
    const chosen =
      (counts.get(entry.candidate.toLowerCase()) ?? 0) === 1 ? entry.candidate : entry.raw
    if (chosen) result.set(entry.key, chosen)
  }
  return result
}

/**
 * Computes concise trailing distinguishing words for model rows that share a display name.
 *
 * Rules per colliding display-name group (rows without a name clash receive no entry):
 * - Same source: uses the `<upstream>/` namespace prefix when unique, otherwise the full model ID.
 * - Different sources: uses the source name when unique within the group; when multiple colliding
 *   rows share a source or source name, combines `<source> · <namespace or model ID>` (falling
 *   back to `sourceHint` or `sourceId` only when even source name and model ID are identical).
 */
export function resolveModelDisambiguators(
  items: readonly ModelDisambiguationItem[],
): Map<string, string> {
  const result = new Map<string, string>()
  const byName = new Map<string, ModelDisambiguationItem[]>()
  for (const item of items) {
    const nameKey = item.displayName.trim().toLowerCase()
    if (!nameKey) continue
    const list = byName.get(nameKey)
    if (list) list.push(item)
    else byName.set(nameKey, [item])
  }

  for (const group of byName.values()) {
    if (group.length < 2) continue

    const distinctSourceIds = new Set(group.map((item) => item.sourceId))
    if (distinctSourceIds.size === 1) {
      const parts = resolveWithinSourceParts(group)
      for (const [key, value] of parts) result.set(key, value)
      continue
    }

    const bySourceLabel = new Map<string, { label: string; items: ModelDisambiguationItem[] }>()
    for (const item of group) {
      const label = item.sourceName.trim() || item.sourceId.trim()
      const norm = label.toLowerCase()
      const existing = bySourceLabel.get(norm)
      if (existing) existing.items.push(item)
      else bySourceLabel.set(norm, { label, items: [item] })
    }

    for (const { label: sourceLabel, items: subGroup } of bySourceLabel.values()) {
      if (subGroup.length === 1) {
        const only = subGroup[0]!
        const value = sourceLabel || modelIdNamespace(only.modelId) || only.modelId.trim()
        if (value) result.set(only.key, value)
        continue
      }

      const modelParts = resolveWithinSourceParts(subGroup)
      const combined = subGroup.map((item) => {
        const part = modelParts.get(item.key) ?? ''
        const text = sourceLabel && part ? `${sourceLabel} · ${part}` : sourceLabel || part
        return { item, part, text }
      })
      const combinedCounts = new Map<string, number>()
      for (const entry of combined) {
        const norm = entry.text.toLowerCase()
        combinedCounts.set(norm, (combinedCounts.get(norm) ?? 0) + 1)
      }

      const tiedByText = new Map<string, typeof combined>()
      for (const entry of combined) {
        const norm = entry.text.toLowerCase()
        if ((combinedCounts.get(norm) ?? 0) === 1) {
          if (entry.text) result.set(entry.item.key, entry.text)
        } else {
          const list = tiedByText.get(norm)
          if (list) list.push(entry)
          else tiedByText.set(norm, [entry])
        }
      }

      for (const tied of tiedByText.values()) {
        const hintCounts = new Map<string, number>()
        for (const entry of tied) {
          const hint = entry.item.sourceHint?.trim().toLowerCase() ?? ''
          if (hint) hintCounts.set(hint, (hintCounts.get(hint) ?? 0) + 1)
        }
        const distinctIds = new Set(
          tied.map((entry) => entry.item.sourceId.trim().toLowerCase()).filter(Boolean),
        )
        for (const entry of tied) {
          const hint = entry.item.sourceHint?.trim() ?? ''
          const id = entry.item.sourceId.trim()
          let value = entry.text
          if (hint && hintCounts.get(hint.toLowerCase()) === 1) {
            value = sourceLabel ? `${sourceLabel} · ${hint}` : hint
          } else if (distinctIds.size > 1 && id) {
            value = sourceLabel ? `${sourceLabel} · ${id}` : id
          }
          if (value) result.set(entry.item.key, value)
        }
      }
    }
  }

  return result
}
