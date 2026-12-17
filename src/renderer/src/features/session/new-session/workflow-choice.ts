import { create } from 'zustand'
import type { WorkflowPermissionMode } from '@shared/permission-modes'
import type { AgentId } from '@shared/thread'
import {
  usableWorkflow,
  type AutoModelCandidate,
  type StepPick,
  type WireWorkflowEntry,
} from '@shared/workflow'
import {
  beginProjectAiPlan,
  clearProjectAiPlanError,
  getProjectAiPlanState,
  resetProjectAiPlan,
  setProjectAiDraft,
  setProjectAiPlanInput,
  setProjectAiRefineInput,
  settleProjectAiPlanFailure,
  settleProjectAiPlanSuccess,
  type AiPlannedDraft,
  type AiPlanPendingRequest,
  type AiPlanSource,
  type BeginProjectAiPlanResult,
  type ProjectAiPlanState,
} from '@shared/workflow-ai-plan'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { readJson, writeJson } from '@renderer/lib/storage'

export type { AiPlannedDraft, ProjectAiPlanState }

// 新建会话页的启动模式（Chat / Workflow）、各项目选中的工作流目标、最近使用顺序、
// AI 规划偏好，以及启动前针对单个步骤的临时模型/跨主机覆写。

const KEY = 'workflow-choice'
const MODE_KEY = 'workflow-mode'
const RECENT_KEY = 'workflow-recent'

export type NewSessionMode = 'chat' | 'workflow'

export type WorkflowSelection =
  | { kind: 'library'; workflowId: string }
  | { kind: 'market'; listingId: string; name: string; handle: string; summary: string }
  | { kind: 'ai' }

export interface WorkflowAiPrefs {
  preferMarket: boolean
  addReview: boolean
  allowParallel: boolean
}

export type DraftStepModelMode = 'default' | 'follow' | 'auto'

let nextAiPlanRequestId = 0

function createPlanId(requestId: number): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return `wfplan-${requestId}-${rand}`
}

function cancelPendingPlanOnHost(pending: AiPlanPendingRequest | null): void {
  if (!pending) return
  void hostAt(pending.hostId, 'workflows.cancelPlan', { planId: pending.planId }).catch(() => {})
}

const DEFAULT_AI_PREFS: WorkflowAiPrefs = {
  preferMarket: true,
  addReview: true,
  allowParallel: true,
}

function loadRecord(storageKey: string): Record<string, string> {
  const parsed = readJson<unknown>(storageKey, {})
  if (typeof parsed !== 'object' || parsed === null) return {}
  return Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  )
}

function loadRecent(): string[] {
  const parsed = readJson<unknown>(RECENT_KEY, [])
  if (!Array.isArray(parsed)) return []
  return parsed.filter((item): item is string => typeof item === 'string').slice(0, 12)
}

function loadModes(chosen: Record<string, string>): Record<string, NewSessionMode> {
  const saved = loadRecord(MODE_KEY)
  const modes: Record<string, NewSessionMode> = {}
  for (const [projectPath, workflowId] of Object.entries(chosen)) {
    if (workflowId) modes[projectPath] = 'workflow'
  }
  for (const [projectPath, value] of Object.entries(saved)) {
    if (value === 'chat' || value === 'workflow') modes[projectPath] = value
  }
  return modes
}

interface WorkflowChoiceStore {
  /** 各项目上次选中的本地工作流 ID（保留持久化，跨版本兼容）。 */
  chosen: Record<string, string>
  /** 各项目当前处于 Chat 还是 Workflow 模式。 */
  modes: Record<string, NewSessionMode>
  /**
   * 各项目在 Workflow 模式下的选中目标：
   * - `WorkflowSelection`：已选定具体工作流/市场模板/AI 规划（态②：显示顶帽 + 精工蓝图）
   * - `null`：用户主动点 × 清空，回到态①场景起手画廊
   * - `undefined`：尚未显式操作过
   */
  selections: Record<string, WorkflowSelection | null>
  /** 最近选用过的本地工作流 ID 列表，用于场景起手画廊优先展示高频编排流程。 */
  recentIds: string[]
  /** 本次发起任务的临时权限模式覆写；null 表示沿用默认。 */
  permissionMode: WorkflowPermissionMode | null
  /** 启动前针对单步临时指定的 Agent / 模型 / 思考力度 / 跨主机覆写。 */
  stepPins: Record<string, StepPick>
  /** Per-task step model strategy override on launch ('default' inherits host, 'follow' follows tray model, 'auto' picks dynamically). */
  stepModelMode: DraftStepModelMode
  /** Per-task temporary Auto candidate pool override (undefined inherits settings, null lifts restriction). */
  autoPoolOverride: AutoModelCandidate[] | null | undefined
  /** 启动前临时覆盖的全局总轮数熔断上限（undefined 沿用流程定义，null 显式不限）。 */
  maxRounds: number | null | undefined
  /** 启动前临时覆盖的全局总时长熔断上限（分钟；undefined 沿用流程定义，null 显式不限）。 */
  maxDurationMinutes: number | null | undefined
  /** 让 Agent 自动规划工作流时的轻量偏好。 */
  aiPrefs: WorkflowAiPrefs
  /** Per-project Stage 1 AI planning drafts, inputs, in-flight requests, and errors. */
  aiPlans: Record<string, ProjectAiPlanState>
}

const initialChosen = loadRecord(KEY)

export const useWorkflowChoice = create<WorkflowChoiceStore>(() => ({
  chosen: initialChosen,
  modes: loadModes(initialChosen),
  selections: Object.fromEntries(
    Object.entries(initialChosen).map(([projectPath, workflowId]) => [
      projectPath,
      { kind: 'library', workflowId } satisfies WorkflowSelection,
    ]),
  ),
  recentIds: loadRecent(),
  permissionMode: null,
  stepPins: {},
  stepModelMode: 'default',
  autoPoolOverride: undefined,
  maxRounds: undefined,
  maxDurationMinutes: undefined,
  aiPrefs: { ...DEFAULT_AI_PREFS },
  aiPlans: {},
}))

/** 记录最近使用的本地工作流，保持去重且最新靠前。 */
function recordRecent(current: readonly string[], workflowId: string): string[] {
  const next = [workflowId, ...current.filter((id) => id !== workflowId)].slice(0, 12)
  writeJson(RECENT_KEY, next)
  return next
}

/** 切换指定项目的新建会话模式（Chat / Workflow）。 */
export function chooseNewSessionMode(projectPath: string, mode: NewSessionMode): void {
  useWorkflowChoice.setState((s) => ({
    modes: { ...s.modes, [projectPath]: mode },
  }))
  writeJson(MODE_KEY, useWorkflowChoice.getState().modes)
}

/** 为指定项目选中某条本地工作流，传入 null 则切回 Chat 模式。 */
export function chooseWorkflow(projectPath: string, workflowId: string | null): void {
  let cancelledPending: AiPlanPendingRequest | null = null
  useWorkflowChoice.setState((s) => {
    const chosen = { ...s.chosen }
    const selections = { ...s.selections }
    const modes = { ...s.modes }
    let recentIds = s.recentIds
    if (workflowId === null) {
      delete chosen[projectPath]
      delete selections[projectPath]
      modes[projectPath] = 'chat'
    } else {
      chosen[projectPath] = workflowId
      selections[projectPath] = { kind: 'library', workflowId }
      modes[projectPath] = 'workflow'
      recentIds = recordRecent(s.recentIds, workflowId)
    }
    const currentPlan = getProjectAiPlanState(s.aiPlans, projectPath)
    const reset = resetProjectAiPlan(currentPlan, { clearPlanInput: true })
    cancelledPending = reset.cancelledPending
    const aiPlans =
      reset.state === currentPlan ? s.aiPlans : { ...s.aiPlans, [projectPath]: reset.state }
    return {
      chosen,
      selections,
      modes,
      recentIds,
      stepPins: {},
      stepModelMode: 'default',
      autoPoolOverride: undefined,
      maxRounds: undefined,
      maxDurationMinutes: undefined,
      aiPlans,
    }
  })
  cancelPendingPlanOnHost(cancelledPending)
  writeJson(KEY, useWorkflowChoice.getState().chosen)
  writeJson(MODE_KEY, useWorkflowChoice.getState().modes)
}

/** 在 Workflow 模式下选中任意目标（本地已编排工作流、Marketplace 模板或 AI 自动规划）。 */
export function chooseWorkflowSelection(projectPath: string, selection: WorkflowSelection): void {
  let cancelledPending: AiPlanPendingRequest | null = null
  useWorkflowChoice.setState((s) => {
    const chosen = { ...s.chosen }
    let recentIds = s.recentIds
    if (selection.kind === 'library') {
      chosen[projectPath] = selection.workflowId
      recentIds = recordRecent(s.recentIds, selection.workflowId)
    }
    let aiPlans = s.aiPlans
    if (selection.kind !== 'ai') {
      const currentPlan = getProjectAiPlanState(s.aiPlans, projectPath)
      const reset = resetProjectAiPlan(currentPlan, { clearPlanInput: true })
      cancelledPending = reset.cancelledPending
      if (reset.state !== currentPlan) {
        aiPlans = { ...s.aiPlans, [projectPath]: reset.state }
      }
    }
    return {
      chosen,
      modes: { ...s.modes, [projectPath]: 'workflow' },
      selections: { ...s.selections, [projectPath]: selection },
      recentIds,
      stepPins: {},
      stepModelMode: 'default',
      autoPoolOverride: undefined,
      maxRounds: undefined,
      maxDurationMinutes: undefined,
      aiPlans,
    }
  })
  cancelPendingPlanOnHost(cancelledPending)
  writeJson(KEY, useWorkflowChoice.getState().chosen)
  writeJson(MODE_KEY, useWorkflowChoice.getState().modes)
}

/** 清空当前选中的工作流，停留在 Workflow 模式并回到「态① 场景起手画廊」。 */
export function clearWorkflowSelection(projectPath: string): void {
  let cancelledPending: AiPlanPendingRequest | null = null
  useWorkflowChoice.setState((s) => {
    const chosen = { ...s.chosen }
    delete chosen[projectPath]
    const currentPlan = getProjectAiPlanState(s.aiPlans, projectPath)
    const reset = resetProjectAiPlan(currentPlan, { clearPlanInput: true })
    cancelledPending = reset.cancelledPending
    const aiPlans =
      reset.state === currentPlan ? s.aiPlans : { ...s.aiPlans, [projectPath]: reset.state }
    return {
      chosen,
      selections: { ...s.selections, [projectPath]: null },
      stepPins: {},
      stepModelMode: 'default',
      autoPoolOverride: undefined,
      maxRounds: undefined,
      maxDurationMinutes: undefined,
      aiPlans,
    }
  })
  cancelPendingPlanOnHost(cancelledPending)
  writeJson(KEY, useWorkflowChoice.getState().chosen)
}

export function chooseWorkflowPermissionMode(permissionMode: WorkflowPermissionMode | null): void {
  useWorkflowChoice.setState({ permissionMode })
}

/** 设置或清除启动前对单个步骤的临时模型/跨主机覆写。 */
export function setDraftStepPin(stepId: string, pick: StepPick | null): void {
  useWorkflowChoice.setState((s) => {
    const stepPins = { ...s.stepPins }
    if (pick === null) delete stepPins[stepId]
    else stepPins[stepId] = pick
    return { stepPins }
  })
}

/** 清空本次编辑的所有单步临时覆写。 */
export function clearAllDraftStepPins(): void {
  useWorkflowChoice.setState({ stepPins: {} })
}

export function toggleWorkflowAiPref(key: keyof WorkflowAiPrefs): void {
  useWorkflowChoice.setState((s) => ({
    aiPrefs: { ...s.aiPrefs, [key]: !s.aiPrefs[key] },
  }))
}

export function setDraftCircuitBreaker(patch: {
  maxRounds?: number | null | undefined
  maxDurationMinutes?: number | null | undefined
}): void {
  useWorkflowChoice.setState((s) => ({
    maxRounds: 'maxRounds' in patch ? patch.maxRounds : s.maxRounds,
    maxDurationMinutes:
      'maxDurationMinutes' in patch ? patch.maxDurationMinutes : s.maxDurationMinutes,
  }))
}

export function setDraftStepModelMode(stepModelMode: DraftStepModelMode): void {
  useWorkflowChoice.setState((s) => ({
    stepModelMode,
    autoPoolOverride: stepModelMode === 'auto' ? s.autoPoolOverride : undefined,
  }))
}

export function setDraftAutoPool(autoPoolOverride: AutoModelCandidate[] | null | undefined): void {
  useWorkflowChoice.setState({ autoPoolOverride })
}

export function setWorkflowAiPlanInput(projectPath: string, value: string): void {
  useWorkflowChoice.setState((s) => {
    const current = getProjectAiPlanState(s.aiPlans, projectPath)
    const next = setProjectAiPlanInput(current, value)
    if (next === current) return s
    return { aiPlans: { ...s.aiPlans, [projectPath]: next } }
  })
}

export function setWorkflowAiRefineInput(projectPath: string, value: string): void {
  useWorkflowChoice.setState((s) => {
    const current = getProjectAiPlanState(s.aiPlans, projectPath)
    const next = setProjectAiRefineInput(current, value)
    if (next === current) return s
    return { aiPlans: { ...s.aiPlans, [projectPath]: next } }
  })
}

export function clearWorkflowAiPlanError(projectPath: string): void {
  useWorkflowChoice.setState((s) => {
    const current = getProjectAiPlanState(s.aiPlans, projectPath)
    const next = clearProjectAiPlanError(current)
    if (next === current) return s
    return { aiPlans: { ...s.aiPlans, [projectPath]: next } }
  })
}

export function setAiPlannedDraft(projectPath: string, aiDraft: AiPlannedDraft | null): void {
  let cancelledPending: AiPlanPendingRequest | null = null
  useWorkflowChoice.setState((s) => {
    const current = getProjectAiPlanState(s.aiPlans, projectPath)
    const updated = setProjectAiDraft(current, aiDraft)
    cancelledPending = updated.cancelledPending
    return {
      aiPlans: { ...s.aiPlans, [projectPath]: updated.state },
      stepPins: {},
    }
  })
  cancelPendingPlanOnHost(cancelledPending)
}

export function resetWorkflowAiPlan(projectPath: string): void {
  let cancelledPending: AiPlanPendingRequest | null = null
  useWorkflowChoice.setState((s) => {
    const current = getProjectAiPlanState(s.aiPlans, projectPath)
    const reset = resetProjectAiPlan(current)
    cancelledPending = reset.cancelledPending
    if (reset.state === current) return s
    return {
      aiPlans: { ...s.aiPlans, [projectPath]: reset.state },
      stepPins: {},
    }
  })
  cancelPendingPlanOnHost(cancelledPending)
}

export interface RunWorkflowAiPlanOptions {
  hostId: string | null
  projectPath: string
  prompt: string
  refine: boolean
  source: AiPlanSource
  agentId?: AgentId | null
  language?: string
  fallbackUnreadableError: string
}

export interface RunWorkflowAiPlanOutcome {
  applied: boolean
  ok: boolean
  error?: string
}

/**
 * Runs a Stage 1 `workflows.plan` request outside any React component lifecycle so switching
 * sessions preserves the instruction, pending status, updated blueprint, and errors, while
 * discarding late responses after the user switches workflow or starts another edit.
 */
export async function runWorkflowAiPlan(
  options: RunWorkflowAiPlanOptions,
): Promise<RunWorkflowAiPlanOutcome> {
  let started: BeginProjectAiPlanResult | null = null
  let prefs: WorkflowAiPrefs = DEFAULT_AI_PREFS
  const requestId = ++nextAiPlanRequestId
  const planId = createPlanId(requestId)
  useWorkflowChoice.setState((s) => {
    prefs = s.aiPrefs
    const current = getProjectAiPlanState(s.aiPlans, options.projectPath)
    const begun = beginProjectAiPlan(current, {
      requestId,
      planId,
      hostId: options.hostId,
      prompt: options.prompt,
      refine: options.refine,
      source: options.source,
    })
    if (!begun) return s
    started = begun
    return {
      aiPlans: {
        ...s.aiPlans,
        [options.projectPath]: begun.state,
      },
    }
  })
  if (!started) return { applied: false, ok: false }
  const begun = started as BeginProjectAiPlanResult

  try {
    const result = await hostAt(options.hostId, 'workflows.plan', {
      planId: begun.pending.planId,
      prompt: begun.pending.prompt,
      ...(begun.currentYaml !== undefined
        ? { currentYaml: begun.currentYaml, history: begun.history }
        : {}),
      prefs: {
        addReview: prefs.addReview,
        allowParallel: prefs.allowParallel,
      },
      language: options.language || undefined,
      projectPath: options.projectPath,
      ...(options.agentId ? { agentId: options.agentId } : {}),
    })
    let outcome: RunWorkflowAiPlanOutcome = { applied: false, ok: false }
    useWorkflowChoice.setState((s) => {
      const sel = s.selections[options.projectPath]
      if (sel && sel.kind !== 'ai') return s
      const current = getProjectAiPlanState(s.aiPlans, options.projectPath)
      const settled = settleProjectAiPlanSuccess(
        current,
        requestId,
        result,
        options.fallbackUnreadableError,
      )
      if (!settled.applied) return s
      if (!settled.ok) {
        outcome = { applied: true, ok: false, error: settled.state.error ?? undefined }
        return {
          aiPlans: {
            ...s.aiPlans,
            [options.projectPath]: settled.state,
          },
        }
      }
      outcome = { applied: true, ok: true }
      return {
        selections:
          sel?.kind === 'ai'
            ? s.selections
            : { ...s.selections, [options.projectPath]: { kind: 'ai' } },
        aiPlans: {
          ...s.aiPlans,
          [options.projectPath]: settled.state,
        },
        stepPins: {},
      }
    })
    return outcome
  } catch (error) {
    const message = errorMessage(error)
    let applied = false
    useWorkflowChoice.setState((s) => {
      const sel = s.selections[options.projectPath]
      if (sel && sel.kind !== 'ai') return s
      const current = getProjectAiPlanState(s.aiPlans, options.projectPath)
      const settled = settleProjectAiPlanFailure(current, requestId, message)
      if (!settled.applied) return s
      applied = true
      return {
        aiPlans: {
          ...s.aiPlans,
          [options.projectPath]: settled.state,
        },
      }
    })
    return { applied, ok: false, ...(applied ? { error: message } : {}) }
  }
}

/** 任务发出后重置一次性临时覆写。 */
export function taskStarted(projectPath?: string): void {
  const cancelled: AiPlanPendingRequest[] = []
  useWorkflowChoice.setState((s) => {
    let aiPlans = s.aiPlans
    if (projectPath) {
      const current = getProjectAiPlanState(s.aiPlans, projectPath)
      const reset = resetProjectAiPlan(current, { clearPlanInput: true })
      if (reset.cancelledPending) cancelled.push(reset.cancelledPending)
      if (reset.state !== current) {
        aiPlans = { ...s.aiPlans, [projectPath]: reset.state }
      }
    } else {
      const nextPlans: Record<string, ProjectAiPlanState> = {}
      for (const [key, current] of Object.entries(s.aiPlans)) {
        const reset = resetProjectAiPlan(current, { clearPlanInput: true })
        if (reset.cancelledPending) cancelled.push(reset.cancelledPending)
        nextPlans[key] = reset.state
      }
      aiPlans = nextPlans
    }
    return {
      permissionMode: null,
      stepPins: {},
      stepModelMode: 'default',
      autoPoolOverride: undefined,
      maxRounds: undefined,
      maxDurationMinutes: undefined,
      aiPlans,
    }
  })
  for (const pending of cancelled) cancelPendingPlanOnHost(pending)
}

/**
 * 解析新建会话 Workflow 模式下当前生效的目标：
 * - 显式为 `null`（用户点了 ×）或尚未选择过时返回 `null`（展示态①场景起手画廊）
 * - 已记住的本地工作流若已被删除，同样回退到 `null`（让用户从画廊重新挑选）
 */
export function resolveWorkflowSelection(
  stored: WorkflowSelection | null | undefined,
  entries: readonly WireWorkflowEntry[],
): WorkflowSelection | null {
  if (stored === null || stored === undefined) return null
  if (stored.kind === 'ai' || stored.kind === 'market') return stored
  if (entries.some((e) => e.id === stored.workflowId)) return stored
  // 若本地库尚未加载完（空数组）但已记忆过 ID，先暂留给上层等待加载或平滑回退。
  return entries.length === 0 ? stored : null
}

/** 将本地工作流按「最近使用优先、可用优先」排序，供画廊与切换器复用。 */
export function sortLibraryWorkflows(
  entries: readonly WireWorkflowEntry[],
  recentIds: readonly string[],
): WireWorkflowEntry[] {
  const rank = new Map(recentIds.map((id, i) => [id, i]))
  return [...entries].sort((a, b) => {
    const ua = usableWorkflow(a) ? 0 : 1
    const ub = usableWorkflow(b) ? 0 : 1
    if (ua !== ub) return ua - ub
    const ra = rank.get(a.id) ?? Number.MAX_SAFE_INTEGER
    const rb = rank.get(b.id) ?? Number.MAX_SAFE_INTEGER
    if (ra !== rb) return ra - rb
    return 0
  })
}
