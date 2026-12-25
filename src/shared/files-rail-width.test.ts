import { describe, expect, it } from 'vitest'
import {
  DEFAULT_FILES_RAIL_WIDTH,
  FILES_RAIL_KEY_STEP,
  FILES_RAIL_WIDTH_STORAGE_KEY,
  MIN_FILES_DRAWER_GAP,
  MIN_FILES_RAIL_WIDTH,
  MIN_FILES_STAGE_WIDTH,
  clampFilesRailWidth,
  dragFilesRailWidth,
  filesRailWidthBounds,
  isFilesRailWidthClamped,
  parseStoredFilesRailWidth,
  readStoredFilesRailWidth,
  resolveFilesRailResizeCommit,
  stepFilesRailWidth,
  writeStoredFilesRailWidth,
} from './files-rail-width'

describe('files rail width model (#10580)', () => {
  it('removes the 380px fixed cap and leaves 240px for content in docked mode', () => {
    expect(filesRailWidthBounds(1000, 'docked')).toEqual({
      min: MIN_FILES_RAIL_WIDTH,
      max: 1000 - MIN_FILES_STAGE_WIDTH,
    })
    expect(clampFilesRailWidth(600, 1000, 'docked')).toBe(600)
    expect(clampFilesRailWidth(900, 1000, 'docked')).toBe(760)
    expect(clampFilesRailWidth(100, 1000, 'docked')).toBe(MIN_FILES_RAIL_WIDTH)
  })

  it('leaves a left gap to click and dismiss in overlay mode', () => {
    expect(filesRailWidthBounds(480, 'overlay')).toEqual({
      min: MIN_FILES_RAIL_WIDTH,
      max: 480 - MIN_FILES_DRAWER_GAP,
    })
    expect(clampFilesRailWidth(420, 480, 'overlay')).toBe(420)
    expect(clampFilesRailWidth(600, 480, 'overlay')).toBe(480 - MIN_FILES_DRAWER_GAP)
    // Very narrow viewports shrink min down to max so the left gap still stays clickable.
    expect(filesRailWidthBounds(200, 'overlay')).toEqual({
      min: 200 - MIN_FILES_DRAWER_GAP,
      max: 200 - MIN_FILES_DRAWER_GAP,
    })
    expect(clampFilesRailWidth(236, 200, 'overlay')).toBe(200 - MIN_FILES_DRAWER_GAP)
  })

  it('clamps remembered width when window narrows and restores it when window widens again', () => {
    const store = new Map<string, string>()
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value)
      },
    }

    const remembered = writeStoredFilesRailWidth(storage, 540)
    expect(remembered).toBe(540)
    expect(store.get(FILES_RAIL_WIDTH_STORAGE_KEY)).toBe('540')

    // Narrow docked pane (640px) clamps rendered width to 400px without changing stored 540px.
    expect(clampFilesRailWidth(remembered, 640, 'docked')).toBe(400)
    // Narrow overlay pane (460px) clamps rendered width to 460 - gap without changing stored 540px.
    expect(clampFilesRailWidth(remembered, 460, 'overlay')).toBe(460 - MIN_FILES_DRAWER_GAP)
    // Widening back to 1000px restores the full remembered 540px.
    expect(clampFilesRailWidth(readStoredFilesRailWidth(storage), 1000, 'docked')).toBe(540)
  })

  it('drags left to widen and right to narrow in both docked and overlay modes', () => {
    // Dragging left (negative deltaX) widens the right-side file rail.
    expect(dragFilesRailWidth(236, -200, 1000, 'docked')).toBe(436)
    expect(dragFilesRailWidth(436, 100, 1000, 'docked')).toBe(336)
    expect(dragFilesRailWidth(236, -400, 480, 'overlay')).toBe(480 - MIN_FILES_DRAWER_GAP)
    expect(dragFilesRailWidth(236, 200, 480, 'overlay')).toBe(MIN_FILES_RAIL_WIDTH)
  })

  it('supports keyboard ArrowLeft/ArrowRight, Shift multiplier, and Home reset', () => {
    expect(stepFilesRailWidth(236, 1000, 'docked', 'ArrowLeft', false)).toBe(
      236 + FILES_RAIL_KEY_STEP,
    )
    expect(stepFilesRailWidth(236, 1000, 'docked', 'ArrowLeft', true)).toBe(
      236 + FILES_RAIL_KEY_STEP * 4,
    )
    expect(stepFilesRailWidth(236, 1000, 'docked', 'ArrowRight', false)).toBe(
      236 - FILES_RAIL_KEY_STEP,
    )
    expect(stepFilesRailWidth(400, 1000, 'docked', 'Home', false)).toBeNull()
    expect(stepFilesRailWidth(236, 1000, 'docked', 'Enter', false)).toBeUndefined()
  })

  it('parses stored widths safely and ignores corrupted or non-finite values', () => {
    expect(parseStoredFilesRailWidth(null)).toBe(DEFAULT_FILES_RAIL_WIDTH)
    expect(parseStoredFilesRailWidth('')).toBe(DEFAULT_FILES_RAIL_WIDTH)
    expect(parseStoredFilesRailWidth('abc')).toBe(DEFAULT_FILES_RAIL_WIDTH)
    expect(parseStoredFilesRailWidth('-50')).toBe(MIN_FILES_RAIL_WIDTH)
    expect(parseStoredFilesRailWidth('520')).toBe(520)
  })

  it('keeps the remembered preferred width intact during keyboard and drag resizes while clamped (#11459)', () => {
    // Preferred 600px in a 300px overlay workspace clamps to 252px (300 - 48).
    expect(isFilesRailWidthClamped(600, 300, 'overlay')).toBe(true)
    expect(isFilesRailWidthClamped(236, 200, 'overlay')).toBe(true)
    expect(isFilesRailWidthClamped(400, 1000, 'docked')).toBe(false)

    const clampedRendered = clampFilesRailWidth(600, 300, 'overlay')
    expect(clampedRendered).toBe(252)

    // ArrowLeft at the clamped upper bound must not overwrite 600 with 252.
    const widenStep = stepFilesRailWidth(clampedRendered, 300, 'overlay', 'ArrowLeft', false)!
    expect(widenStep).toBe(252)
    expect(resolveFilesRailResizeCommit(600, clampedRendered, widenStep, 300, 'overlay')).toEqual({
      persistedWidth: null,
      renderedWidth: 252,
    })

    // ArrowRight narrows the narrow-window view to 236 without overwriting remembered 600.
    const narrowStep = stepFilesRailWidth(clampedRendered, 300, 'overlay', 'ArrowRight', false)!
    expect(narrowStep).toBe(236)
    expect(resolveFilesRailResizeCommit(600, clampedRendered, narrowStep, 300, 'overlay')).toEqual({
      persistedWidth: null,
      renderedWidth: 236,
    })

    // Dragging narrower (e.g. 252 -> 200) or back to 252 while clamped never overwrites 600.
    const draggedNarrow = dragFilesRailWidth(clampedRendered, 52, 300, 'overlay')
    expect(draggedNarrow).toBe(200)
    expect(
      resolveFilesRailResizeCommit(600, clampedRendered, draggedNarrow, 300, 'overlay'),
    ).toEqual({
      persistedWidth: null,
      renderedWidth: 200,
    })
    expect(resolveFilesRailResizeCommit(600, clampedRendered, 252, 300, 'overlay')).toEqual({
      persistedWidth: null,
      renderedWidth: 252,
    })

    // Once the workspace widens enough that 600 fits, resizing persists normally unless it is a no-op.
    expect(isFilesRailWidthClamped(600, 1000, 'docked')).toBe(false)
    expect(resolveFilesRailResizeCommit(600, 600, 616, 1000, 'docked')).toEqual({
      persistedWidth: 616,
      renderedWidth: 616,
    })
    expect(resolveFilesRailResizeCommit(600, 600, 600, 1000, 'docked')).toEqual({
      persistedWidth: null,
      renderedWidth: 600,
    })
    // Unclamped at min bound pressing ArrowRight is a no-op and does not persist.
    expect(resolveFilesRailResizeCommit(180, 180, 180, 1000, 'docked')).toEqual({
      persistedWidth: null,
      renderedWidth: 180,
    })
  })
})
