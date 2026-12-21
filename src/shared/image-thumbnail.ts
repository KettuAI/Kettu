// Pure thumbnail downscaling and size-bounded WebP encoding helpers shared by image-worker.ts
// and unit tests.

import {
  ATTACHMENT_BYTES,
  IMAGE_BYTES,
  IMAGE_SIDE,
  MODEL_IMAGE_TYPES,
  THUMB_CHARS,
  THUMB_PIXEL_SIDE,
  THUMB_SIDE,
  THUMB_WEBP_FALLBACK_QUALITY,
  THUMB_WEBP_QUALITY,
} from './attachments'
import { isAnimatedGif, isGifSignature } from './image-info'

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

export class ImageTooLargeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ImageTooLargeError'
  }
}

export interface PrepareBlobLike {
  readonly size: number
  readonly type: string
  arrayBuffer(): Promise<ArrayBuffer>
  slice?(start?: number, end?: number, contentType?: string): Blob
}

export interface PrepareImageOptions {
  /**
   * When true (default), multi-frame animated GIFs preserve their original bytes and `image/gif`
   * MIME type instead of resizing or re-encoding past `IMAGE_SIDE` / `IMAGE_BYTES`. Set to false
   * for inline-only surfaces such as side-chat.
   */
  preserveAnimated?: boolean
}

export interface PreparedImagePayload {
  thumb: string
  width: number
  height: number
  bytes: ArrayBuffer
  mimeType: string
  scaled: ImageDimensions | null
  animated: boolean
}

export interface PrepareImageDeps<
  TSource extends ImageDimensions,
  TCanvas extends TSource & CanvasLike<TSource>,
  TBlob extends PrepareBlobLike = Blob,
> {
  decode(blob: TBlob): Promise<NoInfer<TSource> & { close?: () => void }>
  createCanvas(width: number, height: number): TCanvas
  hasTransparency(canvas: TCanvas): boolean
  toDataUrl?: (blob: Blob) => Promise<string>
}

/**
 * Prepares an attached image blob: generates its 2x WebP thumbnail and decides whether to keep
 * original bytes (supported static images within model limits, or multi-frame animated GIFs when
 * `preserveAnimated` is enabled) or scale/re-encode to PNG/JPEG.
 */
export async function prepareImageBlob<
  TSource extends ImageDimensions,
  TCanvas extends TSource & CanvasLike<TSource>,
  TBlob extends PrepareBlobLike = Blob,
>(
  blob: TBlob,
  deps: PrepareImageDeps<TSource, TCanvas, TBlob>,
  options: PrepareImageOptions = {},
): Promise<PreparedImagePayload> {
  const preserveAnimated = options.preserveAnimated ?? true
  let originalBytes: ArrayBuffer | null = null
  let gifHeader: boolean
  let animated = false

  if (typeof blob.slice === 'function') {
    const head = new Uint8Array(await blob.slice(0, 6).arrayBuffer())
    gifHeader = isGifSignature(head)
    if (gifHeader) {
      originalBytes = await blob.arrayBuffer()
      animated = isAnimatedGif(new Uint8Array(originalBytes))
    }
  } else {
    originalBytes = await blob.arrayBuffer()
    const bytes = new Uint8Array(originalBytes)
    gifHeader = isGifSignature(bytes)
    if (gifHeader) animated = isAnimatedGif(bytes)
  }

  if (animated && preserveAnimated && originalBytes!.byteLength > ATTACHMENT_BYTES) {
    throw new ImageTooLargeError(
      `Animated GIF is ${originalBytes!.byteLength} bytes (limit ${ATTACHMENT_BYTES})`,
    )
  }

  const bitmap = await deps.decode(blob)
  try {
    const { width, height } = bitmap
    const thumb = await encodeThumbnail<TSource, TCanvas>(bitmap, deps.createCanvas, deps.toDataUrl)

    if (animated && preserveAnimated) {
      return {
        thumb,
        width,
        height,
        bytes: originalBytes!,
        mimeType: 'image/gif',
        scaled: null,
        animated: true,
      }
    }

    const mimeType = gifHeader ? 'image/gif' : blob.type.toLowerCase()
    const tooLarge = Math.max(width, height) > IMAGE_SIDE || blob.size > IMAGE_BYTES
    if (!tooLarge && MODEL_IMAGE_TYPES.includes(mimeType)) {
      return {
        thumb,
        width,
        height,
        bytes: originalBytes ?? (await blob.arrayBuffer()),
        mimeType,
        scaled: null,
        animated: false,
      }
    }

    // Too large for every model, or a type no model takes: re-encoded, transparency kept. A PNG
    // can still be over the limit at 2000 px, so it gets smaller until it fits.
    let canvas = drawStepped<TSource, TCanvas>(bitmap, IMAGE_SIDE, deps.createCanvas)
    const type = deps.hasTransparency(canvas) ? 'image/png' : 'image/jpeg'
    let out = await canvas.convertToBlob({ type, quality: 0.9 })
    while (out.size > IMAGE_BYTES) {
      const side = Math.floor(Math.max(canvas.width, canvas.height) * 0.8)
      if (side < THUMB_SIDE) {
        throw new ImageTooLargeError(`Still ${out.size} bytes at ${canvas.width} px`)
      }
      canvas = drawStepped<TSource, TCanvas>(bitmap, side, deps.createCanvas)
      out = await canvas.convertToBlob({ type, quality: 0.9 })
    }
    const resized = canvas.width !== width || canvas.height !== height
    return {
      thumb,
      width,
      height,
      bytes: await out.arrayBuffer(),
      mimeType: type,
      scaled: resized ? { width: canvas.width, height: canvas.height } : null,
      animated: false,
    }
  } finally {
    bitmap.close?.()
  }
}
