// 统一渲染帧合批调度：将同一帧内到达的 session.patches 与 session.summary 合并到单次
// requestAnimationFrame 回调中，严格按「先补丁 -> 再摘要 -> 后回合结束副作用」顺序提交，
// 避免跨 store 撕裂与双倍 React 渲染。

import { isActivelyRunning, type SessionSummary } from '@shared/agent-host'
import { isPageHidden, subscribePageVisibility } from '@renderer/lib/page-visibility'

type ThreadFlushFn = () => void
type SummaryCommitFn = (summaries: readonly SessionSummary[]) => void
type SummaryLookupFn = (id: string) => SessionSummary | undefined
type TurnEndedFn = (summary: SessionSummary) => void

let frameId = 0
let threadFlush: ThreadFlushFn | null = null
let summaryCommit: SummaryCommitFn | null = null
let summaryLookup: SummaryLookupFn | null = null
let visibilitySubscribed = false

const pendingSummaries = new Map<string, SessionSummary>()
const pendingTurnEnded = new Map<string, { summary: SessionSummary; callback: TurnEndedFn }>()

function ensureVisibilityFlush(): void {
  if (visibilitySubscribed) return
  visibilitySubscribed = true
  // 窗口从隐藏切回可见时立刻冲刷积压帧，避免等待下一次 rAF。
  subscribePageVisibility((hidden) => {
    if (!hidden && (frameId !== 0 || pendingSummaries.size > 0)) flushFrame()
  })
}

/** 注册线程补丁的帧冲刷回调（由 threads store 初始化时注册）。 */
export function registerThreadFrameFlush(fn: ThreadFlushFn): void {
  threadFlush = fn
}

/** 注册会话摘要的批量提交与当前状态查询回调（由 sessions store 初始化时注册）。 */
export function registerSummaryFrameHandlers(
  commit: SummaryCommitFn,
  lookup: SummaryLookupFn,
): void {
  summaryCommit = commit
  summaryLookup = lookup
}

/** 请求在下一动画帧执行一次统一合批提交（供 threads store 入队补丁后调用）。 */
export function scheduleFrameFlush(): void {
  ensureVisibilityFlush()
  if (frameId !== 0) return
  if (typeof requestAnimationFrame !== 'function') {
    flushFrame()
    return
  }
  frameId = requestAnimationFrame(flushFrame)
}

/**
 * 入队一条 session.summary：
 * - 在同一 rAF 帧内自动去重并保留最新状态，但逐条检测 running -> non-running 回合结束跃迁防止吞并；
 * - 无 rAF 环境（如单元测试）或页面隐藏态下直接提交，保证测试与后台文件失效不被挂起。
 */
export function enqueueSessionSummary(
  summary: SessionSummary,
  onTurnEnded?: TurnEndedFn,
  fallbackCommit?: (summary: SessionSummary) => void,
  fallbackLookup?: SummaryLookupFn,
): void {
  const lookup = fallbackLookup ?? summaryLookup
  const prev = pendingSummaries.get(summary.id) ?? lookup?.(summary.id)
  if (onTurnEnded && prev && isActivelyRunning(prev) && !isActivelyRunning(summary)) {
    pendingTurnEnded.set(summary.id, { summary, callback: onTurnEnded })
  }
  pendingSummaries.set(summary.id, summary)

  if (typeof requestAnimationFrame !== 'function' || isPageHidden()) {
    flushSummaries(fallbackCommit)
    return
  }
  scheduleFrameFlush()
}

/** 取消某会话尚未提交的挂起 summary（用于删除、归档等乐观更新前防止旧摘要回写）。 */
export function cancelPendingSummary(sessionId: string): void {
  pendingSummaries.delete(sessionId)
  pendingTurnEnded.delete(sessionId)
}

/** 批量取消满足条件的挂起 summary（用于 setAll 覆盖整台主机列表前防回写）。 */
export function cancelPendingSummariesWhere(predicate: (summary: SessionSummary) => boolean): void {
  for (const [id, summary] of pendingSummaries) {
    if (predicate(summary)) {
      pendingSummaries.delete(id)
      pendingTurnEnded.delete(id)
    }
  }
}

function flushSummaries(fallbackCommit?: (summary: SessionSummary) => void): void {
  if (pendingSummaries.size === 0 && pendingTurnEnded.size === 0) return
  const summaries = [...pendingSummaries.values()]
  const ended = [...pendingTurnEnded.values()]
  pendingSummaries.clear()
  pendingTurnEnded.clear()

  if (summaries.length > 0) {
    if (summaryCommit) {
      summaryCommit(summaries)
    } else if (fallbackCommit) {
      for (const summary of summaries) fallbackCommit(summary)
    }
  }
  for (const item of ended) {
    item.callback(item.summary)
  }
}

/** 立即同步冲刷当前挂起的补丁与摘要（严格先补丁、后摘要、最后回合结束副作用）。 */
export function flushFrame(): void {
  if (frameId !== 0) {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frameId)
    frameId = 0
  }
  threadFlush?.()
  flushSummaries()
}
