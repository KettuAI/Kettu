import { expect, it } from 'vitest'
import type { SessionRecord } from '../storage'
import { WorkViews } from './work-views'

it('counts a look at Bot work until the session changes again (#10093)', () => {
  let now = 10
  const front = new Set<string>()
  const views = new WorkViews({ now: () => now, inFront: (id) => front.has(id) })
  const work = { id: 'w', origin: 'bot_work', updatedAt: 5 } as SessionRecord
  expect(views.seen(work)).toBe(false)
  expect(views.note(work)).toBe(true)
  expect(views.seen(work)).toBe(true)

  now = 20
  const failed = { ...work, updatedAt: 20 } as SessionRecord
  expect(views.seen(failed)).toBe(false)
  front.add('w')
  expect(views.seen(failed)).toBe(true)
  expect(views.note({ ...work, origin: 'user' } as SessionRecord)).toBe(false)
})
