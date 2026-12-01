import { describe, expect, it } from 'vitest'
import {
  DEFAULT_WINDOW_SIZE,
  MIN_WINDOW_SIZE,
  parseWindowState,
  placeWindow,
  type Rect,
} from './window-bounds'

const LAPTOP_DISPLAY: Rect = { x: 0, y: 25, width: 1440, height: 875 }
const PORTRAIT_DISPLAY: Rect = { x: 1440, y: 0, width: 720, height: 1280 }

describe('main window size constants', () => {
  it('allows narrowing desktop windows down to 640px wide', () => {
    expect(MIN_WINDOW_SIZE).toEqual({ width: 640, height: 600 })
    expect(DEFAULT_WINDOW_SIZE).toEqual({ width: 1280, height: 820 })
  })
})

describe('parseWindowState', () => {
  it('parses a valid saved narrow window state', () => {
    expect(
      parseWindowState({
        version: 1,
        bounds: { x: 0, y: 25, width: 640, height: 720 },
        maximized: false,
      }),
    ).toEqual({
      bounds: { x: 0, y: 25, width: 640, height: 720 },
      maximized: false,
    })
  })

  it('rejects malformed or non-positive window states', () => {
    expect(parseWindowState(null)).toBeNull()
    expect(
      parseWindowState({
        version: 2,
        bounds: { x: 0, y: 0, width: 640, height: 600 },
        maximized: false,
      }),
    ).toBeNull()
    expect(
      parseWindowState({
        version: 1,
        bounds: { x: 0, y: 0, width: 0, height: 600 },
        maximized: false,
      }),
    ).toBeNull()
    expect(
      parseWindowState({
        version: 1,
        bounds: { x: 0, y: 0, width: 640.5, height: 600 },
        maximized: false,
      }),
    ).toBeNull()
  })
})

describe('placeWindow', () => {
  it('restores saved narrow desktop windows between 640px and 959px without expanding to 960px', () => {
    for (const width of [640, 720, 759, 760, 840, 959]) {
      const placed = placeWindow(
        { bounds: { x: 20, y: 40, width, height: 760 }, maximized: false },
        [LAPTOP_DISPLAY],
        LAPTOP_DISPLAY,
        DEFAULT_WINDOW_SIZE,
        MIN_WINDOW_SIZE,
      )
      expect(placed).toEqual({
        bounds: { x: 20, y: 40, width, height: 760 },
        maximized: false,
      })
    }
  })

  it('clamps saved dimensions below MIN_WINDOW_SIZE up to 640x600', () => {
    const placed = placeWindow(
      { bounds: { x: 10, y: 30, width: 480, height: 420 }, maximized: false },
      [LAPTOP_DISPLAY],
      LAPTOP_DISPLAY,
      DEFAULT_WINDOW_SIZE,
      MIN_WINDOW_SIZE,
    )
    expect(placed).toEqual({
      bounds: { x: 10, y: 30, width: 640, height: 600 },
      maximized: false,
    })
  })

  it('fits default and oversized windows inside a 720px portrait display without clipping', () => {
    const firstLaunch = placeWindow(
      null,
      [PORTRAIT_DISPLAY],
      PORTRAIT_DISPLAY,
      DEFAULT_WINDOW_SIZE,
      MIN_WINDOW_SIZE,
    )
    expect(firstLaunch).toEqual({
      bounds: { width: 720, height: 820 },
      maximized: false,
    })

    const restoredOnPortrait = placeWindow(
      { bounds: { x: 1440, y: 20, width: 1200, height: 900 }, maximized: false },
      [LAPTOP_DISPLAY, PORTRAIT_DISPLAY],
      LAPTOP_DISPLAY,
      DEFAULT_WINDOW_SIZE,
      MIN_WINDOW_SIZE,
    )
    expect(restoredOnPortrait).toEqual({
      bounds: { x: 1440, y: 20, width: 720, height: 900 },
      maximized: false,
    })
  })

  it('drops off-screen coordinates after unplugging a monitor while keeping a saved 680px width', () => {
    const placed = placeWindow(
      { bounds: { x: 2400, y: 100, width: 680, height: 780 }, maximized: true },
      [LAPTOP_DISPLAY],
      LAPTOP_DISPLAY,
      DEFAULT_WINDOW_SIZE,
      MIN_WINDOW_SIZE,
    )
    expect(placed).toEqual({
      bounds: { width: 680, height: 780 },
      maximized: true,
    })
  })
})
