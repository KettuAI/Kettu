// What a plugin's script answers for a page, checked block by block before any window sees it. A
// block that does not fit, or that this Kettu does not know, is left out and named, and the rest
// of the page still comes; only an answer that is no page at all is refused. The counts are of the
// whole page, so no way of nesting blocks gets a window more than `PLUGIN_PAGE_LIMITS` allows.

import {
  PLUGIN_BLOCK_ID,
  PLUGIN_CHARTS,
  PLUGIN_CHART_SIZES,
  PLUGIN_PAGE_LIMITS as LIMITS,
  PLUGIN_VALUE_FORMATS,
  type PluginChart,
  type PluginChartBlock,
  type PluginChartSeries,
  type PluginImageBlock,
  type PluginListBlock,
  type PluginPageBlock,
  type PluginStat,
  type PluginTableAsk,
  type PluginTableAsks,
  type PluginTableBlock,
  type PluginTableCell,
  type PluginTableColumn,
  type PluginTablePaging,
  type PluginTableRow,
  type PluginValue,
  type PluginValueFormat,
  type PluginValueStyle,
} from '@shared/plugin-page'
import {
  PLUGIN_VIEW_LIMITS as VIEW_LIMITS,
  type PluginPageContent,
  type PluginViewAction,
} from '@shared/plugin-views'
import {
  array,
  bad,
  common,
  icon,
  LAST_MOMENT,
  optionalFlag,
  optionalNumber,
  optionalText,
  optionalTime,
  parseActions,
  parseBadges,
  parseEmpty,
  parseFormParts,
  parseGroups,
  parseProgress,
  parseRows,
  record,
  requiredText,
  rowId,
  set,
  tone,
  ViewDataError,
  type Raw,
  type ViewCheck,
} from './view-data'

/** Where the picture of an image block comes from, as the script names it. */
export type PageImageSource =
  { from: 'package'; path: string } | { from: 'data' | 'address'; url: string }

export interface ParsedPage {
  view: PluginPageContent
  /** The blocks whose pictures are still to be read. */
  images: { block: PluginImageBlock; source: PageImageSource }[]
}

/** A column's key, which may name any field of a row but one every object has. */
const COLUMN_KEY = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/

function oneOf<T extends string>(value: unknown, values: readonly T[]): T | undefined {
  return (values as readonly unknown[]).includes(value) ? (value as T) : undefined
}

function valueStyle(o: Raw, path: string): PluginValueStyle {
  const out: PluginValueStyle = {}
  if (o.format !== undefined && o.format !== null) {
    const format = oneOf<PluginValueFormat>(o.format, PLUGIN_VALUE_FORMATS)
    if (!format) return bad(`${path}.format`, `must be one of ${PLUGIN_VALUE_FORMATS.join(', ')}`)
    out.format = format
  }
  set(out, 'unit', optionalText(o, 'unit', path, LIMITS.unit))
  if (out.format === 'currency' && !/^[A-Z]{3}$/.test(out.unit ?? '')) {
    return bad(`${path}.unit`, 'must be the code of a currency, such as USD')
  }
  return out
}

/** Whether the numbers of the style are moments, which past the calendar's end no date can name. */
function isTime(style: PluginValueStyle): boolean {
  return oneOf(style.format, ['date', 'time', 'dateTime', 'ago']) !== undefined
}

/** A number or a text, for a place that says how it writes numbers. */
function pageValue(value: unknown, path: string, style: PluginValueStyle): PluginValue {
  if (typeof value === 'string') return value.slice(0, LIMITS.value)
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return bad(path, 'must be text or a number')
  }
  if (isTime(style) && (value < 0 || value > LAST_MOMENT)) {
    return bad(path, 'must be a time in milliseconds')
  }
  return value
}

/** Reads one page: what it has taken of the page's limits, and what it left out. */
class PageReader {
  readonly images: ParsedPage['images'] = []
  private readonly ids = new Set<string>()
  private count = 0
  private text = 0
  private code = 0
  private fields = 0
  private rows = 0
  private charts = 0
  private full = false

  constructor(private readonly check: ViewCheck) {}

  blocks(value: unknown, path: string, depth: number): PluginPageBlock[] {
    if (!Array.isArray(value)) return bad(path, 'must be a list of blocks')
    const out: PluginPageBlock[] = []
    for (const [i, item] of value.entries()) {
      if (this.count >= LIMITS.blocks) {
        if (!this.full) {
          this.leaveOut(
            `${path}[${i}] and what follows: a page has at most ${LIMITS.blocks} blocks`,
          )
        }
        this.full = true
        break
      }
      this.count += 1
      this.attempt(() => out.push(this.block(item, `${path}[${i}]`, depth)))
    }
    return out
  }

  /** Runs what reads one part of the page; one that does not fit is left out, and only it. */
  attempt(read: () => void): void {
    try {
      read()
    } catch (error) {
      if (!(error instanceof ViewDataError)) throw error
      this.leaveOut(error.message)
    }
  }

  private leaveOut(what: string): void {
    this.check.leftOut?.(what)
  }

  private block(value: unknown, path: string, depth: number): PluginPageBlock {
    const o = record(value, path)
    const block = this.content(o, path, depth)
    if (o.id !== undefined && o.id !== null) {
      if (typeof o.id !== 'string' || !PLUGIN_BLOCK_ID.test(o.id)) {
        return bad(`${path}.id`, 'is not an id')
      }
      if (this.ids.has(o.id)) return bad(`${path}.id`, 'is used by another block')
      this.ids.add(o.id)
      block.id = o.id
    }
    return block
  }

  private actions(o: Raw, path: string, max: number): PluginViewAction[] | undefined {
    const actions = parseActions(o.actions, `${path}.actions`, max, this.check)
    return actions && actions.length > 0 ? actions : undefined
  }

  private content(o: Raw, path: string, depth: number): PluginPageBlock {
    switch (o.type) {
      case 'heading': {
        const level = o.level === 1 || o.level === 3 ? o.level : 2
        const block: PluginPageBlock = {
          type: 'heading',
          text: requiredText(o, 'text', path, LIMITS.heading),
          level,
          ...icon(o),
        }
        set(block, 'description', optionalText(o, 'description', path, LIMITS.description))
        set(block, 'badges', parseBadges(o.badges, `${path}.badges`))
        return block
      }
      case 'text': {
        const text = requiredText(o, 'text', path, LIMITS.text)
        if (this.text + text.length > LIMITS.pageText) {
          return bad(path, `is past the ${LIMITS.pageText} characters a page's texts may have`)
        }
        this.text += text.length
        return { type: 'text', text, ...(optionalFlag(o, 'muted', path) ? { muted: true } : {}) }
      }
      case 'stats':
        return { type: 'stats', items: this.stats(o, path) }
      case 'progress':
        return this.progress(o, path)
      case 'chart':
        return this.chart(o, path)
      case 'table':
        return this.table(o, path)
      case 'list':
        return this.list(o, path)
      case 'fields': {
        const items = array(o.items, `${path}.items`, VIEW_LIMITS.fields).map((item, i) => {
          const at = `${path}.items[${i}]`
          const field = record(item, at)
          const style = valueStyle(field, at)
          return {
            label: requiredText(field, 'label', at, LIMITS.label),
            value: pageValue(field.value ?? '', `${at}.value`, style),
            ...style,
            ...tone(field),
            ...(optionalFlag(field, 'mono', at) ? { mono: true as const } : {}),
          }
        })
        if (items.length === 0) return bad(`${path}.items`, 'must have an item')
        const block: PluginPageBlock = { type: 'fields', items }
        set(block, 'title', optionalText(o, 'title', path, LIMITS.heading))
        return block
      }
      case 'image':
        return this.image(o, path)
      case 'code': {
        const code = requiredText(o, 'code', path, LIMITS.code)
        if (this.code + code.length > LIMITS.pageCode) {
          return bad(path, `is past the ${LIMITS.pageCode} characters a page's code may have`)
        }
        this.code += code.length
        const block: PluginPageBlock = { type: 'code', code }
        const language = optionalText(o, 'language', path, LIMITS.codeLanguage)
        if (language && /^[A-Za-z0-9+#._-]+$/.test(language)) block.language = language
        set(block, 'title', optionalText(o, 'title', path, LIMITS.heading))
        return block
      }
      case 'notice': {
        const block: PluginPageBlock = { type: 'notice', tone: 'neutral', ...tone(o) }
        set(block, 'title', optionalText(o, 'title', path, LIMITS.heading))
        set(block, 'text', optionalText(o, 'text', path, LIMITS.noticeText))
        if (!block.title?.trim() && !block.text?.trim())
          return bad(path, 'must have a title or text')
        set(block, 'actions', this.actions(o, path, VIEW_LIMITS.rowActions))
        return block
      }
      case 'tabs': {
        this.nest(path, depth)
        const ids = new Set<string>()
        const tabs = array(o.tabs, `${path}.tabs`, LIMITS.tabs).map((item, i) => {
          const at = `${path}.tabs[${i}]`
          const tab = record(item, at)
          return {
            id: rowId(tab, at, ids),
            label: requiredText(tab, 'label', at, LIMITS.tabLabel),
            ...icon(tab),
            blocks: this.blocks(tab.blocks, `${at}.blocks`, depth + 1),
          }
        })
        if (tabs.length === 0) return bad(`${path}.tabs`, 'must have a tab')
        return { type: 'tabs', tabs }
      }
      case 'columns': {
        this.nest(path, depth)
        const columns = array(o.columns, `${path}.columns`, LIMITS.columns).map((item, i) => {
          const at = `${path}.columns[${i}]`
          const column = record(item, at)
          return {
            width: optionalNumber(column, 'width', at, 1, LIMITS.columnWidth) ?? 1,
            blocks: this.blocks(column.blocks, `${at}.blocks`, depth + 1),
          }
        })
        if (columns.length === 0) return bad(`${path}.columns`, 'must have a column')
        return { type: 'columns', columns }
      }
      case 'form': {
        const actions = this.actions(o, path, VIEW_LIMITS.actions)
        const block: PluginPageBlock = {
          type: 'form',
          ...parseFormParts(o, path, actions, this.check, true),
        }
        this.fields += block.fields.length
        if (this.fields > LIMITS.pageFields) {
          return bad(path, `is past the ${LIMITS.pageFields} fields a page's forms may have`)
        }
        set(block, 'title', optionalText(o, 'title', path, LIMITS.heading))
        set(block, 'actions', actions)
        return block
      }
      case 'buttons': {
        const actions = this.actions(o, path, VIEW_LIMITS.actions)
        if (!actions) return bad(`${path}.actions`, 'must have an action')
        return { type: 'buttons', actions }
      }
      case 'disclosure': {
        this.nest(path, depth)
        const block: PluginPageBlock = {
          type: 'disclosure',
          title: requiredText(o, 'title', path, LIMITS.heading),
          ...icon(o),
          ...(optionalFlag(o, 'open', path) ? { open: true as const } : {}),
          blocks: this.blocks(o.blocks, `${path}.blocks`, depth + 1),
        }
        set(block, 'note', optionalText(o, 'note', path, LIMITS.note))
        return block
      }
      case 'divider':
        return { type: 'divider' }
      case 'empty': {
        const block: PluginPageBlock = { type: 'empty', ...parseEmpty(o, path)!, ...icon(o) }
        set(block, 'actions', this.actions(o, path, VIEW_LIMITS.rowActions))
        return block
      }
      default:
        return bad(
          `${path}.type`,
          `is ${JSON.stringify(o.type)?.slice(0, 60)}, no block Kettu draws`,
        )
    }
  }

  private nest(path: string, depth: number): void {
    if (depth >= LIMITS.depth) bad(path, `is more than ${LIMITS.depth} blocks deep`)
  }

  private stats(o: Raw, path: string): PluginStat[] {
    const items = array(o.items, `${path}.items`, LIMITS.stats).map((item, i): PluginStat => {
      const at = `${path}.items[${i}]`
      const stat = record(item, at)
      const style = valueStyle(stat, at)
      const out: PluginStat = {
        label: requiredText(stat, 'label', at, LIMITS.label),
        value: pageValue(stat.value, `${at}.value`, style),
        ...style,
        ...icon(stat),
      }
      set(out, 'note', optionalText(stat, 'note', at, LIMITS.note))
      if (stat.change !== undefined && stat.change !== null) {
        set(out, 'change', parseBadges([stat.change], `${at}.change`)?.[0])
      }
      set(out, 'progress', parseProgress(stat.progress, `${at}.progress`))
      return out
    })
    if (items.length === 0) return bad(`${path}.items`, 'must have an item')
    return items
  }

  private progress(o: Raw, path: string): PluginPageBlock {
    const block: PluginPageBlock = { type: 'progress', ...tone(o) }
    set(block, 'label', optionalText(o, 'label', path, LIMITS.label))
    set(block, 'note', optionalText(o, 'note', path, LIMITS.note))
    const since = optionalTime(o, 'since', path)
    if (since === undefined) {
      const { done, total } = parseProgress(o, path)!
      return { ...block, done, total }
    }
    const until = optionalTime(o, 'until', path)
    if (until !== undefined && until <= since) return bad(`${path}.until`, 'must be after since')
    return { ...block, since, ...(until === undefined ? {} : { until }) }
  }

  private chart(o: Raw, path: string): PluginChartBlock {
    if (this.charts >= LIMITS.charts)
      return bad(path, `is past the ${LIMITS.charts} charts of a page`)
    const chart = oneOf<PluginChart>(o.chart, PLUGIN_CHARTS)
    if (!chart) return bad(`${path}.chart`, `must be one of ${PLUGIN_CHARTS.join(', ')}`)
    const donut = chart === 'donut'
    const most = donut ? LIMITS.chartSlices : LIMITS.chartPoints
    const block: PluginChartBlock = {
      type: 'chart',
      chart,
      size: oneOf(o.size, PLUGIN_CHART_SIZES) ?? 'medium',
      ...valueStyle(o, path),
      series: [],
    }
    set(block, 'title', optionalText(o, 'title', path, LIMITS.heading))
    set(block, 'description', optionalText(o, 'description', path, LIMITS.description))
    if (o.times !== undefined && o.times !== null && !donut) {
      block.times = array(o.times, `${path}.times`, most).map((time, i) => {
        if (typeof time !== 'number' || !(time >= 0 && time <= LAST_MOMENT)) {
          return bad(`${path}.times[${i}]`, 'must be a time in milliseconds')
        }
        return time
      })
    } else {
      block.labels = array(o.labels, `${path}.labels`, most).map((label, i) => {
        if (typeof label !== 'string') return bad(`${path}.labels[${i}]`, 'must be text')
        return label.slice(0, LIMITS.chartLabel)
      })
    }
    const points = (block.times ?? block.labels)!.length
    const signed = !donut && chart !== 'stacked-bar'
    const max = donut ? 1 : LIMITS.chartSeries
    block.series = array(o.series, `${path}.series`, max).map((item, i): PluginChartSeries => {
      const at = `${path}.series[${i}]`
      const series = record(item, at)
      const values = array(series.values, `${at}.values`, most)
      if (values.length !== points) {
        return bad(`${at}.values`, `must have a value for each of the ${points} points`)
      }
      return {
        name: requiredText(series, 'name', at, LIMITS.chartLabel),
        values: values.map((value, n) => {
          if (value === null) return null
          if (typeof value !== 'number' || !Number.isFinite(value) || (!signed && value < 0)) {
            const range = signed ? '' : ' of 0 or more'
            return bad(`${at}.values[${n}]`, `must be a number${range} or null`)
          }
          return value
        }),
      }
    })
    if (block.series.length === 0) return bad(`${path}.series`, 'must have a series')
    this.charts += 1
    return block
  }

  /** The rows a table or list may still have, out of its own and the page's. */
  private rowsLeft(own: number): number {
    return Math.min(own, LIMITS.pageRows - this.rows)
  }

  private table(o: Raw, path: string): PluginTableBlock {
    const keys = new Set<string>()
    const columns = array(o.columns, `${path}.columns`, LIMITS.tableColumns).map(
      (item, i): PluginTableColumn => {
        const at = `${path}.columns[${i}]`
        const column = record(item, at)
        const { key } = column
        if (typeof key !== 'string' || !COLUMN_KEY.test(key))
          return bad(`${at}.key`, 'is not a name')
        if (keys.has(key)) return bad(`${at}.key`, 'is used by another column')
        keys.add(key)
        const align = oneOf(column.align, ['start', 'end'] as const)
        return {
          key,
          label: optionalText(column, 'label', at, LIMITS.label) ?? '',
          ...valueStyle(column, at),
          ...(align ? { align } : {}),
          ...(optionalFlag(column, 'sortable', at) ? { sortable: true as const } : {}),
          ...(optionalFlag(column, 'mono', at) ? { mono: true as const } : {}),
        }
      },
    )
    if (columns.length === 0) return bad(`${path}.columns`, 'must have a column')
    if (!Array.isArray(o.rows)) return bad(`${path}.rows`, 'must be a list')
    const given = o.rows.slice(0, this.rowsLeft(LIMITS.tableRows))
    const ids = new Set<string>()
    const rows = given.map((item, i): PluginTableRow => {
      const at = `${path}.rows[${i}]`
      const row = record(item, at)
      const cells = record(row.cells, `${at}.cells`)
      const out: PluginTableRow = { id: rowId(row, at, ids), cells: {} }
      for (const column of columns) {
        const cell = Object.hasOwn(cells, column.key) ? cells[column.key] : undefined
        if (cell === undefined || cell === null) continue
        out.cells[column.key] = this.cell(cell, `${at}.cells.${column.key}`, column)
      }
      set(out, 'actions', this.actions(row, at, VIEW_LIMITS.rowActions))
      return out
    })
    const block: PluginTableBlock = { type: 'table', columns, rows }
    set(block, 'title', optionalText(o, 'title', path, LIMITS.heading))
    set(block, 'empty', parseEmpty(o.empty, `${path}.empty`))
    if (o.sort !== undefined && o.sort !== null) {
      const sort = record(o.sort, `${path}.sort`)
      if (typeof sort.column !== 'string' || !keys.has(sort.column)) {
        return bad(`${path}.sort.column`, 'is not a column of the table')
      }
      block.sort = { column: sort.column }
      if (optionalFlag(sort, 'descending', `${path}.sort`)) block.sort.descending = true
    }
    if (o.paging !== undefined && o.paging !== null) {
      if (typeof o.id !== 'string') return bad(`${path}.id`, 'is what a table with paging needs')
      block.paging = this.paging(o.paging, `${path}.paging`)
    }
    if (o.rows.length > given.length) block.truncated = true
    this.rows += rows.length
    return block
  }

  private cell(
    value: unknown,
    path: string,
    style: PluginValueStyle,
  ): PluginValue | PluginTableCell {
    if (typeof value !== 'object') return pageValue(value, path, style)
    const o = record(value, path)
    const cell: PluginTableCell = {
      value: pageValue(o.value ?? '', `${path}.value`, style),
      ...icon(o),
      ...tone(o),
    }
    set(cell, 'note', optionalText(o, 'note', path, LIMITS.note))
    return cell
  }

  private paging(value: unknown, path: string): PluginTablePaging {
    const o = record(value, path)
    const whole = (key: string, least: number): number | undefined => {
      const n = optionalNumber(o, key, path, least, key === 'total' ? 1e12 : LIMITS.tablePage)
      return n === undefined || Number.isInteger(n) ? n : bad(`${path}.${key}`, 'must be whole')
    }
    const page = whole('page', 1)
    if (page === undefined) return bad(`${path}.page`, 'must be a whole number from 1')
    const out: PluginTablePaging = { page }
    set(out, 'pages', whole('pages', 0))
    set(out, 'total', whole('total', 0))
    if (optionalFlag(o, 'more', path)) out.more = true
    return out
  }

  private list(o: Raw, path: string): PluginListBlock {
    const groups = parseGroups(o.groups, `${path}.groups`)
    const max = this.rowsLeft(LIMITS.listRows)
    const { rows, truncated } = parseRows(o.rows, `${path}.rows`, max, groups, this.check)
    const block: PluginListBlock = { type: 'list', rows }
    set(block, 'title', optionalText(o, 'title', path, LIMITS.heading))
    if (groups) block.groups = groups
    if (truncated) block.truncated = true
    set(block, 'empty', parseEmpty(o.empty, `${path}.empty`))
    this.rows += rows.length
    return block
  }

  private image(o: Raw, path: string): PluginImageBlock {
    if (this.images.length >= LIMITS.images) {
      return bad(path, `is past the ${LIMITS.images} pictures of a page`)
    }
    const src = o.src
    if (typeof src !== 'string' || src.trim() === '') {
      return bad(`${path}.src`, 'must be a file of the package, an address or a data: address')
    }
    const block: PluginImageBlock = {
      type: 'image',
      alt: requiredText(o, 'alt', path, LIMITS.alt),
      picture: null,
    }
    set(block, 'caption', optionalText(o, 'caption', path, LIMITS.alt))
    this.images.push({ block, source: imageSource(src.trim(), `${path}.src`) })
    return block
  }
}

function imageSource(src: string, path: string): PageImageSource {
  if (/^data:/i.test(src)) return { from: 'data', url: src }
  if (/^[a-z][a-z0-9+.-]*:/i.test(src)) {
    if (!/^https?:\/\//i.test(src)) return bad(path, 'must be a https:// address')
    return { from: 'address', url: src }
  }
  const parts = src.replace(/^\.\//, '').split('/')
  const plain = parts.every((part) => part !== '' && part !== '.' && part !== '..')
  if (!plain || src.length > LIMITS.imagePath || /[\\\0]/.test(src)) {
    return bad(path, 'is not a file of the package, such as assets/map.png')
  }
  return { from: 'package', path: parts.join('/') }
}

/** Checks what a page's script answered. Its pictures are named here and read afterwards. */
export function parsePage(value: unknown, check: ViewCheck): ParsedPage {
  const o = record(value, 'The answer')
  const reader = new PageReader(check)
  const view: PluginPageContent = { kind: 'page', blocks: [] }
  // Each part that every kind may carry on its own, so one that does not fit costs only itself.
  for (const key of ['scope', 'refreshSeconds', 'actions'] as const) {
    reader.attempt(() => Object.assign(view, common({ [key]: o[key] }, check)))
  }
  view.blocks = reader.blocks(o.blocks, 'blocks', 0)
  return { view, images: reader.images }
}

/** What a window says the user picked in the tables of a page, by the tables' ids. */
export function parseTableAsks(value: unknown, path: string): PluginTableAsks {
  const o = record(value, path)
  const ids = Object.keys(o)
  if (ids.length > VIEW_LIMITS.tables)
    return bad(path, `has more than ${VIEW_LIMITS.tables} tables`)
  return Object.fromEntries(
    ids.map((id): [string, PluginTableAsk] => {
      if (!PLUGIN_BLOCK_ID.test(id)) return bad(`${path}.${id.slice(0, 40)}`, 'is not an id')
      const at = `${path}.${id}`
      const given = record(o[id], at)
      const ask: PluginTableAsk = {}
      const page = optionalNumber(given, 'page', at, 1, LIMITS.tablePage)
      if (page !== undefined) {
        if (!Number.isInteger(page)) return bad(`${at}.page`, 'must be whole')
        ask.page = page
      }
      if (given.sort !== undefined) {
        const sort = record(given.sort, `${at}.sort`)
        const { column } = sort
        if (typeof column !== 'string' || !COLUMN_KEY.test(column)) {
          return bad(`${at}.sort.column`, 'is not a name')
        }
        ask.sort = {
          column,
          descending: optionalFlag(sort, 'descending', `${at}.sort`) ?? false,
        }
      }
      return [id, ask]
    }),
  )
}
