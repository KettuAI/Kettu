// A request handled elsewhere while it is on screen: what the user clicks or presses in the moment
// after the next one took its place reaches nothing, and their own answers are never slowed down.

import { act, cleanup, createEvent, fireEvent, render } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PermissionOption, ThreadEntry } from '@shared/thread'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { SessionView } from '@renderer/features/session/session-view'
import { applyLanguage } from '@renderer/lib/i18n'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { useViewStore } from '@renderer/stores/view'
import { seedStores, settle } from './fixtures'

const SESSION = 'waiting'

document.addEventListener('selectionchange', (event) => event.stopImmediatePropagation())
MotionGlobalConfig.skipAnimations = true

const OPTIONS: PermissionOption[] = [
  { id: 'yes', name: 'Allow', kind: 'allow_once' },
  { id: 'no', name: 'Deny', kind: 'reject_once' },
]

const asking = (id: string): ThreadEntry =>
  ({
    kind: 'tool',
    id,
    title: `run ${id}`,
    toolKind: 'execute',
    status: 'pending',
    locations: [],
    content: [],
    rawInput: `run ${id}`,
    permission: { requestId: `${round}:ask-${id}`, options: OPTIONS, risk: 'safe' },
    permissionResult: null,
  }) as ThreadEntry

let answers: { requestId: string; optionId: string }[]
let skipped: number
/** Each test's requests have ids of their own, as every request has. */
let round = 0

/** The session's requests that still wait; the others were answered. */
function waitFor(...ids: string[]): void {
  const all = ['a', 'b', 'c'].map((id): ThreadEntry => {
    const entry = asking(id)
    if (ids.includes(id)) return entry
    const permissionResult = { optionId: 'yes', kind: 'allow_once', name: 'Allow' }
    return { ...entry, status: 'completed', permission: null, permissionResult } as ThreadEntry
  })
  const state = {
    order: all.map((entry) => entry.id),
    byId: Object.fromEntries(all.map((entry) => [entry.id, entry])),
    session: {
      id: SESSION,
      agentId: 'claude-code',
      projectPath: '/Users/me/code/app',
      status: ids.length > 0 ? 'awaiting_permission' : 'running',
      origin: 'user',
      parentId: null,
      title: SESSION,
      commands: [],
      config: [],
      queue: [],
      turnStartedAt: 1,
    },
  }
  const replica = {
    status: 'ready',
    error: null,
    older: null,
    loadingOlder: false,
    olderFailure: null,
    gap: null,
    plan: null,
    state,
  }
  const sessions = useSessionsStore.getState()
  const status = ids.length > 0 ? 'awaiting_permission' : 'running'
  sessions.upsertMany([{ ...sessions.byId[SESSION]!, permissionCount: ids.length, status }])
  useThreadsStore.setState({ replicas: { [SESSION]: replica } as never })
}

const elsewhere = (...left: string[]) => act(() => waitFor(...left))
const later = (ms: number) => {
  skipped += ms
}
const asked = () => answers.map((answer) => answer.requestId.split(':')[1])
const click = (control: HTMLElement) => {
  fireEvent.pointerDown(control)
  fireEvent.click(control, { detail: 1 })
}
const press = (key: string, init: object = {}) =>
  act(() => void fireEvent.keyDown(document.body, { key, ...init }))

const { kettu } = window

beforeEach(async () => {
  applyLanguage('en')
  answers = []
  skipped = 0
  round += 1
  const now = performance.now.bind(performance)
  // Wide enough for the list and the request side by side.
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(1200)
  vi.spyOn(performance, 'now').mockImplementation(() => now() + skipped)
  const request = (method: string, params: { requestId: string; optionId: string }) => {
    if (method !== 'permissions.respond') return new Promise(() => {})
    answers.push(params)
    return Promise.resolve(undefined)
  }
  Object.defineProperty(window, 'kettu', {
    configurable: true,
    value: new Proxy(kettu, {
      get: (known, key) => (key === 'agents' ? { request } : Reflect.get(known, key)),
    }),
  })
  seedStores()
  await settle()
  waitFor('a', 'b', 'c')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useThreadsStore.setState({ replicas: {} })
  Object.defineProperty(window, 'kettu', { value: kettu, configurable: true })
})

describe('The session', () => {
  const card = (id: string) => document.querySelector<HTMLElement>(`[data-entry-id="${id}"]`)!
  const allow = (id: string) => card(id).querySelector<HTMLElement>('.ui-prc__btn--primary')!

  async function open() {
    useViewStore.setState((s) => ({ main: { ...s.main, kind: 'session' } as never }))
    render(
      <TooltipProvider>
        <SessionView sessionId={SESSION} />
      </TooltipProvider>,
    )
    await settle()
    expect(allow('a')).toBeTruthy()
  }

  it('drops keys and clicks right after the first card was handled elsewhere', async () => {
    await open()
    elsewhere('b', 'c')
    press('Enter')
    press('Enter', { metaKey: true })
    press('Escape')
    press('1')
    click(allow('b'))
    click(allow('c'))
    await settle()
    expect(asked()).toEqual([])

    later(650)
    await settle()
    expect(asked()).toEqual([])
    press('Enter')
    await settle()
    expect(asked()).toEqual(['ask-b'])
  })

  it('drops them in the empty composer too', async () => {
    await open()
    const composer = document.querySelector<HTMLElement>('.cm-content')!
    const enter = () => {
      const event = createEvent.keyDown(composer, { key: 'Enter' })
      act(() => void fireEvent(composer, event))
    }
    elsewhere('b', 'c')
    enter()
    await settle()
    expect(asked()).toEqual([])
    later(650)
    enter()
    await settle()
    expect(asked()).toEqual(['ask-b'])
  })

  it('keeps the keys on the first card when a later one was handled elsewhere', async () => {
    await open()
    elsewhere('a', 'c')
    click(allow('c'))
    await settle()
    expect(asked()).toEqual([])
    press('Enter')
    await settle()
    expect(asked()).toEqual(['ask-a'])
  })

  it('never slows down answering one card after another', async () => {
    await open()
    press('Enter')
    elsewhere('b', 'c')
    click(allow('b'))
    elsewhere('c')
    press('Enter')
    await settle()
    expect(asked()).toEqual(['ask-a', 'ask-b', 'ask-c'])
  })
})
