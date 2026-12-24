import { describe, expect, it } from 'vitest'
import {
  computeEqualSegments,
  computeThumbGeometry,
  computeThumbGeometryAt,
  hitTestSegments,
  normalizeSegmentBounds,
  type SegmentBound,
} from './effort-geometry'

// Realistic 7-tier Codex layout where labels have unequal natural widths:
// Low (32), Medium (54), High (36), Xhigh (42), Max (34), Ultra (38), Persistent (68) = 304px
const SEVEN_TIERS: readonly SegmentBound[] = [
  { left: 100, width: 32 }, // 0: Low        [100, 132)
  { left: 132, width: 54 }, // 1: Medium     [132, 186)
  { left: 186, width: 36 }, // 2: High       [186, 222)
  { left: 222, width: 42 }, // 3: Xhigh      [222, 264)
  { left: 264, width: 34 }, // 4: Max        [264, 298)
  { left: 298, width: 38 }, // 5: Ultra      [298, 336)
  { left: 336, width: 68 }, // 6: Persistent [336, 404]
]

describe('effort-geometry', () => {
  describe('computeThumbGeometry', () => {
    it('returns exact button offset and width for each uneven 7-tier segment', () => {
      const localBounds = SEVEN_TIERS.map((s) => ({ left: s.left - 100, width: s.width }))
      expect(computeThumbGeometry(localBounds, 0)).toEqual({ x: 0, width: 32 })
      expect(computeThumbGeometry(localBounds, 1)).toEqual({ x: 32, width: 54 })
      expect(computeThumbGeometry(localBounds, 6)).toEqual({ x: 236, width: 68 })
    })

    it('clamps out-of-range active indices and handles empty or zero-width segments', () => {
      const localBounds = SEVEN_TIERS.map((s) => ({ left: s.left - 100, width: s.width }))
      expect(computeThumbGeometry(localBounds, -2)).toEqual({ x: 0, width: 32 })
      expect(computeThumbGeometry(localBounds, 99)).toEqual({ x: 236, width: 68 })
      expect(computeThumbGeometry([], 0)).toBeNull()
      expect(computeThumbGeometry([{ left: 0, width: 0 }], 0)).toBeNull()
    })
  })

  describe('computeThumbGeometryAt', () => {
    const localBounds = SEVEN_TIERS.map((s) => ({ left: s.left - 100, width: s.width }))

    it('sits on a segment at a whole position and between two at a fraction', () => {
      expect(computeThumbGeometryAt(localBounds, 1)).toEqual({ x: 32, width: 54 })
      expect(computeThumbGeometryAt(localBounds, 0.5)).toEqual({ x: 16, width: 43 })
      expect(computeThumbGeometryAt(localBounds, 9)).toEqual({ x: 236, width: 68 })
      expect(computeThumbGeometryAt([], 0)).toBeNull()
    })

    it('keeps the thumb centered on a pointer dragged between the outer segments', () => {
      for (const pointer of [120, 159, 204, 250, 301, 360]) {
        const { floatPos } = hitTestSegments(SEVEN_TIERS, pointer)
        const thumb = computeThumbGeometryAt(localBounds, floatPos)!
        expect(thumb.x + thumb.width / 2).toBeCloseTo(pointer - 100)
      }
    })
  })

  describe('hitTestSegments', () => {
    it('matches Low/Medium and Ultra/Persistent boundaries exactly on drag and release', () => {
      // Low [100, 132) vs Medium [132, 186)
      // Under old equal-width math (304 / 7 = 43.4px), x = 138 would wrongly hit Low!
      expect(hitTestSegments(SEVEN_TIERS, 131.9).snapIdx).toBe(0)
      expect(hitTestSegments(SEVEN_TIERS, 132.0).snapIdx).toBe(1)
      expect(hitTestSegments(SEVEN_TIERS, 138.0).snapIdx).toBe(1)
      expect(hitTestSegments(SEVEN_TIERS, 185.9).snapIdx).toBe(1)
      expect(hitTestSegments(SEVEN_TIERS, 186.0).snapIdx).toBe(2)

      // Ultra [298, 336) vs Persistent [336, 404]
      // Under old equal-width math (304 * 6 / 7 = 260.6 -> 360.6), x = 345 would wrongly hit Ultra!
      expect(hitTestSegments(SEVEN_TIERS, 335.9).snapIdx).toBe(5)
      expect(hitTestSegments(SEVEN_TIERS, 336.0).snapIdx).toBe(6)
      expect(hitTestSegments(SEVEN_TIERS, 345.0).snapIdx).toBe(6)
      expect(hitTestSegments(SEVEN_TIERS, 403.9).snapIdx).toBe(6)
    })

    it('clamps pointer coordinates outside the track to first and last segments', () => {
      expect(hitTestSegments(SEVEN_TIERS, 40)).toMatchObject({ rel: 0, floatPos: 0, snapIdx: 0 })
      expect(hitTestSegments(SEVEN_TIERS, 500)).toMatchObject({ rel: 1, floatPos: 6, snapIdx: 6 })
    })

    it('splits gaps between adjacent buttons at the exact midpoint', () => {
      const gapped: SegmentBound[] = [
        { left: 0, width: 40 },
        { left: 44, width: 60 },
        { left: 108, width: 50 },
      ]
      expect(hitTestSegments(gapped, 41.5).snapIdx).toBe(0)
      expect(hitTestSegments(gapped, 42.5).snapIdx).toBe(1)
      expect(hitTestSegments(gapped, 105.5).snapIdx).toBe(1)
      expect(hitTestSegments(gapped, 106.5).snapIdx).toBe(2)
    })

    it('works cleanly for standard 3-tier and 4-tier models', () => {
      const fourEqual = computeEqualSegments(20, 280, 4)
      expect(fourEqual).toHaveLength(4)
      expect(hitTestSegments(fourEqual, 25).snapIdx).toBe(0)
      expect(hitTestSegments(fourEqual, 95).snapIdx).toBe(1)
      expect(hitTestSegments(fourEqual, 165).snapIdx).toBe(2)
      expect(hitTestSegments(fourEqual, 295).snapIdx).toBe(3)
    })

    it('handles single-segment and empty arrays safely', () => {
      expect(hitTestSegments([], 50)).toEqual({ rel: 0, floatPos: 0, snapIdx: 0 })
      expect(hitTestSegments([{ left: 10, width: 80 }], 50)).toEqual({
        rel: 0,
        floatPos: 0,
        snapIdx: 0,
      })
    })
  })

  describe('normalizeSegmentBounds', () => {
    it('compensates for CSS transform scale and horizontal scroll offset', () => {
      const scale = 0.96
      const trackLeft = 50
      const scrollLeft = 24
      const trackClientWidth = 200
      const trackRectWidth = trackClientWidth * scale
      const rawRects: SegmentBound[] = [
        { left: trackLeft + (0 - scrollLeft) * scale, width: 40 * scale },
        { left: trackLeft + (40 - scrollLeft) * scale, width: 70 * scale },
      ]
      const normalized = normalizeSegmentBounds(
        trackLeft,
        trackClientWidth,
        trackRectWidth,
        scrollLeft,
        rawRects,
      )
      expect(normalized[0]!.left).toBeCloseTo(0, 5)
      expect(normalized[0]!.width).toBeCloseTo(40, 5)
      expect(normalized[1]!.left).toBeCloseTo(40, 5)
      expect(normalized[1]!.width).toBeCloseTo(70, 5)
    })

    it('ignores subpixel rounding differences when no CSS transform scale is active', () => {
      const normalized = normalizeSegmentBounds(100, 304, 304.4, 0, [
        { left: 100, width: 33.4 },
        { left: 133.4, width: 55.1 },
      ])
      expect(normalized[0]!.left).toBeCloseTo(0, 5)
      expect(normalized[0]!.width).toBeCloseTo(33.4, 5)
      expect(normalized[1]!.left).toBeCloseTo(33.4, 5)
      expect(normalized[1]!.width).toBeCloseTo(55.1, 5)
    })
  })
})
