// Pure thumbnail downscaling and size-bounded WebP encoding helpers shared by image-worker.ts
// and unit tests.

import {
  THUMB_CHARS,
  THUMB_PIXEL_SIDE,
  THUMB_SIDE,
  THUMB_WEBP_FALLBACK_QUALITY,
  THUMB_WEBP_QUALITY,
} from './attachments'

export interface ImageDimensions {
  readonly width: number
  readonly height: number
}

export interface Canvas2DContextLike<TSource> {
  imageSmoothingEnabled: boolean
  imageSmoothingQuality: 'low' | 'medium' | 'high'
  drawImage(source: TSource, dx: number, dy: number, dw: number, dh: number): void
}

export interface CanvasLike<TSource> extends ImageDimensions {
  getContext(contextId: '2d'): Canvas2DContextLike<TSource> | null
  convertToBlob(options?: { type?: string; quality?: number }): Promise<Blob>
}

/**
 * Computes the sequence of canvas sizes to scale an image down to fit `maxSide`. When the source
 * exceeds 2× the target on either axis, inserts intermediate half-size steps until the final draw
 * is within 2×, avoiding the aliasing and mushy text caused by single-pass large downscales.
 */
export function downscaleSteps(
  sourceWidth: number,
  sourceHeight: number,
  maxSide: number,
): ImageDimensions[] {
  const longest = Math.max(sourceWidth, sourceHeight)
  const k = longest > 0 ? Math.min(1, maxSide / longest) : 1
  const targetWidth = Math.max(1, Math.round(sourceWidth * k))
  const targetHeight = Math.max(1, Math.round(sourceHeight * k))
  const steps: ImageDimensions[] = []
  let width = sourceWidth
  let height = sourceHeight

  while (width > targetWidth * 2 || height > targetHeight * 2) {
    const nextWidth = Math.max(targetWidth, Math.round(width / 2))
    const nextHeight = Math.max(targetHeight, Math.round(height / 2))
    if (nextWidth === width && nextHeight === height) break
    if (nextWidth === targetWidth && nextHeight === targetHeight) break
    steps.push({ width: nextWidth, height: nextHeight })
    width = nextWidth
    height = nextHeight
  }

  steps.push({ width: targetWidth, height: targetHeight })
  return steps
}

/**
 * Draws `source` into a canvas bounded by `side` with high-quality smoothing, stepping down in
 * halves whenever the source is more than 2× the target dimensions.
 */
export function drawStepped<
  TSource extends ImageDimensions,
  TCanvas extends TSource & CanvasLike<TSource>,
>(
  source: TSource,
  side: number,
  createCanvas: (width: number, height: number) => TCanvas,
): TCanvas {
  const steps = downscaleSteps(source.width, source.height, side)
  let current: TSource = source
  let canvas: TCanvas | null = null

  for (const step of steps) {
    canvas = createCanvas(step.width, step.height)
    const context = canvas.getContext('2d')
    if (!context) throw new Error('No 2D context for the image')
    context.imageSmoothingEnabled = true
    context.imageSmoothingQuality = 'high'
    context.drawImage(current, 0, 0, step.width, step.height)
    current = canvas
  }

  return canvas!
}

/** Encodes a `Blob` as a base64 `data:` URL. */
export async function blobToDataUrl(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ''
  // Chunks keep the argument list of fromCharCode short.
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return `data:${blob.type};base64,${btoa(binary)}`
}

/**
 * Generates a 2× (448 px) WebP thumbnail data URL at quality 0.9, falling back to quality 0.82 if
 * the encoded data URL exceeds the 256 KB thread cap (`THUMB_CHARS`). If an unusually noisy frame
 * still exceeds the cap at 448 px / 0.82, steps down to 1× (`THUMB_SIDE`) at 0.82 so the cap is
 * never breached.
 */
export async function encodeThumbnail<
  TSource extends ImageDimensions,
  TCanvas extends TSource & CanvasLike<TSource>,
>(
  source: TSource,
  createCanvas: (width: number, height: number) => TCanvas,
  toDataUrl: (blob: Blob) => Promise<string> = blobToDataUrl,
): Promise<string> {
  const canvas = drawStepped(source, THUMB_PIXEL_SIDE, createCanvas)
  const primary = await canvas.convertToBlob({
    type: 'image/webp',
    quality: THUMB_WEBP_QUALITY,
  })
  const primaryUrl = await toDataUrl(primary)
  if (primaryUrl.length <= THUMB_CHARS) return primaryUrl

  const fallback = await canvas.convertToBlob({
    type: 'image/webp',
    quality: THUMB_WEBP_FALLBACK_QUALITY,
  })
  const fallbackUrl = await toDataUrl(fallback)
  if (fallbackUrl.length <= THUMB_CHARS) return fallbackUrl

  const reducedCanvas = drawStepped(canvas, THUMB_SIDE, createCanvas)
  const reduced = await reducedCanvas.convertToBlob({
    type: 'image/webp',
    quality: THUMB_WEBP_FALLBACK_QUALITY,
  })
  return toDataUrl(reduced)
}
