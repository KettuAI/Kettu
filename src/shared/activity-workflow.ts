import type { SessionSummary } from './agent-host'
import { keptSteps } from './task-steps'
import type { TaskStatus, TaskSummary } from './workflow'

export interface ActivityWorkflowSummary {
  totalSteps: number
  completedSteps: number
  hasPendingApproval: boolean
  hasError: boolean
  /** Name of the first step currently waiting for user confirmation/approval or attention. */
  waitingStepName: string | null
}

export interface ActivityWorkflowLabels {
  needsApproval: string
  needsApprovalStep: (step: string, completed: number, total: number) => string
  needsApprovalProgress: (completed: number, total: number) => string
  progress: (completed: number, total: number) => string
  completed: (completed: number, total: number) => string
}

/** Whether a workflow step session (or a descendant sub-session) awaits user approval/input. */
export function hasWorkflowSessionWaiting(
  summary: Pick<SessionSummary, 'permissionCount' | 'attention' | 'status'>,
): boolean {
  return (
    summary.permissionCount > 0 ||
    summary.attention === 'permission' ||
    summary.status === 'awaiting_permission'
  )
}

interface WorkflowSessionsIndex {
  byTaskId: Map<string, SessionSummary[]>
  byParent: Map<string, SessionSummary[]>
}

const workflowSessionsCache = new WeakMap<
  Readonly<Record<string, SessionSummary>>,
  WorkflowSessionsIndex
>()

function indexWorkflowSessions(
  byId: Readonly<Record<string, SessionSummary>>,
): WorkflowSessionsIndex {
  let index = workflowSessionsCache.get(byId)
  if (index) return index

  const byTaskId = new Map<string, SessionSummary[]>()
  const byParent = new Map<string, SessionSummary[]>()
  for (const key in byId) {
    const summary = byId[key]
    if (!summary || summary.archivedAt != null) continue
    const taskId = summary.task?.taskId
    if (taskId) {
      const list = byTaskId.get(taskId)
      if (list) list.push(summary)
      else byTaskId.set(taskId, [summary])
    }
    if (summary.parentId) {
      const list = byParent.get(summary.parentId)
      if (list) list.push(summary)
      else byParent.set(summary.parentId, [summary])
    }
  }
  index = { byTaskId, byParent }
  workflowSessionsCache.set(byId, index)
  return index
}

/**
 * Collects every non-archived step session belonging to `task` AND any non-archived descendant
 * sub-sessions spawned from those step sessions, deduplicated by session ID.
 *
 * Folding step sub-sessions and their descendants into the workflow's main entry prevents
 * multi-step workflows from flooding the Activity view with per-step rows while preserving
 * approval/running/interrupted/unread rollup on the main workflow item.
 */
export function collectWorkflowStepSessions(
  task: Pick<TaskSummary, 'id' | 'steps'>,
  byId: Readonly<Record<string, SessionSummary>>,
): SessionSummary[] {
  const index = indexWorkflowSessions(byId)
  const seen = new Set<string>()
  const sessions: SessionSummary[] = []
  const add = (summary: SessionSummary | undefined) => {
    if (!summary || summary.archivedAt != null || seen.has(summary.id)) return
    seen.add(summary.id)
    sessions.push(summary)
  }

  for (const step of task.steps) {
    if (step.sessionId) add(byId[step.sessionId])
  }
  const tagged = index.byTaskId.get(task.id)
  if (tagged) {
    for (const summary of tagged) add(summary)
  }

  if (seen.size === 0) return sessions

  // Traverse any non-archived child/descendant sessions whose parent chain starts at a step session.
  for (let i = 0; i < sessions.length; i++) {
    const children = index.byParent.get(sessions[i]!.id)
    if (!children) continue
    for (const child of children) add(child)
  }

  return sessions
}

/** Maps a session ID (step session or descendant) back to the owning step's name when possible. */
function findStepNameForSession(
  session: SessionSummary,
  task: Pick<TaskSummary, 'steps'>,
  byId: Readonly<Record<string, SessionSummary>>,
): string | null {
  const stepBySessionId = new Map<string, string>()
  for (const step of task.steps) {
    if (step.sessionId) stepBySessionId.set(step.sessionId, step.name)
  }

  const visited = new Set<string>()
  let cursor: SessionSummary | undefined = session
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id)
    const direct = stepBySessionId.get(cursor.id)
    if (direct) return direct
    if (cursor.task?.stepId) {
      const matched = task.steps.find((s) => s.id === cursor!.task?.stepId)
      if (matched) return matched.name
    }
    cursor = cursor.parentId ? byId[cursor.parentId] : undefined
  }
  return null
}

/**
 * Summarizes workflow step progress and surfaced approval/attention state for the Activity view's
 * collapsed single-row main entry.
 */
export function summarizeActivityWorkflow(
  task: Pick<TaskSummary, 'steps' | 'needsYou' | 'error' | 'endedEarly'>,
  stepSessions: readonly SessionSummary[],
  byId?: Readonly<Record<string, SessionSummary>>,
): ActivityWorkflowSummary {
  const steps = keptSteps(task)
  let completedSteps = 0
  let needsYouStepName: string | null = null
  let errorStepName: string | null = null

  for (const step of steps) {
    if (step.state === 'done') completedSteps++
    if (!needsYouStepName && step.state === 'needs_you') needsYouStepName = step.name
    if (!errorStepName && step.state === 'error') errorStepName = step.name
  }

  const waitingSession = stepSessions.find((s) => hasWorkflowSessionWaiting(s))
  const hasPendingApproval = Boolean(task.needsYou || needsYouStepName || waitingSession)
  const hasError = Boolean(task.error || errorStepName)

  let waitingStepName = needsYouStepName
  if (!waitingStepName && waitingSession) {
    const lookup = byId ?? Object.fromEntries(stepSessions.map((s) => [s.id, s]))
    waitingStepName = findStepNameForSession(waitingSession, task, lookup)
  }
  if (!waitingStepName && errorStepName) {
    waitingStepName = errorStepName
  }

  return {
    totalSteps: steps.length,
    completedSteps,
    hasPendingApproval,
    hasError,
    waitingStepName,
  }
}

/** Formats concise workflow progress / pending-approval text for the Activity view subtitle. */
export function formatActivityWorkflowSummary(
  summary: ActivityWorkflowSummary,
  status: TaskStatus,
  labels: ActivityWorkflowLabels,
): string | null {
  if (summary.hasPendingApproval) {
    if (summary.totalSteps > 0) {
      return summary.waitingStepName
        ? labels.needsApprovalStep(
            summary.waitingStepName,
            summary.completedSteps,
            summary.totalSteps,
          )
        : labels.needsApprovalProgress(summary.completedSteps, summary.totalSteps)
    }
    return labels.needsApproval
  }
  if (summary.totalSteps <= 0) return null
  if (status !== 'running') {
    return labels.completed(summary.completedSteps, summary.totalSteps)
  }
  return labels.progress(summary.completedSteps, summary.totalSteps)
}
