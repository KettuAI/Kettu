// Pure helper functions shared by `RoutinesManager`.

import { nextRuns } from '@shared/schedule'
import {
  ROUTINE_NAME_CHARS,
  ROUTINE_NAME_FROM_PROMPT,
  type Routine,
  type RoutineRun,
  type RoutineView,
} from '@shared/routines'
import type { AgentId } from '@shared/thread'
import type { LimitPause, SchedulerRoutine } from './scheduler'

/** What the scheduler needs to know of a routine. */
export function schedulerRoutine(
  routine: Routine,
  agentId: AgentId,
  model: string | null,
): SchedulerRoutine {
  return {
    id: routine.id,
    agentId,
    model,
    schedule: routine.trigger.schedule,
    enabled: routine.enabled,
    checkedThrough: routine.checkedThrough,
  }
}

export function pauseView({ agentId, limit }: LimitPause): NonNullable<RoutineView['pause']> {
  return {
    agentId,
    window: limit.window,
    // A reached window says so, whatever use it reported last.
    usedPercent: limit.state === 'reached' ? null : limit.usedPercent,
    resetsAt: limit.resetsAt,
  }
}

// Pi has no mode menu to switch; Kettu enforces its routine scope via Kettu's Pi extension
// `tool_call` hook (`SessionOptions.enforcePermissions`).
export function isWorking(run: RoutineRun): boolean {
  return run.status === 'starting' || run.status === 'running' || run.status === 'waiting'
}

export function isDone(routine: Routine, last: RoutineRun | null, timeZone: string): boolean {
  return (
    routine.trigger.schedule.kind === 'once' &&
    last?.endedAt != null &&
    nextRuns(routine.trigger.schedule, routine.checkedThrough, { count: 1, timeZone }).length === 0
  )
}

/** The user's name, or the prompt's first line cut to 60 characters. */
export function routineName(name: string, prompt: string): string {
  const trimmed = name.trim()
  if (trimmed !== '') return Array.from(trimmed).slice(0, ROUTINE_NAME_CHARS).join('')
  const line =
    prompt
      .split('\n')
      .map((part) => part.trim())
      .find((part) => part !== '') ?? ''
  const chars = Array.from(line)
  return chars.length > ROUTINE_NAME_FROM_PROMPT
    ? chars.slice(0, ROUTINE_NAME_FROM_PROMPT).join('').trimEnd()
    : line
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
