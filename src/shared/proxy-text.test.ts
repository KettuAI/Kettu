import { expect, it } from 'vitest'
import { redactProxyCredentials } from './proxy-text'

it.each([
  'alice:p#ss',
  'alice:123#secret',
  'alice:#secret',
  'ali#ce:secret',
  'tok#en',
  'alice:80/a#secret',
  'alice:80?a#secret',
  'alice:p@ss#word',
  'alice:p# s',
  'alice:p#\ns',
  'alice:p#s,http://x',
  'alice:p#s;http://x',
  'alice:p/#ss',
  'alice:p?#ss',
  'alice:p://#ss',
  'alice:secret@proxy.test:8/path@bad:port#info',
  'proxy.test:8/#info',
])('masks the whole ambiguous prefix in %s', (userinfo) => {
  for (const scheme of ['', 'http://', 'socks5://']) {
    expect(redactProxyCredentials(`${scheme}${userinfo}@proxy.test:8080`)).toBe(
      `${scheme}•••@proxy.test:8080`,
    )
  }
})

it.each(['not a url', 'proxy.test:8', 'http://proxy.test:8/#info'])('keeps %s', (input) => {
  expect(redactProxyCredentials(input)).toBe(input)
})

it.each(['p/ss', 'p?ss', 'p@ss'])('keeps unambiguous context after %s credentials', (password) => {
  expect(redactProxyCredentials(`http://alice:${password}@proxy.test:8/#info`)).toBe(
    'http://•••@proxy.test:8/#info',
  )
})
