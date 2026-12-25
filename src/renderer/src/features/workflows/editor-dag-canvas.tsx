// 工作流编排器交互式真 DAG 画布（基于 @xyflow/react + layoutFlow）。
// 支持并排渲染并行分支、汇合圆点、多出口分支与琥珀退回轨道；
// 融合左上新增/撤销重做悬浮工具条、右上来源轻角标与右下带缩放百分比的适配栏。

import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type Ref,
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
  RedoIcon,
  SparklesIcon,
  Store01Icon,
  Tick02Icon,
  UndoIcon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { StepMode, StepOutput, TaskEnd, Workflow } from '@shared/workflow'
import type { StepMoveBlock, WorkflowAstStep } from '@shared/workflow-ast'
import { Button } from '@renderer/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { hostNoticeRoom } from '@renderer/features/shell/host-notice'
import {
  flowLaneEdges,
  headOf,
  intoJoin,
  layoutFlow,
  pathOf,
  type FlowEdge,
  type FlowLayout,
  type FlowMetrics,
} from '@renderer/features/tasks/flow-layout'
import { useEdgeLabelSizes } from '@renderer/features/tasks/use-edge-label-sizes'
import { cn } from '@renderer/lib/utils'

const METRICS: FlowMetrics = {
  nodeW: 268,
  nodeH: 96,
  endSize: 28,
  colGap: 26,
  rowGap: 42,
  laneStart: 40,
  laneGap: 26,
  labelRoom: 112,
  slot: 16,
  inset: 22,
  bend: 14,
  pad: 24,
}

// 放开自适应缩放下限至 0.35（与 minZoom 对齐），确保长流程图含底部终点节点完整落入视口不裁底。
const MIN_FIT = 0.35
const MARGIN = 24
const TOP = 60
const EDITOR_EDGE_LABEL_CLASS =
  'max-w-60 truncate rounded-full px-2 py-0.5 text-[calc(10px*var(--ui-scale))] font-medium whitespace-nowrap'

/** The control of the selected step's node that gets the focus back after a change it made. */
type NodeControl = 'up' | 'down' | 'node'

type StepNodeData = {
  step: WorkflowAstStep
  index: number
  selected: boolean
  canMoveUp: boolean
  canMoveDown: boolean
  moveUpBlock: StepMoveBlock | null
  moveDownBlock: StepMoveBlock | null
  canDelete: boolean
  localHostLabel: string
  onSelect: (id: string) => void
  onMove: (id: string, dir: -1 | 1) => void
  onRemove: (id: string) => void
  refocus: NodeControl | null
  onRefocused: () => void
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

function outputBadgeKey(
  output: StepOutput,
): 'editor.handInBadgeDocument' | 'editor.handInBadgeNote' {
  return output === 'document' ? 'editor.handInBadgeDocument' : 'editor.handInBadgeNote'
}

function stepModeLabelKey(
  mode: StepMode,
): 'editor.modeAuto' | 'editor.modeInput' | 'editor.modeCollab' | 'editor.modeReview' {
  if (mode === 'input') return 'editor.modeInput'
  if (mode === 'collab') return 'editor.modeCollab'
  if (mode === 'review') return 'editor.modeReview'
  return 'editor.modeAuto'
}

export interface EditorDagCanvasProps {
  workflow: Workflow | null
  steps: WorkflowAstStep[]
  selectedStepId: string
  /** Why the selected step cannot move in a direction, or null when it can. */
  moveUpBlock: StepMoveBlock | null
  moveDownBlock: StepMoveBlock | null
  localHostLabel: string
  syntaxError: string | null
  canUndo: boolean
  canRedo: boolean
  originBadge?: string | null
  onSelectStep: (stepId: string) => void
  onMoveStep: (stepId: string, dir: -1 | 1) => void
  onRemoveStep: (stepId: string) => void
  onAddStep: (mode: StepMode) => void
  onAddParallelSplit: () => void
  onUndo: () => void
  onRedo: () => void
  onOpenWorkflowSettings?: () => void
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
  moveUpBlock,
  moveDownBlock,
  localHostLabel,
  syntaxError,
  canUndo,
  canRedo,
  originBadge,
  onSelectStep,
  onMoveStep,
  onRemoveStep,
  onAddStep,
  onAddParallelSplit,
  onUndo,
  onRedo,
  onOpenWorkflowSettings,
  onConnectSteps,
}: EditorDagCanvasProps) {
  const { t } = useTranslation('tasks')
  const flow = useReactFlow()
  const box = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  const [zoomPct, setZoomPct] = useState(100)
  // The steps come deferred: the focus waits for the ones the change made.
  const [pending, setPending] = useState<{
    control: NodeControl
    before: WorkflowAstStep[]
  } | null>(null)
  const refocus = pending && pending.before !== steps ? pending.control : null

  const handleMove = useCallback(
    (stepId: string, dir: -1 | 1) => {
      onMoveStep(stepId, dir)
      setPending({ control: dir < 0 ? 'up' : 'down', before: steps })
    },
    [onMoveStep, steps],
  )
  // The step's node goes with its buttons, so the node selected in its place takes the focus.
  const handleRemove = useCallback(
    (stepId: string) => {
      onRemoveStep(stepId)
      setPending({ control: 'node', before: steps })
    },
    [onRemoveStep, steps],
  )
  const handleRefocused = useCallback(() => setPending(null), [])

  const drawn = useMemo(() => {
    if (!workflow || workflow.steps.length === 0) return null
    return {
      ...workflow,
      steps: workflow.steps.map((step) => ({ ...step, youReview: false })),
    }
  }, [workflow])

  const laneEdges = useMemo(() => (drawn ? flowLaneEdges(drawn) : []), [drawn])
  const labelEntries = useMemo(() => {
    if (!workflow) return []
    return laneEdges.flatMap((edge) => {
      const sourceStep = workflow.steps.find((s) => s.id === edge.from)
      const outcomeText = edge.outcomes.join(' / ')
      const limit =
        sourceStep?.outcomes.find((o) => o.name === edge.outcomes[0])?.limit ??
        workflow.sendBackLimit
      const text = edge.back
        ? `${outcomeText} · ≤${limit}`
        : edge.to === 'end:dropped'
          ? outcomeText || null
          : null
      return text ? [{ id: edge.id, text }] : []
    })
  }, [laneEdges, workflow])
  const { labelSizeOf, probe: labelProbe } = useEdgeLabelSizes(
    labelEntries,
    EDITOR_EDGE_LABEL_CLASS,
    { fontSize: 10, padX: 16, height: 18, maxWidth: 240 },
  )

  const layout = useMemo(
    () => (drawn ? layoutFlow(drawn, METRICS, { labelSizeOf }) : null),
    [drawn, labelSizeOf],
  )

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
          moveUpBlock: selectedStepId === n.id ? moveUpBlock : null,
          moveDownBlock: selectedStepId === n.id ? moveDownBlock : null,
          canDelete,
          localHostLabel,
          onSelect: onSelectStep,
          onMove: handleMove,
          onRemove: handleRemove,
          refocus: selectedStepId === n.id ? refocus : null,
          onRefocused: handleRefocused,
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
    moveUpBlock,
    moveDownBlock,
    canDelete,
    localHostLabel,
    onSelectStep,
    handleMove,
    handleRemove,
    refocus,
    handleRefocused,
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
    const measure = () => {
      const height = el.clientHeight + hostNoticeRoom()
      setSize((prev) =>
        prev.width === el.clientWidth && prev.height === height
          ? prev
          : { width: el.clientWidth, height },
      )
    }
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
    const vp = placement(layout, size)
    setZoomPct(Math.round(vp.zoom * 100))
    void flow.setViewport(vp, { duration: 150 })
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

  const handleViewportChange = useCallback((vp: Viewport) => {
    setZoomPct(Math.round(vp.zoom * 100))
  }, [])

  return (
    <div ref={box} className="relative min-h-0 flex-1 overflow-hidden bg-(--thread-card)">
      {labelProbe}
      {syntaxError && (
        <div className="pointer-events-none absolute inset-x-3 top-14 z-20 flex justify-center">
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
          onViewportChange={handleViewportChange}
          proOptions={{ hideAttribution: true }}
        >
          <Background
            variant={BackgroundVariant.Dots}
            gap={18}
            size={1}
            color="var(--thread-line-strong)"
          />

          {/* 左上角悬浮操作胶囊：融合新增节点与撤销/重做，彻底减轻顶栏压力 */}
          <Panel
            position="top-left"
            className="m-3! inline-flex flex-wrap items-center gap-1 rounded-xl border border-(--border-subtle) bg-surface/95 p-1 shadow-(--thread-card-shadow) backdrop-blur-[calc(var(--blur-subtle)*2/3)]"
          >
            <Button
              size="xs"
              variant="quiet"
              onClick={() => onAddStep('auto')}
              disabled={!!syntaxError}
            >
              <Glyph icon={Add01Icon} size={11} />
              <span>{t('editor.addStepShort')}</span>
            </Button>
            <Button
              size="xs"
              variant="quiet"
              onClick={() => onAddStep('input')}
              disabled={!!syntaxError}
            >
              <Glyph icon={UserIcon} size={11} />
              <span>{t('editor.addHuman')}</span>
            </Button>
            <Button
              size="xs"
              variant="quiet"
              onClick={onAddParallelSplit}
              disabled={!!syntaxError || !selectedStepId}
              title={t('editor.addParallelHint')}
            >
              <Glyph icon={GitForkIcon} size={11} />
              <span>{t('editor.addParallelShort')}</span>
            </Button>
            <span aria-hidden className="mx-0.5 h-4 w-px bg-(--border-subtle)" />
            <Button
              size="icon-xs"
              variant="quiet"
              disabled={!canUndo}
              aria-label={t('editor.undo')}
              title={t('editor.undo')}
              onClick={onUndo}
            >
              <Glyph icon={UndoIcon} size={13} />
            </Button>
            <Button
              size="icon-xs"
              variant="quiet"
              disabled={!canRedo}
              aria-label={t('editor.redo')}
              title={t('editor.redo')}
              onClick={onRedo}
            >
              <Glyph icon={RedoIcon} size={13} />
            </Button>
          </Panel>

          {/* 右上角轻量来源与多语言角标，点击直达右侧「流程设置」Tab */}
          {originBadge && onOpenWorkflowSettings && (
            <Panel position="top-right" className="m-3!">
              <button
                type="button"
                onClick={onOpenWorkflowSettings}
                title={t('editor.openWorkflowSettings')}
                className="inline-flex h-control items-center gap-1.5 rounded-full border border-(--border-subtle) bg-surface/92 px-2.5 text-caption text-secondary shadow-(--thread-card-shadow) backdrop-blur-[calc(var(--blur-subtle)*2/3)] transition-colors hover:bg-surface hover:text-primary"
              >
                <Glyph icon={Store01Icon} size={12} className="shrink-0 text-tertiary" />
                <span className="max-w-52 truncate">{originBadge}</span>
              </button>
            </Panel>
          )}

          <Panel
            position="bottom-right"
            className="m-3! inline-flex items-center gap-0.5 rounded-lg border border-(--border-subtle) bg-surface/95 p-0.5 shadow-(--thread-card-shadow) backdrop-blur-[calc(var(--blur-subtle)*2/3)]"
          >
            <button
              type="button"
              aria-label={t('flow.zoomOut')}
              title={t('flow.zoomOut')}
              onClick={() => void flow.zoomOut({ duration: 120 })}
              className="grid size-6.5 place-items-center rounded-md text-secondary hover:bg-hover hover:text-primary"
            >
              <Glyph icon={MinusSignIcon} size={12} />
            </button>
            <button
              type="button"
              aria-label={t('flow.fit')}
              title={t('flow.fit')}
              onClick={fit}
              className="h-6.5 min-w-10 rounded-md px-1 text-[calc(11px*var(--ui-scale))] font-medium text-secondary tabular-nums hover:bg-hover hover:text-primary"
            >
              {zoomPct}%
            </button>
            <button
              type="button"
              aria-label={t('flow.zoomIn')}
              title={t('flow.zoomIn')}
              onClick={() => void flow.zoomIn({ duration: 120 })}
              className="grid size-6.5 place-items-center rounded-md text-secondary hover:bg-hover hover:text-primary"
            >
              <Glyph icon={Add01Icon} size={12} />
            </button>
            <button
              type="button"
              aria-label={t('flow.fit')}
              title={t('flow.fit')}
              onClick={fit}
              className="grid size-6.5 place-items-center rounded-md text-secondary hover:bg-hover hover:text-primary"
            >
              <Glyph icon={ArrowExpand01Icon} size={12} />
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

function MoveButton({
  ref,
  icon,
  label,
  disabled,
  block,
  onMove,
}: {
  ref: Ref<HTMLButtonElement>
  icon: typeof ArrowUp01Icon
  label: string
  disabled: boolean
  block: StepMoveBlock | null
  onMove: () => void
}) {
  const { t } = useTranslation('tasks')
  const reasonId = useId()
  const blocked = block !== null && !disabled
  const reason = !blocked
    ? null
    : block.reason === 'parallel'
      ? t('editor.moveBlockedParallel', { name: block.stepName })
      : t('editor.moveBlockedLinks')
  // Blocked is not `disabled`: the button keeps its focus and hover, or the reason could not be
  // reached. It is one element either way, since a move can block the very button that has focus.
  return (
    <>
      <Tooltip disabled={!blocked}>
        <TooltipTrigger
          render={
            <button
              ref={ref}
              type="button"
              disabled={disabled}
              aria-disabled={blocked || undefined}
              aria-label={label}
              aria-describedby={blocked ? reasonId : undefined}
              title={blocked ? undefined : label}
              onClick={blocked ? undefined : onMove}
              className={cn(
                'grid size-5 place-items-center rounded hover:bg-hover disabled:opacity-35 aria-disabled:opacity-35',
                blocked && 'cursor-default hover:bg-transparent',
              )}
            />
          }
        >
          <Glyph icon={icon} size={11} />
        </TooltipTrigger>
        <TooltipContent>{reason}</TooltipContent>
      </Tooltip>
      {blocked && (
        <span id={reasonId} className="sr-only">
          {reason}
        </span>
      )}
    </>
  )
}

const EditorStepNode = memo(function EditorStepNode({ data }: NodeProps) {
  const {
    step,
    index,
    selected,
    canMoveUp,
    canMoveDown,
    moveUpBlock,
    moveDownBlock,
    canDelete,
    localHostLabel,
    onSelect,
    onMove,
    onRemove,
    refocus,
    onRefocused,
  } = data as StepNodeData
  const { t } = useTranslation('tasks')
  const node = useRef<HTMLDivElement>(null)
  const up = useRef<HTMLButtonElement>(null)
  const down = useRef<HTMLButtonElement>(null)
  const toolCount = step.tools.mcp.length + step.tools.skills.length
  const parallelCount = step.outcomes.reduce((max, o) => Math.max(max, o.to.length), 0)

  // Reordering the nodes takes the focus off the pressed button, and so does disabling it at an end.
  useLayoutEffect(() => {
    if (!refocus) return
    const held = document.activeElement
    // Only a focus that was lost or is still in the canvas: it may have moved on meanwhile.
    if (!held || held === document.body || held.closest('.react-flow')) {
      const button = refocus === 'up' ? up.current : refocus === 'down' ? down.current : null
      const target = button && !button.disabled ? button : node.current
      target?.focus({ preventScroll: true })
    }
    onRefocused()
  }, [refocus, onRefocused])

  return (
    <div
      ref={node}
      role="button"
      tabIndex={0}
      onClick={(e) => {
        e.stopPropagation()
        onSelect(step.id)
      }}
      onKeyDown={(e) => {
        // The buttons inside take their own keys.
        if (e.target !== e.currentTarget) return
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onSelect(step.id)
        }
      }}
      style={{ width: METRICS.nodeW, minHeight: METRICS.nodeH }}
      className={cn(
        // 显式开启 pointer-events-auto，确保节点点击、手柄连线与快捷操作在所有状态下均可响应。
        'group/node pointer-events-auto relative flex cursor-pointer flex-col justify-between gap-1.5 rounded-xl bg-surface px-3 py-2.5 text-left shadow-(--thread-card-shadow) transition-shadow hover:shadow-(--thread-float-shadow)',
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
        <span
          className={cn(
            'inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 text-[calc(10.5px*var(--ui-scale))] font-semibold tabular-nums',
            selected ? 'bg-(--control-on-tint) text-(--control-on)' : 'bg-subtle text-secondary',
          )}
        >
          {String(index + 1).padStart(2, '0')}
        </span>
        <span className="min-w-0 flex-1 truncate text-ui font-medium text-primary">
          {step.name || step.id}
        </span>
        <span
          className={cn(
            'shrink-0 rounded-full px-1.5 py-0.5 text-[calc(10px*var(--ui-scale))] font-medium',
            step.mode === 'input' || step.mode === 'review'
              ? 'bg-[color-mix(in_srgb,var(--attention)_11%,transparent)] text-(--attention)'
              : step.mode === 'collab'
                ? 'bg-(--control-on-tint) text-(--control-on)'
                : 'bg-subtle text-secondary',
          )}
        >
          {t(stepModeLabelKey(step.mode))}
        </span>
        {selected && (
          <span
            className="nodrag nopan inline-flex shrink-0 items-center gap-0.5"
            onClick={(e) => e.stopPropagation()}
          >
            <MoveButton
              ref={up}
              icon={ArrowUp01Icon}
              label={t('editor.moveUp')}
              disabled={!canMoveUp}
              block={moveUpBlock}
              onMove={() => onMove(step.id, -1)}
            />
            <MoveButton
              ref={down}
              icon={ArrowDown01Icon}
              label={t('editor.moveDown')}
              disabled={!canMoveDown}
              block={moveDownBlock}
              onMove={() => onMove(step.id, 1)}
            />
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

      <div className="flex flex-wrap items-center gap-1 pl-6 text-[calc(10.5px*var(--ui-scale))]">
        {step.mode !== 'input' && (
          <span className="rounded bg-subtle px-1.5 py-0.5 text-[calc(10px*var(--ui-scale))] font-medium text-secondary">
            {t(outputBadgeKey(step.output))}
          </span>
        )}
        {step.mode === 'input' ? (
          <span className="inline-flex items-center gap-0.5 text-(--attention)">
            <Glyph icon={UserIcon} size={10} />
            <span>{t('editor.badgeByYou')}</span>
          </span>
        ) : step.host ? (
          <span className="inline-flex max-w-28 items-center gap-0.5 truncate rounded bg-(--control-on-tint) px-1.5 py-0.5 font-medium text-(--control-on)">
            <Glyph icon={ComputerIcon} size={10} className="shrink-0" />
            <span className="truncate">{step.host}</span>
          </span>
        ) : (
          <span className="inline-flex items-center gap-0.5 rounded bg-[color-mix(in_srgb,var(--agent-violet)_10%,transparent)] px-1.5 py-0.5 text-(--agent-violet)">
            <Glyph icon={SparklesIcon} size={10} />
            <span className="truncate">{localHostLabel}</span>
          </span>
        )}
        {parallelCount > 1 && (
          <span className="inline-flex items-center gap-0.5 rounded bg-(--control-on-tint) px-1.5 py-0.5 font-medium text-(--control-on)">
            <Glyph icon={GitForkIcon} size={10} />
            <span>{t('editor.badgeParallel', { count: parallelCount })}</span>
          </span>
        )}
        {toolCount > 0 && (
          <span className="inline-flex items-center gap-0.5 rounded bg-subtle px-1.5 py-0.5 text-secondary">
            <Glyph icon={PlugSocketIcon} size={10} />
            <span>{t('editor.badgeTools', { count: toolCount })}</span>
          </span>
        )}
        {step.reviewOf.length > 0 && (
          <span className="rounded bg-[color-mix(in_srgb,var(--agent-violet)_11%,transparent)] px-1.5 py-0.5 text-[calc(10px*var(--ui-scale))] font-medium text-(--agent-violet)">
            {t('editor.badgeCrossReview')}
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
      <span className="pointer-events-none absolute top-[calc(100%+4px)] text-[calc(10.5px*var(--ui-scale))] font-medium whitespace-nowrap text-tertiary">
        {end === 'done' ? t('flow.end.done') : t('flow.end.dropped')}
      </span>
    </div>
  )
})

const EditorFlowEdge = memo(function EditorFlowEdge({ data }: EdgeProps) {
  const { edge, label, dashed, back } = data as EdgeData
  const { points, dot } = edge.join ? intoJoin(edge.points) : { points: edge.points, dot: null }
  const [lx, ly] = edge.label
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
              'pointer-events-none absolute shadow-(--thread-card-shadow)',
              EDITOR_EDGE_LABEL_CLASS,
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
