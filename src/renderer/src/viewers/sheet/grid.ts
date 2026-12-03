// The grid a workbook shows in: Univer Sheets with its own toolbar, menus, formula bar and footer
// hidden, since the window draws Kettu's own. Loaded only when a sheet opens.

import {
  CommandType,
  createUniver,
  LocaleType,
  mergeLocales,
  type FUniver,
  type IDisposable,
  type Univer,
} from '@univerjs/presets'
import type { FRange, FWorkbook, FWorksheet } from '@univerjs/preset-sheets-core'
import {
  parseCell,
  parseRange,
  rangeName,
  SHEET_BORDER_COLOR,
  type CellRange,
  type Workbook,
} from '@shared/artifact-sheet'
import type {
  BookBox,
  BookFormat,
  BookSelection,
  BookStats,
} from '@shared/artifact-runtime/workbook-sheet'
import { sheetId, univerData, workbookOf } from './univer-data'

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
  /** A pointer let go over the cells, as a comment's pick takes it. */
  released: () => void
}

type Api = FUniver

/** The font the grid gives cells that name none: the interface face. */
function interfaceFace(): string {
  const family = getComputedStyle(document.body).fontFamily.split(',')[0] ?? ''
  return family.replace(/["']/g, '').trim() || 'Inter'
}

export class Grid {
  readonly face = interfaceFace()
  private book: FWorkbook | null = null
  private title: string | undefined
  private loading = 0
  private highlights: IDisposable[] = []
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
    return grid
  }

  private listen(): void {
    const api = this.api
    const on = (event: string, fn: () => void) => {
      const name = (api.Event as unknown as Record<string, string>)[event]
      if (name) this.listeners.push(api.addEvent(name as never, fn as never))
    }
    on('Scroll', () => this.events.moved())
    on('SelectionChanged', () => this.events.moved())
    on('ActiveSheetChanged', () => this.events.moved())
    on('CellPointerUp', () => this.events.released())
    this.listeners.push(
      api.addEvent(api.Event.CommandExecuted, (command) => {
        if (this.loading > 0 || !this.book) return
        // Commands are what a person does; selections are operations and the formula engine's
        // results mutations.
        if (command.type !== CommandType.COMMAND) return
        this.events.edited()
      }),
    )
  }

  /** Shows `book`, at the sheet and selection given, in place of what was shown. */
  load(book: Workbook, sheet: number, keep: { selection: string | null } | null): void {
    this.loading++
    try {
      this.title = book.title
      this.clearHighlights()
      this.book?.dispose()
      this.book = this.api.createWorkbook(univerData(book, this.face)) as FWorkbook
      this.showSheet(sheet)
      if (keep?.selection) this.select(keep.selection, false)
    } finally {
      // The engine settles what the load set off before edits count again.
      setTimeout(() => this.loading--, 0)
    }
  }

  dispose(): void {
    for (const listener of this.listeners) listener.dispose()
    this.clearHighlights()
    this.univer.dispose()
  }

  setDark(dark: boolean): void {
    this.api.toggleDarkMode(dark)
  }

  setEditable(editable: boolean): void {
    this.book?.setEditable(editable)
  }

  /** The workbook as the grid holds it now. */
  snapshot(): Workbook | null {
    return this.book ? workbookOf(this.book.save(), this.title, this.face) : null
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

  showSheet(index: number): void {
    const sheets = this.book?.getSheets() ?? []
    const target = sheets[Math.min(Math.max(0, index), sheets.length - 1)]
    if (target && target.getSheetId() !== this.sheet()?.getSheetId()) {
      this.book?.setActiveSheet(target)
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

  /** Selects a range and brings it into view. */
  select(range: string, scroll = true): void {
    const sheet = this.sheet()
    const at = parseRange(range)
    if (!sheet || !at) return
    sheet.getRange(range).activate()
    if (scroll)
      (sheet as unknown as { scrollToCell(r: number, c: number): void }).scrollToCell(at.r1, at.c1)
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
    const target = cell ?? range
    const formula = target.getFormula()
    const raw = target.getValue()
    const input = formula || (raw === null || raw === undefined ? '' : String(raw))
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

  /** Where a range lies in the page, or null when it is out of view. */
  boxOf(range: string, container: HTMLElement): BookBox | null {
    const sheet = this.sheet()
    const at = parseRange(range)
    if (!sheet || !at) return null
    const first = (
      sheet.getRange(at.r1, at.c1) as unknown as { getCellRect(): DOMRect }
    ).getCellRect()
    const last = (
      sheet.getRange(at.r2, at.c2) as unknown as { getCellRect(): DOMRect }
    ).getCellRect()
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
    for (const highlight of this.highlights) highlight.dispose()
    this.highlights = []
  }

  /** Types into the active cell what the formula bar holds, a formula when it starts with `=`. */
  input(text: string): void {
    const cell = this.book?.getActiveCell()
    if (!cell) return
    if (text.startsWith('=') && text.length > 1) cell.setFormula(text)
    else if (text !== '' && Number.isFinite(Number(text)) && /^\s*[+-]?[\d.]/.test(text))
      cell.setValue(Number(text))
    else cell.setValue(text)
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
      case 'sort-asc':
      case 'sort-desc': {
        const cell = this.book?.getActiveCell()?.getRange()
        range.sort({
          column: cell?.startColumn ?? range.getColumn(),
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

  /** Every sheet's shown text by cell, for a print; `used` the cells with content. */
  shownSheets(book: Workbook): { name: string; rows: string[][]; range: CellRange | null }[] {
    return book.sheets.map((sheet, index) => {
      const fsheet = this.book?.getSheetBySheetId(sheetId(index)) ?? null
      const lastRow = fsheet?.getLastRow() ?? -1
      const lastColumn = fsheet?.getLastColumn() ?? -1
      if (!fsheet || lastRow < 0 || lastColumn < 0)
        return { name: sheet.name, rows: [], range: null }
      const values = fsheet.getRange(0, 0, lastRow + 1, lastColumn + 1).getDisplayValues()
      return {
        name: sheet.name,
        rows: values.map((row) => row.map((value) => String(value ?? ''))),
        range: { r1: 0, c1: 0, r2: lastRow, c2: lastColumn },
      }
    })
  }
}
