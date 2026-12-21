// Where the window controls sit, level with the renderer's chrome: its --top-bar, --sheet-gap and
// --title-bar in globals.css, which these must match.
import {
  ACTIVITY_TRAFFIC_LIGHT_X,
  CLASSIC_TRAFFIC_LIGHT_X,
  DEFAULT_SIDEBAR_STYLE,
  type SidebarStyle,
} from '@shared/sidebar-style'

// macOS: the top bar, inside its sheet's edge below the desk at the window's top edge.
const TOP_BAR_HEIGHT = 52
const SHEET_GAP = 8
const SHEET_EDGE = 1
const TRAFFIC_LIGHTS_HEIGHT = 12
// Windows and Linux: the band of desk across the window's top, where the overlay draws the controls.
const TITLE_BAR_HEIGHT = 40

/**
 * Windows 端 titleBarOverlay 使用全透明底色，使右上角窗口按钮透出下方网页顶栏，
 * 随 View Transition 同步平滑过渡明暗主题（Electron 44 已内置透明图层合成与对比度悬停色）。
 */
export const WIN32_TITLE_BAR_OVERLAY_COLOR = '#00000000'

export interface TitleBarOverlayOptions {
  color: string
  symbolColor: string
  height: number
}

export interface TrafficLightPosition {
  x: number
  y: number
}

export interface TrafficLightWindowLike {
  setWindowButtonPosition(position: TrafficLightPosition | null): void
}

/**
 * The page zoom scales the top bar and the gap above it but not the traffic lights, so they move
 * to stay level with the bar's centre: { x: 20, y: 29 } in Classic mode and { x: 64, y: 29 } in
 * Activity bar mode at 100%. The renderer leaves them their unzoomed width (--traffic-lights).
 */
export function trafficLightPosition(
  zoom: number,
  sidebarStyle: SidebarStyle = DEFAULT_SIDEBAR_STYLE,
): TrafficLightPosition {
  const baseX = sidebarStyle === 'activity' ? ACTIVITY_TRAFFIC_LIGHT_X : CLASSIC_TRAFFIC_LIGHT_X
  return {
    x: Math.round(baseX * zoom),
    y: Math.round((SHEET_GAP + SHEET_EDGE + TOP_BAR_HEIGHT / 2) * zoom - TRAFFIC_LIGHTS_HEIGHT / 2),
  }
}

/** Updates native macOS traffic-light positions across open main windows; no-op on other platforms. */
export function syncTrafficLightPositions(
  windows: Iterable<TrafficLightWindowLike>,
  zoom: number,
  sidebarStyle: SidebarStyle,
  platform: NodeJS.Platform = process.platform,
): TrafficLightPosition | null {
  if (platform !== 'darwin') return null
  const position = trafficLightPosition(zoom, sidebarStyle)
  for (const window of windows) {
    window.setWindowButtonPosition(position)
  }
  return position
}

/** The title bar overlay's height in window pixels: the band's, which the zoom scales. */
export function titleBarHeight(zoom: number): number {
  return Math.round(TITLE_BAR_HEIGHT * zoom)
}

/**
 * 构造非 macOS 平台的 `titleBarOverlay` 配置：
 * - Windows：使用透明底色 `#00000000`，仅同步 `symbolColor` 与高度；
 * - Linux：Electron Linux 帧视图会将叠加底色强转不透明参与混合，保留实色 `background`。
 */
export function buildTitleBarOverlay(params: {
  platform: NodeJS.Platform
  background: string
  symbol: string
  zoom: number
}): TitleBarOverlayOptions {
  return {
    color: params.platform === 'win32' ? WIN32_TITLE_BAR_OVERLAY_COLOR : params.background,
    symbolColor: params.symbol,
    height: titleBarHeight(params.zoom),
  }
}
