/** TopBar 非 `compactBar`、非 `cornered` 态下的基准左内边距（`pl-5` = 20px）。 */
export const TOP_BAR_BASE_PAD_LEFT = 20

/** TopBar 非 `compactBar` 态下的基准右内边距（`pr-3` = 12px）。 */
export const TOP_BAR_BASE_PAD_RIGHT = 12

/** TopBar 非 `compactBar` 态下各功能区之间的基准 flex 间距（`gap-2.5` = 10px）。 */
export const TOP_BAR_CHROME_GAP = 10

/** 右侧单个快捷工具按钮的占位宽度（px）及为标题预留的最小宽度（px）。 */
export const TOP_BAR_TOOL_SLOT = 30
export const TOP_BAR_TOOL_RESERVE = 150

/** 供外层容器测宽与单测桩共用的轻量元素接口。 */
export interface TopBarContainerLike {
  clientWidth: number
}

export interface TopBarChildLike {
  offsetWidth: number
}

export interface TopBarElementLike extends TopBarContainerLike {
  parentElement: TopBarContainerLike | null
  querySelector(selector: string): TopBarChildLike | null
}

/** `ResizeObserver` 观察目标的最小接口，便于无 DOM 单元测试校验监听策略。 */
export interface TopBarResizeObserverLike {
  observe(target: Element, options?: ResizeObserverOptions): void
}

/** TopBar 外层容器测量快照，完全不受 `compactBar` 动态内边距变化影响。 */
export interface TopBarOuterMetrics {
  /** TopBar 外层容器（优先 `parentElement`，无父级时回退 `bar`）的像素宽度。 */
  outerWidth: number
  /** 是否存在左上角避让占位区（`[data-corner-space]`），决定左内边距是否取 `--corner-inset`。 */
  cornered: boolean
  /** 左上角控件区占位宽度（px）。 */
  cornerSpace: number
  /** 不受 `compactBar` 影响的基准左内边距（px）。 */
  padLeft: number
  /** 不受 `compactBar` 影响的基准右内边距（px）。 */
  padRight: number
  /** 右侧工具区 `.kp-bar-tools` 的像素宽度（px）。 */
  toolsWidth: number
}

function defaultReadPaddingLeft(bar: TopBarElementLike): number {
  if (typeof getComputedStyle !== 'function') return 0
  return Number.parseFloat(getComputedStyle(bar as unknown as Element).paddingLeft) || 0
}

/**
 * 返回用于测宽的 TopBar 外层容器（优先取 `bar.parentElement`），
 * 避免读取或监听 `<header>` 自身的 `content-box` 导致 `compactBar` 内边距切换反向触发重算。
 */
export function getTopBarOuterContainer(bar: TopBarElementLike): TopBarContainerLike {
  return bar.parentElement ?? bar
}

/**
 * 监听 TopBar 外层容器尺寸变化：有父容器时直接观察父容器，回退到 `<header>` 时显式使用
 * `border-box`，确保 `<header>` 自身 `padding` 变化绝不会唤醒 `ResizeObserver`。
 */
export function observeTopBarOuterContainer(
  observer: TopBarResizeObserverLike,
  bar: HTMLElement,
): void {
  if (bar.parentElement) {
    observer.observe(bar.parentElement)
    return
  }
  observer.observe(bar, { box: 'border-box' })
}

/**
 * 采集 TopBar 外层容器宽度及不受 `compactBar` 内边距影响的基准 chrome 尺寸。
 * - `cornered` 态下 `TopBar` 的左内边距恒为 `var(--corner-inset)`，读取其计算值；
 * - 非 `cornered` 态下固定扣除基准 `pl-5`（20px），右内边距始终固定扣除基准 `pr-3`（12px）。
 */
export function measureTopBarOuterMetrics(
  bar: TopBarElementLike,
  readPaddingLeft: (element: TopBarElementLike) => number = defaultReadPaddingLeft,
): TopBarOuterMetrics {
  const outerWidth = getTopBarOuterContainer(bar).clientWidth
  const cornerEl = bar.querySelector('[data-corner-space]')
  const cornered = cornerEl !== null
  const cornerSpace = cornerEl?.offsetWidth ?? 0
  const rawCornerInset = cornered ? readPaddingLeft(bar) : TOP_BAR_BASE_PAD_LEFT
  const padLeft =
    cornered && Number.isFinite(rawCornerInset) && rawCornerInset >= 0
      ? rawCornerInset
      : TOP_BAR_BASE_PAD_LEFT
  const toolsWidth = bar.querySelector('.kp-bar-tools')?.offsetWidth ?? 0
  return {
    outerWidth: Number.isFinite(outerWidth) && outerWidth > 0 ? outerWidth : 0,
    cornered,
    cornerSpace: Number.isFinite(cornerSpace) && cornerSpace > 0 ? cornerSpace : 0,
    padLeft,
    padRight: TOP_BAR_BASE_PAD_RIGHT,
    toolsWidth: Number.isFinite(toolsWidth) && toolsWidth > 0 ? toolsWidth : 0,
  }
}

/**
 * 基于 TopBar 外层容器基准尺寸计算右侧工具栏可容纳的快捷按钮槽位数。
 * 因为不依赖 `compactBar` 的动态内边距，切换紧凑模式时不会反向增减右侧按钮。
 */
export function computeTopBarToolSlots(
  metrics: Pick<TopBarOuterMetrics, 'outerWidth' | 'padLeft' | 'padRight' | 'cornerSpace'>,
  fixedSlots: number,
  toolSlot = TOP_BAR_TOOL_SLOT,
  barReserve = TOP_BAR_TOOL_RESERVE,
): number {
  const room =
    metrics.outerWidth - metrics.padLeft - metrics.padRight - metrics.cornerSpace - barReserve
  return Math.max(0, Math.floor(room / toolSlot) - fixedSlots)
}
