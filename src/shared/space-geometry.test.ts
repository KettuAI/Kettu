import { describe, expect, it } from 'vitest'
import {
  boxesOverlap,
  constrainAxis,
  dominantAxis,
  marqueeRect,
  nextFramePosition,
  pointInBox,
  readingOrder,
  selectInMarquee,
  snapBox,
  tidyBoxes,
  unionBoxes,
  type SpaceBox,
  type SpaceItem,
} from './space-geometry'

const box = (x: number, y: number, width: number, height: number): SpaceBox => ({
  x,
  y,
  width,
  height,
})
const item = (id: string, x: number, y: number, width: number, height: number): SpaceItem => ({
  id,
  x,
  y,
  width,
  height,
})

describe('space-geometry', () => {
  it('computes bounding boxes, overlap and point containment', () => {
    expect(unionBoxes([])).toBeNull()
    expect(unionBoxes([box(10, 20, 100, 50), box(-5, 40, 200, 80)])).toEqual(box(-5, 20, 200, 100))

    expect(boxesOverlap(box(0, 0, 100, 100), box(50, 50, 100, 100))).toBe(true)
    expect(boxesOverlap(box(0, 0, 100, 100), box(100, 0, 100, 100))).toBe(false)
    expect(boxesOverlap(box(0, 0, 100, 100), box(0, 100, 100, 100))).toBe(false)

    expect(pointInBox(box(10, 20, 100, 50), 10, 20)).toBe(true)
    expect(pointInBox(box(10, 20, 100, 50), 110, 70)).toBe(true)
    expect(pointInBox(box(10, 20, 100, 50), 111, 70)).toBe(false)
  })

  it('normalizes marquee drags in any direction and selects overlapping items', () => {
    expect(marqueeRect({ x: 300, y: 200 }, { x: 100, y: 50 })).toEqual(box(100, 50, 200, 150))

    const items = [
      item('a', 0, 0, 100, 100),
      item('b', 150, 0, 100, 100),
      item('c', 300, 200, 100, 100),
    ]
    expect(selectInMarquee(items, { x: 200, y: 120 }, { x: 50, y: -10 })).toEqual(['a', 'b'])
    expect(selectInMarquee(items, { x: 500, y: 500 }, { x: 600, y: 600 })).toEqual([])
  })

  it('constrains drag deltas to one axis for Shift-drag', () => {
    expect(dominantAxis(42, 10)).toBe('x')
    expect(dominantAxis(-10, 42)).toBe('y')
    expect(dominantAxis(20, 20)).toBe('x')
    expect(dominantAxis(0, 0)).toBe('x')

    expect(constrainAxis(42, 10)).toEqual({ x: 42, y: 0 })
    expect(constrainAxis(-10, 42)).toEqual({ x: 0, y: 42 })
    expect(constrainAxis(20, 20)).toEqual({ x: 20, y: 0 })
  })

  it('snaps to edges and middles and suppresses redundant edge guides when centers match', () => {
    const target = box(0, 0, 400, 300)

    // Left-edge alignment with a wider box keeps the edge guide.
    const edgeSnap = snapBox(box(5, 420, 180, 300), [target], 10)
    expect(edgeSnap.dx).toBe(-5)
    expect(edgeSnap.dy).toBe(0)
    expect(edgeSnap.guides).toEqual([{ axis: 'x', at: 0, from: 0, to: 720 }])

    // Equal-width box aligned below keeps only the center guide, not both outer edges.
    const centerSnap = snapBox(box(4, 420, 400, 300), [target], 10)
    expect(centerSnap.dx).toBe(-4)
    expect(centerSnap.guides).toEqual([{ axis: 'x', at: 200, from: 0, to: 720 }])

    // Snapping simultaneously on both axes and merging guides across multiple neighbors.
    const otherTop = box(0, 0, 200, 100)
    const otherBottom = box(0, 400, 200, 100)
    const otherSide = box(500, 200, 200, 100)
    const both = snapBox(box(3, 204, 150, 100), [otherTop, otherBottom, otherSide], 8)
    expect(both.dx).toBe(-3)
    expect(both.dy).toBe(-4)
    expect(both.guides).toContainEqual({ axis: 'x', at: 0, from: 0, to: 500 })
    expect(both.guides).toContainEqual({ axis: 'y', at: 250, from: 0, to: 700 })

    // Outside tolerance or no neighbors produces no shift and no guides.
    expect(snapBox(box(50, 70, 100, 100), [target], 5)).toEqual({ dx: 0, dy: 0, guides: [] })
    expect(snapBox(box(0, 0, 100, 100), [], 10)).toEqual({ dx: 0, dy: 0, guides: [] })
  })

  it('restricts snapping and alignment guides to the free axis when an axis option is given', () => {
    // Locked Y axis: otherY sits within tolerance on Y (y=5) and exactY aligns on Y (y=0),
    // while otherX sits within tolerance on X (x=84).
    const otherY = box(500, 5, 240, 200)
    const exactY = box(900, 0, 240, 200)
    const otherX = box(84, 400, 240, 200)

    const xOnly = snapBox(box(80, 0, 240, 200), [otherY, exactY, otherX], 7, { axis: 'x' })
    expect(xOnly.dx).toBe(4)
    expect(xOnly.dy).toBe(0)
    expect(xOnly.guides).toHaveLength(1)
    expect(xOnly.guides[0]).toMatchObject({ axis: 'x', at: 204 })

    // Even with no X snap match, an exact Y alignment emits no guide while Y is locked.
    expect(snapBox(box(80, 0, 240, 200), [otherY, exactY], 7, { axis: 'x' })).toEqual({
      dx: 0,
      dy: 0,
      guides: [],
    })

    // Locked X axis: otherLeft sits within tolerance on X (x=5) and exactX aligns on X (x=0),
    // while otherBottom sits within tolerance on Y (y=84).
    const otherLeft = box(5, 400, 240, 200)
    const exactX = box(0, 800, 240, 200)
    const otherBottom = box(500, 84, 240, 200)

    const yOnly = snapBox(box(0, 80, 240, 200), [otherLeft, exactX, otherBottom], 7, { axis: 'y' })
    expect(yOnly.dx).toBe(0)
    expect(yOnly.dy).toBe(4)
    expect(yOnly.guides).toHaveLength(1)
    expect(yOnly.guides[0]).toMatchObject({ axis: 'y', at: 184 })

    expect(snapBox(box(0, 80, 240, 200), [otherLeft, exactX], 7, { axis: 'y' })).toEqual({
      dx: 0,
      dy: 0,
      guides: [],
    })
  })

  it('sorts items into stable reading order across rows even with stepped y values', () => {
    // Steps of 150 px would break a naive pairwise comparator with threshold 200.
    const items = [
      item('c', 100, 300, 200, 200),
      item('b', 400, 150, 200, 200),
      item('a', 0, 0, 200, 200),
      item('d', 50, 350, 200, 200),
    ]
    expect(readingOrder(items, 200).map((it) => it.id)).toEqual(['a', 'b', 'd', 'c'])
  })

  it('tidies frames into even rows at their origin without changing reading order', () => {
    const frames = [
      item('f1', 50, 40, 1440, 900),
      item('f2', 1700, 90, 1440, 900),
      item('f3', 3400, 20, 760, 600),
      item('f4', 120, 1200, 1276, 872),
      item('f5', 1600, 1250, 1276, 444),
    ]
    const placed = tidyBoxes(frames, { columnGap: 120, rowGap: 190, aspect: 16 / 10 })
    expect(placed.map((p) => p.id)).toEqual(['f1', 'f2', 'f3', 'f4', 'f5'])

    // Starts at the original bounding box's top-left (x=50, y=20).
    expect(placed[0]).toEqual({ id: 'f1', x: 50, y: 20 })
    // Second frame sits columnGap to the right of f1 on row 1.
    expect(placed[1]).toEqual({ id: 'f2', x: 50 + 1440 + 120, y: 20 })
    // Every pair on the same row has exact columnGap spacing and zero overlap.
    const byId = new Map(frames.map((f) => [f.id, f]))
    const boxes = placed.map((p) => ({
      ...p,
      width: byId.get(p.id)!.width,
      height: byId.get(p.id)!.height,
    }))
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        expect(boxesOverlap(boxes[i]!, boxes[j]!)).toBe(false)
      }
    }

    // Empty and single-item inputs are handled cleanly.
    expect(tidyBoxes([])).toEqual([])
    expect(tidyBoxes([item('only', 12.4, 34.6, 400, 300)])).toEqual([{ id: 'only', x: 12, y: 35 }])
  })

  it('places a newly added frame to the right of existing frames or at the origin', () => {
    expect(nextFramePosition([])).toEqual({ x: 0, y: 0 })
    expect(nextFramePosition([box(100, 50, 400, 800), box(620, 200, 300, 500)], 120)).toEqual({
      x: 1040,
      y: 50,
    })
  })
})
