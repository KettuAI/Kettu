// What an agent's connection can do with its running tasks.

import type { StillRunning } from '@shared/agent-host'
import { earliestScheduledFireAt, isQuotaLimitedTurn } from '@shared/scheduled-tasks'
import type { BackgroundTaskView, SessionStatus, SessionView } from '@shared/thread'
import type { AgentConnection } from '../connection'

export { isQuotaLimitedTurn }

export interface StillRunningInput {
  origin: string | undefined
  session: SessionView
  workingSubagents: number
  scheduledCount: number
  backgroundRunning: boolean
  notifiedByWait: boolean
  reportsBack: boolean
  now: number
}

/** Summarizes what a top-level session currently runs or has scheduled in the background. */
export function computeStillRunning(input: StillRunningInput): StillRunning | null {
  const { status, waitingBackground, swarm, background } = input.session
  if (input.origin === 'subagent') return null
  const idleWaiting = status === 'running' && waitingBackground === true
  if (status !== 'ready' && status !== 'running' && status !== 'awaiting_permission') {
    return null
  }
  const hasSwarm = Boolean(swarm)
  const workingSwarmMembers =
    swarm?.members.filter((member) => member.role !== 'coordinator' && member.state === 'working')
      .length ?? 0
  const activeSubagents = Math.max(input.workingSubagents, workingSwarmMembers)

  let commands = 0
  let monitors = 0
  let workflows = 0
  let scheduled = 0
  let passiveDaemons = 0
  for (const task of background ?? []) {
    if (task.status !== 'running') continue
    if (task.schedule?.mode === 'timer' || task.schedule?.mode === 'cron') scheduled++
    else if (task.kind === 'monitor') monitors++
    else if (
      (task.daemon === true && !task.schedule) ||
      (hasSwarm && activeSubagents === 0 && task.kind === 'shell' && !task.schedule)
    ) {
      passiveDaemons++
    } else if (task.kind === 'workflow') {
      workflows++
    } else {
      commands++
    }
  }
  const totalScheduled = Math.max(scheduled, input.scheduledCount)
  const nextScheduledAt = totalScheduled > 0 ? earliestScheduledFireAt(background, input.now) : null
  if (commands + monitors + workflows + totalScheduled + activeSubagents === 0) {
    if (!idleWaiting && !(status === 'ready' && input.backgroundRunning && input.reportsBack)) {
      return null
    }
    if (passiveDaemons > 0 || hasSwarm || input.notifiedByWait) {
      return null
    }
    return {
      commands: 0,
      subagents: 0,
      reportsBack: idleWaiting || input.reportsBack,
      unnamed: true,
    }
  }
  return {
    commands,
    subagents: activeSubagents,
    ...(monitors > 0 ? { monitors } : {}),
    ...(workflows > 0 ? { workflows } : {}),
    ...(totalScheduled > 0 ? { scheduled: totalScheduled } : {}),
    ...(totalScheduled > 0 && nextScheduledAt !== null ? { nextScheduledAt } : {}),
    reportsBack: idleWaiting || input.reportsBack,
  }
}

export function canSend(status: SessionStatus): boolean {
  return status === 'ready' || status === 'closed'
}

/** The entries of the tool calls whose commands the session lists as running on past their turn. */
export function callsRunningOn(session: SessionView): Set<string> {
  const ids = new Set<string>()
  for (const task of session.background ?? []) {
    if (task.status === 'running' && task.entryId !== undefined) ids.add(task.entryId)
  }
  return ids
}

/** A connection to an agent that reports background tasks and can stop and read them. */
type TaskConnection = AgentConnection & Required<Pick<AgentConnection, 'stopTask' | 'taskOutput'>>

export function reportsTasks(connection: AgentConnection): connection is TaskConnection {
  return connection.stopTask !== undefined && connection.taskOutput !== undefined
}

/** 构造默认的请求智能体取消后台定时任务的指令文案。 */
export function defaultCancelTaskPrompt(task: BackgroundTaskView): string {
  const detail = task.command && task.command !== task.title ? ` (${task.command})` : ''
  return `Please cancel the scheduled background task "${task.title}"${detail}.`
}
