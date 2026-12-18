import { describe, expect, it } from 'vitest'
import {
  computeGrabOffsetY,
  computeLiftedRowTop,
  computeSidebarRowShifts,
  parseCssTranslateY,
  resolveMidpointReorderTarget,
  resolveReorderDropIndex,
  SIDEBAR_ROW_GAP_PX,
  SIDEBAR_ROW_HEIGHT_PX,
  SIDEBAR_ROW_SHIFT_PX,
  type SidebarReorderRowDescriptor,
  type SidebarReorderRowMeasurement,
} from './sidebar-reorder-shift'

describe('SIDEBAR_ROW_SHIFT_PX', () => {
  it('equals row height (30px) plus inter-row gap (2px)', () => {
    expect(SIDEBAR_ROW_HEIGHT_PX).toBe(30)
    expect(SIDEBAR_ROW_GAP_PX).toBe(2)
    expect(SIDEBAR_ROW_SHIFT_PX).toBe(32)
  })
})

describe('resolveReorderDropIndex', () => {
  const ids = ['a', 'b', 'c', 'd']

  it('resolves downward moves before and after target rows', () => {
    expect(resolveReorderDropIndex(ids, 'a', 'b', 'after')).toBe(1)
    expect(resolveReorderDropIndex(ids, 'a', 'c', 'before')).toBe(1)
    expect(resolveReorderDropIndex(ids, 'a', 'c', 'after')).toBe(2)
    expect(resolveReorderDropIndex(ids, 'a', 'd', 'after')).toBe(3)
  })

  it('resolves upward moves before and after target rows', () => {
    expect(resolveReorderDropIndex(ids, 'd', 'c', 'before')).toBe(2)
    expect(resolveReorderDropIndex(ids, 'd', 'b', 'after')).toBe(2)
    expect(resolveReorderDropIndex(ids, 'd', 'a', 'before')).toBe(0)
  })

  it('returns null for self-targets, unknown IDs, and no-op adjacent slots', () => {
    expect(resolveReorderDropIndex(ids, 'a', 'a', 'before')).toBeNull()
    expect(resolveReorderDropIndex(ids, 'a', 'b', 'before')).toBeNull()
    expect(resolveReorderDropIndex(ids, 'b', 'a', 'after')).toBeNull()
    expect(resolveReorderDropIndex(ids, 'b', 'c', 'before')).toBeNull()
    expect(resolveReorderDropIndex(ids, 'missing', 'b', 'after')).toBeNull()
    expect(resolveReorderDropIndex(ids, 'a', 'missing', 'after')).toBeNull()
  })
})

describe('resolveMidpointReorderTarget', () => {
  const rows: SidebarReorderRowMeasurement[] = [
    { id: 'p1', section: 'project-pinned', midY: 115 },
    { id: 'p2', section: 'project-pinned', midY: 147 },
    { id: 'u1', section: '', midY: 179 },
    { id: 'u2', section: '', midY: 211 },
    { id: 'u3', section: '', midY: 243 },
  ]

  it('resolves midpoint drops within the same section', () => {
    expect(resolveMidpointReorderTarget(rows, 'u1', 220)).toEqual({
      targetId: 'u3',
      position: 'before',
      fromIndex: 0,
      toIndex: 1,
    })
    expect(resolveMidpointReorderTarget(rows, 'u1', 260)).toEqual({
      targetId: 'u3',
      position: 'after',
      fromIndex: 0,
      toIndex: 2,
    })
    expect(resolveMidpointReorderTarget(rows, 'u3', 170)).toEqual({
      targetId: 'u1',
      position: 'before',
      fromIndex: 2,
      toIndex: 0,
    })
  })

  it('restricts drop targets strictly to the dragged row section', () => {
    // Dragging u3 far above into project-pinned clamps to before u1 (top of unpinned section).
    expect(resolveMidpointReorderTarget(rows, 'u3', 100)).toEqual({
      targetId: 'u1',
      position: 'before',
      fromIndex: 2,
      toIndex: 0,
    })
    // Dragging u1 into project-pinned is a no-op because u1 is already first in unpinned.
    expect(resolveMidpointReorderTarget(rows, 'u1', 100)).toBeNull()
    // Dragging p1 down into unpinned clamps to after p2 (bottom of project-pinned section).
    expect(resolveMidpointReorderTarget(rows, 'p1', 250)).toEqual({
      targetId: 'p2',
      position: 'after',
      fromIndex: 0,
      toIndex: 1,
    })
  })

  it('returns null for single-item sections or no-op positions', () => {
    const solo: SidebarReorderRowMeasurement[] = [
      { id: 'p1', section: 'project-pinned', midY: 115 },
      { id: 'u1', section: '', midY: 147 },
      { id: 'u2', section: '', midY: 179 },
    ]
    expect(resolveMidpointReorderTarget(solo, 'p1', 160)).toBeNull()
    expect(resolveMidpointReorderTarget(rows, 'u2', 195)).toBeNull()
    expect(resolveMidpointReorderTarget(rows, 'missing', 195)).toBeNull()
  })
})

describe('computeSidebarRowShifts', () => {
  const flat: SidebarReorderRowDescriptor[] = [
    { id: 'r0', section: '' },
    { id: 'r1', section: '' },
    { id: 'r2', section: '' },
    { id: 'r3', section: '' },
    { id: 'r4', section: '' },
  ]

  it('shifts intervening rows by -32px when dragging downward', () => {
    const shifts = computeSidebarRowShifts(flat, 'r0', { targetId: 'r3', position: 'before' })
    expect(Object.fromEntries(shifts)).toEqual({
      r1: -32,
      r2: -32,
    })
  })

  it('shifts intervening rows by +32px when dragging upward', () => {
    const shifts = computeSidebarRowShifts(flat, 'r4', { targetId: 'r1', position: 'before' })
    expect(Object.fromEntries(shifts)).toEqual({
      r1: 32,
      r2: 32,
      r3: 32,
    })
  })

  it('supports custom step sizes for expanded parent rows', () => {
    const shifts = computeSidebarRowShifts(flat, 'r0', { targetId: 'r2', position: 'after' }, 64)
    expect(Object.fromEntries(shifts)).toEqual({
      r1: -64,
      r2: -64,
    })
  })

  it('never shifts rows in another section', () => {
    const mixed: SidebarReorderRowDescriptor[] = [
      { id: 'p0', section: 'project-pinned' },
      { id: 'p1', section: 'project-pinned' },
      { id: 'u0', section: '' },
      { id: 'u1', section: '' },
      { id: 'u2', section: '' },
    ]
    const pinShifts = computeSidebarRowShifts(mixed, 'p0', { targetId: 'p1', position: 'after' })
    expect(Object.fromEntries(pinShifts)).toEqual({ p1: -32 })

    const crossSection = computeSidebarRowShifts(mixed, 'u0', {
      targetId: 'p1',
      position: 'before',
    })
    expect(crossSection.size).toBe(0)
  })

  it('never shifts rows past the 5-row collapse limit', () => {
    const withTail: SidebarReorderRowDescriptor[] = [
      { id: 'r0', section: '' },
      { id: 'r1', section: '' },
      { id: 'r2', section: '' },
      { id: 'r3', section: '' },
      { id: 'r4', section: '' },
      { id: 'r7', section: '', pastLimit: true },
    ]
    // Dragging r1 down past r4 and onto kept-in-sight tail row r7 shifts r2..r4 only; r7 stays put.
    const downOntoTail = computeSidebarRowShifts(withTail, 'r1', {
      targetId: 'r7',
      position: 'after',
    })
    expect(Object.fromEntries(downOntoTail)).toEqual({
      r2: -32,
      r3: -32,
      r4: -32,
    })
    expect(downOntoTail.has('r7')).toBe(false)

    // Dragging the single tail row r7 upward shifts r2..r4 cleanly into r7's empty slot.
    const tailUp = computeSidebarRowShifts(withTail, 'r7', { targetId: 'r2', position: 'before' })
    expect(Object.fromEntries(tailUp)).toEqual({
      r2: 32,
      r3: 32,
      r4: 32,
    })
  })

  it('prevents overlapping a stationary past-limit row when dragging a lower tail row upward', () => {
    const twoTailRows: SidebarReorderRowDescriptor[] = [
      { id: 'r0', section: '' },
      { id: 'r1', section: '' },
      { id: 'r2', section: '' },
      { id: 'r3', section: '' },
      { id: 'r4', section: '' },
      { id: 'r6', section: '', pastLimit: true },
      { id: 'r7', section: '', pastLimit: true },
    ]
    const blocked = computeSidebarRowShifts(twoTailRows, 'r7', {
      targetId: 'r2',
      position: 'before',
    })
    expect(blocked.size).toBe(0)
  })

  it('returns an empty map for null or no-op targets', () => {
    expect(computeSidebarRowShifts(flat, 'r1', null).size).toBe(0)
    expect(computeSidebarRowShifts(flat, 'r1', { targetId: 'r0', position: 'after' }).size).toBe(0)
    expect(computeSidebarRowShifts(flat, 'r1', { targetId: 'r1', position: 'before' }).size).toBe(0)
  })
})

describe('lifted row pointer geometry', () => {
  it('clamps grab offset within the source row height and tracks pointer vertically', () => {
    expect(computeGrabOffsetY({ initialPointerY: 115, sourceTop: 100, sourceHeight: 30 })).toBe(15)
    expect(computeGrabOffsetY({ initialPointerY: 90, sourceTop: 100, sourceHeight: 30 })).toBe(0)
    expect(computeGrabOffsetY({ initialPointerY: 145, sourceTop: 100, sourceHeight: 30 })).toBe(30)
    expect(computeLiftedRowTop(180, 15)).toBe(165)
  })
})

describe('parseCssTranslateY', () => {
  it('parses CSS translate values, 2D/3D transform matrices, and combines both', () => {
    expect(parseCssTranslateY('none', 'none')).toBe(0)
    expect(parseCssTranslateY('12px')).toBe(0)
    expect(parseCssTranslateY('0px -32px')).toBe(-32)
    expect(parseCssTranslateY('0px 18.5px 0px')).toBe(18.5)
    expect(parseCssTranslateY('none', 'matrix(1, 0, 0, 1, 0, -16.25)')).toBe(-16.25)
    expect(
      parseCssTranslateY('none', 'matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 24, 0, 1)'),
    ).toBe(24)
    expect(parseCssTranslateY('0px -32px', 'matrix(1, 0, 0, 1, 0, 10)')).toBe(-22)
  })
})
