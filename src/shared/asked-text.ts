// What a request asks for, and the one rule for offering to allow it from a place that shows only
// some lines of it: a notification, a phone's quick options, the island's card.

import { hidesText } from './hidden-text'
import type { ToolEntry } from './thread'

/** The command of a request to run one; null when the agent did not give it. */
export function commandOf(rawInput: string | null | undefined): string | null {
  const command = rawInput?.trim() ?? ''
  // Input with nothing in it is what an agent sends that keeps the command to itself.
  return command === '' || command === '{}' || command === '[]' ? null : rawInput!
}

/** The files a request to change some names, each once. */
export function filesOf(
  tool: Pick<ToolEntry, 'locations'> & Partial<Pick<ToolEntry, 'content'>>,
): string[] {
  const files = new Set(tool.locations.map((location) => location.path))
  for (const item of tool.content ?? []) if (item.type === 'diff') files.add(item.path)
  return [...files]
}

/** How much of what a request would do a place shows; only `whole` may offer to allow it. */
export type Shown = 'whole' | 'missing' | 'hidden' | 'part'

/** `text` is what the request is about, null when not known; `fits` whether the place draws it all. */
export function howShown(text: string | null, fits: boolean): Shown {
  if (text === null) return 'missing'
  if (text.split('\n').some(hidesText)) return 'hidden'
  return fits ? 'whole' : 'part'
}
