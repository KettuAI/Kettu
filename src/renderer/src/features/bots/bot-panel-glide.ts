import {
  clearPaneGlideDom,
  preparePaneGlideDom,
  readTranslateX,
  SIDE_PANEL_GLIDE_MS,
  type PaneGlideDirection,
  type PaneGlideMode,
} from '@renderer/features/shell/side-panel-glide'

export { clearPaneGlideDom, preparePaneGlideDom, readTranslateX, SIDE_PANEL_GLIDE_MS }
export type { PaneGlideDirection, PaneGlideMode }

/** Bot 右侧面板滑移动效的状态快照。 */
export interface BotPanelGlideState {
  /** 当前保持挂载的面板模式；收起动效结束前仍保留原模式以便滑出。 */
  heldMode: PaneGlideMode | null
  /** 当前对应的 Bot ID，切换 Bot 时直接落位不播动效。 */
  botId: string
  /** 是否因设置页、工作记录或外层会话侧边栏占用而处于让位状态。 */
  suppressed: boolean
  /** 当前正在进行的滑移方向；null 表示静止。 */
  glide: PaneGlideDirection | null
}

/** 计算下一次滑移状态所需的实时输入。 */
export interface BotPanelGlideInput {
  botId: string
  /** 当前期望显示的面板模式；null 表示隐藏。 */
  mode: PaneGlideMode | null
  /** 为 true 时表示被设置页、工作记录或外层侧边栏让位，不触发滑移动效。 */
  suppressed: boolean
  reducedMotion: boolean
}

/** 构造与首帧一致的初始静止状态。 */
export function initialBotPanelGlideState(
  botId: string,
  mode: PaneGlideMode | null,
  suppressed = false,
): BotPanelGlideState {
  return {
    heldMode: mode,
    botId,
    suppressed,
    glide: null,
  }
}

/**
 * Bot 右侧面板滑移动效的纯状态迁移函数：
 * 用户主动展开/收起时复用与会话一致的合成层滑移；切换 Bot、跨窄屏断点、
 * 进出设置/工作记录/外层侧边栏让位态或开启减弱动态效果时直接落位；
 * 动效中途再次点击可平滑反向衔接。
 */
export function nextBotPanelGlideState(
  current: BotPanelGlideState,
  input: BotPanelGlideInput,
): BotPanelGlideState {
  const { botId, mode, suppressed, reducedMotion } = input
  // 切换不同 Bot 时立即落位，避免旧 Bot 面板滑出。
  if (botId !== current.botId) {
    return {
      heldMode: mode,
      botId,
      suppressed,
      glide: null,
    }
  }
  // 进入或退出让位态（设置页、工作记录、外层 SidePanelArea）时立即落位，避免双层动效叠加。
  if (suppressed || current.suppressed) {
    if (current.heldMode === mode && current.suppressed === suppressed && current.glide === null) {
      return current
    }
    return {
      heldMode: mode,
      botId,
      suppressed,
      glide: null,
    }
  }
  if (mode !== null) {
    if (current.heldMode === null) {
      return {
        heldMode: mode,
        botId,
        suppressed: false,
        glide: reducedMotion ? null : 'open',
      }
    }
    // 窗口跨越窄屏断点在分栏与覆盖模式间切换时立即落位，避免几何错位。
    if (current.heldMode !== mode) {
      return {
        heldMode: mode,
        botId,
        suppressed: false,
        glide: null,
      }
    }
    if (current.glide === 'close') {
      return {
        heldMode: mode,
        botId,
        suppressed: false,
        glide: reducedMotion ? null : 'open',
      }
    }
    return current
  }
  if (current.heldMode !== null && current.glide !== 'close') {
    if (reducedMotion) {
      return {
        heldMode: null,
        botId,
        suppressed: false,
        glide: null,
      }
    }
    return {
      heldMode: current.heldMode,
      botId,
      suppressed: false,
      glide: 'close',
    }
  }
  return current
}

/** 定时器到期或拖拽分隔条打断时，结束当前滑移并在收起时卸载面板。 */
export function finishBotPanelGlideState(current: BotPanelGlideState): BotPanelGlideState {
  if (!current.glide) return current
  if (current.glide === 'close') {
    return {
      heldMode: null,
      botId: current.botId,
      suppressed: current.suppressed,
      glide: null,
    }
  }
  return {
    heldMode: current.heldMode,
    botId: current.botId,
    suppressed: current.suppressed,
    glide: null,
  }
}
