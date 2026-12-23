// The days the clocks change, in New York: 01:15 comes twice on 2027-11-07, and 02:30 never on
// 2027-03-14. The process's time zone is set, which takes a process of its own.

import { afterAll, beforeAll, expect, it } from 'vitest'
import { pickedMoment, wallOf } from '@shared/session-reminders'
import { tempFolder } from '../testing/temp'
import { remindersFile, SessionReminders } from './store'

const MINUTE = 60_000
const zone = process.env.TZ

beforeAll(() => {
  process.env.TZ = 'America/New_York'
})
afterAll(() => {
  if (zone === undefined) delete process.env.TZ
  else process.env.TZ = zone
})

const utc = (text: string): number => Date.parse(`${text}Z`)

/** Sets one, saves the form over it as `edit` leaves it, and answers when it told, in minutes. */
async function told(
  start: number,
  set: { at: number; wall?: string },
  edit: (wall: string) => string,
): Promise<{ at: number; note?: string; after: number[] }> {
  let now = start
  const after: number[] = []
  const store = new SessionReminders({
    file: remindersFile(await tempFolder('kettu-clock-'), () => {}),
    sessions: { has: () => true, unreadable: () => false, archived: () => false },
    changed: () => {},
    due: () => after.push((now - start) / MINUTE),
    settled: () => {},
    now: () => now,
  })
  await store.load()
  store.start()
  const kept = store.set({ sessionId: 's1', ...set })
  const picked = pickedMoment(edit(wallOf(kept.at)), kept)!
  const saved = store.set({ sessionId: 's1', ...picked, note: 'Read it' })
  for (let minute = 0; minute < 240; minute += 15) {
    now += 15 * MINUTE
    store.woke()
    await store.flush()
    await Promise.resolve()
  }
  store.stop()
  await store.flush()
  return { at: saved.at, ...(saved.note ? { note: saved.note } : {}), after }
}

it('keeps the second 01:15 when only the note changes on the day the clocks go back', async () => {
  const start = utc('2027-11-07T04:15')
  const at = start + 120 * MINUTE
  expect(wallOf(at)).toBe('2027-11-07T01:15')
  expect(await told(start, { at }, (wall) => wall)).toEqual({ at, note: 'Read it', after: [120] })
})

it('takes the earlier of the two when the time is changed into the hour that repeats', async () => {
  const start = utc('2027-11-07T04:15')
  const { at, after } = await told(start, { at: start + 120 * MINUTE }, () => '2027-11-07T01:30')
  expect(at).toBe(utc('2027-11-07T05:30'))
  expect(after).toEqual([75])
})

it('keeps the time when only the note changes on the day the clocks go forward', async () => {
  const start = utc('2027-03-14T06:15')
  const at = start + 120 * MINUTE
  expect(wallOf(at)).toBe('2027-03-14T04:15')
  expect(await told(start, { at }, (wall) => wall)).toEqual({ at, note: 'Read it', after: [120] })
})

it('takes a changed time on the day the clocks go forward', async () => {
  const start = utc('2027-03-14T06:15')
  const set = { at: start + 120 * MINUTE }
  expect(await told(start, set, () => '2027-03-14T03:30')).toMatchObject({
    at: utc('2027-03-14T07:30'),
    after: [75],
  })
  // 02:30 is not on the clock that day: an hour on, as the system reads it.
  expect(await told(start, set, () => '2027-03-14T02:30')).toMatchObject({
    at: utc('2027-03-14T07:30'),
    after: [75],
  })
})

it('keeps a clock time that follows the time zone, and names none for an incomplete one', () => {
  const kept = { at: utc('2027-11-08T14:00'), wall: '2027-11-08T09:00' }
  expect(pickedMoment('2027-11-08T09:00', kept)).toEqual(kept)
  expect(pickedMoment('2027-11-08T09:05', kept)).toEqual({
    at: utc('2027-11-08T14:05'),
    wall: '2027-11-08T09:05',
  })
  expect(pickedMoment('2027-11-08T', kept)).toBeNull()
})
