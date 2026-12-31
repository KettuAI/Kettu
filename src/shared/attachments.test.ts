import { describe, expect, it } from 'vitest'
import {
  attachmentPromptParts,
  browserRegionCaption,
  readTextThumb,
  textThumb,
} from './attachments'
import type { Attachment } from './thread'

it('sends older hosts ordered screenshot captions without relying on unknown attachment fields', () => {
  const image: Attachment = {
    id: 'first',
    type: 'image',
    name: 'region.png',
    mimeType: 'image/png',
    size: 42,
    uri: null,
    sent: null,
    thumb: null,
    blob: null,
  }
  const annotated = { ...image, browserNote: '左边' }
  const second = { ...image, id: 'second' }
  expect([
    ...attachmentPromptParts(annotated, false),
    ...attachmentPromptParts({ ...second, browserNote: '右边' }, false),
  ]).toEqual([
    { type: 'text', text: browserRegionCaption('左边') },
    { type: 'ref', ref: { kind: 'attachment', attachment: image } },
    { type: 'text', text: browserRegionCaption('右边') },
    { type: 'ref', ref: { kind: 'attachment', attachment: second } },
  ])
  expect(attachmentPromptParts(annotated, true)).toEqual([
    { type: 'ref', ref: { kind: 'attachment', attachment: annotated } },
  ])
})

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
