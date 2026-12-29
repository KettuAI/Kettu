import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { motion, useReducedMotionConfig } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { SessionSummary } from '@shared/agent-host'
import { collectPlanTurnChildIds, resolvePlanStepSessions } from '@shared/plan-subagents'
import type { PlanEntry, PlanItem, SessionStatus } from '@shared/thread'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@renderer/components/ui/hover-card'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { StepRing, type RingStep } from '@renderer/components/ui/ring'
import { usePhoneWindow } from '@renderer/features/shell/narrow'
import { VisitPresence } from '@renderer/features/split/each-visit'
import { useNoHover } from '@renderer/hooks/use-no-hover'
import { isWeb } from '@renderer/lib/platform'
import { secondsTime, subscribeSeconds } from '@renderer/lib/use-now'
import { childSummaries, useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { openSession } from '@renderer/stores/view'
import { useHeaderChip, useHeaderTier, type HeaderChip } from './header-chip'
import { PlanPanel } from './plan-panel'
import { stepTime } from './plan-times'
import { familyMemberStatus } from './session-family-model'
import {
  useSessionPlanState,
  type SessionPlanState,
  type SessionPlanTone,
} from './session-header-hooks'
import { readSubagent, useSubagentDigests } from './subagent/progress'

const EASE_OUT_QUART = [0.165, 0.84, 0.44, 1] as const
const EMPTY_SUMMARIES: readonly SessionSummary[] = Object.freeze([])

const noSubscribe = () => () => {}
const noTime = () => 0

/** The plan's own turn running, that turn waiting for the user, or no longer its turn. */
type Tone = SessionPlanTone

/**
 * The session's plan in its top bar: a continuous ring colored by state, the current step and
 * completion count (or waiting notice); pointing or clicking opens the plan panel, where a step's
 * linked sub-sessions sit under it and open on click. It leaves once every step is done and its
 * turn ended.
 */
export function PlanChip({
  sessionId,
  status,
  planState: providedState,
}: {
  sessionId: string
  status: SessionStatus
  planState?: SessionPlanState | null
}) {
  const reduceMotion = useReducedMotionConfig()
  const ownState = useSessionPlanState(sessionId, status, providedState === undefined)
  const state = providedState !== undefined ? providedState : ownState

  return (
    <VisitPresence initial={false}>
      {state && (
        <motion.div
          key="plan"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reduceMotion ? 0 : 0.2, ease: EASE_OUT_QUART }}
          className="app-region-no-drag flex min-w-0 shrink items-center"
        >
          <Chip
            key={sessionId}
            sessionId={sessionId}
            plan={state.plan}
            items={state.items}
            tone={state.tone}
            ownTurn={state.ownTurn}
          />
        </motion.div>
      )}
    </VisitPresence>
  )
}

/**
 * The plan's steps wired to the live session stores, for the chip's popover and the header overflow.
 * Only this follows the thread, which changes on every streamed frame, so mount it only while open.
 */
export function PlanChipPopoverContent({
  sessionId,
  state,
  open,
  flat = false,
  onClose,
}: {
  sessionId: string
  state: Pick<SessionPlanState, 'plan' | 'items' | 'tone'> & { ownTurn?: boolean }
  open: boolean
  /** Drops the panel's own outer framing when another popover already frames it. */
  flat?: boolean
  onClose: () => void
}) {
  const threadState = useThreadsStore((s) => s.replicas[sessionId]?.state ?? null)
  const parentAgentId = useSessionsStore((s) => s.byId[sessionId]?.agentId ?? null)
  const lastTurnEndedAt = useSessionsStore((s) => s.byId[sessionId]?.lastTurn?.endedAt)
  const waitingBackground = threadState?.session.waitingBackground === true
  const { items, plan, tone, ownTurn = false } = state
  // Stopped time comes strictly from the plan's own turn endedAt and only when truly stopped.
  const stoppedAt =
    tone === 'ended' && ownTurn && !waitingBackground && typeof lastTurnEndedAt === 'number'
      ? lastTurnEndedAt
      : undefined

  const hasExplicitLinks = useMemo(
    () => items.some((item) => (item.sessionIds?.length ?? 0) > 0),
    [items],
  )
  const referencedIds = useMemo(() => {
    const ids = new Set<string>()
    if (hasExplicitLinks) {
      for (const item of items) {
        for (const id of item.sessionIds ?? []) ids.add(id)
      }
    } else {
      for (const id of collectPlanTurnChildIds(plan, threadState)) ids.add(id)
    }
    return [...ids]
  }, [hasExplicitLinks, items, plan, threadState])

  const relevantSummaries = useSessionsStore(
    useShallow((s): readonly SessionSummary[] => {
      if (hasExplicitLinks) {
        const out: SessionSummary[] = []
        for (const id of referencedIds) {
          const summary = s.byId[id]
          if (summary) out.push(summary)
        }
        return out.length > 0 ? out : EMPTY_SUMMARIES
      }
      const seen = new Set<string>()
      const out: SessionSummary[] = []
      for (const id of referencedIds) {
        const summary = s.byId[id]
        if (summary) {
          seen.add(summary.id)
          out.push(summary)
        }
      }
      if (out.length === 0) {
        for (const summary of childSummaries(s.byId, sessionId)) {
          if (!summary.prepared && !seen.has(summary.id)) {
            seen.add(summary.id)
            out.push(summary)
          }
        }
      }
      return out.length > 0 ? out : EMPTY_SUMMARIES
    }),
  )

  const sessionsById = useMemo(() => {
    const out: Record<string, SessionSummary> = {}
    for (const summary of relevantSummaries) out[summary.id] = summary
    return out
  }, [relevantSummaries])

  const stepTimes = useMemo(
    () => items.map((item, i) => stepTime(sessionId, item, i)),
    [sessionId, items],
  )

  const stepSessions = useMemo(
    () =>
      resolvePlanStepSessions({
        plan,
        threadState,
        sessionsById,
        parentSessionId: sessionId,
        stepTimes,
      }),
    [plan, threadState, sessionsById, sessionId, stepTimes],
  )

  return (
    <PlanPopoverBody
      items={items}
      stepTimes={stepTimes}
      stepSessions={stepSessions}
      parentAgentId={parentAgentId}
      tone={tone}
      stoppedAt={stoppedAt}
      open={open}
      flat={flat}
      onOpenSubagent={(child) => {
        onClose()
        openSession(child.id, child.projectPath)
      }}
    />
  )
}

function Chip({
  sessionId,
  plan,
  items,
  tone,
  ownTurn,
}: {
  sessionId: string
  plan: PlanEntry
  items: PlanItem[]
  tone: Tone
  ownTurn: boolean
}) {
  const { t } = useTranslation('session')
  const draw = useHeaderChip()
  const tier = useHeaderTier()
  const compactText = tier === 'narrow' || tier === 'xs'
  const reduceMotion = useReducedMotionConfig()
  const noHover = useNoHover()
  const phone = usePhoneWindow()
  // Desktop keeps hover previews (plus instant click-to-open); touch devices and web phone use click-only Popover.
  const tapToOpen = noHover || (isWeb && phone)
  const [open, setOpen] = useState(false)

  const total = items.length
  const doing = items.findIndex((item) => item.status === 'in_progress')
  const next = items.findIndex((item) => item.status === 'pending')
  // Which step it is on: the one in progress, else the next one to do, else the last.
  const index = doing >= 0 ? doing : next >= 0 ? next : total - 1
  const step = index + 1
  // The count is what is done, as the popover's header counts it.
  const done = items.filter((item) => item.status === 'completed').length
  const allDone = total > 0 && done === total
  const chipTone = allDone ? 'done' : tone
  const text = !allDone && (doing >= 0 || next >= 0) ? items[index]!.content : null
  const label =
    chipTone === 'waiting' && text
      ? t('planChip.labelWaiting', { step, total, content: text })
      : text
        ? t('planChip.label', { step, total, content: text })
        : t('planChip.labelDone', { total })

  const count =
    chipTone === 'waiting' ? t('planChip.waiting') : t('planChip.count', { step: done, total })
  const look: HeaderChip = { id: 'plan', label, tone, text: text ?? undefined, count }
  const ring = <PlanRing items={items} tone={tone} />

  const triggerBody = (
    <>
      {ring}
      {text && (
        // The step's text hides once the bar enters compact tiers, leaving the ring and count.
        <span className="ks-chip__text ks-plan-chip__text">
          {compactText ? (
            <span className="block min-w-0 max-w-full truncate">{text}</span>
          ) : (
            <VisitPresence initial={false} mode="popLayout">
              <motion.span
                key={text}
                initial={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: -4 }}
                transition={{ duration: reduceMotion ? 0 : 0.18, ease: EASE_OUT_QUART }}
                className="block min-w-0 max-w-full truncate"
              >
                {text}
              </motion.span>
            </VisitPresence>
          )}
        </span>
      )}
      {chipTone === 'waiting' ? (
        <span className="ks-plan-chip__ask ks-plan-chip__count">{count}</span>
      ) : (
        <span aria-hidden className="ks-chip__dim ks-plan-chip__count tabular">
          {count}
        </span>
      )}
    </>
  )

  const content = (
    <PlanChipPopoverContent
      sessionId={sessionId}
      state={{ plan, items, tone, ownTurn }}
      open={open}
      onClose={() => setOpen(false)}
    />
  )

  const popoverClassName =
    'ks-plan-pop app-region-no-drag w-[calc(320px*var(--ui-scale))] max-w-[calc(100vw-24px)] gap-0 overflow-hidden rounded-card p-0'

  if (tapToOpen) {
    return (
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          aria-label={label}
          data-testid="plan-chip-trigger"
          render={draw(<button type="button" />, look, ring)}
          className="ks-chip ks-plan-chip"
          data-tone={chipTone}
        >
          {triggerBody}
        </PopoverTrigger>
        <PopoverContent
          align="end"
          alignOffset={0}
          sideOffset={8}
          collisionPadding={8}
          className={popoverClassName}
        >
          {content}
        </PopoverContent>
      </Popover>
    )
  }

  return (
    <HoverCard open={open} onOpenChange={setOpen}>
      <HoverCardTrigger
        delay={200}
        closeDelay={200}
        aria-label={label}
        data-testid="plan-chip-trigger"
        render={draw(
          <button
            type="button"
            onClick={() => {
              if (!open) setOpen(true)
            }}
          />,
          look,
          ring,
        )}
        className="ks-chip ks-plan-chip"
        data-tone={chipTone}
      >
        {triggerBody}
      </HoverCardTrigger>
      <HoverCardContent
        align="end"
        alignOffset={0}
        sideOffset={8}
        collisionPadding={8}
        className={popoverClassName}
      >
        {content}
      </HoverCardContent>
    </HoverCard>
  )
}

/** The plan's steps panel, inside the top-bar PlanChip popover/hover-card and the header overflow. */
export function PlanPopoverBody({
  items,
  stepTimes,
  stepSessions,
  parentAgentId,
  tone,
  stoppedAt,
  open,
  flat = false,
  onOpenSubagent,
}: {
  items: readonly PlanItem[]
  stepTimes: ReadonlyArray<{ startedAt?: number; durationMs?: number }>
  stepSessions: readonly (readonly SessionSummary[])[]
  parentAgentId: SessionSummary['agentId'] | null
  tone: Tone
  /** Epoch ms when the plan's turn ended, when known. */
  stoppedAt?: number
  open: boolean
  /** Drops the panel's own outer framing when another popover already frames it. */
  flat?: boolean
  onOpenSubagent: (child: SessionSummary) => void
}) {
  const flatLinked = useMemo(() => {
    const seen = new Set<string>()
    const out: SessionSummary[] = []
    for (const list of stepSessions) {
      for (const child of list) {
        if (!seen.has(child.id)) {
          seen.add(child.id)
          out.push(child)
        }
      }
    }
    return out
  }, [stepSessions])

  const linkedIds = useMemo(() => flatLinked.map((child) => child.id), [flatLinked])
  const digests = useSubagentDigests(linkedIds)

  // Lazily fetch finished subagent digests only while the popover is visible.
  useEffect(() => {
    if (!open || flatLinked.length === 0) return
    const replicas = useThreadsStore.getState().replicas
    for (const child of flatLinked) {
      const status = familyMemberStatus(child, false)
      const active =
        status === 'running' ||
        status === 'starting' ||
        status === 'waiting' ||
        status === 'background'
      if (active || replicas[child.id]?.state) continue
      void readSubagent({ id: child.id, status: child.status, updatedAt: child.updatedAt })
    }
  }, [open, flatLinked])

  // Tick once a second only while open and at least one step or sub-session displays a live timer.
  const hasLiveStep =
    open &&
    tone === 'running' &&
    items.some((item, i) => item.status === 'in_progress' && stepTimes[i]?.startedAt !== undefined)
  const hasLiveSubsession =
    open &&
    flatLinked.some((child) => {
      const status = familyMemberStatus(child, false)
      return status === 'running' || status === 'starting' || status === 'background'
    })
  const ticking = hasLiveStep || hasLiveSubsession
  const getTime = ticking ? secondsTime : noTime
  const now = useSyncExternalStore(ticking ? subscribeSeconds : noSubscribe, getTime, getTime)

  return (
    <PlanPanel
      items={items}
      stepTimes={stepTimes}
      stepSessions={stepSessions}
      digests={digests}
      parentAgentId={parentAgentId}
      tone={tone}
      stoppedAt={stoppedAt}
      now={now}
      open={open}
      flat={flat}
      onOpenSubagent={onOpenSubagent}
    />
  )
}

function planRingStep(item: PlanItem, tone: Tone): RingStep {
  if (item.status === 'completed') {
    return { state: 'done', look: 'stroke-(--status-dot-live)' }
  }
  if (item.status === 'in_progress') {
    if (tone === 'waiting') {
      return { state: 'needs_you', look: 'stroke-attention-dot' }
    }
    if (tone === 'ended') {
      return { state: 'off', look: 'stroke-(--shell-faint)' }
    }
    return { state: 'running', look: 'stroke-control-on' }
  }
  return { state: 'waiting', look: 'stroke-border-default' }
}

/** A plan's steps as a continuous ring colored by state, replaceable by themes via `ui.steps`. */
export function PlanRing({
  items,
  tone = 'running',
  size = 14,
  className,
}: {
  items: readonly PlanItem[]
  tone?: Tone
  size?: number
  className?: string
}) {
  const steps = useMemo(() => items.map((item) => planRingStep(item, tone)), [items, tone])
  return <StepRing steps={steps} look="track" size={size} className={className} />
}
