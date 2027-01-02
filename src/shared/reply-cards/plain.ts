import { mayHoldReplyCards, replyCardFences } from './fences'
import { parseReplyCard, replyCardName } from './parse'
import type { ReplyCard } from './types'

// A card where none can be drawn: a chat channel, a copied or exported reply, a notification. It
// is its title over the table the agent wrote.

function escapeCell(cell: string): string {
  let out = ''
  let slashes = 0
  for (let i = 0; i < cell.length; i++) {
    const ch = cell[i]!
    if (ch === '\\') {
      slashes++
      continue
    }
    if (ch === '|') {
      out += `${'\\'.repeat(slashes * 2 + 1)}|`
      slashes = 0
      continue
    }
    if (slashes > 0) {
      out += '\\'.repeat(slashes)
      slashes = 0
    }
    if (ch === '\r') {
      if (cell[i + 1] === '\n') i++
      out += ' '
    } else if (ch === '\n') {
      out += ' '
    } else {
      out += ch
    }
  }
  if (slashes > 0) out += '\\'.repeat(slashes)
  return out
}

const row = (cells: readonly string[]): string => `| ${cells.map(escapeCell).join(' | ')} |`

export const SAVED_CARD_TABLE_LIMITS = {
  maxCols: 2_048,
  maxRows: 50_000,
  maxCells: 250_000,
  maxBudget: 2 * 1024 * 1024,
} as const

/** Checks a saved card table's dimensions, padded cell count, and character budget. */
export function checkSavedCardTable(
  head: readonly string[],
  rows: readonly (readonly string[])[],
): string | null {
  const { maxCols, maxRows, maxCells, maxBudget } = SAVED_CARD_TABLE_LIMITS
  if (head.length > maxCols) return 'table.head must be a non-empty list of column headers'
  if (rows.length > maxRows) return 'table.rows must be a list of rows'
  const totalRows = rows.length + 1
  let widest = head.length
  if (widest * totalRows > maxCells) return 'table has too many cells'
  let cells = 0
  let budget = 4
  for (const cell of head) {
    cells++
    budget += cell.length + 4
    if (cells > maxCells) return 'table has too many cells'
    if (budget > maxBudget) return 'table exceeds size limit'
  }
  for (const r of rows) {
    if (r.length > maxCols) return 'table.rows entries must be lists of cell strings'
    if (r.length > widest) {
      widest = r.length
      if (widest * totalRows > maxCells) return 'table has too many cells'
    }
    budget += 4
    if (budget > maxBudget) return 'table exceeds size limit'
    for (const cell of r) {
      cells++
      budget += cell.length + 4
      if (cells > maxCells) return 'table has too many cells'
      if (budget > maxBudget) return 'table exceeds size limit'
    }
  }
  return null
}

/** Widest column count across a table's header and rows without spreading row arrays onto the stack. */
export function maxTableColumns(
  head: readonly string[],
  rows: readonly (readonly string[])[],
): number {
  let cols = head.length
  for (const r of rows) {
    if (r.length > cols) cols = r.length
  }
  return cols
}

/** Backtick fence long enough to wrap `raw` without colliding with any backtick run inside it. */
export function codeFenceFor(raw: string): string {
  let len = 3
  for (const match of raw.matchAll(/`+/g)) {
    if (match[0].length + 1 > len) len = match[0].length + 1
  }
  return '`'.repeat(len)
}

/** Serializes a table's header and rows as a GFM Markdown table, preserving empty headers, header-only tables, and every column. */
export function replyTableMarkdown(
  head: readonly string[],
  rows: readonly (readonly string[])[],
): string {
  const rawCols = maxTableColumns(head, rows)
  if (rawCols === 0) return ''
  const cols = Math.min(rawCols, SAVED_CARD_TABLE_LIMITS.maxCols)
  const maxDataRows = Math.max(0, Math.floor(SAVED_CARD_TABLE_LIMITS.maxCells / cols) - 1)
  const safeRows = rows.length > maxDataRows ? rows.slice(0, maxDataRows) : rows
  const pad = (cells: readonly string[]) =>
    row(Array.from({ length: cols }, (_, i) => cells[i] ?? ''))
  return [
    pad(head),
    `|${Array.from({ length: cols }, () => '---').join('|')}|`,
    ...safeRows.map(pad),
  ].join('\n')
}

function table(card: ReplyCard): string {
  const { head, rows } = card
  if (!head || rows.length === 0) return ''
  if (head.every((name) => name === '')) {
    return rows
      .map(([name, state]) => {
        const box = state === 'done' ? '[x] ' : state === 'waiting' ? '[ ] ' : ''
        return `- ${box}${name}`
      })
      .join('\n')
  }
  return replyTableMarkdown(head, rows)
}

/** A card as plain Markdown. */
export function replyCardMarkdown(card: ReplyCard): string {
  const { set, raw } = card
  const parts: string[] = []
  if (set.title) parts.push(`**${set.title}**`)
  if (card.type === 'code' && raw?.trim()) {
    const file = set.file ? `${set.file}\n\n` : ''
    const mark = codeFenceFor(raw)
    parts.push(`${file}${mark}${set.lang ?? ''}\n${raw.replace(/^\n+|\s+$/g, '')}\n${mark}`)
    parts.push(
      card.rows.map((note) => `${note[0]}. ${note.slice(1).filter(Boolean).join(' ')}`).join('\n'),
    )
  } else if (card.type === 'draft' && raw?.trim()) {
    const lines = (['to', 'cc', 'subject'] as const).flatMap((key) =>
      set[key] ? [`${key[0]!.toUpperCase()}${key.slice(1)}: ${set[key]}`] : [],
    )
    if (lines.length > 0) parts.push(lines.join('  \n'))
    parts.push(raw.trim())
  } else if (card.type === 'table' && card.head && card.head.length > 0) {
    parts.push(replyTableMarkdown(card.head, card.rows))
  } else if (card.text) parts.push(card.text.join('\n\n'))
  else parts.push(table(card))
  if (set.note) parts.push(set.note)
  return parts.filter((part) => part !== '').join('\n\n')
}

/** A reply with its cards as plain Markdown; the text itself when it holds none. */
export function withoutReplyCards(markdown: string): string {
  if (!mayHoldReplyCards(markdown)) return markdown
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const fences = replyCardFences(lines)
  if (fences.length === 0) return markdown
  for (const fence of fences.reverse()) {
    const card = parseReplyCard(replyCardName(fence.meta), fence.source, true)
    lines.splice(fence.start, fence.end - fence.start, replyCardMarkdown(card))
  }
  return lines.join('\n')
}
