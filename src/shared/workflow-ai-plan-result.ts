// Takes a planned workflow into the project's draft. Apart from workflow-ai-plan.ts, which the app
// loads at launch, since checking the answer needs the workflow parser.

import {
  WORKFLOW_AI_PLAN_MAX_HISTORY,
  type AiPlanSource,
  type ProjectAiPlanState,
} from './workflow-ai-plan'
import { resolveWorkflowAiRewrite } from './workflow-editor'
import type { WorkflowPlanHistoryItem, WorkflowPlanResult } from './workflow'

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
