import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ModelRequest, ModelRequestsPage } from '@shared/model-requests'
import { emitAppEvent } from '@renderer/app/events'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import RequestsPane from '@renderer/features/requests/requests-pane'
import { applyLanguage } from '@renderer/lib/i18n'
import { mountGuard, seedStores, settle } from './fixtures'

const LINES = 20_000
const records = [{ picture: 'x'.repeat(50_000), rows: Array.from({ length: LINES }, (_, i) => i) }]

const request: ModelRequest = {
  id: 'r1',
  turnId: 't1',
  sentAt: null,
  endedAt: null,
  model: 'a-model',
  params: [],
  requestId: null,
  stop: null,
  tokens: {
    input: 1,
    cacheRead: null,
    cacheWrite: null,
    cacheWrite1h: null,
    output: 1,
    reasoning: null,
  },
  actions: [],
  sent: [],
  received: [],
  kept: null,
  added: null,
  status: 'done',
  error: null,
  records: 1,
  raw: '0-1',
}
const page: ModelRequestsPage = {
  source: 'claude',
  turns: [{ id: 't1', index: 1, prompt: '', startedAt: null, requests: [request] }],
  before: null,
}

const { kettu } = window
let guard: ReturnType<typeof mountGuard>

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  await settle()
  const ask = (method: string, params: unknown) =>
    method === 'sessions.modelRequests'
      ? Promise.resolve(page)
      : method === 'sessions.modelRequestRaw'
        ? Promise.resolve({ records, folded: false })
        : kettu.agents.request(method as never, params as never)
  const agents = new Proxy(kettu.agents, {
    get: (target, key) => (key === 'request' ? ask : Reflect.get(target, key)),
  })
  const patched = new Proxy(kettu, {
    get: (target, key) => (key === 'agents' ? agents : Reflect.get(target, key)),
  })
  Object.defineProperty(window, 'kettu', { value: patched, configurable: true })
  // The page has no layout, so a character and a row get a size for the rows to be laid out by.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 350, 20),
  )
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(700)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400)
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  guard.restore()
  vi.restoreAllMocks()
  Object.defineProperty(window, 'kettu', { value: kettu, configurable: true })
})

it('draws only the lines in view of a very long request, and finds in all of it (#10618)', async () => {
  const { container } = render(
    <TooltipProvider>
      <RequestsPane panel="finished" />
    </TooltipProvider>,
    guard.rootOptions,
  )
  const get = (selector: string) =>
    waitFor(() => {
      const found = container.querySelector<HTMLElement>(selector)
      expect(found).not.toBeNull()
      return found!
    })
  fireEvent.click(await get('.kr-row'))
  fireEvent.click(await get('.kr-raw .block-frame-more'))

  expect(container.querySelectorAll('.kr-raw *').length).toBeLessThan(300)
  const text = () => container.querySelector('.kr-raw .long-code__rows')?.textContent ?? ''
  expect(text()).toContain('"picture": ')
  expect(text()).not.toContain(`${LINES - 1}`)

  const target = (await get('[data-long-code]')).dataset.longCode!
  act(() => emitAppEvent({ kind: 'find-in-code', target }))
  fireEvent.change(await get('.long-code__find input'), { target: { value: `${LINES - 1}` } })
  await waitFor(() =>
    expect(container.querySelector('.long-code__count')?.textContent).toBe('1 / 1'),
  )
  const view = await get('.long-code__view')
  expect(view.scrollTop).toBeGreaterThan(LINES * 10)
  fireEvent.scroll(view)
  expect(text()).toContain(`${LINES - 1}`)
  guard.expectNoCrash('Requests')
})
