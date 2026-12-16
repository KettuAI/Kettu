import { describe, expect, it, vi } from 'vitest'
import type { DeviceCall, DeviceCallAnswer } from '@shared/device-agent'
import {
  compressDeviceScreenshotAnswer,
  DEVICE_SCREENSHOT_JPEG_QUALITY,
  DEVICE_SCREENSHOT_MAX_SIDE,
  type ScreenshotImageCodec,
  type ScreenshotNativeImage,
} from './device-screenshot'

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(256, 0x42),
])
const SMALL_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])

const SCREENSHOT_CALL: DeviceCall = {
  kind: 'action',
  sessionId: 's1',
  agentName: 'Claude Code',
  deviceId: 'android:emulator-5554',
  action: { type: 'screenshot' },
  projectPath: '/repo',
}

function makeFakeCodec(options: {
  width: number
  height: number
  empty?: boolean
  resizedEmpty?: boolean
  jpeg?: Buffer
  throwOn?: 'create' | 'resize' | 'toJPEG'
}) {
  const resizeCalls: Array<{ width?: number; height?: number; quality?: string }> = []
  const jpegQualities: number[] = []
  const createCalls: Buffer[] = []

  const makeImg = (isResized: boolean): ScreenshotNativeImage => ({
    isEmpty: () => (isResized ? Boolean(options.resizedEmpty) : Boolean(options.empty)),
    getSize: () => ({ width: options.width, height: options.height }),
    resize: (opts) => {
      if (options.throwOn === 'resize') throw new Error('resize boom')
      resizeCalls.push(opts)
      return makeImg(true)
    },
    toJPEG: (quality) => {
      if (options.throwOn === 'toJPEG') throw new Error('jpeg boom')
      jpegQualities.push(quality)
      return options.jpeg ?? SMALL_JPEG
    },
  })

  const codec: ScreenshotImageCodec = {
    createFromBuffer: (buf) => {
      if (options.throwOn === 'create') throw new Error('create boom')
      createCalls.push(buf)
      return makeImg(false)
    },
  }

  return { codec, createCalls, resizeCalls, jpegQualities }
}

describe('compressDeviceScreenshotAnswer', () => {
  it('downscales oversized portrait screenshots by height and encodes JPEG', () => {
    const { codec, resizeCalls, jpegQualities } = makeFakeCodec({ width: 1320, height: 2868 })
    const answer: DeviceCallAnswer = {
      result: { text: 'Screenshot of the device.', image: PNG_BYTES.toString('base64') },
    }

    const out = compressDeviceScreenshotAnswer(SCREENSHOT_CALL, answer, codec)

    expect(resizeCalls).toEqual([{ height: DEVICE_SCREENSHOT_MAX_SIDE, quality: 'best' }])
    expect(jpegQualities).toEqual([DEVICE_SCREENSHOT_JPEG_QUALITY])
    expect(out).toEqual({
      result: {
        text: 'Screenshot of the device.',
        image: SMALL_JPEG.toString('base64'),
        imageMimeType: 'image/jpeg',
      },
    })
  })

  it('downscales oversized landscape screenshots by width and encodes JPEG', () => {
    const { codec, resizeCalls, jpegQualities } = makeFakeCodec({ width: 2560, height: 1440 })
    const answer: DeviceCallAnswer = {
      result: { text: 'Screenshot of the device.', image: PNG_BYTES.toString('base64') },
    }

    const out = compressDeviceScreenshotAnswer(SCREENSHOT_CALL, answer, codec)

    expect(resizeCalls).toEqual([{ width: DEVICE_SCREENSHOT_MAX_SIDE, quality: 'best' }])
    expect(jpegQualities).toEqual([DEVICE_SCREENSHOT_JPEG_QUALITY])
    expect(out).toEqual({
      result: {
        text: 'Screenshot of the device.',
        image: SMALL_JPEG.toString('base64'),
        imageMimeType: 'image/jpeg',
      },
    })
  })

  it('never upscales screenshots whose sides are already within the cap', () => {
    const { codec, resizeCalls, jpegQualities } = makeFakeCodec({ width: 800, height: 1600 })
    const answer: DeviceCallAnswer = {
      result: { text: 'Screenshot of the device.', image: PNG_BYTES.toString('base64') },
    }

    const out = compressDeviceScreenshotAnswer(SCREENSHOT_CALL, answer, codec)

    expect(resizeCalls).toEqual([])
    expect(jpegQualities).toEqual([DEVICE_SCREENSHOT_JPEG_QUALITY])
    expect(out).toEqual({
      result: {
        text: 'Screenshot of the device.',
        image: SMALL_JPEG.toString('base64'),
        imageMimeType: 'image/jpeg',
      },
    })
  })

  it('skips already-JPEG payloads by imageMimeType or JPEG magic bytes without decoding', () => {
    const createFromBuffer = vi.fn()
    const codec: ScreenshotImageCodec = { createFromBuffer }

    const tagged: DeviceCallAnswer = {
      result: {
        text: 'Screenshot of the device.',
        image: PNG_BYTES.toString('base64'),
        imageMimeType: 'image/jpeg',
      },
    }
    expect(compressDeviceScreenshotAnswer(SCREENSHOT_CALL, tagged, codec)).toBe(tagged)

    const sniffed: DeviceCallAnswer = {
      result: {
        text: 'Screenshot of the device.',
        image: SMALL_JPEG.toString('base64'),
      },
    }
    expect(compressDeviceScreenshotAnswer(SCREENSHOT_CALL, sniffed, codec)).toBe(sniffed)
    expect(createFromBuffer).not.toHaveBeenCalled()
  })

  it('keeps the original PNG when JPEG is larger, empty, or lacks a JPEG signature', () => {
    const answer: DeviceCallAnswer = {
      result: {
        text: 'Screenshot of the device.',
        image: PNG_BYTES.toString('base64'),
        imageMimeType: 'image/png',
      },
    }

    const largerJpeg = Buffer.concat([SMALL_JPEG, Buffer.alloc(PNG_BYTES.byteLength, 0x11)])
    expect(
      compressDeviceScreenshotAnswer(
        SCREENSHOT_CALL,
        answer,
        makeFakeCodec({ width: 1000, height: 1000, jpeg: largerJpeg }).codec,
      ),
    ).toBe(answer)

    expect(
      compressDeviceScreenshotAnswer(
        SCREENSHOT_CALL,
        answer,
        makeFakeCodec({ width: 1000, height: 1000, jpeg: Buffer.alloc(0) }).codec,
      ),
    ).toBe(answer)

    expect(
      compressDeviceScreenshotAnswer(
        SCREENSHOT_CALL,
        answer,
        makeFakeCodec({ width: 1000, height: 1000, jpeg: Buffer.from('not-jpeg') }).codec,
      ),
    ).toBe(answer)
  })

  it('falls back safely on empty images, zero dimensions, or codec exceptions', () => {
    const answer: DeviceCallAnswer = {
      result: { text: 'Screenshot of the device.', image: PNG_BYTES.toString('base64') },
    }

    expect(
      compressDeviceScreenshotAnswer(
        SCREENSHOT_CALL,
        answer,
        makeFakeCodec({ width: 1000, height: 2000, empty: true }).codec,
      ),
    ).toBe(answer)
    expect(
      compressDeviceScreenshotAnswer(
        SCREENSHOT_CALL,
        answer,
        makeFakeCodec({ width: 2000, height: 2000, resizedEmpty: true }).codec,
      ),
    ).toBe(answer)
    expect(
      compressDeviceScreenshotAnswer(
        SCREENSHOT_CALL,
        answer,
        makeFakeCodec({ width: 0, height: 1000 }).codec,
      ),
    ).toBe(answer)
    expect(
      compressDeviceScreenshotAnswer(
        SCREENSHOT_CALL,
        answer,
        makeFakeCodec({ width: 2000, height: 2000, throwOn: 'create' }).codec,
      ),
    ).toBe(answer)
    expect(
      compressDeviceScreenshotAnswer(
        SCREENSHOT_CALL,
        answer,
        makeFakeCodec({ width: 2000, height: 2000, throwOn: 'resize' }).codec,
      ),
    ).toBe(answer)
    expect(
      compressDeviceScreenshotAnswer(
        SCREENSHOT_CALL,
        answer,
        makeFakeCodec({ width: 1000, height: 1000, throwOn: 'toJPEG' }).codec,
      ),
    ).toBe(answer)
  })

  it('leaves non-screenshot calls, errors, and imageless results unchanged', () => {
    const createFromBuffer = vi.fn()
    const codec: ScreenshotImageCodec = { createFromBuffer }
    const snapshotCall: DeviceCall = {
      ...SCREENSHOT_CALL,
      action: { type: 'snapshot' },
    }
    const imgAnswer: DeviceCallAnswer = {
      result: { text: 'ok', image: PNG_BYTES.toString('base64') },
    }
    const errAnswer: DeviceCallAnswer = { error: { code: 'failed', message: 'boom' } }
    const noImgAnswer: DeviceCallAnswer = { result: { text: 'ok' } }

    expect(compressDeviceScreenshotAnswer(snapshotCall, imgAnswer, codec)).toBe(imgAnswer)
    expect(compressDeviceScreenshotAnswer(SCREENSHOT_CALL, errAnswer, codec)).toBe(errAnswer)
    expect(compressDeviceScreenshotAnswer(SCREENSHOT_CALL, noImgAnswer, codec)).toBe(noImgAnswer)
    expect(createFromBuffer).not.toHaveBeenCalled()
  })
})
