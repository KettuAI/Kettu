import { markdownImagesToLinks } from '../artifact-document'
import { ARTIFACT_ENTRY } from '../artifact-files'
import {
  cellName,
  SHEET_LIMITS,
  type CellInput,
  type ChartType,
  type SheetChart,
  type Workbook,
} from '../artifact-sheet'
import { ARTIFACT_TITLE_CHARS } from '../artifacts'
import { CONTENT_ENTRIES, type ArtifactTypeName } from '../artifact-types'
import { validateGenUiHtml } from '../genui'
import { listOf } from './parse'
import { codeFenceFor, maxTableColumns, replyCardMarkdown, replyTableMarkdown } from './plain'
import type { ReplyCard } from './types'
import { isNumeric } from './values'

export interface BuiltCardArtifact {
  title: string
  type: ArtifactTypeName | null
  entry: string
  content: string
}

const SHEET_NAME_BANNED = /[[\]:*?/\\'"]+/g
const NUMBER_BODY = '(?:(?:\\d+(?:,\\d{3})*|\\d+)(?:\\.\\d+)?|\\.\\d+)'
const PLAIN_NUMBER_RE = new RegExp(`^[-+−]?\\s*${NUMBER_BODY}$`)
const PERCENT_RE = new RegExp(`^[-+−]?\\s*${NUMBER_BODY}\\s*%$`)
const PLAIN_USD_RE = new RegExp(`^(?:[-+−]?\\s*\\$\\s*|\\$\\s*[-+−]\\s*)${NUMBER_BODY}$`)
const LEADING_ZERO_OR_PLUS_ID = /^(?:\s*\+|\s*[-−]?\s*0\d)/

function parseSafeNumber(raw: string, allowLeadingPlus: boolean): number | null {
  if (!allowLeadingPlus && LEADING_ZERO_OR_PLUS_ID.test(raw)) return null
  if (allowLeadingPlus && /^\s*[-+−]?\s*(?:\$\s*)?[-+−]?\s*0\d/.test(raw)) return null
  const normalized = raw.replace(/[$\s,%+]/g, '').replace('−', '-')
  const digitsOnly = normalized.replace('-', '').replace('.', '')
  const significant = digitsOnly.replace(/^0+/, '')
  if (significant.length > 15) return null
  const n = Number(normalized)
  if (!Number.isFinite(n)) return null
  if (!normalized.includes('.') && !Number.isSafeInteger(n)) return null
  return n
}

function clampTitle(raw: string): string {
  const clean = raw.replace(/[\r\n\t]+/g, ' ').trim()
  if (clean.length <= ARTIFACT_TITLE_CHARS) return clean
  let cut = clean.slice(0, ARTIFACT_TITLE_CHARS)
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
  return cut.trim()
}

function defaultCardTitle(card: ReplyCard): string {
  const raw = card.type.includes('/') ? (card.type.split('/').pop() ?? '') : card.type
  const word = raw.trim() || 'card'
  return word[0]!.toUpperCase() + word.slice(1)
}

function resolveTitle(card: ReplyCard, fallbackTitle?: string): string {
  return (
    clampTitle(fallbackTitle ?? '') ||
    clampTitle(card.set.title ?? '') ||
    clampTitle(card.set.subject ?? '') ||
    clampTitle(card.set.file ?? '') ||
    clampTitle(defaultCardTitle(card))
  )
}

function sheetNameOf(title: string): string {
  const withoutControls = Array.from(title, (ch) => {
    const code = ch.charCodeAt(0)
    return code < 0x20 || code === 0x7f ? ' ' : ch
  }).join('')
  const cleaned = withoutControls.replace(SHEET_NAME_BANNED, ' ').replace(/\s+/g, ' ').trim()
  return Array.from(cleaned).slice(0, SHEET_LIMITS.name).join('').trim() || 'Data'
}

function sheetChartTypeOf(kind: string | undefined): ChartType | null {
  switch (kind?.trim().toLowerCase()) {
    case undefined:
    case '':
    case 'bar':
      return 'bar'
    case 'column':
      return 'column'
    case 'line':
      return 'line'
    case 'area':
      return 'area'
    case 'share':
    case 'pie':
    case 'donut':
      return 'pie'
    default:
      return null
  }
}

function chartHeadersWithUnit(card: ReplyCard): readonly string[] {
  const head = card.head ?? []
  const unit = card.type === 'chart' ? card.set.unit?.trim() : undefined
  if (!unit || head.length === 0) return head
  const suffix = `(${unit})`
  return head.map((raw, col) => {
    if (col === 0) return raw
    const label = raw.trim()
    if (label === '') return raw
    if (
      label.includes(suffix) ||
      label.endsWith(` ${unit}`) ||
      label.endsWith(`/${unit}`) ||
      !card.rows.some((row) => isNumeric(row[col] ?? ''))
    ) {
      return raw
    }
    return `${label} ${suffix}`
  })
}

function buildSheetArtifact(card: ReplyCard, title: string): BuiltCardArtifact | null {
  const head = chartHeadersWithUnit(card)
  const cols = maxTableColumns(head, card.rows)
  if (cols === 0 || cols > SHEET_LIMITS.columns || card.rows.length + 1 > SHEET_LIMITS.rows) {
    return null
  }

  const cells: Record<string, CellInput> = {}
  let usedCells = 0
  let hasMoney = false
  let hasPercent = false
  let hasChartSeriesNumber = false

  for (let c = 0; c < cols; c++) {
    const label = (head[c] ?? '').trim()
    if (label === '') continue
    if (label.length > SHEET_LIMITS.text || usedCells + 1 > SHEET_LIMITS.cells) return null
    cells[cellName({ row: 0, col: c })] = { v: label, s: 'head' }
    usedCells++
  }

  for (let r = 0; r < card.rows.length; r++) {
    const row = card.rows[r]!
    for (let c = 0; c < cols; c++) {
      const raw = (row[c] ?? '').trim()
      if (raw === '') continue
      if (raw.length > SHEET_LIMITS.text || usedCells + 1 > SHEET_LIMITS.cells) return null
      const addr = cellName({ row: r + 1, col: c })
      if (PERCENT_RE.test(raw)) {
        const n = parseSafeNumber(raw, true)
        if (n !== null) {
          cells[addr] = { v: Number((n / 100).toPrecision(15)), s: 'percent' }
          hasPercent = true
          if (c > 0) hasChartSeriesNumber = true
          usedCells++
          continue
        }
      }
      if (PLAIN_USD_RE.test(raw)) {
        const n = parseSafeNumber(raw, true)
        if (n !== null) {
          cells[addr] = { v: n, s: 'money' }
          hasMoney = true
          if (c > 0) hasChartSeriesNumber = true
          usedCells++
          continue
        }
      }
      if (PLAIN_NUMBER_RE.test(raw)) {
        const n = parseSafeNumber(raw, false)
        if (n !== null) {
          cells[addr] = n
          if (c > 0) hasChartSeriesNumber = true
          usedCells++
          continue
        }
      }
      cells[addr] = raw.startsWith('=') ? { v: raw } : raw
      usedCells++
    }
  }
  if (usedCells === 0) return null

  const charts: SheetChart[] = []
  if (
    card.type === 'chart' &&
    hasChartSeriesNumber &&
    card.rows.length >= 1 &&
    cols >= 2 &&
    cols + 1 < SHEET_LIMITS.columns
  ) {
    const chartType = sheetChartTypeOf(card.set.kind)
    if (chartType) {
      charts.push({
        type: chartType,
        data: `A1:${cellName({ row: card.rows.length, col: cols - 1 })}`,
        at: cellName({ row: 1, col: cols + 1 }),
        title,
      })
    }
  }

  const note = card.set.note?.trim()
  if (note && note.length <= SHEET_LIMITS.text && usedCells + 1 <= SHEET_LIMITS.cells) {
    const preferredRow = card.rows.length + 2
    const fallbackRow = card.rows.length + 1
    const noteRow =
      preferredRow < SHEET_LIMITS.rows
        ? preferredRow
        : fallbackRow < SHEET_LIMITS.rows
          ? fallbackRow
          : -1
    if (noteRow >= 0) {
      cells[cellName({ row: noteRow, col: 0 })] = note.startsWith('=') ? { v: note } : note
    }
  }

  const book: Workbook = {
    title,
    styles: {
      head: { bold: true },
      ...(hasMoney ? { money: { format: '$#,##0.##' } } : {}),
      ...(hasPercent ? { percent: { format: '0.##%' } } : {}),
    },
    sheets: [
      {
        name: sheetNameOf(title),
        cells,
        freeze: { rows: 1 },
        ...(charts.length > 0 ? { charts } : {}),
      },
    ],
  }

  return {
    title,
    type: 'sheet',
    entry: CONTENT_ENTRIES.sheet,
    content: JSON.stringify(book, null, 2),
  }
}

function buildDocumentArtifact(card: ReplyCard, title: string): BuiltCardArtifact {
  let body: string
  if (card.type === 'app' && card.raw?.trim()) {
    const mark = codeFenceFor(card.raw)
    body = `${mark}html\n${card.raw.trim()}\n${mark}`
  } else if ((card.type === 'table' || card.type === 'chart') && card.head?.length) {
    const parts = [replyTableMarkdown(chartHeadersWithUnit(card), card.rows)]
    if (card.set.note) parts.push(card.set.note)
    body = parts.filter(Boolean).join('\n\n')
  } else {
    body = replyCardMarkdown({ ...card, set: { ...card.set, title: '' } })
    if (!body && card.set.images) {
      body = listOf(card.set.images)
        .map((img) => `- \`${img}\``)
        .join('\n')
    }
  }
  const rawDoc = body ? `# ${title}\n\n${body}\n` : `# ${title}\n`
  const content = markdownImagesToLinks(rawDoc)
  return {
    title,
    type: 'document',
    entry: CONTENT_ENTRIES.document,
    content,
  }
}

/** Converts a finished reply card into a project Artifact payload (Web HTML, Sheet, or Document). */
export function cardToArtifact(card: ReplyCard, fallbackTitle?: string): BuiltCardArtifact {
  const title = resolveTitle(card, fallbackTitle)
  if (card.type === 'app' && card.raw) {
    const checked = validateGenUiHtml(card.raw)
    if (checked.ok) {
      return { title, type: null, entry: ARTIFACT_ENTRY, content: checked.value }
    }
  }
  if (
    card.head?.length &&
    card.rows.length > 0 &&
    (card.type === 'table' ||
      (card.type === 'chart' &&
        card.head.length >= 2 &&
        card.rows.some((row) => row.slice(1).some(isNumeric))))
  ) {
    const sheet = buildSheetArtifact(card, title)
    if (sheet) return sheet
  }
  return buildDocumentArtifact(card, title)
}
