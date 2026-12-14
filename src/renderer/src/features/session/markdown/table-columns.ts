// Whole-table weighted column allocation, long-note sub-row selection, and HAST extraction
// for chat Markdown tables.

export type ColumnKind = 'numeric' | 'short' | 'prose'

export type TableLayoutMode =
  'fit-natural' | 'balanced-fit' | 'comfortable-scroll' | 'relaxed-scroll'

export interface WeightedColumn {
  /** Original column index in the source table. */
  index: number
  kind: ColumnKind
  isNumeric: boolean
  /** Allows a long header over a compact numeric/short column to wrap cleanly. */
  wrapHeader: boolean
  naturalPx: number
  minPx: number
  typicalPx: number
  widthPx: number
}

export interface WeightedTableLayout {
  cols: WeightedColumn[]
  tableWidthPx: number
  mode: TableLayoutMode
}

export interface SubrowSplit {
  mainIndices: number[]
  demotedIndices: number[]
}

export interface ExtractedTableData {
  headers: string[]
  rows: string[][]
}

export interface HastNode {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

// Matches counts, amounts, and metrics: optional sign/currency, separated digits, decimals, and short units.
const NUMBER_RE =
  /^[+\-\u2212\u00b1~\u2248]?\s?[$\u20ac\u00a3\u00a5]?\d[\d,_\u2009 ]*(?:\.\d+)?\s?(?:%|[a-zA-Z\u00b5]{1,3}|\u00d7)?$/

const WIDE_CHAR_SINGLE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u
const WIDE_CHAR_GLOBAL =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/gu

const INLINE_ATOM_TAGS = new Set(['code', 'a'])
const BOLD_TAGS = new Set(['strong', 'b'])

// Pixel padding reserved between adjacent columns; the last visible column drops right padding.
const COLUMN_GAP_PX = 18
const NUMERIC_LEFT_PAD_PX = 16
const INLINE_CHIP_OVERHEAD_PX = 10
const LINK_ICON_OVERHEAD_PX = 24

function textOf(node: HastNode | undefined): string {
  if (!node) return ''
  if (node.type === 'text') return node.value ?? ''
  if (node.tagName === 'br') return '\n'
  return (node.children ?? []).map(textOf).join('')
}

function elements(node: HastNode | undefined, tag: string): HastNode[] {
  return (node?.children ?? []).filter((child) => child.tagName === tag)
}

function explicitAlignOf(cell: HastNode | undefined): string | null {
  if (!cell) return null
  const props = cell.properties ?? {}
  if (typeof props.align === 'string' && props.align.trim() !== '') {
    return props.align.trim().toLowerCase()
  }
  const style = typeof props.style === 'string' ? props.style : ''
  const match = /text-align\s*:\s*([a-z-]+)/i.exec(style)
  return match ? match[1]!.toLowerCase() : null
}

function spanValue(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string') {
    const parsed = Number.parseInt(raw, 10)
    if (Number.isFinite(parsed)) return parsed
  }
  return 1
}

function headerAndBodyRows(table: HastNode | undefined): {
  headerCells: HastNode[]
  bodyRows: HastNode[][]
  columns: number
} {
  const headerRow = elements(table, 'thead').flatMap((head) => elements(head, 'tr'))[0]
  const headerCells = elements(headerRow, 'th')
  const bodyRows = elements(table, 'tbody')
    .flatMap((body) => elements(body, 'tr'))
    .map((row) => elements(row, 'td'))
  const columns = Math.max(headerCells.length, ...bodyRows.map((row) => row.length), 0)
  return { headerCells, bodyRows, columns }
}

/** Counts body rows and maximum columns of a HAST table node. */
export function tableSize(table: HastNode | undefined): { rows: number; columns: number } {
  const { bodyRows, columns } = headerAndBodyRows(table)
  return { rows: bodyRows.length, columns }
}

/** Returns true when any cell uses colSpan or rowSpan > 1 so sub-row splitting stays off. */
export function tableHasSpans(table: HastNode | undefined): boolean {
  const { headerCells, bodyRows } = headerAndBodyRows(table)
  for (const cell of headerCells) {
    if (spanValue(cell.properties?.colSpan) > 1 || spanValue(cell.properties?.rowSpan) > 1) {
      return true
    }
  }
  for (const row of bodyRows) {
    for (const cell of row) {
      if (spanValue(cell.properties?.colSpan) > 1 || spanValue(cell.properties?.rowSpan) > 1) {
        return true
      }
    }
  }
  return false
}

/** Extracts clean flat headers and body rows directly from the HAST table node. */
export function extractTableDataFromNode(table: HastNode | undefined): ExtractedTableData | null {
  const { headerCells, bodyRows, columns } = headerAndBodyRows(table)
  if (columns === 0) return null
  const cleanCell = (cell: HastNode | undefined) =>
    textOf(cell)
      .replace(/\s*\n\s*/g, ' ')
      .trim()
  const headers = Array.from({ length: columns }, (_, i) => cleanCell(headerCells[i]))
  const rows = bodyRows.map((row) => Array.from({ length: columns }, (_, i) => cleanCell(row[i])))
  return { headers, rows }
}

/** Returns lowercase searchable text for each body row (indexed in tbody order). */
export function tableRowSearchIndex(table: HastNode | undefined): string[] {
  const { bodyRows } = headerAndBodyRows(table)
  return bodyRows.map((row) =>
    row
      .map((cell) => textOf(cell).trim())
      .join(' ')
      .toLowerCase(),
  )
}

/** Returns indices of columns whose non-empty body values are all numeric and lack explicit alignment. */
export function numericColumns(table: HastNode | undefined): number[] {
  const { bodyRows, columns } = headerAndBodyRows(table)
  const numeric: number[] = []
  for (let column = 0; column < columns; column++) {
    const cells = bodyRows.map((row) => row[column]).filter(Boolean)
    if (cells.some((cell) => explicitAlignOf(cell) !== null)) continue
    const values = cells.map((cell) => textOf(cell).trim()).filter((value) => value !== '')
    if (values.length > 0 && values.every((value) => NUMBER_RE.test(value))) numeric.push(column)
  }
  return numeric
}

interface CellMeasure {
  maxLinePx: number
  totalPx: number
  longestUnbrokenPx: number
  hasBreak: boolean
}

function measureRunPx(
  text: string,
  fontSize: number,
  mono: boolean,
  bold: boolean,
): {
  px: number
  hasBreak: boolean
} {
  let px = 0
  let hasBreak = false
  const scale = bold ? 1.05 : 1
  for (const ch of text) {
    if (WIDE_CHAR_SINGLE.test(ch)) {
      px += fontSize * (mono ? 0.98 : 1.02) * scale
      hasBreak = true
    } else if (/\s/.test(ch)) {
      px += fontSize * 0.34
      hasBreak = true
    } else if (mono) {
      px += Math.max(9.5, fontSize - 1.5) * 0.6
    } else if (/[MWQO]/.test(ch)) {
      px += fontSize * 0.82 * scale
    } else if (/[A-Z0-9]/.test(ch)) {
      px += fontSize * 0.66 * scale
    } else if (/[mw]/.test(ch)) {
      px += fontSize * 0.78 * scale
    } else if (/[ilI.,:;'`!|()[\]]/.test(ch)) {
      px += fontSize * 0.34 * scale
    } else {
      px += fontSize * 0.58 * scale
    }
  }
  return { px, hasBreak }
}

interface MeasureState {
  currentLinePx: number
  maxLinePx: number
  totalPx: number
  longestUnbrokenPx: number
  atomCount: number
  hasBreak: boolean
  lineCount: number
}

function flushLine(state: MeasureState): void {
  if (state.currentLinePx > state.maxLinePx) state.maxLinePx = state.currentLinePx
  state.currentLinePx = 0
  state.lineCount++
}

function walkCellMeasure(
  node: HastNode,
  fontSize: number,
  bold: boolean,
  state: MeasureState,
): void {
  if (node.type === 'text') {
    const raw = node.value ?? ''
    if (!raw) return
    const parts = raw.split(/\r?\n/)
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) {
        flushLine(state)
        state.hasBreak = true
      }
      const part = parts[i]!
      if (!part) continue
      const { px, hasBreak } = measureRunPx(part, fontSize, false, bold)
      state.currentLinePx += px
      state.totalPx += px
      if (hasBreak) state.hasBreak = true
      for (const word of part.replace(WIDE_CHAR_GLOBAL, ' ').split(/\s+/)) {
        if (!word) continue
        const wordPx = measureRunPx(word, fontSize, false, bold).px
        if (wordPx > state.longestUnbrokenPx) state.longestUnbrokenPx = wordPx
      }
    }
    return
  }

  if (node.tagName === 'br') {
    flushLine(state)
    state.hasBreak = true
    return
  }

  if (node.tagName && INLINE_ATOM_TAGS.has(node.tagName)) {
    const text = textOf(node).trim()
    if (!text) return
    const mono = node.tagName === 'code'
    const overhead = node.tagName === 'a' ? LINK_ICON_OVERHEAD_PX : INLINE_CHIP_OVERHEAD_PX
    state.atomCount++
    const { px, hasBreak } = measureRunPx(text, fontSize, mono, bold)
    const atomPx = px + overhead
    state.currentLinePx += atomPx
    state.totalPx += atomPx
    if (hasBreak) state.hasBreak = true
    if (!/\s/.test(text)) {
      if (atomPx > state.longestUnbrokenPx) state.longestUnbrokenPx = atomPx
    } else {
      for (const word of text.replace(WIDE_CHAR_GLOBAL, ' ').split(/\s+/)) {
        if (!word) continue
        const partPx = measureRunPx(word, fontSize, mono, bold).px + overhead
        if (partPx > state.longestUnbrokenPx) state.longestUnbrokenPx = partPx
      }
    }
    return
  }

  const nextBold = bold || (node.tagName !== undefined && BOLD_TAGS.has(node.tagName))
  for (const child of node.children ?? []) {
    walkCellMeasure(child, fontSize, nextBold, state)
  }
}

function measureCell(cell: HastNode | undefined, fontSize: number): CellMeasure {
  if (!cell) return { maxLinePx: 0, totalPx: 0, longestUnbrokenPx: 0, hasBreak: false }
  const state: MeasureState = {
    currentLinePx: 0,
    maxLinePx: 0,
    totalPx: 0,
    longestUnbrokenPx: 0,
    atomCount: 0,
    hasBreak: false,
    lineCount: 0,
  }
  walkCellMeasure(cell, fontSize, false, state)
  flushLine(state)
  if (state.atomCount >= 2 || state.lineCount > 1) state.hasBreak = true
  return {
    maxLinePx: state.maxLinePx,
    totalPx: state.totalPx,
    longestUnbrokenPx: state.longestUnbrokenPx,
    hasBreak: state.hasBreak,
  }
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = (sorted.length - 1) * p
  const lo = Math.floor(idx)
  const hi = Math.ceil(idx)
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (idx - lo)
}

interface ColumnProfile {
  index: number
  isNumeric: boolean
  explicitAlign: string | null
  isShort: boolean
  maxCellPx: number
  maxLinePx: number
  maxUnbrokenPx: number
  anyBreak: boolean
  typicalPx: number
  headerNaturalPx: number
  bodyNaturalPx: number
  naturalPx: number
  pad: number
}

function buildProfiles(
  table: HastNode | undefined,
  columnIndices: readonly number[],
  fontSizePx: number,
): ColumnProfile[] {
  const { headerCells, bodyRows } = headerAndBodyRows(table)
  const numericSet = new Set(numericColumns(table))
  const visibleCount = columnIndices.length
  const profiles: ColumnProfile[] = []

  for (let pos = 0; pos < visibleCount; pos++) {
    const colIndex = columnIndices[pos]!
    const isNumeric = numericSet.has(colIndex)
    const padRight = pos === visibleCount - 1 ? 0 : COLUMN_GAP_PX
    const padLeft = isNumeric && pos > 0 ? NUMERIC_LEFT_PAD_PX : 0
    const pad = padRight + padLeft

    const headerMeasure = measureCell(headerCells[colIndex], Math.max(10.5, fontSizePx - 1))
    const headerNaturalPx = Math.ceil(headerMeasure.maxLinePx + pad + 4)

    let explicitAlign: string | null = explicitAlignOf(headerCells[colIndex])
    const cellTotals: number[] = []
    let maxCellPx = 0
    let maxLinePx = 0
    let maxUnbrokenPx = 0
    let anyBreak = false

    for (const row of bodyRows) {
      const cell = row[colIndex]
      if (!explicitAlign) explicitAlign = explicitAlignOf(cell)
      const m = measureCell(cell, fontSizePx)
      if (m.totalPx > 0) cellTotals.push(m.totalPx)
      if (m.totalPx > maxCellPx) maxCellPx = m.totalPx
      if (m.maxLinePx > maxLinePx) maxLinePx = m.maxLinePx
      if (m.longestUnbrokenPx > maxUnbrokenPx) maxUnbrokenPx = m.longestUnbrokenPx
      if (m.hasBreak) anyBreak = true
    }

    cellTotals.sort((a, b) => a - b)
    const p75 = percentile(cellTotals, 0.75)
    const mean =
      cellTotals.length > 0 ? cellTotals.reduce((a, b) => a + b, 0) / cellTotals.length : 0

    // Blend P75 and max so one outlier row never hijacks a whole column into an empty canyon.
    const typicalPx = Math.min(
      maxCellPx,
      Math.max(p75 * 1.08, mean * 1.15, p75 * 0.65 + maxCellPx * 0.35),
    )

    // Reserve a cushion against proportional font variance so short cells never mis-wrap.
    const bodyNaturalPx = Math.ceil(maxLinePx + pad + 10)
    const naturalPx = Math.max(bodyNaturalPx, headerNaturalPx)
    const isShort = !isNumeric && maxCellPx <= 118 && (bodyNaturalPx <= 148 || !anyBreak)

    profiles.push({
      index: colIndex,
      isNumeric,
      explicitAlign,
      isShort,
      maxCellPx,
      maxLinePx,
      maxUnbrokenPx,
      anyBreak,
      typicalPx,
      headerNaturalPx,
      bodyNaturalPx,
      naturalPx,
      pad,
    })
  }

  return profiles
}

/**
 * Picks oversized prose/notes columns to demote into full-width sub-rows on crowded wide tables.
 * Small or comfortably fitting tables return an empty `demotedIndices` list and stay flat.
 */
export function pickSubrowColumns(
  table: HastNode | undefined,
  containerWidth: number,
  fontSizePx = 12.5,
): SubrowSplit {
  const { columns, rows } = tableSize(table)
  const all = Array.from({ length: columns }, (_, i) => i)
  if (columns < 4 || rows === 0 || containerWidth <= 0 || tableHasSpans(table)) {
    return { mainIndices: all, demotedIndices: [] }
  }

  const profiles = buildProfiles(table, all, fontSizePx)
  const sumNatural = profiles.reduce((sum, p) => sum + p.naturalPx, 0)
  if (sumNatural <= containerWidth + 16) {
    return { mainIndices: all, demotedIndices: [] }
  }

  const candidates = profiles
    .slice(1)
    .filter(
      (p) =>
        !p.isNumeric &&
        p.explicitAlign !== 'right' &&
        p.explicitAlign !== 'center' &&
        p.typicalPx >= 175 &&
        p.anyBreak,
    )
    .map((p) => ({
      profile: p,
      // Prefer trailing notes/remarks columns when multiple prose columns compete closely.
      score: p.typicalPx * (p.index === columns - 1 ? 1.15 : 1),
    }))
    .sort((a, b) => b.score - a.score)

  if (candidates.length === 0) {
    return { mainIndices: all, demotedIndices: [] }
  }

  const demoted = [candidates[0]!.profile.index]

  // Only demote a second heavy prose column if the remaining table is still strongly crowded
  // and at least 3 main columns stay aligned on the primary row.
  const remainingWidth = profiles
    .filter((p) => !demoted.includes(p.index))
    .reduce((sum, p) => sum + Math.min(p.naturalPx, 175), 0)

  if (
    candidates.length >= 2 &&
    columns - demoted.length >= 4 &&
    remainingWidth > containerWidth * 1.12 &&
    candidates[1]!.profile.typicalPx >= 210
  ) {
    demoted.push(candidates[1]!.profile.index)
  }

  demoted.sort((a, b) => a - b)
  const demotedSet = new Set(demoted)
  return {
    mainIndices: all.filter((i) => !demotedSet.has(i)),
    demotedIndices: demoted,
  }
}

export interface WeightedLayoutOptions {
  /** Subset of original column indices to lay out (defaults to all columns). */
  columnIndices?: readonly number[]
  /** Uses generous scrollable column widths instead of fitting inside containerWidth. */
  relaxed?: boolean
  /** Table body cell font size in CSS pixels (scales with Settings > Appearance text size). */
  fontSizePx?: number
  /** Stretches a naturally narrow main header to containerWidth when paired with full-width sub-rows. */
  stretchToContainer?: boolean
}

/**
 * Computes balanced column pixel widths using square-root weighted water-filling:
 * - Narrow tables hug their natural content width instead of stretching across empty space.
 * - Medium tables fill containerWidth with zero horizontal scroll and balanced wrap heights.
 * - Genuinely wide tables hold readable column floors and scroll smoothly.
 */
export function computeWeightedTableLayout(
  table: HastNode | undefined,
  containerWidth: number,
  options: WeightedLayoutOptions = {},
): WeightedTableLayout {
  const { relaxed = false, fontSizePx = 12.5, stretchToContainer = false } = options
  const totalColumns = tableSize(table).columns
  const indices = options.columnIndices ?? Array.from({ length: totalColumns }, (_, i) => i)
  if (indices.length === 0) {
    return { cols: [], tableWidthPx: 0, mode: 'fit-natural' }
  }

  const safeContainer = Math.max(240, Math.floor(containerWidth))
  const profiles = buildProfiles(table, indices, fontSizePx)

  const cols: (WeightedColumn & { weight: number })[] = profiles.map((p) => {
    const kind: ColumnKind = p.isNumeric ? 'numeric' : p.isShort ? 'short' : 'prose'
    let minPx: number
    let wrapHeader = false

    if (p.isNumeric) {
      minPx = Math.min(
        p.naturalPx,
        Math.max(p.bodyNaturalPx, Math.min(p.headerNaturalPx, 86 + p.pad)),
      )
      if (p.headerNaturalPx > minPx + 6) wrapHeader = true
    } else if (p.isShort) {
      minPx = Math.min(
        p.naturalPx,
        Math.max(p.bodyNaturalPx, Math.min(p.headerNaturalPx, 108 + p.pad)),
      )
      if (p.headerNaturalPx > minPx + 6) wrapHeader = true
    } else {
      const atomFloor = Math.min(p.maxUnbrokenPx, 152) + p.pad + 4
      const densityFloor =
        p.typicalPx > 260 ? 144 + p.pad : p.typicalPx > 170 ? 120 + p.pad : 98 + p.pad
      const desiredFloor = Math.max(
        atomFloor,
        densityFloor,
        Math.min(p.headerNaturalPx, 92 + p.pad),
      )
      minPx = Math.min(p.naturalPx, Math.round(desiredFloor))
    }

    // Square-root weighting yields roughly balanced line counts across prose columns of different lengths.
    const weight =
      kind === 'numeric' ? 0.08 : kind === 'short' ? 0.22 : Math.sqrt(Math.max(40, p.typicalPx))

    return {
      index: p.index,
      kind,
      isNumeric: p.isNumeric,
      wrapHeader,
      naturalPx: p.naturalPx,
      minPx,
      typicalPx: p.typicalPx,
      widthPx: minPx,
      weight,
    }
  })

  const sumNatural = cols.reduce((sum, c) => sum + c.naturalPx, 0)
  const sumMin = cols.reduce((sum, c) => sum + c.minPx, 0)

  let mode: TableLayoutMode
  let tableWidthPx: number

  if (!relaxed && sumNatural <= safeContainer) {
    for (const c of cols) c.widthPx = c.naturalPx
    tableWidthPx = sumNatural
    mode = 'fit-natural'
  } else if (!relaxed && sumMin <= safeContainer) {
    mode = 'balanced-fit'
    for (const c of cols) c.widthPx = c.minPx
    let rem = safeContainer - sumMin

    // Satisfy compact/numeric columns up to their natural single-line width first.
    const shortCols = cols.filter((c) => c.kind !== 'prose' && c.widthPx < c.naturalPx)
    const shortNeed = shortCols.reduce((sum, c) => sum + (c.naturalPx - c.widthPx), 0)
    if (shortNeed > 0 && rem > 0) {
      const ratio = Math.min(1, rem / shortNeed)
      for (const c of shortCols) {
        const add = Math.floor((c.naturalPx - c.widthPx) * ratio)
        c.widthPx += add
        rem -= add
      }
    }

    const softCap = Math.max(240, Math.round(safeContainer * (cols.length <= 3 ? 0.62 : 0.44)))
    const waterFill = (useSoftCap: boolean) => {
      for (let iter = 0; iter < cols.length + 2 && rem > 1; iter++) {
        const active = cols.filter((c) => {
          const cap = useSoftCap ? Math.min(c.naturalPx, Math.max(c.minPx, softCap)) : c.naturalPx
          return c.widthPx < cap - 0.5
        })
        if (active.length === 0) break
        const wSum = active.reduce((sum, c) => sum + c.weight, 0)
        if (wSum <= 0) break
        let distributed = 0
        for (const c of active) {
          const cap = useSoftCap ? Math.min(c.naturalPx, Math.max(c.minPx, softCap)) : c.naturalPx
          const add = Math.min(cap - c.widthPx, (rem * c.weight) / wSum)
          c.widthPx += add
          distributed += add
        }
        rem -= distributed
        if (distributed < 0.5) break
      }
    }

    waterFill(true)
    if (rem > 1) waterFill(false)

    let roundedSum = 0
    for (const c of cols) {
      c.widthPx = Math.floor(c.widthPx)
      roundedSum += c.widthPx
    }
    const diff = safeContainer - roundedSum
    const widestProse = [...cols].sort((a, b) => b.typicalPx - a.typicalPx)[0]
    if (widestProse && diff > 0) widestProse.widthPx += diff
    tableWidthPx = cols.reduce((sum, c) => sum + c.widthPx, 0)
  } else {
    mode = relaxed ? 'relaxed-scroll' : 'comfortable-scroll'
    for (const c of cols) {
      if (c.kind === 'numeric' || c.kind === 'short') {
        c.widthPx = Math.min(c.naturalPx, relaxed ? 220 : 165)
      } else {
        const maxC = relaxed ? 340 : 250
        const scaled = Math.round(
          c.minPx + Math.sqrt(Math.max(0, c.typicalPx - 80)) * (relaxed ? 8.5 : 5),
        )
        c.widthPx = Math.min(c.naturalPx, Math.max(c.minPx, Math.min(maxC, scaled)))
      }
    }
    tableWidthPx = cols.reduce((sum, c) => sum + c.widthPx, 0)
  }

  // When sub-rows span containerWidth underneath a narrower main header, stretch main columns
  // evenly to align edges cleanly.
  if (stretchToContainer && tableWidthPx < safeContainer) {
    const extra = safeContainer - tableWidthPx
    const proseTargets = cols.filter((c) => c.kind === 'prose')
    const targets = proseTargets.length > 0 ? proseTargets : cols
    const each = Math.floor(extra / targets.length)
    for (const c of targets) c.widthPx += each
    targets[targets.length - 1]!.widthPx += extra - each * targets.length
    tableWidthPx = safeContainer
  }

  return {
    cols: cols.map((col) => ({
      index: col.index,
      kind: col.kind,
      isNumeric: col.isNumeric,
      wrapHeader: col.wrapHeader,
      naturalPx: col.naturalPx,
      minPx: col.minPx,
      typicalPx: col.typicalPx,
      widthPx: col.widthPx,
    })),
    tableWidthPx,
    mode,
  }
}

interface TableCellLike {
  tagName?: string
  hasAttribute(name: string): boolean
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  toggleAttribute(name: string, force?: boolean): boolean
}

interface TableRowLike {
  hasAttribute?(name: string): boolean
  cells: ArrayLike<TableCellLike>
}

interface TableLike {
  rows: ArrayLike<TableRowLike>
}

/** Applies column kind, numeric alignment, and header-wrap attributes idempotently across cells. */
export function applyTableColumnMarks(table: TableLike, cols: readonly WeightedColumn[]): void {
  for (let r = 0; r < table.rows.length; r++) {
    const row = table.rows[r]!
    if (row.hasAttribute?.('data-subrow-detail')) continue
    const cells = row.cells
    for (let i = 0; i < cells.length; i++) {
      const col = cols[i]
      if (!col) continue
      const cell = cells[i]!
      const isHeader = cell.tagName ? cell.tagName.toUpperCase() === 'TH' : r === 0
      if (cell.hasAttribute('data-numeric') !== col.isNumeric) {
        cell.toggleAttribute('data-numeric', col.isNumeric)
      }
      if (cell.getAttribute('data-col-kind') !== col.kind) {
        cell.setAttribute('data-col-kind', col.kind)
      }
      const headerWrap = isHeader && col.wrapHeader
      if (cell.hasAttribute('data-header-wrap') !== headerWrap) {
        cell.toggleAttribute('data-header-wrap', headerWrap)
      }
    }
  }
}
