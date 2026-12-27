import { gatePasses } from '../permission-gates'
import { describe, expect, it, vi } from 'vitest'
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

  it('bypasses the upload card in Full access while keeping it in Auto', async () => {
    const uploadRequest = {
      id: 'up-1',
      site: 'example.com',
      url: 'https://example.com/upload',
      files: [{ path: '/repo/report.pdf', name: 'report.pdf', size: 123 }],
    }
    const callMock = vi.fn(async (req: { allowUpload?: string }): Promise<BrowserCallAnswer> =>
      req.allowUpload === 'up-1'
        ? { result: { text: 'Uploaded 1 file.', value: { uploaded: 1 } } }
        : { error: { code: 'needs_allow', message: 'needs upload allow', upload: uploadRequest } },
    )
    const askUploadFull = vi.fn(async () => 'deny' as const)
    const usedFull = vi.fn()
    const fullTools = new BrowserTools({
      call: callMock,
      pageOf: (sessionId) => sessionId,
      projectOf: () => '/repo',
      access: {
        fullAccess: () => true,
        uploadDirect: () => gatePasses('full', 'browser.upload'),
        ask: async () => 'deny',
        askUpload: askUploadFull,
        used: usedFull,
        shared: () => false,
      },
    })

    const fullRes = await fullTools.call(CALLER, 'browser_upload_file', {
      ref: 'e1',
      paths: ['/repo/report.pdf'],
    })
    expect(fullRes.isError).toBeUndefined()
    expect(askUploadFull).not.toHaveBeenCalled()
    expect(usedFull).toHaveBeenCalledWith('s1', 'example.com')

    const askUploadRelaxed = vi.fn(async () => 'deny' as const)
    const relaxedTools = new BrowserTools({
      call: callMock,
      pageOf: (sessionId) => sessionId,
      projectOf: () => '/repo',
      access: {
        fullAccess: () => true,
        uploadDirect: () => gatePasses('auto', 'browser.upload'),
        ask: async () => 'deny',
        askUpload: askUploadRelaxed,
        used: () => {},
        shared: () => false,
      },
    })

    const relaxedRes = await relaxedTools.call(CALLER, 'browser_upload_file', {
      ref: 'e1',
      paths: ['/repo/report.pdf'],
    })
    expect(relaxedRes.isError).toBe(true)
    expect(askUploadRelaxed).toHaveBeenCalledTimes(1)
  })

  it('validates and forwards keep_open on browser_navigate (#12799)', async () => {
    const received: Record<string, unknown>[] = []
    const tools = new BrowserTools({
      call: async (req) => {
        received.push(req.args)
        return {
          result: {
            text: 'Opened http://localhost:3000.',
            value: { url: 'http://localhost:3000', title: 'App', status: 200, snapshot: '' },
          },
        }
      },
      pageOf: (sessionId) => sessionId,
      projectOf: () => '/repo',
    })

    const kept = await tools.call(CALLER, 'browser_navigate', {
      url: 'http://localhost:3000',
      keep_open: true,
    })
    expect(kept.isError).toBeUndefined()
    expect(received[0]).toEqual({ url: 'http://localhost:3000', keep_open: true })

    const temporary = await tools.call(CALLER, 'browser_navigate', {
      url: 'http://localhost:3000',
    })
    expect(temporary.isError).toBeUndefined()
    expect(received[1]).toEqual({ url: 'http://localhost:3000' })

    const invalid = await tools.call(CALLER, 'browser_navigate', {
      url: 'http://localhost:3000',
      keep_open: 'yes',
    })
    expect(invalid.isError).toBe(true)
  })
})
