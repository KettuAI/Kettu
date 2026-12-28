import type { ReplyCardMode } from './types'

// What an agent is told about the cards it can draw in a reply. Plain Markdown is the default:
// only the core visual and interactive cards are listed alongside any installed Marketplace cards,
// with explicit restraint against routine prose wrapping, duplicate views, and turn-diff clutter.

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
  'Default to plain Markdown. Most replies need zero cards. Only draw a fenced `ui` card ' +
  '(settings one per line, then a Markdown table) when a visual or interactive card is clearly ' +
  'better than Markdown and its cells stay short and scannable.'

const BUILT_IN = [
  'compares three or more numbers or shows a trend worth charting: ui chart (kind: bar, column, line, area, stacked, share, scatter)',
  'highlights 2 to 4 short numeric KPIs (numbers, never sentences): ui stats (Name | Value | Change)',
  'shows how much of a quota, capacity or budget is used: ui usage (What | Used | Limit | Note)',
  'weighs 2 to 4 substantial options across dimensions: ui compare (best: the one you suggest)',
  'asks the user to pick one of 2 to 4 concrete options at the end of a reply: ui choice (Option | Why | Cost)',
  'asks the user two or more quick multiple-choice questions at once: ui ask (Question | Options, with commas | Suggested)',
  'lets the user tweak parameters or preview live calculated values: ui form (Name | Value | Unit)',
]

const APP =
  'needs a live interactive or bespoke visual that no card above draws and clearly beats text: ' +
  "ui app (one self-contained HTML page as the block's text)"

const RULES_AUTO =
  'Put the conclusion in the title. At most one card in a reply (two only when two distinct ' +
  'visuals truly earn their space). Never use a card for files edited in this turn (Kettu ' +
  'already shows the turn diff). Keep routine prose, bullet lists, links, code snippets, and ' +
  'brief test/check recaps in plain Markdown unless an installed card above specifically fits ' +
  'and renders cleanly. Show each result once: do not repeat a card as a Markdown table or ' +
  'attach redundant or self-check screenshots. Skip the card whenever values are long prose or ' +
  'Markdown reads cleaner.'

const RULES_ASK =
  'Put the conclusion in the title. Show each result once, never replace Kettu\u2019s native ' +
  'turn diff with a card, and skip a card whenever plain Markdown reads cleaner.'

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
      ? 'Use a card sparingly \u2014 only when the reply'
      : 'Use a card only when the user explicitly asks for a card, chart, comparison or ' +
        'interactive control, and the reply'
  const end = mode === 'auto' ? RULES_AUTO : RULES_ASK
  return `${INTRO}\n${use}\n${list}\n${end}\n\n${EXAMPLE}`
}
