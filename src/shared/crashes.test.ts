import { expect, test } from 'vitest'
import { pageLoad } from './crashes'

const LOAD = {
  main: 'session',
  side: 'files',
  sessions: 3,
  longestSession: 1200,
  entries: 1500,
  panes: 2,
  openTerminals: 1,
  images: 40,
  imageMegapixels: 96,
  heapMb: 812,
}

test('takes only the numbers and kinds of a load, so the log never gets anything else', () => {
  expect(pageLoad({ ...LOAD, title: 'My secret plan', path: '/Users/me/work' })).toEqual(LOAD)
  expect(pageLoad({ ...LOAD, side: null })).toEqual({ ...LOAD, side: null })
})

test('rejects a load with text, an unknown kind or a missing number', () => {
  for (const value of [
    null,
    'session',
    { ...LOAD, main: '/Users/me/work' },
    { ...LOAD, sessions: 'My secret plan' },
    { ...LOAD, entries: -1 },
    { ...LOAD, heapMb: Number.NaN },
    { ...LOAD, images: undefined },
  ]) {
    expect(pageLoad(value)).toBeNull()
  }
})
