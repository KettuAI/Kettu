// The cards an agent draws in its reply: each kind whole, at every stage of being written, and in
// the plain form, in both languages. A block of one comes from a model, so any of it may be odd.
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { Fragment } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseReplyCard, REPLY_CARD_KINDS, type CardState } from '@shared/reply-cards'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { Markdown } from '@renderer/features/session/markdown'
import { countChecks, readChecks } from '@renderer/features/session/reply-cards/read-checks'
import { readCode } from '@renderer/features/session/reply-cards/read-code'
import ReplyCardView from '@renderer/features/session/reply-cards/reply-card'
import { applyLanguage } from '@renderer/lib/i18n'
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

describe('checks count the label on the fraction (#12077)', () => {
  function check(label: string, passed: number, lost: number, state: CardState, detail = '') {
    const source = `| Name | State | Detail |\n|---|---|---|\n| API | ${label} | ${detail} |`
    const checks = readChecks(parseReplyCard('checks', source, true))
    const context = `${label} | ${detail}`
    expect(checks, context).toMatchObject([{ state, parts: { passed, lost } }])
    const warn = state === 'warn' ? passed : 0
    expect(countChecks(checks), context).toEqual({ ok: passed - warn, bad: lost, warn, wait: 0 })
  }

  it('counts failures only when the fraction says so and clamps them to the total', () => {
    for (const suffix of [
      ' failed',
      ' 失败',
      ' tests failed',
      ' 项 失败',
      '项失败',
      '未通过',
      '错误',
      '异常',
      ' errors detected',
    ]) {
      check('10/10' + suffix, 0, 10, 'bad')
    }
    for (const n of [0, 2, 8, 10]) {
      check(`${n}/10 failed`, 10 - n, n, n ? 'bad' : 'ok')
      check(`${n}/10`, n, 10 - n, n === 10 ? 'ok' : 'bad')
    }
    check('0/10失败', 10, 0, 'ok')
    check('0/0 failed', 0, 0, 'bad')
    check('共 0/0 失败', 0, 0, 'bad')
    check('12/10 failed', 0, 10, 'bad')
    check('12/10 passed', 10, 0, 'ok')
    check('10/10 passed', 10, 0, 'ok')
    check('共 5/10 进行中', 5, 5, 'run')
    check('8 / 10 CHECKS FAILED', 2, 8, 'bad')
    check('2/10 failing checks', 8, 2, 'bad')
    check('8/10 失敗', 2, 8, 'bad')
  })

  it('keeps a leading status separate from the count', () => {
    for (const n of [0, 8, 10]) check(`❌ ${n}/10 passed`, n, 10 - n, 'bad')
    check('failed 0/10', 0, 10, 'bad')
    check('warn', 10, 0, 'warn', '0/10 failed')
    check('running', 10, 0, 'run', '0/10 failed')
    check('failed', 10, 0, 'bad', '0/10 failed')
    check('⚠️ 0/10 failed', 10, 0, 'warn')
    check('tests warn 0/10 failed', 10, 0, 'warn')
    check('❌ 0/10 failed', 10, 0, 'bad')
  })

  it('separates a check name from its explicit outcome', () => {
    for (const name of [
      'error cases',
      'error handling tests',
      'broken link checks',
      'error handling cases',
    ]) {
      check(`10/10 ${name}`, 10, 0, 'ok')
      check(`10/10 ${name} passed`, 10, 0, 'ok')
      check(`10/10 ${name} failed`, 0, 10, 'bad')
    }
    check('2/10 异常用例失败', 8, 2, 'bad')
    check('10/10 异常处理用例失败', 0, 10, 'bad')
    check('8/10 error handling tests failed: timeout', 2, 8, 'bad')
  })

  it('keeps the qualifiers of an outcome together', () => {
    for (const name of ['', 'error cases ']) {
      check(`10/10 ${name}not failed`, 10, 0, 'ok')
      check(`10/10 ${name}failed to pass`, 0, 10, 'bad')
      check(`10/10 ${name}passed but slow`, 10, 0, 'warn')
      check(`10/10 ${name}passed, but slow`, 10, 0, 'warn')
    }
    check('10/10 没有失败', 10, 0, 'ok')
    check('8/10 异常用例未通过', 2, 8, 'bad')
    check('10/10 异常用例通过，但变慢', 10, 0, 'warn')
    check('2/10 failed test cases', 8, 2, 'bad')
    check('10/10 error cases failed in test setup', 0, 10, 'bad')
    check('10/10 failed login checks passed', 10, 0, 'ok')
    check('5/10 项 测试中', 5, 5, 'run')
  })

  it('applies a separate clause to the row without reversing the count', () => {
    for (const label of [
      '10/10, broken pipe',
      '10/10，错误发生',
      '10/10 error cases, broken pipe',
      '10/10 error handling tests, failed',
      '10/10 异常用例，失败',
      '10/10, tests failed',
    ]) {
      check(label, 10, 0, 'bad')
    }
    for (const label of ['10/10, error cases', '10/10，异常处理', '10/10 passed, 0 failed']) {
      check(label, 10, 0, 'ok')
    }
    for (const label of [
      '10/10, warn',
      '10/10，警告',
      '10/10 error cases, warn',
      '10/10 passed, but slow',
    ]) {
      check(label, 10, 0, 'warn')
    }
    check('10/10, skipped', 10, 0, 'wait')
    check('8/10，失败', 8, 2, 'bad')
    check('8/10 failed, timeout', 2, 8, 'bad')
  })

  it('takes counts from a detail without treating its subject as the row status', () => {
    for (const detail of [
      '10/10，异常处理',
      '10/10 error cases',
      '10/10 异常用例',
      '10/10 errors fixed',
      '10/10 error scenarios',
      '10/10 broken link checks passed',
    ]) {
      check('passed', 10, 0, 'ok', detail)
    }
    check('ok', 10, 0, 'ok', '10/10 异常场景')
    check('failed', 8, 2, 'bad', '8/10')
    check('failed', 0, 10, 'bad', '10/10 failed')
    check('failed', 46, 2, 'bad', '46/48, broken pipe')
    check('failed', 2, 8, 'bad', '8/10 errors detected')
    check('failed', 2, 8, 'bad', '8/10 error cases failed')
    check('failed', 2, 8, 'bad', '2026/04/12 8/10 failed')
  })

  it('recognizes a status after a unit without a fraction', () => {
    const source = '| Name | State |\n|---|---|\n| API | tests failed |\n| UI | checks passed |'
    const checks = readChecks(parseReplyCard('checks', source, true))
    expect(checks.map((check) => check.state)).toEqual(['bad', 'ok'])
    expect(countChecks(checks)).toEqual({ ok: 1, bad: 1, warn: 0, wait: 0 })
  })

  it('respects explicit state and count columns when a detail resembles a status', () => {
    const source = [
      '| Name | Detail | State | Count |',
      '|---|---|---|---|',
      '| API | error scenarios | passed | 10 |',
      '| UI | ok on retry | failed | 2 |',
    ].join('\n')
    const checks = readChecks(parseReplyCard('checks', source, true))
    expect(countChecks(checks)).toEqual({ ok: 10, bad: 2, warn: 0, wait: 0 })
  })

  it('keeps dates and paths out of the counts', () => {
    for (const detail of ['2026/04/12', 'v1/2', 'dir/8/10', '8/10ms', '1/2.5', '1/2秒', '1.5/2']) {
      const source = `| Name | State | Detail |\n|---|---|---|\n| API | passed | ${detail} |`
      expect(readChecks(parseReplyCard('checks', source, true))[0]?.parts, detail).toBeNull()
    }
  })

  it('sums mixed rows and shows the passed count beside the duration only when needed', () => {
    const source = [
      '| Name | State | Detail | Time |',
      '|---|---|---|---|',
      '| API | 8/10 failed | | 2 s |',
      '| UI | failed | 46/48, broken pipe | 3 ms |',
      '| Web | 10/10 error cases, warn | | |',
      '| CLI | passed | 10/10 errors fixed | |',
      '| Docs | skipped | | |',
    ].join('\n')
    const checks = readChecks(parseReplyCard('checks', source, true))
    expect(checks.map((check) => check.aside)).toEqual(['2/10 · 2 s', '3 ms', '10/10', '', ''])
    expect(checks[1]?.detail).toBe('46/48, broken pipe')
    expect(countChecks(checks)).toEqual({ ok: 58, bad: 10, warn: 10, wait: 1 })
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
