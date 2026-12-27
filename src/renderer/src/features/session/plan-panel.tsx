import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight01Icon, Cancel01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { subagentDisplayLabel } from '@shared/plan-subagents'
import type { PlanItem } from '@shared/thread'
import { GlideList } from '@renderer/components/glide-list'
import { compactDuration, longAgo } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { agentName } from '@renderer/stores/agents'
import { hostOfSession, sessionTitle } from '@renderer/stores/sessions'
import { familyMemberStatus, type FamilyMemberStatus } from './session-family-model'
import type { SessionPlanTone } from './session-header-hooks'
import { progressOf, type SubagentDigestOf } from './subagent/progress'
import { BackgroundDots, TurnDots } from './turn-dots'

/** Plans longer than this fold their leading completed steps into one summary row. */
const FOLD_OVER = 8
/** Sub-sessions shown under a step before folding the rest behind an expand row (only past 4). */
const KIDS_SHOWN = 3

const EMPTY_SUMMARIES: readonly SessionSummary[] = Object.freeze([])

export type PlanStepState = 'done' | 'running' | 'waiting' | 'ended' | 'pending'
export type PlanSubsessionTone = 'running' | 'waiting' | 'background' | 'failed' | 'done'

const SUBSESSION_URGENCY: Record<PlanSubsessionTone, number> = {
  waiting: 0,
  failed: 1,
  running: 2,
  background: 2,
  done: 3,
}

function planStepState(item: PlanItem, tone: SessionPlanTone): PlanStepState {
  if (item.status === 'completed') return 'done'
  if (item.status === 'in_progress') return tone
  return 'pending'
}

function planSubsessionTone(status: FamilyMemberStatus): PlanSubsessionTone {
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

function subsessionElapsedMs(
  child: Pick<SessionSummary, 'status' | 'origin' | 'createdAt' | 'updatedAt'>,
  digest: SubagentDigestOf['digest'],
  now: number,
  tone: PlanSubsessionTone,
): number | null {
  const progress = progressOf(child, digest, now)
  if (progress.running) {
    return now > 0 ? progress.elapsedMs : null
  }
  if (tone === 'background' && now > 0 && child.createdAt > 0) {
    return Math.max(0, now - child.createdAt)
  }
  if (progress.elapsedMs !== null) return progress.elapsedMs
  if (child.origin === 'subagent' && child.updatedAt > child.createdAt) {
    return child.updatedAt - child.createdAt
  }
  return null
}

/** Tick02Icon path with `pathLength={1}` so CSS `stroke-dashoffset` draws the check on completion. */
function TickSvg({ className }: { className: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M5 14L8.5 17.5L19 6.5" pathLength={1} />
    </svg>
  )
}

function StepMark({ state }: { state: PlanStepState }) {
  return (
    <span className="ks-plan-mk" data-k={state} aria-hidden>
      <i className="ks-plan-mk__rest" />
      <i className="ks-plan-mk__ask" />
      <TurnDots
        phase="working"
        still={state !== 'running'}
        className="ks-plan-mk__dots ks-plan-dots"
      />
      <TickSvg className="ks-plan-mk__tick" />
    </span>
  )
}

function SubsessionMark({ tone }: { tone: PlanSubsessionTone }) {
  const markState = tone === 'failed' ? 'error' : tone
  return (
    <span className="ks-plan-mk" data-k={markState} aria-hidden>
      <i className="ks-plan-mk__ask" />
      {tone === 'background' ? (
        <BackgroundDots className="ks-plan-mk__dots ks-plan-dots ks-plan-dots--bg" />
      ) : (
        <TurnDots
          phase="working"
          still={tone !== 'running'}
          className="ks-plan-mk__dots ks-plan-dots"
        />
      )}
      <TickSvg className="ks-plan-mk__tick" />
      {tone === 'failed' && (
        <HugeiconsIcon
          icon={Cancel01Icon}
          strokeWidth={2}
          className="ks-plan-mk__fail"
          aria-hidden
        />
      )}
    </span>
  )
}

function Chevron({ className }: { className?: string }) {
  return (
    <HugeiconsIcon
      icon={ArrowRight01Icon}
      strokeWidth={1.9}
      className={cn('ks-plan-chev', className)}
      aria-hidden
    />
  )
}

interface SubsessionView {
  child: SessionSummary
  tone: PlanSubsessionTone
  title: string
  agentLabel: string
  elapsedMs: number | null
}

export interface PlanPanelProps {
  items: readonly PlanItem[]
  stepTimes: ReadonlyArray<{ startedAt?: number; durationMs?: number }>
  stepSessions: readonly (readonly SessionSummary[])[]
  digests: Readonly<Record<string, SubagentDigestOf>>
  parentAgentId: SessionSummary['agentId'] | null
  tone: SessionPlanTone
  /** Epoch ms when the plan's turn ended, when known; never substituted with another timestamp. */
  stoppedAt?: number
  /** Current seconds clock (ms), used while active steps or sub-sessions are ticking. */
  now: number
  open: boolean
  /** Drops the panel's own outer framing when rendered inside another popover (e.g. `+N`). */
  flat?: boolean
  onOpenSubagent: (child: SessionSummary) => void
}

/**
 * Kettu's plan panel: header with title, muted step count, prioritized right-hand fact and a
 * segmented 6 px status meter over a hairline, followed by the scrollable step list with gliding
 * hover on interactive rows, leading-step folding, and linked sub-sessions.
 */
export function PlanPanel({
  items,
  stepTimes,
  stepSessions,
  digests,
  parentAgentId,
  tone,
  stoppedAt,
  now,
  open,
  flat = false,
  onOpenSubagent,
}: PlanPanelProps) {
  const { t } = useTranslation('session')
  const minute = useNow()
  const scrollRef = useRef<HTMLDivElement>(null)
  const [earlyOpen, setEarlyOpen] = useState(false)
  const [openKids, setOpenKids] = useState<Record<string, boolean>>({})
  const [openMore, setOpenMore] = useState<Record<string, boolean>>({})

  const total = items.length
  const states = useMemo(() => items.map((item) => planStepState(item, tone)), [items, tone])
  const doneCount = useMemo(() => states.filter((s) => s === 'done').length, [states])
  const allDone = total > 0 && doneCount === total
  const effectiveTone = allDone ? 'done' : tone

  // Only a contiguous completed prefix at the start of a >8-step plan folds, leaving its last
  // finished step visible so its tick is seen.
  const foldCount = useMemo(() => {
    if (total <= FOLD_OVER) return 0
    let leadingDone = 0
    while (leadingDone < total && items[leadingDone]!.status === 'completed') leadingDone++
    return leadingDone > 2 ? leadingDone - 1 : 0
  }, [items, total])

  const fallbackSubagent = t('subagent.fallbackTitle')

  const subsessionViewsByStep = useMemo(() => {
    return items.map((_, i): SubsessionView[] => {
      const linked = stepSessions[i] ?? EMPTY_SUMMARIES
      return linked.map((child) => {
        const status = familyMemberStatus(child, false)
        const subTone = planSubsessionTone(status)
        const title = subagentDisplayLabel(child, fallbackSubagent, sessionTitle(child))
        const childAgent = agentName(child.agentId, hostOfSession(child))
        const agentLabel =
          parentAgentId !== null && child.agentId !== parentAgentId && childAgent !== ''
            ? childAgent
            : ''
        const elapsedMs = subsessionElapsedMs(
          child,
          digests[child.id]?.digest ?? null,
          now,
          subTone,
        )
        return { child, tone: subTone, title, agentLabel, elapsedMs }
      })
    })
  }, [items, stepSessions, fallbackSubagent, parentAgentId, digests, now])

  // Deduplicated counts of linked sub-sessions that wait on the user or failed; failed ones only
  // count under unfinished steps, while finished steps keep their row mark alone.
  const { waitingKids, failedKids } = useMemo(() => {
    const seenWaiting = new Set<string>()
    const seenFailed = new Set<string>()
    for (let i = 0; i < subsessionViewsByStep.length; i++) {
      const stepDone = items[i]?.status === 'completed'
      for (const view of subsessionViewsByStep[i]!) {
        if (view.tone === 'waiting') seenWaiting.add(view.child.id)
        else if (view.tone === 'failed' && !stepDone) seenFailed.add(view.child.id)
      }
    }
    return { waitingKids: seenWaiting.size, failedKids: seenFailed.size }
  }, [items, subsessionViewsByStep])

  // Total time is shown only when at least one step finished and every finished step has a known duration.
  const totalTimeText = useMemo(() => {
    if (doneCount === 0) return ''
    let sumMs = 0
    for (let i = 0; i < total; i++) {
      const state = states[i]
      const timing = stepTimes[i]
      if (state === 'done') {
        if (timing?.durationMs === undefined) return ''
        sumMs += timing.durationMs
      } else if (state === 'running' && timing?.startedAt !== undefined && now > 0) {
        sumMs += Math.max(0, now - timing.startedAt)
      }
    }
    return compactDuration(sumMs)
  }, [doneCount, total, states, stepTimes, now])

  // Folded prefix time is likewise shown only when every folded step's duration is known.
  const foldedTimeText = useMemo(() => {
    if (foldCount === 0) return ''
    let sumMs = 0
    for (let i = 0; i < foldCount; i++) {
      const durationMs = stepTimes[i]?.durationMs
      if (durationMs === undefined) return ''
      sumMs += durationMs
    }
    return compactDuration(sumMs)
  }, [foldCount, stepTimes])

  // Header right-hand fact, taking the first condition that applies:
  // waiting on user -> linked sub-sessions waiting/failed -> stopped -> elapsed time.
  let factTone: 'ask' | 'err' | null = null
  let factText = ''
  if (effectiveTone === 'waiting') {
    factTone = 'ask'
    factText = t('planChip.waiting')
  } else if (waitingKids > 0) {
    factTone = 'ask'
    const parts = [t('planChip.subsessionsWaiting', { count: waitingKids })]
    if (failedKids > 0) parts.push(t('planChip.subsessionsFailed', { count: failedKids }))
    factText = parts.join(' · ')
  } else if (failedKids > 0) {
    factTone = 'err'
    factText = t('planChip.subsessionsFailed', { count: failedKids })
  } else if (effectiveTone === 'ended') {
    factText =
      typeof stoppedAt === 'number' && Number.isFinite(stoppedAt) && stoppedAt > 0
        ? t('planChip.stoppedAgo', { ago: longAgo(stoppedAt, minute) })
        : t('planChip.stopped')
  } else if (totalTimeText !== '') {
    factText =
      effectiveTone === 'done'
        ? t('planChip.took', { time: totalTimeText })
        : t('planChip.soFar', { time: totalTimeText })
  }

  // Bring the first unfinished step into view when the panel opens on a long list.
  useLayoutEffect(() => {
    if (!open) return
    const scroller = scrollRef.current
    if (!scroller || scroller.scrollHeight <= scroller.clientHeight) return
    const target = scroller.querySelector<HTMLElement>(
      ".ks-plan-row:not([data-k='done']):not([data-k='fold'])",
    )
    if (target) scroller.scrollTop = Math.max(0, target.offsetTop - 60)
  }, [open])

  const renderSubsession = (view: SubsessionView) => {
    const statusText = t(`planChip.subagentStatus.${view.tone}`)
    const timeText = compactDuration(view.elapsedMs)
    const meta =
      view.tone === 'waiting' ? (
        <span className="ks-plan-ask">{statusText}</span>
      ) : view.tone === 'failed' ? (
        <span className="ks-plan-err">{statusText}</span>
      ) : (
        timeText
      )
    const ariaDetail =
      timeText && view.tone !== 'waiting' && view.tone !== 'failed'
        ? `${statusText} · ${timeText}`
        : statusText

    return (
      <button
        key={view.child.id}
        type="button"
        className="ks-plan-kid"
        data-k={view.tone === 'failed' ? 'error' : view.tone}
        aria-label={`${t('planChip.openSubagent', { title: view.title })} (${ariaDetail})`}
        onClick={() => onOpenSubagent(view.child)}
      >
        <SubsessionMark tone={view.tone} />
        <span className="ks-plan-kid__name">
          {view.title}
          {view.agentLabel && <span className="ks-plan-kid__by">{view.agentLabel}</span>}
        </span>
        <span className="ks-plan-meta">{meta}</span>
      </button>
    )
  }

  const renderStep = (index: number) => {
    const item = items[index]!
    const state = states[index]!
    const timing = stepTimes[index]
    const stepKey = `${index}:${item.content}`
    const own = subsessionViewsByStep[index] ?? []

    const meta =
      state === 'done'
        ? compactDuration(timing?.durationMs)
        : state === 'running' && timing?.startedAt !== undefined && now > 0
          ? compactDuration(Math.max(0, now - timing.startedAt))
          : ''

    // Finished steps fold their sub-sessions behind an inline chevron; other steps show them directly.
    const foldsKids = own.length > 0 && state === 'done'
    const kidsOpen = own.length > 0 && (!foldsKids || Boolean(openKids[stepKey]))
    const truncates = own.length > KIDS_SHOWN + 1
    const showAllKids = !truncates || Boolean(openMore[stepKey])

    let shownKids = own
    if (truncates && !showAllKids) {
      // Pick the most urgent 3 (waiting -> failed -> running/background -> done), keeping spawn order.
      const picked = new Set(
        [...own]
          .sort((a, b) => SUBSESSION_URGENCY[a.tone] - SUBSESSION_URGENCY[b.tone])
          .slice(0, KIDS_SHOWN),
      )
      shownKids = own.filter((entry) => picked.has(entry))
    }

    const statusLabel = t(`planChip.stepStatus.${state}`)
    const rowInner = (
      <>
        <StepMark state={state} />
        <span className="ks-plan-name" data-t={item.content}>
          {item.content}
          <span className="sr-only">
            {meta
              ? t('planChip.stepStatusBeforeTime', { status: statusLabel })
              : t('planChip.stepStatusOnly', { status: statusLabel })}
          </span>
          {foldsKids && <Chevron />}
        </span>
        <span className="ks-plan-meta">{meta}</span>
      </>
    )

    return (
      <div
        key={stepKey}
        className="ks-plan-step"
        role="listitem"
        aria-current={item.status === 'in_progress' ? 'step' : undefined}
      >
        {foldsKids ? (
          <button
            type="button"
            className="ks-plan-row"
            data-k={state}
            aria-expanded={kidsOpen}
            onClick={() => setOpenKids((prev) => ({ ...prev, [stepKey]: !prev[stepKey] }))}
          >
            {rowInner}
          </button>
        ) : (
          <div className="ks-plan-row" data-k={state}>
            {rowInner}
          </div>
        )}
        {own.length > 0 && (
          <div
            className="ks-plan-fold"
            data-on={kidsOpen ? '' : undefined}
            inert={!kidsOpen || undefined}
          >
            <div>
              <div className="ks-plan-kids">
                {shownKids.map(renderSubsession)}
                {truncates && (
                  <button
                    type="button"
                    className="ks-plan-kid ks-plan-kid--more"
                    aria-expanded={showAllKids}
                    onClick={() => setOpenMore((prev) => ({ ...prev, [stepKey]: !prev[stepKey] }))}
                  >
                    <span aria-hidden />
                    <span className="ks-plan-kid__name">
                      {showAllKids
                        ? t('planChip.lessSubsessions')
                        : t('planChip.moreSubsessions', { count: own.length - KIDS_SHOWN })}
                    </span>
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    )
  }

  return (
    <div
      className={cn('ks-plan-panel', flat && 'ks-plan-panel--flat')}
      data-testid="plan-popover-body"
      data-tone={effectiveTone}
    >
      <div className="ks-plan-head">
        <div className="ks-plan-head__row">
          <span className="ks-plan-title">{t('planChip.title')}</span>
          <span className="ks-plan-count">{t('planChip.count', { step: doneCount, total })}</span>
          {factText !== '' && (
            <span
              className={cn(
                'ks-plan-fact',
                factTone === 'ask' && 'ks-plan-ask',
                factTone === 'err' && 'ks-plan-err',
              )}
              data-testid="plan-panel-fact"
            >
              {factText}
            </span>
          )}
        </div>
        <div
          className="ks-plan-bar"
          role="meter"
          aria-label={t('planChip.meterLabel', { done: doneCount, total })}
          aria-valuemin={0}
          aria-valuemax={total}
          aria-valuenow={doneCount}
        >
          {states.map((state, i) => (
            <i key={i} data-k={state} />
          ))}
        </div>
      </div>

      <div ref={scrollRef} className="ks-plan-scroll">
        <GlideList
          rows="button.ks-plan-row, button.ks-plan-kid"
          glideClassName="rounded-[calc(var(--radius)*4/3)]"
          className="ks-plan-list"
          role="list"
          aria-label={t('planChip.title')}
        >
          {foldCount > 0 && (
            <>
              <div role="listitem">
                <button
                  type="button"
                  className="ks-plan-row"
                  data-k="fold"
                  data-testid="plan-fold-early"
                  aria-expanded={earlyOpen}
                  onClick={() => setEarlyOpen((prev) => !prev)}
                >
                  <span className="ks-plan-lead">
                    <Chevron />
                  </span>
                  <span className="ks-plan-name">
                    {t('planChip.earlySteps', { count: foldCount })}
                  </span>
                  <span className="ks-plan-meta">{foldedTimeText}</span>
                </button>
              </div>
              <div
                className="ks-plan-fold"
                role="none"
                data-on={earlyOpen ? '' : undefined}
                inert={!earlyOpen || undefined}
              >
                <div role="none">{items.slice(0, foldCount).map((_, i) => renderStep(i))}</div>
              </div>
            </>
          )}
          {items.slice(foldCount).map((_, i) => renderStep(foldCount + i))}
        </GlideList>
      </div>
    </div>
  )
}
