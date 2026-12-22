// A page: the view kind a plugin puts together from blocks. The script gives a tree of them, the
// host checks each one, and a window draws them with Kettu's own parts. A block that does not fit
// is left out of the page and named in the plugin's log, so one mistake never costs the page.

import type {
  PluginFormField,
  PluginFormValues,
  PluginListGroup,
  PluginProgress,
  PluginViewAction,
  PluginViewBadge,
  PluginViewIcon,
  PluginViewRow,
  PluginViewTone,
} from './plugin-views'

export const PLUGIN_PAGE_BLOCKS = [
  'heading',
  'text',
  'stats',
  'progress',
  'chart',
  'table',
  'list',
  'fields',
  'image',
  'code',
  'notice',
  'tabs',
  'columns',
  'form',
  'buttons',
  'disclosure',
  'divider',
  'empty',
] as const
export type PluginPageBlockType = (typeof PLUGIN_PAGE_BLOCKS)[number]

/** Names a block, so what is open, sorted or typed in it stays when the page is read again. */
export const PLUGIN_BLOCK_ID = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/

/**
 * What a page may hold. They keep a page from freezing the window that draws it, so they are far
 * past what anyone reads. Texts over their limit are cut and rows past theirs are dropped, which
 * the page says; anything else over a limit costs the block that has it.
 */
export const PLUGIN_PAGE_LIMITS = {
  /** Blocks of the page, those inside others included. */
  blocks: 300,
  /** How deep blocks may stand in tabs, columns and disclosures. */
  depth: 5,
  heading: 200,
  description: 500,
  text: 20_000,
  /** Characters of every text block of a page. */
  pageText: 200_000,
  stats: 12,
  label: 80,
  value: 500,
  unit: 12,
  note: 200,
  chartSeries: 6,
  /** Points of one series, or bars of a bar chart. */
  chartPoints: 400,
  /** Slices of a donut; the smallest past five are drawn as one. */
  chartSlices: 50,
  charts: 40,
  chartLabel: 60,
  tableColumns: 16,
  tableRows: 1_000,
  listRows: 1_000,
  /** Rows of every table and list of a page. */
  pageRows: 5_000,
  /** The highest page of a table the script can be asked for. */
  tablePage: 1_000_000,
  images: 24,
  alt: 300,
  imagePath: 300,
  code: 50_000,
  /** Characters of every code block of a page. */
  pageCode: 200_000,
  /** Fields of every form of a page. */
  pageFields: 300,
  codeLanguage: 40,
  tabs: 8,
  tabLabel: 40,
  columns: 4,
  columnWidth: 4,
  noticeText: 1_000,
} as const

/**
 * How a number is written, in the user's language: `percent` of a share, 0.42 being 42 %, `bytes`,
 * `duration` in milliseconds, `currency` with its code as the unit, and a time in milliseconds as
 * a `date`, a `time`, both, or how long `ago` it was.
 */
export const PLUGIN_VALUE_FORMATS = [
  'number',
  'compact',
  'percent',
  'bytes',
  'duration',
  'currency',
  'date',
  'time',
  'dateTime',
  'ago',
] as const
export type PluginValueFormat = (typeof PLUGIN_VALUE_FORMATS)[number]

/** A text is shown as it is and a number in the user's language, as `format` says. */
export type PluginValue = string | number

export interface PluginValueStyle {
  format?: PluginValueFormat
  /** Follows a number, such as `ms`; the currency's code with `format: 'currency'`. */
  unit?: string
}

interface BlockCommon {
  id?: string
}

export interface PluginHeadingBlock extends BlockCommon {
  type: 'heading'
  text: string
  /** 1 names the page, 2 a part of it, 3 a part of that. */
  level: 1 | 2 | 3
  description?: string
  icon?: PluginViewIcon
  badges?: PluginViewBadge[]
}

export interface PluginTextBlock extends BlockCommon {
  type: 'text'
  /** Markdown without HTML and pictures. */
  text: string
  muted?: true
}

export interface PluginStat extends PluginValueStyle {
  label: string
  value: PluginValue
  icon?: PluginViewIcon
  note?: string
  /** How it changed, such as "+12 %". */
  change?: PluginViewBadge
  progress?: PluginProgress
}

export interface PluginStatsBlock extends BlockCommon {
  type: 'stats'
  items: PluginStat[]
}

/** Either how much is done of a total, or a time that runs on in the window by itself. */
export interface PluginProgressBlock extends BlockCommon {
  type: 'progress'
  label?: string
  note?: string
  tone?: PluginViewTone
  done?: number
  total?: number
  since?: number
  until?: number
}

export const PLUGIN_CHARTS = ['line', 'area', 'bar', 'stacked-bar', 'donut'] as const
export type PluginChart = (typeof PLUGIN_CHARTS)[number]
export const PLUGIN_CHART_SIZES = ['small', 'medium', 'large'] as const

export interface PluginChartSeries {
  name: string
  /** One for each label or time; null where nothing is known. */
  values: (number | null)[]
}

export interface PluginChartBlock extends BlockCommon, PluginValueStyle {
  type: 'chart'
  chart: PluginChart
  title?: string
  description?: string
  size: (typeof PLUGIN_CHART_SIZES)[number]
  /** What each point is named, or when it was, in milliseconds. One of the two is given. */
  labels?: string[]
  times?: number[]
  series: PluginChartSeries[]
}

export interface PluginTableColumn extends PluginValueStyle {
  key: string
  label: string
  align?: 'start' | 'end'
  sortable?: true
  mono?: true
}

export interface PluginTableCell {
  value: PluginValue
  /** A quieter second line. */
  note?: string
  icon?: PluginViewIcon
  /** Draws the value as a badge. */
  tone?: PluginViewTone
}

export interface PluginTableRow {
  id: string
  cells: Record<string, PluginValue | PluginTableCell>
  actions?: PluginViewAction[]
}

export interface PluginTableSort {
  column: string
  descending?: boolean
}

/** The table shows one page of what the script has, and asks it for another. */
export interface PluginTablePaging {
  /** Counted from 1. */
  page: number
  pages?: number
  /** Rows on every page together. */
  total?: number
  /** There is a page after this one, where how many is not known. */
  more?: true
}

export interface PluginTableBlock extends BlockCommon {
  type: 'table'
  title?: string
  columns: PluginTableColumn[]
  rows: PluginTableRow[]
  sort?: PluginTableSort
  paging?: PluginTablePaging
  truncated?: true
  empty?: PluginEmptyText
}

export interface PluginEmptyText {
  title: string
  description?: string
}

export interface PluginListBlock extends BlockCommon {
  type: 'list'
  title?: string
  groups?: PluginListGroup[]
  rows: PluginViewRow[]
  truncated?: true
  empty?: PluginEmptyText
}

export interface PluginFieldItem extends PluginValueStyle {
  label: string
  value: PluginValue
  mono?: true
  tone?: PluginViewTone
}

export interface PluginFieldsBlock extends BlockCommon {
  type: 'fields'
  title?: string
  items: PluginFieldItem[]
}

/** The host has read and checked the picture; a window that has it by its hash gets only that. */
export interface PluginImageBlock extends BlockCommon {
  type: 'image'
  alt: string
  caption?: string
  /** Null when there is no such picture or it could not be read. */
  picture: { hash: string; src?: string; width: number; height: number } | null
}

export interface PluginCodeBlock extends BlockCommon {
  type: 'code'
  code: string
  language?: string
  /** A file's name, which stands over the code. */
  title?: string
}

export interface PluginNoticeBlock extends BlockCommon {
  type: 'notice'
  tone: PluginViewTone
  title?: string
  text?: string
  actions?: PluginViewAction[]
}

export interface PluginTabsBlock extends BlockCommon {
  type: 'tabs'
  tabs: { id: string; label: string; icon?: PluginViewIcon; blocks: PluginPageBlock[] }[]
}

export interface PluginColumnsBlock extends BlockCommon {
  type: 'columns'
  /** `width` is a share of the row beside the others'. */
  columns: { width: number; blocks: PluginPageBlock[] }[]
}

export interface PluginFormBlock extends BlockCommon {
  type: 'form'
  title?: string
  fields: PluginFormField[]
  submit: PluginViewAction
  actions?: PluginViewAction[]
}

export interface PluginButtonsBlock extends BlockCommon {
  type: 'buttons'
  actions: PluginViewAction[]
}

export interface PluginDisclosureBlock extends BlockCommon {
  type: 'disclosure'
  title: string
  note?: string
  icon?: PluginViewIcon
  /** Open until the user closes it. */
  open?: true
  blocks: PluginPageBlock[]
}

export interface PluginDividerBlock extends BlockCommon {
  type: 'divider'
}

export interface PluginEmptyBlock extends BlockCommon, PluginEmptyText {
  type: 'empty'
  icon?: PluginViewIcon
  actions?: PluginViewAction[]
}

export type PluginPageBlock =
  | PluginHeadingBlock
  | PluginTextBlock
  | PluginStatsBlock
  | PluginProgressBlock
  | PluginChartBlock
  | PluginTableBlock
  | PluginListBlock
  | PluginFieldsBlock
  | PluginImageBlock
  | PluginCodeBlock
  | PluginNoticeBlock
  | PluginTabsBlock
  | PluginColumnsBlock
  | PluginFormBlock
  | PluginButtonsBlock
  | PluginDisclosureBlock
  | PluginDividerBlock
  | PluginEmptyBlock

/** What the user picked in a table whose rows the script gives a page at a time. */
export interface PluginTableAsk {
  page?: number
  sort?: { column: string; descending: boolean }
}

/** By the table's id. */
export type PluginTableAsks = Record<string, PluginTableAsk>

/** The values a form starts with, which the fields the user did not touch keep following. */
export function formStart(fields: readonly PluginFormField[]): PluginFormValues {
  const values: PluginFormValues = {}
  for (const field of fields) values[field.key] = field.type === 'secret' ? '' : field.value
  return values
}
