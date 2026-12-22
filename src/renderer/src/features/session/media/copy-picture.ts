// A picture on the clipboard as PNG, from a file's media URL or carried bytes.

import type { CarriedMedia } from '@shared/media'
import { isWeb } from '@renderer/lib/platform'
import type { Size } from './zoom'

// Main decodes these natively when it copies a picture; on desktop SVG also goes straight to main
// for offscreen rasterization so SVGs with `<foreignObject>` never taint an OffscreenCanvas.
const MAIN_DECODES = new Set(['image/png', 'image/jpeg'])

export function isSvgMimeType(mimeType: string): boolean {
  return (mimeType.split(';')[0] ?? '').trim().toLowerCase() === 'image/svg+xml'
}

function isCanvasTaintError(error: unknown): boolean {
  if (error instanceof DOMException) return error.name === 'SecurityError'
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'SecurityError'
  )
}

/**
 * A picture drawn again as PNG, at `size` or its own pixels: a file by its media URL, which answers
 * CORS so the canvas stays readable, or carried bytes. A new image that never showed draws its
 * first frame, so an animation copies as it starts.
 */
async function drawnAsPng(source: string | Blob, size: Size | null): Promise<Uint8Array> {
  const src = typeof source === 'string' ? source : URL.createObjectURL(source)
  try {
    const image = new Image()
    image.crossOrigin = 'anonymous'
    image.src = src
    await image.decode()
    const width = Math.max(1, Math.round(size?.width ?? image.naturalWidth))
    const height = Math.max(1, Math.round(size?.height ?? image.naturalHeight))
    const canvas = new OffscreenCanvas(width, height)
    canvas.getContext('2d')!.drawImage(image, 0, 0, width, height)
    const blob = await canvas.convertToBlob({ type: 'image/png' })
    return new Uint8Array(await blob.arrayBuffer())
  } finally {
    if (typeof source !== 'string') URL.revokeObjectURL(src)
  }
}

/** Copies a picture at its own pixels, or an SVG at `size` when given. */
export async function copyPicture(
  media: string | CarriedMedia,
  type: string,
  size: Size | null = null,
): Promise<void> {
  const isSvg = isSvgMimeType(type)
  const options = size ? { size } : undefined
  const mimeType = (type.split(';')[0] ?? '').trim().toLowerCase()
  if (mimeType === 'image/png' || (!isWeb && (MAIN_DECODES.has(mimeType) || isSvg))) {
    await window.kettu.media.copyImage(media, options)
    return
  }
  const source =
    typeof media === 'string'
      ? media
      : new Blob([new Uint8Array(media.bytes)], { type: media.mimeType })
  try {
    await window.kettu.media.copyImage({
      bytes: await drawnAsPng(source, size),
      mimeType: 'image/png',
      name: typeof media === 'string' ? 'image' : media.name,
    })
  } catch (error: unknown) {
    if (!isCanvasTaintError(error) || (isWeb && !isSvg)) throw error
    await window.kettu.media.copyImage(media, options)
  }
}
