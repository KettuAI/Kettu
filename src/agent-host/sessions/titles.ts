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

/** Factory Droid's default placeholder title sent before a session has a real title. */
const DROID_PLACEHOLDER_TITLE = 'Start new chat'

/** Whether `title` is Codex's internal `/root` multi-agent node name and must never title a session. */
export function isIgnoredCodexTitle(agentId: AgentId, title: string | null | undefined): boolean {
  return harnessOf(agentId) === 'codex' && typeof title === 'string' && isReservedCodexTitle(title)
}

/** Whether `title` is Factory Droid's non-user-set `"Start new chat"` placeholder title. */
export function isIgnoredDroidTitle(
  agentId: AgentId,
  title: string | null | undefined,
  options?: { byUser?: boolean },
): boolean {
  if (options?.byUser === true) return false
  return (
    harnessOf(agentId) === 'droid' &&
    typeof title === 'string' &&
    title.trim() === DROID_PLACEHOLDER_TITLE
  )
}

/** Whether an upstream session title is an ignored agent placeholder rather than a real title. */
export function isIgnoredUpstreamTitle(
  agentId: AgentId,
  title: string | null | undefined,
  options?: { byUser?: boolean },
): boolean {
  return isIgnoredCodexTitle(agentId, title) || isIgnoredDroidTitle(agentId, title, options)
}
