import { expect, it } from 'vitest'
import { findBareHostLinks } from './bare-host-links'

// Counting the brackets anew for each one taken off made this take ten seconds.
it('takes a long run of closing brackets off an address without freezing', () => {
  expect(findBareHostLinks(`see localhost:8080/a(b)${')'.repeat(40_000)}.`)).toEqual([
    { from: 4, to: 23, url: 'http://localhost:8080/a(b)' },
  ])
})
