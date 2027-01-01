// The cards an agent draws in its reply: each kind whole, at every stage of being written, and in
// the plain form, in both languages. A block of one comes from a model, so any of it may be odd.
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { Activity, Fragment, useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseReplyCard, REPLY_CARD_KINDS } from '@shared/reply-cards'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { Markdown } from '@renderer/features/session/markdown'
import { useCardSize } from '@renderer/features/session/reply-cards/measure'
import { readCode } from '@renderer/features/session/reply-cards/read-code'
import ReplyCardView from '@renderer/features/session/reply-cards/reply-card'
import { beginShellResize } from '@renderer/features/shell/shell-resize'
import { applyLanguage } from '@renderer/lib/i18n'
import { applyThemeFontStyle } from '@renderer/lib/theme-style'
import { useSettingsStore } from '@renderer/stores/settings-store'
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
    expect(container.querySelector('.rc-wait-row')).toBeNull()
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

describe('#12081 turning reply cards Off preserves draft bodies, code, and app source', () => {
  function setReplyCardsMode(mode: 'auto' | 'ask' | 'off') {
    act(() => {
      useSettingsStore.setState((state) => ({
        settings: {
          ...state.settings,
          general: {
            ...state.settings.general,
            replyCards: mode,
          },
        },
      }))
    })
  }

  it('keeps minimal and sample draft, code, app, and todo replies readable across Auto -> Off -> Auto', async () => {
    applyLanguage('en')
    const reply = [
      '```ui draft',
      'subject: Update',
      '---',
      'Ship on Friday.',
      '```',
      '',
      '```ui code',
      'lang: text',
      'return result',
      '```',
      '',
      CARD_SAMPLES.draft,
      '',
      CARD_SAMPLES.code,
      '',
      CARD_SAMPLES.app,
      '',
      CARD_SAMPLES.todo,
    ].join('\n')

    setReplyCardsMode('auto')
    const { container } = render(
      <TooltipProvider>
        <Markdown markdown={reply} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await act(() => import('@renderer/features/session/markdown/markdown-impl'))
    await waitFor(() => expect(container.querySelector('[data-card="draft"]')).not.toBeNull(), {
      timeout: 20_000,
    })
    await settle()

    expect(container.textContent).toContain('Ship on Friday.')
    expect(container.textContent).toContain('return result')
    expect(container.textContent).toContain('SORRY10')
    expect(container.textContent).toContain('clearTimeout')
    expect(container.textContent).toContain('Update the database')

    setReplyCardsMode('off')
    await waitFor(() => expect(container.querySelectorAll('[data-card="plain"]').length).toBe(6), {
      timeout: 20_000,
    })
    await settle()

    expect(container.querySelector('.rc-wait-row')).toBeNull()
    expect(container.querySelector('.rc-wait')).toBeNull()
    expect(container.querySelector('.rc-foot')).toBeNull()
    expect(container.querySelector('.rc-draft-body[data-editable]')).toBeNull()
    expect(container.querySelector('iframe')).toBeNull()
    expect(container.textContent).toContain('Ship on Friday.')
    expect(container.textContent).toContain('return result')
    expect(container.textContent).toContain('SORRY10')
    expect(container.textContent).toContain('clearTimeout')
    expect(container.textContent).toContain('Runs after 200 quiet milliseconds')
    expect(container.textContent).toContain('<!doctype html>')
    expect(container.textContent).toContain('Update the database')

    setReplyCardsMode('auto')
    await waitFor(() => expect(container.querySelector('[data-card="draft"]')).not.toBeNull(), {
      timeout: 20_000,
    })
    await settle()

    expect(container.textContent).toContain('Ship on Friday.')
    expect(container.textContent).toContain('return result')
    expect(container.textContent).toContain('SORRY10')
    expect(container.textContent).toContain('clearTimeout')
    expect(container.textContent).toContain('Update the database')
    guard.expectNoCrash('reply cards Off toggle')
  })

  it('shows compare image paths cleanly in plain mode without loading placeholders', async () => {
    applyLanguage('en')
    const { container } = render(
      show('compare', 'title: Layout\nimages: before.png, after.png', true, true),
      guard.rootOptions,
    )
    await settle()
    expect(container.querySelector('.rc-wait-row')).toBeNull()
    expect(container.textContent).toContain('before.png')
    expect(container.textContent).toContain('after.png')
    guard.expectNoCrash('compare images plain')
  })
})

describe('#12330 streaming readCode preserves ordinary trailing numbers', () => {
  it('does not strip trailing numbers, division, subtraction, or call arguments while streaming', () => {
    expect(
      readCode(parseReplyCard('code', 'const x = 1\nconst total = a + 12', false)).lines,
    ).toEqual([{ text: 'const x = 1' }, { text: 'const total = a + 12' }])

    expect(readCode(parseReplyCard('code', 'const a = 1\nstep 2', false)).lines).toEqual([
      { text: 'const a = 1' },
      { text: 'step 2' },
    ])

    expect(readCode(parseReplyCard('code', 'const a = 1\nreturn a / 2', false)).lines).toEqual([
      { text: 'const a = 1' },
      { text: 'return a / 2' },
    ])

    expect(readCode(parseReplyCard('code', 'const a = 1\nreturn a - 2', false)).lines).toEqual([
      { text: 'const a = 1' },
      { text: 'return a - 2' },
    ])

    expect(readCode(parseReplyCard('code', 'const a = 1\nfoo(12', false)).lines).toEqual([
      { text: 'const a = 1' },
      { text: 'foo(12' },
    ])
  })

  it('still strips incomplete explicit comment marks and bare opening-paren marks while streaming', () => {
    const partialCases = [
      'foo() //',
      'foo() // (',
      'foo() // (1',
      'foo() // 12',
      'foo() # (1',
      'foo() -- (2',
      'foo() /* (3',
      'foo() /* (3) *',
      'foo() <!-- (4',
      'foo() <!-- (4) --',
      'foo() ; (5',
      'foo() (',
      'foo() (1',
      'foo() （12',
    ]
    for (const lastLine of partialCases) {
      expect(readCode(parseReplyCard('code', `const a = 1\n${lastLine}`, false)).lines).toEqual([
        { text: 'const a = 1' },
        { text: 'foo()' },
      ])
    }

    expect(readCode(parseReplyCard('code', 'const a = 1\nfoo() // (1)', false)).lines).toEqual([
      { text: 'const a = 1' },
      { text: 'foo()', mark: 1 },
    ])

    expect(readCode(parseReplyCard('code', 'const a = 1\nfoo() (1)', false)).lines).toEqual([
      { text: 'const a = 1' },
      { text: 'foo()', mark: 1 },
    ])

    expect(readCode(parseReplyCard('code', 'const a = 1\nfoo() /* (2) */', false)).lines).toEqual([
      { text: 'const a = 1' },
      { text: 'foo()', mark: 2 },
    ])
  })

  it('keeps line-number notes mapping intact alongside leading-pipe code lines', () => {
    const card = parseReplyCard(
      'code',
      ['echo hello', '| grep h', '| Line | Note |', '|---|---|', '| 2 | filters for h |'].join(
        '\n',
      ),
      true,
    )
    expect(readCode(card)).toEqual({
      lines: [{ text: 'echo hello' }, { text: '| grep h', mark: 1 }],
      notes: [{ mark: 1, text: 'filters for h' }],
    })
  })
})

describe('useCardSize shared ResizeObserver, initial narrow padding, and Activity wakes', () => {
  function setupHarness() {
    const observed = new Map<Element, { width: number }>()
    let observerCallback: ResizeObserverCallback | null = null
    let observerCount = 0
    let disconnectCount = 0
    let failNextObserve = false

    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observerCount++
        observerCallback = cb
      }
      observe(el: Element) {
        if (failNextObserve) {
          failNextObserve = false
          throw new Error('observe failed')
        }
        observed.set(el, { width: 0 })
      }
      unobserve(el: Element) {
        observed.delete(el)
      }
      disconnect() {
        disconnectCount++
        observed.clear()
      }
    }

    const origRO = globalThis.ResizeObserver
    const origMO = globalThis.MutationObserver
    const origGCS = window.getComputedStyle
    const origTextSize = document.documentElement.getAttribute('data-text-size')
    const state = {
      boxWidth: 510,
      fontSize: '13px',
      fontFamily: 'Inter',
      clientWidthReads: 0,
      styleReads: 0,
      throwForId: null as string | null,
      endDrag: null as (() => void) | null,
    }

    const clientWidthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockImplementation(function (this: HTMLElement) {
        if (this.dataset.testCardBox) state.clientWidthReads++
        return this.dataset.testCardBox ? state.boxWidth : 0
      })
    Object.defineProperty(globalThis, 'ResizeObserver', {
      configurable: true,
      writable: true,
      value: MockResizeObserver,
    })
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el) => {
      if (el instanceof HTMLElement && el.dataset.testCardBox) {
        state.styleReads++
        if (state.throwForId && el.dataset.testCardBox === state.throwForId) {
          throw new Error('style read failed')
        }
        const pad = el.hasAttribute('data-narrow') ? '13px' : '16px'
        return {
          fontSize: state.fontSize,
          fontFamily: state.fontFamily,
          paddingLeft: pad,
          paddingRight: pad,
        } as CSSStyleDeclaration
      }
      return origGCS(el)
    })

    const shell = document.createElement('div')
    shell.className = 'ui-as-app'
    document.body.appendChild(shell)
    const makeMount = () => shell.appendChild(document.createElement('div'))

    const emitResize = (el: Element, border: number, content: number | undefined, height = 100) => {
      act(() => {
        observerCallback?.(
          [
            {
              target: el,
              contentRect:
                content === undefined
                  ? ({ height } as DOMRectReadOnly)
                  : ({ width: content, height } as DOMRectReadOnly),
              contentBoxSize:
                content === undefined ? [] : [{ inlineSize: content, blockSize: height }],
              borderBoxSize: [{ inlineSize: border, blockSize: height }],
            } as unknown as ResizeObserverEntry,
          ],
          {} as ResizeObserver,
        )
      })
    }

    const restore = () => {
      cleanup()
      state.endDrag?.()
      state.endDrag = null
      shell.remove()
      if (origTextSize === null) document.documentElement.removeAttribute('data-text-size')
      else document.documentElement.setAttribute('data-text-size', origTextSize)
      applyThemeFontStyle('')
      clientWidthSpy.mockRestore()
      Object.defineProperty(globalThis, 'MutationObserver', {
        configurable: true,
        writable: true,
        value: origMO,
      })
      Object.defineProperty(globalThis, 'ResizeObserver', {
        configurable: true,
        writable: true,
        value: origRO,
      })
      vi.restoreAllMocks()
    }

    return {
      observed,
      shell,
      state,
      makeMount,
      emitResize,
      restore,
      get observerCount() {
        return observerCount
      },
      get disconnectCount() {
        return disconnectCount
      },
      failNextObserveOnce() {
        failNextObserve = true
      },
    }
  }

  function Probe({
    framed = true,
    kind = 'chart',
    id = '1',
  }: {
    framed?: boolean
    kind?: string
    id?: string
  }) {
    const ref = useRef<HTMLDivElement | null>(null)
    const size = useCardSize(ref)
    return (
      <div
        ref={ref}
        data-test-card-box={id}
        data-card={kind}
        data-framed={framed || undefined}
        data-narrow={(kind !== 'text' && size.narrow) || undefined}
        data-width={size.width}
        data-scale={size.scale}
        data-family={size.family}
      />
    )
  }

  function SharedListener({ targetRef }: { targetRef: { current: HTMLDivElement | null } }) {
    const size = useCardSize(targetRef)
    return <span data-shared-width={size.width} />
  }

  let h: ReturnType<typeof setupHarness> | null = null

  afterEach(() => {
    h?.restore()
    h = null
  })

  it('shares one ResizeObserver across concurrent cards, settles mid-drag narrow padding, and skips height-only reads', async () => {
    h = setupHarness()
    h.state.endDrag = beginShellResize(h.shell)
    const first = render(<Probe id="a" />, { container: h.makeMount() })
    const second = render(<Probe id="b" />, { container: h.makeMount() })
    const el = first.container.querySelector<HTMLElement>('[data-test-card-box]')!
    const elSecond = second.container.querySelector<HTMLElement>('[data-test-card-box]')!

    expect(h.observerCount).toBe(1)
    expect(h.observed.size).toBe(2)
    expect(h.disconnectCount).toBe(0)
    expect(el.hasAttribute('data-narrow')).toBe(true)
    expect(el.dataset.width).toBe('478')
    expect(elSecond.dataset.width).toBe('478')

    // Narrow padding (26px) applies after data-narrow; content width grows 478 -> 484 mid-drag.
    h.emitResize(el, 510, 484)
    expect(el.dataset.width).toBe('484')

    // Subsequent resize during the same drag defers until drag release.
    h.emitResize(el, 700, 674)
    expect(el.dataset.width).toBe('484')
    expect(el.hasAttribute('data-narrow')).toBe(true)

    act(() => {
      h!.state.endDrag?.()
      h!.state.endDrag = null
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(el.hasAttribute('data-narrow')).toBe(false)
    expect(el.dataset.width).toBe('674')

    // Wide padding (32px) applies after data-narrow clears -> settles 668, then height-only skips styles.
    h.emitResize(el, 700, 668)
    expect(el.dataset.width).toBe('668')
    h.state.styleReads = 0
    h.emitResize(el, 700, 668, 240)
    expect(h.state.styleReads).toBe(0)

    // Partial unmount keeps the shared observer alive; final unmount disconnects it.
    second.unmount()
    expect(h.observed.size).toBe(1)
    expect(h.disconnectCount).toBe(0)
    first.unmount()
    expect(h.observed.size).toBe(0)
    expect(h.disconnectCount).toBe(1)
  })

  it('skips sync clientWidth on warm Activity wakes and avoids redundant first-mount microtask on shared elements', async () => {
    h = setupHarness()
    h.state.boxWidth = 700
    const first = render(
      <Activity mode="visible">
        <Probe />
      </Activity>,
      { container: h.makeMount() },
    )
    const el = first.container.querySelector<HTMLElement>('[data-test-card-box]')!
    expect(el.dataset.width).toBe('668')

    h.state.clientWidthReads = 0
    first.rerender(
      <Activity mode="hidden">
        <Probe />
      </Activity>,
    )
    expect(h.observed.size).toBe(0)
    expect(h.disconnectCount).toBe(1)
    first.rerender(
      <Activity mode="visible">
        <Probe />
      </Activity>,
    )
    expect(h.state.clientWidthReads).toBe(0)
    expect(h.observed.size).toBe(1)

    // Second hook first mount on an already-observed element reads synchronously once without scheduling a redundant microtask.
    const sharedRef = { current: el as HTMLDivElement | null }
    h.state.styleReads = 0
    const shared = render(
      <Activity mode="visible">
        <SharedListener targetRef={sharedRef} />
      </Activity>,
      { container: h.makeMount() },
    )
    await act(async () => {
      await Promise.resolve()
    })
    expect(h.state.styleReads).toBe(1)
    expect(shared.container.querySelector('span')!.dataset.sharedWidth).toBe('668')

    // Warm Activity wake of the second hook still re-measures even after missing-content entry clears a populated inline-size cache.
    h.emitResize(el, 700, 668)
    shared.rerender(
      <Activity mode="hidden">
        <SharedListener targetRef={sharedRef} />
      </Activity>,
    )
    h.state.boxWidth = 620
    h.emitResize(el, 620, undefined)
    shared.rerender(
      <Activity mode="visible">
        <SharedListener targetRef={sharedRef} />
      </Activity>,
    )
    await act(async () => {
      await Promise.resolve()
    })
    expect(shared.container.querySelector('span')!.dataset.sharedWidth).toBe('588')
    shared.unmount()
    first.unmount()
    expect(h.disconnectCount).toBe(2)
  })

  it('refreshes scale, family, width, and narrow on theme and text-layout changes and unsubscribes on final unmount', async () => {
    h = setupHarness()
    h.state.boxWidth = 600
    const first = render(<Probe />, { container: h.makeMount() })
    const el = first.container.querySelector<HTMLElement>('[data-test-card-box]')!
    expect(el.dataset.width).toBe('568')
    expect(el.dataset.scale).toBe('1')
    expect(el.dataset.family).toBe('Inter')
    expect(el.hasAttribute('data-narrow')).toBe(false)

    // Seed inline size cache; theme style change must still clear cache and re-measure.
    h.emitResize(el, 600, 568)
    h.state.fontSize = '19.5px'
    h.state.fontFamily = 'Georgia'
    act(() => {
      applyThemeFontStyle(':root { --test-theme-font: 1; }')
    })
    expect(el.dataset.scale).toBe('1.5')
    expect(el.dataset.family).toBe('Georgia')
    expect(el.hasAttribute('data-narrow')).toBe(true)
    expect(el.dataset.width).toBe('378')

    // Text-layout attribute change on <html> triggers MutationObserver -> refreshAll.
    h.state.fontSize = '13px'
    h.state.fontFamily = 'JetBrains Mono'
    act(() => {
      document.documentElement.setAttribute('data-text-size', 'sm')
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(el.dataset.scale).toBe('1')
    expect(el.dataset.family).toBe('JetBrains Mono')
    expect(el.hasAttribute('data-narrow')).toBe(false)
    // Measured while `data-narrow` padding (26px) was still active (600 - 26 = 574); once wide padding (32px) applies, ResizeObserver settles 568.
    expect(el.dataset.width).toBe('574')
    h.emitResize(el, 600, 568)
    expect(el.dataset.width).toBe('568')

    // Unmounting the last card unsubscribes both theme and text-layout listeners cleanly.
    first.unmount()
    expect(h.disconnectCount).toBe(1)
    h.state.styleReads = 0
    act(() => {
      applyThemeFontStyle(':root { --test-theme-font: 2; }')
      document.documentElement.setAttribute('data-text-size', 'lg')
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(h.state.styleReads).toBe(0)

    // Mounting a fresh card re-subscribes both listeners with no duplicates (1 read per change).
    const next = render(<Probe />, { container: h.makeMount() })
    const elNext = next.container.querySelector<HTMLElement>('[data-test-card-box]')!
    h.state.styleReads = 0
    h.state.fontSize = '26px'
    h.state.fontFamily = 'Merriweather'
    act(() => {
      applyThemeFontStyle(':root { --test-theme-font: 3; }')
    })
    expect(h.state.styleReads).toBe(1)
    expect(elNext.dataset.scale).toBe('2')
    expect(elNext.dataset.family).toBe('Merriweather')
    expect(elNext.hasAttribute('data-narrow')).toBe(true)

    h.state.styleReads = 0
    h.state.fontSize = '13px'
    h.state.fontFamily = 'Inter'
    act(() => {
      document.documentElement.setAttribute('data-text-size', 'md')
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(h.state.styleReads).toBe(1)
    expect(elNext.dataset.scale).toBe('1')
    expect(elNext.dataset.family).toBe('Inter')
    expect(elNext.hasAttribute('data-narrow')).toBe(false)
    next.unmount()
  })

  it('settles framed data-card="text" without data-narrow, reveals hidden 0-width cards mid-drag, and avoids stalling without MutationObserver', async () => {
    h = setupHarness()
    // Framed data-card="text" omits data-narrow (matching reply-card.tsx) and settles immediately on mount.
    h.state.boxWidth = 510
    h.state.endDrag = beginShellResize(h.shell)
    const textCard = render(
      <Activity mode="visible">
        <Probe kind="text" />
      </Activity>,
      { container: h.makeMount() },
    )
    const elText = textCard.container.querySelector<HTMLElement>('[data-test-card-box]')!
    expect(elText.hasAttribute('data-narrow')).toBe(false)
    expect(elText.dataset.width).toBe('478')
    // Already settled -> mid-drag resize defers until drag release.
    h.emitResize(elText, 640, 608)
    expect(elText.dataset.width).toBe('478')
    act(() => {
      h!.state.endDrag?.()
      h!.state.endDrag = null
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(elText.dataset.width).toBe('608')
    // Warm Activity wake of framed text card skips synchronous clientWidth reads.
    h.state.clientWidthReads = 0
    textCard.rerender(
      <Activity mode="hidden">
        <Probe kind="text" />
      </Activity>,
    )
    textCard.rerender(
      <Activity mode="visible">
        <Probe kind="text" />
      </Activity>,
    )
    expect(h.state.clientWidthReads).toBe(0)
    textCard.unmount()

    // Hidden (0-width) card revealed mid-drag gets immediate initial + narrow-padding settlement.
    h.state.boxWidth = 0
    h.state.endDrag = beginShellResize(h.shell)
    const hidden = render(<Probe />, { container: h.makeMount() })
    const el2 = hidden.container.querySelector<HTMLElement>('[data-test-card-box]')!
    expect(el2.dataset.width).toBe('640')
    expect(el2.hasAttribute('data-narrow')).toBe(false)
    h.state.boxWidth = 510
    h.emitResize(el2, 510, 478)
    expect(el2.hasAttribute('data-narrow')).toBe(true)
    expect(el2.dataset.width).toBe('478')
    h.emitResize(el2, 510, 484)
    expect(el2.dataset.width).toBe('484')
    h.emitResize(el2, 680, 654)
    expect(el2.dataset.width).toBe('484')
    hidden.unmount()
    act(() => {
      h!.state.endDrag?.()
      h!.state.endDrag = null
    })
    await act(async () => {
      await Promise.resolve()
    })

    // Without MutationObserver, drag deferral does not stall callbacks permanently.
    Object.defineProperty(globalThis, 'MutationObserver', {
      configurable: true,
      writable: true,
      value: undefined,
    })
    h.state.boxWidth = 510
    h.state.endDrag = beginShellResize(h.shell)
    const noMo = render(<Probe />, { container: h.makeMount() })
    const elNoMo = noMo.container.querySelector<HTMLElement>('[data-test-card-box]')!
    h.emitResize(elNoMo, 510, 484)
    h.emitResize(elNoMo, 700, 674)
    expect(elNoMo.hasAttribute('data-narrow')).toBe(false)
    expect(elNoMo.dataset.width).toBe('674')
    noMo.unmount()
  })

  it('rolls back failed singleton initialization and isolates throwing card callbacks from siblings', async () => {
    h = setupHarness()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    // 1. If observe() throws on initial singleton setup, observer and env subscriptions roll back cleanly.
    h.failNextObserveOnce()
    const badMount = h.makeMount()
    expect(() => render(<Probe id="bad-init" />, { container: badMount })).toThrow('observe failed')
    expect(h.disconnectCount).toBe(1)
    expect(h.observed.size).toBe(0)
    h.state.styleReads = 0
    act(() => {
      applyThemeFontStyle(':root { --test-theme-font: rollback; }')
    })
    expect(h.state.styleReads).toBe(0)

    // Subsequent healthy mount initializes cleanly with no duplicate env subscriptions.
    h.state.boxWidth = 700
    const cardA = render(<Probe id="a" />, { container: h.makeMount() })
    const cardB = render(<Probe id="b" />, { container: h.makeMount() })
    const elA = cardA.container.querySelector<HTMLElement>('[data-test-card-box]')!
    const elB = cardB.container.querySelector<HTMLElement>('[data-test-card-box]')!
    expect(h.observerCount).toBe(2)
    expect(h.observed.size).toBe(2)
    h.state.styleReads = 0
    act(() => {
      applyThemeFontStyle(':root { --test-theme-font: rollback-check; }')
    })
    expect(h.state.styleReads).toBe(2)

    // 2. A throwing measurement on card A must not drop updates on sibling card B during theme refresh or drag flush.
    h.state.throwForId = 'a'
    h.state.fontSize = '26px'
    act(() => {
      applyThemeFontStyle(':root { --test-theme-font: isolate; }')
    })
    expect(elB.dataset.scale).toBe('2')

    h.state.fontSize = '13px'
    h.state.endDrag = beginShellResize(h.shell)
    h.emitResize(elA, 600, 568)
    h.emitResize(elB, 600, 568)
    act(() => {
      h!.state.endDrag?.()
      h!.state.endDrag = null
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(elB.dataset.width).toBe('568')
    expect(errorSpy).toHaveBeenCalled()
    h.state.throwForId = null
    cardA.unmount()
    cardB.unmount()
  })
})
