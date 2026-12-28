// The cards an agent draws in its reply: a fenced `ui <card>` block that holds settings, one per
// line, and then a Markdown table.

/** The core cards built into Kettu; their names are reserved and always available. */
export const BUILT_IN_REPLY_CARD_KINDS = [
  'stats',
  'chart',
  'usage',
  'compare',
  'table',
  'choice',
  'ask',
  'form',
  'app',
] as const
export type BuiltInReplyCardKind = (typeof BUILT_IN_REPLY_CARD_KINDS)[number]

/**
 * Every card Kettu has a native renderer for: the core built-in cards plus legacy kinds kept so
 * earlier replies still render cleanly even when the corresponding Marketplace card is not installed.
 */
export const REPLY_CARD_KINDS = [
  ...BUILT_IN_REPLY_CARD_KINDS,
  'points',
  'checks',
  'steps',
  'facts',
  'links',
  'files',
  'gallery',
  'code',
  'timeline',
  'todo',
  'draft',
] as const
export type ReplyCardKind = (typeof REPLY_CARD_KINDS)[number]

/** The language of a card's fence, as in "```ui chart". */
export const REPLY_CARD_LANGUAGE = 'ui'

/** When agents draw cards in replies: when one fits, when the user asks for one, or never. */
export const REPLY_CARD_MODES = ['auto', 'ask', 'off'] as const
export type ReplyCardMode = (typeof REPLY_CARD_MODES)[number]

export interface ReplyCard {
  /** One of `REPLY_CARD_KINDS`, or `<author>/<card>` for one from the Marketplace. */
  type: string
  /** The settings, by lower-case name. */
  set: Readonly<Record<string, string>>
  /** The `out:` lines of a form: `Label (unit) = expression`. */
  outs: readonly string[]
  /** The names of the table's columns; null until the header row is whole. */
  head: readonly string[] | null
  /** Rows of the table. A row counts once its line is whole, so half a row never shows. */
  rows: readonly (readonly string[])[]
  /** What `code`, `draft` and `app` carry as it is. */
  raw: string | null
  /** The lines of a finished block that no table could be read from. */
  text: readonly string[] | null
  /** Whether the block is finished. */
  done: boolean
}

export function isBuiltInReplyCardKind(type: string): type is BuiltInReplyCardKind {
  return (BUILT_IN_REPLY_CARD_KINDS as readonly string[]).includes(type)
}

export function isReplyCardKind(type: string): type is ReplyCardKind {
  return (REPLY_CARD_KINDS as readonly string[]).includes(type)
}
