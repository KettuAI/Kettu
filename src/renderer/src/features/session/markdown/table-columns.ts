// 识别 Markdown 表格中需要右对齐的数值列，以及需要折行并按内容保底最小宽度的文本/代码列。

export type ProseColumnKind = 'compact' | 'wide'

/** 单列布局标记：用于为表头和正文单元格统一设置折行模式与内容感知最小宽度。 */
export interface TableColumnLayout {
  /** 正文折行档位；为 null 表示该列正文保持紧凑单行。 */
  prose: ProseColumnKind | null
  /** 内容感知最小宽度（单位 em，仅在 prose 非空时提供）。 */
  minWidthEm: number | null
  /** 正文保持单行但表头本身较长时，仅允许表头换行而不拉宽正文列。 */
  wrapHeader: boolean
}

interface HastNode {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

// 匹配计数、金额或度量值：可选正负号/近似号或货币符号、带分隔符数字、小数部分及短单位（%、ms、KB、× 等）。
const NUMBER = /^[+\-−±~≈]?\s?[$€£¥]?\d[\d,_\u2009 ]*(?:\.\d+)?\s?(?:%|[a-zA-Zµ]{1,3}|×)?$/

function textOf(node: HastNode): string {
  if (node.type === 'text') return node.value ?? ''
  if (node.tagName === 'br') return '\n'
  return (node.children ?? []).map(textOf).join('')
}

function elements(node: HastNode | undefined, tag: string): HastNode[] {
  return (node?.children ?? []).filter((child) => child.tagName === tag)
}

function alignOf(cell: HastNode): unknown {
  const props = cell.properties ?? {}
  if (props.align) return props.align
  const style = typeof props.style === 'string' ? props.style : ''
  return /text-align\s*:/.test(style) ? style : null
}

/** 统计表格的正文行数与最大列数。 */
export function tableSize(table: HastNode | undefined): { rows: number; columns: number } {
  const rows = elements(table, 'tbody').flatMap((body) => elements(body, 'tr'))
  const header = elements(table, 'thead').flatMap((head) => elements(head, 'tr'))[0]
  const columns = Math.max(
    elements(header, 'th').length,
    ...rows.map((row) => elements(row, 'td').length),
  )
  return { rows: rows.length, columns }
}

/**
 * 返回正文全为数值（忽略空单元格）的列下标，跳过 Markdown 已显式指定对齐方式的列。
 */
export function numericColumns(table: HastNode | undefined): number[] {
  const rows = elements(table, 'tbody').flatMap((body) => elements(body, 'tr'))
  const width = tableSize(table).columns
  const numeric: number[] = []
  for (let column = 0; column < width; column++) {
    const cells = rows.map((row) => elements(row, 'td')[column]).filter(Boolean)
    if (cells.some((cell) => alignOf(cell))) continue
    const values = cells.map((cell) => textOf(cell).trim()).filter((value) => value !== '')
    if (values.length > 0 && values.every((value) => NUMBER.test(value))) numeric.push(column)
  }
  return numeric
}

// 超过 PROSE_WIDTH 视觉宽度的可断行单元格进入折行模式（CJK 与全角标点按双宽计）；
// 超过 UNBROKEN_WRAP_WIDTH 的超长连续串（如长路径或 URL）同样允许折行，避免挤垮相邻列；
// 超过 WIDE_PROSE_WIDTH 的长段落或多行内代码列升级为 wide 档位。
const PROSE_WIDTH = 24
const UNBROKEN_WRAP_WIDTH = 36
const WIDE_PROSE_WIDTH = 52
const HEADER_WRAP_WIDTH = 18

// prose 列内容感知最小宽度的下限与封顶值（单位 em，相对表格单元格字号）。
const COMPACT_MIN_EM = 12
const WIDE_MIN_EM = 18
const MAX_PROSE_MIN_EM = 21

// 单个行内代码/文件芯片/链接因等宽字形、内边距或前置图标引入的额外视觉宽（以半角字符计）。
const INLINE_ATOM_OVERHEAD = 2.5
// 将逻辑段半角视觉宽换算为 border-box em 宽的系数及列右内边距余量（兼容 Windows 字体略宽特性）。
const EM_PER_VISUAL_UNIT = 0.62
const CELL_PADDING_EM = 1.6
// 逻辑段尾部分隔符（如 `/`、`；`）留在行尾时预留的视觉宽。
const SEGMENT_SEPARATOR_VISUAL = 1.5

const WIDE_CHARS =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/gu
const INLINE_ATOM_TAGS = new Set(['code', 'a'])
// 顶层文本中用于切分并列条目组的常见分隔符（不含普通英文句点或连字符，避免误切词内符号）。
const GROUP_SEPARATOR_RE = /\s*[/|;；、·]\s*/

type CellToken =
  | { kind: 'break' }
  | { kind: 'atom'; text: string; visual: number; wide: number }
  | { kind: 'text'; text: string }

function visualWidth(text: string): { width: number; wide: number } {
  const wide = text.match(WIDE_CHARS)?.length ?? 0
  return { width: text.length + wide, wide }
}

/** 将单元格 HAST 子树拍平为换行符、行内原子（code/a）与普通文本序列。 */
function tokenizeCell(node: HastNode, out: CellToken[]): void {
  if (node.type === 'text') {
    const raw = node.value ?? ''
    if (!raw) return
    const parts = raw.split(/\r?\n/)
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) out.push({ kind: 'break' })
      if (parts[i] !== '') out.push({ kind: 'text', text: parts[i]! })
    }
    return
  }
  if (node.tagName === 'br') {
    out.push({ kind: 'break' })
    return
  }
  if (node.tagName && INLINE_ATOM_TAGS.has(node.tagName)) {
    const text = textOf(node).trim()
    if (!text) return
    const { width, wide } = visualWidth(text)
    out.push({ kind: 'atom', text, visual: width + INLINE_ATOM_OVERHEAD, wide })
    return
  }
  for (const child of node.children ?? []) {
    tokenizeCell(child, out)
  }
}

/** 按换行 token 切分行，并去除每行首尾的空白字符，保留行中空格与行内原子。 */
function splitLines(tokens: readonly CellToken[]): CellToken[][] {
  const lines: CellToken[][] = []
  let current: CellToken[] = []
  const flush = () => {
    while (current.length > 0 && current[0]!.kind === 'text') {
      const trimmed = current[0]!.text.trimStart()
      if (trimmed === '') current.shift()
      else {
        current[0] = { kind: 'text', text: trimmed }
        break
      }
    }
    while (current.length > 0 && current[current.length - 1]!.kind === 'text') {
      const last = current[current.length - 1]!
      if (last.kind !== 'text') break
      const trimmed = last.text.trimEnd()
      if (trimmed === '') current.pop()
      else {
        current[current.length - 1] = { kind: 'text', text: trimmed }
        break
      }
    }
    if (current.length > 0) lines.push(current)
    current = []
  }
  for (const token of tokens) {
    if (token.kind === 'break') flush()
    else current.push(token)
  }
  flush()
  return lines
}

/** 提取普通文本中最长的非 CJK 连续词宽（CJK 字符可按字断行，不构成不可断宽）。 */
function maxAsciiWordWidth(text: string): number {
  let max = 0
  const chunks = text.replace(WIDE_CHARS, ' ').split(/\s+/)
  for (const chunk of chunks) {
    if (chunk.length > max) max = chunk.length
  }
  return max
}

/**
 * 估算单行内「适合单行完整呈现的最宽单元」视觉宽度：
 * - 取最宽不可断行内原子（如单个 hash、文件名 chip 或短代码片段）与普通词宽；
 * - 若该行包含 >= 2 个行内原子且存在顶层分隔符（如 `/`、`|`、`；`、`、`），
 *   按分隔符切分为并列逻辑段（如 `` `38224` B `e3f94494cdc80bef` ``），以最宽逻辑段作为目标单行宽。
 */
function desiredLineUnitVisual(line: readonly CellToken[]): number {
  let maxAtomic = 0
  let atomCount = 0
  for (const token of line) {
    if (token.kind === 'atom') {
      atomCount++
      if (/\s/.test(token.text)) {
        // 含空格的行内代码可在空格处折行，仅以其最长词宽作为不可断下限。
        const word = maxAsciiWordWidth(token.text)
        const atomUnit = word > 0 ? word + INLINE_ATOM_OVERHEAD : token.visual
        if (atomUnit > maxAtomic) maxAtomic = atomUnit
      } else if (token.visual > maxAtomic) {
        maxAtomic = token.visual
      }
    } else if (token.kind === 'text') {
      const word = maxAsciiWordWidth(token.text)
      if (word > maxAtomic) maxAtomic = word
    }
  }

  if (atomCount < 2) return maxAtomic

  // 沿顶层普通文本中的分隔符拆出并列逻辑段，避免多组 `数值 + hash` 或 `文件A/文件B` 被压碎成单片段竖条。
  const segments: { visual: number; atoms: number }[] = []
  let segVisual = 0
  let segAtoms = 0
  const pushSegment = () => {
    if (segVisual > 0) segments.push({ visual: segVisual, atoms: segAtoms })
    segVisual = 0
    segAtoms = 0
  }

  for (const token of line) {
    if (token.kind === 'atom') {
      segVisual += token.visual
      segAtoms++
    } else if (token.kind === 'text') {
      if (!GROUP_SEPARATOR_RE.test(token.text)) {
        segVisual += visualWidth(token.text).width
        continue
      }
      const parts = token.text.split(GROUP_SEPARATOR_RE)
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]!.trim()
        if (part !== '') segVisual += visualWidth(part).width
        if (i < parts.length - 1) pushSegment()
      }
    }
  }
  pushSegment()

  if (segments.length < 2) return maxAtomic

  let maxSegment = maxAtomic
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!
    if (seg.atoms === 0) continue
    // 非末段通常会将分隔符留在当前行尾（例如 `38224 B e3f94494cdc80bef /`）。
    const withSep = i < segments.length - 1 ? seg.visual + SEGMENT_SEPARATOR_VISUAL : seg.visual
    if (withSep > maxSegment) maxSegment = withSep
  }
  return maxSegment
}

interface CellAnalysis {
  kind: ProseColumnKind
  minWidthEm: number
}

function classifyCell(cell: HastNode | undefined): CellAnalysis | null {
  if (!cell) return null
  const tokens: CellToken[] = []
  tokenizeCell(cell, tokens)
  const lines = splitLines(tokens)
  if (lines.length === 0) return null

  let totalVisual = 0
  let maxLineVisual = 0
  let atomCount = 0
  let hasBreak = lines.length > 1
  let desiredUnit = 0

  for (const line of lines) {
    let lineVisual = 0
    for (const token of line) {
      if (token.kind === 'atom') {
        atomCount++
        lineVisual += token.visual
        if (token.wide > 0 || /\s/.test(token.text)) hasBreak = true
      } else if (token.kind === 'text') {
        const { width, wide } = visualWidth(token.text)
        lineVisual += width
        if (wide > 0 || /\s/.test(token.text)) hasBreak = true
      }
    }
    totalVisual += lineVisual
    if (lineVisual > maxLineVisual) maxLineVisual = lineVisual
    const unit = desiredLineUnitVisual(line)
    if (unit > desiredUnit) desiredUnit = unit
  }

  // 包含 2 个及以上行内代码/文件引用/链接时，即使元素间无空格（如 `` `a.dwg`/`b.dwg` ``）也视为可在元素间断行。
  if (atomCount >= 2) hasBreak = true

  const wraps = (totalVisual > PROSE_WIDTH && hasBreak) || maxLineVisual > UNBROKEN_WRAP_WIDTH
  if (!wraps) return null

  const kind: ProseColumnKind =
    totalVisual > WIDE_PROSE_WIDTH || maxLineVisual > WIDE_PROSE_WIDTH ? 'wide' : 'compact'
  const baseFloor = kind === 'wide' ? WIDE_MIN_EM : COMPACT_MIN_EM
  const contentMin = Math.ceil(desiredUnit * EM_PER_VISUAL_UNIT + CELL_PADDING_EM)
  const minWidthEm = Math.min(MAX_PROSE_MIN_EM, Math.max(baseFloor, contentMin))
  return { kind, minWidthEm }
}

/** 判断非 prose 列的表头自身是否过长且可断行，避免长表头硬撑宽紧凑数字/标签列。 */
function shouldWrapHeader(cell: HastNode | undefined): boolean {
  if (!cell) return false
  const tokens: CellToken[] = []
  tokenizeCell(cell, tokens)
  const lines = splitLines(tokens)
  if (lines.length === 0) return false

  let totalVisual = 0
  let atomCount = 0
  let hasBreak = lines.length > 1
  for (const line of lines) {
    for (const token of line) {
      if (token.kind === 'atom') {
        atomCount++
        totalVisual += token.visual
        if (token.wide > 0 || /\s/.test(token.text)) hasBreak = true
      } else if (token.kind === 'text') {
        const { width, wide } = visualWidth(token.text)
        totalVisual += width
        if (wide > 0 || /\s/.test(token.text)) hasBreak = true
      }
    }
  }
  if (atomCount >= 2) hasBreak = true
  return totalVisual > HEADER_WRAP_WIDTH && hasBreak
}

/**
 * 综合正文与表头内容计算各列布局：
 * - 正文触发折行时，返回 `compact` / `wide` 档位与内容感知最小宽度 `minWidthEm`；
 * - 正文保持单行但表头偏长时，标记 `wrapHeader: true` 仅允许表头换行。
 */
export function tableColumnLayouts(table: HastNode | undefined): Map<number, TableColumnLayout> {
  const headerRow = elements(table, 'thead').flatMap((head) => elements(head, 'tr'))[0]
  const headerCells = elements(headerRow, 'th')
  const rows = elements(table, 'tbody').flatMap((body) => elements(body, 'tr'))
  const width = tableSize(table).columns
  const layouts = new Map<number, TableColumnLayout>()

  for (let column = 0; column < width; column++) {
    let kind: ProseColumnKind | null = null
    let minWidthEm: number | null = null
    for (const row of rows) {
      const analysis = classifyCell(elements(row, 'td')[column])
      if (!analysis) continue
      if (analysis.kind === 'wide') kind = 'wide'
      else if (kind === null) kind = 'compact'
      if (minWidthEm === null || analysis.minWidthEm > minWidthEm) {
        minWidthEm = analysis.minWidthEm
      }
    }
    if (kind !== null) {
      const floor = kind === 'wide' ? WIDE_MIN_EM : COMPACT_MIN_EM
      layouts.set(column, {
        prose: kind,
        minWidthEm: Math.max(floor, minWidthEm ?? floor),
        wrapHeader: false,
      })
    } else if (shouldWrapHeader(headerCells[column])) {
      layouts.set(column, { prose: null, minWidthEm: null, wrapHeader: true })
    }
  }

  return layouts
}

/**
 * 返回需要折行的列及其档位：`compact` 适用于短语与中等路径，`wide` 适用于长段落、多行备注或长行内代码列。
 */
export function proseColumnKinds(table: HastNode | undefined): Map<number, ProseColumnKind> {
  const kinds = new Map<number, ProseColumnKind>()
  for (const [column, layout] of tableColumnLayouts(table)) {
    if (layout.prose !== null) kinds.set(column, layout.prose)
  }
  return kinds
}

/** 返回需要折行的列下标列表。 */
export function proseColumns(table: HastNode | undefined): number[] {
  return [...proseColumnKinds(table).keys()]
}

interface TableCellStyleLike {
  getPropertyValue?(name: string): string
  setProperty(name: string, value: string): void
  removeProperty(name: string): string
}

interface TableCellLike {
  tagName?: string
  style?: TableCellStyleLike
  hasAttribute(name: string): boolean
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  toggleAttribute(name: string, force?: boolean): boolean
}

interface TableLike {
  rows: ArrayLike<{ cells: ArrayLike<TableCellLike> }>
}

function normalizeLayout(
  entry: ProseColumnKind | TableColumnLayout | undefined,
): TableColumnLayout | null {
  if (!entry) return null
  if (typeof entry === 'string') {
    return { prose: entry, minWidthEm: null, wrapHeader: false }
  }
  return entry
}

/** 将数值对齐、prose 折行、内容感知最小宽度与长表头换行属性幂等地写入表格的所有单元格。 */
export function applyTableColumnMarks(
  table: TableLike,
  numeric: readonly number[],
  columns: ReadonlyMap<number, ProseColumnKind | TableColumnLayout>,
): void {
  const numericSet = new Set(numeric)
  for (let r = 0; r < table.rows.length; r++) {
    const cells = table.rows[r]!.cells
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i]!
      const isHeader = cell.tagName ? cell.tagName.toUpperCase() === 'TH' : r === 0
      const isNum = numericSet.has(i)
      if (cell.hasAttribute('data-numeric') !== isNum) cell.toggleAttribute('data-numeric', isNum)

      const layout = normalizeLayout(columns.get(i))
      const proseKind = layout?.prose ?? null
      if (proseKind !== null) {
        if (cell.getAttribute('data-prose') !== proseKind) {
          cell.setAttribute('data-prose', proseKind)
        }
      } else if (cell.hasAttribute('data-prose')) {
        cell.removeAttribute('data-prose')
      }

      const headerWrap = isHeader && proseKind === null && layout?.wrapHeader === true
      if (cell.hasAttribute('data-header-wrap') !== headerWrap) {
        cell.toggleAttribute('data-header-wrap', headerWrap)
      }

      if (cell.style) {
        const nextMin =
          proseKind !== null && layout?.minWidthEm !== null && layout?.minWidthEm !== undefined
            ? `${layout.minWidthEm}em`
            : ''
        const currentMin = cell.style.getPropertyValue?.('--table-col-min')?.trim()
        if (nextMin !== '') {
          if (currentMin !== nextMin) cell.style.setProperty('--table-col-min', nextMin)
        } else if (currentMin !== '') {
          cell.style.removeProperty('--table-col-min')
        }
      }
    }
  }
}
