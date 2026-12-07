/** 侧边栏默认宽度（px）。 */
export const SIDEBAR_WIDTH_DEFAULT = 272

/** 侧边栏最小宽度（px），与 AppShell 默认下限对齐，确保 macOS 顶栏单行自适应不折行。 */
export const SIDEBAR_WIDTH_MIN = 220

/** 侧边栏最大宽度（px）。 */
export const SIDEBAR_WIDTH_MAX = 400

/** macOS 交通灯在 100% 缩放下的物理占位宽度（px，兼容 macOS 26+ 60pt 交通灯），与 theme.css 的 `--traffic-lights` 保持一致。 */
const TRAFFIC_LIGHTS_BASE_PX = 60

/** macOS 桌面端交通灯与左上角控件组之间的呼吸间距（px），与 theme.css 的 `--corner-gap` 保持一致。 */
const CORNER_GAP_PX = 14

/**
 * 标准单行态除交通灯外所需水平宽度（px）：
 * 左侧固定控件（左缘 20 + 间隔 14 + 开关 28 + 2 + 后退 24 + 前进 24 + 2 + 置顶 24 = 138）
 * + 安全中缝 6 + 右侧标准操作区（搜索 28 + 2 + 活动 28 = 58）+ 侧栏右边距 8 = 210。
 * 左上角 `.ui-as-corner` 始终保持标准尺寸与边距不变，避免收起/悬停浮出/展开时发生横向跳动。
 */
const NORMAL_OVERHEAD_PX = 210

/**
 * 紧凑单行态除交通灯外所需水平宽度（px）：
 * 左侧固定控件保持 138 不变 + 安全中缝 4 + 右侧紧凑操作区（搜索 24 + 活动 24 = 48）+ 等效右边距 6 = 196。
 */
const TIGHT_OVERHEAD_PX = 196

/** Debug 模式额外图标（宽 24 + 左间距 2）占用的水平宽度（px）。 */
const DEBUG_MARKER_PX = 26

/**
 * 侧边栏顶栏右侧操作区自适应挡位（仅作用于 `.ui-as-side`，绝不改动 `.ui-as-corner`）：
 * - `null`：标准单行，右侧操作按钮保持 28px 常规宽度与 2px 间距
 * - `'tight'`：紧凑单行，仅将右侧搜索/活动按钮收紧为与置顶钮一致的 24px 宽度，六钮保持单行不碰左上角
 * - `'overflow'`：窄侧栏、Debug 额外图标或低缩放导致单行物理超限时，将右侧操作钮下移至顶栏下方独立一行，不重叠也不隐藏任何按钮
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
  /** 是否处于 macOS 原生全屏态（系统隐藏交通灯，左侧红绿灯占位与间隔同时归零）。 */
  fullScreen?: boolean
}

/**
 * 将本地持久化的侧边栏宽度钳位到合法范围；无效或非正值返回 `undefined` 以回退默认宽度。
 */
export function clampSidebarWidth(saved: unknown): number | undefined {
  if (typeof saved !== 'number' || !Number.isFinite(saved) || saved <= 0) return undefined
  return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(saved)))
}

/**
 * 根据侧边栏宽度、页面缩放、Debug 与原生全屏状态计算 macOS 顶栏的单行紧凑挡位。
 * 在默认 272px 宽度下（含 100%/110% 缩放）六钮保持标准宽松单行，缩窄时先切换紧凑态，
 * 物理超限时自动切换为 overflow 防撞保护，绝不换行或重叠。
 */
export function computeSidebarHeadFit({
  width,
  zoom,
  debug,
  active,
  fullScreen = false,
}: SidebarHeadFitInput): SidebarHeadFit {
  if (!active || !Number.isFinite(width) || width <= 0) return null
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1
  const trafficLights = fullScreen ? 0 : TRAFFIC_LIGHTS_BASE_PX / safeZoom
  const gapSavings = fullScreen ? CORNER_GAP_PX : 0
  const extra = debug ? DEBUG_MARKER_PX : 0
  const wideNeed = NORMAL_OVERHEAD_PX - gapSavings + trafficLights + extra
  if (width >= wideNeed) return null
  const tightNeed = TIGHT_OVERHEAD_PX - gapSavings + trafficLights + extra
  if (width >= tightNeed) return 'tight'
  return 'overflow'
}
