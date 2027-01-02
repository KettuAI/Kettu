// A workflow drawn on cards across the app (suggestion cards, task deliveries, publish cards):
// unified vertical (top-to-bottom) layout matching the Stage 1 planning blueprint and Stage 2
// task workbench. Each step tile shows its order/prefix, name, mode badge, and concise metadata;
// full prompt and tool details appear on hover.

import { memo, useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react'
import {
  BubbleChatIcon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  SparklesIcon,
  Tick02Icon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import {
  canSkipStep,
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
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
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
import { workflowToDraw } from './workflow-leave-out'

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
/** Height of a step left out, drawn as a chip. */
const CHIP_H = 28
const NONE_LEFT_OUT: ReadonlySet<string> = new Set()
const CHART_LABEL_CLASS =
  'max-w-60 truncate rounded px-1 py-0.5 text-[calc(10px*var(--ui-scale))] leading-none whitespace-nowrap'

/** Ends an arrow at a chip's edge, which stands in the middle of a row as tall as a step. */
function toChipEdges(
  points: FlowEdge['points'],
  fromInset: number,
  toInset: number,
): FlowEdge['points'] {
  if (fromInset === 0 && toInset === 0) return points
  return points.map(([x, y], i) => {
    if (i === 0) return [x, y - fromInset]
    if (i === points.length - 1) return [x, y + toInset]
    return [x, y]
  })
}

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
  /** The steps the user left out, drawn as chips in their places. */
  skipped?: ReadonlySet<string>
  /** Leaves a step out or brings it back; none for a chart that is only read. */
  onToggleSkip?: (stepId: string, skip: boolean) => void
  className?: string
  chartRef?: Ref<HTMLDivElement>
}

export const WorkflowChart = memo(function WorkflowChart({
  workflow,
  agentId = null,
  agentName = '',
  hostId,
  tools = [],
  skipped = NONE_LEFT_OUT,
  onToggleSkip,
  className,
  chartRef,
}: WorkflowChartProps) {
  const { t } = useTranslation(['session', 'tasks'])
  const box = useRef<HTMLDivElement>(null)
  const [room, setRoom] = useState(0)
  // The step left out or brought back last. Steps glide to their new places only after that, not
  // while the chart first finds its size, and a keyboard user goes on from the step's new button,
  // since the one they pressed left with its old form.
  const [toggled, setToggled] = useState<{ stepId: string; byKeyboard: boolean } | null>(null)
  const toggleSkip = onToggleSkip
    ? (stepId: string, skip: boolean, byKeyboard: boolean) => {
        setToggled({ stepId, byKeyboard })
        onToggleSkip(stepId, skip)
      }
    : undefined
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
  const whole = useMemo(() => workflowToDraw(workflow, NONE_LEFT_OUT), [workflow])
  const drawn = useMemo(
    () => (skipped.size > 0 ? workflowToDraw(workflow, skipped) : whole),
    [workflow, skipped, whole],
  )

  const laneEdges = useMemo(() => flowLaneEdges(whole), [whole])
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

  const { layout, metrics, width } = useMemo(() => {
    const lay = (metrics: FlowMetrics) =>
      layoutFlow(drawn, metrics, {
        labelSizeOf,
        lengthOf: (id) => (skipped.has(id) ? CHIP_H : metrics.nodeH),
      })
    // As wide as with every step in, so a back arrow that goes does not move the steps sideways.
    const sized = (metrics: FlowMetrics) => {
      const layout = lay(metrics)
      const full = drawn === whole ? layout : layoutFlow(whole, metrics, { labelSizeOf })
      return { layout, metrics, width: Math.max(layout.width, full.width) }
    }
    const probe = lay(STANDARD_METRICS)
    const rowCounts = new Map<number, number>()
    for (const node of probe.nodes) rowCounts.set(node.row, (rowCounts.get(node.row) ?? 0) + 1)
    const maxParallel = Math.max(1, ...rowCounts.values())
    if (maxParallel >= 2 && room > 0 && probe.width > room - 16) {
      return sized(COMPACT_PARALLEL_METRICS)
    }
    return sized(STANDARD_METRICS)
  }, [drawn, whole, labelSizeOf, room, skipped])

  const chipInset = (stepId: string): number => {
    const node = skipped.has(stepId) ? layout.nodes.find((n) => n.id === stepId) : undefined
    return node ? (node.length - CHIP_H) / 2 : 0
  }

  const fit = room > 0 ? Math.min(1, Math.max(MIN_FIT, (room - 16) / width)) : 1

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
          style={{ width: width * fit, height: layout.height * fit }}
        >
          <div
            className="relative origin-top-left"
            style={{
              width,
              height: layout.height,
              transform: fit === 1 ? undefined : `scale(${fit})`,
            }}
          >
            <svg
              aria-hidden
              width={width}
              height={layout.height}
              className="pointer-events-none absolute inset-0"
            >
              {layout.edges.map((edge) => {
                const drawnPoints = edge.back
                  ? edge.points
                  : toChipEdges(edge.points, chipInset(edge.from), chipInset(edge.to))
                const { points, dot } = edge.join
                  ? intoJoin(drawnPoints)
                  : { points: drawnPoints, dot: null }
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
                  data-workflow-step={step.id}
                  className={cn(
                    'absolute top-0 left-0',
                    toggled &&
                      'transition-transform duration-(--duration-slow) ease-out-quart motion-reduce:transition-none',
                  )}
                  style={{
                    transform: `translate(${node.x}px, ${node.y}px)`,
                    width: metrics.nodeW,
                    height: node.length,
                  }}
                >
                  {skipped.has(step.id) ? (
                    <LeftOutChip
                      name={localStepName(workflow, step.id)}
                      autoFocus={toggled?.byKeyboard && toggled.stepId === step.id}
                      onBringBack={
                        toggleSkip && ((byKeyboard) => toggleSkip(step.id, false, byKeyboard))
                      }
                    />
                  ) : (
                    <StepTile
                      workflow={workflow}
                      tools={tools}
                      step={step}
                      index={index}
                      agentId={agentId}
                      agentName={agentName}
                      hostId={hostId}
                      autoFocus={toggled?.byKeyboard && toggled.stepId === step.id}
                      onLeaveOut={
                        toggleSkip && canSkipStep(workflow, step.id, skipped)
                          ? (byKeyboard) => toggleSkip(step.id, true, byKeyboard)
                          : undefined
                      }
                    />
                  )}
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

function ModeBadge({ mode, className }: { mode: StepMode; className?: string }) {
  const { t } = useTranslation('session')
  return (
    <span
      className={cn(
        'shrink-0 rounded-full px-1.5 py-0.5 text-[calc(10px*var(--ui-scale))] leading-none font-medium',
        modeBadgeTone(mode),
        className,
      )}
    >
      {t(`newSession.workflow.mode.${mode}`)}
    </span>
  )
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

/** A step the user left out: its name struck through, and the way to bring it back. */
function LeftOutChip({
  name,
  autoFocus,
  onBringBack,
}: {
  name: string
  autoFocus?: boolean
  onBringBack?: (byKeyboard: boolean) => void
}) {
  const { t } = useTranslation(['session', 'tasks'])
  const look =
    'inline-flex h-7 max-w-full items-center gap-1.75 rounded-[9px] border border-dashed border-(--thread-line-strong) bg-(--bg-code-block) px-2.75 text-small text-tertiary'
  const words = (
    <>
      <span className="truncate line-through decoration-(--thread-faint)">
        <Phrase text={name} />
      </span>
      <span className="shrink-0">{t('tasks:state.skipped')}</span>
    </>
  )
  return (
    <div className="grid size-full place-items-center">
      {onBringBack ? (
        <button
          type="button"
          autoFocus={autoFocus}
          aria-label={t('tasks:leaveOut.bringBackStep', { step: name })}
          onClick={(event) => onBringBack(event.detail === 0)}
          className={cn(
            look,
            'group/left-out transition-colors outline-none hover:border-(--border-strong) focus-visible:ring-[1.5px] focus-visible:ring-(--focus)',
          )}
        >
          {words}
          <span className="shrink-0 font-medium transition-colors group-hover/left-out:text-primary group-focus-visible/left-out:text-primary">
            {t('tasks:leaveOut.bringBack')}
          </span>
        </button>
      ) : (
        <span className={look}>{words}</span>
      )}
    </div>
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
  autoFocus,
  onLeaveOut,
}: {
  workflow: Workflow
  tools: readonly SuggestedTool[]
  step: WorkflowStep
  index: number
  agentId: AgentId | null
  agentName: string
  hostId: string | null
  /** Focuses the button that leaves the step out as it mounts. */
  autoFocus?: boolean
  onLeaveOut?: (byKeyboard: boolean) => void
}) {
  const { t } = useTranslation(['session', 'tasks'])
  const name = localStepName(workflow, step.id)
  const mode = stepModeOf(step)
  const line = stepLine(tools, step, t)
  const titles = toolTitles(tools, step)
  // The step's details give way to the tip of its button, so one floating layer shows at a time.
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [onButton, setOnButton] = useState(false)
  const stepNum = String(index + 1).padStart(2, '0')
  const who =
    mode === 'input'
      ? t('workflow.card.tip.yours')
      : index === 0 && agentId
        ? t('workflow.card.tip.first', { agent: agentName })
        : t('workflow.card.tip.picks', { who: whoPicksText({ workflow, pins: {} }, step.id) })

  return (
    <HoverCard open={detailsOpen && !onButton} onOpenChange={setDetailsOpen}>
      <HoverCardTrigger
        delay={250}
        closeDelay={0}
        render={
          <span
            tabIndex={0}
            className={cn(
              'group/step-tile flex size-full min-w-0 cursor-default items-center gap-2 rounded-[10px] bg-card px-2.5 shadow-(--thread-card-shadow) outline-none focus-visible:ring-[1.5px] focus-visible:ring-(--focus)',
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
        {onLeaveOut ? (
          <span className="grid shrink-0 items-center justify-items-end *:col-start-1 *:row-start-1">
            <ModeBadge
              mode={mode}
              className="group-focus-within/step-tile:invisible group-hover/step-tile:invisible"
            />
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    autoFocus={autoFocus}
                    aria-label={t('tasks:leaveOut.step', { step: name })}
                    onClick={(event) => onLeaveOut(event.detail === 0)}
                    onPointerEnter={() => setOnButton(true)}
                    onPointerLeave={() => setOnButton(false)}
                    className="pointer-events-none -mr-0.75 grid size-6 place-items-center rounded-[7px] text-tertiary opacity-0 outline-none group-focus-within/step-tile:pointer-events-auto group-focus-within/step-tile:opacity-100 group-hover/step-tile:pointer-events-auto group-hover/step-tile:opacity-100 hover:bg-hover hover:text-primary focus-visible:ring-[1.5px] focus-visible:ring-(--focus)"
                  />
                }
              >
                <Glyph icon={Cancel01Icon} size={13} />
              </TooltipTrigger>
              <TooltipContent side="top">{t('tasks:leaveOut.tip')}</TooltipContent>
            </Tooltip>
          </span>
        ) : (
          <ModeBadge mode={mode} />
        )}
      </HoverCardTrigger>
      <HoverCardContent side="right" align="start" sideOffset={8} className="w-72 p-3">
        <div className="flex flex-col gap-1.5 text-meta leading-relaxed">
          <div className="flex items-center justify-between gap-2">
            <span className="text-ui font-medium text-primary">
              {stepNum} {name}
            </span>
            <ModeBadge mode={mode} />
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
