// The question whether to add a device of the account never keeps the window: it closes at any
// time, says what the host made of it, and gives up on a host that does not say how it ended.

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AskingDiscovery } from '@renderer/features/settings/discovery-queue'
import type { DiscoveryEnd, DiscoveryRequestEvent } from '@shared/remote/discovery'
import { DiscoveryRequestDialog } from '@renderer/features/settings/discovery-request'
import {
  hostRequestEvent,
  hostRequestsClosed,
  hostRequestsOpened,
} from '@renderer/features/settings/host-requests'
import { Toaster } from '@renderer/components/ui/toast'
import { applyLanguage } from '@renderer/lib/i18n'
import { useHostsStore } from '@renderer/stores/hosts'
import { seedStores } from './fixtures'

// happy-dom rejects an animation's promise when Motion cancels it.
MotionGlobalConfig.skipAnimations = true

const PART = 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc'
const MINUTE = 60_000

type Answer = (add: boolean, hostId: string | null) => Promise<'gone' | null>

let say: (event: DiscoveryRequestEvent) => void
let answer: Answer
const answers: [host: string | null, add: boolean][] = []

function asked(over: Partial<AskingDiscovery> = {}): AskingDiscovery {
  const startedAt = Date.now()
  return {
    state: 'confirm',
    device: { name: 'Laptop', model: '', kind: 'desktop', platform: 'macOS 26', known: false },
    code: '123456',
    startedAt,
    expiresAt: startedAt + 2 * MINUTE,
    remainingMs: 2 * MINUTE,
    deviceConfirmed: false,
    transcript: { hash: PART, hostNonce: PART, deviceNonce: PART },
    ...over,
  }
}

const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(400)))
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

async function hear(request: DiscoveryRequestEvent['request'], host: string | null = null) {
  await act(async () => {
    const event: DiscoveryRequestEvent = { requestId: 1, request }
    if (host === null) say(event)
    else hostRequestEvent(host, { type: 'remote.discovery', event } as { type: string })
  })
  await settle()
}
const end = (reason: DiscoveryEnd, host: string | null = null) =>
  hear({ state: 'closed', reason }, host)

async function press(name: string): Promise<void> {
  await act(async () => void fireEvent.click(screen.getByRole('button', { name })))
  await settle()
}

const open = () => screen.queryByRole('dialog') !== null
const told = (text: RegExp) => screen.queryAllByText(text).length > 0

beforeEach(async () => {
  vi.useFakeTimers()
  applyLanguage('en')
  seedStores()
  answers.length = 0
  answer = async () => null
  const remote = window.kettu.remote
  const hosts = window.kettu.hosts
  Object.assign(window.kettu, {
    remote: new Proxy(remote, {
      get: (known, key) => {
        if (key === 'onDiscovery') {
          return (listener: typeof say) => {
            say = listener
            return () => {}
          }
        }
        if (key === 'pendingDiscovery') return async () => null
        if (key === 'answerDiscovery') {
          return (_: number, add: boolean) => {
            answers.push([null, add])
            return answer(add, null)
          }
        }
        return Reflect.get(known, key)
      },
    }),
    hosts: new Proxy(hosts, {
      get: (known, key) =>
        key === 'request'
          ? async (hostId: string, method: string, params: { add: boolean }) => {
              if (method !== 'remote.answerDiscovery') return null
              answers.push([hostId, params.add])
              return answer(params.add, hostId)
            }
          : Reflect.get(known, key),
    }),
  })
  render(
    <>
      <DiscoveryRequestDialog />
      <Toaster />
    </>,
  )
  await settle()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

it.each([
  ['the close button', () => press('Close')],
  ["Don't add", () => press('Don’t add')],
  [
    'Escape',
    async () => {
      await act(async () => void fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' }))
      await settle()
    },
  ],
])('takes the add back with %s while the device has not confirmed', async (_name, leave) => {
  const request = asked()
  await hear(request)
  await press('Add')
  expect(told(/Waiting for Laptop to confirm/)).toBe(true)
  await leave()
  expect(open()).toBe(false)
  expect(answers).toEqual([
    [null, true],
    [null, false],
  ])
  // The request's later events do not bring it back.
  await hear({ ...request, deviceConfirmed: true })
  expect(open()).toBe(false)
})

it('says it is adding the device once it confirmed, and closes when that expires', async () => {
  const request = asked()
  await hear(request)
  await press('Add')
  await hear({ ...request, deviceConfirmed: true, approved: true, remainingMs: MINUTE })
  expect(told(/Adding Laptop/)).toBe(true)
  await end('expired')
  expect(open()).toBe(false)
  expect(told(/request from Laptop expired/)).toBe(true)
})

it('never passes a device that was added first for one that was not', async () => {
  await hear(asked())
  await press('Add')
  answer = async () => {
    say({ requestId: 1, request: { state: 'closed', reason: 'added' } })
    return 'gone'
  }
  await press('Don’t add')
  expect(open()).toBe(false)
  expect(told(/Laptop.* had already been added/)).toBe(true)
  expect(told(/may still add/)).toBe(false)
})

it.each([
  ['does not know of taking back', async () => 'gone' as const],
  ['cannot be reached', async () => Promise.reject(new Error('Not connected'))],
])('closes, and says the device may still be added, when the host %s', async (_name, refuse) => {
  await hear(asked())
  await press('Add')
  answer = refuse
  await press('Don’t add')
  expect(open()).toBe(false)
  expect(told(/may still add Laptop/)).toBe(true)
})

it('stays closable after an answer that failed', async () => {
  answer = async () => Promise.reject(new Error('Broken'))
  await hear(asked())
  await press('Add')
  expect(open()).toBe(true)
  answer = async () => null
  await press('Close')
  expect(open()).toBe(false)
})

it.each([
  ['agrees', 0],
  ['is an hour ahead', 60 * MINUTE],
  ['is an hour behind', -60 * MINUTE],
])('gives up on a host that never says it ended, when its clock %s', async (_name, skew) => {
  const now = Date.now() + skew
  await hear(asked({ startedAt: now, expiresAt: now + 2 * MINUTE }))
  await press('Add')
  await wait(2 * MINUTE)
  expect(open()).toBe(true)
  await wait(6_000)
  expect(open()).toBe(false)
  expect(told(/request from Laptop expired/)).toBe(true)
  // What the host then says counts.
  await end('added')
  expect(told(/Laptop.* is added/)).toBe(true)
})

it('gives an older host all of its time, as it does not say what is left', async () => {
  const now = Date.now() - 10 * MINUTE
  await hear(asked({ startedAt: now, expiresAt: now + 2 * MINUTE, remainingMs: undefined }))
  await wait(MINUTE)
  expect(open()).toBe(true)
  await wait(MINUTE + 6_000)
  expect(open()).toBe(false)
})

it('keeps one stuck computer of a batch from holding up or asking again about the others', async () => {
  const relays = ['a'.repeat(26), 'b'.repeat(26)]
  const names = ['studio', 'attic']
  const status = useHostsStore.getState().status!
  act(() =>
    useHostsStore.setState({
      status: {
        ...status,
        hosts: names.map((id, index) => ({
          ...status.hosts![0]!,
          id,
          name: id,
          relay: { id: relays[index]!, urls: ['https://relay.example.test'] },
        })),
      },
    }),
  )
  act(() => names.forEach(hostRequestsOpened))
  const group = { id: 'BwcHBwcHBwcHBwcHBwcHBw', hosts: relays }
  for (const name of names) await hear(asked({ group }), name)
  await vi.waitFor(() =>
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Add' }).disabled).toBe(false),
  )
  await press('Add')
  expect(answers).toEqual([
    ['studio', true],
    ['attic', true],
  ])
  await end('added', 'studio')
  // Still the approved question, now only about the other one.
  expect(told(/Waiting for Laptop to confirm/)).toBe(true)
  await press('Don’t add')
  expect(open()).toBe(false)
  expect(answers.slice(2)).toEqual([['attic', false]])
  act(() => names.forEach(hostRequestsClosed))
})
