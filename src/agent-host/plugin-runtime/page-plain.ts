// A page for a client that does not draw pages, such as an older app or a phone's: what it says as
// a detail, with its figures as facts and the rest as Markdown. A long list is cut for the same
// clients, since they may draw every row.

import type { Locale } from '@shared/locale'
import type {
  PluginPageBlock,
  PluginTableCell,
  PluginValue,
  PluginValueStyle,
} from '@shared/plugin-page'
import {
  PLUGIN_VIEW_LIMITS as LIMITS,
  type PluginDetailContent,
  type PluginPageContent,
  type PluginViewAction,
  type PluginDrawnContent,
  type PluginViewField,
  type PluginViewRow,
} from '@shared/plugin-views'
import { t } from '../i18n'

/** Rows of each table and list that are written out. */
const ROWS = 50
/** Points of a chart that are, from its end, since the latest is what is asked for. */
const POINTS = 12

const UNITS = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte'] as const

function duration(ms: number, locale: Locale): string {
  const parts: [number, Intl.RelativeTimeFormatUnit][] = [
    [Math.floor(ms / 3_600_000), 'hour'],
    [Math.floor(ms / 60_000) % 60, 'minute'],
    [Math.floor(ms / 1_000) % 60, 'second'],
  ]
  const shown = parts.filter(([n]) => n > 0).slice(0, 2)
  if (shown.length === 0) shown.push([ms / 1_000, 'second'])
  return shown
    .map(([n, unit]) =>
      new Intl.NumberFormat(locale, {
        style: 'unit',
        unit,
        unitDisplay: 'short',
        maximumFractionDigits: 1,
      }).format(n),
    )
    .join(' ')
}

/** A value as text, in the language the plugin was asked in. */
export function plainValue(value: PluginValue, style: PluginValueStyle, locale: Locale): string {
  if (typeof value === 'string') return value
  const number = (options: Intl.NumberFormatOptions): string =>
    new Intl.NumberFormat(locale, { maximumFractionDigits: 2, ...options }).format(value)
  const moment = (options: Intl.DateTimeFormatOptions): string =>
    new Intl.DateTimeFormat(locale, options).format(value)
  switch (style.format) {
    case 'compact':
      return withUnit(number({ notation: 'compact', maximumFractionDigits: 1 }), style.unit)
    case 'percent':
      return number({ style: 'percent', maximumFractionDigits: 1 })
    case 'bytes': {
      const step = Math.min(
        UNITS.length - 1,
        Math.max(0, Math.floor(Math.log2(Math.abs(value) || 1) / 10)),
      )
      return new Intl.NumberFormat(locale, {
        style: 'unit',
        unit: UNITS[step],
        maximumFractionDigits: 1,
      }).format(value / 1024 ** step)
    }
    case 'duration':
      return duration(value, locale)
    case 'currency':
      try {
        return new Intl.NumberFormat(locale, {
          style: 'currency',
          currency: style.unit ?? 'USD',
        }).format(value)
      } catch {
        return withUnit(number({}), style.unit)
      }
    case 'date':
      return moment({ dateStyle: 'medium' })
    case 'time':
      return moment({ timeStyle: 'short' })
    case 'dateTime':
    case 'ago':
      return moment({ dateStyle: 'medium', timeStyle: 'short' })
    default:
      return withUnit(number({}), style.unit)
  }
}

function withUnit(text: string, unit: string | undefined): string {
  return unit ? `${text} ${unit}` : text
}

/** Text in a line of Markdown, where none of it may count as Markdown. */
function escaped(text: string): string {
  return text.replace(/\s+/g, ' ').replace(/[\\`*_{}[\]<>#|~]/g, '\\$&')
}

function cellText(
  cell: PluginValue | PluginTableCell | undefined,
  style: PluginValueStyle,
  locale: Locale,
): string {
  if (cell === undefined) return ''
  if (typeof cell !== 'object') return escaped(plainValue(cell, style, locale))
  const value = escaped(plainValue(cell.value, style, locale))
  return cell.note ? `${value} (${escaped(cell.note)})` : value
}

function table(head: string[], rows: string[][]): string {
  const line = (cells: string[]) => `| ${cells.map((cell) => cell || ' ').join(' | ')} |`
  return [line(head), line(head.map(() => '---')), ...rows.map(line)].join('\n')
}

function rowText(row: PluginViewRow): string {
  const facts = [
    ...(row.badges ?? []).map((badge) => badge.text),
    ...(row.progress ? [`${row.progress.done} / ${row.progress.total}`] : []),
    ...(row.end ? [row.end] : []),
  ].map(escaped)
  const title = `- **${escaped(row.title)}**${facts.length > 0 ? ` · ${facts.join(' · ')}` : ''}`
  return row.subtitle ? `${title}\n  ${escaped(row.subtitle)}` : title
}

class Plain {
  title: string | undefined
  readonly fields: PluginViewField[] = []
  readonly body: string[] = []
  readonly actions: PluginViewAction[] = []

  constructor(private readonly locale: Locale) {}

  add(blocks: readonly PluginPageBlock[]): void {
    for (const block of blocks) this.block(block)
  }

  private fact(label: string, value: string, mono?: boolean): void {
    // What no longer fits among the facts is written out with the rest.
    if (this.fields.length < LIMITS.fields) {
      this.fields.push({ label, value, ...(mono ? { mono } : {}) })
    } else {
      this.body.push(`**${escaped(label)}** ${escaped(value)}`)
    }
  }

  private headed(title: string | undefined): void {
    if (title) this.body.push(`### ${escaped(title)}`)
  }

  private act(actions: readonly PluginViewAction[] | undefined): void {
    for (const action of actions ?? []) {
      const known = this.actions.some((item) => item.id === action.id)
      if (known || this.actions.length >= LIMITS.actions) continue
      // A page may have a primary button in each part, and a detail has one at most.
      this.actions.push({ ...action, primary: false })
    }
  }

  private block(block: PluginPageBlock): void {
    const { locale } = this
    switch (block.type) {
      case 'heading':
        if (this.title === undefined && this.body.length === 0) this.title = block.text
        else this.body.push(`${block.level === 3 ? '###' : '##'} ${escaped(block.text)}`)
        if (block.description) this.body.push(escaped(block.description))
        return
      case 'text':
        this.body.push(block.text)
        return
      case 'stats':
        for (const stat of block.items) {
          const change = stat.change ? ` (${stat.change.text})` : ''
          this.fact(stat.label, `${plainValue(stat.value, stat, locale)}${change}`)
        }
        return
      case 'fields':
        for (const item of block.items) {
          this.fact(item.label, plainValue(item.value, item, locale), item.mono)
        }
        return
      case 'progress': {
        const label = block.label ?? block.note ?? ''
        if (block.done !== undefined && block.total !== undefined) {
          const share = plainValue(block.done / block.total, { format: 'percent' }, locale)
          this.fact(label || share, share)
        } else if (block.since !== undefined) {
          this.fact(label || '…', plainValue(block.since, { format: 'dateTime' }, locale))
        }
        return
      }
      case 'chart': {
        this.headed(block.title)
        const first = block.chart === 'donut' ? 0 : Math.max(0, pointsOf(block) - POINTS)
        const names = (block.labels ?? block.times ?? []).slice(first, first + ROWS)
        this.body.push(
          table(
            ['', ...block.series.map((series) => escaped(series.name))],
            names.map((name, i) => [
              cellText(name, { format: 'dateTime' }, locale),
              ...block.series.map((series) =>
                cellText(series.values[first + i] ?? undefined, block, locale),
              ),
            ]),
          ),
        )
        return
      }
      case 'table':
        this.headed(block.title)
        if (block.rows.length === 0) {
          this.body.push(escaped(block.empty?.title ?? '–'))
          return
        }
        this.body.push(
          table(
            block.columns.map((column) => escaped(column.label)),
            block.rows
              .slice(0, ROWS)
              .map((row) =>
                block.columns.map((column) =>
                  cellText(
                    Object.hasOwn(row.cells, column.key) ? row.cells[column.key] : undefined,
                    column,
                    locale,
                  ),
                ),
              ),
          ),
        )
        return
      case 'list':
        this.headed(block.title)
        this.body.push(
          block.rows.length === 0
            ? escaped(block.empty?.title ?? '–')
            : block.rows.slice(0, ROWS).map(rowText).join('\n'),
        )
        return
      case 'image':
        this.body.push(`*${escaped(block.caption ?? block.alt)}*`)
        return
      case 'code':
        this.body.push(fenced(block.code, block.language))
        return
      case 'notice': {
        const text = [
          block.title && `**${escaped(block.title)}**`,
          block.text && escaped(block.text),
        ]
        this.body.push(`> ${text.filter(Boolean).join(' ')}`)
        this.act(block.actions)
        return
      }
      case 'tabs':
        for (const tab of block.tabs) {
          this.headed(tab.label)
          this.add(tab.blocks)
        }
        return
      case 'columns':
        for (const column of block.columns) this.add(column.blocks)
        return
      case 'disclosure':
        this.headed(block.title)
        this.add(block.blocks)
        return
      case 'buttons':
        this.act(block.actions)
        return
      case 'empty':
        this.body.push(
          [`**${escaped(block.title)}**`, block.description && escaped(block.description)]
            .filter(Boolean)
            .join('\n\n'),
        )
        this.act(block.actions)
        return
      // A form needs the page: its values have nowhere else to be typed.
      case 'form':
      case 'divider':
    }
  }
}

function pointsOf(block: Extract<PluginPageBlock, { type: 'chart' }>): number {
  return (block.labels ?? block.times ?? []).length
}

/** Code in a fence longer than any run of backticks in it. */
function fenced(code: string, language = ''): string {
  const longest = Math.max(2, ...[...code.matchAll(/`+/g)].map((run) => run[0].length))
  const fence = '`'.repeat(longest + 1)
  return `${fence}${language}\n${code}\n${fence}`
}

function plainPage(view: PluginPageContent, locale: Locale): PluginDetailContent {
  const plain = new Plain(locale)
  plain.add(view.blocks)
  const note = t('plugins.plainPage')
  const room = LIMITS.body - note.length - 4
  const body = plain.body.join('\n\n')
  const cut = body.length > room ? `${body.slice(0, room)}…` : body
  const actions = [...(view.actions ?? []), ...plain.actions].slice(0, LIMITS.actions)
  return {
    kind: 'detail',
    ...(view.scope ? { scope: view.scope } : {}),
    ...(plain.title ? { title: plain.title } : {}),
    ...(plain.fields.length > 0 ? { fields: plain.fields } : {}),
    body: cut ? `${cut}\n\n${note}` : note,
    ...(actions.length > 0 ? { actions } : {}),
  }
}

/** A view as a client that does not draw pages gets it. */
export function plainView(view: PluginDrawnContent, locale: Locale): PluginDrawnContent {
  if (view.kind === 'page') return plainPage(view, locale)
  if (view.kind !== 'list' || view.rows.length <= LIMITS.plainRows) return view
  return { ...view, rows: view.rows.slice(0, LIMITS.plainRows), truncated: true }
}
