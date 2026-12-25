import type { ReplyCardMode } from './types'

// What an agent is told about the cards it can draw in a reply. The wording was tried on real
// questions with a large and a small model: one list of situations, each with its card, draws far
// more often than a description of the format, and a separate list for further cards is skipped.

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
  'Draw cards right in your reply: a fenced `ui` block is shown as one. First its settings, one ' +
  'per line, then its data as a Markdown table.'

const BUILT_IN = [
  'compares three or more numbers, or shows a trend: ui chart (kind: bar, column, line, area, stacked, share, scatter)',
  'gives two to four headline figures: ui stats (Name | Value | Change)',
  'says how much of a limit is used: ui usage (What | Used | Limit | Note)',
  'lists findings, causes or features, each with a line of its own: ui points (Point | Why | Figure)',
  'gives the details of one thing, such as a server, an order or a setup: ui facts (Name | Value)',
  'points to pull requests, issues, pages or sources: ui links (Name | URL | State | Note)',
  'says which files changed: ui files (Path | +added \u2212removed | Note)',
  "tells what happened when, or a day's schedule: ui timeline (Time or 09:00-10:00 | What | Detail | State)",
  'reports tests, checks or a review: ui checks (Name | State | Detail)',
  'shows how far staged work has come: ui steps (Step | State | Detail)',
  'weighs options, or shows before and after: ui compare (best: the one you suggest)',
  'shows pictures you made or took: ui gallery (File | Caption)',
  'explains a few lines of code: ui code (the code itself, "// (1)" at the end of a line you explain, then Mark | Note)',
  'leaves the user things only they can do: ui todo (What | How, a command as `$ \u2026`)',
  'hands over words to send or publish: ui draft (to, subject; then --- and the text)',
  'leaves the user to pick one of several ways: ui choice (Option | Why | Cost)',
  'asks the user two or more things: ui ask (Question | Options, with commas | Suggested)',
  'rests on values the user may want to change: ui form (Name | Value | Unit)',
]

const APP =
  'explains something best seen moving, or needs a picture none of these draws: ui app (one ' +
  "self-contained HTML page as the block's text)"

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
      ? 'Use one without being asked when the reply'
      : 'Use one only when the user asks for a card, a chart, a table or a picture and the reply'
  const end =
    mode === 'auto'
      ? 'Put the conclusion in the title. Skip it for a short answer or a single number; never ' +
        'more than two in a reply.'
      : 'Put the conclusion in the title.'
  return `${INTRO}\n${use}\n${list}\n${end}\n\n${EXAMPLE}`
}
