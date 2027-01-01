import { memo, useMemo } from 'react'
import { cn } from '@renderer/lib/utils'
import { HostScopeContext, hostScope, LOCAL_SCOPE } from '@renderer/stores/host-scope'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { useEntry, useEntryAnimation } from '../use-thread'
import type { EntryProps } from './basic'
import { WorkflowRunCard } from './workflow-run-card'

/**
 * Where a workflow this conversation started came back to it, once the conversation went on: its
 * result, as its card would show it. The thread leaves the entry out while the card itself does.
 */
export const TaskDeliveryEntry = memo(function TaskDeliveryEntry({
  sessionId,
  entryId,
}: EntryProps) {
  const entry = useEntry(sessionId, entryId, 'task_delivery')
  const animation = useEntryAnimation(sessionId, entryId)
  const projectPath = useSessionsStore((s) => s.byId[sessionId]?.projectPath)
  const task = useTasksStore((s) => (entry ? s.summaries[entry.taskId] : undefined))
  const hostId = projectPath === undefined ? null : hostOfSession({ projectPath })
  const scope = useMemo(() => (hostId === null ? LOCAL_SCOPE : hostScope(hostId)), [hostId])
  if (!entry || projectPath === undefined) return null
  return (
    <HostScopeContext.Provider value={scope}>
      <div className={cn('min-w-0', animation)}>
        <WorkflowRunCard
          sessionId={sessionId}
          hostId={hostId}
          taskId={entry.taskId}
          title={task?.title ?? entry.title}
          task={task}
          entry={entry}
          written={entry.written !== null}
          result
        />
      </div>
    </HostScopeContext.Provider>
  )
})
