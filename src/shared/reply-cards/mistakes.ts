// Detects `ui` reply card blocks that could not be rendered as their requested card and fell back
// to a plain table or text, so the host can tell the agent once with the next message.

import { validateGenUiHtml } from '../genui'
import { mayHoldReplyCards, replyCardFences } from './fences'
import { listOf, parseReplyCard, replyCardName } from './parse'
import { isReplyCardKind, type ReplyCard } from './types'

function hasNumbersAfterFirst(card: ReplyCard): boolean {
  return card.rows.some((row) => row.slice(1).some((cell) => /\d/.test(cell)))
}

/**
 * Whether a parsed, finished built-in card lacks the columns or values its renderer requires and
 * must fall back to a plain table instead of rendering empty chrome.
 */
export function fallsBackToTable(card: ReplyCard): boolean {
  if (!card.done || card.text !== null) return false
  switch (card.type) {
    case 'chart':
      return card.rows.length > 0 && !hasNumbersAfterFirst(card)
    case 'stats':
      return (
        !card.head || card.head.length < 2 || card.rows.every((row) => (row[1] ?? '').trim() === '')
      )
    case 'usage':
      return !card.head || card.head.length < 2 || !card.rows.some((row) => /\d/.test(row[1] ?? ''))
    case 'compare':
      return listOf(card.set.images).length < 2 && (!card.head || card.head.length < 3)
    case 'ask':
      return (
        !card.head || card.head.length < 2 || card.rows.every((row) => (row[1] ?? '').trim() === '')
      )
    case 'form':
      return !card.head || card.head.length < 2
    default:
      return false
  }
}

/**
 * Explains what was wrong with a finished `ui` block when it fell back to a table or plain text,
 * or returns null when the block was valid.
 */
export function replyCardMistake(
  name: string,
  card: ReplyCard,
  knownRefs?: ReadonlySet<string>,
): string | null {
  if (!card.done) return null
  if (card.type === 'app') {
    const html = (card.raw ?? '').trim()
    return validateGenUiHtml(html).ok
      ? null
      : '`ui app` had empty or invalid HTML; write one self-contained HTML page.'
  }
  if (card.text !== null) {
    return (
      `\`ui ${name}\` had no readable Markdown table and fell back to plain text; ` +
      'put settings one per line followed by a Markdown table (`| Column | Column |` and rows).'
    )
  }
  if (card.type.includes('/')) {
    if (knownRefs && !knownRefs.has(card.type)) {
      return (
        `\`ui ${card.type}\` is not installed and fell back to its table; ` +
        'use only the card types listed in your instructions.'
      )
    }
    return null
  }
  if (!isReplyCardKind(card.type)) {
    return (
      `\`ui ${name}\` is not a known card type and fell back to its table; ` +
      'use only the card types listed in your instructions.'
    )
  }
  if (!fallsBackToTable(card)) return null
  switch (card.type) {
    case 'chart':
      return '`ui chart` had no numeric values after the first column and fell back to its table.'
    case 'stats':
      return '`ui stats` needs `Name | Value` columns with values in the second column and fell back to its table.'
    case 'usage':
      return '`ui usage` needs numeric usage values in the second column (`What | Used | Limit | Note`) and fell back to its table.'
    case 'compare':
      return '`ui compare` needs at least two option columns after the first column and fell back to its table.'
    case 'ask':
      return '`ui ask` needs `Question | Options` columns with options in the second column and fell back to its table.'
    case 'form':
      return '`ui form` needs `Name | Value | Unit` or `Name | Key | Control | Value` columns and fell back to its table.'
    default:
      return null
  }
}

export interface ReplyCardMistakeOptions {
  installed?: (name: string) => string | null
  knownRefs?: ReadonlySet<string>
}

const MAX_MISTAKES = 5

/** Lists unique explanations for any closed `ui` card blocks in `markdown` that fell back. */
export function replyCardMistakes(
  markdown: string,
  options: ReplyCardMistakeOptions = {},
): string[] {
  if (!mayHoldReplyCards(markdown)) return []
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const seen = new Set<string>()
  for (const fence of replyCardFences(lines)) {
    if (!fence.closed) continue
    const name = replyCardName(fence.meta)
    const card = parseReplyCard(name, fence.source, true, options.installed)
    const mistake = replyCardMistake(name, card, options.knownRefs)
    if (mistake && !seen.has(mistake)) {
      seen.add(mistake)
      if (seen.size >= MAX_MISTAKES) break
    }
  }
  return [...seen]
}
