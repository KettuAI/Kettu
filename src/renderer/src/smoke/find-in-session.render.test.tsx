// The find bars of a session and of a file, over real text in a simulated DOM: when the host is
// asked while a reply is being written, where a match may not run across, and two bars at once.
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionFindMatch } from '@shared/agent-host'
import { emitAppEvent } from '@renderer/app/events'
import { MessageScrollerProvider } from '@renderer/components/ui/message-scroller'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { MarkdownFindBar } from '@renderer/features/files/markdown-find-bar'
import {
  buildDomMarkdownFindIndex,
  buildDomMarkdownFindMatches,
  clearFileFindMarks,
  setFileFindMarks,
} from '@renderer/features/files/markdown-find-marks'
import { FindInSession } from '@renderer/features/session/find/find-in-session'
import { clearMarks, entryMatchesOf, setMarks } from '@renderer/features/session/find/find-marks'
import type { ThreadJumps } from '@renderer/features/session/thread'
import { applyLanguage } from '@renderer/lib/i18n'
import { useThreadsStore } from '@renderer/stores/threads'
import { mountGuard, seedStores, settle } from './fixtures'

const SESSION = 'running'

class FakeHighlight extends Set<Range> {
  constructor(...ranges: Range[]) {
    super(ranges)
  }
}

let guard: ReturnType<typeof mountGuard>
let highlights: Map<string, FakeHighlight>

beforeEach(async () => {
  highlights = new Map()
  // happy-dom makes a new `CSS` each time it is read.
  const css = { escape: String, highlights }
  Object.defineProperty(globalThis, 'CSS', { value: css, configurable: true })
  Object.defineProperty(globalThis, 'Highlight', { value: FakeHighlight, configurable: true })
  applyLanguage('en')
  seedStores()
  await settle()
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  useThreadsStore.setState({ replicas: {} })
  Reflect.deleteProperty(window.kettu, 'agents')
  guard.restore()
})

const wait = (ms: number): Promise<void> =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)))

const painted = (name: string): string[] =>
  [...(highlights.get(name) ?? [])].map((range) => range.toString())

function element(html: string): HTMLElement {
  const root = document.createElement('div')
  root.innerHTML = html
  document.body.append(root)
  return root
}

describe('asking the host', () => {
  const jumps: ThreadJumps = { reveal: async () => {}, hold: () => () => {} }

  function Thread() {
    const viewport = useRef<HTMLDivElement>(null)
    const content = useRef<HTMLDivElement>(null)
    return (
      <TooltipProvider>
        <MessageScrollerProvider>
          <div ref={viewport}>
            <div ref={content}>
              <div data-message-id="one">
                <div data-agent-message="">needle in a haystack</div>
              </div>
            </div>
          </div>
          <FindInSession sessionId={SESSION} viewport={viewport} content={content} jumps={jumps} />
        </MessageScrollerProvider>
      </TooltipProvider>
    )
  }

  let seq = 0
  /** Changes the thread every 40 ms, as a reply being written does. */
  async function write(ms: number): Promise<void> {
    for (const until = Date.now() + ms; Date.now() < until;) {
      act(() =>
        useThreadsStore.setState({ replicas: { [SESSION]: { state: null, seq: ++seq } as never } }),
      )
      await wait(40)
    }
  }

  it('answers a first find while the thread keeps changing, then asks from time to time', async () => {
    const match: SessionFindMatch = { entryId: 'one', pos: 0, role: 'agent', occurrences: 1 }
    let asks = 0
    Object.assign(window.kettu, {
      agents: {
        request: async (method: string) => {
          if (method !== 'sessions.find') return new Promise(() => {})
          asks++
          // Longer than the thread stays the same.
          await new Promise((resolve) => setTimeout(resolve, 150))
          return { matches: [match], capped: false, indexing: null }
        },
      },
    })
    const { container } = render(<Thread />, guard.rootOptions)
    act(() => emitAppEvent({ kind: 'find-in-session' }))
    const input = container.querySelector<HTMLInputElement>('.ks-find__input')!
    fireEvent.change(input, { target: { value: 'needle' } })

    await write(700)
    expect(asks).toBe(1)
    expect(container.querySelector('.ks-find__count')?.textContent).toBe('1 / 1')

    await write(1_500)
    expect(asks).toBe(2)
    await waitFor(() => expect(asks).toBe(3), { timeout: 3_000 })
    await wait(1_500)
    expect(asks).toBe(3)
  })
})

describe('matches between blocks', () => {
  const found = (html: string, ...words: string[]): string[] => {
    const root = element(`<div data-agent-message="">${html}</div>`)
    const texts = entryMatchesOf(root, words).flat().map(String)
    root.remove()
    return texts
  }

  it('never runs from one block into the next', () => {
    expect(found('<p>the car</p><p>pet shop</p>', 'carpet')).toEqual([])
    expect(found('<h2>car</h2><p>pet</p>', 'carpet')).toEqual([])
    expect(found('<ul><li>car</li><li>pet</li></ul>', 'carpet')).toEqual([])
    expect(found('<ul><li>car<ul><li>pet</li></ul></li></ul>', 'carpet')).toEqual([])
    expect(
      found(
        '<pre><code><span class="block"><b>car</b></span><span class="block">pet</span></code></pre>',
        'carpet',
      ),
    ).toEqual([])
    expect(found('<table><tr><td>car</td><td>pet</td></tr></table>', 'carpet')).toEqual([])
  })

  it('runs through inline formatting, and places matches after a break', () => {
    expect(found('<p>car</p><p>a <b>car</b><i>pet</i></p>', 'carpet')).toEqual(['carpet'])
    expect(found('<p>one two</p><p>two one</p>', 'one', 'two')).toEqual([
      'one',
      'two',
      'two',
      'one',
    ])
  })

  it('skips hidden katex-mathml and highlights visible katex-html once', () => {
    const katexMarkup =
      '<p>递推 <span data-math-inline="" data-tex="T(n) = 4T(n) + 1">' +
      '<span class="katex">' +
      '<span class="katex-mathml"><math><semantics>' +
      '<mrow><mi>T</mi><mo>(</mo><mi>n</mi><mo>)</mo><mo>=</mo><mn>4</mn><mi>T</mi><mo>(</mo><mi>n</mi><mo>)</mo><mo>+</mo><mn>1</mn></mrow>' +
      '<annotation encoding="application/x-tex">T(n) = 4T(n) + 1</annotation>' +
      '</semantics></math></span>' +
      '<span class="katex-html" aria-hidden="true">' +
      '<span class="base"><span class="mord">T</span><span class="mopen">(</span><span class="mord">n</span><span class="mclose">)</span><span class="mrel">=</span><span class="mord">4</span><span class="mord">T</span><span class="mopen">(</span><span class="mord">n</span><span class="mclose">)</span><span class="mbin">+</span><span class="mord">1</span></span>' +
      '</span>' +
      '</span></span></p>'
    const root = element(`<div data-agent-message="">${katexMarkup}</div>`)
    try {
      const sessionMatches = entryMatchesOf(root, ['t(n)'])
      expect(sessionMatches).toHaveLength(2)
      for (const [range] of sessionMatches) {
        const container =
          range!.startContainer instanceof Element
            ? range!.startContainer
            : range!.startContainer.parentElement
        expect(container?.closest('.katex-mathml')).toBeNull()
        expect(container?.closest('.katex-html')).not.toBeNull()
      }

      const fileIndex = buildDomMarkdownFindIndex(root)
      const fileMatches = buildDomMarkdownFindMatches(fileIndex, 'T(n)')
      expect(fileMatches.ranges).toHaveLength(2)
      for (const range of fileMatches.ranges) {
        const container =
          range.startContainer instanceof Element
            ? range.startContainer
            : range.startContainer.parentElement
        expect(container?.closest('.katex-mathml')).toBeNull()
        expect(container?.closest('.katex-html')).not.toBeNull()
      }
    } finally {
      root.remove()
    }
  })
})

describe('two find bars at once', () => {
  const textRange = (text: string): Range => {
    const range = new Range()
    range.selectNodeContents(element(text))
    return range
  }

  it('keeps the marks of both sessions until each closes', () => {
    const left = {}
    const right = {}
    setMarks(left, [textRange('left')], [textRange('left now')])
    setMarks(right, [textRange('right')], [textRange('right now')])
    expect(painted('find-match')).toEqual(['left', 'right'])
    expect(painted('find-current')).toEqual(['left now', 'right now'])
    clearMarks(left)
    expect(painted('find-match')).toEqual(['right'])
    expect(painted('find-current')).toEqual(['right now'])
    clearMarks(right)
    expect(highlights.size).toBe(0)
  })

  it('keeps the marks of both files until each closes', () => {
    const left = {}
    const right = {}
    setFileFindMarks(left, [textRange('a'), textRange('b')], 0)
    setFileFindMarks(right, [textRange('c'), textRange('d')], 1)
    expect(painted('file-find-current')).toEqual(['a', 'd'])
    expect(painted('file-find-match')).toEqual(['b', 'c'])
    clearFileFindMarks(right)
    expect(painted('file-find-current')).toEqual(['a'])
    expect(painted('file-find-match')).toEqual(['b'])
    clearFileFindMarks(left)
    expect(highlights.size).toBe(0)
  })
})

describe('finding inside folded parts of a previewed file', () => {
  const FOLDED = `
    <details id="outer"><summary>More</summary><p>outer budget</p>
      <details id="inner"><summary>Inner</summary><p>deep budget</p></details>
    </details>
    <details id="mine" open><summary>Mine</summary><p>my budget</p></details>
    <p>plain budget</p>`

  function Preview() {
    const viewport = useRef<HTMLDivElement>(null)
    const content = useRef<HTMLDivElement>(null)
    return (
      <TooltipProvider>
        <MarkdownFindBar
          readerKey="file"
          contentKey="text"
          viewportRef={viewport}
          contentRef={content}
        />
        <div ref={viewport}>
          <div ref={content} dangerouslySetInnerHTML={{ __html: FOLDED }} />
        </div>
      </TooltipProvider>
    )
  }

  async function find(query: string) {
    const { container } = render(<Preview />, guard.rootOptions)
    act(() => emitAppEvent({ kind: 'find-in-file', target: 'file' }))
    await wait(50)
    const input = container.querySelector<HTMLInputElement>('.km-find__input')!
    fireEvent.change(input, { target: { value: query } })
    return {
      container,
      input,
      count: () => container.querySelector('.km-find__count')?.textContent,
      open: () => [...container.querySelectorAll('details[open]')].map((fold) => fold.id),
    }
  }

  it('opens every level around the match, and folds them again after it', async () => {
    const { input, count, open } = await find('budget')
    expect(count()).toBe('1 / 4')
    expect(open()).toEqual(['outer', 'mine'])
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(open()).toEqual(['outer', 'inner', 'mine'])
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(open()).toEqual(['mine'])
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    expect(open()).toEqual(['outer', 'inner', 'mine'])
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(open()).toEqual(['mine'])
  })

  it('leaves a title that shows anyway folded', async () => {
    const { count, open } = await find('Inner')
    expect(count()).toBe('1 / 1')
    expect(open()).toEqual(['outer', 'mine'])
  })

  it('keeps what the user opened or closed meanwhile', async () => {
    const { container, input, open } = await find('deep')
    expect(open()).toEqual(['outer', 'inner', 'mine'])
    const outer = container.querySelector<HTMLDetailsElement>('#outer')!
    const toggle = () => {
      const before = outer.open
      fireEvent.click(outer.querySelector('summary')!)
      // happy-dom may not toggle by itself.
      outer.open = !before
    }
    toggle()
    toggle()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(open()).toEqual(['outer', 'mine'])
  })
})
