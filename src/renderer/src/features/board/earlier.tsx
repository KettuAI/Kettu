import { memo, useId, useState } from 'react'
import { ArrowUpRight01Icon, Cancel01Icon, StopIcon, Tick02Icon } from '@hugeicons/core-free-icons'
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
import type { SessionCommandRun } from './command-runs-model'
import { Fold } from './row-parts'
import { TaskDetail } from './task-detail'
import { useTaskOutput } from './use-task-output'

/** A sub-agent that ended, rendered inside the Agents section's `+N` history drawer. */
export const EndedAgent = memo(function EndedAgent({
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
      data-kettu-slot="subagent-result"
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
})

const TASK_STATE = { completed: 'done', failed: 'failed', stopped: 'stopped' } as const

/**
 * A command that ended, rendered inside the Terminals section's `+N` history drawer.
 * Clicking opens its command and tail output in place.
 */
export const EndedTask = memo(function EndedTask({
  sessionId,
  task,
  onOpenLogs,
}: {
  sessionId: string
  task: BackgroundTaskView
  onOpenLogs?: (runId: string) => void
}) {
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
      <div className="kb-end-row">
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
        {onOpenLogs && (
          <button
            type="button"
            className="kb-end__open"
            title={t('actions.fullLog')}
            aria-label={t('actions.fullLog')}
            onClick={(event) => {
              event.stopPropagation()
              onOpenLogs(task.id)
            }}
          >
            <PaneIcon icon={ArrowUpRight01Icon} size={11} />
          </button>
        )}
      </div>
      <Fold id={id} open={open}>
        {made && (
          <TaskDetail
            task={task}
            output={outputReadable ? output : null}
            onOpenLogs={onOpenLogs ? () => onOpenLogs(task.id) : undefined}
            command
          />
        )}
      </Fold>
    </div>
  )
})

/**
 * 会话内非后台普通命令的紧凑历史行：点击直接打开居中完整运行记录弹窗定位该条命令。
 */
export const EndedCommandRow = memo(function EndedCommandRow({
  run,
  onOpenLogs,
}: {
  run: SessionCommandRun
  onOpenLogs: (runId: string) => void
}) {
  const { t } = useTranslation('board')
  const state = run.status === 'running' ? 'done' : TASK_STATE[run.status]
  const took =
    state === 'failed'
      ? run.exitCode !== null
        ? t('detail.exit', { code: run.exitCode })
        : t('status.failed')
      : state === 'stopped'
        ? t('status.stopped')
        : run.durationMs !== null
          ? shortDuration(run.durationMs)
          : ''
  return (
    <div className="kb-end-row">
      <button
        type="button"
        className="kb-end"
        data-state={state}
        onClick={() => onOpenLogs(run.id)}
      >
        <span className="kb-end__mark">
          <PaneIcon
            icon={state === 'failed' ? Cancel01Icon : state === 'stopped' ? StopIcon : Tick02Icon}
            size={13}
          />
        </span>
        <span className="kb-end__name">{run.title}</span>
        {took && <span className="kb-end__took">{took}</span>}
      </button>
      <button
        type="button"
        className="kb-end__open"
        title={t('actions.fullLog')}
        aria-label={t('actions.fullLog')}
        onClick={() => onOpenLogs(run.id)}
      >
        <PaneIcon icon={ArrowUpRight01Icon} size={11} />
      </button>
    </div>
  )
})
