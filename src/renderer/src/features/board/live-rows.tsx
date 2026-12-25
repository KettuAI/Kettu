import { memo, useId, useMemo, useState } from 'react'
import {
  InformationCircleIcon,
  Message01Icon,
  RefreshIcon,
  StopIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { isScheduledTask, resolveScheduledFireAt } from '@shared/scheduled-tasks'
import { backgroundTaskOutputReadable, type BackgroundTaskView } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import {
  useLoadSubagent,
  type SubagentDigestOf,
} from '@renderer/features/session/subagent/progress'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { fullTime, scheduledTime } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import { useBoardStore } from '@renderer/stores/board'
import { hostOfSession, sessionTitle } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { openSession } from '@renderer/stores/view'
import { askedStep, currentStep, lastLine, subagentWaiting } from './board-model'
import { Clock, Countdown, Fold } from './row-parts'
import { useTaskStopAction } from './scheduled-task-control'
import { StatusRow } from './status-row'
import { TaskDetail } from './task-detail'
import { taskIcon } from './task-icon'
import { useStopAgent, useStopTask } from './use-stop-task'
import { useTaskOutput } from './use-task-output'

// 未展开详情的行按较低频率刷新最后一行输出，展开详情后提高轮询频率。
const GLANCE_MS = 5_000
const OPEN_MS = 2_000

/**
 * 运行中的子智能体或子会话行（统一 StatusRow 语法）：
 * - Row 1：代理图标（待答时橙点）、标题与角色标签、运行计时与状态徽标
 * - Row 2：当前步骤或待答提示，右侧常驻显性停止按钮（不再隐藏于 hover）
 */
export const AgentLive = memo(function AgentLive({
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
  const canCancelSubagent = useThreadsStore(
    (s) => s.replicas[child.id]?.state?.session.subagent?.canCancel,
  )
  const { stop, stopping, error } = useStopAgent(child.id)
  const waiting = subagentWaiting(child)
  const title = sessionTitle(child)
  const open = () => openSession(child.id, child.projectPath)
  const one = compact && !waiting
  // 曾经跑过的子智能体仅在后端上报 turnStartedAt 时按本轮计时。
  const startedAt = child.turnStartedAt ?? (digest?.durationMs == null ? child.createdAt : null)
  const shortRole =
    child.description && child.description.length <= 18 ? child.description : undefined
  const longDescription =
    child.description && child.description.length > 18 ? child.description : undefined
  const subinfo = shortRole ?? (child.origin === 'subagent' ? 'subagent' : undefined)
  const step = currentStep(digest, child.projectPath)
  const stopUnsupported = child.origin === 'subagent' && canCancelSubagent === false

  return (
    <div className="kb-item" data-board-item={child.id} data-wait={waiting || undefined}>
      <StatusRow
        hitTarget={
          <button
            type="button"
            className="kb-hit"
            aria-label={t('actions.openTitle', { title })}
            onClick={open}
          />
        }
        icon={<AgentMark agent={child.agentId} hostId={hostOfSession(child)} size={14} />}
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
          stopUnsupported ? (
            <button
              type="button"
              className="kb-stop-btn kb-stop-btn--unsupported"
              disabled
              title={t('actions.cannotStopAgentHint')}
              onClick={(event) => event.stopPropagation()}
            >
              <PaneIcon icon={InformationCircleIcon} size={10} />
              <span>{t('actions.cannotStop')}</span>
            </button>
          ) : (
            <button
              type="button"
              className="kb-stop-btn"
              aria-label={t('actions.stopTitle', { title })}
              title={t('actions.stopTitle', { title })}
              disabled={stopping}
              onClick={(event) => {
                event.stopPropagation()
                stop()
              }}
            >
              {stopping ? (
                <TurnDots phase="working" className="kb-stop-dots" />
              ) : (
                <PaneIcon icon={StopIcon} size={10} />
              )}
              <span>{t(stopping ? 'actions.stopping' : 'actions.stop')}</span>
            </button>
          )
        }
      />
      {error && (
        <p role="alert" className="kb-item__error">
          {error}
        </p>
      )}
    </div>
  )
})

function taskSubinfo(task: BackgroundTaskView): string | undefined {
  if (task.schedule?.mode === 'timer') return 'timer'
  if (task.schedule?.mode === 'cron') return 'cron'
  if (task.kind === 'monitor') return 'watch'
  if (task.kind === 'workflow') return 'workflow'
  return undefined
}

/**
 * 运行中的后台命令、监控或定时任务行：
 * - 所有后台任务统一可点击原地展开详情（不再按 entryId 退化为只读不可点击行）；
 * - Row 2 右侧常驻显性停止按钮，按后端停止能力分级显示「停止」「请求取消」或禁用态「不可直停」。
 */
export const TaskLive = memo(function TaskLive({
  sessionId,
  task,
  compact = false,
  onOpenLogs,
}: {
  sessionId: string
  task: BackgroundTaskView
  compact?: boolean
  onOpenLogs?: (runId: string) => void
}) {
  const { t } = useTranslation('board')
  const id = useId()
  const [open, setOpen] = useState(false)
  // Asked for by the live dock: its details open, which show its output.
  const focusSeq = useBoardStore((s) =>
    s.focusRequest?.sessionId === sessionId && s.focusRequest.itemId === task.id
      ? s.focusRequest.seq
      : 0,
  )
  const [focusedSeq, setFocusedSeq] = useState(0)
  if (focusSeq > focusedSeq) {
    setFocusedSeq(focusSeq)
    setOpen(true)
  }
  const now = useNow()
  const stopAction = useTaskStopAction(sessionId, task)
  const { mode: stopMode, capability, quotaLimited, restarting, onRestart } = stopAction
  const outputReadable = backgroundTaskOutputReadable(task)
  const output = useTaskOutput(sessionId, task.id, {
    enabled: outputReadable,
    live: true,
    every: open ? OPEN_MS : GLANCE_MS,
  })
  const { stop, stopping, requested, error } = useStopTask(sessionId, task.id)
  const command = task.command ?? task.title
  const one = compact && !open
  const schedule = task.schedule
  const isScheduled = isScheduledTask(task)
  const nextFireAt = isScheduled ? resolveScheduledFireAt(schedule, now) : null
  const label = isScheduled
    ? t('status.terminal.scheduled')
    : task.kind === 'monitor'
      ? t('status.terminal.watching')
      : t('status.terminal.running')
  const tone = isScheduled || task.kind === 'monitor' ? 'info' : 'success'

  const renderTrailing = () => {
    if (stopMode === 'stop') {
      return (
        <button
          type="button"
          className="kb-stop-btn"
          aria-label={t(isScheduled ? 'actions.cancelTitle' : 'actions.stopTitle', {
            title: task.title,
          })}
          title={
            capability === 'process_tree'
              ? t('actions.stopProcessTreeHint')
              : t(isScheduled ? 'actions.cancelTitle' : 'actions.stopTitle', { title: task.title })
          }
          disabled={stopping}
          onClick={(event) => {
            event.stopPropagation()
            stop()
          }}
        >
          {stopping ? (
            <TurnDots phase="working" className="kb-stop-dots" />
          ) : (
            <PaneIcon icon={StopIcon} size={10} />
          )}
          <span>
            {t(
              stopping
                ? isScheduled
                  ? 'actions.cancelling'
                  : 'actions.stopping'
                : isScheduled
                  ? 'actions.cancel'
                  : 'actions.stop',
            )}
          </span>
        </button>
      )
    }
    if (stopMode === 'ask_agent') {
      return (
        <button
          type="button"
          className="kb-stop-btn kb-stop-btn--ask"
          aria-label={t('actions.requestCancelTitle', { title: task.title })}
          title={t('actions.requestCancelHint')}
          disabled={stopping}
          onClick={(event) => {
            event.stopPropagation()
            stop()
          }}
        >
          {stopping ? (
            <TurnDots phase="working" className="kb-stop-dots" />
          ) : (
            <PaneIcon icon={Message01Icon} size={10} />
          )}
          <span>
            {stopping
              ? t('actions.requestingCancel')
              : t(requested ? 'actions.cancelRequested' : 'actions.requestCancel')}
          </span>
        </button>
      )
    }
    if (stopMode === 'restart') {
      return (
        <button
          type="button"
          className="kb-stop-btn kb-stop-btn--ask"
          aria-label={t('actions.restartToStop')}
          title={t('actions.restartToStopHint')}
          disabled={restarting}
          onClick={(event) => {
            event.stopPropagation()
            onRestart()
          }}
        >
          {restarting ? (
            <TurnDots phase="working" className="kb-stop-dots" />
          ) : (
            <PaneIcon icon={RefreshIcon} size={10} />
          )}
          <span>{t(restarting ? 'actions.restarting' : 'actions.restartToStop')}</span>
        </button>
      )
    }
    if (stopMode === 'guidance') {
      return (
        <span
          className="kb-stop-hint"
          title={t(
            quotaLimited ? 'actions.stopScheduleQuotaGuidance' : 'actions.stopScheduleGuidance',
          )}
        >
          {t(
            quotaLimited
              ? 'actions.stopScheduleQuotaGuidanceShort'
              : 'actions.stopScheduleGuidanceShort',
          )}
        </span>
      )
    }
    return (
      <button
        type="button"
        className="kb-stop-btn kb-stop-btn--unsupported"
        disabled
        title={t('actions.cannotStopHint')}
        onClick={(event) => event.stopPropagation()}
      >
        <PaneIcon icon={InformationCircleIcon} size={10} />
        <span>{t('actions.cannotStop')}</span>
      </button>
    )
  }

  const liveLine = useMemo(
    () => (!open && outputReadable && output.text ? lastLine(output.text) : null),
    [open, outputReadable, output.text],
  )

  const metric = isScheduled ? (
    nextFireAt !== null ? (
      nextFireAt > now && nextFireAt - now < 60_000 ? (
        <span title={fullTime(nextFireAt)}>
          <Countdown until={nextFireAt} />
        </span>
      ) : (
        <span className="kb-clock" title={fullTime(nextFireAt)}>
          {scheduledTime(nextFireAt, now)}
        </span>
      )
    ) : schedule?.cron ? (
      <span className="kb-clock">{schedule.cron}</span>
    ) : undefined
  ) : (
    <Clock since={task.startedAt} />
  )

  return (
    <div className="kb-item" data-board-item={task.id} data-open={open || undefined}>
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
        icon={<PaneIcon icon={taskIcon(task)} size={13} />}
        iconTone={tone}
        title={task.title}
        subinfo={taskSubinfo(task)}
        metric={metric}
        label={label}
        labelTone={tone}
        subtitle={
          one ? undefined : liveLine ? (
            <>
              <TurnDots phase="working" className="kb-sub-dots" />
              <span className="kb-sub-seg kb-sub-seg--flex kb-sub-mono kb-sub-mono--live">
                {liveLine}
              </span>
            </>
          ) : (
            <span className="kb-sub-seg kb-sub-seg--flex kb-sub-mono">{command}</span>
          )
        }
        trailing={renderTrailing()}
      />
      {error && (
        <p role="alert" className="kb-item__error">
          {error}
        </p>
      )}
      <Fold id={id} open={open}>
        <TaskDetail
          sessionId={sessionId}
          task={task}
          output={outputReadable ? output : null}
          onStop={capability !== 'none' ? stop : undefined}
          onOpenLogs={onOpenLogs ? () => onOpenLogs(task.id) : undefined}
          stopping={stopping}
          requested={requested}
        />
      </Fold>
    </div>
  )
})
