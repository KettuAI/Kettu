import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { REMINDER_HANDLED, wallOf, type SessionReminder } from '@shared/session-reminders'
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
