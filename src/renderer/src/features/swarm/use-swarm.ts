import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import type {
  SwarmBadgeSummary,
  SwarmMember,
  SwarmMemberInfo,
  SwarmPendingApproval,
  SwarmSnapshot,
} from '@shared/swarm'
import { emitAppEvent } from '@renderer/app/events'
import { backTo } from '@renderer/app/history'
import { toast } from '@renderer/components/ui/toast'
import { openBotChat, selectBotChatSession } from '@renderer/features/bots/open-bot-chat'
import { readDraft, writeDraft } from '@renderer/features/session/composer/drafts'
import { appendComposerText } from '@renderer/features/session/composer/use-prompt-box'
import { useSteadySummary } from '@renderer/features/session/session-head'
import { closeBotSwarm, openBotSwarm } from '@renderer/stores/bot-panel'
import { useSessionsStore } from '@renderer/stores/sessions'
import { askAwayPane } from '@renderer/stores/pane-asks'
import { observeSession, registerLiveViewer, useThreadsStore } from '@renderer/stores/threads'
import { openSession, toggleSidePane, useViewStore } from '@renderer/stores/view'
import {
  buildCoordinatorActionDraft,
  resolveMemberSessionId,
  resolveSwarmCoordinatorSessionId,
  type SwarmCoordinatorAction,
} from './swarm-model'
import { requestSwarmApprovalOpen } from './swarm-store'

/** Resolved Swarm context and navigation helpers for the current session. */
export interface SwarmContextValue {
  sessionId: string | null
  coordinatorSessionId: string | null
  snapshot: SwarmSnapshot | null
  badge: SwarmBadgeSummary | null
  hasSwarm: boolean
  swarmMember: SwarmMemberInfo | null
  currentMemberName: string | null
  /** Opens the Swarm side pane (or Bot Swarm drawer for bot_main sessions). */
  openSwarmPane: () => void
  /** Toggles the Swarm side pane (or Bot Swarm drawer) open/closed. */
  toggleSwarmPane: () => void
  /** Opens the Swarm pane and immediately pops open the given pending approval block. */
  openSwarmApproval: (approval: Pick<SwarmPendingApproval, 'sessionId' | 'entryId'>) => void
  /** Opens a member's Kettu session while keeping the Swarm pane open if it already is. */
  openMemberSession: (
    member: Pick<SwarmMember, 'name' | 'role' | 'sessionId' | 'conversationId'>,
  ) => boolean
  /** Switches back to Coordinator and prefills a safe control draft for user confirmation. */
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

/**
 * Appends a Coordinator control instruction to the Coordinator's composer draft without
 * overwriting unsent text, comments, attachments, or other draft metadata.
 */
export function appendCoordinatorActionDraft(
  coordinatorSessionId: string,
  action: SwarmCoordinatorAction,
  member: Pick<SwarmMember, 'name' | 'model'>,
  locale: string,
): string {
  const draftText = buildCoordinatorActionDraft(action, member.name, member.model, locale)
  const nextText = appendComposerText(readDraft(coordinatorSessionId), draftText)
  writeDraft(coordinatorSessionId, nextText)
  return nextText
}

const getNullCoordinator = (): null => null

/**
 * Resolves the root Coordinator's Swarm snapshot, member mapping, and navigation actions.
 * In a worker sub-session it silently loads the root Coordinator thread so the Swarm pane stays live.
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
  const snapshot = useThreadsStore((s) =>
    coordinatorSessionId ? (s.replicas[coordinatorSessionId]?.state?.session.swarm ?? null) : null,
  )
  const badge = useSteadySummary(coordinatorSessionId)?.swarm ?? null
  const swarmMember = useThreadsStore((s) =>
    sessionId ? (s.replicas[sessionId]?.state?.session.subagent?.swarmMember ?? null) : null,
  )
  const hasSwarm = Boolean(coordinatorSessionId && (snapshot || badge || swarmMember))

  const watchedCoordinatorId =
    coordinatorSessionId && sessionId && coordinatorSessionId !== sessionId
      ? coordinatorSessionId
      : null
  useEffect(() => {
    if (!watchedCoordinatorId) return
    const replica = useThreadsStore.getState().replicas[watchedCoordinatorId]
    if (replica?.status !== 'ready') void observeSession(watchedCoordinatorId)
    return registerLiveViewer(watchedCoordinatorId)
  }, [watchedCoordinatorId])

  const openSwarmPane = useCallback(() => {
    if (!sessionId || !coordinatorSessionId) return
    const summary = useSessionsStore.getState().byId[sessionId]
    if (summary?.origin === 'bot_main' && !summary.archivedAt) {
      openBotSwarm(sessionId, summary.bot?.botId ?? null)
    } else {
      toggleSidePane(sessionId, 'swarm', true)
    }
  }, [sessionId, coordinatorSessionId])

  const toggleSwarmPane = useCallback(() => {
    if (!sessionId || !coordinatorSessionId) return
    const summary = useSessionsStore.getState().byId[sessionId]
    if (summary?.origin === 'bot_main' && !summary.archivedAt) {
      if (useViewStore.getState().sidePane[sessionId] === 'swarm') {
        closeBotSwarm(sessionId, { markDismissed: true })
      } else {
        openBotSwarm(sessionId, summary.bot?.botId ?? null)
      }
    } else {
      toggleSidePane(sessionId, 'swarm')
    }
  }, [sessionId, coordinatorSessionId])

  const openSwarmApproval = useCallback(
    (approval: Pick<SwarmPendingApproval, 'sessionId' | 'entryId'>) => {
      if (!sessionId || !coordinatorSessionId) return
      const swarmId = snapshot?.swarmId ?? coordinatorSessionId
      const { sessionId: memberSessionId, entryId } = approval
      if (askAwayPane(sessionId, { kind: 'swarm', swarmId, memberSessionId, entryId })) return
      requestSwarmApprovalOpen(swarmId, memberSessionId, entryId)
      openSwarmPane()
    },
    [sessionId, coordinatorSessionId, snapshot?.swarmId, openSwarmPane],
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
      appendCoordinatorActionDraft(coordinatorSessionId, action, member, i18n.language || 'en')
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
      snapshot,
      badge,
      hasSwarm,
      swarmMember,
      currentMemberName,
      openSwarmPane,
      toggleSwarmPane,
      openSwarmApproval,
      openMemberSession,
      prefillCoordinatorAction,
    }),
    [
      normalizedSessionId,
      coordinatorSessionId,
      snapshot,
      badge,
      hasSwarm,
      swarmMember,
      currentMemberName,
      openSwarmPane,
      toggleSwarmPane,
      openSwarmApproval,
      openMemberSession,
      prefillCoordinatorAction,
    ],
  )
}
