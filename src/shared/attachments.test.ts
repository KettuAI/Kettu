import { describe, expect, it } from 'vitest'
import { readTextThumb, textThumb } from './attachments'

describe('textThumb', () => {
  it('truncates lines on whole UTF-16 characters so emoji at the 120-unit boundary does not throw', () => {
    const boundary = `${'a'.repeat(119)}😀${'b'.repeat(200)}`
    const thumb = textThumb(boundary)
    expect(readTextThumb(thumb)).toEqual({
      lines: ['a'.repeat(119)],
      count: 1,
    })

    const fits = `${'a'.repeat(118)}😀${'b'.repeat(200)}`
    expect(readTextThumb(textThumb(fits))).toEqual({
      lines: [`${'a'.repeat(118)}😀`],
      count: 1,
    })

    const multiline = `first line\n${'x'.repeat(119)}🦊tail\n${'y'.repeat(119)}🎉tail\nfourth`
    expect(readTextThumb(textThumb(multiline))).toEqual({
      lines: ['first line', 'x'.repeat(119), 'y'.repeat(119)],
      count: 4,
    })
  })

  it('replaces pre-existing lone surrogates so encodeURIComponent never throws URIError', () => {
    const thumb = textThumb('before\ud83dafter')
    expect(readTextThumb(thumb)).toEqual({
      lines: ['before\ufffdafter'],
      count: 1,
    })
  })
})
