// What the workflow tools of an agent may see and change of the host's tasks.

import type { Platform } from '@shared/platform'
import type { BotManager } from '../bots/manager'
import { samePath } from '../paths'
import type { SessionManager } from '../sessions'
import type { TaskEngine } from '../workflow/engine'
import type { WorkflowToolsDeps } from '../workflow/tools'

type TaskTools = NonNullable<WorkflowToolsDeps['tasks']>

/** The managers are read at each call, since the tools are made before some of them. */
interface Managers {
  tasks(): TaskEngine
  sessions(): SessionManager
  bots(): BotManager
  platform: Platform
}

export function workflowTaskTools({ tasks, sessions, bots, platform }: Managers): TaskTools {
  const botOf = (sessionId: string) =>
    bots().botIdOfMainSession(sessionId) ?? sessions().botIdOfSession(sessionId)
  const canAccess: NonNullable<TaskTools['canAccess']> = (caller, task) => {
    if (caller.external) return false
    const inProject = caller.project !== '' && samePath(task.projectPath, caller.project, platform)
    const callerBotId = botOf(caller.sessionId)
    if (!callerBotId) return task.from?.sessionId === caller.sessionId || inProject
    if (task.from?.sessionId) {
      const taskBotId = botOf(task.from.sessionId)
      if (taskBotId === callerBotId) return true
      if (taskBotId !== null) return false
    }
    if (inProject) return true
    const target = { hostId: null, projectPath: task.projectPath, platform }
    const botRef = sessions().botRefOf(caller.sessionId)
    return bots().userSessionLevel(callerBotId, caller.sessionId, botRef, target) !== null
  }
  return {
    list: () => tasks().list(),
    get: (taskId) => tasks().get(taskId),
    syncBreakers: () => tasks().syncCircuitBreakers(),
    canAccess,
    manage: {
      startedByUser: (sessionId) => sessions().runsUsersOwnTurn(sessionId),
      engine: tasks,
    },
  }
}
