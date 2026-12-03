import { useId, useState } from 'react'
import { Cancel01Icon, StopIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { backgroundTaskOutputReadable, type BackgroundTaskView } from '@shared/thread'
import {
  useLoadSubagent,
  type SubagentDigestOf,
} from '@renderer/features/session/subagent/progress'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { shortDuration } from '@renderer/lib/format'
import { sessionTitle } from '@renderer/stores/sessions'
import { openSession } from '@renderer/stores/view'
import { endedNote, subagentFailed } from './board-model'
import { Fold } from './row-parts'
import { TaskDetail } from './task-detail'
import { useTaskOutput } from './use-task-output'

/** A sub-agent that ended, rendered inside the Agents section's `+N` history drawer. */
export function EndedAgent({
  child,
  digest,
}: {
  child: SessionSummary
  digest: SubagentDigestOf['digest']
}) {
  const { t } = useTranslation('board')
  useLoadSubagent(child, true)
  const failed = subagentFailed(child)
  const cancelled = !failed && digest?.stopReason === 'cancelled'
  const took = digest?.durationMs ?? Math.max(0, child.updatedAt - child.createdAt)
  const title = sessionTitle(child)
  return (
    <button
      type="button"
      className="kb-end"
      data-state={failed ? 'failed' : cancelled ? 'stopped' : 'done'}
      aria-label={t('actions.openTitle', { title })}
      onClick={() => openSession(child.id, child.projectPath)}
    >
      <span className="kb-end__mark">
        <PaneIcon icon={failed ? Cancel01Icon : cancelled ? StopIcon : Tick02Icon} size={13} />
      </span>
      <span className="kb-end__name">{title}</span>
      <span className="kb-end__took">
        {failed ? t('status.failed') : cancelled ? t('status.cancelled') : shortDuration(took)}
      </span>
    </button>
  )
}

const TASK_STATE = { completed: 'done', failed: 'failed', stopped: 'stopped' } as const

/**
 * A command that ended, rendered inside the Terminals section's `+N` history drawer.
 * Clicking opens its command and tail output in place.
 */
export function EndedTask({ sessionId, task }: { sessionId: string; task: BackgroundTaskView }) {
  const { t } = useTranslation('board')
  const id = useId()
  const [open, setOpen] = useState(false)
  // Kept once opened, so closing folds it away instead of dropping it.
  const [made, setMade] = useState(false)
  const outputReadable = backgroundTaskOutputReadable(task)
  const output = useTaskOutput(sessionId, task.id, { enabled: open && outputReadable, live: false })
  const state = task.status === 'running' ? 'done' : TASK_STATE[task.status]
  const took =
    state === 'failed'
      ? (endedNote(task, t) ?? t('status.failed'))
      : state === 'stopped'
        ? t('status.stopped')
        : shortDuration((task.endedAt ?? task.startedAt) - task.startedAt)
  return (
    <div className="kb-end-item" data-open={open || undefined}>
      <button
        type="button"
        className="kb-end"
        data-state={state}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          setMade(true)
          setOpen(!open)
        }}
      >
        <span className="kb-end__mark">
          <PaneIcon
            icon={state === 'failed' ? Cancel01Icon : state === 'stopped' ? StopIcon : Tick02Icon}
            size={13}
          />
        </span>
        <span className="kb-end__name">{task.title}</span>
        <span className="kb-end__took">{took}</span>
      </button>
      <Fold id={id} open={open}>
        {made && <TaskDetail task={task} output={outputReadable ? output : null} command />}
      </Fold>
    </div>
  )
}
