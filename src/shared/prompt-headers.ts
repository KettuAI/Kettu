// The blocks Kettu writes at the start of a session's first message, ahead of the user's own
// words: a Bot's Routine run, channel or webhook work, and a Bot's work rules. They are for the
// agent, so no title may show them.

// All but the work rules always carry attributes, whose values may hold any character. A tag
// without them is a person's own text.
const HEADER_BLOCK =
  /^\s*<(?:(kettu-(?:bot-routine|external-trigger|webhook-request|webhook))\s[\s\S]*?<\/\1>|kettu-bot-work(?:-rules)?>[\s\S]*?<\/kettu-bot-work(?:-rules)?>)\s*/

const HEADER_TAG =
  /^\s*<kettu-(?:(?:bot-routine|external-trigger|webhook-request|webhook)(?:\s|$)|bot-work(?:-rules)?(?:>|$))/

const BOT_ROUTINE_TAG = /^\s*<kettu-bot-routine bot="/

/** The text without the whole header blocks at its start; the same string when it has none. */
export function stripPromptHeaders(text: string): string {
  let rest = text
  while (HEADER_TAG.test(rest)) {
    const next = rest.replace(HEADER_BLOCK, '')
    if (next === rest) break
    rest = next
  }
  return rest
}

/** Whether the text starts with a header block, whole or cut. */
export function startsWithPromptHeader(text: string): boolean {
  return HEADER_TAG.test(text)
}

/** Whether `text` is a `<kettu-bot-work-rules>` block carrying explicit non-worktree work rules. */
export function isBotWorkRulesContext(text: string | null | undefined): boolean {
  if (typeof text !== 'string') return false
  const trimmed = text.trim()
  return trimmed.startsWith('<kettu-bot-work-rules>') && trimmed.endsWith('</kettu-bot-work-rules>')
}

/** Whether a title was cut from the first message of a Bot's Routine run. */
export function isBotRoutineTitle(title: string | null | undefined): boolean {
  return typeof title === 'string' && BOT_ROUTINE_TAG.test(title)
}
