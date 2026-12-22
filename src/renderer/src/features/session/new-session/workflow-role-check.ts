import type { RoleCheck, Workflow } from '@shared/workflow'
import { mergeRoleChecks } from '@shared/workflow-draft-overrides'
import { errorCode, hostAt } from '@renderer/lib/host'
import {
  filterStepPinsForWorkflow,
  getWorkflowDraftOverrides,
  setRoleCheck,
  useWorkflowChoice,
} from './workflow-choice'

/**
 * Looks for the roles the steps name on the computers they run on, and leaves what it finds for
 * the launch card. Resolves to whether the task may start: never while a role is missing, and
 * past a computer that could not be asked once the user has seen that.
 */
export async function rolesReady({
  hostId,
  scopeKey,
  workflow,
  source,
}: {
  hostId: string | null
  scopeKey: string
  workflow: Workflow
  source: { workflowId: string } | { text: string }
}): Promise<boolean> {
  const naming = workflow.steps.filter((step) => step.by === 'agent' && step.role !== undefined)
  if (naming.length === 0) return true
  const overrides = getWorkflowDraftOverrides(useWorkflowChoice.getState().draftOverrides, scopeKey)
  const stepOverrides = filterStepPinsForWorkflow(overrides.stepPins, workflow)
  const stepRoles = filterStepPinsForWorkflow(overrides.stepRoles, workflow)
  let found: RoleCheck
  try {
    found = await hostAt(hostId, 'tasks.checkRoles', {
      ...source,
      ...(stepOverrides ? { stepOverrides } : {}),
      ...(stepRoles ? { stepRoles } : {}),
    })
  } catch (error) {
    if (errorCode(error) !== 'unknown_method') throw error
    const steps = naming.map((step) => ({ id: step.id, hostId: null, host: null }))
    found = { missing: [], unchecked: [{ host: null, why: 'unsupported', steps }] }
  }
  const last = useWorkflowChoice.getState().roleChecks[scopeKey]
  const seen =
    found.unchecked.length === 0 ||
    JSON.stringify(last?.unchecked) === JSON.stringify(found.unchecked)
  if (found.missing.length === 0 && seen) return true
  setRoleCheck(scopeKey, mergeRoleChecks(last, found, stepRoles ?? {}))
  return false
}
