import { create } from 'zustand'
import type { HostParams } from '@shared/agent-host'
import type { AgentId, SessionProviderView, UserContent } from '@shared/thread'
import type { OptionValues } from '@renderer/stores/agent-options'
import { findPane, type Layout } from '@renderer/features/split/layout'

export type PendingSessionWorktree = NonNullable<HostParams<'sessions.create'>['worktree']>

export function clonePendingWorktree(
  worktree: PendingSessionWorktree | null | undefined,
): PendingSessionWorktree | null {
  if (!worktree) return null
  if ('path' in worktree) return { path: worktree.path }
  return {
    base: worktree.base,
    ...(worktree.branch !== undefined ? { branch: worktree.branch } : {}),
    ...(worktree.repositories !== undefined ? { repositories: [...worktree.repositories] } : {}),
  }
}

export interface SubmittedNewSessionDraft {
  /** 提交首条消息时对应的新建会话草稿键。 */
  draft: string
  /** 提交时的纯文本内容（已包含产出品前缀，供失败回填比对）。 */
  text: string
  /** The existing scratch folder a No project session starts in, in place of a new one. */
  scratchFolder?: string
}

/** 正在创建中的会话：在后端 `sessions.create` 返回前展示在对应 pane，切走后转入后台继续完成。 */
export interface PendingSession {
  /** 本次创建请求的唯一标识，用于并发创建时精确匹配，避免不同请求互相覆盖。 */
  id: string
  /**
   * The first message's own id, the same over every retry: the host creates one session for it,
   * and a draft it was put back in loses what is this message's once it is on its way again.
   */
  messageId: string
  /** 当前展示该启动态的 pane ID；用户切去其他会话或重新打开新建会话后为 null，改为后台静默创建。 */
  paneId: string | null
  agentId: AgentId
  /** 目标主机 ID（null 表示本机）。 */
  hostId?: string | null
  /** 项目路径；null 表示 No project，由后端创建 scratch 目录。 */
  projectPath: string | null
  parentId: string | null
  /** 在新建会话页发送的首条消息，会话创建完成后由后端作为首轮发出。 */
  prompt: UserContent[] | null
  /** 新建会话页选中的配置项，会话创建完成后应用。 */
  options: OptionValues | null
  /** 新建会话页选中的模型服务商；为 null 表示显式选择官方账号，省略表示沿用默认。 */
  provider?: SessionProviderView | null
  /** Selected worktree options when starting the session in an isolated worktree. */
  worktree?: PendingSessionWorktree | null
  /** 新建会话页选中的角色引用。 */
  role?: string
  /** 发起创建时捕获的草稿元信息，供重试或失败回填草稿使用。 */
  submittedDraft?: SubmittedNewSessionDraft | null
  /** 发起创建时的时间戳，用于界面上的启动耗时计时。 */
  startedAt: number
  /** 创建失败时的错误信息；仅当仍绑定在 pane 上展示时保留。 */
  error: { message: string; code: string | null } | null
}

export interface PendingSessionStore {
  /** 所有进行中或报错停留中的待创建会话，按 id 索引，支持多个新会话并发启动。 */
  byId: Record<string, PendingSession>
  /** 每个 pane 当前展示的 pendingId；用户切换会话、新建会话或关闭 pane 时立即解绑。 */
  byPane: Record<string, string>
}

export const usePendingSession = create<PendingSessionStore>()(() => ({
  byId: {},
  byPane: {},
}))

let sequence = 0

function nextPendingId(): string {
  sequence += 1
  return `pending-${sequence}`
}

export function newMessageId(): string {
  // A page served over plain HTTP has no `randomUUID`.
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

/** 获取指定 pane 当前展示的待创建会话；未绑定时返回 null。 */
export function pendingForPane(state: PendingSessionStore, paneId: string): PendingSession | null {
  const id = state.byPane[paneId]
  return id ? (state.byId[id] ?? null) : null
}

/** 查询某个待创建会话当前是否仍绑定在某个 pane 上；已切走转入后台时返回 null。 */
export function paneOfPending(id: string): string | null {
  const { byId, byPane } = usePendingSession.getState()
  const entry = byId[id]
  if (!entry || entry.paneId === null) return null
  return byPane[entry.paneId] === id ? entry.paneId : null
}

/** 当前是否存在尚未结束或正在展示错误的待创建会话。 */
export function hasPendingSessions(): boolean {
  return Object.keys(usePendingSession.getState().byId).length > 0
}

/**
 * 登记一条新的待创建会话并绑定到 `entry.paneId`（若非空）。
 * 若该 pane 原先已绑定其他 pending：进行中的转入后台继续创建，已报错的直接清理。
 */
export function addPendingSession(entry: Omit<PendingSession, 'id'>): string {
  const id = nextPendingId()
  usePendingSession.setState((state) => {
    const byId = { ...state.byId }
    const byPane = { ...state.byPane }
    if (entry.paneId) {
      const previousId = byPane[entry.paneId]
      if (previousId) {
        const previous = byId[previousId]
        if (previous) {
          if (previous.error !== null) delete byId[previousId]
          else byId[previousId] = { ...previous, paneId: null }
        }
      }
      byPane[entry.paneId] = id
    }
    byId[id] = {
      ...entry,
      ...(entry.worktree !== undefined ? { worktree: clonePendingWorktree(entry.worktree) } : {}),
      id,
    }
    return { byId, byPane }
  })
  return id
}

/** 移除指定的待创建会话及其 pane 绑定。 */
export function removePendingSession(id: string): void {
  usePendingSession.setState((state) => {
    const entry = state.byId[id]
    if (!entry) return state
    const byId = { ...state.byId }
    delete byId[id]
    const byPane =
      entry.paneId !== null && state.byPane[entry.paneId] === id
        ? withoutPane(state.byPane, entry.paneId)
        : state.byPane
    return { byId, byPane }
  })
}

/**
 * 记录待创建会话的失败状态：
 * - 若仍绑定在 pane 上，则保留错误供 `PendingSessionView` 展示并返回 true；
 * - 若用户已切走，则直接清理记录并返回 false，由调用方以 toast 提示，避免抢占当前界面。
 */
export function failPendingSession(
  id: string,
  error: { message: string; code: string | null },
): boolean {
  let shownInPane = false
  usePendingSession.setState((state) => {
    const entry = state.byId[id]
    if (!entry) return state
    const attached = entry.paneId !== null && state.byPane[entry.paneId] === id
    const byId = { ...state.byId }
    if (attached) {
      shownInPane = true
      byId[id] = { ...entry, error }
      return { byId, byPane: state.byPane }
    }
    delete byId[id]
    return { byId, byPane: state.byPane }
  })
  return shownInPane
}

/**
 * 解绑指定 pane 当前展示的待创建会话：
 * - 仍在启动中的会话转入后台继续完成创建；
 * - 已处于错误态的会话直接清理，避免残留。
 */
export function detachPendingPane(paneId: string | null | undefined): void {
  if (!paneId) return
  usePendingSession.setState((state) => {
    const id = state.byPane[paneId]
    if (!id) return state
    const byPane = withoutPane(state.byPane, paneId)
    const entry = state.byId[id]
    if (!entry) return { byId: state.byId, byPane }
    const byId = { ...state.byId }
    if (entry.error !== null) delete byId[id]
    else byId[id] = { ...entry, paneId: null }
    return { byId, byPane }
  })
}

/**
 * 与最新分屏布局对齐：当某 pane 被关闭或视图已从 `new` 切换到具体会话时，自动解绑该 pane 的待创建会话。
 */
export function reconcilePendingPanes(layout: Layout): void {
  const current = usePendingSession.getState()
  const entries = Object.entries(current.byPane)
  if (entries.length === 0) return
  const stalePanes = entries.filter(([paneId]) => findPane(layout, paneId)?.view.kind !== 'new')
  if (stalePanes.length === 0) return
  usePendingSession.setState((state) => {
    let changed = false
    const byId = { ...state.byId }
    const byPane = { ...state.byPane }
    for (const [paneId] of stalePanes) {
      const id = byPane[paneId]
      if (!id) continue
      delete byPane[paneId]
      changed = true
      const entry = byId[id]
      if (!entry) continue
      if (entry.error !== null) delete byId[id]
      else byId[id] = { ...entry, paneId: null }
    }
    return changed ? { byId, byPane } : state
  })
}

/** 清空全部待创建会话状态（用于测试重置或兜底清理）。 */
export function clearPendingSessions(): void {
  usePendingSession.setState({ byId: {}, byPane: {} })
}

function withoutPane(byPane: Record<string, string>, paneId: string): Record<string, string> {
  if (!(paneId in byPane)) return byPane
  const next = { ...byPane }
  delete next[paneId]
  return next
}
