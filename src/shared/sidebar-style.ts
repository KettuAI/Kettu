/** Available sidebar layout styles in Settings > Appearance > Sidebar. */
export const SIDEBAR_STYLES = ['classic', 'activity'] as const
export type SidebarStyle = (typeof SIDEBAR_STYLES)[number]

/** Classic remains the default for both new and existing users. */
export const DEFAULT_SIDEBAR_STYLE: SidebarStyle = 'classic'

/** Width of the standalone Activity bar column when the explorer panel is collapsed (px). */
export const ACTIVITY_BAR_COLUMN_WIDTH = 52

/** macOS traffic-light horizontal origin (CSS px at 100% zoom) in Classic sidebar mode. */
export const CLASSIC_TRAFFIC_LIGHT_X = 20

/** macOS traffic-light horizontal origin (CSS px at 100% zoom) in Activity bar mode (52 + 12). */
export const ACTIVITY_TRAFFIC_LIGHT_X = 64

/** Unzoomed physical width reserved for macOS traffic lights (pt). */
export const TRAFFIC_LIGHTS_RESERVE = 60

/** Corner controls horizontal start (CSS px) when no traffic lights sit on the left in Activity bar mode. */
export const ACTIVITY_CORNER_NO_LIGHTS_X = 64

/** Horizontal chrome outside the Activity bar explorer panel: 8 + 36 + 8 + 1 + 8 + 8 = 69 px. */
export const ACTIVITY_BAR_CHROME_WIDTH = 69

/** Minimum panel content width in Activity bar mode (px). */
export const ACTIVITY_PANEL_MIN_WIDTH = 220

/** Default total sidebar width in Activity bar mode so panel content matches Classic (~255 px). */
export const ACTIVITY_SIDEBAR_WIDTH_DEFAULT = 324

/** Minimum total sidebar width in Activity bar mode (px). */
export const ACTIVITY_SIDEBAR_WIDTH_MIN = ACTIVITY_BAR_CHROME_WIDTH + ACTIVITY_PANEL_MIN_WIDTH

/** Maximum total sidebar width in Activity bar mode (px). */
export const ACTIVITY_SIDEBAR_WIDTH_MAX = 480

/** Type guard for persisted `appearance.sidebarStyle` values. */
export function isSidebarStyle(value: unknown): value is SidebarStyle {
  return (SIDEBAR_STYLES as readonly unknown[]).includes(value)
}

/** Normalizes a persisted `appearance.sidebarStyle` value, falling back to Classic. */
export function readSidebarStyle(value: unknown): SidebarStyle {
  return value === 'activity' ? 'activity' : DEFAULT_SIDEBAR_STYLE
}

/**
 * Resolves the effective sidebar layout style. The phone layout of the web client always stays on
 * the classic drawer regardless of the user's selected style.
 */
export function resolveEffectiveSidebarStyle(
  style: SidebarStyle,
  options: { isPhoneWeb: boolean },
): SidebarStyle {
  return options.isPhoneWeb ? 'classic' : style
}

/** Clamps a persisted Activity bar sidebar width to its valid bounds. */
export function clampActivitySidebarWidth(saved: unknown): number | undefined {
  if (typeof saved !== 'number' || !Number.isFinite(saved) || saved <= 0) return undefined
  return Math.min(
    ACTIVITY_SIDEBAR_WIDTH_MAX,
    Math.max(ACTIVITY_SIDEBAR_WIDTH_MIN, Math.round(saved)),
  )
}

export interface ActivityCornerGeometry {
  /** Left padding of `.ui-as-corner` from the window edge (CSS px). */
  cornerLeft: number
  /** Horizontal start of the corner controls (toggle, back, forward, pin) in CSS px. */
  controlsStartX: number
  /** Main sheet top-bar left inset (`--corner-inset`) when the panel is collapsed (CSS px). */
  cornerInset: number
}

/**
 * Computes the Activity bar top-left corner geometry in CSS px for both macOS windowed mode
 * (traffic lights at x = 64) and no-lights modes (macOS full screen, Web, Windows/Linux, where
 * the controls start at x = 64 right of the 52 px Activity bar column).
 */
export function computeActivityCornerGeometry(params: {
  hasLights: boolean
  zoom: number
  cornerGap: number
}): ActivityCornerGeometry {
  const safeZoom = Number.isFinite(params.zoom) && params.zoom > 0 ? params.zoom : 1
  const lightsWidth = params.hasLights ? TRAFFIC_LIGHTS_RESERVE / safeZoom : 0
  const effectiveGap = params.hasLights ? params.cornerGap : 0
  const cornerLeft = params.hasLights ? ACTIVITY_TRAFFIC_LIGHT_X : ACTIVITY_CORNER_NO_LIGHTS_X
  const controlsStartX = cornerLeft + lightsWidth + effectiveGap
  const cornerInset = Math.max(0, controlsStartX - ACTIVITY_BAR_COLUMN_WIDTH)
  return { cornerLeft, controlsStartX, cornerInset }
}
