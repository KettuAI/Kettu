// Structured security diff between a previously approved Workflow and a newly updated revision.
// Highlights step additions/removals/edits, newly requested MCP/Skill permissions, removed human
// review gates, remote host changes, and which local user step pins survive the upgrade.

import {
  MAX_TASK_STEPS,
  isLocalHostAlias,
  stepModeOf,
  stepOutputOf,
  type StepBy,
  type StepPick,
  type StepTools,
  type Workflow,
  type WorkflowOutcome,
  type WorkflowStep,
} from './workflow'

export type WorkflowMetaField =
  | 'name'
  | 'short_name'
  | 'description'
  | 'when'
  | 'send_back_limit'
  | 'parallel'
  | 'max_rounds'
  | 'max_duration_minutes'

export type StepChangeKind =
  | 'name'
  | 'prefix'
  | 'prompt'
  | 'mode'
  | 'output'
  | 'input'
  | 'by'
  | 'hand_in'
  | 'you_review'
  | 'interactive'
  | 'outcomes'
  | 'tools'
  | 'role'
  | 'host'
  | 'project'
  | 'review_of'
  | 'hint'

export type WorkflowRiskFlag =
  'new_tools' | 'review_gate_removed' | 'remote_host_changed' | 'prompt_changed'

export interface AddedStepSummary {
  id: string
  name: string
  by: StepBy
  tools: StepTools
  host: string | null
}

export interface RemovedStepSummary {
  id: string
  name: string
  hadReviewGate: boolean
}

export interface ModifiedStepSummary {
  id: string
  name: string
  changes: StepChangeKind[]
  addedMcp: string[]
  removedMcp: string[]
  addedSkills: string[]
  removedSkills: string[]
  reviewGateRemoved: boolean
  reviewGateAdded: boolean
  hostChanged: { from: string | null; to: string | null } | null
}

export interface WorkflowSecurityDiff {
  hasBaseline: boolean
  metaChanged: WorkflowMetaField[]
  stepsAdded: AddedStepSummary[]
  stepsRemoved: RemovedStepSummary[]
  stepsModified: ModifiedStepSummary[]
  toolsAdded: { mcp: string[]; skills: string[] }
  toolsRemoved: { mcp: string[]; skills: string[] }
  riskFlags: WorkflowRiskFlag[]
  /** Step IDs whose local user pins remain valid in the updated workflow. */
  pinsKept: string[]
  /** Step IDs whose local user pins will be dropped (step removed or changed to `by: you`). */
  pinsDropped: string[]
}

function normalizedHost(host?: string | null): string | null {
  if (!host || isLocalHostAlias(host)) return null
  return host.trim()
}

function setDiff(next: readonly string[], prev: readonly string[]): string[] {
  const prevSet = new Set(prev)
  return [...new Set(next.filter((item) => !prevSet.has(item)))].sort()
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  const sa = [...new Set(a)].sort()
  const sb = [...new Set(b)].sort()
  if (sa.length !== sb.length) return false
  return sa.every((v, i) => v === sb[i])
}

function outcomeSignature(outcomes: readonly WorkflowOutcome[]): string {
  return JSON.stringify(
    outcomes.map((o) => ({
      name: o.name,
      to: o.to,
      end: o.end,
      limit: o.limit,
    })),
  )
}

function allTools(workflow: Workflow): { mcp: string[]; skills: string[] } {
  const mcp = new Set<string>()
  const skills = new Set<string>()
  for (const step of workflow.steps) {
    for (const item of step.tools.mcp) mcp.add(item)
    for (const item of step.tools.skills) skills.add(item)
  }
  return { mcp: [...mcp].sort(), skills: [...skills].sort() }
}

function diffStep(prev: WorkflowStep, next: WorkflowStep): ModifiedStepSummary | null {
  const changes: StepChangeKind[] = []
  if (prev.name !== next.name) changes.push('name')
  if ((prev.prefix ?? '') !== (next.prefix ?? '')) changes.push('prefix')
  if (prev.prompt.trim() !== next.prompt.trim()) changes.push('prompt')
  if (stepModeOf(prev) !== stepModeOf(next)) changes.push('mode')
  if (stepOutputOf(prev) !== stepOutputOf(next)) changes.push('output')
  if (JSON.stringify(prev.input ?? null) !== JSON.stringify(next.input ?? null)) {
    changes.push('input')
  }
  if (prev.by !== next.by) changes.push('by')
  if (prev.handIn !== next.handIn) changes.push('hand_in')
  if (prev.youReview !== next.youReview) changes.push('you_review')
  if (Boolean(prev.interactive) !== Boolean(next.interactive)) changes.push('interactive')
  if (outcomeSignature(prev.outcomes) !== outcomeSignature(next.outcomes)) changes.push('outcomes')

  const addedMcp = setDiff(next.tools.mcp, prev.tools.mcp)
  const removedMcp = setDiff(prev.tools.mcp, next.tools.mcp)
  const addedSkills = setDiff(next.tools.skills, prev.tools.skills)
  const removedSkills = setDiff(prev.tools.skills, next.tools.skills)
  if (
    addedMcp.length > 0 ||
    removedMcp.length > 0 ||
    addedSkills.length > 0 ||
    removedSkills.length > 0
  ) {
    changes.push('tools')
  }

  if ((prev.role ?? '') !== (next.role ?? '')) changes.push('role')

  const prevHost = normalizedHost(prev.host)
  const nextHost = normalizedHost(next.host)
  const hostChanged = prevHost !== nextHost ? { from: prevHost, to: nextHost } : null
  if (hostChanged) changes.push('host')

  if ((prev.project ?? '') !== (next.project ?? '')) changes.push('project')
  if (!sameStringSet(prev.reviewOf, next.reviewOf)) changes.push('review_of')
  if ((prev.hint ?? '').trim() !== (next.hint ?? '').trim()) changes.push('hint')

  if (changes.length === 0) return null

  const prevGate = prev.by === 'you' || prev.youReview
  const nextGate = next.by === 'you' || next.youReview

  return {
    id: next.id,
    name: next.name,
    changes,
    addedMcp,
    removedMcp,
    addedSkills,
    removedSkills,
    reviewGateRemoved: prevGate && !nextGate,
    reviewGateAdded: !prevGate && nextGate,
    hostChanged,
  }
}

/**
 * Computes a structured security and pin-preservation diff between the last approved workflow
 * snapshot (`prev`) and the candidate revision (`next`).
 */
export function diffWorkflows(
  prev: Workflow | null,
  next: Workflow,
  pins: Record<string, StepPick> = {},
): WorkflowSecurityDiff {
  const validAgentSteps = new Set(next.steps.filter((s) => s.by === 'agent').map((s) => s.id))
  const pinsKept: string[] = []
  const pinsDropped: string[] = []
  for (const stepId of Object.keys(pins)) {
    if (validAgentSteps.has(stepId)) pinsKept.push(stepId)
    else pinsDropped.push(stepId)
  }

  if (!prev) {
    return {
      hasBaseline: false,
      metaChanged: [],
      stepsAdded: [],
      stepsRemoved: [],
      stepsModified: [],
      toolsAdded: { mcp: [], skills: [] },
      toolsRemoved: { mcp: [], skills: [] },
      riskFlags: [],
      pinsKept,
      pinsDropped,
    }
  }

  const metaChanged: WorkflowMetaField[] = []
  if (prev.name !== next.name) metaChanged.push('name')
  if ((prev.shortName ?? '') !== (next.shortName ?? '')) metaChanged.push('short_name')
  if (prev.description.trim() !== next.description.trim()) metaChanged.push('description')
  if ((prev.when ?? '').trim() !== (next.when ?? '').trim()) metaChanged.push('when')
  if (prev.sendBackLimit !== next.sendBackLimit) metaChanged.push('send_back_limit')
  if ((prev.parallel ?? MAX_TASK_STEPS) !== (next.parallel ?? MAX_TASK_STEPS)) {
    metaChanged.push('parallel')
  }
  if ((prev.maxRounds ?? null) !== (next.maxRounds ?? null)) metaChanged.push('max_rounds')
  if ((prev.maxDurationMinutes ?? null) !== (next.maxDurationMinutes ?? null)) {
    metaChanged.push('max_duration_minutes')
  }

  const prevById = new Map(prev.steps.map((s) => [s.id, s]))
  const nextById = new Map(next.steps.map((s) => [s.id, s]))

  const stepsAdded: AddedStepSummary[] = []
  const stepsModified: ModifiedStepSummary[] = []
  for (const step of next.steps) {
    const oldStep = prevById.get(step.id)
    if (!oldStep) {
      stepsAdded.push({
        id: step.id,
        name: step.name,
        by: step.by,
        tools: { mcp: [...step.tools.mcp], skills: [...step.tools.skills] },
        host: normalizedHost(step.host),
      })
    } else {
      const mod = diffStep(oldStep, step)
      if (mod) stepsModified.push(mod)
    }
  }

  const stepsRemoved: RemovedStepSummary[] = []
  for (const oldStep of prev.steps) {
    if (!nextById.has(oldStep.id)) {
      stepsRemoved.push({
        id: oldStep.id,
        name: oldStep.name,
        hadReviewGate: oldStep.by === 'you' || oldStep.youReview,
      })
    }
  }

  const prevTools = allTools(prev)
  const nextTools = allTools(next)
  const toolsAdded = {
    mcp: setDiff(nextTools.mcp, prevTools.mcp),
    skills: setDiff(nextTools.skills, prevTools.skills),
  }
  const toolsRemoved = {
    mcp: setDiff(prevTools.mcp, nextTools.mcp),
    skills: setDiff(prevTools.skills, nextTools.skills),
  }

  const riskFlags: WorkflowRiskFlag[] = []
  if (toolsAdded.mcp.length > 0 || toolsAdded.skills.length > 0) {
    riskFlags.push('new_tools')
  }
  if (stepsModified.some((s) => s.reviewGateRemoved) || stepsRemoved.some((s) => s.hadReviewGate)) {
    riskFlags.push('review_gate_removed')
  }
  if (
    stepsAdded.some((s) => s.host !== null) ||
    stepsModified.some((s) => s.hostChanged !== null)
  ) {
    riskFlags.push('remote_host_changed')
  }
  if (stepsModified.some((s) => s.changes.includes('prompt'))) {
    riskFlags.push('prompt_changed')
  }

  return {
    hasBaseline: true,
    metaChanged,
    stepsAdded,
    stepsRemoved,
    stepsModified,
    toolsAdded,
    toolsRemoved,
    riskFlags,
    pinsKept,
    pinsDropped,
  }
}
