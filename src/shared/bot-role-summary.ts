import { BOT_DESCRIPTION_CHARS, type Bot, type BotChanges } from './bots'
import { cutText } from './whole-text'

const HEADING = /^#{1,6}(\s|$)/
const RULE = /^([-=*_])(\s*\1){2,}$/
const MARKER = /^(?:>\s*|[-*+]\s+|\d+[.)]\s+)+/
/** A full stop ends a sentence only before a space, so versions and file names stay whole. */
const SENTENCE_END = /[。．!?！？]|\.(?=\s|$)/

/** A draft of a Bot's description: its role's first sentence, past headings and blank lines. */
export function roleSummary(role: string): string {
  for (const raw of role.split(/\r\n?|\n/)) {
    const line = raw.trim()
    if (line === '' || HEADING.test(line) || RULE.test(line)) continue
    const text = line.replace(MARKER, '').trim()
    if (text === '') continue
    const end = text.search(SENTENCE_END)
    return cutText(end === -1 ? text : text.slice(0, end + 1), BOT_DESCRIPTION_CHARS).trim()
  }
  return ''
}

/**
 * The description after a change: only the one the change gives. A new role fills it when the Bot
 * never had one, not when it was emptied on purpose.
 */
export function describedBy(bot: Bot, changes: BotChanges): Bot {
  if (changes.description !== undefined) {
    const next: Bot = { ...bot }
    next.description = cutText(changes.description.trim(), BOT_DESCRIPTION_CHARS)
    if (next.description === '') next.descriptionCleared = true
    else delete next.descriptionCleared
    return next
  }
  if (changes.roleMarkdown === undefined || bot.description || bot.descriptionCleared) return bot
  return { ...bot, description: roleSummary(changes.roleMarkdown) }
}
