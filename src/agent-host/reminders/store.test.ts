import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import {
  REMINDER_CHANGED,
  REMINDER_HANDLED,
  wallOf,
  type SessionReminder,
} from '@shared/session-reminders'
import { tempFolder } from '../testing/temp'
import { remindersFile, SessionReminders } from './store'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const START = new Date(2026, 5, 10, 9, 0).getTime()

let folder: string
let now: number
const open: SessionReminders[] = []

beforeEach(async () => {
  folder = await tempFolder('kettu-reminders-')
  now = START
})

afterEach(async () => {
  for (const store of open.splice(0)) {
    store.stop()
    await store.flush()
  }
})

/** A store on the folder's file, as one run of the host has it. */
async function run(sessions = { all: new Set(['s1', 's2']), archived: new Set<string>() }) {
  const due: { reminder: SessionReminder; late: boolean }[] = []
  const events: string[] = []
  const settled: string[] = []
  const store = new SessionReminders({
    file: remindersFile(path.join(folder), () => {}),
    sessions: {
      has: (id) => sessions.all.has(id),
      unreadable: () => false,
      archived: (id) => sessions.archived.has(id),
    },
    changed: ({ reminder, removedId }) =>
      events.push(reminder ? `${reminder.sessionId} ${reminder.status}` : `gone ${removedId}`),
    due: (reminder, late) => due.push({ reminder, late }),
    settled: (sessionId) => settled.push(sessionId),
    now: () => now,
  })
  await store.load()
  open.push(store)
  return { store, due, events, settled, sessions }
}

/** The clock moves and the timer's next look comes. */
async function later(store: SessionReminders, ms: number): Promise<void> {
  now += ms
  store.woke()
  await store.flush()
  await Promise.resolve()
}

const refusal = (run: () => unknown): unknown => {
  try {
    run()
  } catch (error) {
    return (error as { data?: { reason?: string } }).data?.reason
  }
  return undefined
}

it('keeps one reminder a session and has it after a restart', async () => {
  const first = await run()
  first.store.start()
  first.store.set({ sessionId: 's1', at: START + HOUR, note: '  look at\nCI ' })
  const at = START + 2 * HOUR
  const changed = first.store.set({ sessionId: 's1', at, wall: wallOf(at) })
  expect(first.store.list()).toEqual([changed])
  expect(changed).toMatchObject({ at, wall: wallOf(at), note: 'look at CI', status: 'pending' })
  expect(() => first.store.set({ sessionId: 's1', at: START - 1 })).toThrow()
  first.store.stop()
  await first.store.flush()

  const second = await run()
  expect(second.store.list()).toEqual([changed])
  second.store.start()
  await later(second.store, 2 * HOUR)
  expect(second.due).toMatchObject([{ reminder: { id: changed.id }, late: false }])
})

it('tells of one missed while Kettu was closed or asleep once, and says it is late', async () => {
  const first = await run()
  first.store.start()
  first.store.set({ sessionId: 's1', at: START + HOUR })
  first.store.stop()
  await first.store.flush()

  now += 5 * HOUR
  const second = await run()
  second.store.start()
  await later(second.store, 0)
  expect(second.due).toMatchObject([{ reminder: { at: START + HOUR, status: 'due' }, late: true }])
  // The clock turned back does not bring its time around again.
  await later(second.store, -5 * HOUR)
  await later(second.store, 6 * HOUR)
  expect(second.due).toHaveLength(1)
  second.store.stop()
  await second.store.flush()

  const third = await run()
  third.store.start()
  await later(third.store, MINUTE)
  expect(third.due).toEqual([])
  expect(third.store.list()).toMatchObject([{ status: 'due' }])
})

it('counts a reminder handled in several places once', async () => {
  const { store, events, settled } = await run()
  store.start()
  const { id } = store.set({ sessionId: 's1', at: START + HOUR })
  await later(store, HOUR)
  events.length = 0

  const done = store.complete('s1', id, 'opened')
  expect(done).toMatchObject({ status: 'done', how: 'opened' })
  expect(store.complete('s1', id, 'done')).toEqual(done)
  expect(refusal(() => store.set({ sessionId: 's1', at: now + HOUR, id }))).toBe(REMINDER_HANDLED)
  expect(events).toEqual(['s1 done'])
  expect(settled).toEqual(['s1'])
})

it('takes back a change, and refuses once something changed it since', async () => {
  const { store } = await run()
  store.start()
  const set = store.set({ sessionId: 's1', at: START + HOUR })
  await later(store, HOUR)
  const again = store.set({ sessionId: 's1', at: now + HOUR, id: set.id })
  expect(refusal(() => store.undo('s1', set.id, set.updatedAt))).toBe(REMINDER_HANDLED)
  expect(store.undo('s1', set.id, again.updatedAt)).toMatchObject({ status: 'due' })

  const fresh = store.set({ sessionId: 's2', at: now + HOUR })
  const cancelled = store.cancel('s2')!
  expect(store.undo('s2', cancelled.id, cancelled.updatedAt)).toMatchObject({ at: fresh.at })
})

it('goes with an archived session, comes back with it, and is deleted with it', async () => {
  const { store, due, events, sessions } = await run()
  store.start()
  const { id } = store.set({ sessionId: 's1', at: START + HOUR })
  store.set({ sessionId: 's2', at: START + 9 * HOUR })
  sessions.archived.add('s1')
  store.sessionsChanged()
  store.sessionsChanged()
  expect(events.slice(2)).toEqual([`gone ${id}`])
  await later(store, 3 * HOUR)
  expect(due).toEqual([])
  expect(store.list().map((item) => item.sessionId)).toEqual(['s2'])

  sessions.archived.delete('s1')
  store.sessionsChanged()
  await later(store, 0)
  expect(due).toMatchObject([{ reminder: { id }, late: true }])

  sessions.all.delete('s2')
  store.sessionRemoved('s2')
  store.stop()
  await store.flush()
  const next = await run(sessions)
  expect(next.store.list().map((item) => item.sessionId)).toEqual(['s1'])
})

it('hides one an undo brings back beside an archived session, and tells of it once restored', async () => {
  const { store, due, events, sessions } = await run()
  store.start()
  const { id } = store.set({ sessionId: 's1', at: START + HOUR / 2 })
  const cancelled = store.cancel('s1')!
  sessions.archived.add('s1')
  store.sessionsChanged()
  events.length = 0

  // Answered as gone, so the client that asked shows none either.
  expect(store.undo('s1', id, cancelled.updatedAt)).toBeNull()
  await later(store, HOUR)
  await later(store, HOUR)
  expect(store.list()).toEqual([])
  expect(events).toEqual([])
  expect(due).toEqual([])

  sessions.archived.delete('s1')
  store.sessionsChanged()
  await later(store, 0)
  await later(store, HOUR)
  expect(store.list()).toMatchObject([{ id, status: 'due' }])
  expect(due).toMatchObject([{ reminder: { id }, late: true }])
})

it('keeps one hidden when an undo takes back its last change while archived', async () => {
  const { store, events, sessions } = await run()
  store.start()
  store.set({ sessionId: 's1', at: START + HOUR, note: 'first' })
  const changed = store.set({ sessionId: 's1', at: START + 2 * HOUR })
  sessions.archived.add('s1')
  store.sessionsChanged()
  events.length = 0
  expect(store.undo('s1', changed.id, changed.updatedAt)).toBeNull()
  expect(events).toEqual([])
  sessions.archived.delete('s1')
  store.sessionsChanged()
  expect(store.list()).toMatchObject([{ at: START + HOUR, note: 'first', status: 'pending' }])
})

it('refuses the second of two snoozes made from the same state', async () => {
  const { store } = await run()
  store.start()
  const { id } = store.set({ sessionId: 's1', at: START + HOUR, note: 'look' })
  await later(store, HOUR)
  const expected = { at: START + HOUR, note: 'look' }
  const first = store.set({ sessionId: 's1', at: now + 2 * HOUR, note: 'B', id, expected })
  const second = { sessionId: 's1', at: now + HOUR / 2, note: 'A', id, expected }
  expect(refusal(() => store.set(second))).toBe(REMINDER_CHANGED)
  expect(refusal(() => store.set({ ...second, note: undefined }))).toBe(REMINDER_CHANGED)
  expect(store.list()).toEqual([first])

  // Saved again from what the refusal showed, it applies; so does one from an older client.
  const again = store.set({ ...second, expected: { at: first.at, note: 'B' } })
  expect(again).toMatchObject({ id, at: second.at, note: 'A' })
  expect(store.set({ sessionId: 's1', at: now + HOUR, id })).toMatchObject({ at: now + HOUR })
})

it('refuses a new reminder where another was set meanwhile, and not where one came due', async () => {
  const { store } = await run()
  store.start()
  const { at } = store.set({ sessionId: 's1', at: START + HOUR })
  expect(refusal(() => store.set({ sessionId: 's1', at: at + HOUR, expected: null }))).toBe(
    REMINDER_CHANGED,
  )
  await later(store, HOUR)
  expect(store.set({ sessionId: 's1', at: now + HOUR, expected: { at } }).status).toBe('pending')

  // A clock time that follows the time zone is the same one at another moment.
  const wall = wallOf(now + 3 * HOUR)
  store.set({ sessionId: 's2', at: now + 3 * HOUR, wall })
  const moved = { sessionId: 's2', at: now + HOUR, expected: { at: now + 2 * HOUR, wall } }
  expect(store.set(moved)).toMatchObject({ at: now + HOUR })
})

it('reports whether a session has an open (pending or due) reminder', async () => {
  const { store } = await run()
  store.start()
  expect(store.hasOpenFor('s1')).toBe(false)

  const { id } = store.set({ sessionId: 's1', at: START + HOUR })
  expect(store.hasOpenFor('s1')).toBe(true)

  await later(store, HOUR)
  expect(store.hasOpenFor('s1')).toBe(true)

  store.complete('s1', id, 'done')
  expect(store.hasOpenFor('s1')).toBe(false)

  store.set({ sessionId: 's2', at: now + HOUR })
  expect(store.hasOpenFor('s2')).toBe(true)
  store.cancel('s2')
  expect(store.hasOpenFor('s2')).toBe(false)
})

it('refuses a non-null expected edit after the open reminder was cancelled or completed', async () => {
  const { store } = await run()
  store.start()

  // Cancelled elsewhere while another client was editing the pending reminder.
  const first = store.set({ sessionId: 's1', at: START + HOUR, note: 'Follow up' })
  store.cancel('s1')
  expect(
    refusal(() =>
      store.set({
        sessionId: 's1',
        at: START + 2 * HOUR,
        note: 'Edited',
        expected: { at: first.at, note: first.note },
      }),
    ),
  ).toBe(REMINDER_HANDLED)
  expect(store.list()).toEqual([])

  // Came due and completed elsewhere while another client still held its pending expected snapshot.
  const second = store.set({ sessionId: 's1', at: START + HOUR, note: 'Check build' })
  await later(store, HOUR)
  store.complete('s1', second.id, 'done')
  expect(
    refusal(() =>
      store.set({
        sessionId: 's1',
        at: now + 2 * HOUR,
        note: 'Snoozed',
        expected: { at: second.at, note: second.note },
      }),
    ),
  ).toBe(REMINDER_HANDLED)
  expect(store.hasOpenFor('s1')).toBe(false)

  // Null or omitted expected still creates a new reminder when none is open.
  const createdWithNull = store.set({ sessionId: 's1', at: now + HOUR, expected: null })
  expect(createdWithNull.status).toBe('pending')
  store.cancel('s1')
  const createdUnconditional = store.set({ sessionId: 's1', at: now + HOUR })
  expect(createdUnconditional.status).toBe('pending')
})
