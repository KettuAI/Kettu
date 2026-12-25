// Pure placement and capture rules for the main window from window-state.json and active displays.

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface SavedWindowState {
  bounds: Rect
  maximized: boolean
  fullScreen?: boolean
}

export interface WindowPlacement {
  bounds: { x?: number; y?: number; width: number; height: number }
  maximized: boolean
  fullScreen: boolean
}

export interface Size {
  width: number
  height: number
}

export interface CaptureWindowStateInput {
  currentBounds: Rect
  normalBounds: Rect
  lastNormalBounds: Rect | null
  maximized: boolean
  fullScreen?: boolean
  workAreas: readonly Rect[]
  platform: NodeJS.Platform
  min?: Size
}

export interface CaptureWindowStateResult {
  state: SavedWindowState
  nextLastNormalBounds: Rect
}

export const DEFAULT_WINDOW_SIZE: Size = { width: 1280, height: 820 }
export const MIN_WINDOW_SIZE: Size = { width: 640, height: 600 }

// How much of the title bar strip must stay on a display for a saved position to be reused.
const VISIBLE_STRIP = { width: 100, height: 20, depth: 40 }
const POSITION_DRIFT_TOLERANCE = 2

function overlap(a: Rect, b: Rect): Size {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
  return { width: Math.max(0, width), height: Math.max(0, height) }
}

function overlapArea(a: Rect, b: Rect): number {
  const size = overlap(a, b)
  return size.width * size.height
}

function clampSize(size: Size, area: Rect, min: Size): Size {
  return {
    width: Math.max(min.width, Math.min(size.width, area.width)),
    height: Math.max(min.height, Math.min(size.height, area.height)),
  }
}

function centerIn(area: Rect, size: Size, min: Size): Rect {
  const { width, height } = clampSize(size, area, min)
  return {
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + (area.height - height) / 2),
    width,
    height,
  }
}

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(value, high))
}

function isValidRect(rect: Rect | null | undefined): rect is Rect {
  return (
    rect !== null &&
    rect !== undefined &&
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 0 &&
    rect.height > 0
  )
}

export function roundRect(rect: Rect): Rect {
  return {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  }
}

/**
 * The display work area that contains the largest portion of `rect`, or null when `rect` does not
 * intersect any connected display. Works symmetrically across positive and negative coordinates.
 */
export function matchingWorkArea(rect: Rect, workAreas: readonly Rect[]): Rect | null {
  let best: Rect | null = null
  let bestArea = 0
  for (const area of workAreas) {
    const areaOverlap = overlapArea(rect, area)
    if (areaOverlap > bestArea) {
      bestArea = areaOverlap
      best = area
    }
  }
  return best
}

/**
 * The saved bounds shrunk to fit `home`, moved fully inside it. A window that still spans onto
 * another connected display keeps its position as long as both ends of its title bar are visible.
 */
function fitInto(home: Rect, bounds: Rect, workAreas: readonly Rect[], min: Size): Rect {
  const size = clampSize(bounds, home, min)
  const kept: Rect = { x: bounds.x, y: Math.max(home.y, bounds.y), ...size }
  const spans = workAreas.some((area) => area !== home && overlapArea(kept, area) > 0)
  const titleBarVisible = [kept.x, kept.x + kept.width - 1].every((x) => {
    const end: Rect = { x, y: kept.y, width: 1, height: VISIBLE_STRIP.depth }
    return workAreas.some((area) => {
      const visible = overlap(end, area)
      return visible.width > 0 && visible.height >= VISIBLE_STRIP.height
    })
  })
  if (spans && titleBarVisible) return kept
  return {
    x: clamp(bounds.x, home.x, Math.max(home.x, home.x + home.width - size.width)),
    y: clamp(bounds.y, home.y, Math.max(home.y, home.y + home.height - size.height)),
    ...size,
  }
}

/**
 * Where to open the window. A saved position is kept on the display with the largest visible
 * overlap so multi-monitor setups (including negative-x side monitors and menu bar/notch offsets)
 * restore onto their previous display, while a window from a disconnected monitor opens in the
 * middle of `current`, the display the user is at.
 */
export function placeWindow(
  saved: SavedWindowState | null,
  workAreas: readonly Rect[],
  primary: Rect,
  defaults: Size,
  min: Size,
  current: Rect = primary,
): WindowPlacement {
  if (!saved) {
    return { bounds: clampSize(defaults, primary, min), maximized: false, fullScreen: false }
  }
  const { bounds } = saved
  const fullScreen = saved.fullScreen === true
  const strip: Rect = { x: bounds.x, y: bounds.y, width: bounds.width, height: VISIBLE_STRIP.depth }
  const minVisibleWidth = Math.min(VISIBLE_STRIP.width, bounds.width)

  let home: Rect | null = null
  let bestBodyArea = -1
  let bestStripArea = -1
  for (const area of workAreas) {
    const visible = overlap(strip, area)
    if (visible.width < minVisibleWidth || visible.height < VISIBLE_STRIP.height) continue
    const bodyArea = overlapArea(bounds, area)
    const stripArea = visible.width * visible.height
    if (bodyArea > bestBodyArea || (bodyArea === bestBodyArea && stripArea > bestStripArea)) {
      home = area
      bestBodyArea = bodyArea
      bestStripArea = stripArea
    }
  }

  if (home) {
    return { bounds: fitInto(home, bounds, workAreas, min), maximized: saved.maximized, fullScreen }
  }

  // Fallback for windows whose body sits on a still-connected monitor while the top edge drifted
  // slightly above the menu bar or notch (for example y: 0 when workArea.y is 25-38px on macOS).
  const matched = matchingWorkArea(bounds, workAreas)
  if (matched) {
    const bodyVisible = overlap(bounds, matched)
    if (
      bodyVisible.width >= minVisibleWidth &&
      bodyVisible.height >= Math.min(VISIBLE_STRIP.depth, bounds.height)
    ) {
      return {
        bounds: fitInto(matched, bounds, workAreas, min),
        maximized: saved.maximized,
        fullScreen,
      }
    }
  }

  return { bounds: centerIn(current, bounds, min), maximized: saved.maximized, fullScreen }
}

/**
 * Resolves the state to persist in window-state.json when a window moves, resizes, maximizes,
 * enters or leaves full screen, or closes. On macOS Electron's `getNormalBounds()` keeps the
 * constructor's initial frame on the primary display across user drags and zooms; preferring the
 * last observed normal bounds and re-anchoring to the window's active monitor when maximized or
 * full screen prevents reverting to the primary monitor or losing the normal window frame.
 */
export function captureWindowState({
  currentBounds,
  normalBounds,
  lastNormalBounds,
  maximized,
  fullScreen = false,
  workAreas,
  platform,
  min = MIN_WINDOW_SIZE,
}: CaptureWindowStateInput): CaptureWindowStateResult {
  const current = roundRect(currentBounds)
  if (!maximized && !fullScreen) {
    return {
      state: { bounds: current, maximized: false, fullScreen: false },
      nextLastNormalBounds: current,
    }
  }

  const preferred =
    platform === 'darwin'
      ? isValidRect(lastNormalBounds)
        ? lastNormalBounds
        : normalBounds
      : isValidRect(normalBounds)
        ? normalBounds
        : lastNormalBounds
  const candidate = isValidRect(preferred) ? roundRect(preferred) : current
  const currentHome = matchingWorkArea(current, workAreas)
  const resolvedMaximized = fullScreen ? false : maximized
  if (!currentHome || matchingWorkArea(candidate, workAreas) === currentHome) {
    return {
      state: { bounds: candidate, maximized: resolvedMaximized, fullScreen },
      nextLastNormalBounds: candidate,
    }
  }

  // The remembered normal bounds live on a different display than the maximized or full-screen
  // window: re-anchor the restored size inside the active display so relaunching stays on it.
  const anchored = centerIn(currentHome, candidate, min)
  return {
    state: { bounds: anchored, maximized: resolvedMaximized, fullScreen },
    nextLastNormalBounds: anchored,
  }
}

/**
 * Whether `actual` drifted onto a different display or position than `expected`, indicating
 * `setBounds` should be re-applied during initial window restoration.
 */
export function boundsNeedReapply(
  actual: Rect,
  expected: WindowPlacement['bounds'],
  workAreas: readonly Rect[],
): boolean {
  if (expected.x === undefined || expected.y === undefined) return false
  const target: Rect = {
    x: expected.x,
    y: expected.y,
    width: expected.width,
    height: expected.height,
  }
  const expectedHome = matchingWorkArea(target, workAreas)
  const actualHome = matchingWorkArea(actual, workAreas)
  if (expectedHome !== null && actualHome !== expectedHome) return true
  return (
    Math.abs(actual.x - target.x) > POSITION_DRIFT_TOLERANCE ||
    Math.abs(actual.y - target.y) > POSITION_DRIFT_TOLERANCE
  )
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/** Reads a parsed window-state.json, or null when it does not hold a usable state. */
export function parseWindowState(raw: unknown): SavedWindowState | null {
  if (typeof raw !== 'object' || raw === null) return null
  const { version, bounds, maximized, fullScreen } = raw as Record<string, unknown>
  if (version !== 1 || typeof bounds !== 'object' || bounds === null) return null
  const { x, y, width, height } = bounds as Record<string, unknown>
  if (
    !isFiniteNumber(x) ||
    !isFiniteNumber(y) ||
    !isFiniteNumber(width) ||
    !isFiniteNumber(height)
  ) {
    return null
  }
  const rounded = roundRect({ x, y, width, height })
  if (
    rounded.width <= 0 ||
    rounded.height <= 0 ||
    typeof maximized !== 'boolean' ||
    (fullScreen !== undefined && typeof fullScreen !== 'boolean')
  ) {
    return null
  }
  return { bounds: rounded, maximized, fullScreen: fullScreen ?? false }
}
