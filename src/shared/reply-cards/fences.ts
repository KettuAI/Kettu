import { REPLY_CARD_LANGUAGE } from './types'

// Finds the cards' fences in a reply's Markdown.

const OPENS = new RegExp(`^ {0,3}(\`{3,}|~{3,})[ \\t]*${REPLY_CARD_LANGUAGE}(?:[ \\t]+(.*))?$`, 'i')
/** A quick no for the replies without any card. */
const MAY_HOLD = new RegExp(`(?:\`{3}|~{3})[ \\t]*${REPLY_CARD_LANGUAGE}(?:[ \\t]|\\r|$)`, 'im')

export function mayHoldReplyCards(markdown: string): boolean {
  return MAY_HOLD.test(markdown)
}

export interface ReplyCardFence {
  /** The words after `ui` on the fence's first line. */
  meta: string
  source: string
  closed: boolean
  /** The lines the fence takes, its marks included: from `start` up to `end`. */
  start: number
  end: number
}

/** The cards' fences in order; other fences are passed over, so a card shown as code stays code. */
export function replyCardFences(lines: readonly string[]): ReplyCardFence[] {
  const clean = lines.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
  const fences: ReplyCardFence[] = []
  for (let i = 0; i < clean.length; i++) {
    const other = /^ {0,3}(`{3,}|~{3,})/.exec(clean[i]!)
    if (!other) continue
    const mark = other[1]!
    const closes = new RegExp(`^ {0,3}${mark[0] === '`' ? '`' : '~'}{${mark.length},}[ \\t]*$`)
    let end = i + 1
    while (end < clean.length && !closes.test(clean[end]!)) end++
    const card = OPENS.exec(clean[i]!)
    if (card) {
      fences.push({
        meta: card[2]?.trim() ?? '',
        source: clean.slice(i + 1, end).join('\n'),
        closed: end < clean.length,
        start: i,
        end: Math.min(clean.length, end + 1),
      })
    }
    i = end
  }
  return fences
}

const NOTES_HEAD = /^\|\s*(?:(?:marks?|lines?|no)\b|#(?=\s|\|)|标记|标号|标注|行|印)[^|]*\|/i
const PIPE_RULE_ROW = /^\|\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/
const TABLE_RULE_ROW =
  /^\s*(?:\|\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\||\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?)\s*$/
const CARD_SETTING = /^[a-z]+:\s*(.*)$/i
const IMAGE_SETTING = /^images:\s*\S/i
const NOTE_MARK_CELL = /^(?:(?:line|mark|step|no\.?|#|l|第)\s*)?[(（]?\d{1,3}[)）.]?\s*行?$/i
const TRAILING_NOTE_SETTING = /^note:\s*/i

function pipeCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\||(?<!\\)\|$/g, '')
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim())
}

function isTrailingCodeNotes(lines: readonly string[], start: number, done: boolean): boolean {
  const head = lines[start]!
  const headCells = pipeCells(head)
  if (headCells.length < 2) return false
  const named = NOTES_HEAD.test(head)

  let i = start + 1
  const hasRule = i < lines.length && PIPE_RULE_ROW.test(lines[i]!)
  if (hasRule) i++

  const dataRows: string[][] = []
  let partialPipe = false
  for (; i < lines.length; i++) {
    const line = lines[i]!
    if (line.trim() === '') break
    if (/^\|/.test(line)) {
      const partial = !done && i === lines.length - 1
      if (
        partial &&
        (PIPE_RULE_ROW.test(line) || /^\|\s*[-:|\s]*$/.test(line) || pipeCells(line).length < 2)
      ) {
        partialPipe = true
        continue
      }
      if (PIPE_RULE_ROW.test(line)) return false
      const cells = pipeCells(line)
      if (cells.length < 2) return false
      dataRows.push(cells)
      continue
    }
    if (TRAILING_NOTE_SETTING.test(line)) break
    return false
  }
  for (; i < lines.length; i++) {
    const line = lines[i]!
    if (line.trim() !== '' && !TRAILING_NOTE_SETTING.test(line)) return false
  }

  if (named) {
    if (hasRule || dataRows.length > 0) return true
    if (!done && (start === lines.length - 1 || partialPipe)) return /\|\s*$/.test(head)
    return false
  }

  if (!hasRule || dataRows.length === 0) return false
  return dataRows.every((cells) => NOTE_MARK_CELL.test(cells[0] ?? ''))
}

/**
 * Finds the start line of a `ui code` card's trailing notes table at or after `from`, or -1 when
 * the lines are code (including lines starting with `|`).
 */
export function findCodeNotes(lines: readonly string[], from: number, done: boolean): number {
  let hasCode = false
  for (let i = from; i < lines.length; i++) {
    const line = lines[i]!
    if (hasCode && /^\|/.test(line) && isTrailingCodeNotes(lines, i, done)) return i
    if (line.trim() !== '') hasCode = true
  }
  return -1
}

function fenceCardName(meta: string): string {
  return /^\s*@?([\w-]+(?:\/[\w.-]+)?)/.exec(meta)?.[1]?.toLowerCase() ?? 'table'
}

/** Whether a card block holds at least one setting and no rows or other content lines. */
function hasSettingsWithoutRows(source: string): boolean {
  let hasSetting = false
  for (const line of source.split('\n')) {
    if (line.trim() === '') continue
    if (!CARD_SETTING.test(line) || IMAGE_SETTING.test(line)) return false
    hasSetting = true
  }
  return hasSetting
}

/** End line (exclusive) of a Markdown table starting at `from`, or -1 when `from` is not a table. */
function trailingTableEnd(lines: readonly string[], from: number): number {
  const head = lines[from]
  const rule = lines[from + 1]
  if (!head || !rule) return -1
  const minCells = /^\s*\|/.test(head) ? 1 : 2
  if (!head.includes('|') || pipeCells(head).length < minCells) return -1
  if (!rule.includes('|') || !TABLE_RULE_ROW.test(rule)) return -1
  let to = from + 2
  while (to < lines.length) {
    const line = lines[to]!
    if (line.trim() === '' || /^ {0,3}(?:`{3,}|~{3,})/.test(line)) break
    if (!line.includes('|') || TABLE_RULE_ROW.test(line) || pipeCells(line).length < minCells) break
    to++
  }
  return to > from + 2 ? to : -1
}

/**
 * Pulls a trailing table written immediately after a finished card block back into the block:
 * - For `ui code`, pulls a trailing notes table when the block has no notes yet.
 * - For any table-taking card (excluding `code`, `draft`, and `app`), pulls a trailing Markdown
 *   table when the block has settings but no rows and only blank lines lie between them.
 */
export function joinCodeNotes(markdown: string): string {
  if (!mayHoldReplyCards(markdown)) return markdown
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const fences = replyCardFences(lines).filter((fence) => fence.closed)
  let changed = false
  for (const fence of fences.reverse()) {
    const name = fenceCardName(fence.meta)
    let from = fence.end
    while (from < lines.length && lines[from]!.trim() === '') from++
    if (name === 'code') {
      if (findCodeNotes(fence.source.split('\n'), 0, true) >= 0) continue
      if (!NOTES_HEAD.test(lines[from] ?? '')) continue
      let to = from
      while (to < lines.length && /^\|/.test(lines[to]!)) to++
      const notes = lines.splice(from, to - from)
      const [close] = lines.splice(fence.end - 1, 1)
      lines.splice(fence.end - 1, 0, ...notes, close!)
      changed = true
      continue
    }
    if (name === 'draft' || name === 'app') continue
    if (!hasSettingsWithoutRows(fence.source)) continue
    const to = trailingTableEnd(lines, from)
    if (to < 0) continue
    const table = lines.splice(from, to - from)
    if (from > fence.end) lines.splice(fence.end, from - fence.end)
    const [close] = lines.splice(fence.end - 1, 1)
    lines.splice(fence.end - 1, 0, ...table, close!)
    changed = true
  }
  return changed ? lines.join('\n') : markdown
}
