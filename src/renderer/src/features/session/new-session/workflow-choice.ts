import { create } from 'zustand'
import type { WorkflowPermissionMode } from '@shared/permission-modes'
import { randomId } from '@shared/random-id'
import type { AgentId } from '@shared/thread'
import {
  usableWorkflow,
  type AutoModelCandidate,
  type RoleCheck,
  type RoleCheckStep,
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
  type AiPlannedDraft,
  type AiPlanPendingRequest,
  type AiPlanSource,
  type BeginProjectAiPlanResult,
  type ProjectAiPlanState,
} from '@shared/workflow-ai-plan'
import {
  clearProjectWorkflowDraftOverrides,
  clearScopeWorkflowStepPins,
  EMPTY_WORKFLOW_DRAFT_OVERRIDES,
  filterStepPinsForWorkflow,
  getWorkflowDraftOverrides,
  updateWorkflowDraftOverrides,
  withDraftStepRoles,
  workflowDraftScopeKey,
  type DraftStepModelMode,
  type WorkflowDraftOverrides,
} from '@shared/workflow-draft-overrides'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { readJson, writeJson } from '@renderer/lib/storage'

export {
  EMPTY_WORKFLOW_DRAFT_OVERRIDES,
  filterStepPinsForWorkflow,
  getWorkflowDraftOverrides,
  workflowDraftScopeKey,
  type AiPlannedDraft,
  type DraftStepModelMode,
  type ProjectAiPlanState,
  type WorkflowDraftOverrides,
}

// 新建会话页的启动模式（Chat / Workflow）、各项目选中的工作流目标、最近使用顺序、
// AI 规划偏好，以及启动前针对单个步骤的临时模型/跨主机覆写。

const KEY = 'workflow-choice'
const RECENT_KEY = 'workflow-recent'

export type NewSessionMode = 'chat' | 'workflow'

export type WorkflowSelection = { kind: 'library'; workflowId: string } | { kind: 'ai' }

export interface WorkflowAiPrefs {
  preferMarket: boolean
  addReview: boolean
  allowParallel: boolean
}

let nextAiPlanRequestId = 0

function createPlanId(requestId: number): string {
  return `wfplan-${requestId}-${randomId()}`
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

function loadRecord(
  storageKey: string,
  read: <T>(key: string, fallback: T) => T = readJson,
): Record<string, string> {
  const parsed = read<unknown>(storageKey, {})
  if (typeof parsed !== 'object' || parsed === null) return {}
  return Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  )
}

function loadRecent(read: <T>(key: string, fallback: T) => T = readJson): string[] {
  const parsed = read<unknown>(RECENT_KEY, [])
  if (!Array.isArray(parsed)) return []
  return parsed.filter((item): item is string => typeof item === 'string').slice(0, 12)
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
  /** Temporary launch overrides keyed by `(host, project, workflow selection)`. */
  draftOverrides: Record<string, WorkflowDraftOverrides>
  /** What the last look for missing roles found, by the same key as `draftOverrides`. */
  roleChecks: Record<string, RoleCheck>
  /** 让 Agent 自动规划工作流时的轻量偏好。 */
  aiPrefs: WorkflowAiPrefs
  /** Per-project Stage 1 AI planning drafts, inputs, in-flight requests, and errors. */
  aiPlans: Record<string, ProjectAiPlanState>
}

/**
 * Builds the initial New Session workflow-choice state from storage.
 * New Session always opens in normal chat mode (`modes: {}`), even when legacy storage recorded
 * `'workflow'` or a remembered workflow ID; the remembered workflow stays available once the user
 * switches to Workflow mode.
 */
export function createInitialWorkflowChoiceState(
  read: <T>(key: string, fallback: T) => T = readJson,
): WorkflowChoiceStore {
  const initialChosen = loadRecord(KEY, read)
  return {
    chosen: initialChosen,
    modes: {},
    selections: Object.fromEntries(
      Object.entries(initialChosen).map(([projectPath, workflowId]) => [
        projectPath,
        { kind: 'library', workflowId } satisfies WorkflowSelection,
      ]),
    ),
    recentIds: loadRecent(read),
    draftOverrides: {},
    roleChecks: {},
    aiPrefs: { ...DEFAULT_AI_PREFS },
    aiPlans: {},
  }
}

export const useWorkflowChoice = create<WorkflowChoiceStore>(() =>
  createInitialWorkflowChoiceState(),
)

/** 记录最近使用的本地工作流，保持去重且最新靠前。 */
function recordRecent(current: readonly string[], workflowId: string): string[] {
  const next = [workflowId, ...current.filter((id) => id !== workflowId)].slice(0, 12)
  writeJson(RECENT_KEY, next)
  return next
}

/** Switches a project's New Session mode in memory (never persisted across restarts). */
export function chooseNewSessionMode(projectPath: string, mode: NewSessionMode): void {
  useWorkflowChoice.setState((s) => ({
    modes: { ...s.modes, [projectPath]: mode },
  }))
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
      draftOverrides: clearProjectWorkflowDraftOverrides(s.draftOverrides, projectPath),
      roleChecks: {},
      aiPlans,
    }
  })
  cancelPendingPlanOnHost(cancelledPending)
  writeJson(KEY, useWorkflowChoice.getState().chosen)
}

/** 在 Workflow 模式下选中任意目标（库里已批准的工作流或 AI 自动规划）。 */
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
      draftOverrides: clearProjectWorkflowDraftOverrides(s.draftOverrides, projectPath),
      roleChecks: {},
      aiPlans,
    }
  })
  cancelPendingPlanOnHost(cancelledPending)
  writeJson(KEY, useWorkflowChoice.getState().chosen)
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
      draftOverrides: clearProjectWorkflowDraftOverrides(s.draftOverrides, projectPath),
      roleChecks: {},
      aiPlans,
    }
  })
  cancelPendingPlanOnHost(cancelledPending)
  writeJson(KEY, useWorkflowChoice.getState().chosen)
}

export function chooseWorkflowPermissionMode(
  scopeKey: string | null,
  permissionMode: WorkflowPermissionMode | null,
): void {
  useWorkflowChoice.setState((s) => {
    const draftOverrides = updateWorkflowDraftOverrides(s.draftOverrides, scopeKey, (current) =>
      current.permissionMode === permissionMode ? current : { ...current, permissionMode },
    )
    return draftOverrides === s.draftOverrides ? s : { draftOverrides }
  })
}

export function setDraftStepPin(
  scopeKey: string | null,
  stepId: string,
  pick: StepPick | null,
): void {
  useWorkflowChoice.setState((s) => {
    const draftOverrides = updateWorkflowDraftOverrides(s.draftOverrides, scopeKey, (current) => {
      const stepPins = { ...current.stepPins }
      if (pick === null) delete stepPins[stepId]
      else stepPins[stepId] = pick
      return { ...current, stepPins }
    })
    return draftOverrides === s.draftOverrides ? s : { draftOverrides }
  })
}

export function setDraftStepRoles(
  scopeKey: string | null,
  steps: readonly RoleCheckStep[],
  role: string | null,
): void {
  useWorkflowChoice.setState((s) => {
    const draftOverrides = updateWorkflowDraftOverrides(s.draftOverrides, scopeKey, (current) =>
      withDraftStepRoles(current, steps, role),
    )
    return draftOverrides === s.draftOverrides ? s : { draftOverrides }
  })
}

export function setRoleCheck(scopeKey: string, check: RoleCheck | null): void {
  useWorkflowChoice.setState((s) => {
    const roleChecks = { ...s.roleChecks }
    if (check === null) delete roleChecks[scopeKey]
    else roleChecks[scopeKey] = check
    return { roleChecks }
  })
}

export function clearAllDraftStepPins(scopeKey: string | null): void {
  useWorkflowChoice.setState((s) => {
    const draftOverrides = clearScopeWorkflowStepPins(s.draftOverrides, scopeKey)
    return draftOverrides === s.draftOverrides ? s : { draftOverrides }
  })
}

export function toggleWorkflowAiPref(key: keyof WorkflowAiPrefs): void {
  useWorkflowChoice.setState((s) => ({
    aiPrefs: { ...s.aiPrefs, [key]: !s.aiPrefs[key] },
  }))
}

export function setDraftCircuitBreaker(
  scopeKey: string | null,
  patch: {
    maxRounds?: number | null | undefined
    maxDurationMinutes?: number | null | undefined
  },
): void {
  useWorkflowChoice.setState((s) => {
    const draftOverrides = updateWorkflowDraftOverrides(s.draftOverrides, scopeKey, (current) => ({
      ...current,
      maxRounds: 'maxRounds' in patch ? patch.maxRounds : current.maxRounds,
      maxDurationMinutes:
        'maxDurationMinutes' in patch ? patch.maxDurationMinutes : current.maxDurationMinutes,
    }))
    return draftOverrides === s.draftOverrides ? s : { draftOverrides }
  })
}

export function setDraftStepModelMode(
  scopeKey: string | null,
  stepModelMode: DraftStepModelMode,
): void {
  useWorkflowChoice.setState((s) => {
    const draftOverrides = updateWorkflowDraftOverrides(s.draftOverrides, scopeKey, (current) => ({
      ...current,
      stepModelMode,
      autoPoolOverride: stepModelMode === 'auto' ? current.autoPoolOverride : undefined,
    }))
    return draftOverrides === s.draftOverrides ? s : { draftOverrides }
  })
}

export function setDraftAutoPool(
  scopeKey: string | null,
  autoPoolOverride: AutoModelCandidate[] | null | undefined,
): void {
  useWorkflowChoice.setState((s) => {
    const draftOverrides = updateWorkflowDraftOverrides(s.draftOverrides, scopeKey, (current) => ({
      ...current,
      autoPoolOverride,
    }))
    return draftOverrides === s.draftOverrides ? s : { draftOverrides }
  })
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
      draftOverrides: clearScopeWorkflowStepPins(
        s.draftOverrides,
        workflowDraftScopeKey(projectPath, { kind: 'ai' }),
      ),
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
      draftOverrides: clearScopeWorkflowStepPins(
        s.draftOverrides,
        workflowDraftScopeKey(projectPath, { kind: 'ai' }),
      ),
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
    // With the workflow parser, which nothing needs before a plan comes back.
    const { settleProjectAiPlanSuccess } = await import('@shared/workflow-ai-plan-result')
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
        draftOverrides: clearScopeWorkflowStepPins(
          s.draftOverrides,
          workflowDraftScopeKey(options.projectPath, { kind: 'ai' }, options.hostId),
        ),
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

/** Resets one-shot launch overrides and returns the project's New Session mode to chat while keeping the chosen workflow remembered. */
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
    const modes: Record<string, NewSessionMode> = projectPath
      ? { ...s.modes, [projectPath]: 'chat' }
      : {}
    return {
      modes,
      draftOverrides: projectPath
        ? clearProjectWorkflowDraftOverrides(s.draftOverrides, projectPath)
        : {},
      roleChecks: {},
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
  if (stored.kind === 'ai') return stored
  if (entries.some((e) => e.id === stored.workflowId)) return stored
  // 若本地库尚未加载完（空数组）但已记忆过 ID，先暂留给上层等待加载或平滑回退。
  return entries.length === 0 ? stored : null
}

/**
 * The library's workflows a new session can start, recently used first: only approved, enabled
 * ones, since a new session never approves a workflow. Shared by the gallery and the switcher.
 */
export function sortLibraryWorkflows(
  entries: readonly WireWorkflowEntry[],
  recentIds: readonly string[],
): WireWorkflowEntry[] {
  const rank = new Map(recentIds.map((id, i) => [id, i]))
  return entries.filter(usableWorkflow).sort((a, b) => {
    const ra = rank.get(a.id) ?? Number.MAX_SAFE_INTEGER
    const rb = rank.get(b.id) ?? Number.MAX_SAFE_INTEGER
    if (ra !== rb) return ra - rb
    return 0
  })
}
