import { expect, it } from 'vitest'
import { redactProxyCredentials } from './proxy-text'

it.each(['http://', 'socks5://', ''])('masks malformed %s proxy credentials', (scheme) => {
  for (const password of ['p#ss', 'p/#ss', 'p?#ss', 'p@#ss', 'p#ss@word', 'p://#ss']) {
    expect(redactProxyCredentials(`${scheme}alice:${password}@proxy.test:8`)).toBe(
      `${scheme}•••@proxy.test:8`,
    )
  }
})

it.each(['p/ss', 'p?ss', 'p@ss'])('preserves existing credential boundaries for %s', (password) => {
  expect(redactProxyCredentials(`http://alice:${password}@proxy.test:8/#info@team`)).toBe(
    'http://•••@proxy.test:8/#info@team',
  )
})

it.each([
  'http://proxy.test:8/#info@team',
  'http://proxy.test:8#info@team',
  'proxy.test:8#info@team',
  'http://proxy.test/#https://docs.test/@team',
  'http://proxy.test:bad/#info@team,http://other.test/#team@docs',
  'http://proxy.test:bad/#info@team http://other.test/#team@docs',
  'not a url',
])('keeps input without credentials: %s', (url) => {
  expect(redactProxyCredentials(url)).toBe(url)
})

it('keeps separate proxy addresses in text', () => {
  const text = 'via http://alice:word@one.test:8 then http://bob:word@two.test:9#info@team'
  expect(redactProxyCredentials(text)).toBe(
    'via http://•••@one.test:8 then http://•••@two.test:9#info@team',
  )
})
