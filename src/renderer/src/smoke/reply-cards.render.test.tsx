// The cards an agent draws in its reply: each kind whole, at every stage of being written, and in
// the plain form, in both languages. A block of one comes from a model, so any of it may be odd.
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { Fragment } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { REPLY_CARD_KINDS } from '@shared/reply-cards'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { Markdown } from '@renderer/features/session/markdown'
import ReplyCardView from '@renderer/features/session/reply-cards/reply-card'
import { applyLanguage } from '@renderer/lib/i18n'
import { CARD_SAMPLES } from '../../../../tools/fake-agent/card-samples'
import { mountGuard, seedStores, settle } from './fixtures'

let guard: ReturnType<typeof mountGuard>

beforeEach(async () => {
  seedStores()
  await settle()
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  guard.restore()
})

const BLOCK = /```ui (\S+)\n([\s\S]*?)\n```/g
const samples = Object.values(CARD_SAMPLES).flatMap((reply) =>
  [...reply.matchAll(BLOCK)].map(([, name, source]) => ({ name: name!, source: source! })),
)

/** What a model gets wrong: no table, no rows, a short row, a long one, words where numbers go. */
const ODD = [
  '',
  'title: Only a title',
  'just some words\nand more of them',
  '| A |\n|---|',
  '| A | B | C |\n|---|---|---|\n| one |\n| one | two | three | four | five |',
  'kind: nonsense\nbest: nothing\nout: x = y +\n| A | B |\n|---|---|\n| | |\n| - | n/a |',
  '| A | B |\n|---|---|\n| x | -5 |\n| y | 0 |\n| z | 99999999999999 |',
]

function show(name: string, source: string, done: boolean, plain = false) {
  return (
    <TooltipProvider>
      <ReplyCardView name={name} source={source} done={done} sessionId="s1" plain={plain} />
    </TooltipProvider>
  )
}

describe.each(['en', 'zh-CN'] as const)('reply cards in %s', (language) => {
  beforeEach(() => applyLanguage(language))

  it('has a sample of every kind, and of a card that is not installed', () => {
    const kinds = [...REPLY_CARD_KINDS, 'kettu-labs/gantt']
    expect(new Set(samples.map(({ name }) => name))).toEqual(new Set(kinds))
  })

  it.each(samples)('draws $name while it is written, whole and plain', async ({ name, source }) => {
    const { rerender, container } = render(show(name, '', false), guard.rootOptions)
    const step = Math.max(1, Math.floor(source.length / 24))
    for (let end = step; end < source.length; end += step) {
      rerender(show(name, source.slice(0, end), false))
      guard.expectNoCrash(`${name} at ${end}`)
    }
    rerender(show(name, source, true))
    await settle()
    guard.expectNoCrash(name)
    const kind = name.includes('/') ? 'market' : name
    expect(container.querySelector(`[data-card="${kind}"]`)).not.toBeNull()
    rerender(show(name, source, true, true))
    await settle()
    guard.expectNoCrash(`${name}, plain`)
  })

  it.each([...REPLY_CARD_KINDS, 'someone/else', ''])('takes an odd "%s"', async (name) => {
    render(
      <>
        {ODD.map((source) => (
          <Fragment key={source}>{show(name, source, true)}</Fragment>
        ))}
      </>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash(name)
  })
})

it('draws the card where its block is in a reply', async () => {
  applyLanguage('en')
  const { container } = render(
    <TooltipProvider>
      <Markdown markdown={`${CARD_SAMPLES.stats}\n\nend`} />
    </TooltipProvider>,
    guard.rootOptions,
  )
  await act(() => import('@renderer/features/session/markdown/markdown-impl'))
  await waitFor(() => expect(container.querySelector('[data-card="stats"]')).not.toBeNull(), {
    timeout: 20_000,
  })
  guard.expectNoCrash('a reply')
  expect(container.textContent).toContain('The first hour after the release')
  expect(container.textContent).not.toContain('```')
})

it('moves what is under way only while the reply is written', async () => {
  applyLanguage('en')
  const row = (cells: string) => `| ${cells} |`
  const steps = ['| Step | State |', '|---|---|', ...['Copy | done', 'Switch | running'].map(row)]
  const facts = ['| Name | Value |', '|---|---|', ...['Backup | done', 'Sync | running'].map(row)]
  const reply = [
    '```ui steps',
    ...steps,
    '```',
    '',
    '```ui facts',
    ...facts,
    '```',
    '',
    'end',
  ].join('\n')
  const view = (streaming: boolean) => (
    <TooltipProvider>
      <Markdown markdown={reply} streaming={streaming} />
    </TooltipProvider>
  )
  const { container, rerender } = render(view(true), guard.rootOptions)
  await act(() => import('@renderer/features/session/markdown/markdown-impl'))
  const moving = () =>
    container.querySelectorAll('[data-turn-dots], .rc-spin, [data-live].rc-progress')
  await waitFor(() => expect(moving()).toHaveLength(3), { timeout: 20_000 })
  rerender(view(false))
  await waitFor(() => expect(moving()).toHaveLength(0), { timeout: 20_000 })
  expect(container.querySelectorAll('.rc-state-icon[data-state="run"]')).toHaveLength(2)
  guard.expectNoCrash('a finished reply')
})

it('opens an enlarged multi-series bar chart and hovers rows without occluding or crashing (#12662)', async () => {
  applyLanguage('en')
  const source = [
    'title: Latency across services',
    'kind: bar',
    'unit: ms',
    '| Service | P50 | P95 |',
    '|---|---|---|',
    '| Auth | 12 | 48 |',
    '| Billing | 18 | 64 |',
    '| Catalog | 9 | 31 |',
    '| Checkout | 24 | 89 |',
    '| Gateway | 6 | 19 |',
    '| Indexer | 31 | 112 |',
    '| Mailer | 15 | 52 |',
    '| Search | 14 | 44 |',
    '| Webhook | 21 | 77 |',
  ].join('\n')
  const { container } = render(show('chart', source, true), guard.rootOptions)
  await settle()

  const enlarge = container.querySelector<HTMLButtonElement>('.rc-tools button:last-of-type')
  expect(enlarge).not.toBeNull()
  fireEvent.click(enlarge!)
  await settle()

  const dialog = document.querySelector<HTMLElement>('.rc-large')
  expect(dialog).not.toBeNull()
  const enlargedCard = dialog!.querySelector<HTMLElement>(':scope > .rc[data-card="chart"]')
  expect(enlargedCard).not.toBeNull()
  expect(enlargedCard!.hasAttribute('data-framed')).toBe(false)

  const list = enlargedCard!.querySelector<HTMLElement>('.rc-bars-many')
  expect(list).not.toBeNull()
  expect(list!.className).toContain('isolate')

  const highlight = list!.querySelector<HTMLElement>(':scope > [aria-hidden]')
  expect(highlight).not.toBeNull()
  expect(highlight!.className).toContain('-z-1')

  const rows = list!.querySelectorAll<HTMLElement>('.rc-row.rc-bar-many')
  expect(rows).toHaveLength(9)

  fireEvent.pointerOver(rows[0]!)
  expect(rows[0]!.hasAttribute('data-highlighted')).toBe(true)
  fireEvent.pointerOver(rows[8]!)
  expect(rows[0]!.hasAttribute('data-highlighted')).toBe(false)
  expect(rows[8]!.hasAttribute('data-highlighted')).toBe(true)
  fireEvent.pointerLeave(list!)
  expect(rows[8]!.hasAttribute('data-highlighted')).toBe(false)

  guard.expectNoCrash('enlarged multi-series bar chart')
})
