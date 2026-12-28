// The grid a workbook shows in: Univer Sheets with its own toolbar, menus, formula bar and footer
// hidden, since the window draws Kettu's own. Loaded only when a sheet opens.

import {
  CellValueType,
  CommandType,
  createUniver,
  LocaleType,
  mergeLocales,
  numfmt,
  type FUniver,
  type IDisposable,
  type Univer,
} from '@univerjs/presets'
import {
  CopyCommand,
  CutCommand,
  type FRange,
  type FWorkbook,
  type FWorksheet,
} from '@univerjs/preset-sheets-core'
import {
  shownSheetIndex,
  cellName,
  chartData,
  parseCell,
  parseRange,
  rangeName,
  resolveCells,
  CHART_HEIGHT,
  CHART_WIDTH,
  DEFAULT_COLUMN_WIDTH,
  DEFAULT_ROW_HEIGHT,
  SHEET_BORDER_COLOR,
  SHEET_LIMITS,
  type CellAt,
  type CellRange,
  type CellValue,
  type SheetResults,
  type ChartData,
  type ChartType,
  type HiddenLines,
  type SheetChart,
  type Workbook,
} from '@shared/artifact-sheet'
import { typedNumber } from '@shared/cell-edit'
import {
  sameBookCell,
  type BookBox,
  type BookFormat,
  type BookSelection,
  type BookStats,
} from '@shared/artifact-runtime/workbook-sheet'
import { limitCells, overlongTyping, type Overlong } from './cell-limit'
import { copyOutside } from './copy'
import { deferLongCells } from './long-cell'
import {
  keptOfSheet,
  richText,
  sheetId,
  univerData,
  workbookOf,
  type KeptOfSheet,
} from './univer-data'

/** The most cells a selection's sum, average and count read. */
const STATS_CELLS = 20_000
/** Formats as the tools name them. */
const CURRENCY = '$#,##0.00'
const PERCENT = '0.0%'
const NUMBER = '#,##0.00'

export interface GridEvents {
  /** The selection or the view moved. */
  moved: () => void
  /** The user changed the workbook. */
  edited: () => void
  /** The user typed in a cell that is still open, or that cell closed. */
  typing: (open: boolean) => void
  /** A pointer let go over the cells, as a comment's pick takes it. */
  released: () => void
  /** The pointer came to rest on a cell, or left the cells. */
  hovered: (at: CellAt | null) => void
  /** A long cell's text is about to be laid out for an edit, which blocks the page, or was. */
  opening: (now: boolean) => void
  /** Text too long for a cell was typed or pasted; null once what is typed fits or is dropped. */
  overlong: (over: Overlong | null) => void
  /** The user copied or cut cells; false leaves them to the grid to write to the clipboard. */
  copied: (text: string, html: string) => boolean
}

/** A chart where it shows: its place in the page, in CSS pixels, and what it draws. */
export interface ShownChart {
  index: number
  chart: SheetChart
  box: { x: number; y: number; width: number; height: number }
  data: ChartData | null
}

type Api = FUniver

/**
 * The font the grid gives cells that name none: the interface face, as every name before the
 * Chinese ones, since the platform's font goes by another name on each system.
 */
function interfaceFace(): string {
  const names = getComputedStyle(document.body)
    .fontFamily.split(',')
    .map((name) => name.replace(/["']/g, '').trim())
  const chinese = names.indexOf('Platform Chinese')
  return names.slice(0, chinese > 0 ? chinese : 1).join(', ') || 'system-ui'
}

/**
 * Returns the 0-based sort column offset relative to `range.startColumn` for Univer's
 * `FRange.sort`, falling back to `0` (first column of the selection) when `activeCell` is absent
 * or lies outside `range`.
 */
export function sortColumnOffset(
  range: { startColumn: number; endColumn: number },
  activeCell?: { startColumn: number } | null,
): number {
  const column = activeCell?.startColumn
  if (column === undefined || column < range.startColumn || column > range.endColumn) return 0
  return column - range.startColumn
}

export class Grid {
  readonly face = interfaceFace()
  private book: FWorkbook | null = null
  /** What of the workbook the grid has no place for, and by its id of each sheet. */
  private kept: Pick<Workbook, 'title' | 'protection'> = {}
  private sheetsKept = new Map<string, KeptOfSheet>()
  private loading = 0
  private editable = false
  private longCells: IDisposable | null = null
  private limit: IDisposable | null = null
  /** Edit was left with too much typed in a cell: a read-only grid would drop it on closing. */
  private keptOpen = false
  private disposed = false
  private highlights: IDisposable[] = []
  /** Who redraws what lies over the grid when it scrolls, switches sheet or recalculates. */
  private readonly watchers = new Set<() => void>()
  /** Takes what the grid copies while a menu's command is answered. */
  private taking: ((text: string, html: string) => void) | null = null
  private readonly listeners: IDisposable[] = []

  private constructor(
    private readonly univer: Univer,
    private readonly api: Api,
    private readonly events: GridEvents,
  ) {}

  static async create(container: HTMLElement, dark: boolean, events: GridEvents): Promise<Grid> {
    const [core, sort, filter, coreEn, sortEn, filterEn] = await Promise.all([
      import('@univerjs/preset-sheets-core'),
      import('@univerjs/preset-sheets-sort'),
      import('@univerjs/preset-sheets-filter'),
      import('@univerjs/preset-sheets-core/locales/en-US'),
      import('@univerjs/preset-sheets-sort/locales/en-US'),
      import('@univerjs/preset-sheets-filter/locales/en-US'),
      import('@univerjs/preset-sheets-core/lib/index.css'),
      import('@univerjs/preset-sheets-sort/lib/index.css'),
      import('@univerjs/preset-sheets-filter/lib/index.css'),
    ])
    const { univer, univerAPI } = createUniver({
      locale: LocaleType.EN_US,
      locales: {
        [LocaleType.EN_US]: mergeLocales(coreEn.default, sortEn.default, filterEn.default),
      },
      darkMode: dark,
      presets: [
        core.UniverSheetsCorePreset({
          container,
          header: false,
          toolbar: false,
          footer: false,
          formulaBar: false,
          contextMenu: false,
          disableAutoFocus: true,
        }),
        sort.UniverSheetsSortPreset(),
        filter.UniverSheetsFilterPreset(),
      ],
    })
    const grid = new Grid(univer, univerAPI, events)
    grid.listen()
    const left = () => events.hovered(null)
    container.addEventListener('pointerleave', left)
    grid.listeners.push({ dispose: () => container.removeEventListener('pointerleave', left) })
    return grid
  }

  private listen(): void {
    const api = this.api
    const on = (event: string, fn: () => void) => {
      const name = (api.Event as unknown as Record<string, string>)[event]
      if (name) this.listeners.push(api.addEvent(name as never, fn as never))
    }
    on('Scroll', () => {
      this.events.moved()
      this.notify()
    })
    on('SelectionChanged', () => this.events.moved())
    on('ActiveSheetChanged', () => {
      this.events.moved()
      this.notify()
    })
    on('SheetEditChanging', () => {
      this.events.typing(true)
      this.events.overlong(overlongTyping(this.univer))
    })
    on('SheetEditEnded', () => {
      this.keptOpen = false
      this.events.typing(false)
      this.events.overlong(null)
    })
    on('CellPointerUp', () => this.events.released())
    const hover = (api.Event as unknown as Record<string, string>).CellHover
    if (hover) {
      this.listeners.push(
        api.addEvent(
          hover as never,
          ((params: { row: number; column: number }) =>
            this.events.hovered({ row: params.row, col: params.column })) as never,
        ),
      )
    }
    this.listeners.push(
      api.addEvent(api.Event.CommandExecuted, (command) => {
        if (this.loading > 0 || !this.book) return
        // The formula engine's results may change what charts draw.
        if (command.type === CommandType.MUTATION) this.notify()
        // Commands are what a person does; selections are operations and the formula engine's
        // results mutations.
        if (command.type !== CommandType.COMMAND) return
        this.events.edited()
      }),
    )
  }

  /** Enters what is typed in a cell that is still open, as Enter does. */
  async finishTyping(): Promise<void> {
    if (this.book?.isCellEditing()) await this.book.endEditingAsync(true)
  }

  /**
   * Copies or cuts the selected cells into the event of a menu's command; false when that is not
   * the grid's to do, as while a cell is open for typing.
   */
  copySelection(cut: boolean, into: DataTransfer): boolean {
    if (!this.book || this.book.isCellEditing()) return false
    let copied = false
    this.taking = (text, html) => {
      into.setData('text/plain', text)
      into.setData('text/html', html)
      copied = true
    }
    // The grid gets to its writing before this returns.
    void this.api.executeCommand(cut ? CutCommand.id : CopyCommand.id)
    this.taking = null
    return copied
  }

  /** Calls `fn` when what lies over the grid should be drawn again; returns the stop. */
  watch(fn: () => void): () => void {
    this.watchers.add(fn)
    return () => this.watchers.delete(fn)
  }

  private notify(): void {
    for (const fn of this.watchers) fn()
  }

  /** Shows `book`, at the sheet and selection given, in place of what was shown. */
  load(book: Workbook, sheet: number, keep: { selection: string | null } | null): void {
    this.loading++
    try {
      this.kept = { title: book.title, protection: book.protection }
      this.clearHighlights()
      // Disposing the facade leaves the unit, whose id the next workbook takes.
      if (this.book) this.api.disposeUnit(this.book.getId())
      this.book = this.api.createWorkbook(univerData(book, this.face)) as FWorkbook
      // The services it uses are there once the engine has made its first workbook.
      if (!this.longCells) {
        copyOutside(this.univer, (text, html) => {
          if (!this.taking) return this.events.copied(text, html)
          this.taking(text, html)
          return true
        })
      }
      this.longCells ??= deferLongCells(
        this.univer,
        () => this.editable,
        (now) => this.events.opening(now),
      )
      this.limit ??= limitCells(
        this.univer,
        () => this.keptOpen,
        (over) => this.events.overlong(over),
      )
      this.sheetsKept = new Map(book.sheets.map((s, i) => [sheetId(i), keptOfSheet(s)] as const))
      this.showSheet(sheet)
      if (keep?.selection) this.select(keep.selection, false)
      this.notify()
    } finally {
      // The engine settles what the load set off before edits count again.
      setTimeout(() => this.loading--, 0)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.book = null
    for (const listener of this.listeners) {
      try {
        listener.dispose()
      } catch {
        // Already torn down with the unit.
      }
    }
    this.listeners.length = 0
    this.longCells?.dispose()
    this.limit?.dispose()
    this.clearHighlights()
    this.univer.dispose()
  }

  setDark(dark: boolean): void {
    if (!this.disposed) this.api.toggleDarkMode(dark)
  }

  setEditable(editable: boolean): void {
    this.keptOpen = !editable && (this.keptOpen || overlongTyping(this.univer) !== null)
    this.editable = editable
    this.book?.setEditable(editable)
  }

  /** The workbook as the grid holds it now. */
  snapshot(): Workbook | null {
    return this.book ? workbookOf(this.book.save(), this.kept, this.face, this.sheetsKept) : null
  }

  sheetNames(): string[] {
    return this.book?.getSheets().map((sheet) => sheet.getSheetName()) ?? []
  }

  sheetIndex(): number {
    const active = this.book?.getActiveSheet()
    return active ? Math.max(0, this.sheetNames().indexOf(active.getSheetName())) : 0
  }

  private sheet(): FWorksheet | null {
    return this.book?.getActiveSheet() ?? null
  }

  /** Which sheets, from 0, have no tab. */
  hiddenSheets(): number[] {
    return (this.book?.getSheets() ?? []).flatMap((sheet, i) => (sheet.isSheetHidden() ? [i] : []))
  }

  /** Shows the sheet at `index`, or the nearest one that is not hidden. */
  showSheet(index: number): void {
    const sheets = this.book?.getSheets() ?? []
    const hidden = sheets.map((sheet) => ({ hidden: sheet.isSheetHidden() }))
    const target = sheets[shownSheetIndex(hidden, index)]
    if (target && target.getSheetId() !== this.sheet()?.getSheetId()) {
      this.book?.setActiveSheet(target)
      this.notify()
    }
  }

  /** Adds a sheet after the last, keeping the one shown; its index. */
  addSheet(): number {
    const book = this.book
    if (!book) return 0
    const shown = this.sheetIndex()
    const names = new Set(this.sheetNames().map((name) => name.toLowerCase()))
    let n = names.size + 1
    while (names.has(`sheet${n}`)) n++
    book.insertSheet(`Sheet${n}`)
    this.showSheet(shown)
    return this.sheetNames().length - 1
  }

  /** Which rows and columns the grid does not show, hidden by hand or by the filter. */
  private hiddenIn(sheet: FWorksheet): HiddenLines {
    const lines = sheet.getSheet()
    return {
      row: (row) => !lines.getRowVisible(row),
      column: (col) => !lines.getColVisible(col),
    }
  }

  /** The charts of the sheet shown and where each lies in the page, whether in view or not. */
  shownCharts(): ShownChart[] {
    const sheet = this.sheet()
    if (!sheet) return []
    const charts = this.sheetsKept.get(sheet.getSheetId())?.charts ?? []
    if (charts.length === 0) return []
    const hidden = this.hiddenIn(sheet)
    return charts.flatMap((chart, index) => {
      const at = parseCell(chart.at)
      if (!at) return []
      const rect = this.cellRect(sheet, at.row, at.col)
      if (!rect) return []
      const data = chartData(chart, (cell) => this.valueAt(sheet, cell), hidden)
      return [
        {
          index,
          chart,
          box: {
            x: rect.left,
            y: rect.top,
            width: chart.width ?? CHART_WIDTH,
            height: chart.height ?? CHART_HEIGHT,
          },
          data,
        },
      ]
    })
  }

  /** The A1 address of the visible cell containing iframe point `(x, y)`, or null if none. */
  cellAt(x: number, y: number): string | null {
    const sheet = this.sheet()
    if (!sheet) return null
    const scroll = this.scrollOf(sheet)
    const frozenRows = Math.max(0, sheet.getFrozenRows())
    const frozenCols = Math.max(0, sheet.getFrozenColumns())
    const maxRows = Math.min(SHEET_LIMITS.rows, Math.max(80, sheet.getMaxRows()))
    const maxCols = Math.min(SHEET_LIMITS.columns, Math.max(30, sheet.getMaxColumns()))
    const startRow = scroll?.sheetViewStartRow ?? 0
    const startCol = scroll?.sheetViewStartColumn ?? 0
    const rows: number[] = []
    for (let r = 0; r < Math.min(frozenRows, maxRows); r++) rows.push(r)
    for (let r = Math.max(frozenRows, startRow); r < Math.min(maxRows, startRow + 60); r++) {
      rows.push(r)
    }
    const cols: number[] = []
    for (let c = 0; c < Math.min(frozenCols, maxCols); c++) cols.push(c)
    for (let c = Math.max(frozenCols, startCol); c < Math.min(maxCols, startCol + 30); c++) {
      cols.push(c)
    }
    let hitRow = -1
    for (const r of rows) {
      const rect = this.cellRect(sheet, r, cols[0] ?? 0)
      if (!rect) continue
      if (y >= rect.top && y <= rect.bottom) {
        hitRow = r
        break
      }
      if (r >= frozenRows && rect.top > y) break
    }
    if (hitRow < 0) return null
    for (const c of cols) {
      const rect = this.cellRect(sheet, hitRow, c)
      if (!rect) continue
      if (x >= rect.left && x <= rect.right) return cellName({ row: hitRow, col: c })
      if (c >= frozenCols && rect.left > x) break
    }
    return null
  }

  /**
   * The frozen rows and columns of the sheet shown, and where their panes end in the page, as the
   * charts lying under them are cut there.
   */
  frozen(): { rows: number; columns: number; bottom: number; right: number } | null {
    const sheet = this.sheet()
    if (!sheet) return null
    const rows = sheet.getFrozenRows()
    const columns = sheet.getFrozenColumns()
    if (rows <= 0 && columns <= 0) return null
    const rowRect = rows > 0 ? this.cellRect(sheet, rows - 1, 0) : null
    const colRect = columns > 0 ? this.cellRect(sheet, 0, columns - 1) : null
    return {
      rows,
      columns,
      bottom: rowRect ? rowRect.bottom : -Infinity,
      right: colRect ? colRect.right : -Infinity,
    }
  }

  /**
   * The sheet's scroll; null before its view is drawn and after it is gone, when the grid's scroll
   * service, which belongs to the view, is not there to ask and nothing has scrolled.
   */
  private scrollOf(sheet: FWorksheet): {
    offsetX: number
    offsetY: number
    sheetViewStartRow: number
    sheetViewStartColumn: number
  } | null {
    try {
      return (
        sheet as unknown as {
          getScrollState(): {
            offsetX: number
            offsetY: number
            sheetViewStartRow: number
            sheetViewStartColumn: number
          } | null
        }
      ).getScrollState()
    } catch {
      return null
    }
  }

  /**
   * Where a cell lies in the page: the grid gives a cell's place before any scroll, so the scroll
   * of the pane it is in, past the frozen rows and columns, is taken off; null before the view is
   * ready or after it is torn down.
   */
  private cellRect(
    sheet: FWorksheet,
    row: number,
    col: number,
  ): { left: number; top: number; right: number; bottom: number } | null {
    const at = (r: number, c: number) => {
      try {
        return (sheet.getRange(r, c) as unknown as { getCellRect(): DOMRect }).getCellRect()
      } catch {
        return null
      }
    }
    const rect = at(row, col)
    if (!rect) return null
    const state = this.scrollOf(sheet)
    if (!state) return rect
    const origin = at(0, 0)
    if (!origin) return rect
    const startCol = col >= sheet.getFrozenColumns() ? at(0, state.sheetViewStartColumn) : null
    const startRow = row >= sheet.getFrozenRows() ? at(state.sheetViewStartRow, 0) : null
    const dx = startCol ? startCol.left - origin.left + state.offsetX : 0
    const dy = startRow ? startRow.top - origin.top + state.offsetY : 0
    return {
      left: rect.left - dx,
      top: rect.top - dy,
      right: rect.right - dx,
      bottom: rect.bottom - dy,
    }
  }

  private valueAt(sheet: FWorksheet, at: CellAt): string | number | boolean | null {
    const cell = sheet.getRange(at.row, at.col)
    const value = richText(cell.getCellData()) ?? cell.getValue()
    if (value === null || value === undefined) return null
    return typeof value === 'number' || typeof value === 'boolean' ? value : String(value)
  }

  /** Adds a chart of the selection to the sheet shown, beside it; false when none fits. */
  addChart(type: ChartType): boolean {
    const sheet = this.sheet()
    const range = this.book?.getActiveRange()?.getRange()
    if (!sheet || !range) return false
    const id = sheet.getSheetId()
    const charts = this.sheetsKept.get(id)?.charts ?? []
    if (charts.length >= SHEET_LIMITS.charts) return false
    let data: CellRange = {
      r1: range.startRow,
      c1: range.startColumn,
      r2: range.endRow,
      c2: range.endColumn,
    }
    // One cell picked charts the block of filled cells around it.
    if (data.r1 === data.r2 && data.c1 === data.c2) {
      const lastRow = sheet.getLastRow()
      const lastColumn = sheet.getLastColumn()
      if (lastRow < 1 || lastColumn < 1) return false
      data = { r1: 0, c1: 0, r2: lastRow, c2: lastColumn }
    }
    if (data.r1 === data.r2 || data.c1 === data.c2) return false
    // Beside the data, and below any chart already there, by the cells each roughly covers.
    const col = Math.min(data.c2 + 2, SHEET_LIMITS.columns - 1)
    const cover = (c: SheetChart) => {
      const at = parseCell(c.at) ?? { row: 0, col: 0 }
      return {
        r1: at.row,
        c1: at.col,
        r2: at.row + Math.ceil((c.height ?? CHART_HEIGHT) / DEFAULT_ROW_HEIGHT),
        c2: at.col + Math.ceil((c.width ?? CHART_WIDTH) / DEFAULT_COLUMN_WIDTH),
      }
    }
    let row = data.r1
    for (let tries = 0; tries <= charts.length; tries++) {
      const mine = cover({ type, data: '', at: cellName({ row, col }) })
      const hit = charts
        .map(cover)
        .find((c) => c.r1 <= mine.r2 && mine.r1 <= c.r2 && c.c1 <= mine.c2 && mine.c1 <= c.c2)
      if (!hit) break
      row = hit.r2 + 1
    }
    if (row >= SHEET_LIMITS.rows) return false
    const chart: SheetChart = { type, data: rangeName(data), at: cellName({ row, col }) }
    this.setCharts(id, [...charts, chart])
    this.notify()
    this.events.edited()
    return true
  }

  private setCharts(id: string, charts: SheetChart[]): void {
    this.sheetsKept.set(id, { ...this.sheetsKept.get(id), charts })
  }

  /** Takes a chart off the sheet shown. */
  removeChart(index: number): void {
    const id = this.sheet()?.getSheetId()
    const charts = id ? this.sheetsKept.get(id)?.charts : undefined
    if (!id || !charts?.[index]) return
    this.setCharts(
      id,
      charts.filter((_, i) => i !== index),
    )
    this.notify()
    this.events.edited()
  }

  /** Selects a range and brings it into view. */
  select(range: string, scroll = true): void {
    const sheet = this.sheet()
    const at = parseRange(range)
    if (!sheet || !at) return
    sheet.getRange(range).activate()
    if (scroll) {
      try {
        ;(sheet as unknown as { scrollToCell(r: number, c: number): void }).scrollToCell(
          at.r1,
          at.c1,
        )
      } catch {
        // The view's scroll controller is not registered before the first render.
      }
    }
  }

  selection(): BookSelection | null {
    const book = this.book
    const range = book?.getActiveRange()
    const cell = book?.getActiveCell() ?? null
    if (!book || !range) return null
    const area = range.getRange()
    const active = cell?.getRange() ?? area
    const name = rangeName({
      r1: area.startRow,
      c1: area.startColumn,
      r2: area.endRow,
      c2: area.endColumn,
    })
    const cellAddress = rangeName({
      r1: active.startRow,
      c1: active.startColumn,
      r2: active.startRow,
      c2: active.startColumn,
    })
    const input = this.held(cell ?? range)
    return { range: name, cell: cellAddress, input, stats: this.stats(range, area) }
  }

  private stats(
    range: FRange,
    area: { startRow: number; endRow: number; startColumn: number; endColumn: number },
  ): BookStats | null {
    const cells = (area.endRow - area.startRow + 1) * (area.endColumn - area.startColumn + 1)
    if (cells < 2 || cells > STATS_CELLS) return null
    let sum = 0
    let numbers = 0
    let count = 0
    for (const row of range.getValues()) {
      for (const value of row) {
        if (value === null || value === undefined || value === '') continue
        count++
        if (typeof value === 'number' && Number.isFinite(value)) {
          sum += value
          numbers++
        }
      }
    }
    return numbers === 0 ? null : { sum, average: sum / numbers, count }
  }

  /** The first cell's text as shown. */
  displayText(range: string): string {
    const at = parseCell(range.split(':')[0] ?? '')
    const sheet = this.sheet()
    if (!at || !sheet) return ''
    return String(sheet.getRange(at.row, at.col).getDisplayValue() ?? '')
  }

  /** What names a cell: its row's first cell and its column's top cell as shown, when not itself. */
  labelOf(at: CellAt): string {
    const sheet = this.sheet()
    if (!sheet) return ''
    const shown = (row: number, col: number) =>
      String(sheet.getRange(row, col).getDisplayValue() ?? '').trim()
    return [at.col > 0 ? shown(at.row, 0) : '', at.row > 0 ? shown(0, at.col) : '']
      .filter(Boolean)
      .join(', ')
  }

  /** A cell's text in `book` on the sheet named `name`, formatted as it shows; '' when empty. */
  shownIn(book: Workbook, name: string, at: CellAt): string {
    const sheet = book.sheets.find((s) => s.name.toLowerCase() === name.toLowerCase())
    const cell =
      sheet && resolveCells(book, sheet).find((c) => c.row === at.row && c.col === at.col)
    if (!cell) return ''
    const value = cell.value
    if (value === null) return cell.formula ?? ''
    if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
    if (typeof value === 'string') return value
    try {
      return numfmt.format(cell.style.format ?? 'General', value)
    } catch {
      return String(value)
    }
  }

  /** Where a range lies in the page, or null when it is out of view. */
  boxOf(range: string, container: HTMLElement): BookBox | null {
    const sheet = this.sheet()
    const at = parseRange(range)
    if (!sheet || !at) return null
    const first = this.cellRect(sheet, at.r1, at.c1)
    const last = this.cellRect(sheet, at.r2, at.c2)
    if (!first || !last) return null
    const frame = container.getBoundingClientRect()
    const box = {
      x: first.left,
      y: first.top,
      width: last.right - first.left,
      height: last.bottom - first.top,
    }
    const inside =
      box.x + box.width > frame.left &&
      box.x < frame.right &&
      box.y + box.height > frame.top &&
      box.y < frame.bottom
    return inside ? box : null
  }

  /** Tints the ranges whose cells changed, in place of the last ones. */
  mark(ranges: readonly string[], fill: string): void {
    this.clearHighlights()
    const sheet = this.sheet() as unknown as {
      getRange(range: string): FRange
      highlightRanges(
        ranges: FRange[],
        style: { fill: string; stroke: string; strokeWidth: number },
      ): IDisposable
    } | null
    if (!sheet || ranges.length === 0) return
    const found = ranges.filter((range) => parseRange(range)).map((range) => sheet.getRange(range))
    this.highlights.push(
      sheet.highlightRanges(found, { fill, stroke: 'transparent', strokeWidth: 0 }),
    )
  }

  private clearHighlights(): void {
    for (const highlight of this.highlights) {
      try {
        highlight.dispose()
      } catch {
        // The render unit is already gone when the viewer closes.
      }
    }
    this.highlights = []
  }

  /** What a cell holds as typed: its formula, else its value. */
  private held(cell: FRange): string {
    const raw = richText(cell.getCellData()) ?? cell.getValue()
    return cell.getFormula() || (raw === null || raw === undefined ? '' : String(raw))
  }

  /**
   * Types what the formula bar holds into the cell at `address`, or the active one: a formula when
   * it starts with `=`, and nothing when the cell holds it already. False when that cell is no
   * longer the one the bar showed, which is left as it is.
   */
  input(
    text: string,
    address: string | null,
    shown: { sheet: string | null; was: string | null },
  ): boolean {
    const cell = address ? this.sheet()?.getRange(address) : this.book?.getActiveCell()
    if (!cell) return false
    const held = this.held(cell)
    // One typed in place shows its lines without wrapping, which plain text does not.
    const settled = held.includes('\n') && richText(cell.getCellData()) === null
    const sheet = this.sheetNames()[this.sheetIndex()] ?? ''
    if (!sameBookCell(shown, { sheet, held })) return false
    if (held === text) return true
    const number = typedNumber(text)
    if (text.startsWith('=') && text.length > 1) {
      cell.setValue({ f: text, v: null, p: null, si: null })
    } else if (number !== null) cell.setValue(number)
    // The grid would read these as numbers or dates and drop the spaces, breaks and zeros.
    else if (text !== text.trim() || text.includes('\n') || Number.isFinite(Number(text || NaN))) {
      cell.setValue({ v: text, t: CellValueType.STRING, f: null, p: null, si: null })
      // A cell's first line break has it wrap, or it would show one line; later ones leave it be.
      if (text.includes('\n') && !settled) cell.setWrap(true)
    } else cell.setValue(text)
    return true
  }

  format(format: BookFormat, color: string | null): void {
    const range = this.book?.getActiveRange() as
      | (FRange & {
          setNumberFormat(pattern: string): FRange
          sort(spec: { column: number; ascending: boolean }): FRange
          createFilter(): unknown
          getFilter(): { remove(): void } | null
        })
      | null
    if (!range) return
    const api = this.api as unknown as {
      Enum: { BorderType: Record<string, never>; BorderStyleTypes: Record<string, never> }
    }
    const style = range.getCellStyle()
    switch (format) {
      case 'bold':
        range.setFontWeight(style?.bold ? 'normal' : 'bold')
        return
      case 'italic':
        range.setFontStyle(style?.italic ? 'normal' : 'italic')
        return
      case 'currency':
        range.setNumberFormat(CURRENCY)
        return
      case 'percent':
        range.setNumberFormat(PERCENT)
        return
      case 'number':
        range.setNumberFormat(NUMBER)
        return
      case 'plain':
        range.setNumberFormat('General')
        return
      case 'fill':
        if (color) range.setBackground(color)
        return
      case 'fill-none':
        range.setBackground(null as unknown as string)
        return
      case 'border-all':
      case 'border-outer':
      case 'border-bottom':
      case 'border-none': {
        const type = {
          'border-all': 'ALL',
          'border-outer': 'OUTSIDE',
          'border-bottom': 'BOTTOM',
          'border-none': 'NONE',
        }[format]
        range.setBorder(
          api.Enum.BorderType[type]!,
          api.Enum.BorderStyleTypes.THIN!,
          color ?? SHEET_BORDER_COLOR,
        )
        return
      }
      case 'merge':
        if (range.isMerged()) range.breakApart()
        else range.merge()
        return
      case 'unmerge':
        range.breakApart()
        return
      case 'filter':
        this.toggleFilter()
        return
      case 'chart-column':
      case 'chart-bar':
      case 'chart-line':
      case 'chart-area':
      case 'chart-pie':
        this.addChart(format.slice(6) as ChartType)
        return
      case 'sort-asc':
      case 'sort-desc': {
        const area = range.getRange()
        const cell = this.book?.getActiveCell()?.getRange()
        range.sort({
          column: sortColumnOffset(area, cell),
          ascending: format === 'sort-asc',
        })
        return
      }
    }
  }

  /** Turns the filter on over the selection, or off where the sheet has one. */
  toggleFilter(): void {
    const sheet = this.sheet() as unknown as { getFilter(): { remove(): void } | null } | null
    const range = this.book?.getActiveRange() as unknown as { createFilter(): unknown } | null
    const existing = sheet?.getFilter()
    if (existing) existing.remove()
    else range?.createFilter()
  }

  hasFilter(): boolean {
    const sheet = this.sheet() as unknown as { getFilter(): unknown } | null
    return !!sheet?.getFilter()
  }

  /**
   * Waits until the formula engine applied its results to what `load` showed, at most `ms`; a
   * workbook without formulas has nothing to wait for.
   */
  async settled(book: Workbook, ms: number): Promise<void> {
    const formulas = book.sheets.some((sheet) =>
      Object.values(sheet.cells).some((cell) =>
        typeof cell === 'string'
          ? cell.startsWith('=')
          : typeof cell === 'object' && cell !== null && cell.f !== undefined,
      ),
    )
    if (!formulas) return
    await this.api
      .getFormula()
      .onCalculationResultApplied(ms)
      .catch(() => {})
  }

  /** Each sheet's formula cells' results as the engine worked them out, by A1 address. */
  formulaResults(book: Workbook): SheetResults {
    return book.sheets.map((sheet, index) => {
      const fsheet = this.book?.getSheetBySheetId(sheetId(index)) ?? null
      const out: Record<string, CellValue> = {}
      if (!fsheet) return out
      for (const cell of resolveCells(book, sheet)) {
        if (cell.formula === null) continue
        out[cellName(cell)] = this.valueAt(fsheet, cell)
      }
      return out
    })
  }

  /** The text of the cells that show, on every sheet that does, for a print. */
  shownSheets(book: Workbook): {
    /** Its place among all of the workbook's sheets. */
    index: number
    name: string
    rows: { row: number; cells: { col: number; text: string }[] }[]
    charts: { chart: SheetChart; data: ChartData }[]
  }[] {
    return book.sheets.flatMap((sheet, index) => {
      if (sheet.hidden) return []
      const fsheet = this.book?.getSheetBySheetId(sheetId(index)) ?? null
      const hidden = fsheet ? this.hiddenIn(fsheet) : undefined
      const charts = fsheet
        ? (sheet.charts ?? []).flatMap((chart) => {
            const data = chartData(chart, (cell) => this.valueAt(fsheet, cell), hidden)
            return data ? [{ chart, data }] : []
          })
        : []
      const lastRow = fsheet?.getLastRow() ?? -1
      const lastColumn = fsheet?.getLastColumn() ?? -1
      if (!fsheet || lastRow < 0 || lastColumn < 0) {
        return [{ index, name: sheet.name, rows: [], charts }]
      }
      const values = fsheet.getRange(0, 0, lastRow + 1, lastColumn + 1).getDisplayValues()
      const rows = values.flatMap((cells, row) => {
        if (hidden?.row(row)) return []
        const shown = cells.flatMap((value, col) =>
          hidden?.column(col) ? [] : [{ col, text: String(value ?? '') }],
        )
        return [{ row, cells: shown }]
      })
      return [{ index, name: sheet.name, rows, charts }]
    })
  }
}
