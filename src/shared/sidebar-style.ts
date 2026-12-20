/** Available sidebar layout styles in Settings > Appearance > Sidebar. */
export const SIDEBAR_STYLES = ['classic', 'activity'] as const
export type SidebarStyle = (typeof SIDEBAR_STYLES)[number]

/** Classic remains the default for both new and existing users. */
export const DEFAULT_SIDEBAR_STYLE: SidebarStyle = 'classic'

/** Width of the standalone Activity bar column when the explorer panel is collapsed (px). */
export const ACTIVITY_BAR_COLUMN_WIDTH = 52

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
