import { describe, expect, it } from 'vitest'
import {
  boundsNeedReapply,
  captureWindowState,
  DEFAULT_WINDOW_SIZE,
  matchingWorkArea,
  MIN_WINDOW_SIZE,
  parseWindowState,
  placeWindow,
  type Rect,
} from './window-bounds'

// Typical 3-monitor macOS layout: left (negative x), middle (primary at x=0), right (positive x).
const MIDDLE_PRIMARY: Rect = { x: 0, y: 25, width: 2560, height: 1415 }
const LEFT_SIDE: Rect = { x: -1920, y: 25, width: 1920, height: 1055 }
const RIGHT_SIDE: Rect = { x: 2560, y: 25, width: 1920, height: 1055 }
const THREE_MONITORS: readonly Rect[] = [MIDDLE_PRIMARY, LEFT_SIDE, RIGHT_SIDE]

describe('placeWindow', () => {
  it('restores a window onto its left (negative-x) or right side monitor across restarts', () => {
    const leftSaved = {
      bounds: { x: -1760, y: 120, width: 1400, height: 900 },
      maximized: false,
    }
    expect(
      placeWindow(leftSaved, THREE_MONITORS, MIDDLE_PRIMARY, DEFAULT_WINDOW_SIZE, MIN_WINDOW_SIZE),
    ).toEqual({
      bounds: { x: -1760, y: 120, width: 1400, height: 900 },
      maximized: false,
      fullScreen: false,
    })

    const rightSaved = {
      bounds: { x: 2720, y: 100, width: 1500, height: 920 },
      maximized: true,
    }
    expect(
      placeWindow(rightSaved, THREE_MONITORS, MIDDLE_PRIMARY, DEFAULT_WINDOW_SIZE, MIN_WINDOW_SIZE),
    ).toEqual({
      bounds: { x: 2720, y: 100, width: 1500, height: 920 },
      maximized: true,
      fullScreen: false,
    })
  })

  it('picks the side monitor with the largest window overlap instead of biasing to primary', () => {
    // Mostly on the left monitor (-1280..120), with 120px spilling onto the middle primary monitor.
    const spanning = {
      bounds: { x: -1280, y: 100, width: 1400, height: 1120 },
      maximized: false,
    }
    const placed = placeWindow(
      spanning,
      THREE_MONITORS,
      MIDDLE_PRIMARY,
      DEFAULT_WINDOW_SIZE,
      MIN_WINDOW_SIZE,
    )
    // Clamped to LEFT_SIDE's height (1055), not MIDDLE_PRIMARY's height (1415).
    expect(placed.bounds).toEqual({ x: -1280, y: 100, width: 1400, height: 1055 })
  })

  it('keeps a side monitor when y=0 sits behind a macOS menu bar or notch instead of falling back to primary', () => {
    const notchedLeft: Rect = { x: -1728, y: 37, width: 1728, height: 1080 }
    const placed = placeWindow(
      { bounds: { x: -1600, y: 0, width: 1280, height: 820 }, maximized: false },
      [MIDDLE_PRIMARY, notchedLeft, RIGHT_SIDE],
      MIDDLE_PRIMARY,
      DEFAULT_WINDOW_SIZE,
      MIN_WINDOW_SIZE,
    )
    expect(placed.bounds).toEqual({ x: -1600, y: 37, width: 1280, height: 820 })
  })

  it('centers the window on the current display when its own is disconnected', () => {
    const leftSaved = {
      bounds: { x: -1760, y: 120, width: 1400, height: 900 },
      maximized: false,
    }
    const placed = placeWindow(
      leftSaved,
      [MIDDLE_PRIMARY],
      MIDDLE_PRIMARY,
      DEFAULT_WINDOW_SIZE,
      MIN_WINDOW_SIZE,
    )
    expect(placed).toEqual({
      bounds: { x: 580, y: 283, width: 1400, height: 900 },
      maximized: false,
      fullScreen: false,
    })

    // The user is at the smaller right monitor: the window fits it whole, and stays maximized.
    const small: Rect = { x: 2560, y: 0, width: 1200, height: 800 }
    expect(
      placeWindow(
        { ...leftSaved, maximized: true },
        [MIDDLE_PRIMARY, small],
        MIDDLE_PRIMARY,
        DEFAULT_WINDOW_SIZE,
        MIN_WINDOW_SIZE,
        small,
      ),
    ).toEqual({ bounds: small, maximized: true, fullScreen: false })
  })

  it.each([
    ['left', { x: -1600, y: 40, width: 2000, height: 750 }, { x: 0, y: 40 }],
    ['lower', { x: 40, y: 790, width: 1200, height: 1000 }, { x: 40, y: 25 }],
  ])(
    'moves a shrunk window fully onto the remaining display after the %s one is disconnected',
    (_side, bounds, position) => {
      const primary: Rect = { x: 0, y: 25, width: 1280, height: 800 }
      const placed = placeWindow(
        { bounds, maximized: false },
        [primary],
        primary,
        DEFAULT_WINDOW_SIZE,
        MIN_WINDOW_SIZE,
      )
      expect(placed.bounds).toEqual({
        ...position,
        width: Math.min(bounds.width, primary.width),
        height: Math.min(bounds.height, primary.height),
      })
      const rect = placed.bounds as Rect
      expect(matchingWorkArea(rect, [primary])).toBe(primary)
      expect(rect.x + rect.width).toBeLessThanOrEqual(primary.x + primary.width)
      expect(rect.y + rect.height).toBeLessThanOrEqual(primary.y + primary.height)
    },
  )
})

describe('captureWindowState', () => {
  it('ignores stale primary-monitor getNormalBounds on macOS when zoomed/maximized on a side monitor', () => {
    // Electron's NativeWindowMac keeps original_frame_ centered on the primary middle monitor even
    // after the user drags the window to the left monitor and maximizes/fills it there.
    const stalePrimaryOriginal: Rect = { x: 640, y: 300, width: 1280, height: 820 }
    const lastNormalOnLeft: Rect = { x: -1760, y: 120, width: 1320, height: 860 }
    const zoomedOnLeft: Rect = { ...LEFT_SIDE }

    const captured = captureWindowState({
      currentBounds: zoomedOnLeft,
      normalBounds: stalePrimaryOriginal,
      lastNormalBounds: lastNormalOnLeft,
      maximized: true,
      workAreas: THREE_MONITORS,
      platform: 'darwin',
    })
    expect(captured.state).toEqual({ bounds: lastNormalOnLeft, maximized: true, fullScreen: false })
    expect(matchingWorkArea(captured.state.bounds, THREE_MONITORS)).toBe(LEFT_SIDE)
  })

  it('re-anchors normal bounds onto the active side monitor when a maximized window moves across displays', () => {
    const normalOnMiddle: Rect = { x: 640, y: 300, width: 1280, height: 820 }
    const zoomedOnRight: Rect = { ...RIGHT_SIDE }

    const captured = captureWindowState({
      currentBounds: zoomedOnRight,
      normalBounds: normalOnMiddle,
      lastNormalBounds: normalOnMiddle,
      maximized: true,
      workAreas: THREE_MONITORS,
      platform: 'darwin',
    })
    expect(captured.state.maximized).toBe(true)
    expect(matchingWorkArea(captured.state.bounds, THREE_MONITORS)).toBe(RIGHT_SIDE)
    expect(captured.state.bounds.width).toBe(1280)
    expect(captured.state.bounds.height).toBe(820)
    expect(captured.state.bounds.x).toBeGreaterThanOrEqual(RIGHT_SIDE.x)
    expect(captured.state.bounds.x + captured.state.bounds.width).toBeLessThanOrEqual(
      RIGHT_SIDE.x + RIGHT_SIDE.width,
    )
  })

  it('records live unmaximized bounds directly on a negative-x side monitor', () => {
    const moved: Rect = { x: -1700.4, y: 110.6, width: 1280, height: 820 }
    const captured = captureWindowState({
      currentBounds: moved,
      normalBounds: { x: 640, y: 300, width: 1280, height: 820 },
      lastNormalBounds: null,
      maximized: false,
      workAreas: THREE_MONITORS,
      platform: 'darwin',
    })
    expect(captured.state).toEqual({
      bounds: { x: -1700, y: 111, width: 1280, height: 820 },
      maximized: false,
      fullScreen: false,
    })
    expect(captured.nextLastNormalBounds).toEqual(captured.state.bounds)
  })
})

describe('boundsNeedReapply and parseWindowState', () => {
  it('detects when macOS opens the window on the middle monitor instead of the saved side monitor', () => {
    const expected = { x: -1760, y: 120, width: 1280, height: 820 }
    const landedOnMiddle: Rect = { x: 640, y: 300, width: 1280, height: 820 }
    const landedOnTarget: Rect = { x: -1760, y: 121, width: 1280, height: 820 }

    expect(boundsNeedReapply(landedOnMiddle, expected, THREE_MONITORS)).toBe(true)
    expect(boundsNeedReapply(landedOnTarget, expected, THREE_MONITORS)).toBe(false)
    expect(boundsNeedReapply(landedOnMiddle, { width: 1280, height: 820 }, THREE_MONITORS)).toBe(
      false,
    )
  })

  it('parses negative and finite fractional bounds while rejecting malformed state', () => {
    expect(
      parseWindowState({
        version: 1,
        bounds: { x: -1760.4, y: 119.6, width: 1280, height: 820 },
        maximized: false,
      }),
    ).toEqual({
      bounds: { x: -1760, y: 120, width: 1280, height: 820 },
      maximized: false,
      fullScreen: false,
    })
    expect(
      parseWindowState({
        version: 1,
        bounds: { x: Number.NaN, y: 100, width: 1280, height: 820 },
        maximized: false,
      }),
    ).toBeNull()
    expect(
      parseWindowState({
        version: 1,
        bounds: { x: -100, y: 100, width: 0, height: 820 },
        maximized: false,
      }),
    ).toBeNull()
  })

  it('persists and restores fullScreen state while keeping normal bounds and reading legacy files', () => {
    // Legacy v1 window-state.json without fullScreen still loads with fullScreen: false.
    expect(
      parseWindowState({
        version: 1,
        bounds: { x: 100, y: 120, width: 1280, height: 820 },
        maximized: false,
      }),
    ).toEqual({
      bounds: { x: 100, y: 120, width: 1280, height: 820 },
      maximized: false,
      fullScreen: false,
    })
    expect(
      parseWindowState({
        version: 1,
        bounds: { x: 100, y: 120, width: 1280, height: 820 },
        maximized: false,
        fullScreen: true,
      }),
    ).toEqual({
      bounds: { x: 100, y: 120, width: 1280, height: 820 },
      maximized: false,
      fullScreen: true,
    })
    expect(
      parseWindowState({
        version: 1,
        bounds: { x: 100, y: 120, width: 1280, height: 820 },
        maximized: false,
        fullScreen: 'yes',
      }),
    ).toBeNull()

    // Capturing while fullScreen keeps the remembered normal bounds instead of display bounds.
    const lastNormal: Rect = { x: -1760, y: 120, width: 1320, height: 860 }
    const capturedFullScreen = captureWindowState({
      currentBounds: { x: -1920, y: 0, width: 1920, height: 1080 },
      normalBounds: { x: 640, y: 300, width: 1280, height: 820 },
      lastNormalBounds: lastNormal,
      maximized: false,
      fullScreen: true,
      workAreas: THREE_MONITORS,
      platform: 'darwin',
    })
    expect(capturedFullScreen.state).toEqual({
      bounds: lastNormal,
      maximized: false,
      fullScreen: true,
    })
    expect(capturedFullScreen.nextLastNormalBounds).toEqual(lastNormal)

    // Restoring placement preserves fullScreen.
    expect(
      placeWindow(
        capturedFullScreen.state,
        THREE_MONITORS,
        MIDDLE_PRIMARY,
        DEFAULT_WINDOW_SIZE,
        MIN_WINDOW_SIZE,
      ),
    ).toEqual({
      bounds: lastNormal,
      maximized: false,
      fullScreen: true,
    })

    // Leaving fullScreen restores normal bounds with fullScreen: false.
    const capturedNormal = captureWindowState({
      currentBounds: lastNormal,
      normalBounds: lastNormal,
      lastNormalBounds: lastNormal,
      maximized: false,
      fullScreen: false,
      workAreas: THREE_MONITORS,
      platform: 'darwin',
    })
    expect(capturedNormal.state).toEqual({
      bounds: lastNormal,
      maximized: false,
      fullScreen: false,
    })
  })
})
