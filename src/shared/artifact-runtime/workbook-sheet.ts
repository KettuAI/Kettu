// What the sheet viewer and the window that holds it say to each other while a workbook shows in
// the artifact viewer. The window draws the formula bar, the sheet tabs, the tools and every card,
// and drives the viewer with one state: which sheet, in which mode, the cells to select, tint and
// find. It hands it what is typed in the formula bar and the formats the tools apply. The viewer
// draws the grid and reports the selection, where the cells asked for lie, a cell picked to comment
// on and how an edit is saving. What it reports is the page's, untrusted: only the shapes below
// pass, each field capped, and it is only ever data.

import { RUNTIME_VERSION } from '../artifact-capabilities'
import { isKeptLength, KEPT_WHOLE_CHARS } from '../artifact-kept'
import { isSheetName, parseRange, SHEET_LIMITS } from '../artifact-sheet'

/** The most ranges the window asks the viewer to find or tint, and a layout reports. */
export const BOOK_TRACKED = 100
/** The most characters of a cell's text a report carries. */
export const BOOK_TEXT_CHARS = 120
/**
 * The most characters the formula bar hands or a selection reports of a cell's input: all a cell
 * holds, since a report left out would have the bar go on showing the cell before it.
 */
export const BOOK_INPUT_CHARS = SHEET_LIMITS.text
/** The characters a selection reports of an input too long to report whole. */
export const BOOK_START_CHARS = 2_000
/** The most characters of each side of a kept workbook diff span. */
export const BOOK_KEPT_CHARS = 16_000

const MAX_OFFSET = 64 * 1024 * 1024
const MAX_PX = 100_000
const KEY = /^[A-Za-z0-9_-]{1,64}$/
const KEPT_HASH = /^[0-9a-f]{16}$/

/** Where a range lies in the frame's viewport, in CSS pixels. */
export interface BookBox {
  x: number
  y: number
  width: number
  height: number
}

/** A range the window asks for; `key` names it back. */
export interface BookTrack {
  key: string
  range: string
}

export interface BookPlace {
  key: string
  /** Null when the range is scrolled out of view. */
  box: BookBox | null
}

/** Sum, average and count of a selection's numbers; null when it holds none or one cell. */
export interface BookStats {
  sum: number
  average: number
  count: number
}

/** The selection: its range, the active cell and what that cell holds as typed. */
export interface BookSelection {
  range: string
  cell: string
  input: string
  /** Set when `input` is only the start of what the cell holds, so it must not be written back. */
  cut?: true
  stats: BookStats | null
}

export type BookSaveState = 'editing' | 'saving' | 'saved' | 'failed' | 'conflict' | 'refused'

/**
 * A workbook edit span that has not finished saving yet, for the window to keep across unmounts
 * and restore if a background flush failed or could not complete.
 */
export interface BookKept {
  /** The base version the diff span applies to. */
  version: number
  /** Character offset in canonical workbook JSON where the changed span starts. */
  at: number
  was: string
  now: string
  /** How many characters `now` replaces, in a long edit, whose `was` is left empty. */
  cut?: number
  /** 16-hex-char fingerprint of the full target workbook text, used to detect landed flushes. */
  hash: string
  /** True when kept as a safety net for an unmount flush that should auto-save if still pending. */
  autoSave?: boolean
}

export const BOOK_FORMATS = [
  'bold',
  'italic',
  'currency',
  'percent',
  'number',
  'plain',
  'fill',
  'fill-none',
  'border-all',
  'border-outer',
  'border-bottom',
  'border-none',
  'merge',
  'unmerge',
  'sort-asc',
  'sort-desc',
  'filter',
  'chart-column',
  'chart-bar',
  'chart-line',
  'chart-area',
  'chart-pie',
] as const
export type BookFormat = (typeof BOOK_FORMATS)[number]

export type BookReport =
  /** The sheets the viewer holds, the one shown, its selection, and where tracked ranges lie. */
  | {
      t: 'layout'
      version: number
      sheets: string[]
      /** Which of them, from 0, are hidden and get no tab; older viewers leave it out. */
      hidden?: number[]
      sheet: number
      selection: BookSelection | null
      places: BookPlace[]
    }
  /** Cells clicked in comment mode: their sheet, range, the first cell's text and where they lie. */
  | { t: 'pick'; sheet: number; range: string; text: string; box: BookBox }
  | {
      t: 'save'
      state: BookSaveState
      version: number | null
      undo: boolean
      /**
       * What changed and has not saved yet, for the window to keep across unmounts; null once
       * nothing waits. Older viewers leave it out.
       */
      kept?: BookKept | null
    }
  /** An edit not saved yet that is too long for a save report, numbered in the order made. */
  | { t: 'kept'; seq: number; kept: BookKept }
  /**
   * The pointer resting on a changed cell: the cell, where it lies, what names it (its row's and
   * column's labels) and its text as shown before and now; `cell` null once it leaves.
   */
  | {
      t: 'hover'
      cell: string
      box: BookBox
      label: string
      before: string
      after: string
    }
  | { t: 'hover'; cell: null }
  /** The cell the formula bar typed into no longer holds what the bar showed: nothing is written. */
  | { t: 'unwritten'; cell: string }
  /**
   * Cells the user copied or cut, for the window to put on the clipboard: tabbed text and an HTML
   * table, `html` null when both are too long together and `text` null when it is by itself.
   */
  | { t: 'copy'; text: string | null; html: string | null }
  /** Result of hit-testing a viewport point inside the grid when dropping a dragged comment pin. */
  | { t: 'hit'; seq: number; sheet: number; cell: string | null }

/** How the window wants the workbook shown. */
export interface BookState {
  /** The window, as it names itself to the host; older windows leave it out. */
  client?: string
  /** The sheet to show, from 0. */
  sheet: number
  mode: 'view' | 'comment' | 'edit'
  /** The version to show, read through the content capability when it is not the one loaded. */
  version: number
  /** Ranges on the shown sheet to find. */
  track: BookTrack[]
  /** Ranges on the shown sheet whose cells changed, tinted. */
  marks: string[]
  /** A range to select and bring into view once per `seq`, as a landing or the pill asks. */
  select: { range: string; seq: number } | null
  /** The version the tinted cells are compared with when one is hovered; null for none. */
  before?: number | null
  /** What an earlier frame edited and has not confirmed saved yet, to verify or restore. */
  kept?: BookKept | null
  /** The window writes the clipboard for the viewer; older windows leave it out. */
  copies?: true
}

export type BookDrive =
  | { v: typeof RUNTIME_VERSION; kind: 'select-book'; channel: string; state: BookState }
  | { v: typeof RUNTIME_VERSION; kind: 'select-book-do'; do: 'undo' | 'retry' | 'add-sheet' }
  /**
   * What the formula bar typed into `cell`, a formula when it starts with `=`. The bar hands it
   * over as it loses the focus too, when a click has already made another cell the active one.
   * `sheet` and `was` are the sheet and the text the bar showed, checked before it is written.
   */
  | {
      v: typeof RUNTIME_VERSION
      kind: 'select-book-input'
      text: string
      cell: string
      sheet: string
      was: string
    }
  /** A format the tools apply to the selection; `color` for a fill. */
  | { v: typeof RUNTIME_VERSION; kind: 'select-book-format'; format: BookFormat; color?: string }
  /** Hit-tests `(x, y)` inside the grid iframe to resolve the cell under a dropped comment pin. */
  | { v: typeof RUNTIME_VERSION; kind: 'select-book-hit'; seq: number; x: number; y: number }

/** The event the sheet viewer dispatches on its window for the page script to report. */
export const BOOK_REPORT_EVENT = 'kettu:book-report'

type Fields = Record<string, unknown>

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function px(value: unknown, signed = false): number | null {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value <= MAX_PX &&
    value >= (signed ? -MAX_PX : 0)
    ? Math.round(value * 100) / 100
    : null
}

function box(value: unknown): BookBox | null {
  if (!isRecord(value)) return null
  const x = px(value.x, true)
  const y = px(value.y, true)
  const width = px(value.width)
  const height = px(value.height)
  return x === null || y === null || width === null || height === null
    ? null
    : { x, y, width, height }
}

/** A range as `B4` or `B4:D6`, within a sheet's limits; null for anything else. */
export function bookRange(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    !/^[A-Z]{1,3}[0-9]{1,7}(?::[A-Z]{1,3}[0-9]{1,7})?$/.test(value)
  ) {
    return null
  }
  const range = parseRange(value)
  return range && range.r2 < SHEET_LIMITS.rows && range.c2 < SHEET_LIMITS.columns ? value : null
}

function sheetIndex(value: unknown): number | null {
  return Number.isSafeInteger(value) &&
    (value as number) >= 0 &&
    (value as number) < SHEET_LIMITS.sheets
    ? (value as number)
    : null
}

/** Text from the page on one line, capped; null when it is not text. */
function line(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  // eslint-disable-next-line no-control-regex
  const text = value.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim()
  return Array.from(text).slice(0, max).join('')
}

function stats(value: unknown): BookStats | null | undefined {
  if (value === null) return null
  if (!isRecord(value)) return undefined
  const { sum, average, count } = value
  if (
    typeof sum !== 'number' ||
    typeof average !== 'number' ||
    !Number.isFinite(sum) ||
    !Number.isFinite(average) ||
    !Number.isSafeInteger(count) ||
    (count as number) < 0
  ) {
    return undefined
  }
  return { sum, average, count: count as number }
}

function selection(value: unknown): BookSelection | null | undefined {
  if (value === null) return null
  if (!isRecord(value)) return undefined
  const range = bookRange(value.range)
  const cell = bookRange(value.cell)
  const counted = stats(value.stats)
  if (!range || !cell || cell.includes(':') || counted === undefined) return undefined
  if (typeof value.input !== 'string') return undefined
  // Never turned down for its length, or the bar would go on showing the cell before it.
  const cut = value.cut === true || value.input.length > BOOK_INPUT_CHARS
  const input = cut ? inputStart(value.input) : value.input
  return { range, cell, input, ...(cut && { cut }), stats: counted }
}

/** The start of a long input, never ending in half a character. */
function inputStart(input: string): string {
  return input.slice(0, BOOK_START_CHARS).replace(/[\ud800-\udbff]$/, '')
}

/** A layout within `maxBytes`, `bytes` telling a report's size: a long input is cut to its start. */
export function fitBookLayout(
  layout: Extract<BookReport, { t: 'layout' }>,
  maxBytes: number,
  bytes: (report: BookReport) => number,
): BookReport {
  const { selection: picked } = layout
  if (!picked || (picked.input.length <= BOOK_INPUT_CHARS && bytes(layout) <= maxBytes)) {
    return layout
  }
  return { ...layout, selection: { ...picked, input: inputStart(picked.input), cut: true } }
}

/** Whether a cell still is the one the formula bar showed; an older window does not say. */
export function sameBookCell(
  shown: { sheet: string | null; was: string | null },
  now: { sheet: string; held: string },
): boolean {
  return (
    (shown.sheet === null || shown.sheet === now.sheet) &&
    (shown.was === null || shown.was === now.held)
  )
}

const SAVE_STATES: readonly BookSaveState[] = [
  'editing',
  'saving',
  'saved',
  'failed',
  'conflict',
  'refused',
]

/**
 * What the sheet viewer says changed in the workbook, or null when malformed or too large; `long`
 * takes one of any length a workbook may have.
 */
export function parseBookKept(value: unknown, long = false): BookKept | null {
  if (!isRecord(value)) return null
  const { version, at, was, now, hash, autoSave, cut } = value
  if (!Number.isSafeInteger(version) || (version as number) < 1) return null
  if (!Number.isSafeInteger(at) || (at as number) < 0 || (at as number) > MAX_OFFSET) return null
  if (typeof was !== 'string' || typeof now !== 'string') return null
  if (was.length > BOOK_KEPT_CHARS) return null
  if (now.length > (long ? KEPT_WHOLE_CHARS : BOOK_KEPT_CHARS)) return null
  if (cut !== undefined && (!long || was !== '' || !isKeptLength(cut))) return null
  if (typeof hash !== 'string' || !KEPT_HASH.test(hash)) return null
  if (autoSave !== undefined && typeof autoSave !== 'boolean') return null
  return {
    version: version as number,
    at: at as number,
    was,
    now,
    ...(cut !== undefined && { cut }),
    hash,
    ...(autoSave !== undefined && { autoSave }),
  }
}

/** A report of the sheet viewer's, or null for anything else. */
export function parseBookReport(value: unknown): BookReport | null {
  if (!isRecord(value)) return null
  switch (value.t) {
    case 'layout': {
      const version = value.version
      const shown = sheetIndex(value.sheet)
      if (!Number.isSafeInteger(version) || (version as number) < 1 || shown === null) return null
      if (
        !Array.isArray(value.sheets) ||
        value.sheets.length === 0 ||
        value.sheets.length > SHEET_LIMITS.sheets ||
        !value.sheets.every((name) => typeof name === 'string' && isSheetName(name))
      ) {
        return null
      }
      const hidden = value.hidden ?? []
      if (!Array.isArray(hidden) || !hidden.every((n) => sheetIndex(n) !== null)) return null
      const picked = selection(value.selection)
      if (picked === undefined) return null
      if (!Array.isArray(value.places) || value.places.length > BOOK_TRACKED) return null
      const places: BookPlace[] = []
      for (const item of value.places) {
        if (!isRecord(item) || typeof item.key !== 'string' || !KEY.test(item.key)) return null
        const where = item.box === null ? null : box(item.box)
        if (where === null && item.box !== null) return null
        places.push({ key: item.key, box: where })
      }
      return {
        t: 'layout',
        version: version as number,
        sheets: value.sheets as string[],
        ...(hidden.length > 0 && { hidden: hidden as number[] }),
        sheet: shown,
        selection: picked,
        places,
      }
    }
    case 'pick': {
      const shown = sheetIndex(value.sheet)
      const range = bookRange(value.range)
      const text = line(value.text, BOOK_TEXT_CHARS)
      const where = box(value.box)
      if (shown === null || !range || text === null || !where) return null
      return { t: 'pick', sheet: shown, range, text, box: where }
    }
    case 'save': {
      const state = SAVE_STATES.find((s) => s === value.state)
      const version = value.version
      if (!state || typeof value.undo !== 'boolean') return null
      if (version !== null && (!Number.isSafeInteger(version) || (version as number) < 1)) {
        return null
      }
      const save = {
        t: 'save',
        state,
        version: version as number | null,
        undo: value.undo,
      } as const
      if (value.kept === undefined) return save
      return { ...save, kept: value.kept === null ? null : parseBookKept(value.kept) }
    }
    case 'kept': {
      const kept = parseBookKept(value.kept, true)
      return kept && isKeptLength(value.seq) ? { t: 'kept', seq: value.seq, kept } : null
    }
    case 'hover': {
      if (value.cell === null) return { t: 'hover', cell: null }
      const cell = bookRange(value.cell)
      const where = box(value.box)
      const label = line(value.label, BOOK_TEXT_CHARS)
      const before = line(value.before, BOOK_TEXT_CHARS)
      const after = line(value.after, BOOK_TEXT_CHARS)
      if (!cell || cell.includes(':') || !where || label === null || before === null) return null
      if (after === null) return null
      return { t: 'hover', cell, box: where, label, before, after }
    }
    case 'unwritten': {
      const cell = bookRange(value.cell)
      return cell && !cell.includes(':') ? { t: 'unwritten', cell } : null
    }
    case 'copy': {
      const { text, html } = value
      if (text !== null && typeof text !== 'string') return null
      if (html !== null && (typeof html !== 'string' || text === null)) return null
      return { t: 'copy', text, html }
    }
    case 'hit': {
      const shown = sheetIndex(value.sheet)
      const seq = value.seq
      if (shown === null || !Number.isSafeInteger(seq) || (seq as number) < 1) return null
      if (value.cell === null) return { t: 'hit', seq: seq as number, sheet: shown, cell: null }
      const cell = bookRange(value.cell)
      return cell && !cell.includes(':')
        ? { t: 'hit', seq: seq as number, sheet: shown, cell }
        : null
    }
    default:
      return null
  }
}

/** A key the window names a tracked range by: letters, digits, `-` and `_`. */
export function isBookKey(value: string): boolean {
  return KEY.test(value)
}
