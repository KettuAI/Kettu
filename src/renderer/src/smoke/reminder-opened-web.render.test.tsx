import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { startWindow } from './reminder-window'

let app: Awaited<ReturnType<typeof startWindow>>

beforeAll(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  app = await startWindow('web')
}, 60_000)
afterAll(() => vi.restoreAllMocks())

it('handles a due reminder in the web client once its session is opened, not restored', async () => {
  expect(app.main()).toMatchObject({ kind: 'session', sessionId: 'first' })
  expect(app.handled).toEqual([])
  app.set('second', 'due')
  app.open('second')
  await app.settled()
  expect(app.handled).toEqual(['r-second opened'])
})
