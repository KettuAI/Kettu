// Renders workflow flowcharts for Overview rows (compact), Workflows filter (expanded),
// and the right detail pane (vertical), plus the segmented workflow ring and session progress pie.

import { useId, useMemo } from 'react'
import { Alert02Icon, PauseCircleIcon, Tick02Icon, UserIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  buildOverviewFlow,
  overviewFlowStepState,
  type OverviewFlowLabels,
  type OverviewFlowMode,
  type OverviewFlowStepState,
} from '@shared/overview-flow'
import type { TaskStatus, TaskStepSummary, TaskSummaryEdge } from '@shared/workflow'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Ring, StepRing, type RingStep } from '@renderer/components/ui/ring'
import { formatInboxDuration } from '@renderer/features/inbox/time-format'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { useNow } from '@renderer/lib/use-now'

/** Segmented circular progress icon for a workflow row in Overview. */
export function SegmentedFlowRing({
  steps,
  taskStatus,
  size = 16,
}: {
  steps: readonly TaskStepSummary[]
  taskStatus: TaskStatus
  size?: number
}) {
  const ringSteps: RingStep[] = steps.map((step) => {
    const visual = overviewFlowStepState(step.state, taskStatus, step)
    if (visual === 'done') return { state: 'done', look: 'k-ov-seg-done' }
    if (visual === 'wait') return { state: 'needs_you', look: 'k-ov-seg-wait' }
    if (visual === 'error') return { state: 'error', look: 'k-ov-seg-error' }
    if (visual === 'now') return { state: 'running', look: 'k-ov-seg-now' }
    if (visual === 'cut') return { state: 'off', look: 'k-ov-seg-cut' }
    return { state: 'waiting', look: 'k-ov-seg-todo' }
  })
  return <StepRing steps={ringSteps} size={size} className="k-ov-segs" />
}

/** Circular pie icon for a session with plan progress (`done / total`). */
export function ProgressPie({
  done,
  total,
  tone,
  size = 16,
}: {
  done: number
  total: number
  tone?: 'wait' | 'run'
  size?: number
}) {
  const ratio = total > 0 ? Math.max(0, Math.min(1, done / total)) : 0
  return (
    <Ring
      value={ratio}
      size={size}
      look="pie"
      className={tone === 'wait' ? 'k-ov-pie k-ov-pie--wait' : 'k-ov-pie'}
    />
  )
}

function StepStateGlyph({ state }: { state: OverviewFlowStepState }) {
  if (state === 'done') return <Icon icon={Tick02Icon} size={12} stroke={2.6} />
  if (state === 'now') return <TurnDots phase="working" />
  if (state === 'cut') return <Icon icon={PauseCircleIcon} size={13} stroke={1.8} />
  if (state === 'error') return <Icon icon={Alert02Icon} size={13} stroke={1.9} />
  return null
}

function stepDurationText(
  step: TaskStepSummary,
  state: OverviewFlowStepState,
  locale: string,
  now: number,
  t: ReturnType<typeof useTranslation<'overview'>>['t'],
): string {
  if (state === 'wait') return t('overview.flow.waitingReview')
  if (state === 'cut') return t('overview.flow.stopped')
  if (state === 'error') return t('overview.flow.error')
  const start = step.roundStartedAt ?? step.startedAt
  if (state === 'done' && start !== null && step.endedAt !== null && step.endedAt > start) {
    return formatInboxDuration(step.endedAt - start, locale)
  }
  if (state === 'now' && start !== null && now > start) {
    return formatInboxDuration(now - start, locale)
  }
  if (state === 'now') return t('overview.flow.running')
  return ''
}

export function OverviewFlowGraph({
  steps,
  edges,
  sendBackLimit,
  taskStatus,
  mode,
  availableWidth,
  hostId,
  selectedStepId,
  onSelectStep,
}: {
  steps: readonly TaskStepSummary[]
  edges: readonly TaskSummaryEdge[] | undefined
  sendBackLimit?: number
  taskStatus: TaskStatus
  mode: OverviewFlowMode
  availableWidth: number
  hostId: string | null
  selectedStepId?: string | null
  onSelectStep?: (stepId: string) => void
}) {
  const { t, i18n } = useTranslation('overview')
  const maskId = useId()
  const now = useNow()

  const labels = useMemo<OverviewFlowLabels>(
    () => ({
      wait: t('overview.flow.waitingReview'),
      round: (n) => t('overview.flow.round', { n }),
      shortRound: (n) => t('overview.flow.shortRound', { n }),
    }),
    [t],
  )

  const layout = useMemo(
    () =>
      buildOverviewFlow({
        steps,
        edges,
        sendBackLimit,
        taskStatus,
        mode,
        availableWidth,
        labels,
      }),
    [steps, edges, sendBackLimit, taskStatus, mode, availableWidth, labels],
  )

  // Older host without `edges`: render clean step sequence without inventing arrows.
  if (layout.kind === 'linear') {
    return (
      <div className="k-ov-linear" data-k={layout.mode} data-testid="overview-flow-linear">
        {layout.steps.map((node) => {
          const isSelected = selectedStepId === node.id
          const sub =
            node.state === 'wait'
              ? labels.wait
              : node.step.rounds > 1
                ? labels.round(node.step.rounds)
                : ''
          return (
            <button
              key={node.id}
              type="button"
              className="k-ov-node k-ov-node--static"
              data-s={node.state}
              data-left-out={node.step.skipped ? '' : undefined}
              data-tiny={node.tiny ? '' : undefined}
              data-on={isSelected ? '' : undefined}
              title={node.tiny ? node.label : undefined}
              onClick={(event) => {
                event.stopPropagation()
                onSelectStep?.(node.id)
              }}
            >
              {node.tiny ? (
                node.state === 'todo' ? (
                  <i />
                ) : (
                  <StepStateGlyph state={node.state} />
                )
              ) : (
                <>
                  <StepStateGlyph state={node.state} />
                  <b>{node.label}</b>
                  {sub && <small>{sub}</small>}
                </>
              )}
            </button>
          )
        })}
      </div>
    )
  }

  const [vx, vy, vw, vh] = layout.viewBox.split(' ').map(Number)
  const resolvedMode = layout.mode
  const effectiveHost = (step: TaskStepSummary) => step.hostId ?? hostId

  const graphEl = (
    <div
      className="k-ov-graph"
      data-k={resolvedMode}
      data-testid="overview-flow-graph"
      style={{
        width: layout.width,
        height: layout.height,
        ...(layout.zoom < 1 ? { zoom: layout.zoom } : undefined),
      }}
    >
      <svg
        width={layout.width}
        height={layout.height}
        viewBox={layout.viewBox}
        fill="none"
        aria-hidden="true"
      >
        <mask id={maskId} maskUnits="userSpaceOnUse" x={vx} y={vy} width={vw} height={vh}>
          <rect x={vx} y={vy} width={vw} height={vh} fill="var(--canvas)" />
          {layout.labels.map((label) => (
            <rect
              key={`m:${label.id}`}
              x={label.x + (vx ?? 0)}
              y={label.y + (vy ?? 0)}
              width={label.width}
              height={14}
              fill="var(--canvas-ink)"
            />
          ))}
        </mask>
        <g mask={`url(#${maskId})`}>
          {layout.lines.map((line) => (
            <g
              key={line.id}
              data-went={line.went ? '' : undefined}
              data-back={line.back || line.droppedEnd ? '' : undefined}
            >
              <path d={line.path} />
              {line.head && <path className="k-ov-head" d={line.head} />}
              {line.joinDot && <circle cx={line.joinDot[0]} cy={line.joinDot[1]} r="2.6" />}
            </g>
          ))}
        </g>
      </svg>

      {layout.labels.map((label) => (
        <span
          key={`l:${label.id}`}
          className="k-ov-word"
          data-went={label.went ? '' : undefined}
          style={{ left: label.x, top: label.y, width: label.width }}
        >
          {label.text}
        </span>
      ))}

      {resolvedMode === 'vertical' &&
        layout.ends.map((end) => (
          <span
            key={`e:${end.end}`}
            className="k-ov-stop"
            data-e={end.end}
            title={end.end === 'done' ? t('overview.flow.endDone') : t('overview.flow.endDropped')}
            style={{ left: end.x, top: end.y, width: end.size, height: end.size }}
          >
            {end.end === 'done' && <Icon icon={Tick02Icon} size={11} stroke={2.8} />}
          </span>
        ))}

      {layout.nodes.map((node) => {
        const isSelected = selectedStepId === node.id
        const style = {
          left: node.x,
          top: node.y,
          width: node.width,
          height: node.height,
        }

        if (resolvedMode === 'compact') {
          const sub =
            node.state === 'wait'
              ? labels.wait
              : node.step.rounds > 1
                ? labels.round(node.step.rounds)
                : ''
          const glyph = <StepStateGlyph state={node.state} />
          return (
            <button
              key={node.id}
              type="button"
              className="k-ov-node"
              style={style}
              data-s={node.state}
              data-left-out={node.step.skipped ? '' : undefined}
              data-tiny={node.tiny ? '' : undefined}
              data-on={isSelected ? '' : undefined}
              title={node.tiny ? node.label : undefined}
              onClick={(event) => {
                event.stopPropagation()
                onSelectStep?.(node.id)
              }}
            >
              {node.tiny ? (
                node.state === 'todo' ? (
                  <i />
                ) : (
                  glyph
                )
              ) : (
                <>
                  {glyph}
                  <b>{node.label}</b>
                  {sub && <small>{sub}</small>}
                </>
              )}
            </button>
          )
        }

        if (resolvedMode === 'vertical') {
          const fullTitle =
            node.step.rounds > 1
              ? `${node.label} ${labels.shortRound(node.step.rounds)}`
              : node.label
          const trailIcon = !node.showIcon ? null : node.state === 'todo' ? (
            node.review ? (
              <Icon icon={UserIcon} size={12} stroke={1.8} />
            ) : null
          ) : node.step.agentId ? (
            <AgentMark agent={node.step.agentId} size={13} hostId={effectiveHost(node.step)} />
          ) : null
          return (
            <button
              key={node.id}
              type="button"
              className="k-ov-node"
              style={style}
              title={fullTitle}
              data-s={node.state}
              data-left-out={node.step.skipped ? '' : undefined}
              data-on={isSelected ? '' : undefined}
              onClick={(event) => {
                event.stopPropagation()
                onSelectStep?.(node.id)
              }}
            >
              <span className="k-ov-node__inner">
                <StepStateGlyph state={node.state} />
                <b>{node.label}</b>
                {node.step.rounds > 1 && <small>{labels.shortRound(node.step.rounds)}</small>}
                {trailIcon && (
                  <>
                    <span className="k-ov-node__spacer" />
                    <span className="k-ov-node__trail" aria-hidden="true">
                      {trailIcon}
                    </span>
                  </>
                )}
              </span>
            </button>
          )
        }

        // Expanded horizontal mode (Workflows filter): step name + round on line 1, agent + duration on line 2.
        const secondLine =
          node.state === 'todo'
            ? node.review
              ? t('overview.flow.reviewAfter')
              : ''
            : stepDurationText(node.step, node.state, i18n.language, now, t)

        return (
          <button
            key={node.id}
            type="button"
            className="k-ov-node"
            style={style}
            data-s={node.state}
            data-left-out={node.step.skipped ? '' : undefined}
            data-on={isSelected ? '' : undefined}
            onClick={(event) => {
              event.stopPropagation()
              onSelectStep?.(node.id)
            }}
          >
            <span className="k-ov-node__line1">
              <StepStateGlyph state={node.state} />
              <b>{node.label}</b>
              {node.step.rounds > 1 && <small>{labels.round(node.step.rounds)}</small>}
            </span>
            {(secondLine || (node.state !== 'todo' && node.step.agentId)) && (
              <span className="k-ov-node__line2">
                {node.state !== 'todo' && node.step.agentId && (
                  <AgentMark
                    agent={node.step.agentId}
                    size={13}
                    hostId={effectiveHost(node.step)}
                  />
                )}
                <span className="truncate">{secondLine}</span>
              </span>
            )}
          </button>
        )
      })}
    </div>
  )

  if (resolvedMode === 'vertical') {
    return <div className="k-ov-fit">{graphEl}</div>
  }
  return graphEl
}
