// What an agent's connection can do with its running tasks.

import type { LastTurn } from '@shared/agent-host'
import type { BackgroundTaskView, SessionStatus, SessionView } from '@shared/thread'
import type { AgentConnection } from '../connection'

export function canSend(status: SessionStatus): boolean {
  return status === 'ready' || status === 'closed'
}

/** Whether the session's latest turn hit a usage/plan limit that has not yet reset. */
export function isQuotaLimitedTurn(
  lastTurn: Pick<LastTurn, 'reason' | 'limit'> | null | undefined,
  now: number,
): boolean {
  if (lastTurn?.reason !== 'limit') return false
  const resetsAt = lastTurn.limit?.resetsAt
  return !(typeof resetsAt === 'number' && Number.isFinite(resetsAt) && now >= resetsAt)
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
