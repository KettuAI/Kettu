import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { SessionSummary } from '@shared/agent-host'
import {
  collectPlanTurnChildIds,
  resolvePlanStepSessions,
  subagentDisplayLabel,
} from '@shared/plan-subagents'
import type { PlanEntry, PlanItem, SessionStatus } from '@shared/thread'
import {
  AgentTrail,
  type TrailStep,
  type TrailSubstep,
} from '@renderer/components/affect/agent-trail'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@renderer/components/ui/hover-card'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { usePhoneWindow } from '@renderer/features/shell/narrow'
import { useNoHover } from '@renderer/hooks/use-no-hover'
import { shortDuration } from '@renderer/lib/format'
import { isWeb } from '@renderer/lib/platform'
import { secondsTime, subscribeSeconds } from '@renderer/lib/use-now'
import { agentName } from '@renderer/stores/agents'
import {
  childSummaries,
  hostOfSession,
  sessionTitle,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { openSession } from '@renderer/stores/view'
import { stepTime } from './plan-times'
import { familyMemberStatus, type FamilyMemberStatus } from './session-family-model'
import {
  useSessionPlanState,
  type SessionPlanState,
  type SessionPlanTone,
} from './session-header-hooks'
import {
  progressOf,
  readSubagent,
  useSubagentDigests,
  type SubagentDigest,
} from './subagent/progress'

const EASE_OUT_QUART = [0.165, 0.84, 0.44, 1] as const
const EMPTY_SUMMARIES: readonly SessionSummary[] = Object.freeze([])

const noSubscribe = () => () => {}
const noTime = () => 0

/** The plan's own turn running, that turn waiting for the user, or no longer its turn. */
type Tone = SessionPlanTone

type SubagentDisplayTone = 'running' | 'waiting' | 'background' | 'failed' | 'done'

function subagentTone(status: FamilyMemberStatus): SubagentDisplayTone {
  switch (status) {
    case 'waiting':
      return 'waiting'
    case 'error':
    case 'auth':
      return 'failed'
    case 'running':
    case 'starting':
      return 'running'
    case 'background':
      return 'background'
    case 'unread':
    case 'idle':
      return 'done'
  }
}

function subagentElapsedMs(
  child: Pick<SessionSummary, 'status' | 'origin' | 'createdAt' | 'updatedAt'>,
  digest: SubagentDigest | null,
  now: number,
): number | null {
  const progress = progressOf(child, digest, now)
  if (progress.running) {
    return now > 0 ? progress.elapsedMs : null
  }
  if (progress.elapsedMs !== null) return progress.elapsedMs
  if (child.origin === 'subagent' && child.updatedAt > child.createdAt) {
    return child.updatedAt - child.createdAt
  }
  return null
}

/**
 * The session's plan in its top bar: a ring with a segment per step, the current step and which
 * step it is; pointing or clicking opens the steps as a trail, where a step's subagents or child
 * sessions branch off it and open from there. It leaves once every step is done and its turn ended.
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
  const reduceMotion = useReducedMotion()
  const ownState = useSessionPlanState(sessionId, status, providedState === undefined)
  const state = providedState !== undefined ? providedState : ownState

  return (
    <AnimatePresence initial={false}>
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
          />
        </motion.div>
      )}
    </AnimatePresence>
  )
}

/** Standalone plan step list wired to the live session stores, shared with the header overflow popover. */
export function PlanChipPopoverContent({
  sessionId,
  state,
  open,
  onClose,
}: {
  sessionId: string
  state: SessionPlanState
  open: boolean
  onClose: () => void
}) {
  const threadState = useThreadsStore((s) => s.replicas[sessionId]?.state ?? null)
  const parentAgentId = useSessionsStore((s) => s.byId[sessionId]?.agentId ?? null)
  const { items, plan, tone } = state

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
      open={open}
      flat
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
}: {
  sessionId: string
  plan: PlanEntry
  items: PlanItem[]
  tone: Tone
}) {
  const { t } = useTranslation('session')
  const reduceMotion = useReducedMotion()
  const noHover = useNoHover()
  const phone = usePhoneWindow()
  // Desktop keeps hover previews (plus instant click-to-open); touch devices and web phone use click-only Popover.
  const tapToOpen = noHover || (isWeb && phone)
  const [open, setOpen] = useState(false)

  const threadState = useThreadsStore((s) => s.replicas[sessionId]?.state ?? null)
  const parentAgentId = useSessionsStore((s) => s.byId[sessionId]?.agentId ?? null)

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

  // Select only sessions relevant to this plan so unrelated session updates do not re-render the header.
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
          seen.add(id)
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

  const total = items.length
  const doing = items.findIndex((item) => item.status === 'in_progress')
  const next = items.findIndex((item) => item.status === 'pending')
  // Which step it is on: the one in progress, else the next one to do, else the last.
  const index = doing >= 0 ? doing : next >= 0 ? next : total - 1
  const step = index + 1
  // The count is what is done, as the popover's header counts it.
  const done = items.filter((item) => item.status === 'completed').length
  const text = doing >= 0 || next >= 0 ? items[index]!.content : null
  const label = text
    ? t('planChip.label', { step, total, content: text })
    : t('planChip.labelDone', { total })

  const triggerBody = (
    <>
      <PlanRing items={items} />
      {text && (
        // The step's text hides once the bar enters compact tiers, leaving the ring and count.
        <span className="ks-chip__text ks-plan-chip__text">
          <AnimatePresence initial={false} mode="popLayout">
            <motion.span
              key={text}
              initial={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: -4 }}
              transition={{ duration: 0.18, ease: EASE_OUT_QUART }}
              className="block truncate"
            >
              {text}
            </motion.span>
          </AnimatePresence>
        </span>
      )}
      <span aria-hidden className="ks-chip__dim ks-plan-chip__count tabular">
        {t('planChip.count', { step: done, total })}
      </span>
    </>
  )

  const handleOpenSubagent = (child: SessionSummary) => {
    setOpen(false)
    openSession(child.id, child.projectPath)
  }

  const content = (
    <PlanPopoverBody
      items={items}
      stepTimes={stepTimes}
      stepSessions={stepSessions}
      parentAgentId={parentAgentId}
      tone={tone}
      open={open}
      onOpenSubagent={handleOpenSubagent}
    />
  )

  const popoverClassName =
    'ks-plan-pop app-region-no-drag w-[380px] max-w-[calc(100vw-24px)] bg-transparent p-0 shadow-none'

  if (tapToOpen) {
    return (
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          aria-label={label}
          render={<button type="button" />}
          className="ks-chip ks-plan-chip"
          data-tone={tone}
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
        render={
          <button
            type="button"
            onClick={() => {
              if (!open) setOpen(true)
            }}
          />
        }
        className="ks-chip ks-plan-chip"
        data-tone={tone}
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

/** The plan's steps as one trail, inside the top-bar PlanChip popover/hover-card and the header overflow. */
export function PlanPopoverBody({
  items,
  stepTimes,
  stepSessions,
  parentAgentId,
  tone,
  open,
  flat = false,
  onOpenSubagent,
}: {
  items: readonly PlanItem[]
  stepTimes: ReadonlyArray<{ startedAt?: number; durationMs?: number }>
  stepSessions: readonly (readonly SessionSummary[])[]
  parentAgentId: SessionSummary['agentId'] | null
  tone: Tone
  open: boolean
  /** Drops the trail's own card when another panel already frames it. */
  flat?: boolean
  onOpenSubagent: (child: SessionSummary) => void
}) {
  const { t } = useTranslation('session')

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

  // The trail times the plan's own running step; this clock only ticks running subagents.
  const ticking =
    open &&
    flatLinked.some((child) => {
      const status = familyMemberStatus(child, false)
      return status === 'running' || status === 'starting' || status === 'waiting'
    })
  const getTime = ticking ? secondsTime : noTime
  const now = useSyncExternalStore(ticking ? subscribeSeconds : noSubscribe, getTime, getTime)

  const fallbackSubagent = t('subagent.fallbackTitle')

  const subagentStep = (child: SessionSummary): TrailSubstep => {
    const status = familyMemberStatus(child, false)
    const subTone = subagentTone(status)
    const label = subagentDisplayLabel(child, fallbackSubagent, sessionTitle(child))
    const childAgent = agentName(child.agentId, hostOfSession(child))
    const showAgent = parentAgentId !== null && child.agentId !== parentAgentId && childAgent !== ''
    const elapsedMs = subagentElapsedMs(child, digests[child.id]?.digest ?? null, now)
    const statusText = t(`planChip.subagentStatus.${subTone}`)
    const detail =
      elapsedMs !== null && elapsedMs > 0
        ? `${statusText} \u00b7 ${shortDuration(elapsedMs)}`
        : statusText
    return {
      id: child.id,
      title: showAgent ? `${label} (${childAgent})` : label,
      state: subTone === 'done' || subTone === 'failed' ? 'done' : 'running',
      detail,
      label: `${t('planChip.openSubagent', { title: label })} (${detail})`,
      onSelect: () => onOpenSubagent(child),
    }
  }

  const steps = items.map((item, i): TrailStep => {
    const timing = stepTimes[i]
    const linked = stepSessions[i] ?? EMPTY_SUMMARIES
    // An unfinished step whose turn ended is not running any more, so it shows as still to do.
    const state =
      item.status === 'completed'
        ? 'done'
        : item.status === 'in_progress' && tone === 'running'
          ? 'running'
          : item.status === 'in_progress' && tone === 'waiting'
            ? 'waiting'
            : 'pending'
    return {
      id: `${i}:${item.content}`,
      title: item.content,
      state,
      // The waiting step's turn waits for the user's answer, which the trail marks as a gate.
      gate: state === 'waiting' || undefined,
      duration:
        state === 'done' && timing?.durationMs !== undefined
          ? shortDuration(timing.durationMs)
          : undefined,
      startedAt: state === 'running' ? timing?.startedAt : undefined,
      substeps: linked.length > 0 ? linked.map(subagentStep) : undefined,
    }
  })

  return (
    <div data-testid="plan-popover-body">
      <AgentTrail
        steps={steps}
        title={t('planChip.title')}
        formatTime={shortDuration}
        className={
          flat ? 'ks-plan-trail ks-plan-trail--flat scrollbar-thin' : 'ks-plan-trail scrollbar-thin'
        }
        labels={{
          title: t('planChip.title'),
          running: t('planChip.trail.running'),
          waiting: t('planChip.trail.waiting'),
          failed: t('planChip.trail.failed'),
          done: t('planChip.trail.done'),
          pending: t('planChip.trail.pending'),
          empty: t('planChip.trail.empty'),
          untitled: t('planChip.trail.untitled'),
          earlier: t('planChip.trail.earlier'),
          more: t('planChip.trail.more'),
          fewer: t('planChip.trail.fewer'),
          count: t('planChip.trail.count'),
        }}
      />
    </div>
  )
}

/** A segment per step, clockwise from the top; past twelve steps they join into one ring. */
export function PlanRing({ items }: { items: PlanItem[] }) {
  const count = items.length
  const gap = count > 12 ? 0 : 0.18
  return (
    <svg aria-hidden viewBox="0 0 16 16" width="14" height="14" className="ks-plan-ring">
      {items.map((item, i) => {
        if (count === 1) {
          return <circle key={i} cx="8" cy="8" r="6" data-status={item.status} />
        }
        const a0 = (i / count) * 2 * Math.PI - Math.PI / 2 + gap
        const a1 = ((i + 1) / count) * 2 * Math.PI - Math.PI / 2 - gap
        const p = (a: number) =>
          `${(8 + 6 * Math.cos(a)).toFixed(2)} ${(8 + 6 * Math.sin(a)).toFixed(2)}`
        return (
          <path
            key={i}
            d={`M${p(a0)} A6 6 0 ${a1 - a0 > Math.PI ? 1 : 0} 1 ${p(a1)}`}
            data-status={item.status}
          />
        )
      })}
    </svg>
  )
}
