// What an agent's connection can do with its running tasks.

import { isQuotaLimitedTurn } from '@shared/scheduled-tasks'
import type { BackgroundTaskView, SessionStatus, SessionView } from '@shared/thread'
import type { AgentConnection } from '../connection'

export { isQuotaLimitedTurn }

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
