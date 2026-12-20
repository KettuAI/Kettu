import { describe, expect, it } from 'vitest'
import { THUMB_PIXEL_SIDE, THUMB_SIDE } from './attachments'
import {
  ATTACHMENT_IMAGE_TILE_LAYOUT,
  ATTACHMENT_THUMB_BOUNDS,
  resolveAttachmentThumbSize,
  type AttachmentPictureSize,
} from './attachment-tile-layout'
import { downscaleSteps } from './image-thumbnail'

function encodedThumb(sourceWidth: number, sourceHeight: number) {
  return downscaleSteps(sourceWidth, sourceHeight, THUMB_PIXEL_SIDE).at(-1)!
}

describe('ATTACHMENT_IMAGE_TILE_LAYOUT', () => {
  it.each<AttachmentPictureSize>(['small', 'large'])(
    'caps outer intrinsic width with pure-length max-w-56 (no %%) in %s tiles',
    (picture) => {
      const layout = ATTACHMENT_IMAGE_TILE_LAYOUT[picture]
      const tileTokens = layout.tileClass.split(/\s+/)
      const imgTokens = layout.imgClass.split(/\s+/)
      const wrapperTokens = layout.wrapperClass.split(/\s+/)

      // Outer tile must cap flex-item intrinsic max-content width with a pure length, clip corners,
      // and top-align so inline-flex leaves no baseline descender strut inside its wrapper.
      expect(tileTokens).toContain('inline-flex')
      expect(tileTokens).toContain('max-w-56')
      expect(tileTokens).toContain('overflow-hidden')
      expect(tileTokens).toContain('align-top')
      expect(layout.tileClass).not.toMatch(/%/)

      // Inner image must scale inside the outer tile without percentage-mixed min(..., 100%)
      // constraints that Chromium ignores during intrinsic width calculation.
      expect(imgTokens).toContain('block')
      expect(imgTokens).toContain('max-w-full')
      expect(imgTokens).toContain('min-h-12')
      expect(imgTokens).toContain('min-w-12')
      expect(imgTokens).toContain('rounded-[inherit]')
      expect(imgTokens).toContain('object-cover')
      expect(layout.imgClass).not.toMatch(/%/)

      // Wrapper must allow shrinking below 224 px in narrow composer or thread columns.
      expect(wrapperTokens).toContain('max-w-full')
      expect(wrapperTokens).toContain('min-w-0')
    },
  )

  it('uses distinct height bounds for composer (small) and sent thread (large) thumbnails', () => {
    expect(ATTACHMENT_IMAGE_TILE_LAYOUT.small.imgClass.split(/\s+/)).toContain('max-h-28')
    expect(ATTACHMENT_IMAGE_TILE_LAYOUT.large.imgClass.split(/\s+/)).toContain('max-h-40')
    expect(ATTACHMENT_IMAGE_TILE_LAYOUT.large.tileClass.split(/\s+/)).toContain('rounded-code')
    expect(ATTACHMENT_THUMB_BOUNDS.small).toEqual({
      maxWidth: THUMB_SIDE,
      maxHeight: 112,
      minWidth: 48,
      minHeight: 48,
    })
    expect(ATTACHMENT_THUMB_BOUNDS.large).toEqual({
      maxWidth: THUMB_SIDE,
      maxHeight: 160,
      minWidth: 48,
      minHeight: 48,
    })
  })
})

describe('resolveAttachmentThumbSize', () => {
  it('bounds ultrawide (10:1 and 4:1) 2x thumbnails tightly to 224 px wide in both composer and thread', () => {
    const ultrawide10to1 = encodedThumb(1000, 100)
    expect(ultrawide10to1).toEqual({ width: 448, height: 45 })
    expect(resolveAttachmentThumbSize(ultrawide10to1, 'small')).toEqual({ width: 224, height: 48 })
    expect(resolveAttachmentThumbSize(ultrawide10to1, 'large')).toEqual({ width: 224, height: 48 })

    const banner = encodedThumb(1367, 158)
    expect(banner).toEqual({ width: 448, height: 52 })
    expect(resolveAttachmentThumbSize(banner, 'small')).toEqual({ width: 224, height: 48 })
    expect(resolveAttachmentThumbSize(banner, 'large')).toEqual({ width: 224, height: 48 })

    const wide4to1 = encodedThumb(1600, 400)
    expect(wide4to1).toEqual({ width: 448, height: 112 })
    expect(resolveAttachmentThumbSize(wide4to1, 'small')).toEqual({ width: 224, height: 56 })
    expect(resolveAttachmentThumbSize(wide4to1, 'large')).toEqual({ width: 224, height: 56 })

    const wide3to1 = encodedThumb(1200, 400)
    expect(wide3to1).toEqual({ width: 448, height: 149 })
    expect(resolveAttachmentThumbSize(wide3to1, 'small')).toEqual({ width: 224, height: 74.5 })
    expect(resolveAttachmentThumbSize(wide3to1, 'large')).toEqual({ width: 224, height: 74.5 })
  })

  it('preserves standard landscape (16:9), square (1:1), and portrait (1:2 and 1:4) proportions within bounds', () => {
    const landscape16by9 = encodedThumb(1920, 1080)
    expect(landscape16by9).toEqual({ width: 448, height: 252 })
    const smallLandscape = resolveAttachmentThumbSize(landscape16by9, 'small')
    expect(smallLandscape.width).toBeCloseTo(199.11, 2)
    expect(smallLandscape.height).toBe(112)
    expect(resolveAttachmentThumbSize(landscape16by9, 'large')).toEqual({ width: 224, height: 126 })

    const square = encodedThumb(1000, 1000)
    expect(square).toEqual({ width: 448, height: 448 })
    expect(resolveAttachmentThumbSize(square, 'small')).toEqual({ width: 112, height: 112 })
    expect(resolveAttachmentThumbSize(square, 'large')).toEqual({ width: 160, height: 160 })

    const portrait1by2 = encodedThumb(500, 1000)
    expect(portrait1by2).toEqual({ width: 224, height: 448 })
    expect(resolveAttachmentThumbSize(portrait1by2, 'small')).toEqual({ width: 56, height: 112 })
    expect(resolveAttachmentThumbSize(portrait1by2, 'large')).toEqual({ width: 80, height: 160 })

    const portrait1by4 = encodedThumb(400, 1600)
    expect(portrait1by4).toEqual({ width: 112, height: 448 })
    expect(resolveAttachmentThumbSize(portrait1by4, 'small')).toEqual({ width: 48, height: 112 })
    expect(resolveAttachmentThumbSize(portrait1by4, 'large')).toEqual({ width: 48, height: 160 })
  })

  it('shrinks wide thumbnails to fit narrow columns and enforces the 48 px floor on tiny images', () => {
    const wide4to1 = encodedThumb(1600, 400)
    expect(resolveAttachmentThumbSize(wide4to1, 'small', 170)).toEqual({ width: 170, height: 48 })
    expect(resolveAttachmentThumbSize(wide4to1, 'large', 170)).toEqual({ width: 170, height: 48 })

    const landscape16by9 = encodedThumb(1920, 1080)
    const narrowLandscape = resolveAttachmentThumbSize(landscape16by9, 'small', 170)
    expect(narrowLandscape.width).toBe(170)
    expect(narrowLandscape.height).toBeCloseTo(95.625, 3)

    expect(resolveAttachmentThumbSize({ width: 16, height: 16 }, 'small')).toEqual({
      width: 48,
      height: 48,
    })
    expect(resolveAttachmentThumbSize({ width: 100, height: 10 }, 'small')).toEqual({
      width: 224,
      height: 48,
    })
    expect(resolveAttachmentThumbSize({ width: 10, height: 100 }, 'large')).toEqual({
      width: 48,
      height: 160,
    })
    expect(resolveAttachmentThumbSize({ width: 80, height: 80 }, 'small')).toEqual({
      width: 80,
      height: 80,
    })
    expect(resolveAttachmentThumbSize({ width: 0, height: 0 }, 'small')).toEqual({
      width: 48,
      height: 48,
    })
  })
})
