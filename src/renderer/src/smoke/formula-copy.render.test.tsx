import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { onAppEvent, type AppEvent } from '@renderer/app/events'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { Markdown } from '@renderer/features/session/markdown'
import { copyFormulas, readFormulas } from '@renderer/features/session/markdown/formula-copy'
import { findPassage, passageOffsets } from '@renderer/features/session/passage-range'
import { ReplyToSelection } from '@renderer/features/session/reply-selection'
import { applyLanguage } from '@renderer/lib/i18n'
import { useSettingsStore } from '@renderer/stores/settings-store'
import { useSideChatStore } from '@renderer/stores/side-chat'
import { useThreadsStore } from '@renderer/stores/threads'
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
    const err = root.querySelector('[data-math-error]')
    expect(err).not.toBeNull()
    // EOF parse errors still highlight the source instead of rendering an empty <mark>.
    expect(err?.querySelector('mark')?.textContent?.length).toBeGreaterThan(0)
    expect(copy(all(root)).plain).toContain('bad $\\frac{a$ end')
  })

  it('leaves a selection without formulas to the browser', async () => {
    const root = await reply('It costs $5 or $10.\n\nThen $z$.', 1)
    const { handled, data } = copy(all(textNode(root, 'costs').parentElement!))
    expect(handled).toBe(false)
    expect(data.size).toBe(0)
    expect(copy(all(root)).plain).toContain('It costs $5 or $10.')
  })

  it('copies read-only TipTap data-latex formulas as raw LaTeX while skipping editable editors', () => {
    document.addEventListener('copy', copyFormulas)
    const readonlyHost = document.createElement('div')
    readonlyHost.className = 'kd-prose'
    readonlyHost.setAttribute('contenteditable', 'false')
    readonlyHost.innerHTML =
      '<p>Answer: <span data-type="inline-math" data-latex="(n-1)!/2"><span class="katex"><span class="katex-mathml">M</span><span class="katex-html">(n-1)!/2</span></span></span></p>' +
      '<div data-type="block-math" data-latex="E = mc^2"><div class="block-math-inner"><span class="katex"><span class="katex-mathml">M</span><span class="katex-html">E=mc2</span></span></div></div>'
    document.body.append(readonlyHost)

    const editableHost = document.createElement('div')
    editableHost.className = 'kd-prose'
    editableHost.setAttribute('contenteditable', 'true')
    editableHost.innerHTML =
      '<p><span data-type="inline-math" data-latex="x+y"><span>x+y</span></span></p>'
    document.body.append(editableHost)

    try {
      const readResult = copy(all(readonlyHost))
      expect(readResult.handled).toBe(true)
      expect(readResult.plain).toContain('$(n-1)!/2$')
      expect(readResult.plain).toContain('$$E = mc^2$$')

      const editResult = copy(all(editableHost))
      expect(editResult.handled).toBe(false)
    } finally {
      readonlyHost.remove()
      editableHost.remove()
    }
  })
})

describe('streaming and empty math fallbacks', () => {
  it('shows raw source instead of blank gaps or empty boxes for empty formulas', async () => {
    const md =
      '行内 $$ $$、\\( \\)、\\[ \\]、$$$$，后接 $x+y$。\n\n$$\n$$\n\n$$\n   \n$$\n\n```math\n```'
    const root = await reply(md, 1)
    expect(root.querySelectorAll('[data-tex]')).toHaveLength(1)
    expect(root.querySelectorAll('[data-math-block]')).toHaveLength(0)
    expect(root.textContent).toContain('$$ $$')
    expect(root.textContent).toContain('\\( \\)')
    expect(root.textContent).toContain('\\[ \\]')
    expect(root.textContent).toContain('$$$$')
  })

  it('never flashes between formula and raw source or shows a blank box while streaming', async () => {
    await act(() => import('@renderer/features/session/markdown/math'))
    const prev = useSettingsStore.getState().settings
    useSettingsStore.setState({
      settings: { ...prev, appearance: { ...prev.appearance, reduceMotion: 'always' } },
    })
    const cases = [
      { full: '$$\n\\frac{a}{b} + \\frac{c}{d}\n$$', closeAt: 31 },
      { full: 'Here is $$\\frac{a}{b} + \\sqrt{c}$$ done.', closeAt: 34 },
      { full: '\\[\n\\begin{aligned}\na &= b \\\\\nc &= d\n\\end{aligned}\n\\]', closeAt: 52 },
    ]
    try {
      for (const { full, closeAt } of cases) {
        const { container, rerender, unmount } = render(
          <TooltipProvider>
            <Markdown markdown="" streaming />
          </TooltipProvider>,
          guard.rootOptions,
        )
        for (let len = 1; len <= full.length; len++) {
          const slice = full.slice(0, len)
          rerender(
            <TooltipProvider>
              <Markdown markdown={slice} streaming />
            </TooltipProvider>,
          )
          await act(async () => {})
          const hasKatex = container.querySelector('.katex') !== null
          const hasBlankBlock = [...container.querySelectorAll('[data-math-block]')].some((el) => {
            const html = el.querySelector('.katex-html')
            if (html) return html.childElementCount === 0 && (html.textContent?.trim() ?? '') === ''
            return (el.textContent?.trim() ?? '') === ''
          })
          expect(hasBlankBlock, `blank block at len=${len} for ${JSON.stringify(slice)}`).toBe(
            false,
          )
          if (len < closeAt) {
            expect(
              hasKatex,
              `rendered formula prematurely at len=${len} for ${JSON.stringify(slice)}`,
            ).toBe(false)
          }
        }
        rerender(
          <TooltipProvider>
            <Markdown markdown={full} streaming={false} />
          </TooltipProvider>,
        )
        await waitFor(() => expect(container.querySelector('.katex')).not.toBeNull(), {
          timeout: 10_000,
        })
        unmount()
      }
    } finally {
      useSettingsStore.setState({ settings: prev })
    }
  })
})

const span = (from: Node, start: number, to: Node, end: number): Range => {
  const range = document.createRange()
  range.setStart(from, start)
  range.setEnd(to, end)
  return range
}

const SESSION = 'running'

/** Selects `range` of a reply with the selection's buttons beside it, and presses one of them. */
async function press(root: HTMLElement, range: Range, name: string) {
  const message = root.querySelector<HTMLElement>('.markdown')!.parentElement!
  message.dataset.agentMessage = ''
  message.dataset.entryId = 'e1'
  useThreadsStore.setState({
    replicas: { [SESSION]: { state: { order: [], byId: {}, session: { sideChat: {} } } } },
  } as never)
  const heard: AppEvent[] = []
  const stop = onAppEvent((event) => heard.push(event))
  render(
    <TooltipProvider>
      <ReplyToSelection
        sessionId={SESSION}
        agentName="Agent"
        content={{ current: root }}
        viewport={{ current: null }}
        commenting
      />
    </TooltipProvider>,
  )
  const selection = document.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  fireEvent.pointerUp(document)
  fireEvent.click(await screen.findByRole('button', { name }))
  stop()
  const quote = heard.find((event) => event.kind === 'quote-into-composer')?.quote
  return { message, quote, aside: useSideChatStore.getState().drafts[SESSION]?.quote }
}

describe('quoting a reply with formulas', () => {
  it('quotes a formula whole as its source, which finds the passage again', async () => {
    const root = await reply('one $x_1$ two $x_1$ three', 2)
    const second = root.querySelectorAll('[data-tex]')[1]!
    const range = span(
      textNode(root, 'two'),
      1,
      textNode(second.querySelector('.katex-html')!, 'x'),
      1,
    )
    const { message, quote } = await press(root, range, 'Quote')
    expect(quote?.text).toBe('two $x_1$')
    const found = findPassage(message, {
      passage: quote!.text,
      start: quote!.start!,
      end: quote!.end!,
    })
    expect(found?.intersectsNode(second)).toBe(true)
    expect(found?.intersectsNode(root.querySelector('[data-tex]')!)).toBe(false)
  })

  it('takes the same text to the side chat', async () => {
    const root = await reply('Given $Y_1$:\n\n$$\nE = mc^2\n$$', 2)
    const { aside } = await press(root, all(root.querySelector('.markdown')!), 'Side chat')
    expect(aside?.replace(/\s+/g, '')).toBe('Given$Y_1$:$$E=mc^2$$')
  })

  it('quotes a passage without formulas as the browser has it', async () => {
    const root = await reply('It costs $5 or $10.\n\nThen $z$.', 1)
    const range = all(textNode(root, 'costs').parentElement!)
    const { quote } = await press(root, range, 'Quote')
    expect(quote).toMatchObject({ text: 'It costs $5 or $10.', start: 0, end: 19 })
  })
})

describe('finding a quoted passage with formulas', () => {
  const formula = (root: Element, index: number) => root.querySelectorAll('[data-tex]')[index]!
  const quoted = (root: HTMLElement, range: Range) => {
    const read = readFormulas(range)!
    return { passage: read.plain.trim(), ...passageOffsets(root, read.range) }
  }

  it('finds formulas at the ends, across blocks, in tables and in lists', async () => {
    const root = await reply(
      '$a$ first\n\n$$\n\\begin{aligned}\na &< b \\\\\nc &= d\n\\end{aligned}\n$$\n\n' +
        '| h | i |\n| - | - |\n| $p$ | $q$ |\n\n- item $r$\n- item $r$ last $s$',
      7,
    )
    const ranges = [
      span(formula(root, 0).parentNode!, 0, textNode(root, 'first'), 4),
      span(textNode(root, 'first'), 1, textNode(root, 'item'), 4),
      all(root.querySelector('tbody')!),
      all(root.querySelectorAll('li')[1]!),
      all(root.querySelector('.markdown')!),
    ]
    for (const range of ranges) {
      const passage = quoted(root, range)
      const found = findPassage(root, passage)
      expect(found, passage.passage).not.toBeNull()
      expect(quoted(root, found!).passage.replace(/\s/g, '')).toBe(
        passage.passage.replace(/\s/g, ''),
      )
    }
  })

  it('tells the same formula apart by its place', async () => {
    const root = await reply('$x$ and $x$ and $x$', 3)
    for (const index of [0, 1, 2]) {
      const range = document.createRange()
      range.selectNode(formula(root, index))
      const found = findPassage(root, quoted(root, range))!
      expect([0, 1, 2].filter((i) => found.intersectsNode(formula(root, i)))).toEqual([index])
    }
  })

  it('follows the passage when a formula before it is drawn later', async () => {
    const root = await reply('see $\\frac{a}{b}$ then $y$ end', 2)
    const range = span(textNode(root, 'then'), 1, textNode(root, 'end'), 4)
    const passage = quoted(root, range)
    const undrawn = formula(root, 0).textContent!.length - '\\frac{a}{b}'.length
    const early = { ...passage, start: passage.start - undrawn, end: passage.end - undrawn }
    expect(findPassage(root, early)?.toString()).toBe(range.toString())
  })

  it('finds a passage quoted as the text of its drawing', async () => {
    const root = await reply('one $x_1$ two', 1)
    const range = span(textNode(root, 'one'), 0, textNode(root, 'two'), 4)
    // What Chromium's selection says of this formula: MathML's letters, then the drawing's.
    const passage = 'one \n\u{1d465}\n1\nx \n1\n\u200b\n  two'
    expect(findPassage(root, { passage, ...passageOffsets(root, range) })).not.toBeNull()
    const other = passage.replace('two', 'six')
    expect(findPassage(root, { passage: other, ...passageOffsets(root, range) })).toBeNull()
  })
})
