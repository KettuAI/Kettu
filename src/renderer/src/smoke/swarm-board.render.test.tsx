import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import {
  CollaborationStream,
  type StreamMessage,
} from '@renderer/components/affect/collaboration-stream'
import { BoardText } from '@renderer/features/swarm/board-text'
import { settle } from './fixtures'

afterEach(cleanup)

const LONG = [
  '## Plan',
  '**First** see [the docs](https://example.com/docs)',
  '```ts\nconst a = 1\n```',
  '| a | b |\n| - | - |\n| 1 | 2 |',
].join('\n\n')

const message = (id: string, text: string): StreamMessage => ({
  id,
  from: 'ada',
  to: 'all',
  kind: 'share',
  text,
  plain: `plain ${id}`,
  details: { facts: [{ label: 'Post', value: id }] },
})

function board(messages: StreamMessage[]) {
  return (
    <CollaborationStream
      agents={[{ id: 'ada', name: 'Ada' }]}
      messages={messages}
      renderText={(shown, open) => <BoardText text={shown.text} open={open} />}
    />
  )
}

const rows = () => [...document.querySelectorAll<HTMLElement>('.ui-crsc__msg')]
const isOpen = () => rows().map((row) => row.dataset['open'] !== undefined)

it('scrolls up across a taller preview without a nested update loop', () => {
  const { container } = render(
    board(Array.from({ length: 20 }, (_, i) => message(String(i), 'Hi'))),
  )
  const viewport = container.querySelector<HTMLElement>('.ui-crsc__scroll')!
  Object.defineProperties(viewport, {
    clientHeight: { value: 200 },
    scrollHeight: { value: 20 * 144 },
    scrollTop: { writable: true, value: 0 },
  })
  viewport.getBoundingClientRect = () => new DOMRect(0, 0, 400, 200)
  // The row just above the window adds 24 px to the anchor's position when mounted.
  for (const row of viewport.querySelectorAll<HTMLElement>('[data-message-id]')) {
    row.getBoundingClientRect = () => {
      const extra = viewport.querySelector('[data-message-id="15"]') ? 24 : 0
      return new DOMRect(
        0,
        Number(row.dataset.messageId) * 144 + extra - viewport.scrollTop,
        400,
        144,
      )
    }
    row.getClientRects = () => [row.getBoundingClientRect()] as unknown as DOMRectList
  }
  for (const offset of [5, -5]) {
    viewport.scrollTop = 16 * 144 + viewport.clientHeight + offset
    fireEvent.scroll(viewport)
  }
})

it('draws a message as Markdown, closed without frames or stops for the Tab key', async () => {
  render(board([message('m1', LONG)]))
  await settle()
  const row = rows()[0]!
  expect(row.getAttribute('aria-label')).toContain('plain m1')
  expect(row.textContent).not.toMatch(/##|\*\*|```/)
  expect(row.querySelector('h2')?.textContent).toBe('Plan')
  expect(row.querySelector('.ui-crsc__text :is(a, button, [data-block-frame])')).toBeNull()

  fireEvent.click(row)
  await settle()
  expect(isOpen()).toEqual([true])
  expect(row.textContent).not.toMatch(/##|\*\*|```/)
  const link = row.querySelector<HTMLElement>('.ui-crsc__text a')!
  fireEvent.keyDown(link, { key: 'Enter' })
  expect(isOpen()).toEqual([true])
})

it('opens messages in place, by the mouse and the keys, and closes no other', async () => {
  const scrolled: string[] = []
  const { scrollIntoView, scrollTo } = Element.prototype
  Element.prototype.scrollIntoView = () => void scrolled.push('into view')
  Element.prototype.scrollTo = () => void scrolled.push('to')
  try {
    const list = [message('m1', LONG), message('m2', LONG)]
    const { rerender } = render(board(list))
    await settle()
    scrolled.length = 0
    fireEvent.click(rows()[0]!)
    fireEvent.keyDown(rows()[1]!, { key: 'Enter' })
    expect(isOpen()).toEqual([true, true])
    // Longer than the scroll that used to follow an opened message.
    await act(() => new Promise((resolve) => setTimeout(resolve, 400)))
    rerender(board([...list, message('m3', 'New')]))
    await settle()
    expect(scrolled).toEqual([])
    fireEvent.keyDown(rows()[1]!, { key: ' ' })
    expect(isOpen()).toEqual([true, false, false])
  } finally {
    Object.assign(Element.prototype, { scrollIntoView, scrollTo })
  }
})
