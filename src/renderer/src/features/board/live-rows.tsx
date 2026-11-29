import { useId, useState } from 'react'
import {
  ArrowUpRight01Icon,
  Clock01Icon,
  ComputerTerminal01Icon,
  StopIcon,
  Timer02Icon,
  ViewIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import type { BackgroundTaskView } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import {
  useLoadSubagent,
  type SubagentDigestOf,
} from '@renderer/features/session/subagent/progress'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { hostOfSession, sessionTitle } from '@renderer/stores/sessions'
import { openSession, toggleTerminal } from '@renderer/stores/view'
import { askedStep, currentStep, lastLine, subagentWaiting } from './board-model'
import { Clock, Countdown, Fold } from './row-parts'
import { StatusRow } from './status-row'
import { TaskDetail } from './task-detail'
import { useStopTask } from './use-stop-task'
import { useTaskOutput } from './use-task-output'

// A row that only shows a command's last line reads it less often than an opened one.
const GLANCE_MS = 5_000
const OPEN_MS = 2_000

/**
 * A live sub-agent or child session rendered with the unified `StatusRow` grammar:
 * - Row 1: agent mark (orange dot when waiting), title + type/role subinfo, elapsed clock + 2-char label
 * - Row 2: current step (shimmer) or waiting question, with hover-revealed open trigger in `trailing`
 */
export function AgentLive({
  child,
  digest,
  compact = false,
}: {
  child: SessionSummary
  digest: SubagentDigestOf['digest']
  compact?: boolean
}) {
  const { t } = useTranslation('board')
  useLoadSubagent(child, true)
  const waiting = subagentWaiting(child)
  const title = sessionTitle(child)
  const open = () => openSession(child.id, child.projectPath)
  const one = compact && !waiting
  // A sub-agent that ran before keeps no start for this run unless turnStartedAt is reported.
  const startedAt = child.turnStartedAt ?? (digest?.durationMs == null ? child.createdAt : null)
  const shortRole =
    child.description && child.description.length <= 18 ? child.description : undefined
  const longDescription =
    child.description && child.description.length > 18 ? child.description : undefined
  const subinfo = shortRole ?? (child.origin === 'subagent' ? 'subagent' : undefined)
  const step = currentStep(digest, child.projectPath)

  return (
    <div className="kb-item" data-wait={waiting || undefined}>
      <StatusRow
        hitTarget={
          <button
            type="button"
            className="kb-hit"
            aria-label={t('actions.openTitle', { title })}
            onClick={open}
          />
        }
        icon={
          <AgentMark agent={child.agentId} hostId={hostOfSession(child)} size={14} dot={null} />
        }
        iconTone={waiting ? 'reject' : 'info'}
        badgeDot={waiting}
        title={title}
        subinfo={subinfo}
        metric={startedAt !== null ? <Clock since={startedAt} /> : undefined}
        label={waiting ? t('status.agent.waiting') : t('status.agent.running')}
        labelTone={waiting ? 'reject' : 'info'}
        subtitle={
          one ? undefined : waiting ? (
            <span className="kb-sub-seg kb-sub-seg--flex">
              {askedStep(digest, child.projectPath) ?? t('step.waiting')}
            </span>
          ) : (
            <span className="kb-sub-seg kb-sub-seg--flex shimmer">
              {step ?? longDescription ?? t('step.starting')}
            </span>
          )
        }
        trailing={
          <button
            type="button"
            className="kb-trail-btn"
            aria-label={waiting ? t('actions.review') : t('actions.openTitle', { title })}
            title={waiting ? t('actions.review') : t('actions.openTitle', { title })}
            onClick={(event) => {
              event.stopPropagation()
              open()
            }}
          >
            <PaneIcon icon={ArrowUpRight01Icon} size={11} />
          </button>
        }
        trailingOnHover
      />
    </div>
  )
}

/**
 * A running command, monitor or schedule rendered with the unified `StatusRow` grammar.
 * Clicking a background task opens its command and tail output in place via `Fold`.
 */
export function TaskLive({
  sessionId,
  task,
  compact = false,
}: {
  sessionId: string
  task: BackgroundTaskView
  compact?: boolean
}) {
  if (task.entryId !== undefined) return <CallLive task={task} compact={compact} />
  return <TaskRow sessionId={sessionId} task={task} compact={compact} />
}

function taskIcon(task: BackgroundTaskView) {
  if (task.schedule?.mode === 'timer') return Timer02Icon
  if (task.schedule?.mode === 'cron') return Clock01Icon
  if (task.kind === 'monitor') return ViewIcon
  return ComputerTerminal01Icon
}

function taskSubinfo(task: BackgroundTaskView): string | undefined {
  if (task.schedule?.mode === 'timer') return 'timer'
  if (task.schedule?.mode === 'cron') return 'cron'
  if (task.kind === 'monitor') return 'watch'
  return undefined
}

function CallLive({ task, compact }: { task: BackgroundTaskView; compact: boolean }) {
  const { t } = useTranslation('board')
  const schedule = task.schedule
  const isScheduled = schedule?.mode === 'timer' || schedule?.mode === 'cron'
  const label = isScheduled
    ? t('status.terminal.scheduled')
    : task.kind === 'monitor'
      ? t('status.terminal.watching')
      : t('status.terminal.running')
  const tone = isScheduled || task.kind === 'monitor' ? 'info' : 'success'

  return (
    <div className="kb-item">
      <StatusRow
        icon={<PaneIcon icon={taskIcon(task)} size={13} />}
        iconTone={tone}
        title={task.title}
        subinfo={taskSubinfo(task)}
        metric={
          schedule?.mode === 'timer' && schedule.fireAt !== undefined ? (
            <Countdown until={schedule.fireAt} />
          ) : (
            <Clock since={task.startedAt} />
          )
        }
        label={label}
        labelTone={tone}
        subtitle={
          compact ? undefined : (
            <span className="kb-sub-seg kb-sub-seg--flex kb-sub-mono">
              {task.command ?? task.title}
            </span>
          )
        }
      />
    </div>
  )
}

function TaskRow({
  sessionId,
  task,
  compact,
}: {
  sessionId: string
  task: BackgroundTaskView
  compact: boolean
}) {
  const { t } = useTranslation('board')
  const id = useId()
  const [open, setOpen] = useState(false)
  const output = useTaskOutput(sessionId, task.id, {
    enabled: true,
    live: true,
    every: open ? OPEN_MS : GLANCE_MS,
  })
  const { stop, stopping, error } = useStopTask(sessionId, task.id)
  const command = task.command ?? task.title
  const one = compact && !open
  const isMonitor = task.kind === 'monitor'
  const tone = isMonitor ? 'info' : 'success'

  return (
    <div className="kb-item" data-open={open || undefined}>
      <StatusRow
        hitTarget={
          <button
            type="button"
            className="kb-hit"
            aria-label={task.title}
            aria-expanded={open}
            aria-controls={id}
            onClick={() => setOpen(!open)}
          />
        }
        icon={<PaneIcon icon={isMonitor ? ViewIcon : ComputerTerminal01Icon} size={13} />}
        iconTone={tone}
        title={task.title}
        subinfo={taskSubinfo(task)}
        metric={<Clock since={task.startedAt} />}
        label={isMonitor ? t('status.terminal.watching') : t('status.terminal.running')}
        labelTone={tone}
        subtitle={
          one ? undefined : (
            <span className="kb-sub-seg kb-sub-seg--flex kb-sub-mono">
              {open ? command : ((output.text ? lastLine(output.text) : null) ?? command)}
            </span>
          )
        }
        trailing={
          <>
            <button
              type="button"
              className="kb-trail-btn"
              aria-label={t('actions.openTerminal')}
              title={t('actions.openTerminal')}
              onClick={(event) => {
                event.stopPropagation()
                toggleTerminal(sessionId, true)
              }}
            >
              <PaneIcon icon={ArrowUpRight01Icon} size={11} />
            </button>
            <button
              type="button"
              className="kb-trail-btn kb-trail-btn--danger"
              aria-label={t('actions.stopTitle', { title: task.title })}
              title={t('actions.stop')}
              disabled={stopping}
              onClick={(event) => {
                event.stopPropagation()
                stop()
              }}
            >
              <PaneIcon icon={StopIcon} size={11} />
            </button>
          </>
        }
        trailingOnHover
      />
      {error && (
        <p role="alert" className="kb-item__error">
          {error}
        </p>
      )}
      <Fold id={id} open={open}>
        <TaskDetail task={task} output={output} onStop={stop} stopping={stopping} />
      </Fold>
    </div>
  )
}
