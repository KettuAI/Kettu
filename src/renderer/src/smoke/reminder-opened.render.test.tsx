// Going to a session handles its due reminder, as the reminder's own Open does.

import { fireEvent } from '@testing-library/react'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { startWindow } from './reminder-window'

let app: Awaited<ReturnType<typeof startWindow>>
let restored: { main: unknown; handled: string[]; status: string | undefined }

beforeAll(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  app = await startWindow('desktop')
  restored = { main: app.main(), handled: [...app.handled], status: app.status('first') }
}, 60_000)
afterAll(() => vi.restoreAllMocks())
beforeEach(() => app.fresh())

it('leaves one of the session a start restores', () => {
  expect(restored).toMatchObject({
    main: { kind: 'session', sessionId: 'first' },
    handled: [],
    status: 'due',
  })
})

it('handles one whose session is opened from a page', async () => {
  app.set('second', 'due')
  app.open('second')
  await app.settled()
  expect(app.handled).toEqual(['r-second opened'])
  expect(app.status('second')).toBe('done')
})

it('handles one the keyboard goes to', async () => {
  app.open('first')
  app.set('second', 'due')
  app.set('third', 'due')
  fireEvent.keyDown(window, { key: '}', code: 'BracketRight', metaKey: true, shiftKey: true })
  await app.settled()
  const { sessionId } = app.main() as { sessionId: string }
  expect(['second', 'third']).toContain(sessionId)
  expect(app.handled).toEqual([`r-${sessionId} opened`])
})

it('handles one Back goes to', async () => {
  app.open('first')
  app.open('second')
  app.set('first', 'due')
  app.back()
  await app.settled()
  expect(app.handled).toEqual(['r-first opened'])
})

it('handles one a notification or a link opens, also in a hidden window', async () => {
  app.set('second', 'due')
  app.command({ kind: 'open-session', sessionId: 'second' })
  await app.settled()
  expect(app.handled).toEqual(['r-second opened'])

  app.set('third', 'due')
  app.hide(true)
  app.command({ kind: 'open-session', sessionId: 'third' })
  app.hide(false)
  await app.settled()
  expect(app.handled).toEqual(['r-second opened', 'r-third opened'])
})

it('leaves one that is not due', async () => {
  app.set('second', 'pending')
  app.open('second')
  await app.settled()
  expect(app.handled).toEqual([])
  expect(app.status('second')).toBe('pending')
})

it('leaves one that comes due in the open session until the user comes back to it', async () => {
  app.open('second')
  app.set('second', 'due')
  app.open('second')
  app.hide(true)
  app.hide(false)
  await app.settled()
  expect(app.handled).toEqual([])

  app.open('first')
  app.open('second')
  await app.settled()
  expect(app.handled).toEqual(['r-second opened'])
})

it('handles one on the computer that keeps it, once its reminders are read', async () => {
  const { read } = await app.connect()
  app.open('far')
  await app.settled()
  expect(app.handled).toEqual([])
  read()
  await app.settled()
  expect(app.handled).toEqual(['studio r-far opened'])

  // Away before this computer knows it: the reminder stays due there.
  await app.fresh()
  app.disconnected()
  app.dueFar()
  ;(await app.connect()).read()
  await app.settled()
  app.drop()
  app.open('far')
  await app.settled()
  expect(app.handled).toEqual([])
  expect(app.status('far')).toBe('due')
  app.disconnected()
  ;(await app.connect()).read()
  await app.settled()
  expect(app.handled).toEqual([])
  expect(app.status('far')).toBe('due')
})
