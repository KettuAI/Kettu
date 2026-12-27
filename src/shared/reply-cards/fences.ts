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

/**
 * Models often write the notes of a `ui code` card as a table after the block instead of in it.
 * This puts such a table back into the block.
 */
export function joinCodeNotes(markdown: string): string {
  if (!/(?:`{3}|~{3})[ \t]*ui[ \t]+code/i.test(markdown)) return markdown
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const fences = replyCardFences(lines).filter(
    (fence) =>
      fence.closed &&
      /^code\b/i.test(fence.meta) &&
      findCodeNotes(fence.source.split('\n'), 0, true) < 0,
  )
  let changed = false
  for (const fence of fences.reverse()) {
    let from = fence.end
    while (from < lines.length && lines[from]!.trim() === '') from++
    if (!NOTES_HEAD.test(lines[from] ?? '')) continue
    let to = from
    while (to < lines.length && /^\|/.test(lines[to]!)) to++
    const notes = lines.splice(from, to - from)
    const [close] = lines.splice(fence.end - 1, 1)
    lines.splice(fence.end - 1, 0, ...notes, close!)
    changed = true
  }
  return changed ? lines.join('\n') : markdown
}
