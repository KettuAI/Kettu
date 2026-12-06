/** 侧边栏默认宽度（px）。 */
export const SIDEBAR_WIDTH_DEFAULT = 272

/** 侧边栏最小宽度（px），与 AppShell 默认下限对齐，确保 macOS 顶栏单行自适应不折行。 */
export const SIDEBAR_WIDTH_MIN = 220

/** 侧边栏最大宽度（px）。 */
export const SIDEBAR_WIDTH_MAX = 400

/** macOS 交通灯在 100% 缩放下的固有宽度（px），与 theme.css 的 `--traffic-lights` 保持一致。 */
const TRAFFIC_LIGHTS_BASE_PX = 52

/** 标准单行态除交通灯外所需水平宽度（左缘 20 + 间隔 12 + 开关 28 + 2 + 后退 24 + 前进 24 + 2 + 置顶 24 + 中缝 8 + 右侧操作 58 + 右边距 8）。 */
const NORMAL_OVERHEAD_PX = 210

/** 紧凑单行态除交通灯外所需水平宽度（左缘 20 + 间隔 8 + 开关 26 + 2 + 后退 22 + 前进 22 + 置顶 22 + 中缝 4 + 右侧操作 52 + 右边距 6）。 */
const TIGHT_OVERHEAD_PX = 184

/** Debug 模式额外图标（宽 24 + 左间距 2）占用的水平宽度（px）。 */
const DEBUG_MARKER_PX = 26

/**
 * 侧边栏顶栏单行自适应挡位：
 * - `null`：标准单行，六钮保持常规间距与宽度
 * - `'tight'`：紧凑单行，收紧间距与按钮盒宽，六钮仍完整显示在同一行
 * - `'overflow'`：窄侧栏、Debug 额外图标或低缩放导致物理超限时防撞保护，隐藏前进钮避免重叠
 */
export type SidebarHeadFit = 'tight' | 'overflow' | null

export interface SidebarHeadFitInput {
  /** 当前侧边栏实际渲染宽度（border-box，px）。 */
  width: number
  /** 当前页面缩放倍率（如默认 1.1、1、0.9）。 */
  zoom: number
  /** 是否开启调试模式（顶栏左侧额外显示 Debug 标记按钮）。 */
  debug: boolean
  /** 当前是否需要与左上角交通灯及导航控件共存于同一行（仅 macOS 非标题带且侧栏可见时为 true）。 */
  active: boolean
}

/**
 * 将本地持久化的侧边栏宽度钳位到合法范围；无效或非正值返回 `undefined` 以回退默认宽度。
 */
export function clampSidebarWidth(saved: unknown): number | undefined {
  if (typeof saved !== 'number' || !Number.isFinite(saved) || saved <= 0) return undefined
  return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(saved)))
}

/**
 * 根据侧边栏宽度、页面缩放与 Debug 状态计算 macOS 顶栏的单行紧凑挡位。
 * 在默认 272px 宽度下（含 100%/110% 缩放）六钮保持标准宽松单行，缩窄时先切换紧凑态，
 * 物理超限时自动切换为 overflow 防撞保护，绝不换行或重叠。
 */
export function computeSidebarHeadFit({
  width,
  zoom,
  debug,
  active,
}: SidebarHeadFitInput): SidebarHeadFit {
  if (!active || !Number.isFinite(width) || width <= 0) return null
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1
  const trafficLights = TRAFFIC_LIGHTS_BASE_PX / safeZoom
  const extra = debug ? DEBUG_MARKER_PX : 0
  const wideNeed = NORMAL_OVERHEAD_PX + trafficLights + extra
  if (width >= wideNeed) return null
  const tightNeed = TIGHT_OVERHEAD_PX + trafficLights + extra
  if (width >= tightNeed) return 'tight'
  return 'overflow'
}
