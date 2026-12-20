// Shared layout bounds, Tailwind utility tokens, and CSS 2.1 replaced-element sizing math for
// image attachment thumbnails in both the composer tray (`small`) and sent user messages (`large`).

import { THUMB_SIDE } from './attachments'
import type { ImageDimensions } from './image-thumbnail'

export type AttachmentPictureSize = 'small' | 'large'

export interface AttachmentThumbBounds {
  readonly maxWidth: number
  readonly maxHeight: number
  readonly minWidth: number
  readonly minHeight: number
}

export interface AttachmentImageTileLayout {
  /** Flex-item wrapper around the tile so narrow columns shrink without horizontal overflow. */
  readonly wrapperClass: string
  /**
   * Outer `inline-flex` tile. Uses pure-length `max-w-56` (no `%`) so Chromium caps intrinsic
   * `max-content` width in auto-width flex items, plus `overflow-hidden` and `align-top` to keep
   * corners clipped and remove the inline baseline descender strut.
   */
  readonly tileClass: string
  /** Inner `<img>` constrained inside the outer tile with `max-w-full` and a 48 px minimum side. */
  readonly imgClass: string
  readonly bounds: AttachmentThumbBounds
}

const MIN_THUMB_SIDE = 48

export const ATTACHMENT_THUMB_BOUNDS: Readonly<
  Record<AttachmentPictureSize, AttachmentThumbBounds>
> = {
  small: {
    maxWidth: THUMB_SIDE,
    maxHeight: 112,
    minWidth: MIN_THUMB_SIDE,
    minHeight: MIN_THUMB_SIDE,
  },
  large: {
    maxWidth: THUMB_SIDE,
    maxHeight: 160,
    minWidth: MIN_THUMB_SIDE,
    minHeight: MIN_THUMB_SIDE,
  },
}

export const ATTACHMENT_IMAGE_TILE_LAYOUT: Readonly<
  Record<AttachmentPictureSize, AttachmentImageTileLayout>
> = {
  small: {
    wrapperClass: 'max-w-full min-w-0 shrink-0 self-start',
    tileClass: 'inline-flex max-w-56 overflow-hidden align-top',
    imgClass: 'block max-h-28 max-w-full min-h-12 min-w-12 rounded-[inherit] object-cover',
    bounds: ATTACHMENT_THUMB_BOUNDS.small,
  },
  large: {
    wrapperClass: 'max-w-full min-w-0',
    tileClass: 'inline-flex max-w-56 overflow-hidden rounded-code align-top',
    imgClass: 'block max-h-40 max-w-full min-h-12 min-w-12 rounded-[inherit] object-cover',
    bounds: ATTACHMENT_THUMB_BOUNDS.large,
  },
}

/**
 * Resolves the rendered CSS pixel box of an image attachment thumbnail with `width: auto` and
 * `height: auto` under the CSS 2.1 replaced-element min/max constraint table (matching Chromium's
 * layout for `ATTACHMENT_IMAGE_TILE_LAYOUT[picture]`).
 */
export function resolveAttachmentThumbSize(
  natural: ImageDimensions,
  picture: AttachmentPictureSize,
  availableWidth?: number,
): ImageDimensions {
  const { maxWidth, maxHeight, minWidth, minHeight } = ATTACHMENT_THUMB_BOUNDS[picture]
  const capW =
    availableWidth !== undefined && availableWidth > 0
      ? Math.min(maxWidth, availableWidth)
      : maxWidth
  const floorW = Math.min(minWidth, capW)
  const floorH = Math.min(minHeight, maxHeight)

  const w = natural.width
  const h = natural.height
  if (!(w > 0) || !(h > 0)) {
    return { width: floorW, height: floorH }
  }

  const tooWide = w > capW
  const tooTall = h > maxHeight
  const tooNarrow = w < floorW
  const tooShort = h < floorH

  if (tooWide && tooTall) {
    if (w / capW >= h / maxHeight) {
      return { width: capW, height: Math.max(floorH, (capW * h) / w) }
    }
    return { width: Math.max(floorW, (maxHeight * w) / h), height: maxHeight }
  }
  if (tooWide && tooShort) {
    return { width: capW, height: floorH }
  }
  if (tooNarrow && tooTall) {
    return { width: floorW, height: maxHeight }
  }
  if (tooWide) {
    return { width: capW, height: Math.max(floorH, (capW * h) / w) }
  }
  if (tooTall) {
    return { width: Math.max(floorW, (maxHeight * w) / h), height: maxHeight }
  }
  if (tooNarrow && tooShort) {
    if (floorW / w >= floorH / h) {
      return { width: floorW, height: Math.min(maxHeight, (floorW * h) / w) }
    }
    return { width: Math.min(capW, (floorH * w) / h), height: floorH }
  }
  if (tooNarrow) {
    return { width: floorW, height: Math.min(maxHeight, (floorW * h) / w) }
  }
  if (tooShort) {
    return { width: Math.min(capW, (floorH * w) / h), height: floorH }
  }
  return { width: w, height: h }
}
