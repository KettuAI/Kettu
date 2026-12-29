import { expect, it } from 'vitest'
import { findLocalUrl } from './terminal-text'

it.each([
  ['', 'http://localhost:5173/Function_(old)', ''],
  ['', 'http://localhost:5173/?ids=[1,2]', ''],
  ['', 'http://localhost:5173/users/{id}', ''],
  ['(', 'http://localhost:5173/docs/Function_(old)', ').'],
  ['[', 'http://[::1]:3000/?ids=[1,2]', ']'],
  ['', 'http://localhost:3000/1)_func()', ''],
  ['', 'http://localhost:3000/?a=]&ids=[1,2]', ''],
])('keeps the address of %s%s%s whole', (before, url, after) => {
  expect(findLocalUrl(`Local: ${before}${url}${after}`)).toBe(url)
})
