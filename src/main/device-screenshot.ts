import {
  DEVICE_SCREENSHOT_JPEG_QUALITY,
  DEVICE_SCREENSHOT_MAX_SIDE,
  type DeviceCall,
  type DeviceCallAnswer,
} from '@shared/device-agent'

export { DEVICE_SCREENSHOT_JPEG_QUALITY, DEVICE_SCREENSHOT_MAX_SIDE }

export interface ScreenshotNativeImage {
  isEmpty(): boolean
  getSize(): { width: number; height: number }
  resize(options: {
    width?: number
    height?: number
    quality?: 'good' | 'better' | 'best'
  }): ScreenshotNativeImage
  toJPEG(quality: number): Buffer
}

export interface ScreenshotImageCodec {
  createFromBuffer(buffer: Buffer): ScreenshotNativeImage
}

export interface CompressDeviceScreenshotAnswerOptions {
  maxSide?: number
  quality?: number
}

function isJpegBytes(buf: Uint8Array): boolean {
  return buf.byteLength >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
}

/**
 * Downscales oversized device screenshots and re-encodes them as JPEG in the main process when
 * the device host returned an uncompressed image (Windows, Linux, or macOS fallback). Never
 * upscales, skips already-JPEG payloads, and falls back to the original answer on any error or
 * when JPEG is not smaller.
 */
export function compressDeviceScreenshotAnswer(
  call: DeviceCall,
  answer: DeviceCallAnswer,
  codec: ScreenshotImageCodec,
  options: CompressDeviceScreenshotAnswerOptions = {},
): DeviceCallAnswer {
  if (call.kind !== 'action' || call.action.type !== 'screenshot') return answer
  if (!('result' in answer)) return answer
  const image = answer.result.image
  if (typeof image !== 'string' || image.length === 0) return answer
  if (answer.result.imageMimeType === 'image/jpeg') return answer

  const maxSide = options.maxSide ?? DEVICE_SCREENSHOT_MAX_SIDE
  const quality = options.quality ?? DEVICE_SCREENSHOT_JPEG_QUALITY

  try {
    // Check magic bytes on the prefix first so already-JPEG payloads avoid decoding the whole image.
    const head = Buffer.from(image.trimStart().slice(0, 16), 'base64')
    if (isJpegBytes(head)) return answer

    const raw = Buffer.from(image, 'base64')
    if (raw.byteLength === 0 || isJpegBytes(raw)) return answer

    const img = codec.createFromBuffer(raw)
    if (img.isEmpty()) return answer

    const { width, height } = img.getSize()
    if (width <= 0 || height <= 0) return answer

    let target = img
    if (Math.max(width, height) > maxSide) {
      target =
        width >= height
          ? img.resize({ width: maxSide, quality: 'best' })
          : img.resize({ height: maxSide, quality: 'best' })
      if (target.isEmpty()) return answer
    }

    const jpeg = target.toJPEG(quality)
    if (!isJpegBytes(jpeg) || jpeg.byteLength === 0 || jpeg.byteLength >= raw.byteLength) {
      return answer
    }

    return {
      ...answer,
      result: {
        ...answer.result,
        image: jpeg.toString('base64'),
        imageMimeType: 'image/jpeg',
      },
    }
  } catch {
    return answer
  }
}
