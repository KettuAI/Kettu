import { memo } from 'react'
import type { SidebarRow } from '@renderer/stores/sessions'
import { BotWorkGroupRow } from './bot-work-group-row'
import { useLiveRow, type LiveTree } from './live-rows'
import { SessionRow } from './session-row'
import { TaskRow } from './task-row'

/** A session's row or a task's, as a group lists it, with its sessions as they are now in `live`. */
export const GroupRow = memo(function GroupRow({
  row: listed,
  live,
  indent,
  sortGroupKey,
  pastLimit,
}: {
  row: SidebarRow
  live: LiveTree
  indent?: boolean
  sortGroupKey?: string
  pastLimit?: boolean
}) {
  const row = useLiveRow(listed, live)
  if (row.kind === 'session') {
    return (
      <SessionRow
        node={row.node}
        stoppedTasks={row.stoppedTasks}
        indent={indent}
        sortGroupKey={sortGroupKey}
        pastLimit={pastLimit}
      />
    )
  }
  if (row.kind === 'bot-work') {
    return <BotWorkGroupRow groupKey={row.id} botId={row.botId} nodes={row.nodes} />
  }
  return (
    <TaskRow
      task={row.task}
      origin={row.origin}
      indent={indent}
      sortGroupKey={sortGroupKey}
      pastLimit={pastLimit}
    />
  )
})
