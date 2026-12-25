// A time picked for a reminder that was changed elsewhere since: nothing is saved over the change
// until the user saves again, and what they wrote stays at hand.

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { PortRequestError } from '@shared/port-rpc'
import {
  REMINDER_CHANGED,
  REMINDER_HANDLED,
  wallOf,
  type SessionReminder,
  type SetReminderParams,
} from '@shared/session-reminders'
import { Toaster } from '@renderer/components/affect/toaster'
import {
  askCustomTime,
  openTimeMenu,
  sessionTimeAsk,
  useTimeAsk,
} from '@renderer/features/reminders/model'
import { ReminderLayer } from '@renderer/features/reminders/reminder-layer'
import { receiveReminder, useRemindersStore } from '@renderer/stores/reminders'

const HOUR = 60 * 60_000
const base = Math.floor(Date.now() / 60_000) * 60_000
const open: SessionReminder = {
  id: 'r1',
  sessionId: 's1',
  at: base + 30 * HOUR,
  note: 'first',
  setAt: 1,
  updatedAt: 2,
  status: 'pending',
}

/** What the host keeps, which this window has not heard of. */
let kept: SessionReminder | null
let sent: SetReminderParams[]
let listCalls: number

beforeEach(() => {
  kept = { ...open, at: base + 50 * HOUR, note: 'theirs', updatedAt: 3 }
  sent = []
  listCalls = 0
  const request = (method: string, params: SetReminderParams) => {
    if (method === 'reminders.list') {
      listCalls += 1
      return Promise.resolve({ reminders: kept ? [kept] : [] })
    }
    if (method !== 'reminders.set') return new Promise(() => {})
    sent.push(params)
    const { expected } = params
    if (!kept) {
      if (expected !== undefined && expected !== null) {
        return Promise.reject(
          new PortRequestError({
            code: 'conflict',
            message: 'Handled',
            data: { reason: REMINDER_HANDLED },
          }),
        )
      }
      kept = {
        ...open,
        id: 'r2',
        at: params.at,
        updatedAt: 4,
        ...(params.note ? { note: params.note } : {}),
      }
      return Promise.resolve({ reminder: kept })
    }
    if (expected && (expected.at !== kept.at || expected.note !== kept.note)) {
      const data = { reason: REMINDER_CHANGED, reminder: kept }
      return Promise.reject(new PortRequestError({ code: 'conflict', message: 'Changed', data }))
    }
    const { at, note = kept.note } = params
    kept = { ...kept, at, updatedAt: kept.updatedAt + 1, ...(note ? { note } : {}) }
    return Promise.resolve({ reminder: kept })
  }
  const page = window.kettu as unknown as Record<PropertyKey, unknown>
  Object.defineProperty(window, 'kettu', {
    configurable: true,
    value: new Proxy(page, {
      get: (known, key) => (key === 'agents' ? { request } : known[key]),
    }),
  })
  receiveReminder({ type: 'reminder.changed', reminder: open }, null)
  render(
    <>
      <Toaster />
      <ReminderLayer />
    </>,
  )
})
afterEach(() => {
  cleanup()
  receiveReminder({ type: 'reminder.changed', removedId: 'r1' }, null)
  useTimeAsk.setState({ menu: null, custom: null })
})

const note = () => screen.getByLabelText<HTMLInputElement>(/^Note/)
const time = () => screen.getByLabelText<HTMLInputElement>('Time')
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Set reminder' }))
const ask = () => act(() => askCustomTime(sessionTimeAsk('s1', 'Session')))

it('keeps the dialog open with the new time and note, and saves on the next click', async () => {
  ask()
  fireEvent.change(note(), { target: { value: 'mine' } })
  save()
  await screen.findByText('Changed on another device')
  expect(sent).toMatchObject([{ note: 'mine', expected: { at: open.at, note: 'first' } }])
  expect(note().value).toBe('theirs')
  expect(time().value).toBe(wallOf(base + 50 * HOUR).split('T')[1])
  expect(screen.getByText('mine')).toBeTruthy()

  // A second change elsewhere leaves what the user wrote where it was.
  kept = { ...kept!, note: 'theirs again', updatedAt: 9 }
  save()
  await waitFor(() => expect(note().value).toBe('theirs again'))
  fireEvent.click(screen.getByRole('button', { name: 'Use mine' }))
  expect(note().value).toBe('mine')
  save()
  await waitFor(() => expect(useTimeAsk.getState().custom).toBeNull())
  expect(kept).toMatchObject({ note: 'mine', at: open.at })
})

it('opens the menu again for a fixed time, and saves on the next click', async () => {
  act(() => openTimeMenu(sessionTimeAsk('s1', 'Session'), null))
  fireEvent.click(await screen.findByRole('menuitem', { name: /In 2 hours/ }))
  await screen.findByText('Changed on another device')
  expect(screen.getByText(/theirs/)).toBeTruthy()
  expect(kept!.at).toBe(base + 50 * HOUR)

  fireEvent.click(screen.getByRole('menuitem', { name: /In 2 hours/ }))
  await waitFor(() => expect(kept!.at).toBeLessThan(base + 3 * HOUR))
  expect(kept!.note).toBe('theirs')
  expect(sent).toHaveLength(2)
})

it('closes the dialog, refreshes reminders, and notifies when the reminder was handled elsewhere', async () => {
  kept = null
  ask()
  fireEvent.change(note(), { target: { value: 'mine' } })
  save()

  await waitFor(() => expect(useTimeAsk.getState().custom).toBeNull())
  await waitFor(() => expect(useRemindersStore.getState().openBySession.s1).toBeUndefined())
  expect(listCalls).toBeGreaterThanOrEqual(1)
  expect(await screen.findByText('This reminder was already handled')).toBeTruthy()
  expect(kept).toBeNull()
})

it('does not reopen the menu and refreshes reminders when a preset pick hits REMINDER_HANDLED', async () => {
  kept = null
  act(() => openTimeMenu(sessionTimeAsk('s1', 'Session'), null))
  fireEvent.click(await screen.findByRole('menuitem', { name: /In 2 hours/ }))

  await waitFor(() => expect(useRemindersStore.getState().openBySession.s1).toBeUndefined())
  expect(useTimeAsk.getState().menu).toBeNull()
  expect(listCalls).toBeGreaterThanOrEqual(1)
  expect(await screen.findByText('This reminder was already handled')).toBeTruthy()
  expect(kept).toBeNull()
})
