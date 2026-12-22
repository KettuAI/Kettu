import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { Markdown } from '@renderer/features/session/markdown'
import { applyLanguage } from '@renderer/lib/i18n'
import { mountGuard, seedStores, settle } from './fixtures'

// happy-dom names no mode, and KaTeX draws nothing unless the page is in standards mode as it loads.
vi.hoisted(() => {
  Object.defineProperty(document, 'compatMode', { value: 'CSS1Compat', configurable: true })
})

let guard: ReturnType<typeof mountGuard>

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  await settle()
  guard = mountGuard()
})

afterEach(() => {
  document.getSelection()?.removeAllRanges()
  cleanup()
  guard.restore()
})

/** A reply with its formulas drawn. */
async function reply(markdown: string, formulas: number): Promise<HTMLElement> {
  const { container } = render(
    <TooltipProvider>
      <Markdown markdown={markdown} />
    </TooltipProvider>,
    guard.rootOptions,
  )
  await act(() => import('@renderer/features/session/markdown/math'))
  await waitFor(
    () => {
      expect(container.querySelector('.markdown-chunk')).not.toBeNull()
      expect(container.querySelectorAll('[data-tex]')).toHaveLength(formulas)
    },
    { timeout: 20_000 },
  )
  return container
}

function textNode(root: Element, text: string): Text {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    if (walker.currentNode.textContent?.includes(text)) return walker.currentNode as Text
  }
  throw new Error(`no text ${text}`)
}

const all = (root: Element): Range => {
  const range = document.createRange()
  range.selectNodeContents(root)
  return range
}

/** Copies `range` through a made-up event, never the computer's clipboard. */
function copy(range: Range) {
  const selection = document.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  const data = new Map<string, string>()
  const event = new Event('copy', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', {
    value: { setData: (type: string, value: string) => data.set(type, value) },
  })
  const from = range.startContainer
  ;(from instanceof Element ? from : from.parentElement!).dispatchEvent(event)
  const page = document.createElement('div')
  page.innerHTML = data.get('text/html') ?? ''
  return { handled: event.defaultPrevented, plain: data.get('text/plain'), rich: page, data }
}

describe('copying a reply with formulas', () => {
  it('writes every formula as its source in both flavors', async () => {
    const root = await reply('Given $Y_1$ and $a < b$ here.\n\n$$\nE = mc^2\n$$\n\nDone.', 3)
    expect(root.querySelectorAll('[data-tex] .katex-mathml')).toHaveLength(3)
    const { handled, plain, rich } = copy(all(root))
    expect(handled).toBe(true)
    for (const text of [plain, rich.textContent]) {
      expect(text).toContain('Given $Y_1$ and $a < b$ here.')
      expect(text).toContain('$$E = mc^2$$')
      expect(text).toContain('Done.')
    }
    expect(rich.querySelector('.katex, [data-tex]')).toBeNull()
  })

  it('escapes the source in the rich text and keeps its lines', async () => {
    const root = await reply('$$\n\\begin{aligned}\na &< b \\\\\nc &= d\n\\end{aligned}\n$$', 1)
    const { data, rich } = copy(all(root))
    expect(data.get('text/html')).toContain('a &amp;&lt; b \\\\<br>c &amp;= d<br>')
    expect(rich.textContent).toContain('a &< b')
  })

  it('takes a formula whole when the selection starts or ends inside it', async () => {
    const root = await reply('one $x_1$ two $y_2$ three', 2)
    const [first, last] = [...root.querySelectorAll('[data-tex] .katex-html')]
    const range = document.createRange()
    range.setStart(textNode(first!, 'x'), 0)
    range.setEnd(textNode(last!, 'y'), 1)
    expect(copy(range).plain).toBe('$x_1$ two $y_2$')

    const within = document.createRange()
    within.setStart(textNode(first!, 'x'), 0)
    within.setEnd(textNode(first!, 'x'), 1)
    expect(copy(within).plain).toBe('$x_1$')
  })

  it('leaves out a formula the selection only touches', async () => {
    const root = await reply('one $x_1$ two', 1)
    const range = document.createRange()
    range.setStart(textNode(root, 'one'), 0)
    range.setEnd(textNode(root.querySelector('[data-tex]')!, 'x'), 0)
    const { handled, data } = copy(range)
    expect(handled).toBe(false)
    expect(data.size).toBe(0)
  })

  it('keeps tables and lists around their formulas', async () => {
    const root = await reply('| a | b |\n| - | - |\n| $p$ | $q$ |\n\n- item $r$\n- item $s$', 4)
    const table = copy(all(root.querySelector('tbody')!)).rich
    expect([...table.querySelectorAll('table td')].map((cell) => cell.textContent)).toEqual([
      '$p$',
      '$q$',
    ])
    const list = copy(all(root.querySelector('ul')!)).rich
    expect([...list.querySelectorAll('ul li')].map((item) => item.textContent?.trim())).toEqual([
      'item $r$',
      'item $s$',
    ])
  })

  it('copies a formula KaTeX cannot read once, as its source', async () => {
    const root = await reply('bad $\\frac{a$ end', 1)
    expect(root.querySelector('[data-math-error]')).not.toBeNull()
    expect(copy(all(root)).plain).toContain('bad $\\frac{a$ end')
  })

  it('leaves a selection without formulas to the browser', async () => {
    const root = await reply('It costs $5 or $10.\n\nThen $z$.', 1)
    const { handled, data } = copy(all(textNode(root, 'costs').parentElement!))
    expect(handled).toBe(false)
    expect(data.size).toBe(0)
    expect(copy(all(root)).plain).toContain('It costs $5 or $10.')
  })
})
