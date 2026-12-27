// Pure helpers computing live background work and RunningWork snapshots for SessionManager.

import type { RunningWork } from '@shared/agent-host'
import type { Live } from './live'

export interface ComputedBackgroundWork {
  commands: string[]
  tasks: string[]
  subagents: string[]
  scheduled: number
  unnamed: boolean
}

export function computeBackgroundWork(
  live: Live,
  workingSubagents: readonly { child: Live }[],
  untitledLabel: string,
): ComputedBackgroundWork | null {
  const commands: string[] = []
  const tasks: string[] = []
  let listedScheduled = 0
  for (const task of live.thread.session.background ?? []) {
    if (task.status !== 'running') continue
    if (task.schedule?.mode === 'timer' || task.schedule?.mode === 'cron') {
      listedScheduled++
      tasks.push(task.title)
    } else {
      ;(task.kind === 'shell' ? commands : tasks).push(task.title)
    }
  }
  const subagents = workingSubagents.map(
    ({ child }) =>
      child.thread.session.subagent?.description ?? child.thread.session.title ?? untitledLabel,
  )
  const extraScheduled = Math.max(0, live.scheduled - listedScheduled)
  const named = commands.length + tasks.length + subagents.length > 0
  const unnamed = live.background && !named
  if (!named && !unnamed && extraScheduled === 0) return null
  return { commands, tasks, subagents, scheduled: extraScheduled, unnamed }
}

export function computeRunningWork(
  live: Live,
  title: string | null,
  waiting: number,
  background: ComputedBackgroundWork | null,
): RunningWork | null {
  const status = live.thread.session.status
  const turn = live.turn !== null || status === 'running'
  if (!turn && waiting === 0 && !background) return null
  return {
    sessionId: live.id,
    agentId: live.record.agentId,
    title,
    turn,
    waiting,
    commands: background?.commands ?? [],
    tasks: background?.tasks ?? [],
    subagents: background?.subagents ?? [],
    scheduled: background?.scheduled ?? 0,
    unnamed: background?.unnamed ?? false,
  }
}
