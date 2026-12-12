import { useEffect, useId, useMemo, useState, useSyncExternalStore } from 'react'
import {
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowUpRight01Icon,
  CheckmarkCircle02Icon,
  CircleIcon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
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
import { AgentColorDot } from '@renderer/components/agents/agent-mark'
import { useAgentDot } from '@renderer/components/agents/use-agent-dot'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@renderer/components/ui/hover-card'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { usePhoneWindow } from '@renderer/features/shell/narrow'
import { useNoHover } from '@renderer/hooks/use-no-hover'
import { shortDuration } from '@renderer/lib/format'
import { isWeb } from '@renderer/lib/platform'
import { secondsTime, subscribeSeconds } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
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
import { BackgroundDots, TurnDots } from './turn-dots'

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
 * step it is; pointing or clicking opens the step list where steps linked to subagents or child
 * sessions jump directly to them. It leaves once every step is done and its turn ended.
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

  const hasAnyLinked = stepSessions.some((list) => list.length > 0)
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

  const popoverClassName = cn(
    'ks-plan-pop app-region-no-drag overflow-hidden p-0',
    hasAnyLinked
      ? 'w-[420px] max-w-[min(440px,calc(100vw-24px))]'
      : 'w-max max-w-[min(420px,calc(100vw-24px))] min-w-60',
  )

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

/** Interactive plan step list rendered inside the top-bar PlanChip popover/hover-card. */
export function PlanPopoverBody({
  items,
  stepTimes,
  stepSessions,
  parentAgentId,
  tone,
  open,
  onOpenSubagent,
}: {
  items: readonly PlanItem[]
  stepTimes: ReadonlyArray<{ startedAt?: number; durationMs?: number }>
  stepSessions: readonly (readonly SessionSummary[])[]
  parentAgentId: SessionSummary['agentId'] | null
  tone: Tone
  open: boolean
  onOpenSubagent: (child: SessionSummary) => void
}) {
  const { t } = useTranslation('session')
  const listIdPrefix = useId()
  const [toggledSteps, setToggledSteps] = useState<Record<string, boolean>>({})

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

  const total = items.length
  const doneCount = items.filter((item) => item.status === 'completed').length
  const doing = items.findIndex((item) => item.status === 'in_progress')
  const allDone = doneCount === total && total > 0
  const hasAnyLinked = flatLinked.length > 0

  const hasRunningSubagent =
    open &&
    flatLinked.some((child) => {
      const status = familyMemberStatus(child, false)
      return status === 'running' || status === 'starting' || status === 'waiting'
    })
  const hasClockedStep =
    open && tone === 'running' && doing >= 0 && stepTimes[doing]?.startedAt !== undefined
  const ticking = hasRunningSubagent || hasClockedStep
  const getTime = ticking ? secondsTime : noTime
  const now = useSyncExternalStore(ticking ? subscribeSeconds : noSubscribe, getTime, getTime)

  const progressText = allDone
    ? t('planChip.metaDone', { done: doneCount, total })
    : doing >= 0
      ? t('planChip.metaRunning', { step: doing + 1, total })
      : t('planChip.metaProgress', { done: doneCount, total })
  const metaText = hasAnyLinked ? `${progressText} \u00b7 ${t('planChip.jumpHint')}` : progressText
  const fallbackSubagent = t('subagent.fallbackTitle')

  return (
    <div data-testid="plan-popover-body">
      <div className="ks-plan-pop__head">
        <span>{t('planChip.title')}</span>
        <span className="ks-plan-pop__meta tabular">{metaText}</span>
      </div>
      <ol className="ks-plan-steps scrollbar-thin" aria-label={t('planChip.title')}>
        {items.map((item, i) => {
          const linked = stepSessions[i] ?? EMPTY_SUMMARIES
          const timing = stepTimes[i]
          const stepKey = `${i}:${item.content}`
          const singleChild = linked.length === 1 ? linked[0]! : null
          const multiChildren = linked.length > 1 ? linked : null
          const expanded = multiChildren
            ? (toggledSteps[stepKey] ?? item.status === 'in_progress')
            : false
          const sublistId = `${listIdPrefix}-sub-${i}`

          const stepTimeText =
            linked.length === 0
              ? item.status === 'completed' && timing?.durationMs !== undefined
                ? shortDuration(timing.durationMs)
                : item.status === 'in_progress' &&
                    tone === 'running' &&
                    timing?.startedAt !== undefined &&
                    now > 0
                  ? shortDuration(Math.max(0, now - timing.startedAt))
                  : null
              : null

          const stepIcon = (
            <span className="ks-plan-step__icon" data-status={item.status} aria-hidden>
              {item.status === 'completed' ? (
                <HugeiconsIcon icon={CheckmarkCircle02Icon} size={15} strokeWidth={1.9} />
              ) : item.status === 'in_progress' ? (
                <TurnDots phase="working" still={tone !== 'running'} />
              ) : (
                <HugeiconsIcon icon={CircleIcon} size={15} strokeWidth={1.9} />
              )}
            </span>
          )

          if (singleChild) {
            const chipName = subagentDisplayLabel(
              singleChild,
              fallbackSubagent,
              sessionTitle(singleChild),
            )
            const openLabel = t('planChip.openSubagent', { title: chipName })
            return (
              <li
                key={stepKey}
                className="ks-plan-item"
                aria-current={item.status === 'in_progress' ? 'step' : undefined}
              >
                <button
                  type="button"
                  className="ks-plan-step"
                  data-status={item.status}
                  data-clickable=""
                  data-testid={`plan-step-${i}`}
                  aria-label={`${item.content} — ${openLabel}`}
                  title={openLabel}
                  onClick={() => onOpenSubagent(singleChild)}
                >
                  {stepIcon}
                  <span className="ks-plan-step__title" dir="auto" title={item.content}>
                    {item.content}
                  </span>
                  <span className="ks-plan-subchip" data-testid={`plan-step-chip-${i}`}>
                    <span className="ks-plan-subchip__label" dir="auto">
                      {chipName}
                    </span>
                    <HugeiconsIcon
                      icon={ArrowUpRight01Icon}
                      size={12}
                      strokeWidth={1.9}
                      aria-hidden
                    />
                  </span>
                </button>
              </li>
            )
          }

          if (multiChildren) {
            const toggleLabel = t('planChip.toggleSubagents', {
              count: multiChildren.length,
              step: item.content,
            })
            return (
              <li
                key={stepKey}
                className="ks-plan-item"
                aria-current={item.status === 'in_progress' ? 'step' : undefined}
              >
                <button
                  type="button"
                  className="ks-plan-step"
                  data-status={item.status}
                  data-clickable=""
                  data-testid={`plan-step-${i}`}
                  aria-expanded={expanded}
                  aria-controls={sublistId}
                  aria-label={toggleLabel}
                  onClick={() =>
                    setToggledSteps((prev) => ({
                      ...prev,
                      [stepKey]: !expanded,
                    }))
                  }
                >
                  {stepIcon}
                  <span className="ks-plan-step__title" dir="auto" title={item.content}>
                    {item.content}
                  </span>
                  <span
                    className="ks-plan-subchip"
                    data-expanded={expanded ? '' : undefined}
                    data-testid={`plan-step-chip-${i}`}
                  >
                    <span className="ks-plan-subchip__label tabular">
                      {t('planChip.subagentCount', { count: multiChildren.length })}
                    </span>
                    <span className="ks-plan-subchip__chevron" aria-hidden>
                      <HugeiconsIcon icon={ArrowDown01Icon} size={12} strokeWidth={1.9} />
                    </span>
                  </span>
                </button>
                {expanded && (
                  <div
                    id={sublistId}
                    role="list"
                    className="ks-plan-sublist"
                    data-testid={`plan-step-sublist-${i}`}
                  >
                    {multiChildren.map((child) => (
                      <SubagentStepRow
                        key={child.id}
                        child={child}
                        parentAgentId={parentAgentId}
                        digest={digests[child.id]?.digest ?? null}
                        now={now}
                        fallbackSubagent={fallbackSubagent}
                        onSelect={() => onOpenSubagent(child)}
                      />
                    ))}
                  </div>
                )}
              </li>
            )
          }

          const staticTitle =
            item.status !== 'pending'
              ? `${item.content} \u00b7 ${t('planChip.mainSessionHint')}`
              : item.content

          return (
            <li
              key={stepKey}
              className="ks-plan-item"
              aria-current={item.status === 'in_progress' ? 'step' : undefined}
            >
              <div
                className="ks-plan-step"
                data-status={item.status}
                data-testid={`plan-step-${i}`}
                title={staticTitle}
              >
                {stepIcon}
                <span className="ks-plan-step__title" dir="auto">
                  {item.content}
                </span>
                {stepTimeText && <span className="ks-plan-step__time tabular">{stepTimeText}</span>}
              </div>
            </li>
          )
        })}
      </ol>
    </div>
  )
}

function SubagentStepRow({
  child,
  parentAgentId,
  digest,
  now,
  fallbackSubagent,
  onSelect,
}: {
  child: SessionSummary
  parentAgentId: SessionSummary['agentId'] | null
  digest: SubagentDigest | null
  now: number
  fallbackSubagent: string
  onSelect: () => void
}) {
  const { t } = useTranslation('session')
  const status = familyMemberStatus(child, false)
  const tone = subagentTone(status)
  const label = subagentDisplayLabel(child, fallbackSubagent, sessionTitle(child))
  const childHostId = hostOfSession(child)
  const childAgent = agentName(child.agentId, childHostId)
  const childDot = useAgentDot(child.agentId, childHostId)
  const showAgent = parentAgentId !== null && child.agentId !== parentAgentId && childAgent !== ''

  const statusText = t(`planChip.subagentStatus.${tone}`)
  const elapsedMs = subagentElapsedMs(child, digest, now)
  const durationText = elapsedMs !== null && elapsedMs > 0 ? shortDuration(elapsedMs) : null
  const stateText = durationText ? `${statusText} \u00b7 ${durationText}` : statusText
  const accessibleName = t('planChip.openSubagent', { title: label })

  return (
    <div role="listitem">
      <button
        type="button"
        className="ks-plan-subrow"
        data-testid={`plan-subrow-${child.id}`}
        aria-label={`${accessibleName} (${stateText})`}
        title={showAgent ? `${label} · ${childAgent}` : label}
        onClick={onSelect}
      >
        <span className="ks-plan-subrow__icon" aria-hidden>
          {status === 'waiting' ? (
            <span className="size-2 rounded-full bg-attention-dot shadow-[0_0_0_2px_var(--attention-halo)]" />
          ) : tone === 'failed' ? (
            <HugeiconsIcon
              icon={AlertCircleIcon}
              size={14}
              strokeWidth={1.9}
              className="text-danger"
            />
          ) : status === 'starting' ? (
            <TurnDots phase="thinking" />
          ) : tone === 'running' ? (
            <TurnDots phase="working" />
          ) : tone === 'background' ? (
            <BackgroundDots />
          ) : (
            <HugeiconsIcon
              icon={CheckmarkCircle02Icon}
              size={14}
              strokeWidth={1.9}
              className="text-success"
            />
          )}
        </span>
        <span className="ks-plan-subrow__title" dir="auto">
          {label}
          {showAgent && (
            <span className="ks-plan-subrow__agent">
              {' '}
              (
              {childDot && (
                <AgentColorDot color={childDot} size={5} className="mr-1 align-middle" />
              )}
              {childAgent})
            </span>
          )}
        </span>
        <span className="ks-plan-subrow__state tabular" data-tone={tone}>
          <span>{stateText}</span>
          <HugeiconsIcon icon={ArrowUpRight01Icon} size={12} strokeWidth={1.9} aria-hidden />
        </span>
      </button>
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
