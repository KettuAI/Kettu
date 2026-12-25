import { stripPromptHeaders } from '@shared/prompt-headers'
import { harnessOf, stripLegacyBotContext, type AgentId, type UserContent } from '@shared/thread'
import { isReservedCodexTitle } from '../codex/mapper'
import { titleWithoutAhead } from '../session-updates'

const TITLE_LENGTH = 60

export function fallbackTitle(content: readonly UserContent[]): string | null {
  for (const item of content) {
    if (item.type !== 'text') continue
    const text = stripPromptHeaders(stripLegacyBotContext(item.text))
    const lines = text.split('\n').flatMap((line) => line.trim() || [])
    // What is said of a passage names it better than the passage.
    const line = lines.find((one) => !one.startsWith('>')) ?? lines[0]?.replace(/^[>\s]+/, '') ?? ''
    if (line === '') continue
    const chars = Array.from(line)
    return chars.length > TITLE_LENGTH ? chars.slice(0, TITLE_LENGTH).join('').trimEnd() : line
  }
  return null
}

/** Strips any leading Kettu preamble tag from a stored or agent-supplied session title. */
export function sanitizedTitle(title: string | null): string | null {
  if (title === null) return null
  const cleaned = titleWithoutAhead(title)
  return cleaned === '' ? null : cleaned
}

/** Whether `title` is Codex's internal `/root` multi-agent node name and must never title a session. */
export function isIgnoredCodexTitle(agentId: AgentId, title: string | null | undefined): boolean {
  return harnessOf(agentId) === 'codex' && typeof title === 'string' && isReservedCodexTitle(title)
}
