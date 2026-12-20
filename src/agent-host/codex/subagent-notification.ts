// Passive inter-session completion reports and non-directive notifications sent to Codex are
// wrapped in `<subagent_notification>` so Codex classifies them as contextual user fragments
// instead of new human user turn boundaries (avoiding premature reasoning-token recount and
// auto-compaction). Active follow-up task directives (such as parent-to-child `send_message`
// instructions) are intentionally NOT wrapped so Codex context compaction preserves them as
// authoritative user-turn boundaries instead of subordinating them to the round-1 prompt.

import type { PromptOptions } from '../connection'

const OPEN = '<subagent_notification>'
const CLOSE = '</subagent_notification>'

/**
 * Whether Codex wire delivery should wrap text inputs in `<subagent_notification>`.
 *
 * Wraps only passive inter-session notifications and completion reports (`interSession: true` with
 * `interSessionKind` omitted or `'notification'`). Leaves human prompts and active follow-up task
 * directives (`interSessionKind: 'directive'`, e.g. `send_message`) unwrapped so Codex context
 * compaction keeps them as authoritative user-turn instructions.
 */
export function shouldWrapSubagentNotification(
  options?: Pick<PromptOptions, 'interSession' | 'interSessionKind'>,
): boolean {
  return options?.interSession === true && options.interSessionKind !== 'directive'
}

/**
 * Matches Codex's `SubagentNotification::matches_text` (`matches_marked_text`): case-insensitive
 * `<subagent_notification>` prefix after leading whitespace and `</subagent_notification>` suffix
 * before trailing whitespace.
 */
export function isSubagentNotification(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed.length < OPEN.length + CLOSE.length) return false
  return (
    trimmed.slice(0, OPEN.length).toLowerCase() === OPEN &&
    trimmed.slice(-CLOSE.length).toLowerCase() === CLOSE
  )
}

/** Wraps `text` in a single `<subagent_notification>` envelope for Codex wire delivery. */
export function wrapSubagentNotification(text: string): string {
  if (text === '') return text
  return `${OPEN}\n${text}\n${CLOSE}`
}

/** Strips one outer `<subagent_notification>` envelope when replaying or matching Codex history. */
export function unwrapSubagentNotification(text: string): string {
  if (!isSubagentNotification(text)) return text
  const trimmed = text.trim()
  let inner = trimmed.slice(OPEN.length, trimmed.length - CLOSE.length)
  if (inner.startsWith('\r\n')) inner = inner.slice(2)
  else if (inner.startsWith('\n')) inner = inner.slice(1)
  if (inner.endsWith('\r\n')) inner = inner.slice(0, -2)
  else if (inner.endsWith('\n')) inner = inner.slice(0, -1)
  return inner
}
