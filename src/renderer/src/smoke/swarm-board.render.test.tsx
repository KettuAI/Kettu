import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import {
  CollaborationStream,
  type StreamMessage,
} from '@renderer/components/affect/collaboration-stream'
import { BoardText } from '@renderer/features/swarm/board-text'
import { useSettingsStore } from '@renderer/stores/settings-store'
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

function board(messages: StreamMessage[], live = false) {
  return (
    <CollaborationStream
      agents={[{ id: 'ada', name: 'Ada' }]}
      messages={messages}
      live={live}
      renderText={(shown, open) => <BoardText text={shown.text} open={open} />}
    />
  )
}

const rows = () => [...document.querySelectorAll<HTMLElement>('.ui-crsc__msg')]
const isOpen = () => rows().map((row) => row.dataset['open'] !== undefined)
const rowAt = (id: number) =>
  document.querySelector<HTMLElement>(`[data-message-id="${id}"] .ui-crsc__msg`)

it('scrolls up across a taller preview without a nested update loop', () => {
  const { container } = render(
    board(Array.from({ length: 20 }, (_, i) => message(String(i), 'Hi'))),
  )
  const viewport = container.querySelector<HTMLElement>('.ui-crsc__scroll')!
  expect(rows().length).toBeLessThan(20)
  expect(rowAt(19)).not.toBeNull()
  expect(rowAt(0)).toBeNull()
  Object.defineProperties(viewport, {
    clientHeight: { value: 200 },
    scrollHeight: { value: 20 * 144 },
    scrollTop: { writable: true, value: 0 },
  })
  viewport.getBoundingClientRect = () => new DOMRect(0, 0, 400, 200)
  // The row just above the window adds 24 px to the anchor's position when mounted.
  let extraHeight = 24
  for (const row of viewport.querySelectorAll<HTMLElement>('[data-message-id]')) {
    row.getBoundingClientRect = () => {
      const extra = rowAt(15) ? extraHeight : 0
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
  expect(rowAt(15)).not.toBeNull()
  expect(viewport.scrollTop).toBe(16 * 144 + 200 - 5 + 24)
  const preview = rowAt(15)!.parentElement!
  preview.getBoundingClientRect = () =>
    new DOMRect(0, 15 * 144 - viewport.scrollTop, 400, 144 + extraHeight)
  const top = viewport.scrollTop
  fireEvent.scroll(viewport)
  expect(viewport.scrollTop).toBe(top)
  expect(rowAt(15)?.parentElement).toBe(preview)
  extraHeight = 0
  fireEvent.scroll(viewport)
  expect(viewport.scrollTop).toBe(top - 24)
})

it('keeps the same visible post and offset when the UI scale changes', () => {
  const { container } = render(
    board(Array.from({ length: 100 }, (_, i) => message(String(i), 'Hi'))),
  )
  const viewport = container.querySelector<HTMLElement>('.ui-crsc__scroll')!
  Object.defineProperties(viewport, {
    clientHeight: { value: 300 },
    scrollHeight: { value: 16000 },
    scrollTop: { writable: true, value: 7200 },
  })
  viewport.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300)
  fireEvent.scroll(viewport)
  const anchor = rowAt(50)!.parentElement!
  let position = 7180
  anchor.getBoundingClientRect = () => new DOMRect(0, position - viewport.scrollTop, 400, 144)
  fireEvent.scroll(viewport)
  const { settings } = useSettingsStore.getState()
  try {
    position = 8810
    act(() =>
      useSettingsStore.setState({
        settings: { ...settings, appearance: { ...settings.appearance, uiSize: 16 } },
      }),
    )
    expect(rowAt(50)?.parentElement).toBe(anchor)
    expect(anchor.getBoundingClientRect().top).toBe(-20)
  } finally {
    act(() => useSettingsStore.setState({ settings }))
  }
})

it('keeps the focused control and reaches unmounted posts by quote and keyboard', () => {
  const list = Array.from({ length: 40 }, (_, i) => message(String(i), 'Post ' + i))
  list[39]!.replyTo = '2'
  const { container } = render(board(list))
  const viewport = container.querySelector<HTMLElement>('.ui-crsc__scroll')!
  Object.defineProperties(viewport, {
    clientHeight: { value: 300 },
    scrollHeight: { value: 5000 },
    scrollTop: { writable: true, value: 1080 },
  })
  viewport.getBoundingClientRect = () => new DOMRect(0, 800, 400, 300)
  const move = vi.spyOn(viewport, 'scrollTo').mockImplementation(() => {})
  expect(rowAt(2)).toBeNull()
  const quote = rowAt(39)!.querySelector<HTMLButtonElement>('button.ui-crsc__quote')!
  fireEvent.click(quote)
  expect(rowAt(2)?.hasAttribute('data-flash')).toBe(true)
  expect(move).toHaveBeenCalledWith({ top: 280, behavior: 'smooth' })
  viewport.scrollTop = 280
  rowAt(2)!.getBoundingClientRect = () => new DOMRect(0, 750, 400, 100)
  fireEvent(viewport, new Event('scrollend'))
  expect(move).toHaveBeenLastCalledWith({ top: 230, behavior: 'instant' })
  for (const [key, from, to] of [
    ['ArrowUp', 2, 1],
    ['ArrowDown', 1, 2],
    ['Home', 2, 0],
    ['End', 0, 39],
  ] as const) {
    fireEvent.keyDown(rowAt(from)!, { key })
    expect(document.activeElement).toBe(rowAt(to))
  }
  fireEvent.keyDown(rowAt(39)!, { key: 'ArrowUp' })
  act(() => quote.focus())
  fireEvent.scroll(viewport)
  expect(document.activeElement).toBe(quote)
  expect(rowAt(39)?.tabIndex).toBe(0)
  expect(rowAt(38)).toBeNull()
})

it('announces new live posts separately from the virtualized history', () => {
  const list = Array.from({ length: 40 }, (_, i) => message(String(i), 'Post ' + i))
  const { container, rerender } = render(board(list, true))
  const status = container.querySelector('[role="status"]')!
  expect(status.textContent).toBe('')
  expect(container.querySelector('[role="log"]')).toBeNull()
  const viewport = container.querySelector<HTMLElement>('.ui-crsc__scroll')!
  Object.defineProperty(viewport, 'clientHeight', { value: 300 })
  fireEvent.scroll(viewport)
  expect(rowAt(0)).not.toBeNull()
  expect(status.textContent).toBe('')
  rerender(board([...list, message('40', 'Next')], true))
  expect(status.textContent).toBe('Ada: plain 40')
  const delivered = status.firstElementChild
  const typing = { ...message('41', 'Partial'), typing: true }
  const ongoing = [...list, message('40', 'Next'), typing]
  rerender(board(ongoing, true))
  rerender(board(ongoing, true))
  expect(status.firstElementChild).toBe(delivered)
  expect(status.textContent).toBe('Ada: plain 40')
  const done = [...list, message('40', 'Next'), message('41', 'Done')]
  rerender(board(done, true))
  expect(status.textContent).toBe('Ada: plain 41')
  rerender(board([...done, { ...message('42', ''), kind: 'spawn', to: 'Ben' }], true))
  expect(status.textContent).toContain('Ada started Ben')
  rerender(board(done))
  expect(status.textContent).toBe('')
  rerender(board(done, true))
  expect(status.textContent).toBe('')
})

it('follows the measured end after an append but leaves an expanded post in place', () => {
  const list = [message('1', 'One'), message('2', 'Two')]
  const { container, rerender } = render(board(list))
  const viewport = container.querySelector<HTMLElement>('.ui-crsc__scroll')!
  let height = 480
  Object.defineProperties(viewport, {
    clientHeight: { value: 300 },
    scrollHeight: { get: () => height },
    scrollTop: { writable: true, value: 180 },
  })
  const move = vi.spyOn(viewport, 'scrollTo').mockImplementation(() => {})
  height += 144
  rerender(board([...list, message('3', 'Three')]))
  expect(move).toHaveBeenCalledWith(expect.objectContaining({ top: 324 }))
  viewport.scrollTop = 250
  fireEvent.scroll(viewport)
  height += 24
  fireEvent(viewport, new Event('scrollend'))
  expect(move).toHaveBeenLastCalledWith(expect.objectContaining({ top: 348 }))
  move.mockClear()
  fireEvent.click(rowAt(2)!)
  height += 200
  rerender(board([...list, message('3', 'Three'), message('4', 'Four')]))
  expect(move).not.toHaveBeenCalled()
  expect(container.querySelector('.ui-crsc__new')).not.toBeNull()
  height = viewport.clientHeight + viewport.scrollTop
  fireEvent.click(rowAt(2)!)
  expect(container.querySelector('.ui-crsc__new')).toBeNull()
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
