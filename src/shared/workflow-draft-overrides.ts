// Scoped temporary workflow launch overrides for New Session.
// Keeps per-launch permission mode, step pins, model strategy, auto pool, and circuit-breaker
// overrides isolated by target host, project, and selected workflow so switching projects, hosts,
// or workflows never leaks one target's temporary settings into another.

import type { WorkflowPermissionMode } from './permission-modes'
import type { AutoModelCandidate, StepPick, Workflow } from './workflow'

const HOST_PATH_PREFIX = 'kettu-host:'
const HOST_PATH_QUALIFIED = /^kettu-host:([0-9a-f]{32}):([\s\S]*)$/
const SCOPE_SEPARATOR = '\0'

export type DraftStepModelMode = 'default' | 'follow' | 'auto'

export type WorkflowDraftSelection =
  { kind: 'library'; workflowId: string } | { kind: 'market'; listingId: string } | { kind: 'ai' }

export interface WorkflowDraftOverrides {
  readonly permissionMode: WorkflowPermissionMode | null
  readonly stepPins: Record<string, StepPick>
  readonly stepModelMode: DraftStepModelMode
  readonly autoPoolOverride: AutoModelCandidate[] | null | undefined
  readonly maxRounds: number | null | undefined
  readonly maxDurationMinutes: number | null | undefined
}

export const EMPTY_WORKFLOW_DRAFT_OVERRIDES: WorkflowDraftOverrides = Object.freeze({
  permissionMode: null,
  stepPins: {},
  stepModelMode: 'default',
  autoPoolOverride: undefined,
  maxRounds: undefined,
  maxDurationMinutes: undefined,
})

export function isWorkflowDraftOverridesEmpty(overrides: WorkflowDraftOverrides): boolean {
  return (
    overrides.permissionMode === null &&
    Object.keys(overrides.stepPins).length === 0 &&
    overrides.stepModelMode === 'default' &&
    overrides.autoPoolOverride === undefined &&
    overrides.maxRounds === undefined &&
    overrides.maxDurationMinutes === undefined
  )
}

/** Normalizes a project path with its target host so identical raw paths on different hosts never collide. */
export function workflowDraftProjectKey(projectPath: string, hostId?: string | null): string {
  if (projectPath.startsWith(HOST_PATH_PREFIX) && HOST_PATH_QUALIFIED.test(projectPath)) {
    return projectPath
  }
  return hostId ? `${HOST_PATH_PREFIX}${hostId}:${projectPath}` : projectPath
}

function workflowDraftSelectionKey(selection: WorkflowDraftSelection): string {
  switch (selection.kind) {
    case 'library':
      return `library:${selection.workflowId}`
    case 'market':
      return `market:${selection.listingId}`
    case 'ai':
      return 'ai'
  }
}

/** Builds a unique scope key for a (host, project, workflow selection) launch target. */
export function workflowDraftScopeKey(
  projectPath: string | null | undefined,
  selection: WorkflowDraftSelection | null | undefined,
  hostId?: string | null,
): string | null {
  if (!projectPath || !selection) return null
  const projectKey = workflowDraftProjectKey(projectPath, hostId)
  return `${projectKey}${SCOPE_SEPARATOR}${workflowDraftSelectionKey(selection)}`
}

export function getWorkflowDraftOverrides(
  map: Readonly<Record<string, WorkflowDraftOverrides>>,
  scopeKey: string | null | undefined,
): WorkflowDraftOverrides {
  if (!scopeKey) return EMPTY_WORKFLOW_DRAFT_OVERRIDES
  return map[scopeKey] ?? EMPTY_WORKFLOW_DRAFT_OVERRIDES
}

export function updateWorkflowDraftOverrides(
  map: Readonly<Record<string, WorkflowDraftOverrides>>,
  scopeKey: string | null | undefined,
  updater: (current: WorkflowDraftOverrides) => WorkflowDraftOverrides,
): Record<string, WorkflowDraftOverrides> {
  if (!scopeKey) return map as Record<string, WorkflowDraftOverrides>
  const current = map[scopeKey] ?? EMPTY_WORKFLOW_DRAFT_OVERRIDES
  const next = updater(current)
  if (next === current) return map as Record<string, WorkflowDraftOverrides>
  if (isWorkflowDraftOverridesEmpty(next)) {
    if (!(scopeKey in map)) return map as Record<string, WorkflowDraftOverrides>
    const copy = { ...map }
    delete copy[scopeKey]
    return copy
  }
  return { ...map, [scopeKey]: next }
}

/** Removes all temporary override scopes belonging to a project without touching other projects or hosts. */
export function clearProjectWorkflowDraftOverrides(
  map: Readonly<Record<string, WorkflowDraftOverrides>>,
  projectPath: string,
  hostId?: string | null,
): Record<string, WorkflowDraftOverrides> {
  const prefix = `${workflowDraftProjectKey(projectPath, hostId)}${SCOPE_SEPARATOR}`
  let changed = false
  const next: Record<string, WorkflowDraftOverrides> = {}
  for (const [key, value] of Object.entries(map)) {
    if (key.startsWith(prefix)) {
      changed = true
      continue
    }
    next[key] = value
  }
  return changed ? next : (map as Record<string, WorkflowDraftOverrides>)
}

/** Clears only step pins inside one scope (for example when an AI draft regenerates steps). */
export function clearScopeWorkflowStepPins(
  map: Readonly<Record<string, WorkflowDraftOverrides>>,
  scopeKey: string | null | undefined,
): Record<string, WorkflowDraftOverrides> {
  return updateWorkflowDraftOverrides(map, scopeKey, (current) => {
    if (Object.keys(current.stepPins).length === 0) return current
    return { ...current, stepPins: {} }
  })
}

/** Keeps only temporary step pins whose step id belongs to the target workflow. */
export function filterStepPinsForWorkflow(
  stepPins: Readonly<Record<string, StepPick>>,
  workflow: Workflow | null | undefined,
): Record<string, StepPick> | undefined {
  const entries = Object.entries(stepPins)
  if (entries.length === 0) return undefined
  if (!workflow) return Object.fromEntries(entries)
  const stepIds = new Set(workflow.steps.map((step) => step.id))
  const kept = entries.filter(([stepId]) => stepIds.has(stepId))
  return kept.length > 0 ? Object.fromEntries(kept) : undefined
}
