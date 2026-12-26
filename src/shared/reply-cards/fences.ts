import { REPLY_CARD_LANGUAGE } from './types'

// Finds the cards' fences in a reply's Markdown.

const OPENS = new RegExp(`^ {0,3}(\`{3,}|~{3,})[ \\t]*${REPLY_CARD_LANGUAGE}(?:[ \\t]+(.*))?$`, 'i')
/** A quick no for the replies without any card. */
const MAY_HOLD = new RegExp(`(?:\`{3}|~{3})[ \\t]*${REPLY_CARD_LANGUAGE}(?:[ \\t]|$)`, 'im')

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
  const fences: ReplyCardFence[] = []
  for (let i = 0; i < lines.length; i++) {
    const other = /^ {0,3}(`{3,}|~{3,})/.exec(lines[i]!)
    if (!other) continue
    const mark = other[1]!
    const closes = new RegExp(`^ {0,3}${mark[0] === '`' ? '`' : '~'}{${mark.length},}[ \\t]*$`)
    let end = i + 1
    while (end < lines.length && !closes.test(lines[end]!)) end++
    const card = OPENS.exec(lines[i]!)
    if (card) {
      fences.push({
        meta: card[2]?.trim() ?? '',
        source: lines.slice(i + 1, end).join('\n'),
        closed: end < lines.length,
        start: i,
        end: Math.min(lines.length, end + 1),
      })
    }
    i = end
  }
  return fences
}

const NOTES_HEAD = /^\|\s*(?:mark|line|标记|标号|行|印)[^|]*\|/i

/**
 * Models often write the notes of a `ui code` card as a table after the block instead of in it.
 * This puts such a table back into the block.
 */
export function joinCodeNotes(markdown: string): string {
  if (!/(?:`{3}|~{3})[ \t]*ui[ \t]+code/i.test(markdown)) return markdown
  const lines = markdown.split('\n')
  const fences = replyCardFences(lines).filter(
    (fence) => fence.closed && /^code\b/i.test(fence.meta) && !/^\|/m.test(fence.source),
  )
  for (const fence of fences.reverse()) {
    let from = fence.end
    while (from < lines.length && lines[from]!.trim() === '') from++
    if (!NOTES_HEAD.test(lines[from] ?? '')) continue
    let to = from
    while (to < lines.length && /^\|/.test(lines[to]!)) to++
    const notes = lines.splice(from, to - from)
    const [close] = lines.splice(fence.end - 1, 1)
    lines.splice(fence.end - 1, 0, ...notes, close!)
  }
  return lines.join('\n')
}
