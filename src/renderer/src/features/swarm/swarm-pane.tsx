import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  computeSwarmTimelineSpan,
  deriveSwarmBoardMessages,
  deriveSwarmLanes,
  DEFAULT_SWARM_CHANNEL,
  type SwarmLaneTask,
} from '@shared/swarm'
import {
  AgentLanes,
  type AgentLanesLabels,
  type LaneAgent,
  type LaneTask,
} from '@renderer/components/affect/agent-lanes'
import {
  CollaborationStream,
  type CollaborationStreamLabels,
  type StreamAgent,
  type StreamMessage,
} from '@renderer/components/affect/collaboration-stream'
import { Spinner } from '@renderer/components/ui/spinner'
import { cn } from '@renderer/lib/utils'
import { revealMessage } from '@renderer/stores/reveal'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openSession, panelSession } from '@renderer/stores/view'
import { SwarmMemberAvatar, SwarmYouAvatar } from './swarm-avatar'
import { swarmMemberColorVar } from './swarm-model'
import { clearSwarmApprovalOpen, setSwarmFocus, useSwarmUiStore } from './swarm-store'
import { useSwarmContext } from './use-swarm'
import { answerSwarmApproval, useSwarmApprovals } from './use-swarm-approvals'
import './swarm.css'

const DONE_FREEZE_GRACE_MS = 2 * 60_000
const LIVE_TICK_MS = 1_000
const BOARD_HEADER_CHROME_PX = 44

/**
 * Unified Swarm side pane: member lanes timeline on top, shared collaboration board below,
 * sharing one focused member between them.
 */
export function SwarmPane({ panel, maximized = false }: { panel: string; maximized?: boolean }) {
  const { t } = useTranslation('session')
  const sessionId = panelSession(panel)
  const ctx = useSwarmContext(sessionId)
  const snapshot = ctx.snapshot
  const swarmId = snapshot?.swarmId ?? ctx.coordinatorSessionId ?? panel

  const focus = useSwarmUiStore((s) => s.focusBySwarm[swarmId] ?? null)
  const approvalOpenRequest = useSwarmUiStore((s) => s.approvalOpenRequest)

  const { approvals, memberTurnStartedAt } = useSwarmApprovals(ctx.coordinatorSessionId, snapshot)

  const [selectedMessage, setSelectedMessage] = useState<string | null>(null)
  const [openedTaskId, setOpenedTaskId] = useState<string | null>(null)
  const [clock, setClock] = useState(() => Date.now())

  const boardWrapRef = useRef<HTMLDivElement>(null)
  const [boardHeight, setBoardHeight] = useState(400)
  const hasSnapshot = snapshot !== null
  useLayoutEffect(() => {
    const el = boardWrapRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const sync = () => {
      const h = Math.round(el.clientHeight)
      if (h > 0) setBoardHeight((prev) => (prev === h ? prev : h))
    }
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(el)
    return () => observer.disconnect()
  }, [hasSnapshot])

  const baseLanes = useMemo(() => {
    if (!snapshot) return null
    return deriveSwarmLanes(snapshot, approvals, clock, { memberTurnStartedAt })
  }, [snapshot, approvals, clock, memberTurnStartedAt])

  const hasOpenBlock = Boolean(
    baseLanes &&
    (baseLanes.workingCount > 0 ||
      baseLanes.needsYouCount > 0 ||
      baseLanes.tasks.some((task) => task.end === undefined)),
  )

  // Tick the clock only while live work, pending approvals, or an open stall is active.
  useEffect(() => {
    if (!hasOpenBlock) return
    const timer = window.setInterval(() => setClock(Date.now()), LIVE_TICK_MS)
    return () => window.clearInterval(timer)
  }, [hasOpenBlock])

  // When a Swarm has finished, freeze `now` shortly after its last activity so history stays in view.
  const effectiveNow = useMemo(() => {
    if (!baseLanes || hasOpenBlock) return clock
    const freezeAt = baseLanes.latestActivityAt + DONE_FREEZE_GRACE_MS
    return clock > freezeAt ? freezeAt : clock
  }, [baseLanes, hasOpenBlock, clock])

  const lanes = useMemo(() => {
    if (!baseLanes) return null
    if (effectiveNow === baseLanes.now) return baseLanes
    return { ...baseLanes, now: effectiveNow }
  }, [baseLanes, effectiveNow])

  const span = useMemo(
    () => (lanes ? computeSwarmTimelineSpan(lanes, maximized) : 12 * 60_000),
    [lanes, maximized],
  )

  // Resolve one-shot "Open" requests from the thread's approval row directly without cascading renders.
  const requestedApprovalTaskId = useMemo(() => {
    if (!approvalOpenRequest || approvalOpenRequest.swarmId !== swarmId || !lanes) return null
    const match =
      lanes.tasks.find(
        (task) =>
          task.status === 'waiting' &&
          task.approval &&
          task.approval.sessionId === approvalOpenRequest.sessionId &&
          (!approvalOpenRequest.entryId || task.approval.entryId === approvalOpenRequest.entryId),
      ) ??
      lanes.tasks.find(
        (task) =>
          task.status === 'waiting' && task.approval?.sessionId === approvalOpenRequest.sessionId,
      ) ??
      lanes.tasks.find((task) => task.status === 'waiting')
    return match?.id ?? null
  }, [approvalOpenRequest, swarmId, lanes])

  // Clear stale store requests once the lanes have loaded and no matching waiting task remains.
  useEffect(() => {
    if (!approvalOpenRequest || approvalOpenRequest.swarmId !== swarmId || !lanes) return
    if (requestedApprovalTaskId === null) {
      clearSwarmApprovalOpen(approvalOpenRequest.nonce)
    }
  }, [approvalOpenRequest, swarmId, lanes, requestedApprovalTaskId])

  const effectiveOpenedTaskId = requestedApprovalTaskId ?? openedTaskId
  const handleOpenedChange = useCallback(
    (next: string | null) => {
      if (approvalOpenRequest && approvalOpenRequest.swarmId === swarmId) {
        clearSwarmApprovalOpen(approvalOpenRequest.nonce)
      }
      setOpenedTaskId(next)
    },
    [approvalOpenRequest, swarmId],
  )

  const taskById = useMemo(() => {
    const map = new Map<string, SwarmLaneTask>()
    if (lanes) {
      for (const task of lanes.tasks) map.set(task.id, task)
    }
    return map
  }, [lanes])

  const laneAgents = useMemo<LaneAgent[]>(() => {
    if (!lanes) return []
    return lanes.agents.map((agent) => ({
      id: agent.id,
      name: agent.name,
      ...(agent.model ? { model: agent.model } : {}),
      avatar: <SwarmMemberAvatar name={agent.name} colorKey={agent.colorKey} size={24} />,
    }))
  }, [lanes])

  const laneTasks = useMemo<LaneTask[]>(() => {
    if (!lanes) return []
    return lanes.tasks.map((task) => ({
      id: task.id,
      agentId: task.agentId,
      title: task.title,
      status: task.status,
      start: task.start,
      ...(task.end !== undefined ? { end: task.end } : {}),
      ...(task.handoffTo !== undefined ? { handoffTo: task.handoffTo } : {}),
      ...(task.ask ? { ask: task.ask } : {}),
      ...(task.summary ? { summary: task.summary } : {}),
    }))
  }, [lanes])

  const streamAgents = useMemo<StreamAgent[]>(() => {
    if (!lanes) return []
    return lanes.agents.map((agent) => ({
      id: agent.id,
      name: agent.name,
      ...(agent.model ? { model: agent.model } : {}),
      color: swarmMemberColorVar(agent.colorKey),
      avatar: <SwarmMemberAvatar name={agent.name} colorKey={agent.colorKey} size={16} />,
    }))
  }, [lanes])

  const streamMessages = useMemo<StreamMessage[]>(() => {
    if (!snapshot) return []
    const modelByMember = new Map(
      snapshot.members.map((m) => [m.name.trim().toLowerCase(), m.model] as const),
    )
    return deriveSwarmBoardMessages(snapshot, approvals).map((msg) => {
      const model = modelByMember.get(msg.from.toLowerCase())
      const facts: { label: string; value: string }[] = [
        { label: t('swarm.board.factPost'), value: `#${msg.seq}` },
      ]
      if (msg.channel && msg.channel !== DEFAULT_SWARM_CHANNEL) {
        facts.push({ label: t('swarm.board.factChannel'), value: `#${msg.channel}` })
      }
      if (model) {
        facts.push({ label: t('swarm.board.factModel'), value: model })
      }
      return {
        id: msg.id,
        from: msg.from,
        to: msg.to,
        kind: msg.kind,
        text: msg.text,
        ...(msg.at ? { at: msg.at } : {}),
        ...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
        details: { facts },
      }
    })
  }, [snapshot, approvals, t])

  const handleFocusChange = useCallback(
    (next: string | null) => {
      setSwarmFocus(swarmId, next)
    },
    [swarmId],
  )

  const handleDecide = useCallback(
    (task: LaneTask, approve: boolean) => {
      const source = taskById.get(task.id)
      const approval = source?.approval
      if (!approval) return
      void answerSwarmApproval(approval, approve, () => {
        const target = useSessionsStore.getState().byId[approval.sessionId]
        if (!target) return
        openSession(target.id, target.projectPath)
        if (approval.entryId && approval.entryId !== 'pending') {
          revealMessage({ sessionId: target.id, entryId: approval.entryId, pos: null })
        }
      })
    },
    [taskById],
  )

  const laneLabels = useMemo<Partial<AgentLanesLabels>>(
    () => ({
      running: (count) => t('swarm.lanes.running', { count }),
      needsYou: (count) => t('swarm.lanes.needsYou', { count }),
      done: t('swarm.lanes.done'),
      lastWindow: (window) => t('swarm.lanes.lastWindow', { window }),
      idle: t('swarm.lanes.idle'),
      needsYouTag: t('swarm.lanes.needsYouTag'),
      now: t('swarm.lanes.now'),
      approve: t('swarm.lanes.approve'),
      reject: t('swarm.lanes.reject'),
      state: {
        done: t('swarm.lanes.state.done'),
        running: t('swarm.lanes.state.running'),
        waiting: t('swarm.lanes.state.waiting'),
        failed: t('swarm.lanes.state.failed'),
      },
      decideLabel: (title) => t('swarm.lanes.decideLabel', { title }),
      tasksLabel: (name) => t('swarm.lanes.tasksLabel', { name }),
      took: (duration) => t('swarm.lanes.took', { duration }),
      liveNeeds: (count) => t('swarm.lanes.liveNeeds', { count }),
    }),
    [t],
  )

  const boardLabels = useMemo<Partial<CollaborationStreamLabels>>(
    () => ({
      everyone: t('swarm.board.everyone'),
      everyoneLower: t('swarm.board.everyoneLower'),
      you: t('swarm.board.you'),
      live: t('swarm.board.live'),
      to: t('swarm.board.to'),
      toEveryone: t('swarm.board.toEveryone'),
      handoff: t('swarm.board.handoff'),
      needsYou: t('swarm.board.needsYou'),
      reply: t('swarm.board.reply'),
      writing: t('swarm.board.writing'),
      emptyLive: t('swarm.board.emptyLive'),
      emptyIdle: t('swarm.board.emptyIdle'),
      newCount: (count) => t('swarm.board.newCount', { count }),
      closePreview: t('swarm.board.closePreview'),
      noPreview: (label) => t('swarm.board.noPreview', { label }),
    }),
    [t],
  )

  if (!ctx.hasSwarm) {
    return (
      <div className={cn('ksw-pane', maximized && 'ksw-pane--wide')}>
        <div className="ksw-empty">{t('swarm.empty.noSwarm')}</div>
      </div>
    )
  }

  if (!snapshot || !lanes) {
    return (
      <div className={cn('ksw-pane', maximized && 'ksw-pane--wide')}>
        <div className="ksw-empty flex items-center justify-center gap-2">
          <Spinner className="size-3.5" />
          <span>{t('swarm.empty.loading')}</span>
        </div>
      </div>
    )
  }

  const swarmTitle = snapshot.title || t('swarm.untitled')
  const live = lanes.workingCount > 0 || lanes.needsYouCount > 0

  return (
    <div className={cn('ksw-pane', maximized && 'ksw-pane--wide')} data-swarm-pane={swarmId}>
      <div className="ksw-combo">
        <div className="ksw-combo__lanes">
          <AgentLanes
            key={swarmId}
            title={swarmTitle}
            agents={laneAgents}
            tasks={laneTasks}
            span={span}
            now={lanes.now}
            highlight={focus}
            opened={effectiveOpenedTaskId}
            onOpenedChange={handleOpenedChange}
            onApprove={(task) => handleDecide(task, true)}
            onReject={(task) => handleDecide(task, false)}
            onOpen={(task) => {
              handleOpenedChange(null)
              handleFocusChange(task.agentId)
            }}
            openLabel={t('swarm.lanes.showMessages')}
            labels={laneLabels}
          />
        </div>

        <div className="ksw-combo__board" ref={boardWrapRef}>
          <CollaborationStream
            agents={streamAgents}
            youAvatar={<SwarmYouAvatar />}
            messages={streamMessages}
            task={swarmTitle}
            title={t('swarm.board.title')}
            live={live}
            maxHeight={Math.max(200, boardHeight - BOARD_HEADER_CHROME_PX)}
            selected={selectedMessage}
            onSelectedChange={setSelectedMessage}
            focusAgent={focus}
            onFocusAgentChange={handleFocusChange}
            keepFocusOnOutsideClick
            showAllAgentTabs
            labels={boardLabels}
          />
        </div>
      </div>
    </div>
  )
}

export default SwarmPane
