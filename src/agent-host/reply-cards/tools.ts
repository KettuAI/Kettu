// The tool an agent makes a card for replies with. What it writes waits until the user keeps it;
// how a card is written is the tool's own answer to a call without arguments, so that sessions
// that never make one are not told of it.

import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import { CARD_LIMITS, OWN_CARDS, type CardOption } from '@shared/market-cards'
import type { Caller } from '../artifacts/tools'
import type { CardDraft, CardDrafts } from './drafts'

export const SAVE_CARD_TOOL = 'save_card'
export const CARD_TOOL_NAMES = [SAVE_CARD_TOOL]

const text = { type: 'string' } as const

export const CARD_TOOLS: Tool[] = [
  {
    name: SAVE_CARD_TOOL,
    title: 'Make a card for replies',
    description:
      'Makes a card of the user\u2019s own for `ui` blocks, or changes one: a page that draws the ' +
      'table of a block, for this reply and later ones. Use it when the user asks to save a ' +
      '`ui app` as a card or to make or change a card. Call it without arguments first: it ' +
      'answers how a card is written. With `id` alone it gives a card as it is.',
    inputSchema: {
      type: 'object',
      properties: {
        id: text,
        name: text,
        description: text,
        use: text,
        columns: { type: 'array', items: text, maxItems: CARD_LIMITS.columns },
        options: {
          type: 'array',
          maxItems: CARD_LIMITS.options,
          items: {
            type: 'object',
            properties: { name: text, about: text },
            required: ['name', 'about'],
          },
        },
        sample: text,
        page: text,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
]

export const isCardToolName = (name: string): boolean => CARD_TOOL_NAMES.includes(name)

const HOW = `# A card for replies

A card draws the table of a \`ui\` block. The page holds how it looks and never what it says: everything it shows comes from the table and the settings above it. Pass \`${SAVE_CARD_TOOL}\` all of these for a new card:

- \`id\`: lowercase letters, digits and hyphens. Replies write it as \`ui ${OWN_CARDS}/<id>\`.
- \`name\`: what the user calls it, in their language, at most ${CARD_LIMITS.nameChars} characters.
- \`description\`: when it helps, one line for the user in their language, at most ${CARD_LIMITS.descriptionChars} characters.
- \`use\`: when agents should draw it: plain English words that complete "when the reply ...", such as "plans tasks with dates", at most ${CARD_LIMITS.useChars} characters.
- \`columns\`: what each column holds, in order, in English, 1 to ${CARD_LIMITS.columns}. Few and simple ones are filled in right.
- \`options\`: settings of its own beside \`title\` and \`note\`, each a \`name\` of lowercase letters and a line \`about\` it. Leave it out when there are none.
- \`sample\`: the inside of a block with real contents: the settings, one per line such as \`title: ...\`, then the Markdown table.
- \`page\`: the HTML, with its style and script in it.

## The page

- \`kettu.card.on('data', draw)\` calls \`draw(d)\` with \`{ title, set, columns, rows, done, value, narrow, language }\`. \`rows\` are arrays of strings, \`set\` holds the settings by name. It is called again for every row while the reply is written, and with \`done: true\` at the end: clear the page and draw it all each time, and bear missing rows and empty cells.
- Read cells by their place. A reply writes the headings in the user's language.
- Kettu shows the title above the page, with the tools to copy and enlarge. Do not draw the title.
- It is as wide as the reply, from 300 to 1100 pixels, and as high as its content. Fold it for \`d.narrow\`; never set a fixed width or scroll.
- Take every color from these variables, which follow light and dark: --text-primary, --text-secondary, --text-tertiary, --bg-surface, --bg-subtle, --border-default, --border-subtle, --link, --success, --warning, --danger, their tints --success-tint, --warning-tint, --danger-tint, and --series-1 to --series-6 for data. Text is 13px by default, small text 12px; leave the font as it is.
- It runs offline: no address, no library, no frame. Put words in with \`textContent\`, never as HTML.
- \`kettu.card.send(text)\` sends a message of the user's, only from their click. \`kettu.card.keep(value)\` remembers a value, which comes back as \`d.value\`.

\`\`\`html
<style>
  .row { display: grid; grid-template-columns: 9em 1fr; gap: 14px; padding: 8px 0; }
  .row + .row { border-top: 1px solid var(--border-subtle); }
  .name { color: var(--text-secondary); }
</style>
<div id="card"></div>
<script>
  const box = document.getElementById('card')
  const el = (className, text = '') => {
    const node = document.createElement('div')
    node.className = className
    node.textContent = text
    return node
  }
  kettu.card.on('data', (d) => {
    box.replaceChildren(...d.rows.map(([name, what]) => {
      const row = el('row')
      row.append(el('name', name), el('what', what))
      return row
    }))
  })
</script>
\`\`\`

## Saving a page you drew as a card

Start from that page: the card has the same layout, only that each word, number and repeated part comes from the table, so that the next question of this kind needs nothing but other rows. Name, use and columns say the kind of thing, not this one case. Its contents of now are the \`sample\`.

To change a card, pass its \`id\` and only what is different.`

const failed = (message: string): CallToolResult => ({
  content: [{ type: 'text', text: message }],
  isError: true,
})

const answer = (message: string): CallToolResult => ({ content: [{ type: 'text', text: message }] })

const FIELDS = ['id', 'name', 'description', 'use', 'sample', 'page'] as const
/** Which argument a file of a card is written from. */
const ARGUMENT: Readonly<Record<string, string>> = {
  'card.json': 'card',
  'card.html': 'page',
  'sample.md': 'sample',
}

class Refusal extends Error {}

function readDraft(input: Record<string, unknown>): CardDraft {
  const known = new Set<string>([...FIELDS, 'columns', 'options'])
  const stray = Object.keys(input).find((key) => !known.has(key))
  if (stray) throw new Refusal(`Unknown argument "${stray}".`)
  const draft: Record<string, unknown> = {}
  for (const field of FIELDS) {
    const value = input[field]
    if (value === undefined) continue
    if (typeof value !== 'string') throw new Refusal(`${field} must be text.`)
    draft[field] = value
  }
  if (typeof draft.id !== 'string') throw new Refusal('id is needed.')
  // Written as a reply names it, it is the same card.
  draft.id = draft.id.replace(new RegExp(`^${OWN_CARDS}/`), '')
  for (const field of ['columns', 'options'] as const) {
    if (input[field] === undefined) continue
    if (!Array.isArray(input[field])) throw new Refusal(`${field} must be a list.`)
    draft[field] = input[field] as string[] | CardOption[]
  }
  return draft as unknown as CardDraft
}

/** The longest page an answer gives in full; a longer one is read from its folder. */
const MAX_PAGE_CHARS = 100_000

export class CardTools {
  constructor(
    private readonly drafts: Pick<CardDrafts, 'read' | 'write'>,
    /** Whether agents draw cards in their replies at all. */
    readonly on: () => boolean,
  ) {}

  async call(caller: Caller, name: string, input: unknown): Promise<CallToolResult> {
    if (name !== SAVE_CARD_TOOL) return failed(`Unknown tool ${name}.`)
    const given = (input ?? {}) as Record<string, unknown>
    if (typeof given !== 'object' || Array.isArray(given)) {
      return failed('The arguments must be an object.')
    }
    if (Object.keys(given).length === 0) return answer(HOW)
    try {
      const draft = readDraft(given)
      if (Object.keys(draft).length === 1) return await this.show(draft.id)
      return await this.write(draft, caller.sessionId)
    } catch (error) {
      if (error instanceof Refusal) return failed(error.message)
      throw error
    }
  }

  private async show(id: string): Promise<CallToolResult> {
    const card = await this.drafts.read(id)
    if (!card) {
      return failed(
        `The user has no card ${OWN_CARDS}/${id} of their own. Call ${SAVE_CARD_TOOL} without ` +
          'arguments to learn how to write one.',
      )
    }
    const page =
      card.page.length > MAX_PAGE_CHARS
        ? `Its page is long: read card.html in ${card.folder}.`
        : `page:\n${card.page}`
    return answer(
      `${OWN_CARDS}/${id}${card.kept ? '' : ', which the user has not kept yet'}\n\n` +
        `${card.manifest.trim()}\n\nsample:\n${card.sample}\n\n${page}`,
    )
  }

  private async write(draft: CardDraft, sessionId: string): Promise<CallToolResult> {
    const outcome = await this.drafts.write(draft, sessionId)
    if (!outcome.ok) {
      const lines = outcome.problems.map(({ path, message }) => {
        const at = Object.hasOwn(ARGUMENT, path) ? ARGUMENT[path]! : path
        return `- ${at}: ${message}`
      })
      return failed(
        `Nothing was saved. Fix these and call ${SAVE_CARD_TOOL} again; without arguments it ` +
          `answers how a card is written.\n${lines.join('\n')}`,
      )
    }
    const { ref, columns } = outcome.card
    return answer(
      `Written, but not kept yet: the user decides that under the card itself. Show it to them ` +
        `now, in your reply: one \`ui ${ref}\` block with its title and a table of ` +
        `${columns.join(' | ')}, filled with what this conversation is about. Say nothing about ` +
        'files or tools. Later sessions draw it by themselves once the user keeps it.',
    )
  }
}
