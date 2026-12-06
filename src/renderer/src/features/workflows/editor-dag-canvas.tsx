// Interactive true DAG canvas for WorkflowEditorPage using @xyflow/react + layoutFlow.
// Renders parallel splits side-by-side, join dots, multi-outcome branches, and amber send-back lanes.

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from 'react'
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  EdgeLabelRenderer,
  Handle,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Connection,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
  type Viewport,
} from '@xyflow/react'
import '@xyflow/react/dist/base.css'
import {
  Add01Icon,
  ArrowDown01Icon,
  ArrowExpand01Icon,
  ArrowUp01Icon,
  ComputerIcon,
  Delete02Icon,
  GitForkIcon,
  MinusSignIcon,
  PlugSocketIcon,
  SparklesIcon,
  Tick02Icon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { TaskEnd, Workflow } from '@shared/workflow'
import type { WorkflowAstStep } from '@shared/workflow-ast'
import { Button } from '@renderer/components/ui/button'
import { Glyph } from '@renderer/features/shell/glyph'
import {
  headOf,
  intoJoin,
  laneMiddle,
  layoutFlow,
  pathOf,
  type FlowEdge,
  type FlowLayout,
  type FlowMetrics,
} from '@renderer/features/tasks/flow-layout'
import { cn } from '@renderer/lib/utils'

const METRICS: FlowMetrics = {
  nodeW: 268,
  nodeH: 102,
  endSize: 28,
  colGap: 24,
  rowGap: 42,
  laneStart: 40,
  laneGap: 24,
  labelRoom: 112,
  slot: 16,
  inset: 22,
  bend: 14,
  pad: 24,
}

const MIN_FIT = 0.62
const MARGIN = 28
const TOP = 56

type StepNodeData = {
  step: WorkflowAstStep
  index: number
  selected: boolean
  canMoveUp: boolean
  canMoveDown: boolean
  canDelete: boolean
  localHostLabel: string
  onSelect: (id: string) => void
  onMove: (id: string, dir: -1 | 1) => void
  onRemove: (id: string) => void
}

type EndNodeData = {
  end: TaskEnd
}

type EdgeData = {
  edge: FlowEdge
  label: string | null
  dashed: boolean
  back: boolean
}

function placement(layout: FlowLayout, size: { width: number; height: number }): Viewport {
  if (size.width <= 0 || size.height <= 0) return { x: 0, y: TOP, zoom: 1 }
  const availW = Math.max(120, size.width - MARGIN * 2)
  const availH = Math.max(120, size.height - TOP - MARGIN)
  const zoom = Math.max(MIN_FIT, Math.min(1, availW / layout.width, availH / layout.height))
  const width = layout.width * zoom
  const height = layout.height * zoom
  const x = (size.width - width) / 2
  const y = height <= availH ? TOP + (availH - height) / 2 : TOP
  return { x, y, zoom }
}

export interface EditorDagCanvasProps {
  workflow: Workflow | null
  steps: WorkflowAstStep[]
  selectedStepId: string
  localHostLabel: string
  syntaxError: string | null
  onSelectStep: (stepId: string) => void
  onMoveStep: (stepId: string, dir: -1 | 1) => void
  onRemoveStep: (stepId: string) => void
  onAddStep: (by: 'agent' | 'you') => void
  onAddParallelSplit: () => void
  onConnectSteps?: (sourceStepId: string, targetNodeId: string) => void
}

export const EditorDagCanvas = memo(function EditorDagCanvas(props: EditorDagCanvasProps) {
  return (
    <ReactFlowProvider>
      <CanvasInner {...props} />
    </ReactFlowProvider>
  )
})

function CanvasInner({
  workflow,
  steps,
  selectedStepId,
  localHostLabel,
  syntaxError,
  onSelectStep,
  onMoveStep,
  onRemoveStep,
  onAddStep,
  onAddParallelSplit,
  onConnectSteps,
}: EditorDagCanvasProps) {
  const { t } = useTranslation('tasks')
  const flow = useReactFlow()
  const box = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })

  const drawn = useMemo(() => {
    if (!workflow || workflow.steps.length === 0) return null
    return {
      ...workflow,
      steps: workflow.steps.map((step) => ({ ...step, youReview: false })),
    }
  }, [workflow])

  const layout = useMemo(() => (drawn ? layoutFlow(drawn, METRICS) : null), [drawn])

  const stepMap = useMemo(
    () => new Map(steps.map((s, i) => [s.id, { step: s, index: i }])),
    [steps],
  )
  const canDelete = steps.length > 1

  const nodes = useMemo<Node[]>(() => {
    if (!layout) return []
    const stepNodes: Node[] = []
    for (const n of layout.nodes) {
      const entry = stepMap.get(n.id)
      if (!entry) continue
      stepNodes.push({
        id: n.id,
        type: 'editorStep',
        position: { x: n.x, y: n.y },
        width: METRICS.nodeW,
        height: n.length,
        data: {
          step: entry.step,
          index: entry.index,
          selected: selectedStepId === n.id,
          canMoveUp: entry.index > 0,
          canMoveDown: entry.index < steps.length - 1,
          canDelete,
          localHostLabel,
          onSelect: onSelectStep,
          onMove: onMoveStep,
          onRemove: onRemoveStep,
        } satisfies StepNodeData,
      })
    }
    const endNodes: Node[] = layout.ends.map((e) => ({
      id: `end:${e.end}`,
      type: 'editorEnd',
      position: { x: e.x - METRICS.endSize / 2, y: e.y - METRICS.endSize / 2 },
      width: METRICS.endSize,
      height: METRICS.endSize,
      data: { end: e.end } satisfies EndNodeData,
    }))
    return [...stepNodes, ...endNodes]
  }, [
    layout,
    stepMap,
    steps.length,
    selectedStepId,
    canDelete,
    localHostLabel,
    onSelectStep,
    onMoveStep,
    onRemoveStep,
  ])

  const edges = useMemo<Edge[]>(() => {
    if (!layout || !workflow) return []
    return layout.edges.map((edge) => {
      const sourceStep = workflow.steps.find((s) => s.id === edge.from)
      const outcomeText = edge.outcomes.join(' / ')
      const limit =
        sourceStep?.outcomes.find((o) => o.name === edge.outcomes[0])?.limit ??
        workflow.sendBackLimit
      const dashed = edge.back || edge.to === 'end:dropped'
      const multiOutcomes = (sourceStep?.outcomes.length ?? 0) > 1
      const label = edge.back
        ? `${outcomeText} · ≤${limit}`
        : edge.to === 'end:dropped' || multiOutcomes
          ? outcomeText || null
          : null
      return {
        id: edge.id,
        source: edge.from,
        target: edge.to,
        type: 'editorFlow',
        data: { edge, label, dashed, back: edge.back } satisfies EdgeData,
      }
    })
  }, [layout, workflow])

  useEffect(() => {
    const el = box.current
    if (!el) return
    let raf = 0
    const measure = () =>
      setSize((prev) =>
        prev.width === el.clientWidth && prev.height === el.clientHeight
          ? prev
          : { width: el.clientWidth, height: el.clientHeight },
      )
    measure()
    const observer = new ResizeObserver(() => {
      if (raf) cancelAnimationFrame(raf)
      raf = requestAnimationFrame(measure)
    })
    observer.observe(el)
    return () => {
      if (raf) cancelAnimationFrame(raf)
      observer.disconnect()
    }
  }, [])

  const layoutKey = layout
    ? `${layout.width}:${layout.height}:${layout.nodes.map((n) => n.id).join(',')}`
    : ''
  const fittedRef = useRef<string>('')

  const fit = useCallback(() => {
    if (!layout || size.width <= 0 || size.height <= 0) return
    void flow.setViewport(placement(layout, size), { duration: 150 })
  }, [flow, layout, size])

  useEffect(() => {
    if (!layout || size.width <= 0 || size.height <= 0) return
    if (fittedRef.current === `${layoutKey}@${size.width}x${size.height}`) return
    fittedRef.current = `${layoutKey}@${size.width}x${size.height}`
    void flow.setViewport(placement(layout, size))
  }, [flow, layout, layoutKey, size])

  const handleNodeClick = useCallback(
    (_event: MouseEvent, node: Node) => {
      if (node.type === 'editorStep') onSelectStep(node.id)
    },
    [onSelectStep],
  )

  const handleConnect = useCallback(
    (connection: Connection) => {
      if (!onConnectSteps || !connection.source || !connection.target) return
      onConnectSteps(connection.source, connection.target)
    },
    [onConnectSteps],
  )

  return (
    <div ref={box} className="relative min-h-0 flex-1 overflow-hidden bg-(--thread-card)">
      {syntaxError && (
        <div className="pointer-events-none absolute inset-x-3 top-12 z-20 flex justify-center">
          <span className="rounded-full border border-(--danger-border) bg-(--danger-tint) px-3 py-1 text-small font-medium text-danger shadow-(--thread-card-shadow)">
            {t('editor.dagStaleYaml', { error: syntaxError })}
          </span>
        </div>
      )}

      {layout ? (
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
          edgeTypes={EDGE_TYPES}
          minZoom={0.35}
          maxZoom={1.6}
          nodesDraggable={false}
          nodesConnectable={!syntaxError && Boolean(onConnectSteps)}
          edgesFocusable={false}
          elementsSelectable={false}
          zoomOnDoubleClick={false}
          onNodeClick={handleNodeClick}
          onConnect={handleConnect}
          proOptions={{ hideAttribution: true }}
        >
          <Background
            variant={BackgroundVariant.Dots}
            gap={18}
            size={1}
            color="var(--thread-line-strong)"
          />

          <Panel position="top-left" className="m-3! flex flex-wrap items-center gap-1.5">
            <Button
              size="xs"
              variant="outline"
              className="bg-surface/95 shadow-(--thread-card-shadow) backdrop-blur-xs"
              onClick={() => onAddStep('agent')}
              disabled={!!syntaxError}
            >
              <Glyph icon={Add01Icon} size={11} />
              <span>{t('editor.addStep')}</span>
            </Button>
            <Button
              size="xs"
              variant="outline"
              className="bg-surface/95 shadow-(--thread-card-shadow) backdrop-blur-xs"
              onClick={() => onAddStep('you')}
              disabled={!!syntaxError}
            >
              <Glyph icon={UserIcon} size={11} />
              <span>{t('editor.addHuman')}</span>
            </Button>
            <Button
              size="xs"
              variant="outline"
              className="bg-surface/95 shadow-(--thread-card-shadow) backdrop-blur-xs"
              onClick={onAddParallelSplit}
              disabled={!!syntaxError || !selectedStepId}
              title={t('editor.addParallelHint')}
            >
              <Glyph icon={GitForkIcon} size={11} />
              <span>{t('editor.addParallel')}</span>
            </Button>
          </Panel>

          <Panel
            position="bottom-right"
            className="m-3! inline-flex items-center gap-0.5 rounded-lg border border-(--border-subtle) bg-surface/95 p-0.5 shadow-(--thread-card-shadow) backdrop-blur-xs"
          >
            <button
              type="button"
              aria-label={t('flow.zoomOut')}
              title={t('flow.zoomOut')}
              onClick={() => void flow.zoomOut({ duration: 120 })}
              className="grid size-7 place-items-center rounded-md text-secondary hover:bg-hover hover:text-primary"
            >
              <Glyph icon={MinusSignIcon} size={13} />
            </button>
            <button
              type="button"
              aria-label={t('flow.zoomIn')}
              title={t('flow.zoomIn')}
              onClick={() => void flow.zoomIn({ duration: 120 })}
              className="grid size-7 place-items-center rounded-md text-secondary hover:bg-hover hover:text-primary"
            >
              <Glyph icon={Add01Icon} size={13} />
            </button>
            <button
              type="button"
              aria-label={t('flow.fit')}
              title={t('flow.fit')}
              onClick={fit}
              className="grid size-7 place-items-center rounded-md text-secondary hover:bg-hover hover:text-primary"
            >
              <Glyph icon={ArrowExpand01Icon} size={13} />
            </button>
          </Panel>
        </ReactFlow>
      ) : (
        <div className="flex h-full items-center justify-center p-6 text-meta text-tertiary">
          {syntaxError ?? t('editor.emptyDag')}
        </div>
      )}
    </div>
  )
}

const EditorStepNode = memo(function EditorStepNode({ data }: NodeProps) {
  const {
    step,
    index,
    selected,
    canMoveUp,
    canMoveDown,
    canDelete,
    localHostLabel,
    onSelect,
    onMove,
    onRemove,
  } = data as StepNodeData
  const { t } = useTranslation('tasks')
  const toolCount = step.tools.mcp.length + step.tools.skills.length
  const parallelCount = step.outcomes.reduce((max, o) => Math.max(max, o.to.length), 0)

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={(e) => {
        e.stopPropagation()
        onSelect(step.id)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onSelect(step.id)
        }
      }}
      style={{ width: METRICS.nodeW, minHeight: METRICS.nodeH }}
      className={cn(
        // 显式开启 pointer-events-auto，确保画布中节点、连线手柄与操作按钮在所有状态下均可交互。
        'group/node nodrag nopan pointer-events-auto relative flex cursor-pointer flex-col justify-between gap-1.5 rounded-xl bg-surface px-3 py-2.5 text-left shadow-(--thread-card-shadow) transition-shadow hover:shadow-(--thread-float-shadow)',
        selected && 'ring-[1.5px] ring-(--control-on) shadow-[0_0_0_3.5px_var(--control-on-tint)]',
      )}
    >
      <Handle
        type="target"
        position={Position.Top}
        className={cn(
          'size-2.5! rounded-full! border-2! border-surface! bg-(--control-on)! transition-opacity',
          selected ? 'opacity-85 hover:opacity-100' : 'opacity-0 group-hover/node:opacity-85',
        )}
      />
      <Handle
        type="source"
        position={Position.Bottom}
        className={cn(
          'size-2.5! rounded-full! border-2! border-surface! bg-(--control-on)! transition-opacity',
          selected ? 'opacity-85 hover:opacity-100' : 'opacity-0 group-hover/node:opacity-85',
        )}
      />

      <div className="flex items-center gap-1.5">
        <span className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-subtle px-1.5 text-[10.5px] font-semibold text-secondary tabular-nums">
          {index + 1}
        </span>
        <span className="min-w-0 flex-1 truncate text-ui font-medium text-primary">
          {step.name || step.id}
        </span>
        {step.youReview && step.by !== 'you' && (
          <span className="shrink-0 rounded-full bg-[color-mix(in_srgb,var(--attention)_11%,transparent)] px-1.5 py-0.5 text-[10px] font-medium text-(--attention)">
            you_review
          </span>
        )}
        {step.by === 'you' && (
          <span className="shrink-0 rounded-full bg-[color-mix(in_srgb,var(--attention)_11%,transparent)] px-1.5 py-0.5 text-[10px] font-medium text-(--attention)">
            by: you
          </span>
        )}
        {selected && (
          <span
            className="inline-flex shrink-0 items-center gap-0.5"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              disabled={!canMoveUp}
              title={t('editor.moveUp')}
              onClick={() => onMove(step.id, -1)}
              className="grid size-5 place-items-center rounded hover:bg-hover disabled:opacity-35"
            >
              <Glyph icon={ArrowUp01Icon} size={11} />
            </button>
            <button
              type="button"
              disabled={!canMoveDown}
              title={t('editor.moveDown')}
              onClick={() => onMove(step.id, 1)}
              className="grid size-5 place-items-center rounded hover:bg-hover disabled:opacity-35"
            >
              <Glyph icon={ArrowDown01Icon} size={11} />
            </button>
            <button
              type="button"
              disabled={!canDelete}
              title={t('editor.removeStep')}
              onClick={() => onRemove(step.id)}
              className="grid size-5 place-items-center rounded text-danger hover:bg-(--danger-tint) disabled:opacity-35"
            >
              <Glyph icon={Delete02Icon} size={11} />
            </button>
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1 pl-6 text-[10.5px]">
        <span className="rounded bg-subtle px-1.5 py-0.5 font-mono text-[10px] text-tertiary">
          {step.handIn}
        </span>
        {step.by === 'you' ? (
          <span className="inline-flex items-center gap-0.5 text-(--attention)">
            <Glyph icon={UserIcon} size={10} />
            <span>{t('flow.you')}</span>
          </span>
        ) : step.host ? (
          <span className="inline-flex max-w-28 items-center gap-0.5 truncate rounded bg-(--control-on-tint) px-1.5 py-0.5 font-medium text-(--control-on)">
            <Glyph icon={ComputerIcon} size={10} className="shrink-0" />
            <span className="truncate">{step.host}</span>
          </span>
        ) : (
          <span className="inline-flex items-center gap-0.5 text-(--agent-violet)">
            <Glyph icon={SparklesIcon} size={10} />
            <span className="truncate">{localHostLabel}</span>
          </span>
        )}
        {parallelCount > 1 && (
          <span className="inline-flex items-center gap-0.5 rounded bg-(--control-on-tint) px-1.5 py-0.5 font-medium text-(--control-on)">
            <Glyph icon={GitForkIcon} size={10} />
            <span>×{parallelCount}</span>
          </span>
        )}
        {toolCount > 0 && (
          <span className="inline-flex items-center gap-0.5 rounded bg-subtle px-1.5 py-0.5 text-secondary">
            <Glyph icon={PlugSocketIcon} size={10} />
            <span>{toolCount}</span>
          </span>
        )}
        {step.reviewOf.length > 0 && (
          <span className="rounded bg-[color-mix(in_srgb,var(--agent-violet)_11%,transparent)] px-1.5 py-0.5 text-[10px] text-(--agent-violet)">
            review_of
          </span>
        )}
      </div>

      <p className="truncate pl-6 text-small text-tertiary">{step.prompt || step.id}</p>
    </div>
  )
})

const EditorEndNode = memo(function EditorEndNode({ data }: NodeProps) {
  const { end } = data as EndNodeData
  const { t } = useTranslation('tasks')
  return (
    <div className="group/end pointer-events-auto relative flex size-full items-center justify-center rounded-full bg-surface shadow-(--thread-card-shadow)">
      <Handle
        type="target"
        position={Position.Top}
        className="size-2.5! rounded-full! border-2! border-surface! bg-(--control-on)! opacity-0 transition-opacity group-hover/end:opacity-85"
      />
      {end === 'done' ? (
        <Glyph icon={Tick02Icon} size={13} className="text-success" />
      ) : (
        <span className="size-2 rounded-[2px] bg-tertiary" />
      )}
      <span className="pointer-events-none absolute top-[calc(100%+4px)] text-[10.5px] font-medium whitespace-nowrap text-tertiary">
        {end === 'done' ? t('flow.end.done') : t('flow.end.dropped')}
      </span>
    </div>
  )
})

const EditorFlowEdge = memo(function EditorFlowEdge({ data }: EdgeProps) {
  const { edge, label, dashed, back } = data as EdgeData
  const { points, dot } = edge.join ? intoJoin(edge.points) : { points: edge.points, dot: null }
  const [lx, ly] = back ? laneMiddle(edge.points) : edge.label
  const strokeColor = back ? 'var(--warning)' : 'var(--text-tertiary)'

  return (
    <>
      <BaseEdge
        path={pathOf(points, 10)}
        style={{
          stroke: strokeColor,
          strokeWidth: back ? 1.5 : 1.35,
          strokeDasharray: dashed ? '4 3' : undefined,
          opacity: back ? 0.92 : 0.65,
        }}
      />
      {!edge.join && (
        <path
          d={headOf(points)}
          fill="none"
          stroke={strokeColor}
          strokeWidth={1.5}
          strokeLinecap="round"
          strokeLinejoin="round"
          style={{ opacity: back ? 0.95 : 0.72 }}
        />
      )}
      {dot && <circle cx={dot[0]} cy={dot[1]} r={3.5} fill={strokeColor} opacity={0.75} />}
      {label && (
        <EdgeLabelRenderer>
          <span
            style={{ transform: `translate(${lx}px, ${ly}px) translate(-50%, -50%)` }}
            className={cn(
              'pointer-events-none absolute rounded-full px-2 py-0.5 text-[10px] font-medium whitespace-nowrap shadow-(--thread-card-shadow)',
              back ? 'bg-(--warning-tint) text-warning' : 'bg-surface text-secondary',
            )}
          >
            {label}
          </span>
        </EdgeLabelRenderer>
      )}
    </>
  )
})

const NODE_TYPES = {
  editorStep: EditorStepNode,
  editorEnd: EditorEndNode,
}

const EDGE_TYPES = {
  editorFlow: EditorFlowEdge,
}
