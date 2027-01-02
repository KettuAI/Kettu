import type { ReplyCardMode } from './types'

// What an agent is told about the cards it can draw in a reply. Plain Markdown is the default:
// a card answers a question about data or asks for a choice, and never reports finished work, which
// is where agents reach for one after every task.

/** A card from the Marketplace as the list names it. */
export interface ReplyCardOffer {
  /** `<author>/<card>`. */
  name: string
  /** When to use it, as in "plans tasks with dates". */
  when: string
  columns: readonly string[]
}

/** Further cards only make the list longer to read, so a session is told of at most this many. */
export const MAX_REPLY_CARD_OFFERS = 10

const INTRO =
  'Default to plain Markdown. A fenced `ui` card (settings one per line, then a Markdown table) is ' +
  'the exception: only when what the user asked for is itself data to look at or a choice to make, ' +
  'and its cells stay short.'

const LEGACY_CARD_PREFIX =
  /(?:Draw cards right in your reply: a fenced `ui` block|Default to plain Markdown\. Most replies need zero cards\. Only draw a fenced `ui` card)/
const LEADING_GUIDE = /^\s*<(kettu-guide|diagram-note)>([\s\S]*?)<\/\1>/

const BUILT_IN = [
  'answers a question about data with four or more numbers to compare, or a trend: ui chart (kind: bar, column, line, area, stacked, share, scatter)',
  'answers a question about figures with 2 to 4 short numbers, never sentences: ui stats (Name | Value | Change)',
  'answers how much of a quota, capacity or budget is used: ui usage (What | Used | Limit | Note)',
  'weighs 2 to 4 substantial options across dimensions: ui compare (best: the one you suggest)',
  'ends by asking the user to pick one of 2 to 4 concrete options: ui choice (Option | Why | Cost)',
  'asks the user two or more quick multiple-choice questions at once: ui ask (Question | Options, with commas | Suggested)',
  'lets the user try out values they want to tune: ui form (Name | Value | Unit)',
]

const APP =
  'was asked for a live interactive or bespoke visual that no card above draws: ' +
  "ui app (one self-contained HTML page as the block's text)"

const RULES_AUTO =
  'Never wrap up work with a card. What you did or changed, test, build and check results, links, ' +
  'issue and pull request states, key points and next steps are Markdown text, unless an ' +
  'installed card above is made for exactly that. Use only the cards listed here, even when an ' +
  'earlier reply drew another. At most one card in a reply, with the conclusion in its title. ' +
  'Show each result once: no Markdown table of the same data and no self-check screenshots.'

const RULES_ASK =
  'Use only the cards listed here, with the conclusion in the title. Show each result once, and ' +
  'never wrap up work or list changed files with a card.'

const EXAMPLE = `\`\`\`ui chart
title: Search is ten times faster
kind: bar
unit: ms
base: Before
| Page | Before | After |
|---|---|---|
| Search | 1900 | 180 |
\`\`\``

const oneLine = (text: string, most: number): string =>
  text.replace(/\s+/g, ' ').trim().slice(0, most)

/** The paragraph for an agent's instructions; empty when cards are off. */
export function replyCardsPrompt(
  mode: ReplyCardMode,
  offers: readonly ReplyCardOffer[] = [],
): string {
  if (mode === 'off') return ''
  const more = offers
    .slice(0, MAX_REPLY_CARD_OFFERS)
    .map(
      ({ name, when, columns }) =>
        `${oneLine(when, 120)}: ui ${name} (${oneLine(columns.join(' | '), 120)})`,
    )
  const list = [...BUILT_IN, ...more, APP].map((line) => `- ${line}`).join('\n')
  const use =
    mode === 'auto'
      ? 'Draw one only when the reply'
      : 'Use a card only when the user explicitly asks for a card, chart, comparison or ' +
        'interactive control, and the reply'
  const end = mode === 'auto' ? RULES_AUTO : RULES_ASK
  return `${INTRO}\n${use}\n${list}\n${end}\n\n${EXAMPLE}`
}

export const hasReplyCardsPrompt = (text: string): boolean =>
  text.includes(INTRO) || LEGACY_CARD_PREFIX.test(text)

export const leadingGuideReplyCards = (text: string | null | undefined): boolean | null => {
  const guide = text ? LEADING_GUIDE.exec(text)?.[2] : undefined
  return guide === undefined ? null : hasReplyCardsPrompt(guide)
}
