// The read of a computer's reminders, which goes on after a failure for as long as it is connected.

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SessionReminder } from '@shared/session-reminders'
import { PortRequestError, type PortErrorCode } from '@shared/port-rpc'
import { sessionKey } from '@shared/session-keys'
import { learnSessionHosts } from '@renderer/lib/host'
import {
  loadReminders,
  receiveReminder,
  remindedSessionsOpened,
  remindersHostClosed,
  useRemindersStore,
} from '@renderer/stores/reminders'

const FAR = sessionKey('studio', 'far')

const due: SessionReminder = {
  id: 'r1',
  sessionId: 'far',
  at: 1_000,
  setAt: 1,
  updatedAt: 2,
  status: 'due',
}

let failure: PortErrorCode | null
let calls: string[]

beforeEach(() => {
  vi.useFakeTimers()
  failure = null
  calls = []
  learnSessionHosts('studio', ['far'])
  const request = (_host: string, method: string) => {
    calls.push(method)
    if (failure) return Promise.reject(new PortRequestError({ code: failure, message: 'No' }))
    return Promise.resolve(
      method === 'reminders.list'
        ? { reminders: [structuredClone(due)] }
        : { reminder: { ...due, status: 'done', updatedAt: 3 } },
    )
  }
  Object.defineProperty(window, 'kettu', { configurable: true, value: { hosts: { request } } })
})
afterEach(() => {
  remindersHostClosed('studio')
  vi.useRealTimers()
})

const HOUR = 60 * 60_000
const shown = () => Object.keys(useRemindersStore.getState().byId)

it('reads again after a failure, and handles what was opened meanwhile', async () => {
  failure = 'timeout'
  await loadReminders('studio')
  remindedSessionsOpened([FAR])
  expect(calls).toEqual(['reminders.list'])
  failure = null
  await vi.advanceTimersByTimeAsync(HOUR)
  expect(calls).toEqual(['reminders.list', 'reminders.list', 'reminders.complete'])
  expect(shown()).toEqual(['r1'])
})

it('waits longer each time, and gives up in the end', async () => {
  failure = 'timeout'
  const start = Date.now()
  const at: number[] = []
  const push = calls.push.bind(calls)
  calls.push = (...items) => {
    at.push(Date.now() - start)
    return push(...items)
  }
  await loadReminders('studio')
  await vi.advanceTimersByTimeAsync(HOUR)
  const waits = at.slice(1).map((time, i) => time - at[i]!)
  expect(waits.length).toBeGreaterThan(2)
  expect(waits.length).toBeLessThan(10)
  expect(Math.min(...waits)).toBeGreaterThanOrEqual(1_000)
  expect(waits).toEqual([...waits].sort((a, b) => a - b))
  // Handled by itself again, not kept for a read that never comes.
  receiveReminder({ type: 'reminder.changed', reminder: { ...due, sessionId: FAR } }, 'studio')
  failure = null
  remindedSessionsOpened([FAR])
  expect(calls.at(-1)).toBe('reminders.complete')
})

it('stops once the connection ends, and starts over with the next', async () => {
  failure = 'timeout'
  await loadReminders('studio')
  remindersHostClosed('studio')
  await vi.advanceTimersByTimeAsync(HOUR)
  expect(calls).toHaveLength(1)

  await loadReminders('studio')
  failure = null
  await vi.advanceTimersByTimeAsync(HOUR)
  expect(calls).toHaveLength(3)
  expect(shown()).toEqual(['r1'])
})

it('asks a computer from before reminders once', async () => {
  failure = 'unknown_method'
  await loadReminders('studio')
  await vi.advanceTimersByTimeAsync(HOUR)
  expect(calls).toHaveLength(1)
})
