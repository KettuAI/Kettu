import type { AgentId } from './thread'
import type { StepRoundSessionRef, TaskStepSummary, TaskSummary } from './workflow'

/** A sidebar step row under a workflow task, preserving earlier round sessions after retries/reviews. */
export interface WorkflowStepRow {
  /** Stable sidebar key: the round's session ID, or `${taskId}/${stepId}` for a sessionless step. */
  id: string
  step: TaskStepSummary
  sessionId: string | null
  agentId: AgentId | null
  hostId?: string | null
  hostName?: string | null
  projectPath?: string | null
  /** 1-based round number shown only when a step has multiple distinct round sessions. */
  roundNumber: number | null
  /** True for the step's active/latest row; false for preserved historical round rows. */
  isLatestRound: boolean
}

/**
 * Deduplicates round sessions for a step in chronological order while keeping every distinct
 * historical `sessionId` accessible after approval loops, send-backs, or retries.
 */
export function collectStepRoundSessions(
  rounds: readonly {
    id: string
    n: number
    sessionId: string | null
    by?: { agentId: AgentId } | null
    hostId?: string | null
    hostName?: string | null
    projectPath?: string | null
    generatedTitle?: string | null
    titleLocked?: boolean
  }[],
): StepRoundSessionRef[] {
  const bySession = new Map<string, StepRoundSessionRef>()
  for (const round of rounds) {
    if (!round.sessionId) continue
    const ref: StepRoundSessionRef = {
      roundId: round.id,
      n: round.n,
      sessionId: round.sessionId,
      agentId: round.by?.agentId ?? null,
      ...(round.hostId ? { hostId: round.hostId } : {}),
      ...(round.hostName ? { hostName: round.hostName } : {}),
      ...(round.projectPath !== undefined ? { projectPath: round.projectPath } : {}),
      ...(round.generatedTitle !== undefined ? { generatedTitle: round.generatedTitle } : {}),
      ...(round.titleLocked ? { titleLocked: true } : {}),
    }
    // Preserve first-seen chronological order while updating metadata if the same session was reused.
    bySession.set(round.sessionId, ref)
  }
  return [...bySession.values()]
}

/**
 * Builds the sidebar rows for a task's started steps.
 * - Single-session steps render one row identically to before.
 * - Multi-round steps that spawned distinct sessions preserve every historical round session
 *   so approving/retrying never hides an earlier step conversation the user worked in.
 */
export function buildWorkflowStepRows(task: TaskSummary): WorkflowStepRow[] {
  const started = task.steps
    .filter((step) => step.rounds > 0 && step.startedAt !== null)
    .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))

  const rows: WorkflowStepRow[] = []
  for (const step of started) {
    const history = step.roundSessions?.filter((ref) => Boolean(ref.sessionId)) ?? []
    if (history.length <= 1) {
      const only = history[0]
      const sessionId = step.sessionId ?? only?.sessionId ?? null
      rows.push({
        id: sessionId ?? `${task.id}/${step.id}`,
        step,
        sessionId,
        agentId: step.agentId ?? only?.agentId ?? null,
        ...((step.hostId ?? only?.hostId) ? { hostId: step.hostId ?? only?.hostId } : {}),
        ...((step.hostName ?? only?.hostName) ? { hostName: step.hostName ?? only?.hostName } : {}),
        ...(step.projectPath !== undefined
          ? { projectPath: step.projectPath }
          : only?.projectPath !== undefined
            ? { projectPath: only.projectPath }
            : {}),
        roundNumber: null,
        isLatestRound: true,
      })
      continue
    }
    history.forEach((ref, index) => {
      const isLatest = index === history.length - 1
      rows.push({
        id: ref.sessionId,
        step,
        sessionId: ref.sessionId,
        agentId: ref.agentId ?? (isLatest ? step.agentId : null),
        ...(ref.hostId ? { hostId: ref.hostId } : {}),
        ...(ref.hostName ? { hostName: ref.hostName } : {}),
        ...(ref.projectPath !== undefined ? { projectPath: ref.projectPath } : {}),
        roundNumber: ref.n,
        isLatestRound: isLatest,
      })
    })
  }
  return rows
}

/** Collects every unique non-null session ID referenced by a task's steps (including prior rounds). */
export function allTaskStepSessionIds(task: TaskSummary): string[] {
  const ids = new Set<string>()
  for (const step of task.steps) {
    if (step.roundSessions) {
      for (const ref of step.roundSessions) {
        if (ref.sessionId) ids.add(ref.sessionId)
      }
    }
    if (step.sessionId) ids.add(step.sessionId)
  }
  return [...ids]
}
