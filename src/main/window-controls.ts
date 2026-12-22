// Where the window controls sit in the renderer's title row, whose height is --title-row in
// styles/theme.css and must match.
const TITLE_ROW_HEIGHT = 44
// macOS: the lights' left edge, which --corner-inset starts from, and their height.
const TRAFFIC_LIGHT_X = 20
const TRAFFIC_LIGHTS_HEIGHT = 12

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

/**
 * The page zoom scales the title row but not the traffic lights, so they move to stay centred on
 * it: { x: 20, y: 16 } at 100%. The renderer leaves them their unzoomed width (--traffic-lights).
 */
export function trafficLightPosition(zoom: number): TrafficLightPosition {
  return {
    x: Math.round(TRAFFIC_LIGHT_X * zoom),
    y: Math.round((TITLE_ROW_HEIGHT / 2) * zoom - TRAFFIC_LIGHTS_HEIGHT / 2),
  }
}

/** The title bar overlay's height in window pixels: the title row's, which the zoom scales. */
export function titleBarHeight(zoom: number): number {
  return Math.round(TITLE_ROW_HEIGHT * zoom)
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
