import { expect, it } from 'vitest'
import type { MarketPeopleCall } from '@shared/market-people'
import { runMarketCall, type Fetch } from './market-api'

const LISTING = 'abcdefgh23'

interface Sent {
  path: string
  search: string
  method: string
  signedIn: boolean
  body: unknown
}

/** Asks as the pages do, with `answer` as the service's. */
async function ask(call: MarketPeopleCall, answer: () => Response, token: string | null = 't1') {
  const sent: Sent[] = []
  const fetch: Fetch = async (url, init) => {
    const parsed = new URL(url)
    sent.push({
      path: parsed.pathname,
      search: parsed.search,
      method: init.method ?? 'GET',
      signedIn: new Headers(init.headers).has('authorization'),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
    })
    return answer()
  }
  const signedOut = new Error('signed out')
  const answered = await runMarketCall(
    { kind: 'people', call },
    {
      base: 'https://www.kettu.sh',
      fetch,
      signedOut: (error) => error === signedOut,
      withToken: async (use) => {
        if (token === null) throw signedOut
        return use(token)
      },
    },
  )
  return { sent, answered }
}

const json = (body: unknown) => () =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })

it('keeps only links that stay an https address once they are one', async () => {
  const links = [
    { kind: 'github', value: 'miyuu' },
    { kind: 'site', value: 'miyuu.example/themes' },
    { kind: 'github', value: 'miyuu/../../login' },
    { kind: 'site', value: 'javascript:alert(1)' },
    { kind: 'site', value: 'kettu.sh@evil.example' },
    { kind: 'mail', value: 'miyuu.example' },
  ]
  const { answered } = await ask(
    { do: 'author', handle: 'miyuu' },
    json({ author: { handle: 'miyuu', name: 'miyuu', links }, listings: [{ id: 7 }, null] }),
  )
  expect(answered).toMatchObject({
    result: { author: { handle: 'miyuu', links: links.slice(0, 2) }, listings: [] },
  })
})

it('takes a picture only as one of the kinds it shows, without doubling the API prefix', async () => {
  const picture = (type: string) => () =>
    new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': type } })
  const prefixed = {
    do: 'picture',
    path: '/api/v1/marketplace/authors/miyuu/avatar?v=3',
  } as const
  const ok = await ask(prefixed, picture('image/webp'), null)
  expect(ok.sent).toEqual([
    {
      path: '/api/v1/marketplace/authors/miyuu/avatar',
      search: '?v=3',
      method: 'GET',
      signedIn: false,
      body: null,
    },
  ])
  expect(ok.answered).toEqual({
    result: { type: 'image/webp', data: 'AQID' },
  })
  const relative = { do: 'picture', path: '/authors/miyuu/avatar?v=4' } as const
  const relOk = await ask(relative, picture('image/png'))
  expect(relOk.sent[0]).toMatchObject({
    path: '/api/v1/marketplace/authors/miyuu/avatar',
    search: '?v=4',
  })
  expect(relOk.answered).toEqual({
    result: { type: 'image/png', data: 'AQID' },
  })
  expect((await ask(prefixed, picture('image/svg+xml'))).answered).toHaveProperty('error')
  expect((await ask(prefixed, picture('text/html'))).answered).toHaveProperty('error')
})

it('sends a tip once, with the key that names it', async () => {
  const key = '3f2b8c1e-9d4a-4c7b-8e21-5a6f7d8c9b0a'
  const { sent, answered } = await ask(
    { do: 'tip', listing: LISTING, amount: 5, message: 'Thanks', anonymous: true, key },
    json({ id: 't_1', undoUntil: '2026-12-25T10:00:30.000Z', balance: 33 }),
  )
  expect(sent).toEqual([
    {
      path: expect.stringMatching(new RegExp(`/listings/${LISTING}/tips$`)) as string,
      search: '',
      method: 'POST',
      signedIn: true,
      body: { amount: 5, message: 'Thanks', anonymous: true, key },
    },
  ])
  expect(answered).toEqual({
    result: { id: 't_1', undoUntil: '2026-12-25T10:00:30.000Z', balance: 33 },
  })
})

it('names nobody for a tip given without a name', async () => {
  const { answered } = await ask(
    { do: 'tips', listing: LISTING },
    json({
      sum: 5,
      people: 1,
      accepts: true,
      yours: null,
      items: [{ id: 't_1', by: null, account: 'a_1', amount: 5, said: [], at: '2026-12-25' }],
    }),
  )
  expect(answered).toMatchObject({
    result: {
      items: [{ id: 't_1', by: null, amount: 5, said: [], at: '2026-12-25', yours: false }],
    },
  })
  expect(JSON.stringify(answered)).not.toContain('a_1')
})

it('asks without the account only for what anyone may read', async () => {
  const issues = await ask({ do: 'issues', listing: LISTING }, json({ items: [] }), null)
  expect(issues.sent).toEqual([expect.objectContaining({ signedIn: false })])
  expect(issues.answered).toHaveProperty('result')

  const points = await ask({ do: 'points' }, json({ balance: 5 }), null)
  expect(points.sent).toEqual([])
  expect(points.answered).toHaveProperty('error')
})
