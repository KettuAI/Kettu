import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { windowContent } from '@shared/window-content'
import { HangWatch, stackFrames, type WatchedPage } from './window-hang'

const PAGE = 'file:///Users/ann/Apps/Kettu.app/Contents/Resources/app.asar/out/renderer/index.html'
const ASSETS = PAGE.replace('index.html', 'assets')
const STACK = `\n    at blockPage (${ASSETS}/index-Bx1.js:12:345)\n    at ${ASSETS}/index-Bx1.js:1:2`

beforeEach(() => void vi.useFakeTimers({ now: Date.parse('2026-01-01T00:00:00Z') }))
afterEach(() => void vi.useRealTimers())

function setup({ debugged = false, stack = async (): Promise<string | void> => STACK } = {}) {
  const lines: { message: string; data: Record<string, unknown> | undefined }[] = []
  const write = (message: string, data?: Record<string, unknown>): void =>
    void lines.push({ message, data })
  const watch = new HangWatch<object>({ log: { info: write, warn: write }, debugged })
  const key = {}
  const state = { blocked: false, visible: true }
  let waiting: (() => void)[] = []
  const page: WatchedPage = {
    window: 'main',
    watchable: () => state.visible,
    ping: () =>
      state.blocked ? new Promise<void>((resolve) => waiting.push(resolve)) : Promise.resolve(),
    stack,
    url: () => PAGE,
    held: () => ({ processMb: 912, heapMb: 412 }),
  }
  watch.add(key, page)
  watch.setContent(key, windowContent('session', 'files')!)
  const unblock = async (): Promise<void> => {
    state.blocked = false
    for (const resolve of waiting) resolve()
    waiting = []
    await vi.advanceTimersByTimeAsync(0)
  }
  const block = async (ms: number): Promise<void> => {
    state.blocked = true
    await vi.advanceTimersByTimeAsync(ms)
  }
  return { lines, watch, key, state, block, unblock }
}

it('logs a stall by kind with its call stack, then how long it took', async () => {
  const { lines, block, unblock } = setup()
  await block(11_000)
  await unblock()
  expect(lines).toEqual([
    {
      message: 'A window stopped responding',
      data: {
        window: 'main',
        shows: 'session',
        side: 'files',
        since: '2026-01-01T00:00:02.000Z',
        afterSwitchMs: 2_000,
        held: { processMb: 912, heapMb: 412 },
        stack: ['blockPage (index-Bx1.js:12:345)', '<anonymous> (index-Bx1.js:1:2)'],
      },
    },
    { message: 'A window responded again', data: { window: 'main', seconds: 9 } },
  ])
})

it('leaves out short stalls, and all but a few of an hour', async () => {
  const { lines, block, unblock } = setup()
  await block(6_500)
  await unblock()
  expect(lines).toEqual([])
  for (let i = 0; i < 5; i++) {
    await block(12_000)
    await unblock()
  }
  expect(lines).toHaveLength(6)
  await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
  await block(12_000)
  await unblock()
  expect(lines).toHaveLength(8)
})

it('says so when there is no call stack', async () => {
  for (const stack of [
    async () => undefined,
    async () => 'Website owner has not opted in for JS call stacks in crash reports.',
    () => Promise.reject(new Error('/Users/ann/secret')),
    () => new Promise<void>(() => undefined),
  ]) {
    const { lines, block } = setup({ stack })
    await block(12_000)
    expect(lines.map((line) => line.data?.['stack'])).toEqual(['not available'])
  }
})

it.each([
  ['closed', 'A window was closed before it responded again'],
  ['reloaded', 'A window was reloaded before it responded again'],
  ['crashed', 'A window lost its process before it responded again'],
] as const)('logs a window that is %s instead', async (how, message) => {
  const { lines, watch, key, block, unblock } = setup()
  await block(11_000)
  watch.end(key, how)
  await unblock()
  expect(lines.map((line) => line.message)).toEqual(['A window stopped responding', message])
})

it('takes no sleep, hidden window or breakpoint for a stall', async () => {
  const asleep = setup()
  await asleep.block(3_000)
  vi.setSystemTime(Date.now() + 60 * 60 * 1000)
  await vi.advanceTimersByTimeAsync(2_000)
  await asleep.unblock()
  expect(asleep.lines).toEqual([])

  const suspended = setup()
  suspended.watch.setSuspended(true)
  await suspended.block(20_000)
  await suspended.unblock()
  expect(suspended.lines).toEqual([])

  const hidden = setup()
  await hidden.block(3_000)
  hidden.state.visible = false
  await vi.advanceTimersByTimeAsync(20_000)
  expect(hidden.lines).toEqual([])

  const paused = setup({ debugged: true, stack: async () => undefined })
  await paused.block(20_000)
  await paused.unblock()
  expect(paused.lines).toEqual([])
})

it('keeps only function names and bundle positions of a call stack', () => {
  const raw = [
    'Error: /Users/ann/Private plan.md',
    `    at async Store.load [as /Users/ann/a.md] (${ASSETS}/index-Bx1.js:3:4)`,
    `    at Private plan/notes (${ASSETS}/index-Bx1.js:5:6)`,
    '    at Array.map (<anonymous>)',
    '    at render (https://kettu.invalid/assets/thread-D4_-9k.js:11:12)',
    '    at run (https://example.com/private.js?q=secret:7:8)',
    '    at run (file:///Users/ann/private.js:9:10)',
    '    at eval (eval at run (file:///Users/ann/private.js:9:10), <anonymous>:1:1)',
  ].join('\n')
  expect(stackFrames(raw, PAGE)).toEqual([
    'async Store.load (index-Bx1.js:3:4)',
    '<unknown> (index-Bx1.js:5:6)',
    'Array.map (elsewhere)',
    'render (thread-D4_-9k.js:11:12)',
    'run (elsewhere)',
    'run (elsewhere)',
    'eval (elsewhere)',
  ])
})

it('takes only known kinds from the page', () => {
  expect(windowContent('settings', null)).toEqual({ main: 'settings', side: null })
  expect(windowContent('Private plan', null)).toBeNull()
  expect(windowContent('session', '/Users/ann/a.md')).toBeNull()
  expect(windowContent({ kind: 'session' }, null)).toBeNull()
})
