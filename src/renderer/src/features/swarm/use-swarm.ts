import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import type { SwarmBadgeSummary, SwarmMember, SwarmMemberInfo, SwarmSnapshot } from '@shared/swarm'
import { emitAppEvent } from '@renderer/app/events'
import { backTo } from '@renderer/app/history'
import { toast } from '@renderer/components/ui/toast'
import { openBotChat, selectBotChatSession } from '@renderer/features/bots/open-bot-chat'
import { writeDraft } from '@renderer/features/session/composer/drafts'
import { openBotSwarm } from '@renderer/stores/bot-panel'
import { useSessionsStore } from '@renderer/stores/sessions'
import { focusSession, useThreadsStore } from '@renderer/stores/threads'
import { openSession, toggleSidePane, useViewStore } from '@renderer/stores/view'
import {
  buildCoordinatorActionDraft,
  resolveMemberSessionId,
  resolveSwarmCoordinatorSessionId,
  type SwarmCoordinatorAction,
  type SwarmSubTab,
} from './swarm-model'
import { setSwarmSubTab } from './swarm-store'

/** 当前会话解析后的 Swarm 上下文与操作助手。 */
export interface SwarmContextValue {
  /** 当前所在会话 ID。 */
  sessionId: string | null
  /** 根 Coordinator 会话 ID（非 Swarm 会话为 null）。 */
  coordinatorSessionId: string | null
  /** 根 Coordinator 会话摘要。 */
  coordinatorSummary: SessionSummary | null
  /** 根 Coordinator 的完整 Swarm 快照（若正在加载可能暂为 null）。 */
  snapshot: SwarmSnapshot | null
  /** 根 Coordinator 的轻量 Swarm 摘要（用于顶栏、Live Dock 与加载占位）。 */
  badge: SwarmBadgeSummary | null
  /** 当前会话是否存在 Swarm（包含快照或轻量摘要）。 */
  hasSwarm: boolean
  /** 若当前处于 Swarm Worker 子会话，返回其元数据；否则为 null。 */
  swarmMember: SwarmMemberInfo | null
  /** 当前查看视角对应的成员名（主会话为 `'coordinator'`，子会话为 Worker 名）。 */
  currentMemberName: string | null
  /** 打开右侧 Swarm 面板（可选直接切到指定子视图）。 */
  openSwarmPane: (tab?: SwarmSubTab) => void
  /** 打开指定成员会话，并保持右侧 Swarm 面板跨 Worker 常驻跟随。 */
  openMemberSession: (
    member: Pick<SwarmMember, 'name' | 'role' | 'sessionId' | 'conversationId'>,
  ) => boolean
  /** 切回 Coordinator 主会话并在输入框预填安全控制指令（换模型 / 移除成员），由用户确认发送。 */
  prefillCoordinatorAction: (
    action: SwarmCoordinatorAction,
    member: Pick<SwarmMember, 'name' | 'model'>,
  ) => void
}

function subscribeSwarmCoordinator(listener: () => void): () => void {
  const unsubSessions = useSessionsStore.subscribe(listener)
  const unsubThreads = useThreadsStore.subscribe(listener)
  return () => {
    unsubSessions()
    unsubThreads()
  }
}

const getNullCoordinator = (): null => null

/**
 * 统一解析当前会话（或根 Coordinator）的 Swarm 快照、成员映射与安全指令路由。
 * 在 Worker 子会话中会自动静默订阅根 Coordinator 线程快照，确保右侧 Swarm 面板常驻实时同步。
 */
export function useSwarmContext(sessionId: string | null | undefined): SwarmContextValue {
  const { t, i18n } = useTranslation('session')
  const getCoordinatorSessionId = useCallback(
    () =>
      resolveSwarmCoordinatorSessionId(
        sessionId,
        useSessionsStore.getState().byId,
        useThreadsStore.getState().replicas,
      ),
    [sessionId],
  )
  const coordinatorSessionId = useSyncExternalStore(
    subscribeSwarmCoordinator,
    getCoordinatorSessionId,
    getNullCoordinator,
  )
  const coordinatorSummary = useSessionsStore((s) =>
    coordinatorSessionId ? (s.byId[coordinatorSessionId] ?? null) : null,
  )
  const snapshot = useThreadsStore((s) =>
    coordinatorSessionId ? (s.replicas[coordinatorSessionId]?.state?.session.swarm ?? null) : null,
  )
  const badge = coordinatorSummary?.swarm ?? null
  const swarmMember = useThreadsStore((s) =>
    sessionId ? (s.replicas[sessionId]?.state?.session.subagent?.swarmMember ?? null) : null,
  )
  const hasSwarm = Boolean(coordinatorSessionId && (snapshot || badge || swarmMember))

  // 在 Worker 子会话查看 Swarm 面板时，静默加载并持续 watch 根 Coordinator 的完整快照。
  useEffect(() => {
    if (!coordinatorSessionId || !sessionId || coordinatorSessionId === sessionId) return
    const replica = useThreadsStore.getState().replicas[coordinatorSessionId]
    if (replica?.status === 'ready') return
    void focusSession(coordinatorSessionId)
  }, [coordinatorSessionId, sessionId])

  const openSwarmPane = useCallback(
    (tab?: SwarmSubTab) => {
      if (!sessionId || !coordinatorSessionId) return
      const swarmId = snapshot?.swarmId ?? coordinatorSessionId
      if (tab) setSwarmSubTab(swarmId, tab)
      const summary = useSessionsStore.getState().byId[sessionId]
      if (summary?.origin === 'bot_main' && !summary.archivedAt) {
        openBotSwarm(sessionId, summary.bot?.botId ?? null)
      } else {
        toggleSidePane(sessionId, 'swarm', true)
      }
    },
    [sessionId, coordinatorSessionId, snapshot?.swarmId],
  )

  const openMemberSession = useCallback(
    (member: Pick<SwarmMember, 'name' | 'role' | 'sessionId' | 'conversationId'>): boolean => {
      if (!coordinatorSessionId) return false
      const targetId = resolveMemberSessionId(
        member,
        coordinatorSessionId,
        useSessionsStore.getState().byId,
      )
      if (!targetId) return false
      const targetSummary = useSessionsStore.getState().byId[targetId]
      if (!targetSummary) return false

      // Keep the Swarm panel open across Coordinator <-> Worker switches when already shown.
      const view = useViewStore.getState()
      const keepSwarmOpen = sessionId ? view.sidePane[sessionId] === 'swarm' : true
      const botId =
        targetSummary.origin === 'bot_main' && !targetSummary.archivedAt
          ? (targetSummary.bot?.botId ?? null)
          : null
      if (botId) {
        if (view.main.kind !== 'bot' || view.main.botId !== botId) {
          backTo({ kind: 'bot', botId }, () => openBotChat(botId, targetId))
        }
        selectBotChatSession(botId, targetId)
        if (keepSwarmOpen) {
          openBotSwarm(targetId, botId)
        }
        return true
      }
      openSession(targetId, targetSummary.projectPath)
      if (keepSwarmOpen) {
        toggleSidePane(targetId, 'swarm', true)
      }
      return true
    },
    [coordinatorSessionId, sessionId],
  )

  const prefillCoordinatorAction = useCallback(
    (action: SwarmCoordinatorAction, member: Pick<SwarmMember, 'name' | 'model'>) => {
      if (!coordinatorSessionId) return
      const coordSummary = useSessionsStore.getState().byId[coordinatorSessionId]
      if (!coordSummary) return
      const draftText = buildCoordinatorActionDraft(
        action,
        member.name,
        member.model,
        i18n.language || 'en',
      )
      writeDraft(coordinatorSessionId, draftText)
      const botId =
        coordSummary.origin === 'bot_main' && !coordSummary.archivedAt
          ? (coordSummary.bot?.botId ?? null)
          : null
      if (botId) {
        const view = useViewStore.getState()
        if (view.main.kind !== 'bot' || view.main.botId !== botId) {
          backTo({ kind: 'bot', botId }, () => openBotChat(botId, coordinatorSessionId))
        }
        selectBotChatSession(botId, coordinatorSessionId)
        openBotSwarm(coordinatorSessionId, botId)
      } else {
        openSession(coordinatorSessionId, coordSummary.projectPath)
        toggleSidePane(coordinatorSessionId, 'swarm', true)
      }
      // 稍后发事件刷新已挂载或刚切换挂载的 Coordinator Composer 并聚焦。
      requestAnimationFrame(() => {
        emitAppEvent({ kind: 'draft-written', draft: coordinatorSessionId, focus: true })
      })
      toast(
        action === 'switch-model'
          ? t('swarm.toast.switchModelPrefilled', { name: member.name })
          : t('swarm.toast.killPrefilled', { name: member.name }),
        undefined,
        { tone: 'info' },
      )
    },
    [coordinatorSessionId, i18n.language, t],
  )

  const currentMemberName = hasSwarm ? (swarmMember ? swarmMember.name : 'coordinator') : null
  const normalizedSessionId = sessionId ?? null

  return useMemo(
    () => ({
      sessionId: normalizedSessionId,
      coordinatorSessionId,
      coordinatorSummary,
      snapshot,
      badge,
      hasSwarm,
      swarmMember,
      currentMemberName,
      openSwarmPane,
      openMemberSession,
      prefillCoordinatorAction,
    }),
    [
      normalizedSessionId,
      coordinatorSessionId,
      coordinatorSummary,
      snapshot,
      badge,
      hasSwarm,
      swarmMember,
      currentMemberName,
      openSwarmPane,
      openMemberSession,
      prefillCoordinatorAction,
    ],
  )
}
