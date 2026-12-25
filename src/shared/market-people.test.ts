import { expect, it } from 'vitest'
import {
  isPicturePath,
  MARKET_PEOPLE_LIMITS,
  marketPeopleCallOf,
  type MarketPeopleCall,
} from './market-people'

const LISTING = 'abcdefgh23'
const KEY = '3f2b8c1e-9d4a-4c7b-8e21-5a6f7d8c9b0a'

const TIP = { do: 'tip', listing: LISTING, amount: 5, anonymous: false, key: KEY }
const ISSUE = {
  do: 'report-issue',
  listing: LISTING,
  kind: 'bug',
  title: 'Pictures get no answer',
  body: '',
  version: '1.2.0',
}

it('takes the calls the pages send', () => {
  const calls: MarketPeopleCall[] = [
    { do: 'author', handle: 'miyuu' },
    { do: 'picture', path: '/avatars/miyuu.webp?v=3' },
    { do: 'set-profile', change: { bio: 'Themes', acceptTips: false } },
    { do: 'issues', listing: LISTING },
    { ...ISSUE, do: 'report-issue', kind: 'bug', log: 'line' },
    { do: 'set-issue', issue: 'i_1', state: 'declined', reason: 'By design' },
    { do: 'count', kind: 'skill', name: 'anthropics/skills/pdf', how: 'install' },
    { ...TIP, do: 'tip', message: 'Thanks' },
    { do: 'report', about: 'author', id: 'miyuu', reason: 'fake' },
    { do: 'points' },
  ]
  for (const call of calls) expect(marketPeopleCallOf(call), call.do).toBe(call)
})

it('refuses what would leave the address it goes into', () => {
  for (const path of ['/a/../../points', 'https://a.example/a', 'a.png', '/a#b', '/a?v=1&b=2']) {
    expect(isPicturePath(path), path).toBe(false)
  }
  for (const id of ['', '..', 'a/b', 'a?b', 'x'.repeat(65), 7, null]) {
    expect(marketPeopleCallOf({ do: 'issue', issue: id })).toBeNull()
    expect(marketPeopleCallOf({ do: 'untip', tip: id })).toBeNull()
    expect(marketPeopleCallOf({ do: 'tips', listing: id })).toBeNull()
    expect(marketPeopleCallOf({ do: 'author', handle: id })).toBeNull()
  }
})

it('refuses a tip of no whole number of points, too many, or without its key', () => {
  for (const amount of [0, -5, 1.5, NaN, Infinity, MARKET_PEOPLE_LIMITS.tip + 1, '5', undefined]) {
    expect(marketPeopleCallOf({ ...TIP, amount })).toBeNull()
  }
  expect(marketPeopleCallOf({ ...TIP, key: 'again' })).toBeNull()
  expect(marketPeopleCallOf({ ...TIP, anonymous: undefined })).toBeNull()
  expect(
    marketPeopleCallOf({ ...TIP, message: 'x'.repeat(MARKET_PEOPLE_LIMITS.tipMessage + 1) }),
  ).toBeNull()
})

it('refuses text past its limit, and an unknown call or choice', () => {
  const { title, body, log } = MARKET_PEOPLE_LIMITS
  expect(marketPeopleCallOf({ ...ISSUE, title: 'x'.repeat(title + 1) })).toBeNull()
  expect(marketPeopleCallOf({ ...ISSUE, title: '  ' })).toBeNull()
  expect(marketPeopleCallOf({ ...ISSUE, body: 'x'.repeat(body + 1) })).toBeNull()
  expect(marketPeopleCallOf({ ...ISSUE, log: 'x'.repeat(log + 1) })).toBeNull()
  expect(marketPeopleCallOf({ do: 'set-issue', issue: 'i_1', state: 'declined' })).toBeNull()
  expect(marketPeopleCallOf({ do: 'set-issue', issue: 'i_1', state: 'fixed' })).toBeNull()
  expect(marketPeopleCallOf({ do: 'set-picture', type: 'image/svg+xml', data: '' })).toBeNull()
  expect(marketPeopleCallOf({ do: 'set-profile', change: { acceptTips: 'no' } })).toBeNull()
  expect(marketPeopleCallOf({ do: 'report', about: 'tip', id: 't_1', reason: 'fake' })).toBeNull()
  for (const value of [null, [], 'points', {}, { do: 'balance' }]) {
    expect(marketPeopleCallOf(value)).toBeNull()
  }
})
