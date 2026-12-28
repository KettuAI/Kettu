import {
  Fragment,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type Ref,
  type WheelEvent as ReactWheelEvent,
} from 'react'
import {
  Add01Icon,
  Alert02Icon,
  ArrowExpand01Icon,
  ComputerIcon,
  FlowIcon,
  FullScreenIcon,
  LeftToRightListBulletIcon,
  Link01Icon,
  MinusSignIcon,
  PencilEdit02Icon,
  PinIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  Tick02Icon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ModelOrigin } from '@shared/provider-model-display'
import type { AgentId } from '@shared/thread'
import { isWorkflowPermissionMode, WORKFLOW_PERMISSION_MODES } from '@shared/permission-modes'
import {
  MAX_WORKFLOW_DURATION_MINUTES,
  MAX_WORKFLOW_ROUNDS,
  isLocalHostAlias,
  stepModeOf,
  type StepMode,
  type StepPick,
  type Workflow,
  type WorkflowStep,
} from '@shared/workflow'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Ring } from '@renderer/components/ui/ring'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { ModelWords } from '@renderer/features/agents/model-words'
import { MODE_GLYPH, modeLook } from '@renderer/features/session/composer/modes'
import { Glyph } from '@renderer/features/shell/glyph'
import {
  flowLaneEdges,
  headOf,
  layoutFlow,
  pathOf,
  type FlowEdge,
  type FlowEdgeRef,
  type FlowLayout,
  type FlowMetrics,
} from '@renderer/features/tasks/flow-layout'
import { useEdgeLabelSizes } from '@renderer/features/tasks/use-edge-label-sizes'
import { outcomeTitle } from '@renderer/features/tasks/model'
import { cn } from '@renderer/lib/utils'
import { rowGlide } from '@renderer/lib/row-glide'
import { useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useAgentProvidersStore } from '@renderer/stores/agent-providers'
import { agentName } from '@renderer/stores/agents'
import { useLocalHostLabel, useOtherHosts } from '@renderer/stores/hosts'
import { hostScope, LOCAL_SCOPE } from '@renderer/stores/host-scope'
import { openWorkflowEditor } from '@renderer/stores/view'
import { useHostWorkflows } from '@renderer/stores/workflows'
import { useLevelName } from '@renderer/features/session/composer/level-name'
import { computeAutoPoolPreflight, useAutoPoolCatalog } from './workflow-auto-pool'
import { AutoModelPoolPicker } from './workflow-auto-pool-picker'
import {
  localStepName,
  pickNames,
  resolveEffectiveStepSpec,
  type EffectiveStepSpec,
} from './workflow-picks'
import {
  chooseWorkflowPermissionMode,
  getWorkflowDraftOverrides,
  setDraftAutoPool,
  setDraftCircuitBreaker,
  setDraftStepModelMode,
  useWorkflowChoice,
} from './workflow-choice'
import { WorkflowStepInspector } from './workflow-step-inspector'

const glideSteps = rowGlide('[data-step-row]')

/** 常规流程竖版蓝图指标（单排 ≤ 2 节点，宽裕舒展、完整显示 Harness · Agent · Model · Effort）。 */
const STANDARD_METRICS: FlowMetrics = {
  nodeW: 360,
  nodeH: 66,
  endSize: 22,
  colGap: 18,
  rowGap: 26,
  laneStart: 30,
  laneGap: 20,
  labelRoom: 88,
  slot: 14,
  inset: 18,
  bend: 12,
  pad: 16,
}

/** 复杂多路并行流程（单排 ≥ 3 路并行）自动使用 248px 双行执行槽宽卡，防横向过宽与截断。 */
const PARALLEL_DENSE_METRICS: FlowMetrics = {
  nodeW: 248,
  nodeH: 82,
  endSize: 22,
  colGap: 16,
  rowGap: 28,
  laneStart: 28,
  laneGap: 18,
  labelRoom: 84,
  slot: 14,
  inset: 18,
  bend: 12,
  pad: 16,
}

/** 精工迷你思考力度弧盘（对齐原生 ModelMenu 刻度感）。 */
function EffortArcIcon({ level }: { level: string }) {
  const norm = level.toLowerCase()
  const pct =
    norm.includes('min') || norm.includes('low') || norm === 'fast'
      ? 0.3
      : norm.includes('med') || norm.includes('bal')
        ? 0.56
        : norm.includes('xhigh') || norm.includes('max') || norm.includes('ultra')
          ? 1
          : 0.8
  return (
    <Ring
      value={pct}
      size={10.6}
      width={1.4}
      open={0.28}
      className="m-[0.95px] [--ring-fill:color-mix(in_srgb,currentColor_88%,transparent)] [--ring-track:color-mix(in_srgb,currentColor_22%,transparent)]"
    />
  )
}

export interface WorkflowBlueprintHandle {
  /** Brings a step into view and opens its settings. */
  showStep(stepId: string): void
}

/**
 * P1 精工竖版执行蓝图 + H1 墨黑细虚线人工拍板节点 + 复杂流程三层弹性：
 * 1. 每张 Agent 节点双段设计（上半区步骤语义，下半区执行槽直显 Harness · Agent · Model · 思考弧盘 · Pin/跨机标）；
 * 2. 人工拍板节点采用 H1（零砖红，细虚线暂停框 + 墨黑实心小人圆徽 + 礼貌暂停说明）；
 * 3. ≤ 5 步且 ≤ 2 路并行时 1:1 自然铺开；≥ 6 步或 ≥ 3 路并行自动进入封顶可平移缩放微画布；
 * 4. 顶栏支持一键切换 `[DAG | 清单]` 核对视图与 `⤢ Expand` 全屏大图审配弹窗。
 */
export function WorkflowBlueprint({
  ref,
  workflow,
  workflowId,
  workflowLabel,
  hostId,
  draftScopeKey,
  sessionPick,
  workflowPins,
  draftPins,
}: {
  ref?: Ref<WorkflowBlueprintHandle>
  workflow: Workflow
  workflowId: string | null
  workflowLabel: string
  hostId: string | null
  draftScopeKey: string | null
  sessionPick: StepPick | null
  workflowPins: Record<string, StepPick>
  draftPins: Record<string, StepPick>
}) {
  const levelName = useLevelName()
  const { t } = useTranslation(['session', 'tasks', 'common'])
  const otherHosts = useOtherHosts()
  const localHostLabel = useLocalHostLabel(t('tasks:pin.thisComputer'))
  const scope = hostId === null ? LOCAL_SCOPE : hostScope(hostId)
  const defaultStepAgent = scope.useSettingsStore((s) => s.settings.workflow.defaultStepAgent)
  const hostWorkflows = useHostWorkflows(hostId)
  const hostAutoPool = hostWorkflows.settings?.autoModelPool ?? null
  const draftOverrides = useWorkflowChoice((s) =>
    getWorkflowDraftOverrides(s.draftOverrides, draftScopeKey),
  )
  const draftStepModelMode = draftOverrides.stepModelMode
  const draftAutoPoolOverride = draftOverrides.autoPoolOverride
  const draftPermissionMode = draftOverrides.permissionMode
  const isAutoMode =
    draftStepModelMode === 'auto' ||
    (draftStepModelMode === 'default' && defaultStepAgent?.mode === 'auto')
  const effectiveAutoPool =
    draftAutoPoolOverride !== undefined ? draftAutoPoolOverride : hostAutoPool
  const { statusOf } = useAutoPoolCatalog(hostId)
  const poolPreflight = useMemo(
    () =>
      isAutoMode
        ? computeAutoPoolPreflight({
            pool: effectiveAutoPool,
            statusOf,
            workflow,
            workflowPins,
            draftPins,
          })
        : null,
    [isAutoMode, effectiveAutoPool, statusOf, workflow, workflowPins, draftPins],
  )
  const hasPoolWarning =
    poolPreflight !== null &&
    effectiveAutoPool !== null &&
    (effectiveAutoPool.length === 0 ||
      poolPreflight.usableCount === 0 ||
      poolPreflight.pinConflicts.length > 0 ||
      poolPreflight.reviewConflict)
  const draftMaxRounds = draftOverrides.maxRounds
  const draftMaxDuration = draftOverrides.maxDurationMinutes
  const effectiveMaxRounds =
    draftMaxRounds !== undefined ? draftMaxRounds : (workflow.maxRounds ?? null)
  const effectiveMaxDuration =
    draftMaxDuration !== undefined ? draftMaxDuration : (workflow.maxDurationMinutes ?? null)
  const breakerActive = effectiveMaxRounds !== null || effectiveMaxDuration !== null
  const customSettingsCount =
    (isAutoMode ? 1 : 0) +
    (draftAutoPoolOverride !== undefined ? 1 : 0) +
    (draftMaxRounds !== undefined || draftMaxDuration !== undefined ? 1 : 0) +
    (draftPermissionMode !== null ? 1 : 0)
  const localAgentOptions = useAgentOptionsStore((s) => s.byId)
  const remoteAgentOptions = useAgentOptionsStore((s) => s.hosts)

  const [viewMode, setViewMode] = useState<'dag' | 'list'>('dag')
  const [expanded, setExpanded] = useState(false)
  const [selectedState, setSelectedState] = useState<{ workflow: Workflow; id: string | null }>({
    workflow,
    id: null,
  })
  const [hoveredState, setHoveredState] = useState<{ workflow: Workflow; id: string | null }>({
    workflow,
    id: null,
  })
  const selectedStepId = selectedState.workflow === workflow ? selectedState.id : null
  const hoveredStepId = hoveredState.workflow === workflow ? hoveredState.id : null
  const setSelectedStepId = useCallback(
    (id: string | null) => setSelectedState({ workflow, id }),
    [workflow],
  )
  const setHoveredStepId = useCallback(
    (id: string | null) => setHoveredState({ workflow, id }),
    [workflow],
  )

  const stepIndexById = useMemo(
    () => new Map(workflow.steps.map((s, i) => [s.id, i])),
    [workflow.steps],
  )
  const stepById = useMemo(() => new Map(workflow.steps.map((s) => [s.id, s])), [workflow.steps])

  // Review steps already show their `Review` mode badge on the node itself, so omit the redundant
  // self-loop send-back arrow (matching Flowchart & EditorDagCanvas) to prevent label overlap.
  const drawnWorkflow = useMemo(
    () => ({
      ...workflow,
      steps: workflow.steps.map((step) => ({ ...step, youReview: false })),
    }),
    [workflow],
  )
  const laneEdges = useMemo(() => flowLaneEdges(drawnWorkflow), [drawnWorkflow])
  const laneLabelText = useCallback(
    (edge: Pick<FlowEdgeRef, 'from' | 'outcomes' | 'back'>): string | null => {
      if (edge.outcomes.length > 0) {
        return edge.outcomes.map((o) => outcomeTitle(workflow, edge.from, o)).join(t('tasks:or'))
      }
      return t('tasks:flow.youSendBack')
    },
    [workflow, t],
  )
  const labelEntries = useMemo(
    () =>
      laneEdges.flatMap((edge) => {
        const text = laneLabelText(edge)
        return text ? [{ id: edge.id, text }] : []
      }),
    [laneEdges, laneLabelText],
  )
  const { labelSizeOf, probe: labelProbe } = useEdgeLabelSizes(labelEntries, 'kettu-wf-edge-pill', {
    fontSize: 10.5,
    padX: 14,
    height: 18,
    maxWidth: 240,
  })
  // 计算工作流结构复杂度：是否需要双行紧凑卡、封顶 Pan/Zoom 视口。
  const probeLayout = useMemo(
    () => layoutFlow(drawnWorkflow, STANDARD_METRICS, { labelSizeOf }),
    [drawnWorkflow, labelSizeOf],
  )
  const rowCounts = useMemo(() => {
    const map = new Map<number, number>()
    for (const n of probeLayout.nodes) map.set(n.row, (map.get(n.row) ?? 0) + 1)
    return map
  }, [probeLayout.nodes])
  const maxParallel = useMemo(() => Math.max(1, ...rowCounts.values()), [rowCounts])
  const isDenseParallel = maxParallel >= 3
  const metrics = isDenseParallel ? PARALLEL_DENSE_METRICS : STANDARD_METRICS
  const layout = useMemo(
    () =>
      isDenseParallel
        ? layoutFlow(drawnWorkflow, PARALLEL_DENSE_METRICS, { labelSizeOf })
        : probeLayout,
    [drawnWorkflow, isDenseParallel, labelSizeOf, probeLayout],
  )
  const isComplex = workflow.steps.length >= 6 || maxParallel >= 3 || layout.height > 460

  const root = useRef<HTMLDivElement>(null)
  useImperativeHandle(
    ref,
    () => ({
      showStep: (stepId) => {
        // A step of a large flow may be outside the canvas, while the list has a row for each.
        if (isComplex) setViewMode('list')
        requestAnimationFrame(() => {
          root.current
            ?.querySelector(`[data-step-id="${CSS.escape(stepId)}"]`)
            ?.scrollIntoView({ block: 'nearest' })
          setSelectedStepId(stepId)
        })
      },
    }),
    [isComplex, setSelectedStepId],
  )

  // 按行分组步骤，供「执行核对清单 List 视图」展示清晰并行组。
  const groupedRows = useMemo(() => {
    const byRow = new Map<number, WorkflowStep[]>()
    for (const node of layout.nodes) {
      const step = stepById.get(node.id)
      if (!step) continue
      const list = byRow.get(node.row) ?? []
      list.push(step)
      byRow.set(node.row, list)
    }
    return [...byRow.entries()].sort((a, b) => a[0] - b[0]).map(([, steps]) => steps)
  }, [layout.nodes, stepById])

  // 计算每一步的真实执行规格，并汇总顶栏展示的去重 Harness 列表与人工暂停点计数。
  const specsByStepId = useMemo(() => {
    const map = new Map<string, EffectiveStepSpec>()
    for (const step of workflow.steps) {
      map.set(
        step.id,
        resolveEffectiveStepSpec(step, {
          draftPin: draftPins[step.id] ?? null,
          workflowPin: workflowPins[step.id] ?? null,
          sessionPick,
          defaultStepAgent,
          autoMode: isAutoMode,
        }),
      )
    }
    return map
  }, [workflow.steps, draftPins, workflowPins, sessionPick, defaultStepAgent, isAutoMode])

  const summaryStats = useMemo(() => {
    const agents: AgentId[] = []
    const seen = new Set<AgentId>()
    let pauses = 0
    for (const spec of specsByStepId.values()) {
      if (spec.kind === 'human') pauses += 1
      if (spec.agentId && !seen.has(spec.agentId)) {
        seen.add(spec.agentId)
        agents.push(spec.agentId)
      }
    }
    return { agents, pauses }
  }, [specsByStepId])

  const hostLabelFor = useCallback(
    (spec: string | null | undefined): string | null => {
      if (!spec || isLocalHostAlias(spec)) return null
      return (
        otherHosts.find((h) => h.id === spec || h.name.toLowerCase() === spec.trim().toLowerCase())
          ?.name ?? spec
      )
    },
    [otherHosts],
  )

  const resolveDisplayNames = useCallback(
    (spec: EffectiveStepSpec) => {
      if (!spec.agentId)
        return {
          agent: null,
          model: null,
          origin: null,
          effort: null,
          effectiveHostId: hostId,
        }
      const effectiveHostId =
        spec.hostSpec && !isLocalHostAlias(spec.hostSpec)
          ? (otherHosts.find(
              (h) =>
                h.id === spec.hostSpec ||
                h.name.toLowerCase() === spec.hostSpec?.trim().toLowerCase(),
            )?.id ?? hostId)
          : hostId
      const entry =
        effectiveHostId === null
          ? localAgentOptions[spec.agentId]
          : remoteAgentOptions[effectiveHostId]?.[spec.agentId]
      const names = pickNames(
        entry,
        { agentId: spec.agentId, model: spec.model, effort: spec.effort },
        useAgentProvidersStore.getState().byHost[effectiveHostId ?? '__local__']?.providers,
      )
      return {
        agent: agentName(spec.agentId, effectiveHostId),
        model: names.model,
        origin: names.origin,
        effort: spec.effort ? levelName(spec.effort, names.effort) : null,
        effectiveHostId,
      }
    },
    [hostId, otherHosts, localAgentOptions, remoteAgentOptions, levelName],
  )

  const selectedStep = selectedStepId ? (stepById.get(selectedStepId) ?? null) : null
  const firstAgentStep = useMemo(
    () => workflow.steps.find((s) => s.by === 'agent') ?? null,
    [workflow.steps],
  )

  const edgeLabelText = useCallback(
    (edge: FlowEdge): string | null => {
      if (!edge.back && edge.points.length <= 4) return null
      if (edge.outcomes.length > 0) {
        return edge.outcomes.map((o) => outcomeTitle(workflow, edge.from, o)).join(t('tasks:or'))
      }
      return t('tasks:flow.youSendBack')
    },
    [workflow, t],
  )

  return (
    <>
      <div
        ref={root}
        className={cn(
          'kettu-wf-blueprint relative mt-3.5 flex w-full flex-col rounded-2xl',
          isComplex && 'kettu-wf-blueprint--wide',
        )}
      >
        {labelProbe}
        {/* 毛玻璃蓝图摘要顶栏：1 秒看清涉及的 Agent、人工暂停点，以及 [DAG | List] 与 ⤢ 大图切换 */}
        <div className="kettu-wf-bp-head flex h-9 items-center justify-between gap-2 px-3.5 text-small">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate font-medium text-secondary">
              {t('newSession.workflow.blueprintTitle', { count: workflow.steps.length })}
            </span>
            {summaryStats.agents.length > 0 && (
              <span className="inline-flex shrink-0 items-center gap-1.5 text-tertiary">
                <span className="kettu-wf-stack-marks">
                  {summaryStats.agents.slice(0, 4).map((id) => (
                    <span key={id}>
                      <AgentMark agent={id} size={11} hostId={hostId} />
                    </span>
                  ))}
                </span>
                <span className="tabular-nums">
                  {t('newSession.workflow.agentCountSummary', {
                    count: summaryStats.agents.length,
                  })}
                </span>
              </span>
            )}
            {summaryStats.pauses > 0 && (
              <span className="kettu-wf-human-pill shrink-0 tabular-nums">
                {t('newSession.workflow.pauseCountSummary', { count: summaryStats.pauses })}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {/* Quiet folded Execution Settings popover (zero-cockpit default) */}
            <Popover>
              <PopoverTrigger
                render={
                  <button
                    type="button"
                    title={t('newSession.workflow.executionSettingsTitle')}
                    aria-label={t('newSession.workflow.executionSettingsTitle')}
                    className={cn(
                      'inline-flex h-6 items-center gap-1 rounded-[7px] px-2 text-[calc(11px*var(--ui-scale))] font-medium transition-colors',
                      hasPoolWarning
                        ? 'bg-(--warning-tint) text-warning hover:opacity-90'
                        : customSettingsCount > 0
                          ? 'bg-(--control-on-tint) text-(--control-on) hover:opacity-90'
                          : 'bg-subtle text-tertiary hover:bg-hover hover:text-primary',
                    )}
                  />
                }
              >
                <Glyph
                  icon={hasPoolWarning ? Alert02Icon : SlidersHorizontalIcon}
                  size={11}
                  className="shrink-0"
                />
                <span>{t('newSession.workflow.executionSettings')}</span>
                {customSettingsCount > 0 && !hasPoolWarning && (
                  <span className="inline-flex size-3.75 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--control-on)_18%,transparent)] text-[calc(10px*var(--ui-scale))] tabular-nums">
                    {customSettingsCount}
                  </span>
                )}
              </PopoverTrigger>
              <PopoverContent
                side="bottom"
                align="end"
                sideOffset={6}
                className="flex w-84 max-w-[92vw] flex-col gap-3 p-3.5"
              >
                <div className="flex flex-col gap-0.5">
                  <span className="text-meta font-semibold text-primary">
                    {t('newSession.workflow.executionSettingsTitle')}
                  </span>
                  <span className="text-small text-tertiary">
                    {t('newSession.workflow.executionSettingsHint')}
                  </span>
                </div>

                {/* 1. 2-layer model scheduling: Follow tray model vs Auto */}
                <div className="flex flex-col gap-2">
                  <span className="text-small font-medium text-secondary">
                    {t('newSession.workflow.modelPolicyHeading')}
                  </span>
                  <div
                    role="radiogroup"
                    aria-label={t('workflow.autoPool.taskStrategyLabel')}
                    className="grid grid-cols-2 gap-1 rounded-[9px] bg-subtle p-0.5 shadow-[inset_0_0_0_0.5px_var(--border-subtle)]"
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={!isAutoMode}
                      onClick={() => setDraftStepModelMode(draftScopeKey, 'follow')}
                      className={cn(
                        'inline-flex h-7 items-center justify-center rounded-[7px] px-2 text-small font-medium transition-colors',
                        !isAutoMode
                          ? 'bg-surface text-primary shadow-xs'
                          : 'text-tertiary hover:text-primary',
                      )}
                    >
                      <span className="truncate">{t('workflow.autoPool.strategyDefault')}</span>
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={isAutoMode}
                      onClick={() => setDraftStepModelMode(draftScopeKey, 'auto')}
                      className={cn(
                        'inline-flex h-7 items-center justify-center rounded-[7px] px-2 text-small font-medium transition-colors',
                        isAutoMode
                          ? 'bg-surface text-primary shadow-xs'
                          : 'text-tertiary hover:text-primary',
                      )}
                    >
                      <span className="truncate">{t('workflow.autoPool.strategyAuto')}</span>
                    </button>
                  </div>
                  {isAutoMode && (
                    <AutoModelPoolPicker
                      hostId={hostId}
                      value={effectiveAutoPool}
                      onChange={(next) => {
                        setDraftStepModelMode(draftScopeKey, 'auto')
                        setDraftAutoPool(draftScopeKey, next)
                      }}
                      inherited={{
                        pool: hostAutoPool,
                        isOverridden: draftAutoPoolOverride !== undefined,
                        onReset: () => setDraftAutoPool(draftScopeKey, undefined),
                      }}
                      workflow={workflow}
                      workflowPins={workflowPins}
                      draftPins={draftPins}
                      compact
                    />
                  )}
                </div>

                {/* 2. Global circuit breaker caps */}
                <div className="flex flex-col gap-1.5 border-t border-(--border-subtle) pt-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-small font-medium text-secondary">
                      {t('workflow.card.breaker.title')}
                    </span>
                    {breakerActive && (
                      <button
                        type="button"
                        onClick={() =>
                          setDraftCircuitBreaker(draftScopeKey, {
                            maxRounds: null,
                            maxDurationMinutes: null,
                          })
                        }
                        className="text-small text-link hover:underline"
                      >
                        {t('workflow.card.breaker.reset')}
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <label className="flex flex-col gap-1">
                      <span className="text-small text-tertiary">
                        {t('workflow.card.breaker.maxRounds')}
                      </span>
                      <input
                        type="number"
                        min={1}
                        max={MAX_WORKFLOW_ROUNDS}
                        value={effectiveMaxRounds ?? ''}
                        placeholder={t('workflow.card.breaker.placeholder')}
                        onChange={(e) => {
                          const raw = e.target.value.trim()
                          if (!raw) {
                            setDraftCircuitBreaker(draftScopeKey, { maxRounds: null })
                            return
                          }
                          const parsed = Number.parseInt(raw, 10)
                          if (Number.isInteger(parsed) && parsed >= 1) {
                            setDraftCircuitBreaker(draftScopeKey, {
                              maxRounds: Math.min(MAX_WORKFLOW_ROUNDS, parsed),
                            })
                          }
                        }}
                        className="h-7.5 rounded-lg bg-subtle px-2 text-small text-primary tabular-nums outline-none placeholder:text-tertiary focus:ring-[1.5px] focus:ring-(--focus)"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-small text-tertiary">
                        {t('workflow.card.breaker.maxDuration')}
                      </span>
                      <input
                        type="number"
                        min={1}
                        max={MAX_WORKFLOW_DURATION_MINUTES}
                        value={effectiveMaxDuration ?? ''}
                        placeholder={t('workflow.card.breaker.placeholder')}
                        onChange={(e) => {
                          const raw = e.target.value.trim()
                          if (!raw) {
                            setDraftCircuitBreaker(draftScopeKey, { maxDurationMinutes: null })
                            return
                          }
                          const parsed = Number.parseInt(raw, 10)
                          if (Number.isInteger(parsed) && parsed >= 1) {
                            setDraftCircuitBreaker(draftScopeKey, {
                              maxDurationMinutes: Math.min(MAX_WORKFLOW_DURATION_MINUTES, parsed),
                            })
                          }
                        }}
                        className="h-7.5 rounded-lg bg-subtle px-2 text-small text-primary tabular-nums outline-none placeholder:text-tertiary focus:ring-[1.5px] focus:ring-(--focus)"
                      />
                    </label>
                  </div>
                </div>

                {/* 3. Task-level permission mode override */}
                <div className="flex flex-col gap-1.5 border-t border-(--border-subtle) pt-2.5">
                  <span className="text-small font-medium text-secondary">
                    {t('workflow.permission.label')}
                  </span>
                  <Select
                    value={draftPermissionMode ?? ''}
                    onValueChange={(raw) => {
                      const next = raw !== null && isWorkflowPermissionMode(raw) ? raw : null
                      chooseWorkflowPermissionMode(draftScopeKey, next)
                    }}
                  >
                    <SelectTrigger
                      aria-label={t('workflow.permission.label')}
                      className="w-full rounded-lg bg-subtle px-2.5 text-small text-primary shadow-[inset_0_0_0_0.5px_var(--border-subtle)] data-[size=default]:h-7.5"
                    >
                      <SelectValue className="min-w-0">
                        <Glyph
                          icon={
                            draftPermissionMode === null
                              ? Link01Icon
                              : MODE_GLYPH[modeLook(draftPermissionMode)]
                          }
                          size={14}
                          className={cn(
                            'shrink-0',
                            draftPermissionMode === 'full-access' ? 'text-danger' : 'text-icon',
                          )}
                        />
                        <span
                          className={cn(
                            'truncate',
                            draftPermissionMode === 'full-access' && 'text-danger',
                          )}
                        >
                          {draftPermissionMode === null
                            ? t('newSession.workflow.stepPermissionFollow')
                            : t(`workflow.permission.modes.${draftPermissionMode}.name`)}
                        </span>
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent className="min-w-48">
                      <SelectGroup>
                        <SelectItem value="">
                          <Glyph icon={Link01Icon} size={14} className="shrink-0 text-icon" />
                          <span className="truncate">
                            {t('newSession.workflow.stepPermissionFollow')}
                          </span>
                        </SelectItem>
                        <SelectSeparator />
                        {WORKFLOW_PERMISSION_MODES.map((m) => {
                          const danger = m === 'full-access'
                          return (
                            <Fragment key={m}>
                              {danger && <SelectSeparator />}
                              <SelectItem
                                value={m}
                                data-variant={danger ? 'destructive' : undefined}
                                className={danger ? 'text-danger focus:text-danger' : undefined}
                              >
                                <Glyph
                                  icon={MODE_GLYPH[modeLook(m)]}
                                  size={14}
                                  className={cn('shrink-0', danger ? 'text-danger' : 'text-icon')}
                                />
                                <span className="truncate">
                                  {t(`workflow.permission.modes.${m}.name`)}
                                </span>
                              </SelectItem>
                            </Fragment>
                          )
                        })}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>
              </PopoverContent>
            </Popover>

            {/* Quiet [DAG | List] view toggle & Expand button */}
            {isComplex && (
              <div
                role="tablist"
                aria-label={t('newSession.workflow.viewSwitchLabel')}
                className="inline-grid grid-cols-2 rounded-[7px] bg-subtle p-0.5 shadow-[inset_0_0_0_0.5px_var(--border-subtle)]"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={viewMode === 'dag'}
                  onClick={() => setViewMode('dag')}
                  className={cn(
                    'inline-flex h-5 items-center justify-center gap-1 rounded-[5px] px-1.5 text-[calc(11px*var(--ui-scale))] font-medium transition-colors',
                    viewMode === 'dag'
                      ? 'bg-surface text-primary shadow-xs'
                      : 'text-tertiary hover:text-primary',
                  )}
                >
                  <Glyph icon={FlowIcon} size={11} />
                  <span>{t('newSession.workflow.viewDag')}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={viewMode === 'list'}
                  onClick={() => setViewMode('list')}
                  className={cn(
                    'inline-flex h-5 items-center justify-center gap-1 rounded-[5px] px-1.5 text-[calc(11px*var(--ui-scale))] font-medium transition-colors',
                    viewMode === 'list'
                      ? 'bg-surface text-primary shadow-xs'
                      : 'text-tertiary hover:text-primary',
                  )}
                >
                  <Glyph icon={LeftToRightListBulletIcon} size={11} />
                  <span>{t('newSession.workflow.viewList')}</span>
                </button>
              </div>
            )}

            <button
              type="button"
              title={t('newSession.workflow.expandBlueprint')}
              aria-label={t('newSession.workflow.expandBlueprint')}
              onClick={() => {
                if (!selectedStepId && firstAgentStep) setSelectedStepId(firstAgentStep.id)
                setExpanded(true)
              }}
              className="grid size-6 place-items-center rounded-[7px] bg-subtle text-secondary transition-colors hover:bg-hover hover:text-primary"
            >
              <Glyph icon={ArrowExpand01Icon} size={11} />
            </button>
          </div>
        </div>

        {/* 主视图区：DAG 精工竖版流程图 OR 紧凑执行核对清单 */}
        {viewMode === 'dag' ? (
          <DagViewport
            layout={layout}
            metrics={metrics}
            workflow={workflow}
            isComplex={isComplex}
            isDenseParallel={isDenseParallel}
            stepById={stepById}
            stepIndexById={stepIndexById}
            specsByStepId={specsByStepId}
            hostId={hostId}
            draftScopeKey={draftScopeKey}
            sessionPick={sessionPick}
            workflowPins={workflowPins}
            draftPins={draftPins}
            selectedStepId={expanded ? null : selectedStepId}
            hoveredStepId={hoveredStepId}
            onSelectStep={setSelectedStepId}
            onHoverStep={setHoveredStepId}
            onExpand={() => {
              if (!selectedStepId && firstAgentStep) setSelectedStepId(firstAgentStep.id)
              setExpanded(true)
            }}
            hostLabelFor={hostLabelFor}
            resolveDisplayNames={resolveDisplayNames}
            edgeLabelText={edgeLabelText}
          />
        ) : (
          /* 紧凑执行核对清单 List 视图：一屏核对所有步骤的 Harness · Agent · Model · Effort · Host */
          <div
            ref={glideSteps}
            className="relative isolate flex flex-col gap-0.5 rounded-b-2xl bg-surface p-2 [--glide-fill-bg:var(--bg-hover)]"
          >
            {groupedRows.map((rowSteps, rowIdx) => {
              const isParallelRow = rowSteps.length > 1
              const renderRow = (step: WorkflowStep) => {
                const index = stepIndexById.get(step.id) ?? 0
                const title = localStepName(workflow, step.id)
                const spec = specsByStepId.get(step.id)!
                const names = resolveDisplayNames(spec)
                const remoteHost = hostLabelFor(spec.hostSpec)

                if (spec.kind === 'human') {
                  return (
                    <div
                      key={step.id}
                      className="kettu-wf-list-human grid min-h-9 grid-cols-[24px_minmax(130px,1.1fr)_minmax(160px,1.5fr)_auto] items-center gap-2.5 rounded-[9px] px-2.5 py-1.5"
                    >
                      <span className="kettu-wf-disc kettu-wf-disc--human">
                        <Glyph icon={UserIcon} size={11} />
                      </span>
                      <span className="truncate text-meta font-medium text-primary">{title}</span>
                      <span className="truncate text-small text-secondary">
                        {t('newSession.workflow.humanPauseDesc')}
                      </span>
                      <span className="kettu-wf-human-pill">
                        {t('newSession.workflow.byYouNode')}
                      </span>
                    </div>
                  )
                }

                return (
                  <Popover
                    key={step.id}
                    open={!expanded && selectedStepId === step.id}
                    onOpenChange={(open) => setSelectedStepId(open ? step.id : null)}
                  >
                    <PopoverTrigger
                      render={
                        <button
                          type="button"
                          data-step-row=""
                          data-step-id={step.id}
                          className="grid min-h-9 w-full grid-cols-[24px_minmax(130px,1.1fr)_minmax(160px,1.5fr)_auto] items-center gap-2.5 rounded-[9px] px-2.5 py-1.5 text-left"
                        />
                      }
                    >
                      <span className="kettu-wf-disc">{index + 1}</span>
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate text-meta font-medium text-primary">{title}</span>
                        {step.reviewOf.length > 0 && (
                          <span className="shrink-0 rounded-full bg-[color-mix(in_srgb,var(--agent-violet)_11%,transparent)] px-1.5 py-0.5 text-[calc(10px*var(--ui-scale))] font-medium text-(--agent-violet)">
                            {t('newSession.workflow.freshReviewShort')}
                          </span>
                        )}
                      </span>
                      <span className="flex min-w-0 items-center gap-1.5 text-small text-secondary">
                        {spec.agentId ? (
                          <>
                            <AgentMark
                              agent={spec.agentId}
                              size={13}
                              hostId={names.effectiveHostId}
                            />
                            <span className="shrink-0 font-medium text-primary">{names.agent}</span>
                            {(names.model || names.effort) && (
                              <>
                                <span className="text-tertiary">·</span>
                                <ModelWords
                                  origin={names.origin}
                                  name={names.model ?? t('newSession.workflow.defaultModelShort')}
                                  effort={names.effort}
                                  effortMark={
                                    <EffortArcIcon level={spec.effort ?? names.effort ?? ''} />
                                  }
                                  effortClass="inline-flex items-center gap-1 text-tertiary"
                                />
                              </>
                            )}
                          </>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-(--agent-violet)">
                            <Glyph icon={SparklesIcon} size={11} />
                            <span>{t('newSession.workflow.autoNode')}</span>
                          </span>
                        )}
                      </span>
                      <span className="flex shrink-0 items-center justify-end gap-1.5 text-small text-tertiary">
                        {remoteHost ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-(--control-on-tint) px-2 py-0.5 text-[calc(10.5px*var(--ui-scale))] font-medium text-(--control-on)">
                            <Glyph icon={ComputerIcon} size={10} />
                            <span>{remoteHost}</span>
                          </span>
                        ) : (
                          <span className="hidden sm:inline">{localHostLabel}</span>
                        )}
                        {spec.pinned ? (
                          <Glyph icon={PinIcon} size={11} className="text-(--control-on)" />
                        ) : (
                          <span className="size-2.75" />
                        )}
                      </span>
                    </PopoverTrigger>
                    <PopoverContent
                      side="bottom"
                      align="end"
                      sideOffset={6}
                      className="w-[calc(316px*var(--ui-scale))] max-w-[92vw] overflow-hidden p-0 shadow-(--thread-float-shadow)"
                    >
                      <WorkflowStepInspector
                        key={`${draftScopeKey ?? ''}:${step.id}`}
                        step={step}
                        stepIndex={index}
                        stepTitle={title}
                        hostId={hostId}
                        draftScopeKey={draftScopeKey}
                        sessionPick={sessionPick}
                        workflowPin={workflowPins[step.id] ?? null}
                        draftPin={draftPins[step.id] ?? null}
                        compact
                        onClose={() => setSelectedStepId(null)}
                      />
                    </PopoverContent>
                  </Popover>
                )
              }

              if (!isParallelRow) return renderRow(rowSteps[0]!)
              return (
                <div
                  key={`row-${rowIdx}`}
                  className="kettu-wf-parallel-group my-1 flex flex-col gap-0.5 rounded-xl px-2 py-1.5"
                >
                  <div className="flex items-center justify-between px-1.5 pb-0.5 text-[calc(10.5px*var(--ui-scale))] font-medium text-(--thread-done)">
                    <span>
                      {t('newSession.workflow.parallelGroupLabel', { count: rowSteps.length })}
                    </span>
                  </div>
                  {rowSteps.map(renderRow)}
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Expanded DAG inspector dialog */}
      <Dialog open={expanded} onOpenChange={setExpanded}>
        <DialogContent
          size="viewer"
          showCloseButton={false}
          className="flex h-[min(86dvh,820px,var(--dialog-room))] flex-col overflow-hidden"
        >
          <DialogHeader>
            <DialogTitle className="truncate">{workflowLabel}</DialogTitle>
            <DialogDescription className="truncate">
              {t('newSession.workflow.expandedSubtitle', {
                steps: workflow.steps.length,
                agents: summaryStats.agents.length,
                pauses: summaryStats.pauses,
              })}
            </DialogDescription>
          </DialogHeader>

          <div className="grid min-h-0 flex-1 grid-cols-1 overflow-hidden rounded-lg border border-(--thread-line) md:grid-cols-[1fr_320px]">
            <DagViewport
              layout={layout}
              metrics={metrics}
              workflow={workflow}
              isComplex
              fullHeight
              isDenseParallel={isDenseParallel}
              stepById={stepById}
              stepIndexById={stepIndexById}
              specsByStepId={specsByStepId}
              hostId={hostId}
              draftScopeKey={draftScopeKey}
              sessionPick={sessionPick}
              workflowPins={workflowPins}
              draftPins={draftPins}
              selectedStepId={selectedStepId}
              hoveredStepId={hoveredStepId}
              onSelectStep={setSelectedStepId}
              onHoverStep={setHoveredStepId}
              inlinePopover={false}
              hostLabelFor={hostLabelFor}
              resolveDisplayNames={resolveDisplayNames}
              edgeLabelText={edgeLabelText}
            />

            <aside className="hidden min-h-0 flex-col overflow-y-auto border-l border-(--thread-line) bg-surface md:flex">
              {selectedStep && selectedStep.by === 'agent' ? (
                <WorkflowStepInspector
                  key={`${draftScopeKey ?? ''}:${selectedStep.id}`}
                  step={selectedStep}
                  stepIndex={stepIndexById.get(selectedStep.id) ?? 0}
                  stepTitle={localStepName(workflow, selectedStep.id)}
                  hostId={hostId}
                  draftScopeKey={draftScopeKey}
                  sessionPick={sessionPick}
                  workflowPin={workflowPins[selectedStep.id] ?? null}
                  draftPin={draftPins[selectedStep.id] ?? null}
                />
              ) : (
                <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-small text-tertiary">
                  <Glyph icon={SlidersHorizontalIcon} size={20} className="opacity-50" />
                  <span>{t('newSession.workflow.selectStepToConfigure')}</span>
                </div>
              )}
            </aside>
          </div>

          <DialogFooter>
            {workflowId && (
              <Button
                size="md"
                variant="outline"
                className="sm:mr-auto"
                onClick={() => {
                  setExpanded(false)
                  openWorkflowEditor(workflowId, hostId)
                }}
              >
                <Glyph icon={PencilEdit02Icon} size={13} />
                <span>{t('newSession.workflow.editSchema')}</span>
              </Button>
            )}
            <Button size="md" onClick={() => setExpanded(false)}>
              {t('common:actions.done')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

/** 可平移缩放的竖版 DAG 渲染视口（常规流程 1:1 自然铺展；复杂流程或大图模式支持拖拽平移 + 滚轮缩放 + Fit）。 */
function DagViewport({
  layout,
  metrics,
  workflow,
  isComplex,
  fullHeight = false,
  inlinePopover = true,
  isDenseParallel,
  stepById,
  stepIndexById,
  specsByStepId,
  hostId,
  draftScopeKey,
  sessionPick,
  workflowPins,
  draftPins,
  selectedStepId,
  hoveredStepId,
  onSelectStep,
  onHoverStep,
  onExpand,
  hostLabelFor,
  resolveDisplayNames,
  edgeLabelText,
}: {
  layout: FlowLayout
  metrics: FlowMetrics
  workflow: Workflow
  isComplex: boolean
  fullHeight?: boolean
  inlinePopover?: boolean
  isDenseParallel: boolean
  stepById: Map<string, WorkflowStep>
  stepIndexById: Map<string, number>
  specsByStepId: Map<string, EffectiveStepSpec>
  hostId: string | null
  draftScopeKey: string | null
  sessionPick: StepPick | null
  workflowPins: Record<string, StepPick>
  draftPins: Record<string, StepPick>
  selectedStepId: string | null
  hoveredStepId: string | null
  onSelectStep: (stepId: string | null) => void
  onHoverStep: (stepId: string | null) => void
  onExpand?: () => void
  hostLabelFor: (spec: string | null | undefined) => string | null
  resolveDisplayNames: (spec: EffectiveStepSpec) => {
    agent: string | null
    model: string | null
    origin: ModelOrigin | null
    effort: string | null
    effectiveHostId: string | null
  }
  edgeLabelText: (edge: FlowEdge) => string | null
}) {
  const { t } = useTranslation(['session', 'tasks'])
  const boxRef = useRef<HTMLDivElement>(null)
  const [boxSize, setBoxSize] = useState({ w: 0, h: 0 })
  const [viewOverride, setViewOverride] = useState<{
    workflow: Workflow
    zoom: number | null
    pan: { x: number; y: number }
  }>({ workflow, zoom: null, pan: { x: 0, y: 0 } })
  const dragRef = useRef<{ startX: number; startY: number; ox: number; oy: number } | null>(null)

  useEffect(() => {
    const el = boxRef.current
    if (!el) return
    const update = () => setBoxSize({ w: el.clientWidth, h: el.clientHeight })
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const fitScale = useMemo(() => {
    if (!boxSize.w) return 1
    const availW = Math.max(240, boxSize.w - 28)
    if (!isComplex && !fullHeight) {
      return Math.min(1, availW / layout.width)
    }
    const availH = Math.max(240, (fullHeight ? boxSize.h : 410) - 36)
    return Math.max(0.55, Math.min(1, availW / layout.width, availH / layout.height))
  }, [boxSize.w, boxSize.h, isComplex, fullHeight, layout.width, layout.height])

  const activeOverride = viewOverride.workflow === workflow ? viewOverride : null
  const zoom = activeOverride?.zoom ?? fitScale
  const pan = activeOverride?.pan ?? { x: 0, y: 0 }

  const updateZoom = (updater: (current: number) => number) => {
    setViewOverride((prev) => {
      const same = prev.workflow === workflow
      const currentZoom = same && prev.zoom !== null ? prev.zoom : fitScale
      return {
        workflow,
        zoom: updater(currentZoom),
        pan: same ? prev.pan : { x: 0, y: 0 },
      }
    })
  }
  const resetView = () => setViewOverride({ workflow, zoom: null, pan: { x: 0, y: 0 } })

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!isComplex && !fullHeight) return
    // Ignore React events bubbled across portals (e.g. step popover or AgentMenu dropdown)
    // so clicking non-button controls inside them does not capture the pointer onto the canvas.
    if (!e.currentTarget.contains(e.target as Node)) return
    if ((e.target as HTMLElement).closest('button')) return
    dragRef.current = { startX: e.clientX, startY: e.clientY, ox: pan.x, oy: pan.y }
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return
    const nextPan = {
      x: dragRef.current.ox + (e.clientX - dragRef.current.startX),
      y: dragRef.current.oy + (e.clientY - dragRef.current.startY),
    }
    setViewOverride((prev) => ({
      workflow,
      zoom: prev.workflow === workflow ? prev.zoom : null,
      pan: nextPan,
    }))
  }
  const handlePointerUp = () => {
    dragRef.current = null
  }
  const handleWheel = (e: ReactWheelEvent<HTMLDivElement>) => {
    if (!isComplex && !fullHeight) return
    if (!e.currentTarget.contains(e.target as Node)) return
    if (!e.ctrlKey && !e.metaKey) return
    e.preventDefault()
    const delta = e.deltaY > 0 ? -0.08 : 0.08
    updateZoom((z) => Math.max(0.5, Math.min(1.25, Number((z + delta).toFixed(2)))))
  }

  const activeHighlight = hoveredStepId ?? selectedStepId

  return (
    <div
      ref={boxRef}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onWheel={handleWheel}
      className={cn(
        'kettu-wf-viewport relative flex w-full justify-center overflow-hidden',
        fullHeight
          ? 'h-full min-h-0 flex-1 items-center'
          : isComplex
            ? 'h-[420px] items-start rounded-b-2xl pt-3.5'
            : 'items-start rounded-b-2xl px-3 py-4',
        (isComplex || fullHeight) && 'cursor-grab active:cursor-grabbing',
      )}
    >
      <div
        className="relative shrink-0 origin-top transition-transform duration-(--duration-fast) ease-out"
        style={{
          width: layout.width,
          height: layout.height,
          transform:
            isComplex || fullHeight
              ? `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`
              : zoom < 0.99
                ? `scale(${zoom})`
                : undefined,
          // 常规模式下缩放容器同步收缩占位高度，避免底部空白。
          marginBottom:
            !isComplex && !fullHeight && zoom < 0.99 ? -(layout.height * (1 - zoom)) : undefined,
        }}
      >
        {/* SVG 主干连线、端口锚点与圆角回环路径 */}
        <svg
          width={layout.width}
          height={layout.height}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          className="pointer-events-none absolute inset-0 overflow-visible"
          aria-hidden
        >
          {layout.edges.map((edge) => {
            const hl =
              edge.back &&
              activeHighlight !== null &&
              (edge.from === activeHighlight || edge.to === activeHighlight)
            const d = pathOf(edge.points, 10)
            const head = headOf(edge.points)
            return (
              <g key={edge.id}>
                <path
                  d={d}
                  className={cn(
                    edge.back ? 'kettu-wf-edge-loop' : 'kettu-wf-edge-main',
                    hl && 'is-highlighted',
                  )}
                />
                <path
                  d={head}
                  className={cn(
                    edge.back ? 'kettu-wf-edge-loop-head' : 'kettu-wf-edge-main',
                    hl && 'is-highlighted',
                  )}
                />
              </g>
            )
          })}
        </svg>

        {/* 前向连线出口微型端口圆点 */}
        {layout.edges
          .filter((e) => !e.back)
          .map((edge) => {
            const [px, py] = edge.points[0]!
            const fromStep = stepById.get(edge.from)
            return (
              <span
                key={`port-${edge.id}`}
                aria-hidden
                className={cn('kettu-wf-port', fromStep?.by === 'you' && 'kettu-wf-port--human')}
                style={{ left: px, top: py }}
              />
            )
          })}

        {/* 回环边条件小胶囊标签 */}
        {layout.edges.map((edge) => {
          const text = edgeLabelText(edge)
          if (!text) return null
          const [lx, ly] = edge.label
          const hl =
            edge.back &&
            activeHighlight !== null &&
            (edge.from === activeHighlight || edge.to === activeHighlight)
          return (
            <span
              key={`lbl-${edge.id}`}
              className={cn('kettu-wf-edge-pill', hl && 'is-highlighted')}
              style={{ left: lx, top: ly }}
            >
              {text}
            </span>
          )
        })}

        {/* 精工双段执行节点卡片 */}
        {layout.nodes.map((node) => {
          const step = stepById.get(node.id)
          if (!step) return null
          const index = stepIndexById.get(step.id) ?? 0
          const title = localStepName(workflow, step.id)
          const spec = specsByStepId.get(step.id)!
          const names = resolveDisplayNames(spec)
          const remoteHost = hostLabelFor(spec.hostSpec)
          const stepMode: StepMode = stepModeOf(step)
          const selected = selectedStepId === step.id
          const modeTone =
            stepMode === 'input'
              ? 'bg-warning-tint text-warning'
              : stepMode === 'collab'
                ? 'bg-[color-mix(in_srgb,var(--control-on)_12%,transparent)] text-(--control-on)'
                : stepMode === 'review'
                  ? 'bg-[color-mix(in_srgb,var(--agent-violet)_12%,transparent)] text-(--agent-violet)'
                  : 'bg-subtle text-tertiary'

          // H1 墨黑素雅 + 细虚线暂停框用户输入节点
          if (spec.kind === 'human') {
            return (
              <div
                key={node.id}
                onMouseEnter={() => onHoverStep(step.id)}
                onMouseLeave={() => onHoverStep(null)}
                style={{ left: node.x, top: node.y, width: metrics.nodeW, height: node.length }}
                className="kettu-wf-node kettu-wf-node--human"
              >
                <div className="kettu-wf-node__head">
                  <span className="kettu-wf-disc kettu-wf-disc--human">
                    <Glyph icon={UserIcon} size={11} />
                  </span>
                  <span className="kettu-wf-node__title">{title}</span>
                  <span
                    className={cn(
                      'shrink-0 rounded-full px-1.5 py-0.5 text-[calc(10px*var(--ui-scale))] font-medium',
                      modeTone,
                    )}
                  >
                    {t(`newSession.workflow.mode.${stepMode}`)}
                  </span>
                </div>
                <div className="kettu-wf-node__spec kettu-wf-node__spec--human">
                  <span className="truncate">
                    {step.prompt.trim() || t('newSession.workflow.humanPauseDesc')}
                  </span>
                </div>
              </div>
            )
          }

          const nodeCard = (
            <button
              type="button"
              data-step-id={step.id}
              onMouseEnter={() => onHoverStep(step.id)}
              onMouseLeave={() => onHoverStep(null)}
              onClick={inlinePopover ? undefined : () => onSelectStep(selected ? null : step.id)}
              style={{ left: node.x, top: node.y, width: metrics.nodeW, height: node.length }}
              className={cn(
                'kettu-wf-node group/node',
                isDenseParallel && 'kettu-wf-node--dense',
                selected && 'is-selected',
              )}
            >
              {/* 上半区：序号 + 清晰步骤名 + 简洁模式标（+ 跨主机标） */}
              <div className="kettu-wf-node__head">
                <span className="kettu-wf-disc">{String(index + 1).padStart(2, '0')}</span>
                <span className="kettu-wf-node__title">{title}</span>
                <span className="flex shrink-0 items-center gap-1">
                  <span
                    className={cn(
                      'rounded-full px-1.5 py-0.5 text-[calc(10px*var(--ui-scale))] font-medium',
                      modeTone,
                    )}
                  >
                    {t(`newSession.workflow.mode.${stepMode}`)}
                  </span>
                  {remoteHost && (
                    <span className="inline-flex max-w-22 items-center gap-0.5 rounded-full bg-(--control-on-tint) px-1.5 py-0.5 text-[calc(10px*var(--ui-scale))] font-medium text-(--control-on)">
                      <Glyph icon={ComputerIcon} size={9.5} className="shrink-0" />
                      <span className="truncate">{remoteHost}</span>
                    </span>
                  )}
                </span>
              </div>

              {/* 下半区：独立执行规格槽（Harness 品牌标 · Agent · Model · 迷你弧盘 · Pin/调参图标） */}
              {isDenseParallel ? (
                <div className="kettu-wf-node__spec flex-col items-stretch gap-0.5">
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="flex min-w-0 items-center gap-1.5">
                      {spec.agentId ? (
                        <>
                          <AgentMark
                            agent={spec.agentId}
                            size={12}
                            hostId={names.effectiveHostId}
                          />
                          <span className="truncate font-medium text-primary">{names.agent}</span>
                        </>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-(--agent-violet)">
                          <Glyph icon={SparklesIcon} size={11} />
                          <span>{t('newSession.workflow.autoNode')}</span>
                        </span>
                      )}
                    </span>
                    {spec.pinned ? (
                      <Glyph icon={PinIcon} size={10} className="shrink-0 text-(--control-on)" />
                    ) : (
                      <Glyph
                        icon={SlidersHorizontalIcon}
                        size={10}
                        className="shrink-0 text-tertiary opacity-0 transition-opacity group-hover/node:opacity-100"
                      />
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 text-[calc(10.5px*var(--ui-scale))]">
                    <ModelWords
                      origin={names.origin}
                      name={names.model ?? t('newSession.workflow.defaultModelShort')}
                      effort={names.effort}
                      effortMark={<EffortArcIcon level={spec.effort ?? names.effort ?? ''} />}
                      effortClass="inline-flex items-center gap-1 text-tertiary"
                      className="text-secondary"
                    />
                  </div>
                </div>
              ) : (
                <div className="kettu-wf-node__spec">
                  <span className="flex min-w-0 flex-1 items-center gap-1.5">
                    {spec.agentId ? (
                      <>
                        <AgentMark agent={spec.agentId} size={13} hostId={names.effectiveHostId} />
                        <span className="shrink-0 font-medium text-primary">{names.agent}</span>
                        {(names.model || names.effort) && (
                          <>
                            <span className="text-tertiary">·</span>
                            <ModelWords
                              origin={names.origin}
                              name={names.model ?? t('newSession.workflow.defaultModelShort')}
                              effort={names.effort}
                              effortMark={
                                <EffortArcIcon level={spec.effort ?? names.effort ?? ''} />
                              }
                              effortClass="inline-flex items-center gap-1 text-tertiary"
                              className="text-secondary"
                            />
                          </>
                        )}
                      </>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-(--agent-violet)">
                        <Glyph icon={SparklesIcon} size={11} />
                        <span>{t('newSession.workflow.autoNode')}</span>
                      </span>
                    )}
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {spec.pinned ? (
                      <span
                        title={t('newSession.workflow.pinnedStepTooltip')}
                        className="inline-flex w-3 justify-center text-(--control-on)"
                      >
                        <Glyph icon={PinIcon} size={11} />
                      </span>
                    ) : (
                      <span className="inline-flex w-3 justify-center text-tertiary opacity-0 transition-opacity group-hover/node:opacity-100">
                        <Glyph icon={SlidersHorizontalIcon} size={11} />
                      </span>
                    )}
                  </span>
                </div>
              )}
            </button>
          )

          if (!inlinePopover) return <div key={node.id}>{nodeCard}</div>

          return (
            <Popover
              key={node.id}
              open={selected}
              onOpenChange={(open) => onSelectStep(open ? step.id : null)}
            >
              <PopoverTrigger render={nodeCard} />
              <PopoverContent
                side="right"
                align="center"
                sideOffset={10}
                className="w-[calc(316px*var(--ui-scale))] max-w-[92vw] overflow-hidden p-0 shadow-(--thread-float-shadow)"
              >
                <WorkflowStepInspector
                  key={`${draftScopeKey ?? ''}:${step.id}`}
                  step={step}
                  stepIndex={index}
                  stepTitle={title}
                  hostId={hostId}
                  draftScopeKey={draftScopeKey}
                  sessionPick={sessionPick}
                  workflowPin={workflowPins[step.id] ?? null}
                  draftPin={draftPins[step.id] ?? null}
                  compact
                  onClose={() => onSelectStep(null)}
                />
              </PopoverContent>
            </Popover>
          )
        })}

        {/* 终点圆点 */}
        {layout.ends.map((end) => (
          <span
            key={end.end}
            title={t(`tasks:flow.end.${end.end}`)}
            style={{
              left: end.x - metrics.endSize / 2,
              top: end.y - metrics.endSize / 2,
              width: metrics.endSize,
              height: metrics.endSize,
            }}
            className="absolute grid place-items-center rounded-full bg-surface text-tertiary shadow-(--thread-card-shadow)"
          >
            {end.end === 'done' ? (
              <Glyph icon={Tick02Icon} size={11} className="text-(--thread-done)" />
            ) : (
              <span className="size-1.5 rounded-[2px] bg-current" />
            )}
          </span>
        ))}
      </div>

      {/* 复杂流程或大图模式下的轻量 Pan/Zoom 悬浮控件 */}
      {(isComplex || fullHeight) && (
        <div className="kettu-wf-zoom-island">
          <button
            type="button"
            aria-label={t('newSession.workflow.zoomOut')}
            onClick={() => updateZoom((z) => Math.max(0.5, Number((z - 0.1).toFixed(2))))}
            className="grid size-6 place-items-center rounded-md text-secondary transition-colors hover:bg-hover hover:text-primary"
          >
            <Glyph icon={MinusSignIcon} size={11} />
          </button>
          <span className="min-w-9 text-center text-[calc(11px*var(--ui-scale))] font-medium text-secondary tabular-nums">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            aria-label={t('newSession.workflow.zoomIn')}
            onClick={() => updateZoom((z) => Math.min(1.25, Number((z + 0.1).toFixed(2))))}
            className="grid size-6 place-items-center rounded-md text-secondary transition-colors hover:bg-hover hover:text-primary"
          >
            <Glyph icon={Add01Icon} size={11} />
          </button>
          <span className="mx-0.5 h-3.5 w-px bg-(--thread-line)" />
          <button
            type="button"
            title={t('newSession.workflow.zoomFit')}
            aria-label={t('newSession.workflow.zoomFit')}
            onClick={resetView}
            className="grid size-6 place-items-center rounded-md text-secondary transition-colors hover:bg-hover hover:text-primary"
          >
            <Glyph icon={FullScreenIcon} size={11} />
          </button>
          {!fullHeight && onExpand && (
            <button
              type="button"
              title={t('newSession.workflow.expandBlueprint')}
              aria-label={t('newSession.workflow.expandBlueprint')}
              onClick={onExpand}
              className="grid size-6 place-items-center rounded-md text-secondary transition-colors hover:bg-hover hover:text-primary"
            >
              <Glyph icon={ArrowExpand01Icon} size={11} />
            </button>
          )}
        </div>
      )}
    </div>
  )
}
