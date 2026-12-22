/** Minimum reserved width for the trend chart's Y-axis label column. */
export const MIN_Y_AXIS_PAD_LEFT = 40

/** Horizontal gap between right-aligned Y-axis labels and the plot's left edge. */
export const Y_AXIS_LABEL_GAP = 8

/** Horizontal gap between the "now" dashed line and its label. */
export const NOW_LABEL_GAP = 5

/** US dollars, "$" in every language: Chinese would write "US$", which says it twice. */
export const USD_FORMAT = {
  style: 'currency',
  currency: 'USD',
  currencyDisplay: 'narrowSymbol',
} as const

interface CostAxisFormatters {
  whole: Intl.NumberFormat
  cents: Intl.NumberFormat
  subCent: Intl.NumberFormat
}

const costAxisFormatters = new Map<string, CostAxisFormatters>()

function getCostAxisFormatters(locale: string): CostAxisFormatters {
  let cached = costAxisFormatters.get(locale)
  if (!cached) {
    cached = {
      whole: new Intl.NumberFormat(locale, {
        ...USD_FORMAT,
        minimumFractionDigits: 0,
        maximumFractionDigits: 0,
      }),
      cents: new Intl.NumberFormat(locale, {
        ...USD_FORMAT,
        minimumFractionDigits: 0,
        maximumFractionDigits: 2,
      }),
      subCent: new Intl.NumberFormat(locale, {
        ...USD_FORMAT,
        minimumFractionDigits: 0,
        maximumFractionDigits: 4,
      }),
    }
    costAxisFormatters.set(locale, cached)
  }
  return cached
}

/**
 * Axis-only USD formatter for usage trend Y-axis ticks: uses `currencyDisplay: 'narrowSymbol'` in
 * every locale and drops trailing zeros (e.g. `$10`, `$2.5`, `$0.05`, `$1,250`). Sub-cent non-zero
 * ticks keep up to 4 significant decimal places so tiny scales never collapse to `$0`.
 */
export function formatCostAxis(amount: number, locale: string): string {
  const value = Number.isFinite(amount) ? (amount === 0 ? 0 : amount) : 0
  const abs = Math.abs(value)
  const fmts = getCostAxisFormatters(locale || 'en')
  if (abs === 0 || abs >= 100) return fmts.whole.format(value)
  if (abs < 0.01) return fmts.subCent.format(value)
  return fmts.cents.format(value)
}

/**
 * Fallback pixel-width estimate for caption-sized SVG labels when DOM text measurement is not yet
 * available (first synchronous layout or non-DOM tests).
 */
export function estimateAxisTextWidth(text: string, fontSizePx = 11): number {
  let units = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (code <= 0x20 || ch === '\u00a0' || ch === '\u202f') {
      units += 0.3
    } else if (ch === '.' || ch === ',' || ch === ':' || ch === '·') {
      units += 0.32
    } else if (code >= 0x2e80) {
      // CJK / full-width glyphs
      units += 1.0
    } else if (ch >= 'A' && ch <= 'Z') {
      units += 0.72
    } else {
      units += 0.62
    }
  }
  return Math.ceil(units * fontSizePx)
}

/**
 * Computes the Y-axis label column width from the widest rendered label (or fallback estimate),
 * keeping at least `minPadLeft` (40px) as a floor.
 */
export function computeYAxisPadLeft(
  labels: readonly string[],
  options?: {
    measuredMaxWidth?: number
    minPadLeft?: number
    gap?: number
    fontSizePx?: number
  },
): number {
  const minPadLeft = options?.minPadLeft ?? MIN_Y_AXIS_PAD_LEFT
  const gap = options?.gap ?? Y_AXIS_LABEL_GAP
  const fontSizePx = options?.fontSizePx ?? 11
  const measured = options?.measuredMaxWidth ?? 0
  let maxWidth = Number.isFinite(measured) && measured > 0 ? measured : 0
  if (maxWidth <= 0) {
    for (const label of labels) {
      const w = estimateAxisTextWidth(label, fontSizePx)
      if (w > maxWidth) maxWidth = w
    }
  }
  return Math.max(minPadLeft, Math.ceil(maxWidth) + gap)
}

export interface AxisTextPlacement {
  x: number
  textAnchor: 'start' | 'middle' | 'end'
}

/**
 * Places the peak bar's value label horizontally so it stays centered over the peak bar when room
 * permits and pins flush to `[minX, maxX]` (falling back to `[0, maxX]` on very narrow plots) so
 * it never overflows the card or collides with the Y-axis column.
 */
export function placePeakLabel({
  centerX,
  labelWidth,
  minX,
  maxX,
}: {
  centerX: number
  labelWidth: number
  minX: number
  maxX: number
}): AxisTextPlacement {
  const width = Math.max(0, labelWidth)
  const leftBound = Math.max(0, Math.min(minX, maxX))
  const rightBound = Math.max(leftBound, maxX)
  const span = rightBound - leftBound

  if (width <= 0 || rightBound <= 0) {
    return { x: Math.min(Math.max(centerX, leftBound), rightBound), textAnchor: 'middle' }
  }

  if (width > span) {
    if (centerX - width / 2 < 0) return { x: 0, textAnchor: 'start' }
    if (centerX + width / 2 > rightBound) return { x: rightBound, textAnchor: 'end' }
    return { x: centerX, textAnchor: 'middle' }
  }

  if (centerX - width / 2 < leftBound) return { x: leftBound, textAnchor: 'start' }
  if (centerX + width / 2 > rightBound) return { x: rightBound, textAnchor: 'end' }
  return { x: centerX, textAnchor: 'middle' }
}

/**
 * Places the "Now" / 「现在」 label beside the current-time vertical line: prefers the left side
 * of the line (`textAnchor: 'end'`), flips to the right side (`textAnchor: 'start'`) when near the
 * left edge of the plot, and clamps inside `[minX, maxX]` (or `[0, maxX]` if narrower than the
 * label) so it always stays inside the card.
 */
export function placeNowLabel({
  nowX,
  labelWidth,
  minX,
  maxX,
  gap = NOW_LABEL_GAP,
}: {
  nowX: number
  labelWidth: number
  minX: number
  maxX: number
  gap?: number
}): { x: number; textAnchor: 'start' | 'end' } {
  const width = Math.max(0, labelWidth)
  const leftBound = Math.max(0, Math.min(minX, maxX))
  const rightBound = Math.max(leftBound, maxX)

  const leftAnchorX = nowX - gap
  if (leftAnchorX - width >= leftBound && leftAnchorX <= rightBound) {
    return { x: leftAnchorX, textAnchor: 'end' }
  }

  const rightAnchorX = nowX + gap
  if (rightAnchorX >= leftBound && rightAnchorX + width <= rightBound) {
    return { x: rightAnchorX, textAnchor: 'start' }
  }

  if (rightBound - leftBound >= width) {
    return nowX - leftBound >= rightBound - nowX
      ? { x: leftBound, textAnchor: 'start' }
      : { x: rightBound, textAnchor: 'end' }
  }

  return nowX <= rightBound / 2 && width <= rightBound
    ? { x: 0, textAnchor: 'start' }
    : { x: rightBound, textAnchor: 'end' }
}

/** The horizontal span a placed label of this width covers. */
function labelSpan({ x, textAnchor }: AxisTextPlacement, width: number): [number, number] {
  if (textAnchor === 'start') return [x, x + width]
  if (textAnchor === 'end') return [x - width, x]
  return [x - width / 2, x + width / 2]
}

/**
 * Places the peak bar's value and the "now" label so that they never overlap. When the two would
 * meet, the value moves to the nearer free side of the now line and its label, inside the plot;
 * when neither side has room, `now` is null: its label gives way, since the line still marks it.
 */
export function placeTrendLabels({
  peak,
  now,
  textHeight,
  minX,
  maxX,
  gap = NOW_LABEL_GAP,
}: {
  /** The peak bar's center, its value's width and that text's baseline. */
  peak: { centerX: number; labelWidth: number; y: number }
  /** The now line's position, its label's width and that text's baseline. */
  now: { x: number; labelWidth: number; y: number }
  /** The height of a line of either text. */
  textHeight: number
  minX: number
  maxX: number
  gap?: number
}): { peak: AxisTextPlacement; now: AxisTextPlacement | null } {
  const nowPos = placeNowLabel({ nowX: now.x, labelWidth: now.labelWidth, minX, maxX, gap })
  const peakPos = placePeakLabel({
    centerX: peak.centerX,
    labelWidth: peak.labelWidth,
    minX,
    maxX,
  })
  const [nowLeft, nowRight] = labelSpan(nowPos, now.labelWidth)
  const takenLeft = Math.min(nowLeft, now.x) - gap
  const takenRight = Math.max(nowRight, now.x) + gap
  const [peakLeft, peakRight] = labelSpan(peakPos, peak.labelWidth)
  const apart =
    Math.abs(peak.y - now.y) >= textHeight || peakRight <= takenLeft || peakLeft >= takenRight
  if (apart) return { peak: peakPos, now: nowPos }

  const sides: { distance: number; place: AxisTextPlacement }[] = []
  if (takenLeft - peak.labelWidth >= Math.max(0, minX)) {
    sides.push({
      distance: Math.abs(takenLeft - peak.labelWidth / 2 - peak.centerX),
      place: { x: takenLeft, textAnchor: 'end' },
    })
  }
  if (takenRight + peak.labelWidth <= maxX) {
    sides.push({
      distance: Math.abs(takenRight + peak.labelWidth / 2 - peak.centerX),
      place: { x: takenRight, textAnchor: 'start' },
    })
  }
  sides.sort((a, b) => a.distance - b.distance)
  return sides[0] ? { peak: sides[0].place, now: nowPos } : { peak: peakPos, now: null }
}
