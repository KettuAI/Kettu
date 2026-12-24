import { describe, expect, it } from 'vitest'
import { applyCanvasOps, type CanvasDoc, type CanvasPage } from '@shared/canvas-doc'
import {
  buildAddFrameOp,
  buildDeleteOps,
  buildFramePropOps,
  buildMoveOps,
  buildTidyOps,
  FRAME_COL_GAP,
  FRAME_PRESETS,
  nextFrameName,
  splitDeletableFrames,
} from './canvas-arrange'

function page(id: string, x: number, y: number, width = 400, height = 800, name = id): CanvasPage {
  return { id, canvas: 'c1', file: `${id}.html`, name, x, y, width, height, locked: false }
}

function docOf(pages: CanvasPage[]): CanvasDoc {
  return {
    format: 1,
    canvases: [{ id: 'c1', name: 'Main' }],
    pages,
    notes: [],
  }
}

describe('canvas-arrange', () => {
  it('generates incrementing unique frame names', () => {
    const pages = [page('p1', 0, 0, 400, 800, 'Desktop'), page('p2', 500, 0, 400, 800, 'Desktop 2')]
    expect(nextFrameName(pages, 'Desktop')).toBe('Desktop 3')
    expect(nextFrameName(pages, 'Phone')).toBe('Phone')
  })

  it('builds an add-frame op placed to the right of existing frames and applies cleanly', () => {
    const doc = docOf([page('p1', 0, 40, 1000, 800, 'Desktop')])
    const preset = FRAME_PRESETS.find((p) => p.id === 'phone')!
    const built = buildAddFrameOp(doc, 'c1', preset, 'Phone')
    expect(built.page).toMatchObject({
      canvas: 'c1',
      name: 'Phone',
      x: 1000 + FRAME_COL_GAP,
      y: 40,
      width: preset.width,
      height: preset.height,
    })
    const next = applyCanvasOps(doc, [built.op])
    expect(next.pages).toHaveLength(2)
    expect(next.pages[1]?.id).toBe(built.id)
  })

  it('builds move ops with rounded coordinates and skips zero deltas', () => {
    const pages = [page('p1', 10, 20), page('p2', 500, 20)]
    expect(buildMoveOps(pages, 0, 0)).toEqual([])
    expect(buildMoveOps(pages, 15.4, -10.2)).toEqual([
      { op: 'set', id: 'p1', key: 'x', value: 25 },
      { op: 'set', id: 'p1', key: 'y', value: 10 },
      { op: 'set', id: 'p2', key: 'x', value: 515 },
      { op: 'set', id: 'p2', key: 'y', value: 10 },
    ])
  })

  it('tidies frames into even rows without changing reading order', () => {
    const pages = [
      page('p1', 0, 30, 400, 800),
      page('p2', 700, 0, 400, 800),
      page('p3', 1300, 45, 400, 800),
    ]
    const plan = buildTidyOps(pages, 1.8)
    expect(plan.ops.length).toBeGreaterThan(0)
    const next = applyCanvasOps(docOf(pages), plan.ops)
    const xs = next.pages.map((p) => p.x)
    expect(xs[0]).toBeLessThan(xs[1]!)
    expect(xs[1]).toBeLessThan(xs[2]!)
    expect(xs[1]! - (xs[0]! + 400)).toBe(FRAME_COL_GAP)
    expect(xs[2]! - (xs[1]! + 400)).toBe(FRAME_COL_GAP)
    expect(next.pages[0]?.y).toBe(next.pages[1]?.y)
    expect(next.pages[1]?.y).toBe(next.pages[2]?.y)
  })

  it('clamps frame width/height edits and ignores no-op patches', () => {
    const p = page('p1', 0, 0, 400, 800, 'Home')
    expect(buildFramePropOps(p, { name: 'Home', x: 0 })).toEqual([])
    expect(buildFramePropOps(p, { name: ' Landing ', width: 50, height: 99999 })).toEqual([
      { op: 'set', id: 'p1', key: 'name', value: 'Landing' },
      { op: 'set', id: 'p1', key: 'width', value: 160 },
      { op: 'set', id: 'p1', key: 'height', value: 4000 },
    ])
  })

  it('splits deletable frames from frames held by a writing agent', () => {
    const pages = [page('pa', 0, 0), page('pb', 500, 0), page('pc', 1000, 0)]
    const held = new Map([['pb', { name: 'Agent' }]])
    const result = splitDeletableFrames(['pa', 'pb', 'pc'], pages, held)
    expect(result.deletable.map((p) => p.id)).toEqual(['pa', 'pc'])
    expect(result.blocked).toEqual([{ page: pages[1], agent: 'Agent' }])
    expect(buildDeleteOps(result.deletable.map((p) => p.id))).toEqual([
      { op: 'remove', id: 'pa' },
      { op: 'remove', id: 'pc' },
    ])
  })
})
