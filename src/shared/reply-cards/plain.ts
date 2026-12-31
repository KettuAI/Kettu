import { joinCodeNotes, mayHoldReplyCards, replyCardFences } from './fences'
import { parseReplyCard, replyCardName } from './parse'
import type { ReplyCard } from './types'

// A card where none can be drawn: a chat channel, a copied or exported reply, a notification. It
// is its title over the table the agent wrote.

const row = (cells: readonly string[]): string =>
  `| ${cells.map((cell) => cell.replace(/(?<!\\)\|/g, '\\|')).join(' | ')} |`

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
  return [row(head), `|${head.map(() => '---').join('|')}|`, ...rows.map(row)].join('\n')
}

/** A card as plain Markdown. */
export function replyCardMarkdown(card: ReplyCard): string {
  const { set, raw } = card
  const parts: string[] = []
  if (set.title) parts.push(`**${set.title}**`)
  if (card.type === 'code' && raw?.trim()) {
    const file = set.file ? `${set.file}\n\n` : ''
    const mark = '`'.repeat(Math.max(3, ...[...raw.matchAll(/`+/g)].map((m) => m[0].length + 1)))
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
  } else if (card.text) parts.push(card.text.join('\n\n'))
  else parts.push(table(card))
  if (set.note) parts.push(set.note)
  return parts.filter((part) => part !== '').join('\n\n')
}

/** A reply with its cards as plain Markdown; the text itself when it holds none. */
export function withoutReplyCards(markdown: string): string {
  if (!mayHoldReplyCards(markdown)) return markdown
  const lines = joinCodeNotes(markdown).replace(/\r\n?/g, '\n').split('\n')
  const fences = replyCardFences(lines)
  if (fences.length === 0) return markdown
  for (const fence of fences.reverse()) {
    const card = parseReplyCard(replyCardName(fence.meta), fence.source, true)
    lines.splice(fence.start, fence.end - fence.start, replyCardMarkdown(card))
  }
  return lines.join('\n')
}
