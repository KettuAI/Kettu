// Pure cartesian scale and geometry layout for GenUI inline bar and line charts.
// Shared without DOM or Node dependencies so every client and unit test uses the same math.

export const GENUI_CHART_DEFAULT_WIDTH = 520
export const GENUI_CHART_DEFAULT_HEIGHT = 180

const PAD_TOP = 22
const PAD_BOTTOM_POSITIVE = 26
const PAD_BOTTOM_NEGATIVE = 44
const PAD_RIGHT = 18
const PAD_LEFT_POSITIVE = 18
const PAD_LEFT_NEGATIVE = 28
const MIN_PLOT_HEIGHT = 60
const MIN_BAR_HEIGHT = 2
const BAR_CORNER_RADIUS = 5
const CATEGORY_LABEL_BOTTOM_OFFSET = 8
const BAR_POSITIVE_LABEL_OFFSET = 6
const BAR_NEGATIVE_LABEL_OFFSET = 14
const LINE_POSITIVE_LABEL_OFFSET = 9
const LINE_NEGATIVE_LABEL_OFFSET = 17
const LINE_NEGATIVE_INSET_MAX = 18

export interface GenUiChartScale {
  domainMin: number
  domainMax: number
  span: number
  hasNegative: boolean
  hasPositive: boolean
}

export type GenUiBarDirection = 'positive' | 'negative' | 'zero'

export interface GenUiBarGeometry {
  x: number
  y: number
  width: number
  height: number
  centerX: number
  direction: GenUiBarDirection
  path: string
  valueLabelY: number
}

export interface GenUiLinePointGeometry {
  x: number
  y: number
  valueLabelY: number
}

export interface GenUiCartesianChartLayout {
  width: number
  height: number
  plotLeft: number
  plotRight: number
  plotTop: number
  plotBottom: number
  plotWidth: number
  plotHeight: number
  zeroY: number
  categoryLabelY: number
  scale: GenUiChartScale
  valueToY: (value: number) => number
}

export interface GenUiBarChartLayout extends GenUiCartesianChartLayout {
  barWidth: number
  bars: GenUiBarGeometry[]
}

export interface GenUiLineChartLayout extends GenUiCartesianChartLayout {
  points: GenUiLinePointGeometry[]
  polylinePoints: string
  areaPath: string
}

export interface GenUiChartLayoutOptions {
  width?: number
  height?: number
}

function normalizeValue(value: number): number {
  if (!Number.isFinite(value) || value === 0) return 0
  return value
}

/**
 * Computes a zero-anchored value domain covering negative, mixed, all-positive, and all-zero
 * datasets without clamping negative points to zero or distorting sub-unit fractional ranges.
 */
export function computeGenUiChartScale(values: readonly number[]): GenUiChartScale {
  let rawMin = 0
  let rawMax = 0
  let hasNegative = false
  let hasPositive = false

  for (const raw of values) {
    const v = normalizeValue(raw)
    if (v < 0) {
      hasNegative = true
      if (v < rawMin) rawMin = v
    } else if (v > 0) {
      hasPositive = true
      if (v > rawMax) rawMax = v
    }
  }

  if (!hasNegative && !hasPositive) {
    return {
      domainMin: 0,
      domainMax: 1,
      span: 1,
      hasNegative: false,
      hasPositive: false,
    }
  }

  const domainMin = rawMin
  const domainMax = rawMax
  const span = domainMax - domainMin

  return {
    domainMin,
    domainMax,
    span: span > 0 ? span : 1,
    hasNegative,
    hasPositive,
  }
}

function computeBaseCartesianLayout(
  values: readonly number[],
  options?: GenUiChartLayoutOptions,
): GenUiCartesianChartLayout {
  const scale = computeGenUiChartScale(values)
  const width =
    options?.width !== undefined && Number.isFinite(options.width) && options.width > 0
      ? options.width
      : GENUI_CHART_DEFAULT_WIDTH
  const requestedHeight =
    options?.height !== undefined && Number.isFinite(options.height) && options.height > 0
      ? options.height
      : GENUI_CHART_DEFAULT_HEIGHT

  const padTop = PAD_TOP
  const padBottom = scale.hasNegative ? PAD_BOTTOM_NEGATIVE : PAD_BOTTOM_POSITIVE
  const plotLeft = scale.hasNegative ? PAD_LEFT_NEGATIVE : PAD_LEFT_POSITIVE
  const plotRight = Math.max(plotLeft + 1, width - PAD_RIGHT)
  const plotWidth = plotRight - plotLeft
  const height = Math.max(requestedHeight, padTop + padBottom + MIN_PLOT_HEIGHT)
  const plotTop = padTop
  const plotHeight = height - padTop - padBottom
  const plotBottom = plotTop + plotHeight

  const valueToY = (value: number): number => {
    const v = normalizeValue(value)
    return plotTop + ((scale.domainMax - v) / scale.span) * plotHeight
  }

  const zeroY = valueToY(0)

  return {
    width,
    height,
    plotLeft,
    plotRight,
    plotTop,
    plotBottom,
    plotWidth,
    plotHeight,
    zeroY,
    categoryLabelY: height - CATEGORY_LABEL_BOTTOM_OFFSET,
    scale,
    valueToY,
  }
}

/**
 * Builds an SVG path for a vertical bar anchored to the zero baseline:
 * - positive bars keep a flat foot on the zero line with rounded top corners
 * - negative bars keep a flat top on the zero line with rounded bottom corners
 * - zero markers render as a thin pill on the baseline
 */
export function buildGenUiBarPath(
  x: number,
  y: number,
  width: number,
  height: number,
  direction: GenUiBarDirection,
  radius = BAR_CORNER_RADIUS,
): string {
  const w = Math.max(0, width)
  const h = Math.max(0, height)
  if (w === 0 || h === 0) return ''

  if (direction === 'positive') {
    const r = Math.max(0, Math.min(radius, w / 2, h))
    return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`
  }

  if (direction === 'negative') {
    const r = Math.max(0, Math.min(radius, w / 2, h))
    return `M${x},${y}V${y + h - r}Q${x},${y + h} ${x + r},${y + h}H${x + w - r}Q${x + w},${y + h} ${x + w},${y + h - r}V${y}Z`
  }

  const r = Math.max(0, Math.min(radius, w / 2, h / 2))
  return (
    `M${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}` +
    `V${y + h - r}Q${x + w},${y + h} ${x + w - r},${y + h}` +
    `H${x + r}Q${x},${y + h} ${x},${y + h - r}` +
    `V${y + r}Q${x},${y} ${x + r},${y}Z`
  )
}

/** Computes complete bar coordinates, zero baseline, and non-overlapping label positions. */
export function computeGenUiBarChartLayout(
  values: readonly number[],
  options?: GenUiChartLayoutOptions,
): GenUiBarChartLayout {
  const base = computeBaseCartesianLayout(values, options)
  const count = Math.max(1, values.length)
  const slot = base.plotWidth / count
  const minBarWidth = Math.min(14, slot * 0.8)
  const barWidth = Math.min(44, Math.max(minBarWidth, slot * 0.54))

  const bars: GenUiBarGeometry[] = values.map((raw, idx) => {
    const value = normalizeValue(raw)
    const centerX = base.plotLeft + idx * slot + slot / 2
    const x = centerX - barWidth / 2
    const valueY = base.valueToY(value)

    if (value > 0) {
      const h = Math.max(MIN_BAR_HEIGHT, base.zeroY - valueY)
      const y = base.zeroY - h
      return {
        x,
        y,
        width: barWidth,
        height: h,
        centerX,
        direction: 'positive',
        path: buildGenUiBarPath(x, y, barWidth, h, 'positive'),
        valueLabelY: y - BAR_POSITIVE_LABEL_OFFSET,
      }
    }

    if (value < 0) {
      const h = Math.max(MIN_BAR_HEIGHT, valueY - base.zeroY)
      const y = base.zeroY
      return {
        x,
        y,
        width: barWidth,
        height: h,
        centerX,
        direction: 'negative',
        path: buildGenUiBarPath(x, y, barWidth, h, 'negative'),
        valueLabelY: y + h + BAR_NEGATIVE_LABEL_OFFSET,
      }
    }

    const h = MIN_BAR_HEIGHT
    const y = base.scale.hasNegative ? base.zeroY - h / 2 : base.zeroY - h
    return {
      x,
      y,
      width: barWidth,
      height: h,
      centerX,
      direction: 'zero',
      path: buildGenUiBarPath(x, y, barWidth, h, 'zero', 1),
      valueLabelY: y - BAR_POSITIVE_LABEL_OFFSET,
    }
  })

  return {
    ...base,
    barWidth,
    bars,
  }
}

/** Computes complete line point positions, polyline coordinates, and zero-anchored area fill path. */
export function computeGenUiLineChartLayout(
  values: readonly number[],
  options?: GenUiChartLayoutOptions,
): GenUiLineChartLayout {
  const base = computeBaseCartesianLayout(values, options)
  const count = values.length
  const slot = base.plotWidth / Math.max(1, count)
  const inset =
    base.scale.hasNegative && count > 1 ? Math.min(LINE_NEGATIVE_INSET_MAX, slot / 2) : 0
  const lineStart = base.plotLeft + inset
  const lineSpan = Math.max(0, base.plotWidth - inset * 2)

  const points: GenUiLinePointGeometry[] = values.map((raw, idx) => {
    const value = normalizeValue(raw)
    const x =
      count <= 1 ? base.plotLeft + base.plotWidth / 2 : lineStart + (idx / (count - 1)) * lineSpan
    const y = base.valueToY(value)
    const valueLabelY = value < 0 ? y + LINE_NEGATIVE_LABEL_OFFSET : y - LINE_POSITIVE_LABEL_OFFSET
    return { x, y, valueLabelY }
  })

  const polylinePoints = points.map((p) => `${p.x},${p.y}`).join(' ')
  const areaPath =
    points.length > 1
      ? `M ${points[0]!.x},${base.zeroY} L ${points.map((p) => `${p.x},${p.y}`).join(' L ')} L ${points[points.length - 1]!.x},${base.zeroY} Z`
      : ''

  return {
    ...base,
    points,
    polylinePoints,
    areaPath,
  }
}
