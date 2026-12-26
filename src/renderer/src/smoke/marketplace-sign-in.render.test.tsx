import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { create } from 'zustand'
import type { MarketServer } from '@shared/marketplace'
import { Toaster } from '@renderer/components/ui/toast'
import { McpSignIn } from '@renderer/features/marketplace/mcp-sign-in'
import { requestSignIn, signInRequested } from '@renderer/features/marketplace/sign-in-request'
import { HostScopeContext, LOCAL_SCOPE, type HostScope } from '@renderer/stores/host-scope'

type Answer = { oauth: object | null }

const server = (id = 'notes'): MarketServer => ({
  id,
  name: id,
  title: id,
  source: 'registry',
  version: '1.0.0',
  spec: {
    type: 'http',
    transport: 'streamable-http',
    url: `https://${id}.example.com/mcp`,
    headers: [],
  },
  agents: 'all',
  on: true,
})

/** A host whose detections answer only when the test says so. */
function fakeHost(hostId: string) {
  const answers: { resolve: (answer: Answer) => void; reject: (error: Error) => void }[] = []
  const request = vi.fn(
    () => new Promise<Answer>((resolve, reject) => answers.push({ resolve, reject })),
  )
  const update = vi.fn(async () => {})
  const settings = { marketplace: { mcp: [server('notes'), server('tasks')] } }
  const scope = {
    ...LOCAL_SCOPE,
    hostId,
    request,
    useSettingsStore: create(() => ({ settings, update })),
  } as unknown as HostScope
  return { scope, request, update, answers }
}

const view = (scope: HostScope, item = server()) => (
  <HostScopeContext.Provider value={scope}>
    <McpSignIn server={item} />
  </HostScopeContext.Provider>
)
const button = () => screen.getByRole('button', { name: /^Sign in/ })
const busy = () => button().getAttribute('aria-busy') === 'true'

// The toasts on the page, less those an earlier test left to time out.
const toastIds = () =>
  [...document.querySelectorAll<HTMLElement>('[data-toast-id]')].map((item) => item.dataset.toastId)
let before: (string | undefined)[] = []
const newToasts = () => toastIds().filter((id) => !before.includes(id))

beforeEach(() => {
  render(<Toaster />)
  before = toastIds()
})
afterEach(() => cleanup())

it('detects once and shows it is busy while a detection it started runs', async () => {
  const host = fakeHost('a')
  requestSignIn('a', 'notes')
  render(view(host.scope))
  expect(busy()).toBe(true)
  fireEvent.click(button())
  act(() => requestSignIn('a', 'notes'))
  expect(host.request).toHaveBeenCalledTimes(1)

  await act(async () => host.answers[0]!.resolve({ oauth: {} }))
  expect(host.update).toHaveBeenCalledTimes(1)
  expect(busy()).toBe(false)
})

it('can be tried again after a detection finds nothing', async () => {
  const host = fakeHost('a')
  requestSignIn('a', 'notes')
  render(view(host.scope))
  await act(async () => host.answers[0]!.resolve({ oauth: null }))
  expect(newToasts()).toHaveLength(1)
  expect(signInRequested('a', 'notes')).toBe(false)
  expect(busy()).toBe(false)

  fireEvent.click(button())
  expect(host.request).toHaveBeenCalledTimes(2)
  await act(async () => host.answers[1]!.reject(new Error('offline')))
  expect(newToasts()).toHaveLength(2)
  expect(busy()).toBe(false)
})

it.each(['host', 'server', 'page'] as const)(
  'drops a late answer once the %s has changed',
  async (changed) => {
    for (const late of ['found', 'none', 'failed'] as const) {
      const a = fakeHost('a')
      const b = fakeHost('b')
      const shown = render(view(a.scope))
      fireEvent.click(button())
      expect(a.request).toHaveBeenCalledTimes(1)
      if (changed === 'host') shown.rerender(view(b.scope))
      else if (changed === 'server') shown.rerender(view(a.scope, server('tasks')))
      else shown.unmount()

      if (changed !== 'page') {
        // The one shown now is idle, and its own detection is not ended by the older answer.
        expect(busy()).toBe(false)
        fireEvent.click(button())
        expect(busy()).toBe(true)
      }
      await act(async () => {
        if (late === 'failed') a.answers[0]!.reject(new Error('offline'))
        else a.answers[0]!.resolve({ oauth: late === 'found' ? {} : null })
      })
      expect(a.update).not.toHaveBeenCalled()
      expect(b.update).not.toHaveBeenCalled()
      expect(newToasts()).toEqual([])
      if (changed !== 'page') expect(busy()).toBe(true)
      shown.unmount()
    }
  },
)
