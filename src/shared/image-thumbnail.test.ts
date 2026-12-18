import { describe, expect, it } from 'vitest'
import {
  THUMB_CHARS,
  THUMB_PIXEL_SIDE,
  THUMB_SIDE,
  THUMB_WEBP_FALLBACK_QUALITY,
  THUMB_WEBP_QUALITY,
} from './attachments'
import {
  blobToDataUrl,
  downscaleSteps,
  drawStepped,
  encodeThumbnail,
  type Canvas2DContextLike,
  type CanvasLike,
  type ImageDimensions,
} from './image-thumbnail'

interface DrawCall {
  sourceWidth: number
  sourceHeight: number
  targetWidth: number
  targetHeight: number
  smoothingEnabled: boolean
  smoothingQuality: 'low' | 'medium' | 'high'
}

interface EncodeCall {
  canvasWidth: number
  canvasHeight: number
  type?: string
  quality?: number
}

interface FakeCanvas extends CanvasLike<ImageDimensions> {
  readonly width: number
  readonly height: number
}

function createFakeCanvasFactory(
  options: {
    blobForEncode?: (call: EncodeCall) => Blob
    nullContext?: boolean
  } = {},
) {
  const created: ImageDimensions[] = []
  const draws: DrawCall[] = []
  const encodes: EncodeCall[] = []

  const createCanvas = (width: number, height: number): FakeCanvas => {
    created.push({ width, height })
    const context: Canvas2DContextLike<ImageDimensions> = {
      imageSmoothingEnabled: false,
      imageSmoothingQuality: 'low',
      drawImage(source, _dx, _dy, dw, dh) {
        draws.push({
          sourceWidth: source.width,
          sourceHeight: source.height,
          targetWidth: dw,
          targetHeight: dh,
          smoothingEnabled: context.imageSmoothingEnabled,
          smoothingQuality: context.imageSmoothingQuality,
        })
      },
    }

    return {
      width,
      height,
      getContext() {
        return options.nullContext ? null : context
      },
      async convertToBlob(encodeOptions) {
        const call: EncodeCall = {
          canvasWidth: width,
          canvasHeight: height,
          type: encodeOptions?.type,
          quality: encodeOptions?.quality,
        }
        encodes.push(call)
        return (
          options.blobForEncode?.(call) ??
          new Blob([new Uint8Array(64)], { type: encodeOptions?.type ?? 'image/webp' })
        )
      },
    }
  }

  return { createCanvas, created, draws, encodes }
}

describe('attachment thumbnail constants', () => {
  it('keeps THUMB_SIDE at 224 CSS px and encodes at 2x (448 px) with 0.9 / 0.82 WebP quality', () => {
    expect(THUMB_SIDE).toBe(224)
    expect(THUMB_PIXEL_SIDE).toBe(448)
    expect(THUMB_WEBP_QUALITY).toBe(0.9)
    expect(THUMB_WEBP_FALLBACK_QUALITY).toBe(0.82)
    expect(THUMB_CHARS).toBe(256 * 1024)
  })
})

describe('downscaleSteps', () => {
  it('does not upscale images already within the 448 px target', () => {
    expect(downscaleSteps(320, 200, THUMB_PIXEL_SIDE)).toEqual([{ width: 320, height: 200 }])
    expect(downscaleSteps(448, 300, THUMB_PIXEL_SIDE)).toEqual([{ width: 448, height: 300 }])
  })

  it('draws in one pass when source is at or below 2x the target', () => {
    expect(downscaleSteps(800, 500, THUMB_PIXEL_SIDE)).toEqual([{ width: 448, height: 280 }])
    expect(downscaleSteps(896, 600, THUMB_PIXEL_SIDE)).toEqual([{ width: 448, height: 300 }])
  })

  it('steps down in halves when source exceeds 2x the target', () => {
    expect(downscaleSteps(1280, 914, THUMB_PIXEL_SIDE)).toEqual([
      { width: 640, height: 457 },
      { width: 448, height: 320 },
    ])
    expect(downscaleSteps(1920, 1200, THUMB_PIXEL_SIDE)).toEqual([
      { width: 960, height: 600 },
      { width: 480, height: 300 },
      { width: 448, height: 280 },
    ])
    expect(downscaleSteps(3840, 2160, THUMB_PIXEL_SIDE)).toEqual([
      { width: 1920, height: 1080 },
      { width: 960, height: 540 },
      { width: 480, height: 270 },
      { width: 448, height: 252 },
    ])
  })

  it('steps down tall portrait and extreme aspect ratio images without collapsing below 1 px', () => {
    expect(downscaleSteps(600, 2400, THUMB_PIXEL_SIDE)).toEqual([
      { width: 300, height: 1200 },
      { width: 150, height: 600 },
      { width: 112, height: 448 },
    ])
    expect(downscaleSteps(2000, 2, THUMB_PIXEL_SIDE)).toEqual([
      { width: 1000, height: 1 },
      { width: 500, height: 1 },
      { width: 448, height: 1 },
    ])
  })
})

describe('drawStepped', () => {
  it('enables high-quality image smoothing on every halving and final step', () => {
    const { createCanvas, draws } = createFakeCanvasFactory()
    const canvas = drawStepped({ width: 1920, height: 1200 }, THUMB_PIXEL_SIDE, createCanvas)

    expect(canvas.width).toBe(448)
    expect(canvas.height).toBe(280)
    expect(draws).toEqual([
      {
        sourceWidth: 1920,
        sourceHeight: 1200,
        targetWidth: 960,
        targetHeight: 600,
        smoothingEnabled: true,
        smoothingQuality: 'high',
      },
      {
        sourceWidth: 960,
        sourceHeight: 600,
        targetWidth: 480,
        targetHeight: 300,
        smoothingEnabled: true,
        smoothingQuality: 'high',
      },
      {
        sourceWidth: 480,
        sourceHeight: 300,
        targetWidth: 448,
        targetHeight: 280,
        smoothingEnabled: true,
        smoothingQuality: 'high',
      },
    ])
  })

  it('throws when the 2D canvas context is unavailable', () => {
    const { createCanvas } = createFakeCanvasFactory({ nullContext: true })
    expect(() => drawStepped({ width: 800, height: 600 }, THUMB_PIXEL_SIDE, createCanvas)).toThrow(
      'No 2D context for the image',
    )
  })
})

describe('encodeThumbnail', () => {
  it('generates a 448 px WebP thumbnail at quality 0.9 when under the 256 KB thread cap', async () => {
    const { createCanvas, encodes } = createFakeCanvasFactory()
    const url = await encodeThumbnail({ width: 1920, height: 1200 }, createCanvas)

    expect(url.startsWith('data:image/webp;base64,')).toBe(true)
    expect(url.length).toBeLessThanOrEqual(THUMB_CHARS)
    expect(encodes).toEqual([
      { canvasWidth: 448, canvasHeight: 280, type: 'image/webp', quality: 0.9 },
    ])
  })

  it('keeps quality 0.9 at the exact 256 KB data URL boundary', async () => {
    const prefix = 'data:image/webp;base64,'
    const { createCanvas, encodes } = createFakeCanvasFactory()
    const url = await encodeThumbnail(
      { width: 1280, height: 914 },
      createCanvas,
      async () => prefix + 'A'.repeat(THUMB_CHARS - prefix.length),
    )

    expect(url.length).toBe(THUMB_CHARS)
    expect(encodes).toHaveLength(1)
    expect(encodes[0]?.quality).toBe(0.9)
  })

  it('falls back to WebP quality 0.82 when quality 0.9 exceeds the 256 KB thread cap', async () => {
    // 200,000 raw bytes expands to 266,691 chars as a WebP data URL (> 262,144 THUMB_CHARS).
    // 150,000 raw bytes expands to 200,023 chars (<= 262,144 THUMB_CHARS).
    const { createCanvas, encodes, created } = createFakeCanvasFactory({
      blobForEncode({ quality }) {
        const size = quality === 0.9 ? 200_000 : 150_000
        return new Blob([new Uint8Array(size)], { type: 'image/webp' })
      },
    })

    const url = await encodeThumbnail({ width: 1280, height: 914 }, createCanvas)

    expect(url.startsWith('data:image/webp;base64,')).toBe(true)
    expect(url.length).toBeLessThanOrEqual(THUMB_CHARS)
    expect(encodes).toEqual([
      { canvasWidth: 448, canvasHeight: 320, type: 'image/webp', quality: 0.9 },
      { canvasWidth: 448, canvasHeight: 320, type: 'image/webp', quality: 0.82 },
    ])
    // Reuses the 448 px canvas instead of redrawing from scratch for the quality fallback.
    expect(created).toEqual([
      { width: 640, height: 457 },
      { width: 448, height: 320 },
    ])
  })

  it('steps down to 224 px at 0.82 if even 448 px at 0.82 still exceeds the 256 KB thread cap', async () => {
    const { createCanvas, encodes } = createFakeCanvasFactory({
      blobForEncode({ canvasWidth }) {
        const size = canvasWidth > THUMB_SIDE ? 200_000 : 60_000
        return new Blob([new Uint8Array(size)], { type: 'image/webp' })
      },
    })

    const url = await encodeThumbnail({ width: 1000, height: 1000 }, createCanvas)

    expect(url.length).toBeLessThanOrEqual(THUMB_CHARS)
    expect(encodes).toEqual([
      { canvasWidth: 448, canvasHeight: 448, type: 'image/webp', quality: 0.9 },
      { canvasWidth: 448, canvasHeight: 448, type: 'image/webp', quality: 0.82 },
      { canvasWidth: 224, canvasHeight: 224, type: 'image/webp', quality: 0.82 },
    ])
  })
})

describe('blobToDataUrl', () => {
  it('encodes multi-chunk binary payloads into base64 data URLs', async () => {
    const payload = new Uint8Array(40_000)
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251
    const url = await blobToDataUrl(new Blob([payload], { type: 'image/webp' }))
    const prefix = 'data:image/webp;base64,'
    expect(url.startsWith(prefix)).toBe(true)
    expect(url.length).toBe(prefix.length + Math.ceil(payload.length / 3) * 4)
  })
})
