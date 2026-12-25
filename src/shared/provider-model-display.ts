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

/** Where a model comes from: what it comes in through, and who serves it behind that. */
export interface ModelOrigin {
  /** The account, provider or gateway, with its address where another has the same name. */
  readonly source: string
  /** The prefix of the model ID as it is, or an empty string when its source has just one. */
  readonly upstream: string
}

/** The upstream a model ID names: its prefix, without the source's own name some agents put first. */
function upstreamOf({ modelId, sourceName }: ModelDisambiguationItem): string {
  // As in `openrouter/anthropic/<model>`, an ID of an agent signed in to OpenRouter.
  const own = `${sourceName.trim()}/`.toLowerCase()
  const bare = modelId.trim()
  const rest = own !== '/' && bare.toLowerCase().startsWith(own) ? bare.slice(own.length) : bare
  return modelIdNamespace(rest) ?? ''
}

/** Each source's label: its name, and its address too when several sources have that name. */
function sourceLabels(items: readonly ModelDisambiguationItem[]): Map<string, string> {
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
export function resolveModelOrigins(
  items: readonly ModelDisambiguationItem[],
): Map<string, ModelOrigin> {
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
