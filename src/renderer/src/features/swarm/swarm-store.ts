import { create } from 'zustand'
import type { SwarmSubTab } from './swarm-model'

/** Swarm 面板的非持久化界面状态（子视图切换、帖子跳转高亮、首次自动露出防重）。 */
interface SwarmUiState {
  /** 每个 Swarm 当前选中的子视图（动态流 / 成员 / 协作图）。 */
  activeTabBySwarm: Record<string, SwarmSubTab>
  /** 每个 Swarm 在动态流中选中的帖子序号（供宽屏双栏详情使用）。 */
  selectedSeqBySwarm: Record<string, number>
  /** 一次性定位跳转请求，消费后滚动到对应 `#seq` 并闪烁高亮。 */
  jumpRequest: { swarmId: string; seq: number; nonce: number } | null
  /** 已自动露出过 Swarm 标签的会话集合，避免重复打扰。 */
  autoRevealed: Record<string, true>
  /** 用户手动关闭过 Swarm 标签的会话集合，避免关闭后再次强制弹出。 */
  dismissedAutoOpen: Record<string, true>
}

let jumpNonce = 0

export const useSwarmUiStore = create<SwarmUiState>()(() => ({
  activeTabBySwarm: {},
  selectedSeqBySwarm: {},
  jumpRequest: null,
  autoRevealed: {},
  dismissedAutoOpen: {},
}))

/** 切换指定 Swarm 面板的子视图。 */
export function setSwarmSubTab(swarmId: string, tab: SwarmSubTab): void {
  useSwarmUiStore.setState((s) =>
    s.activeTabBySwarm[swarmId] === tab
      ? s
      : { activeTabBySwarm: { ...s.activeTabBySwarm, [swarmId]: tab } },
  )
}

/** 更新指定 Swarm 动态流中当前选中的帖子序号。 */
export function setSwarmSelectedSeq(swarmId: string, seq: number): void {
  useSwarmUiStore.setState((s) =>
    s.selectedSeqBySwarm[swarmId] === seq
      ? s
      : { selectedSeqBySwarm: { ...s.selectedSeqBySwarm, [swarmId]: seq } },
  )
}

/** 请求跳转到动态流中的指定 `#seq` 帖子并触发闪烁高亮。 */
export function requestSwarmPostJump(swarmId: string, seq: number): void {
  useSwarmUiStore.setState((s) => ({
    activeTabBySwarm: { ...s.activeTabBySwarm, [swarmId]: 'board' },
    selectedSeqBySwarm: { ...s.selectedSeqBySwarm, [swarmId]: seq },
    jumpRequest: { swarmId, seq, nonce: ++jumpNonce },
  }))
}

/** 标记指定会话已完成 Swarm 标签首次自动露出。 */
export function markSwarmAutoRevealed(sessionId: string): void {
  useSwarmUiStore.setState((s) =>
    s.autoRevealed[sessionId] ? s : { autoRevealed: { ...s.autoRevealed, [sessionId]: true } },
  )
}

/** 标记用户手动关闭了指定会话的 Swarm 面板，防止再次自动弹出。 */
export function markSwarmAutoOpenDismissed(sessionId: string): void {
  useSwarmUiStore.setState((s) =>
    s.dismissedAutoOpen[sessionId]
      ? s
      : { dismissedAutoOpen: { ...s.dismissedAutoOpen, [sessionId]: true } },
  )
}
