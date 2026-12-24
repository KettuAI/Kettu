import { describe, expect, it } from 'vitest'
import { fileAnswer, parseByteRange } from './byte-range'

describe('the part of a file a Range header asks for', () => {
  it.each([
    ['bytes=0-', { start: 0, end: 99 }],
    ['bytes=40-', { start: 40, end: 99 }],
    ['bytes=0-0', { start: 0, end: 0 }],
    ['bytes=10-19', { start: 10, end: 19 }],
    ['bytes=90-5000', { start: 90, end: 99 }],
    ['bytes=-10', { start: 90, end: 99 }],
    ['bytes=-5000', { start: 0, end: 99 }],
    ['bytes=100-', 'outside'],
    ['bytes=99999999999999999999999-', 'outside'],
    ['bytes=-0', 'outside'],
    [null, null],
    ['', null],
    ['bytes=-', null],
    ['bytes=20-10', null],
    ['bytes=0-1,5-6', null],
    ['bytes=a-b', null],
    ['bytes=1.5-3', null],
    ['bytes=--5', null],
    ['items=0-5', null],
  ])('reads %s', (header, part) => {
    expect(parseByteRange(header, 100)).toEqual(part)
  })

  it('has no part of an empty file', () => {
    expect(parseByteRange('bytes=0-', 0)).toBe('outside')
    expect(parseByteRange('bytes=-5', 0)).toBe('outside')
    expect(fileAnswer(null, null, 0)).toMatchObject({ status: 200, range: null })
  })

  it('sends the whole file to a request that names a validator', () => {
    expect(fileAnswer('bytes=5-', '"etag"', 100)).toMatchObject({ status: 200, range: null })
  })
})
