import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown01Icon, ArrowRight01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  computeSwarmTimelineSpan,
  DEFAULT_SWARM_CHANNEL,
  DEFAULT_SWARM_PANE_VISIBILITY,
  deriveSwarmBoardMessages,
  deriveSwarmLanes,
  deriveSwarmLanesCollapsedSummary,
  resolveSwarmFocus,
  type SwarmLaneTask,
} from '@shared/swarm'
import { plainLine } from '@shared/plain-line'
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
import { ModelWords } from '@renderer/features/agents/model-words'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import { revealMessage } from '@renderer/stores/reveal'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openSession, panelSession } from '@renderer/stores/view'
import { BoardText } from './board-text'
import { SwarmMemberAvatar, SwarmYouAvatar } from './swarm-avatar'
import { swarmMemberColorVar } from './swarm-model'
import { useSwarmModelNames } from './use-swarm-model'
import {
  clearSwarmApprovalOpen,
  reconcileSwarmFocus,
  setSwarmBoardOpen,
  setSwarmFocus,
  setSwarmLanesOpen,
  toggleSwarmBoard,
  toggleSwarmLanes,
  useSwarmUiStore,
} from './swarm-store'
import { useSwarmContext } from './use-swarm'
import { answerSwarmApproval, useSwarmApprovals } from './use-swarm-approvals'
import './swarm.css'
import { clearBeat, setBeatInterval } from '@renderer/lib/beat'

const DONE_FREEZE_GRACE_MS = 2 * 60_000
const LIVE_TICK_MS = 1_000
const BOARD_HEADER_CHROME_PX = 44

const boardText = (message: StreamMessage, open: boolean) => (
  <BoardText text={message.text} open={open} />
)

/**
 * Unified Swarm side pane: member lanes timeline on top, with a collapsible shared collaboration
 * board below that shares one focused member with the lanes.
 */
export function SwarmPane({ panel, maximized = false }: { panel: string; maximized?: boolean }) {
  const { t } = useTranslation('session')
  const lanesPanelId = useId()
  const boardPanelId = useId()
  const sessionId = panelSession(panel)
  const ctx = useSwarmContext(sessionId)
  const snapshot = ctx.snapshot
  const swarmId = snapshot?.swarmId ?? ctx.coordinatorSessionId ?? panel

  const focus = useSwarmUiStore((s) => s.focusBySwarm[swarmId] ?? null)
  const lanesOpen = useSwarmUiStore(
    (s) => s.lanesOpenBySwarm[swarmId] ?? DEFAULT_SWARM_PANE_VISIBILITY.lanesOpen,
  )
  const boardOpen = useSwarmUiStore(
    (s) => s.boardOpenBySwarm[swarmId] ?? DEFAULT_SWARM_PANE_VISIBILITY.boardOpen,
  )
  const approvalOpenRequest = useSwarmUiStore((s) => s.approvalOpenRequest)

  const { approvals, memberTurnStartedAt } = useSwarmApprovals(ctx.coordinatorSessionId, snapshot)

  const [selectedMessage, setSelectedMessage] = useState<{ swarmId: string; id: string } | null>(
    null,
  )
  const [openedTaskId, setOpenedTaskId] = useState<string | null>(null)
  const [clock, setClock] = useState(() => Date.now())

  const boardWrapRef = useRef<HTMLDivElement>(null)
  const [boardHeight, setBoardHeight] = useState(400)
  const hasSnapshot = snapshot !== null
  useLayoutEffect(() => {
    if (!boardOpen) return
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
  }, [hasSnapshot, boardOpen])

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
    const tick = () => setClock(Date.now())
    const first = window.setTimeout(tick, 0)
    const timer = setBeatInterval(tick, LIVE_TICK_MS)
    return () => {
      window.clearTimeout(first)
      clearBeat(timer)
    }
  }, [hasOpenBlock])

  // Keep `now` at or ahead of the latest activity; when idle, freeze shortly after the last event.
  const effectiveNow = useMemo(() => {
    if (!baseLanes) return clock
    const floor = Math.max(clock, baseLanes.latestActivityAt)
    if (hasOpenBlock) return floor
    const freezeAt = baseLanes.latestActivityAt + DONE_FREEZE_GRACE_MS
    return Math.min(freezeAt, floor)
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

  // Expand lanes automatically when an approval open request matches a waiting task.
  useEffect(() => {
    if (requestedApprovalTaskId !== null && !lanesOpen) {
      setSwarmLanesOpen(swarmId, true)
    }
  }, [requestedApprovalTaskId, lanesOpen, swarmId])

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

  const modelOf = useSwarmModelNames(ctx.coordinatorSessionId)

  const laneAgents = useMemo<LaneAgent[]>(() => {
    if (!lanes) return []
    return lanes.agents.map((agent) => {
      const model = modelOf(agent.model)
      return {
        id: agent.id,
        name: agent.name,
        ...(model
          ? {
              model: model.label,
              modelWords: (
                <ModelWords
                  className={cn(model.origin && 'text-secondary')}
                  origin={model.origin}
                  name={model.name}
                />
              ),
            }
          : {}),
        avatar: <SwarmMemberAvatar name={agent.name} colorKey={agent.colorKey} size={24} />,
      }
    })
  }, [lanes, modelOf])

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
    return lanes.agents.map((agent) => {
      const model = modelOf(agent.model)
      return {
        id: agent.id,
        name: agent.name,
        ...(model ? { model: model.label } : {}),
        color: swarmMemberColorVar(agent.colorKey),
        avatar: <SwarmMemberAvatar name={agent.name} colorKey={agent.colorKey} size={16} />,
      }
    })
  }, [lanes, modelOf])

  const boardMessages = useMemo(
    () => (snapshot ? deriveSwarmBoardMessages(snapshot, approvals) : []),
    [snapshot, approvals],
  )

  const effectiveFocus = useMemo(
    () => (lanes ? resolveSwarmFocus(focus, lanes.agents, boardMessages) : null),
    [focus, lanes, boardMessages],
  )

  useEffect(() => {
    if (!lanes) return
    reconcileSwarmFocus(swarmId, lanes.agents, boardMessages)
  }, [lanes, swarmId, boardMessages, focus])

  const streamMessages = useMemo<StreamMessage[]>(() => {
    if (!snapshot) return []
    const modelByMember = new Map(
      snapshot.members.map((m) => [m.name.trim().toLowerCase(), modelOf(m.model)?.label] as const),
    )
    const postLabel = t('swarm.board.factPost')
    const channelLabel = t('swarm.board.factChannel')
    const modelLabel = t('swarm.board.factModel')
    return boardMessages.map((msg) => {
      let plain: string | undefined
      const model = modelByMember.get(msg.from.toLowerCase())
      const facts: { label: string; value: string }[] = [{ label: postLabel, value: `#${msg.seq}` }]
      if (msg.channel && msg.channel !== DEFAULT_SWARM_CHANNEL) {
        facts.push({ label: channelLabel, value: `#${msg.channel}` })
      }
      if (model) {
        facts.push({ label: modelLabel, value: model })
      }
      return {
        id: msg.id,
        from: msg.from,
        to: msg.to,
        ...(msg.audience ? { audience: msg.audience } : {}),
        kind: msg.kind,
        text: msg.text,
        // Only mounted rows and the messages they quote need plain text.
        get plain() {
          return (plain ??= plainLine(msg.text))
        },
        ...(msg.at ? { at: msg.at } : {}),
        ...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
        details: { facts },
      }
    })
  }, [snapshot, boardMessages, modelOf, t])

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
  const focusedAgent = effectiveFocus
    ? (laneAgents.find((a) => a.id === effectiveFocus) ?? null)
    : null
  const lanesSummary = deriveSwarmLanesCollapsedSummary(lanes)

  return (
    <div
      className={cn('ksw-pane', maximized && 'ksw-pane--wide')}
      data-swarm-pane={swarmId}
      data-lanes-open={lanesOpen ? 'true' : 'false'}
      data-board-open={boardOpen ? 'true' : 'false'}
    >
      <div className="ksw-combo">
        <div className="ksw-combo__lanes">
          {lanesOpen ? (
            <AgentLanes
              key={swarmId}
              bodyId={lanesPanelId}
              title={swarmTitle}
              agents={laneAgents}
              tasks={laneTasks}
              span={span}
              now={lanes.now}
              highlight={focusedAgent?.id ?? null}
              opened={effectiveOpenedTaskId}
              onOpenedChange={handleOpenedChange}
              onApprove={(task) => handleDecide(task, true)}
              onReject={(task) => handleDecide(task, false)}
              onOpen={(task) => {
                handleOpenedChange(null)
                handleFocusChange(task.agentId)
                setSwarmBoardOpen(swarmId, true)
              }}
              openLabel={t('swarm.lanes.showMessages')}
              labels={laneLabels}
              headerLeading={
                <button
                  type="button"
                  className="ksw-lanes-collapse"
                  aria-expanded={true}
                  aria-controls={lanesPanelId}
                  aria-label={t('swarm.lanes.collapse')}
                  title={t('swarm.lanes.collapse')}
                  onClick={() => toggleSwarmLanes(swarmId)}
                >
                  <Glyph icon={ArrowDown01Icon} size={12} className="ksw-lanes-collapse__chev" />
                </button>
              }
            />
          ) : (
            <button
              type="button"
              className="ksw-board-toggle ksw-lanes-toggle"
              aria-expanded={false}
              aria-controls={lanesPanelId}
              title={t('swarm.lanes.expand')}
              onClick={() => toggleSwarmLanes(swarmId)}
            >
              <span className="ksw-board-toggle__lead">
                <Glyph icon={ArrowRight01Icon} size={12} className="ksw-board-toggle__chev" />
                <span className="ksw-lanes-toggle__title" title={swarmTitle}>
                  {swarmTitle}
                </span>
                <span className="ksw-board-toggle__count">
                  {t('swarm.lanes.members', { count: lanesSummary.memberCount })}
                </span>
              </span>
              <span className="ksw-board-toggle__meta">
                {lanesSummary.needsYouCount > 0 && (
                  <span className="ksw-lanes-toggle__status" data-kind="needs">
                    <span className="ksw-lanes-toggle__dot" aria-hidden />
                    {t('swarm.lanes.needsYou', { count: lanesSummary.needsYouCount })}
                  </span>
                )}
                {lanesSummary.workingCount > 0 && (
                  <span className="ksw-lanes-toggle__status" data-kind="running">
                    <span className="ksw-board-toggle__pulse" aria-hidden />
                    {t('swarm.lanes.running', { count: lanesSummary.workingCount })}
                  </span>
                )}
                {lanesSummary.status === 'done' && (
                  <span className="ksw-lanes-toggle__status" data-kind="done">
                    <span className="ksw-lanes-toggle__dot" aria-hidden />
                    {t('swarm.lanes.done')}
                  </span>
                )}
              </span>
            </button>
          )}
        </div>

        <div className="ksw-combo__board-section">
          <button
            type="button"
            className="ksw-board-toggle"
            aria-expanded={boardOpen}
            aria-controls={boardPanelId}
            title={boardOpen ? t('swarm.board.collapse') : t('swarm.board.expand')}
            onClick={() => toggleSwarmBoard(swarmId)}
          >
            <span className="ksw-board-toggle__lead">
              <Glyph
                icon={boardOpen ? ArrowDown01Icon : ArrowRight01Icon}
                size={12}
                className="ksw-board-toggle__chev"
              />
              <span className="ksw-board-toggle__title">{t('swarm.board.title')}</span>
              {streamMessages.length > 0 && (
                <span className="ksw-board-toggle__count">{streamMessages.length}</span>
              )}
            </span>
            {!boardOpen && (focusedAgent || live) && (
              <span className="ksw-board-toggle__meta">
                {focusedAgent && (
                  <span className="ksw-board-toggle__focus">@{focusedAgent.name}</span>
                )}
                {live && (
                  <span className="ksw-board-toggle__live">
                    <span className="ksw-board-toggle__pulse" aria-hidden />
                    {t('swarm.board.live')}
                  </span>
                )}
              </span>
            )}
          </button>

          {boardOpen && (
            <div id={boardPanelId} className="ksw-combo__board" ref={boardWrapRef}>
              <CollaborationStream
                key={swarmId}
                agents={streamAgents}
                youAvatar={<SwarmYouAvatar />}
                messages={streamMessages}
                renderText={boardText}
                task={swarmTitle}
                title={t('swarm.board.title')}
                live={live}
                maxHeight={Math.max(120, boardHeight - BOARD_HEADER_CHROME_PX)}
                selected={selectedMessage?.swarmId === swarmId ? selectedMessage.id : null}
                onSelectedChange={(id) => setSelectedMessage(id ? { swarmId, id } : null)}
                focusAgent={effectiveFocus}
                onFocusAgentChange={handleFocusChange}
                keepFocusOnOutsideClick
                showAllAgentTabs
                labels={boardLabels}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

export default SwarmPane
