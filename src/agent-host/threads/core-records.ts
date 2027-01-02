// The records of routines, workflows and watched pull requests as `kettu-core` gives them back: each
// as it was stored, so what does not read as one is left out here.

import { AUTOFIX_PHASES, type AutoFixPhase, type AutoFixWatch } from '@shared/autofix'
import { isRoutineRun, runDigest, type RoutineRun } from '@shared/routines'
import type { AutoFixCallName } from '../autofix/calls'
import type { RoutineCallName, RoutineCalls } from '../routines/calls'
import type { LogFn } from '../storage'
import { taskRecordOf, type TaskCallName, type TaskRecord } from '../workflow/model'

const readable = (runs: unknown): RoutineRun[] => (runs as unknown[]).filter(isRoutineRun)
const oneOrNull = (run: unknown): RoutineRun | null => (isRoutineRun(run) ? run : null)

export function routineAnswer(name: RoutineCallName, value: unknown): unknown {
  switch (name) {
    case 'page': {
      const page = value as RoutineCalls['page']['result']
      return { ...page, runs: readable(page.runs) }
    }
    case 'stats': {
      const stats = value as RoutineCalls['stats']['result']
      return {
        ...stats,
        last: oneOrNull(stats.last),
        active: oneOrNull(stats.active),
        recent: readable(stats.recent).map(runDigest),
      }
    }
    case 'active':
    case 'clearSession':
    case 'markSeen':
      return readable(value)
    case 'deliver':
      return oneOrNull(value)
    default:
      return value
  }
}

export function taskAnswer(name: TaskCallName, value: unknown, log: LogFn): unknown {
  if (name !== 'all') return value
  const tasks: TaskRecord[] = []
  for (const { id, task } of value as { id: string; task: unknown }[]) {
    const read = taskRecordOf(task)
    if (read) tasks.push(read)
    else log('warn', `The workflow task ${id} does not read and is left out`)
  }
  return tasks
}

const withPhase = (watch: AutoFixWatch): AutoFixWatch =>
  (AUTOFIX_PHASES as readonly AutoFixPhase[]).includes(watch.phase)
    ? watch
    : { ...watch, phase: 'idle' }

export function autofixAnswer(name: AutoFixCallName, value: unknown): unknown {
  if (name === 'get') return value && withPhase(value as AutoFixWatch)
  return Array.isArray(value) ? (value as AutoFixWatch[]).map(withPhase) : value
}
