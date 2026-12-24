// Where a rendered Markdown file scrolls to: a diagram or formula block adds elements to the page
// that are no block of the file, and what follows it still has to be found.
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MarkdownModeAnchor } from '@shared/markdown-scroll-anchor'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import MarkdownReader from '@renderer/features/files/markdown-reader'
import { applyLanguage } from '@renderer/lib/i18n'
import { mountGuard, seedStores, settle } from './fixtures'

const ROW = 100
let guard: ReturnType<typeof mountGuard>

/** Stands in for the layout: what is shown of the document is a row of `ROW` px each. */
function rectOf(this: HTMLElement): DOMRect {
  const page = this.parentElement
  const shown = page?.classList.contains('kd-prose')
    ? [...page.children].filter((el) => !el.hasAttribute('data-source-hidden'))
    : []
  const row = shown.indexOf(this)
  if (row < 0) return new DOMRect(0, 0, 0, 0)
  const scrolled = this.closest('.kd-page')?.parentElement?.scrollTop ?? 0
  return new DOMRect(0, row * ROW - scrolled, ROW, ROW)
}

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  await settle()
  guard = mountGuard()
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(rectOf)
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(10_000)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  guard.restore()
})

const fence = (language: string, body: string): string => `~~~${language}\n${body}\n~~~`
const file = (language: string, one: string, two: string): string =>
  [
    '# First',
    fence(language, one),
    '## After',
    'Para',
    fence(language, two),
    '## Last',
    'End',
  ].join('\n\n')

async function open(text: string, initialAnchor: MarkdownModeAnchor | null = null) {
  let capture: (() => MarkdownModeAnchor | null) | null = null
  const { container } = render(
    <TooltipProvider>
      <MarkdownReader
        viewKey={text}
        text={text}
        preview={null}
        path="notes.md"
        sessionId={null}
        agent={null}
        canComment={false}
        queued={false}
        onSelect={() => {}}
        onComment={async () => {}}
        onAsk={() => {}}
        initialAnchor={initialAnchor}
        registerAnchorCapture={(next) => (capture = next)}
        tocOpen
      />
    </TooltipProvider>,
    guard.rootOptions,
  )
  await waitFor(() => expect(container.querySelector('.kd-prose h2')).not.toBeNull())
  const scroller = container.querySelector('.kd-page')!.parentElement!
  return { container, scroller, anchor: () => capture!() }
}

describe.each([
  ['text', 'one', 'two'],
  ['math', 'x^2', 'x^22'],
  ['mermaid', 'graph TD; A-->B', 'graph TD; C-->D'],
])('a file with %s blocks (#10633)', (language, one, two) => {
  const text = file(language, one, two)
  const lastLine = text.split('\n').indexOf('## Last') + 1

  it('goes to the heading picked in its contents', async () => {
    const { container, scroller } = await open(text)
    const scrollTo = vi.spyOn(scroller, 'scrollTo').mockImplementation(() => {})
    const row = [...container.querySelectorAll<HTMLElement>('.k-toc__row')].find((el) =>
      el.textContent?.includes('Last'),
    )!
    await act(async () => fireEvent.click(row.querySelector('button') ?? row))
    // The sixth block, 20 px below the top.
    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 5 * ROW - 20 }))
  })

  it('keeps its place between the source and the page', async () => {
    const { scroller, anchor } = await open(text, { line: lastLine, ratio: 0.5 })
    // The first try comes before the blocks can be measured, the right one a frame later.
    await waitFor(() => expect(scroller.scrollTop).toBe(5 * ROW))
    expect(anchor()?.line).toBe(lastLine)
    scroller.scrollTop = ROW
    expect(anchor()?.line).toBe(3)
  })
})
