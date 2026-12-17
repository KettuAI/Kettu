// Pure Stage 1 AI workflow planning & refinement state machine.
// Keeps draft text, user instructions, in-flight request tokens, and errors scoped per project so
// unmounting NewSessionView (e.g. switching sessions) preserves progress and late responses from
// superseded or switched-away requests never overwrite the active draft.

import type { Workflow, WorkflowPlanHistoryItem, WorkflowPlanResult } from './workflow'
import { resolveWorkflowAiRewrite } from './workflow-editor'

export const WORKFLOW_AI_PLAN_MAX_HISTORY = 12

/** In-place AI-planned workflow draft held inside Stage 1 planning before starting execution. */
export interface AiPlannedDraft {
  yaml: string
  workflow: Workflow
  summary: string
  history: WorkflowPlanHistoryItem[]
}

export type AiPlanSource = 'card' | 'composer'

export interface AiPlanPendingRequest {
  /** Monotonic local request ID for strict late-response rejection. */
  readonly requestId: number
  /** Client-generated plan ID sent to the host so abandoned requests can be cancelled. */
  readonly planId: string
  /** Target host ID (`null` for this computer) where the request is running. */
  readonly hostId: string | null
  /** True when refining an existing draft; false when generating a fresh draft. */
  readonly refine: boolean
  /** Trimmed instruction sent to `workflows.plan`. */
  readonly prompt: string
  /** State revision active when this request started; must still match on settlement. */
  readonly baseRevision: number
  /** Entry point that initiated the request (`card` or `composer`). */
  readonly source: AiPlanSource
}

export interface ProjectAiPlanState {
  readonly draft: AiPlannedDraft | null
  readonly planInput: string
  readonly refineInput: string
  readonly pending: AiPlanPendingRequest | null
  readonly error: string | null
  /**
   * Monotonic epoch bumped whenever the active draft is updated, replaced, reset, switched away
   * from, or launched as a task.
   */
  readonly revision: number
}

export const EMPTY_PROJECT_AI_PLAN_STATE: ProjectAiPlanState = Object.freeze({
  draft: null,
  planInput: '',
  refineInput: '',
  pending: null,
  error: null,
  revision: 0,
})

export function getProjectAiPlanState(
  map: Readonly<Record<string, ProjectAiPlanState>>,
  projectPath: string,
): ProjectAiPlanState {
  return map[projectPath] ?? EMPTY_PROJECT_AI_PLAN_STATE
}

export function setProjectAiPlanInput(
  state: ProjectAiPlanState,
  value: string,
): ProjectAiPlanState {
  if (state.planInput === value) return state
  return { ...state, planInput: value }
}

export function setProjectAiRefineInput(
  state: ProjectAiPlanState,
  value: string,
): ProjectAiPlanState {
  if (state.refineInput === value) return state
  return { ...state, refineInput: value }
}

export function clearProjectAiPlanError(state: ProjectAiPlanState): ProjectAiPlanState {
  if (state.error === null) return state
  return { ...state, error: null }
}

export interface BeginProjectAiPlanInput {
  readonly requestId: number
  readonly planId: string
  readonly hostId: string | null
  readonly prompt: string
  readonly refine: boolean
  readonly source: AiPlanSource
}

export interface BeginProjectAiPlanResult {
  readonly state: ProjectAiPlanState
  readonly pending: AiPlanPendingRequest
  readonly currentYaml?: string
  readonly history?: WorkflowPlanHistoryItem[]
}

/**
 * Transitions a project's AI plan state to pending when valid. Returns `null` if the prompt is
 * empty, another request is already in flight for this project, or a refine has no base draft.
 */
export function beginProjectAiPlan(
  state: ProjectAiPlanState,
  input: BeginProjectAiPlanInput,
): BeginProjectAiPlanResult | null {
  const clean = input.prompt.trim()
  if (!clean) return null
  if (state.pending !== null) return null
  if (input.refine && !state.draft) return null

  const pending: AiPlanPendingRequest = {
    requestId: input.requestId,
    planId: input.planId,
    hostId: input.hostId,
    refine: input.refine,
    prompt: clean,
    baseRevision: state.revision,
    source: input.source,
  }
  const nextState: ProjectAiPlanState = {
    ...state,
    planInput:
      !input.refine && input.source === 'card'
        ? state.planInput.trim().length > 0
          ? state.planInput
          : clean
        : state.planInput,
    refineInput: input.refine
      ? state.refineInput.trim().length > 0
        ? state.refineInput
        : clean
      : state.refineInput,
    pending,
    error: null,
  }
  return {
    state: nextState,
    pending,
    ...(input.refine && state.draft
      ? { currentYaml: state.draft.yaml, history: state.draft.history }
      : {}),
  }
}

export type SettleProjectAiPlanSuccessResult =
  | { readonly applied: false; readonly ok: false; readonly state: ProjectAiPlanState }
  | { readonly applied: true; readonly ok: false; readonly state: ProjectAiPlanState }
  | {
      readonly applied: true
      readonly ok: true
      readonly state: ProjectAiPlanState
      readonly source: AiPlanSource
    }

/**
 * Applies a successful `workflows.plan` response only when `requestId` and `baseRevision` still
 * match the project's active pending request. Invalid YAML keeps the previous draft and user
 * instruction intact while surfacing the validation error.
 */
export function settleProjectAiPlanSuccess(
  state: ProjectAiPlanState,
  requestId: number,
  result: Pick<WorkflowPlanResult, 'yaml' | 'workflow' | 'summary' | 'problems'>,
  fallbackUnreadableError: string,
): SettleProjectAiPlanSuccessResult {
  const pending = state.pending
  if (!pending || pending.requestId !== requestId || state.revision !== pending.baseRevision) {
    return { applied: false, ok: false, state }
  }
  if (pending.refine && !state.draft) {
    return { applied: false, ok: false, state }
  }

  const outcome = resolveWorkflowAiRewrite(result)
  if (!outcome.ok) {
    return {
      applied: true,
      ok: false,
      state: {
        ...state,
        pending: null,
        error: outcome.message ?? fallbackUnreadableError,
      },
    }
  }
  if (!result.workflow) {
    return {
      applied: true,
      ok: false,
      state: {
        ...state,
        pending: null,
        error: fallbackUnreadableError,
      },
    }
  }

  const baseHistory = pending.refine && state.draft ? state.draft.history : []
  const nextHistory: WorkflowPlanHistoryItem[] = [
    ...baseHistory,
    { role: 'user' as const, text: pending.prompt },
    ...(outcome.summary ? [{ role: 'assistant' as const, text: outcome.summary }] : []),
  ].slice(-WORKFLOW_AI_PLAN_MAX_HISTORY)

  return {
    applied: true,
    ok: true,
    source: pending.source,
    state: {
      ...state,
      draft: {
        yaml: outcome.yaml,
        workflow: result.workflow,
        summary: outcome.summary,
        history: nextHistory,
      },
      planInput: pending.refine ? state.planInput : '',
      refineInput: pending.refine ? '' : state.refineInput,
      pending: null,
      error: null,
      revision: state.revision + 1,
    },
  }
}

export interface SettleProjectAiPlanFailureResult {
  readonly applied: boolean
  readonly state: ProjectAiPlanState
}

/**
 * Records a planning failure only when `requestId` and `baseRevision` still match the active
 * pending request, preserving the previous draft and user instruction so the user can edit and
 * retry.
 */
export function settleProjectAiPlanFailure(
  state: ProjectAiPlanState,
  requestId: number,
  errorMessage: string,
): SettleProjectAiPlanFailureResult {
  const pending = state.pending
  if (!pending || pending.requestId !== requestId || state.revision !== pending.baseRevision) {
    return { applied: false, state }
  }
  return {
    applied: true,
    state: {
      ...state,
      pending: null,
      error: errorMessage,
    },
  }
}

export interface InvalidateProjectAiPlanResult {
  readonly state: ProjectAiPlanState
  readonly cancelledPending: AiPlanPendingRequest | null
}

/**
 * Discards the project's current AI draft, pending request, and error while bumping `revision` so
 * any late in-flight response is ignored.
 */
export function resetProjectAiPlan(
  state: ProjectAiPlanState,
  options?: { readonly clearPlanInput?: boolean },
): InvalidateProjectAiPlanResult {
  const clearPlanInput = options?.clearPlanInput ?? false
  const hasChange =
    state.draft !== null ||
    state.pending !== null ||
    state.error !== null ||
    state.refineInput !== '' ||
    (clearPlanInput && state.planInput !== '')
  if (!hasChange) {
    return { state, cancelledPending: null }
  }
  return {
    cancelledPending: state.pending,
    state: {
      draft: null,
      planInput: clearPlanInput ? '' : state.planInput,
      refineInput: '',
      pending: null,
      error: null,
      revision: state.revision + 1,
    },
  }
}

/**
 * Explicitly replaces or clears the project's AI draft, bumping `revision` and cancelling any
 * superseded in-flight request.
 */
export function setProjectAiDraft(
  state: ProjectAiPlanState,
  draft: AiPlannedDraft | null,
): InvalidateProjectAiPlanResult {
  if (draft === null) return resetProjectAiPlan(state)
  return {
    cancelledPending: state.pending,
    state: {
      ...state,
      draft,
      refineInput: '',
      pending: null,
      error: null,
      revision: state.revision + 1,
    },
  }
}
