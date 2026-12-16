import { describe, expect, it } from 'vitest'
import type { BrowserCallAnswer, BrowserCallResult } from '@shared/browser'
import { BrowserTools } from './browser-tools'

const JPEG_BASE64 = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46,
]).toString('base64')
const PNG_BASE64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00,
]).toString('base64')
const OPAQUE_BASE64 = Buffer.from('opaque-image-bytes').toString('base64')

function makeTools(result: BrowserCallResult): BrowserTools {
  const answer: BrowserCallAnswer = { result }
  return new BrowserTools({
    call: async () => answer,
    pageOf: (sessionId) => sessionId,
    projectOf: () => '/repo',
  })
}

const CALLER = { sessionId: 's1', project: '/repo' }

describe('BrowserTools browser_take_screenshot MIME type emission', () => {
  it('emits image/jpeg when imageMimeType is image/jpeg and payload is JPEG', async () => {
    const tools = makeTools({
      text: 'Took a screenshot of the page at https://example.com/.',
      value: { url: 'https://example.com/', title: 'Example' },
      image: JPEG_BASE64,
      imageMimeType: 'image/jpeg',
    })

    const res = await tools.call(CALLER, 'browser_take_screenshot', {})
    expect(res.content[1]).toEqual({
      type: 'image',
      data: JPEG_BASE64,
      mimeType: 'image/jpeg',
    })
  })

  it('sniffs image/jpeg from magic bytes when a legacy host omits imageMimeType', async () => {
    const tools = makeTools({
      text: 'Took a screenshot of the page at https://example.com/.',
      value: { url: 'https://example.com/', title: 'Example' },
      image: JPEG_BASE64,
    })

    const res = await tools.call(CALLER, 'browser_take_screenshot', {})
    expect(res.content[1]).toEqual({
      type: 'image',
      data: JPEG_BASE64,
      mimeType: 'image/jpeg',
    })
  })

  it('emits image/png for PNG payloads with or without imageMimeType', async () => {
    for (const imageMimeType of ['image/png', undefined] as const) {
      const tools = makeTools({
        text: 'Took a screenshot of the page at https://example.com/.',
        value: { url: 'https://example.com/', title: 'Example' },
        image: PNG_BASE64,
        ...(imageMimeType ? { imageMimeType } : {}),
      })

      const res = await tools.call(CALLER, 'browser_take_screenshot', {})
      expect(res.content[1]).toEqual({
        type: 'image',
        data: PNG_BASE64,
        mimeType: 'image/png',
      })
    }
  })

  it('prefers magic bytes over a mismatched imageMimeType declaration', async () => {
    const jpegWithPngLabel = makeTools({
      text: 'Took a screenshot.',
      value: { url: 'https://example.com/', title: 'Example' },
      image: JPEG_BASE64,
      imageMimeType: 'image/png',
    })
    const jpegRes = await jpegWithPngLabel.call(CALLER, 'browser_take_screenshot', {})
    expect(jpegRes.content[1]).toEqual({
      type: 'image',
      data: JPEG_BASE64,
      mimeType: 'image/jpeg',
    })

    const pngWithJpegLabel = makeTools({
      text: 'Took a screenshot.',
      value: { url: 'https://example.com/', title: 'Example' },
      image: PNG_BASE64,
      imageMimeType: 'image/jpeg',
    })
    const pngRes = await pngWithJpegLabel.call(CALLER, 'browser_take_screenshot', {})
    expect(pngRes.content[1]).toEqual({
      type: 'image',
      data: PNG_BASE64,
      mimeType: 'image/png',
    })
  })

  it('falls back to declared imageMimeType or image/png when bytes have no known signature', async () => {
    const declaredJpeg = makeTools({
      text: 'Took a screenshot.',
      value: { url: 'https://example.com/', title: 'Example' },
      image: OPAQUE_BASE64,
      imageMimeType: 'image/jpeg',
    })
    const resJpeg = await declaredJpeg.call(CALLER, 'browser_take_screenshot', {})
    expect(resJpeg.content[1]).toEqual({
      type: 'image',
      data: OPAQUE_BASE64,
      mimeType: 'image/jpeg',
    })

    const omitted = makeTools({
      text: 'Took a screenshot.',
      value: { url: 'https://example.com/', title: 'Example' },
      image: OPAQUE_BASE64,
    })
    const resDefault = await omitted.call(CALLER, 'browser_take_screenshot', {})
    expect(resDefault.content[1]).toEqual({
      type: 'image',
      data: OPAQUE_BASE64,
      mimeType: 'image/png',
    })
  })
})
