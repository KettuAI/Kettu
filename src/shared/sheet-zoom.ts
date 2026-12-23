// Pure zoom math, shortcut matching, and vector layout scaling for the spreadsheet previewer.

/** Minimum supported spreadsheet preview zoom factor (70%). */
export const SHEET_ZOOM_MIN = 0.7
/** Maximum supported spreadsheet preview zoom factor (160%). */
export const SHEET_ZOOM_MAX = 1.6
/** Default spreadsheet preview zoom factor (100%). */
export const SHEET_ZOOM_DEFAULT = 1
/** Discrete button/shortcut zoom increment (10%). */
export const SHEET_ZOOM_STEP = 0.1
/** Clean 10% zoom stops across [70%, 160%]. */
export const SHEET_ZOOM_STEPS = [0.7, 0.8, 0.9, 1, 1.1, 1.2, 1.3, 1.4, 1.5, 1.6] as const

/** Baseline unscaled grid dimensions (CSS px) matching Excel defaults. */
export const SHEET_DEFAULT_COL = 64
export const SHEET_DEFAULT_ROW = 20
export const SHEET_HEAD_HEIGHT = 22
export const SHEET_BASE_FONT_SIZE = 12
export const SHEET_CELL_PAD_X = 6

/** Half a displayed percentage point, matching `Math.round(zoom * 100)`. */
const PERCENT_EPSILON = 0.005
/** Caps a single wheel event's normalized pixel delta so one mouse notch steps roughly 10%. */
const WHEEL_MAX_DELTA = 40
/** Exponential rate for continuous Ctrl/Cmd + wheel / trackpad pinch zoom. */
const WHEEL_ZOOM_RATE = 0.0024

export interface ScaledAxis {
  count: number
  /** Scaled size of a row or column without an explicit size. */
  fallback: number
  /** Cumulative scaled pixel offsets (`count + 1` entries) when sizes vary; null when uniform. */
  offsets: Float64Array | null
  total: number
}

export interface SheetZoomMetrics {
  zoom: number
  defaultCol: number
  defaultRow: number
  headHeight: number
  headWidth: number
  fontSize: number
  cellLineHeight: number
  cellPaddingX: number
}

export interface SheetZoomShortcutEvent {
  key: string
  code?: string
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
  isComposing?: boolean
  keyCode?: number
}

export type SheetZoomAction = 1 | -1 | 0

/** Clamps a raw zoom factor to `[SHEET_ZOOM_MIN, SHEET_ZOOM_MAX]`, falling back to 100% on NaN. */
export function clampSheetZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return SHEET_ZOOM_DEFAULT
  return Math.min(SHEET_ZOOM_MAX, Math.max(SHEET_ZOOM_MIN, zoom))
}

/** Displayed integer percentage for a zoom factor (e.g. `1` -> `100`). */
export function sheetZoomPercent(zoom: number): number {
  return Math.round(clampSheetZoom(zoom) * 100)
}

/** Whether the zoom factor is already at or within rounding distance of 70%. */
export function atMinSheetZoom(zoom: number): boolean {
  return clampSheetZoom(zoom) <= SHEET_ZOOM_MIN + PERCENT_EPSILON
}

/** Whether the zoom factor is already at or within rounding distance of 160%. */
export function atMaxSheetZoom(zoom: number): boolean {
  return clampSheetZoom(zoom) >= SHEET_ZOOM_MAX - PERCENT_EPSILON
}

/** Whether the zoom factor is effectively 100%. */
export function isDefaultSheetZoom(zoom: number): boolean {
  return Math.abs(clampSheetZoom(zoom) - SHEET_ZOOM_DEFAULT) < PERCENT_EPSILON
}

/** Returns the default 100% zoom factor. */
export function resetSheetZoom(): number {
  return SHEET_ZOOM_DEFAULT
}

/**
 * Steps to the next clean 10% stop in `direction` (`+1` zoom in, `-1` zoom out), clamping to
 * `[70%, 160%]` and avoiding sticky stops after continuous wheel zoom.
 */
export function stepSheetZoom(zoom: number, direction: 1 | -1): number {
  const current = clampSheetZoom(zoom)
  if (direction > 0) {
    return SHEET_ZOOM_STEPS.find((step) => step > current + PERCENT_EPSILON) ?? SHEET_ZOOM_MAX
  }
  for (let i = SHEET_ZOOM_STEPS.length - 1; i >= 0; i--) {
    const step = SHEET_ZOOM_STEPS[i]!
    if (step < current - PERCENT_EPSILON) return step
  }
  return SHEET_ZOOM_MIN
}

/**
 * Applies a `Ctrl/Cmd + wheel` (or trackpad pinch) delta to `zoom`, returning a clamped continuous
 * zoom factor. Negative `deltaY` zooms in; positive `deltaY` zooms out.
 */
export function wheelSheetZoom(zoom: number, deltaY: number, deltaMode = 0): number {
  const current = clampSheetZoom(zoom)
  if (!Number.isFinite(deltaY) || deltaY === 0) return current
  const unit = deltaMode === 1 ? 16 : deltaMode === 2 ? 100 : 1
  const normalized = deltaY * unit
  const clampedDelta = Math.max(-WHEEL_MAX_DELTA, Math.min(WHEEL_MAX_DELTA, normalized))
  return clampSheetZoom(current * Math.exp(-clampedDelta * WHEEL_ZOOM_RATE))
}

/**
 * Matches spreadsheet zoom shortcuts (`Mod+=`/`Mod++`, `Mod+-`/`Mod+_`, `Mod+0` and numpad
 * equivalents) without interfering with Alt combinations, IME composition, or Shift+0.
 */
export function matchSheetZoomShortcut(
  event: SheetZoomShortcutEvent,
  modHeld: boolean,
): SheetZoomAction | null {
  if (!modHeld || event.altKey || event.isComposing || event.keyCode === 229) return null
  const { key, code, shiftKey } = event
  if (key === '+' || key === '=' || code === 'Equal' || code === 'NumpadAdd') return 1
  if (key === '-' || key === '_' || code === 'Minus' || code === 'NumpadSubtract') return -1
  if (!shiftKey && (key === '0' || code === 'Digit0' || code === 'Numpad0')) return 0
  return null
}

/**
 * Scales a positive pixel size by `zoom` to crisp integer CSS pixels while preserving `0` (hidden
 * rows/columns) and returning exact raw sizes at 100%.
 */
export function scaleSheetSize(size: number, zoom: number): number {
  if (size <= 0) return 0
  const scale = clampSheetZoom(zoom)
  if (scale === SHEET_ZOOM_DEFAULT) return size
  return Math.max(1, Math.round(size * scale))
}

/** Computes vector-scaled grid metrics (column/row defaults, headers, typography, cell padding). */
export function sheetZoomMetrics(zoom: number, rowCount: number): SheetZoomMetrics {
  const scale = clampSheetZoom(zoom)
  const safeRows = Math.max(1, Math.floor(Number.isFinite(rowCount) ? rowCount : 1))
  const defaultCol = scaleSheetSize(SHEET_DEFAULT_COL, scale)
  const defaultRow = scaleSheetSize(SHEET_DEFAULT_ROW, scale)
  const headHeight = scaleSheetSize(SHEET_HEAD_HEIGHT, scale)
  const baseHeadWidth = Math.max(40, String(safeRows).length * 8 + 20)
  const headWidth = scaleSheetSize(baseHeadWidth, scale)
  const fontSize = Math.round(SHEET_BASE_FONT_SIZE * scale * 100) / 100
  const cellLineHeight = Math.max(1, defaultRow - 1)
  const cellPaddingX = Math.max(3, Math.round(SHEET_CELL_PAD_X * scale))
  return {
    zoom: scale,
    defaultCol,
    defaultRow,
    headHeight,
    headWidth,
    fontSize,
    cellLineHeight,
    cellPaddingX,
  }
}

/** Builds a row or column axis whose pixel offsets are vector-scaled by `zoom`. */
export function buildScaledAxis(
  count: number,
  sizes: Float32Array | null,
  fallback: number,
  zoom = SHEET_ZOOM_DEFAULT,
): ScaledAxis {
  const scale = clampSheetZoom(zoom)
  const scaledFallback = scaleSheetSize(fallback, scale)
  if (!sizes) {
    return { count, fallback: scaledFallback, offsets: null, total: count * scaledFallback }
  }
  const offsets = new Float64Array(count + 1)
  for (let i = 0; i < count; i++) {
    const raw = i < sizes.length ? sizes[i]! : fallback
    offsets[i + 1] = offsets[i]! + scaleSheetSize(raw, scale)
  }
  return { count, fallback: scaledFallback, offsets, total: offsets[count]! }
}

export function startOf(axis: ScaledAxis, index: number): number {
  return axis.offsets ? axis.offsets[index]! : index * axis.fallback
}

export function sizeOf(axis: ScaledAxis, index: number): number {
  return startOf(axis, index + 1) - startOf(axis, index)
}

/** The row or column that holds `position`, from the start of the axis. */
export function indexAt(axis: ScaledAxis, position: number): number {
  const last = axis.count - 1
  if (!axis.offsets) return Math.min(last, Math.max(0, Math.floor(position / axis.fallback)))
  let low = 0
  let high = last
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (axis.offsets[middle]! <= position) low = middle
    else high = middle - 1
  }
  return low
}

/**
 * The columns `c0` to `c1` of one row that show, each with the index of the cell that fills it or
 * -1. The row's cells are the ones from `next` to before `end`, whose columns `cellCol` holds in
 * order; those in hidden columns are passed over.
 */
export function rowCells(
  cols: ScaledAxis,
  cellCol: ArrayLike<number>,
  next: number,
  end: number,
  c0: number,
  c1: number,
): { col: number; cell: number }[] {
  const out: { col: number; cell: number }[] = []
  for (let col = c0; col <= c1; col++) {
    while (next < end && cellCol[next]! < col) next++
    if (sizeOf(cols, col) === 0) continue
    out.push({ col, cell: next < end && cellCol[next] === col ? next : -1 })
  }
  return out
}

/** A point on an axis as the row or column it is in and how far into it, which any zoom keeps. */
export interface AxisPlace {
  index: number
  /** From 0 at its start to 1 at its end; more for a point past the last one. */
  part: number
}

const sizeForPart = (axis: ScaledAxis, index: number) => sizeOf(axis, index) || axis.fallback

export function placeAt(axis: ScaledAxis, position: number): AxisPlace {
  const index = indexAt(axis, position)
  const part = (Math.max(0, position) - startOf(axis, index)) / sizeForPart(axis, index)
  return { index, part }
}

export function positionOf(axis: ScaledAxis, { index, part }: AxisPlace): number {
  if (index >= axis.count) return axis.total
  return startOf(axis, index) + part * sizeForPart(axis, index)
}

/** The rows and columns of a sheet at one zoom, and the labels before them. */
export interface SheetLayout {
  rows: ScaledAxis
  cols: ScaledAxis
  metrics: Pick<SheetZoomMetrics, 'headWidth' | 'headHeight'>
}

/**
 * The scroll position after a zoom change that keeps a cell where it is, by its row and column and
 * the place in it: the one under `anchor`, the pointer in the scroll viewport, or without one the
 * one at the top left. Rows round to whole pixels each, so totals say nothing of where one lies.
 */
export function anchoredSheetScroll(
  prev: SheetLayout,
  next: SheetLayout,
  scroll: { left: number; top: number },
  anchor: { x: number; y: number } | null,
): { left: number; top: number } {
  const along = (
    axis: 'rows' | 'cols',
    head: 'headWidth' | 'headHeight',
    at: number,
    x?: number,
  ) => {
    const before = x === undefined ? 0 : Math.max(0, x - prev.metrics[head])
    const after = x === undefined ? 0 : Math.max(0, x - next.metrics[head])
    return Math.max(0, positionOf(next[axis], placeAt(prev[axis], at + before)) - after)
  }
  return {
    left: along('cols', 'headWidth', scroll.left, anchor?.x),
    top: along('rows', 'headHeight', scroll.top, anchor?.y),
  }
}
