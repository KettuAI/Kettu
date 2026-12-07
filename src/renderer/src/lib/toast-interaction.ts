/**
 * Toast 堆叠容器的用户交互状态：
 * - `hovered`：鼠标指针悬停在 Toast 堆叠上
 * - `focused`：键盘焦点落入 Toast 堆叠内（仅 `:focus-visible`）
 * - `touched`：触屏点击后展开堆叠
 */
export interface ToastInteractionState {
  hovered: boolean
  focused: boolean
  touched: boolean
}

/** 交互状态初始值，全部处于未激活态。 */
export const INITIAL_TOAST_INTERACTION: ToastInteractionState = {
  hovered: false,
  focused: false,
  touched: false,
}

export type ToastInteractionAction =
  | { type: 'hover'; active: boolean; liveCount?: number }
  | { type: 'focus'; active: boolean; liveCount?: number }
  | { type: 'touch'; active: boolean; liveCount?: number }
  | { type: 'clear' }

/**
 * 推进 Toast 堆叠的交互状态：
 * - 当触发 `clear`（所有存活 Toast 已关闭）时，同步清空悬停、焦点与触屏状态，
 *   避免容器切为 `pointer-events: none` 或退场卡片变为 `inert` 后未补发离开事件，
 *   导致后续新弹出的 Toast 卡在暂停态。
 * - 当当前无存活 Toast（`liveCount <= 0`）时，忽略新的激活事件，防止空容器残留交互态。
 * - 状态未变化时返回原引用，避免触发无谓重渲染。
 */
export function reduceToastInteraction(
  state: ToastInteractionState,
  action: ToastInteractionAction,
): ToastInteractionState {
  if (action.type === 'clear') {
    if (!state.hovered && !state.focused && !state.touched) return state
    return INITIAL_TOAST_INTERACTION
  }

  const nextActive = action.active && (action.liveCount ?? 1) > 0
  if (action.type === 'hover') {
    if (state.hovered === nextActive) return state
    return { ...state, hovered: nextActive }
  }
  if (action.type === 'focus') {
    if (state.focused === nextActive) return state
    return { ...state, focused: nextActive }
  }
  if (state.touched === nextActive) return state
  return { ...state, touched: nextActive }
}

/**
 * 根据交互状态、外部 `expand` 配置与页面后台状态，派生堆叠是否展开及倒计时是否暂停。
 */
export function deriveToastFlags(
  state: ToastInteractionState,
  options: { expand: boolean; tabHidden: boolean },
): { expanded: boolean; paused: boolean } {
  const interacting = state.hovered || state.focused || state.touched
  return {
    expanded: options.expand || interacting,
    paused: interacting || options.tabHidden,
  }
}
