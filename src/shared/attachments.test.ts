import { describe, expect, it } from 'vitest'
import {
  attachmentPromptParts,
  browserRegionCaption,
  browserRegionNoteText,
  promptShare,
  readTextThumb,
  restoreBrowserRegionNotes,
  restoreRewoundBrowserRegionNotes,
  textThumb,
} from './attachments'
import type { Attachment, UserContent } from './thread'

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
  const wire = [
    ...attachmentPromptParts(annotated, false),
    ...attachmentPromptParts({ ...second, browserNote: '右边' }, false),
  ]
  expect(wire).toEqual([
    { type: 'text', text: browserRegionNoteText('first', '左边') },
    { type: 'ref', ref: { kind: 'attachment', attachment: image } },
    { type: 'text', text: browserRegionNoteText('second', '右边') },
    { type: 'ref', ref: { kind: 'attachment', attachment: second } },
  ])
  expect(attachmentPromptParts(annotated, true)).toEqual([
    { type: 'ref', ref: { kind: 'attachment', attachment: annotated } },
  ])
  const body: UserContent = { type: 'text', text: 'Element annotations stay in the main text' }
  const edited = restoreBrowserRegionNotes([body, ...wire])
  expect(edited).toEqual([
    body,
    {
      type: 'ref',
      ref: { kind: 'attachment', attachment: { ...annotated, browserCapture: true } },
    },
    {
      type: 'ref',
      ref: {
        kind: 'attachment',
        attachment: { ...second, browserNote: '右边', browserCapture: true },
      },
    },
  ])
  expect(
    edited.flatMap((part): UserContent[] =>
      part.type === 'ref' && part.ref.kind === 'attachment'
        ? attachmentPromptParts(part.ref.attachment, false)
        : [part],
    ),
  ).toEqual([body, ...wire])
  expect(restoreBrowserRegionNotes([wire[0]!, body])).toEqual([wire[0], body])
})

it('keeps literal user text that resembles a region caption', () => {
  const image: Attachment = {
    id: 'first',
    type: 'image',
    name: 'ordinary.png',
    mimeType: 'image/png',
    size: 42,
    uri: null,
    sent: null,
    thumb: null,
    blob: null,
  }
  const imageRef: UserContent = { type: 'ref', ref: { kind: 'attachment', attachment: image } }
  const typed: UserContent = { type: 'text', text: browserRegionCaption('Review this') }
  expect(restoreBrowserRegionNotes([typed, imageRef])).toEqual([typed, imageRef])
  const wrongId: UserContent = { type: 'text', text: browserRegionNoteText('other', 'Review this') }
  expect(restoreBrowserRegionNotes([wrongId, imageRef])).toEqual([wrongId, imageRef])
})

it('keeps a legacy region note when a rewind gives its image a fresh ID', () => {
  const image: Attachment = {
    id: 'old-id',
    type: 'image',
    name: 'region.png',
    mimeType: 'image/png',
    size: 42,
    uri: null,
    sent: 'image',
    thumb: null,
    blob: null,
  }
  const original: UserContent[] = [
    { type: 'text', text: browserRegionNoteText(image.id, 'Left ') },
    { type: 'ref', ref: { kind: 'attachment', attachment: image } },
  ]
  const returned: UserContent[] = [
    { type: 'text', text: 'Look' },
    { type: 'text', text: browserRegionNoteText(image.id, 'Left ') },
    {
      type: 'ref',
      ref: { kind: 'attachment', attachment: { ...image, id: 'new-id' } },
    },
  ]
  expect(restoreRewoundBrowserRegionNotes(returned, original)).toEqual([
    returned[0],
    {
      type: 'ref',
      ref: {
        kind: 'attachment',
        attachment: {
          ...image,
          id: 'new-id',
          browserNote: 'Left ',
          browserCapture: true,
        },
      },
    },
  ])

  const changed = [
    returned[1]!,
    {
      type: 'ref' as const,
      ref: {
        kind: 'attachment' as const,
        attachment: { ...image, id: 'new-id', size: 43 },
      },
    },
  ]
  expect(restoreRewoundBrowserRegionNotes(changed, original)).toEqual(changed)
})

it('does not send a whitespace-only region note as a caption', () => {
  const image: Attachment = {
    id: 'blank-note',
    type: 'image',
    name: 'region.png',
    mimeType: 'image/png',
    size: 42,
    uri: null,
    sent: null,
    thumb: null,
    blob: null,
  }
  const blank = { ...image, browserNote: '   ' }
  expect(attachmentPromptParts(blank, false)).toEqual([
    { type: 'ref', ref: { kind: 'attachment', attachment: image } },
  ])
  expect(attachmentPromptParts({ ...blank, browserCapture: true }, true)).toEqual([
    {
      type: 'ref',
      ref: { kind: 'attachment', attachment: { ...image, browserCapture: true } },
    },
  ])
})

it('uses a legacy region note for only one returned image after rewind', () => {
  const image: Attachment = {
    id: 'old-id',
    type: 'image',
    name: 'region.png',
    mimeType: 'image/png',
    size: 42,
    uri: null,
    sent: 'image',
    thumb: null,
    blob: null,
  }
  const marker: UserContent = { type: 'text', text: browserRegionNoteText(image.id, 'Left') }
  const original: UserContent[] = [
    marker,
    { type: 'ref', ref: { kind: 'attachment', attachment: image } },
  ]
  const first = { ...image, id: 'new-1' }
  const second = { ...image, id: 'new-2' }
  expect(
    restoreRewoundBrowserRegionNotes(
      [
        marker,
        { type: 'ref', ref: { kind: 'attachment', attachment: first } },
        marker,
        { type: 'ref', ref: { kind: 'attachment', attachment: second } },
      ],
      original,
    ),
  ).toEqual([
    {
      type: 'ref',
      ref: {
        kind: 'attachment',
        attachment: { ...first, browserNote: 'Left', browserCapture: true },
      },
    },
    marker,
    { type: 'ref', ref: { kind: 'attachment', attachment: second } },
  ])
})

it('counts the legacy transport marker in the prompt byte budget', () => {
  const attachment = {
    id: 'legacy-id',
    type: 'image' as const,
    mimeType: 'image/png',
    size: 42,
    browserNote: 'Left',
  }
  const metadata = promptShare(attachment)
  const legacy = promptShare(attachment, true)
  expect(legacy - metadata).toBe(
    new TextEncoder().encode(browserRegionNoteText(attachment.id, attachment.browserNote))
      .byteLength -
      new TextEncoder().encode(browserRegionCaption(attachment.browserNote)).byteLength,
  )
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
