// A workflow drawn on cards across the app (suggestion cards, task deliveries, publish cards):
// unified vertical (top-to-bottom) layout matching the Stage 1 planning blueprint and Stage 2
// task workbench. Each step tile shows its order/prefix, name, mode badge, and concise metadata;
// full prompt and tool details appear on hover.

import { memo, useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react'
import {
  BubbleChatIcon,
  CheckmarkCircle02Icon,
  SparklesIcon,
  Tick02Icon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import {
  isLocalHostAlias,
  stepModeOf,
  type StepMode,
  type SuggestedTool,
  type Workflow,
  type WorkflowStep,
} from '@shared/workflow'
import type { AgentId } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@renderer/components/ui/hover-card'
import { Glyph } from '@renderer/features/shell/glyph'
import { listOf, localStepName } from '@renderer/features/session/new-session/workflow-picks'
import { cn } from '@renderer/lib/utils'
import {
  flowLaneEdges,
  headOf,
  intoJoin,
  layoutFlow,
  pathOf,
  type FlowEdge,
  type FlowMetrics,
} from './flow-layout'
import { useEdgeLabelSizes } from './use-edge-label-sizes'
import { outcomeTitle, whoPicksText } from './model'
import { Phrase } from './phrase'

/** Vertical top-to-bottom metrics matching the Stage 1 blueprint visual rhythm. */
const STANDARD_METRICS: FlowMetrics = {
  nodeW: 256,
  nodeH: 52,
  endSize: 20,
  colGap: 14,
  rowGap: 24,
  laneStart: 28,
  laneGap: 18,
  labelRoom: 108,
  slot: 12,
  inset: 14,
  bend: 10,
  pad: 20,
}

const COMPACT_PARALLEL_METRICS: FlowMetrics = {
  ...STANDARD_METRICS,
  nodeW: 196,
  nodeH: 56,
  colGap: 12,
  rowGap: 24,
  labelRoom: 92,
}

const MIN_FIT = 0.72
const CHART_LABEL_CLASS =
  'max-w-60 truncate rounded px-1 py-0.5 text-[calc(10px*var(--ui-scale))] leading-none whitespace-nowrap'

export interface WorkflowChartProps {
  workflow: Workflow
  /**
   * The agent that does the first step: the one that suggested or wrote it; none for a workflow
   * shown apart from a conversation, whose every step is picked.
   */
  agentId?: AgentId | null
  agentName?: string
  hostId: string | null
  /** The tools the workflow names, for their titles. */
  tools?: readonly SuggestedTool[]
  className?: string
  chartRef?: Ref<HTMLDivElement>
}

export const WorkflowChart = memo(function WorkflowChart({
  workflow,
  agentId = null,
  agentName = '',
  hostId,
  tools = [],
  className,
  chartRef,
}: WorkflowChartProps) {
  const { t } = useTranslation(['session', 'tasks'])
  const box = useRef<HTMLDivElement>(null)
  const [room, setRoom] = useState(0)
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    let raf = 0
    const read = () => setRoom((prev) => (prev === el.clientWidth ? prev : el.clientWidth))
    read()
    const observer = new ResizeObserver(() => {
      if (raf) cancelAnimationFrame(raf)
      raf = requestAnimationFrame(read)
    })
    observer.observe(el)
    return () => {
      if (raf) cancelAnimationFrame(raf)
      observer.disconnect()
    }
  }, [])

  // Review steps show their mode badge on the tile itself rather than a noisy self-loop arrow.
  const drawn = useMemo(
    () => ({
      ...workflow,
      steps: workflow.steps.map((step) => ({ ...step, youReview: false })),
    }),
    [workflow],
  )

  const laneEdges = useMemo(() => flowLaneEdges(drawn), [drawn])
  const labelEntries = useMemo(
    () =>
      laneEdges.flatMap((edge) => {
        if ((!edge.back && edge.to !== 'end:dropped') || edge.outcomes.length === 0) return []
        const text = edge.outcomes
          .map((o) => outcomeTitle(workflow, edge.from, o))
          .join(t('tasks:or'))
        return text ? [{ id: edge.id, text }] : []
      }),
    [laneEdges, workflow, t],
  )
  const { labelSizeOf, probe: labelProbe } = useEdgeLabelSizes(labelEntries, CHART_LABEL_CLASS, {
    fontSize: 10,
    padX: 8,
    height: 14,
    maxWidth: 240,
  })

  const { layout, metrics } = useMemo(() => {
    const probe = layoutFlow(drawn, STANDARD_METRICS, { labelSizeOf })
    const rowCounts = new Map<number, number>()
    for (const node of probe.nodes) rowCounts.set(node.row, (rowCounts.get(node.row) ?? 0) + 1)
    const maxParallel = Math.max(1, ...rowCounts.values())
    if (maxParallel >= 2 && room > 0 && probe.width > room - 16) {
      return {
        layout: layoutFlow(drawn, COMPACT_PARALLEL_METRICS, { labelSizeOf }),
        metrics: COMPACT_PARALLEL_METRICS,
      }
    }
    return { layout: probe, metrics: STANDARD_METRICS }
  }, [drawn, labelSizeOf, room])

  const fit = room > 0 ? Math.min(1, Math.max(MIN_FIT, (room - 16) / layout.width)) : 1

  const labelOf = (edge: FlowEdge): string | null =>
    (edge.back || (edge.to === 'end:dropped' && edge.points.length > 4)) && edge.outcomes.length > 0
      ? edge.outcomes.map((o) => outcomeTitle(workflow, edge.from, o)).join(t('tasks:or'))
      : null

  const stepIndexById = useMemo(
    () => new Map(workflow.steps.map((s, i) => [s.id, i])),
    [workflow.steps],
  )

  // The chart scales to the width inside the scroller, so the scrollbar keeps its room even while
  // hidden: coming and going, it would resize the chart back and forth.
  return (
    <div
      ref={box}
      className={cn(
        'relative flex max-h-[380px] min-w-0 justify-center overflow-auto scrollbar-gutter-stable rounded-xl bg-(--bg-code-block) bg-[radial-gradient(var(--thread-line-strong)_0.8px,transparent_1px)] bg-size-[14px_14px] px-2 py-2',
        className,
      )}
    >
      {labelProbe}
      {room > 0 && (
        <div
          ref={chartRef}
          className="relative shrink-0"
          style={{ width: layout.width * fit, height: layout.height * fit }}
        >
          <div
            className="relative origin-top-left"
            style={{
              width: layout.width,
              height: layout.height,
              transform: fit === 1 ? undefined : `scale(${fit})`,
            }}
          >
            <svg
              aria-hidden
              width={layout.width}
              height={layout.height}
              className="pointer-events-none absolute inset-0"
            >
              {layout.edges.map((edge) => {
                const { points, dot } = edge.join
                  ? intoJoin(edge.points)
                  : { points: edge.points, dot: null }
                const dashed = edge.back || edge.to === 'end:dropped'
                return (
                  <g key={edge.id} className={edge.back ? 'text-warning' : 'text-(--thread-faint)'}>
                    <path
                      d={pathOf(points, 8)}
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={1.35}
                      strokeOpacity={edge.back ? 0.72 : 0.65}
                      strokeDasharray={dashed ? '4 3.5' : undefined}
                    />
                    {!edge.join && (
                      <path
                        d={headOf(points)}
                        fill="none"
                        stroke="currentColor"
                        strokeWidth={1.35}
                        strokeOpacity={edge.back ? 0.85 : 0.8}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    )}
                    {dot && <circle cx={dot[0]} cy={dot[1]} r={3} fill="currentColor" />}
                  </g>
                )
              })}
            </svg>

            {layout.edges.map((edge) => {
              const text = labelOf(edge)
              if (!text) return null
              const [lx, ly] = edge.label
              return (
                <span
                  key={`lbl:${edge.id}`}
                  className={cn(
                    'pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 bg-(--bg-code-block)',
                    CHART_LABEL_CLASS,
                    edge.back ? 'text-warning' : 'text-(--thread-muted)',
                  )}
                  style={{ left: lx, top: ly }}
                >
                  {text}
                </span>
              )
            })}

            {layout.nodes.map((node) => {
              const index = stepIndexById.get(node.id) ?? 0
              const step = workflow.steps[index]!
              return (
                <div
                  key={node.id}
                  className="absolute"
                  style={{
                    left: node.x,
                    top: node.y,
                    width: metrics.nodeW,
                    height: node.length,
                  }}
                >
                  <StepTile
                    workflow={workflow}
                    tools={tools}
                    step={step}
                    index={index}
                    agentId={agentId}
                    agentName={agentName}
                    hostId={hostId}
                  />
                </div>
              )
            })}

            {layout.ends.map((end) => (
              <div
                key={`end:${end.end}`}
                className="absolute"
                style={{
                  left: end.x - metrics.endSize / 2,
                  top: end.y - metrics.endSize / 2,
                  width: metrics.endSize,
                  height: metrics.endSize,
                }}
              >
                <span className="relative grid size-full place-items-center rounded-full bg-card text-(--thread-faint) shadow-(--thread-card-shadow)">
                  {end.end === 'done' ? (
                    <Glyph icon={Tick02Icon} size={11} className="text-(--thread-done)" />
                  ) : (
                    <span className="size-1.5 rounded-[2px] bg-current" />
                  )}
                  {end.end === 'done' && (
                    <span className="absolute top-[calc(100%+3px)] text-[calc(10px*var(--ui-scale))] whitespace-nowrap text-(--thread-muted)">
                      {t('tasks:flow.end.done')}
                    </span>
                  )}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
})

function modeBadgeTone(mode: StepMode): string {
  switch (mode) {
    case 'input':
      return 'bg-warning-tint text-warning'
    case 'collab':
      return 'bg-[color-mix(in_srgb,var(--control-on)_12%,transparent)] text-(--control-on)'
    case 'review':
      return 'bg-[color-mix(in_srgb,var(--agent-violet)_12%,transparent)] text-(--agent-violet)'
    default:
      return 'bg-subtle text-tertiary'
  }
}

/** Concise secondary line under a step's name: remote host, independent review, or tools. */
function stepLine(
  tools: readonly SuggestedTool[],
  step: WorkflowStep,
  t: TFunction<['session', 'tasks']>,
): string | null {
  if (step.reviewOf.length > 0) return t('workflow.card.node.other')
  if (step.host && !isLocalHostAlias(step.host)) {
    return t('tasks:flow.onHost', { host: step.host })
  }
  const titles = toolTitles(tools, step)
  if (titles.length > 0) return t('workflow.card.node.uses', { tools: listOf(titles) })
  return null
}

function toolTitles(tools: readonly SuggestedTool[], step: WorkflowStep): string[] {
  const named = [
    ...step.tools.skills.map((ref) => ({ kind: 'skill' as const, ref })),
    ...step.tools.mcp.map((ref) => ({ kind: 'mcp' as const, ref })),
  ]
  return named.map(
    (n) => tools.find((tool) => tool.kind === n.kind && tool.ref === n.ref)?.title ?? n.ref,
  )
}

function StepTile({
  workflow,
  tools,
  step,
  index,
  agentId,
  agentName,
  hostId,
}: {
  workflow: Workflow
  tools: readonly SuggestedTool[]
  step: WorkflowStep
  index: number
  agentId: AgentId | null
  agentName: string
  hostId: string | null
}) {
  const { t } = useTranslation(['session', 'tasks'])
  const name = localStepName(workflow, step.id)
  const mode = stepModeOf(step)
  const line = stepLine(tools, step, t)
  const titles = toolTitles(tools, step)
  const stepNum = String(index + 1).padStart(2, '0')
  const who =
    mode === 'input'
      ? t('workflow.card.tip.yours')
      : index === 0 && agentId
        ? t('workflow.card.tip.first', { agent: agentName })
        : t('workflow.card.tip.picks', { who: whoPicksText({ workflow, pins: {} }, step.id) })

  return (
    <HoverCard>
      <HoverCardTrigger
        delay={250}
        closeDelay={0}
        render={
          <span
            tabIndex={0}
            className={cn(
              'flex size-full min-w-0 cursor-default items-center gap-2 rounded-[10px] bg-card px-2.5 shadow-(--thread-card-shadow) outline-none focus-visible:ring-[1.5px] focus-visible:ring-(--focus)',
              mode === 'input' && 'border border-dashed border-(--border-strong)',
            )}
          />
        }
      >
        <WhoMark step={step} mode={mode} index={index} agentId={agentId} hostId={hostId} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="shrink-0 font-mono text-[calc(10.5px*var(--ui-scale))] font-medium text-tertiary tabular-nums">
              {stepNum}
            </span>
            <span className="truncate text-small leading-4 font-medium text-(--thread-ink)">
              <Phrase text={name} />
            </span>
          </span>
          {line && (
            <span className="truncate text-[calc(11px*var(--ui-scale))] leading-3.5 text-(--thread-muted)">
              <Phrase text={line} />
            </span>
          )}
        </span>
        <span
          className={cn(
            'shrink-0 rounded-full px-1.5 py-0.5 text-[calc(10px*var(--ui-scale))] leading-none font-medium',
            modeBadgeTone(mode),
          )}
        >
          {t(`newSession.workflow.mode.${mode}`)}
        </span>
      </HoverCardTrigger>
      <HoverCardContent side="right" align="start" sideOffset={8} className="w-72 p-3">
        <div className="flex flex-col gap-1.5 text-meta leading-relaxed">
          <div className="flex items-center justify-between gap-2">
            <span className="text-ui font-medium text-primary">
              {stepNum} {name}
            </span>
            <span
              className={cn(
                'shrink-0 rounded-full px-1.5 py-0.5 text-[calc(10px*var(--ui-scale))] font-medium',
                modeBadgeTone(mode),
              )}
            >
              {t(`newSession.workflow.mode.${mode}`)}
            </span>
          </div>
          {step.prompt && (
            <span className="line-clamp-5 whitespace-pre-line text-secondary">{step.prompt}</span>
          )}
          {mode === 'review' && (
            <span className="text-secondary">{t('workflow.card.tip.see')}</span>
          )}
          {step.host && !isLocalHostAlias(step.host) && (
            <span className="text-secondary">
              {t('tasks:flow.onHost', { host: step.host })}
              {step.project ? ` · ${step.project}` : ''}
            </span>
          )}
          {titles.length > 0 && (
            <span className="text-secondary">
              {t('workflow.card.node.uses', { tools: listOf(titles) })}
            </span>
          )}
          <span className="text-tertiary">{who}</span>
        </div>
      </HoverCardContent>
    </HoverCard>
  )
}

/** Who does a step: mode-aware icon, pinned/first agent mark, or Auto spark. */
function WhoMark({
  mode,
  index,
  agentId,
  hostId,
}: {
  step: WorkflowStep
  mode: StepMode
  index: number
  agentId: AgentId | null
  hostId: string | null
}) {
  return (
    <span
      className={cn(
        'grid size-6 shrink-0 place-items-center rounded-[7px]',
        mode === 'input'
          ? 'bg-warning-tint text-warning'
          : mode === 'collab'
            ? 'bg-[color-mix(in_srgb,var(--control-on)_12%,transparent)] text-(--control-on)'
            : mode === 'review'
              ? 'bg-[color-mix(in_srgb,var(--agent-violet)_12%,transparent)] text-(--agent-violet)'
              : 'bg-(--thread-chip)',
      )}
    >
      {mode === 'input' ? (
        <Glyph icon={UserIcon} size={12} />
      ) : mode === 'collab' ? (
        <Glyph icon={BubbleChatIcon} size={12} />
      ) : mode === 'review' ? (
        <Glyph icon={CheckmarkCircle02Icon} size={12} />
      ) : index === 0 && agentId ? (
        <AgentMark agent={agentId} size={12} hostId={hostId} />
      ) : (
        <Glyph icon={SparklesIcon} size={12} className="text-(--agent-violet)" />
      )}
    </span>
  )
}
