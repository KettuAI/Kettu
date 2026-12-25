import { useEffect, useRef, useState } from 'react'
import {
  ArrowExpand01Icon,
  ArrowUpRight01Icon,
  Copy01Icon,
  Message01Icon,
  RefreshIcon,
  StopIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { isScheduledTask, resolveScheduledFireAt } from '@shared/scheduled-tasks'
import type { BackgroundTaskView } from '@shared/thread'
import { Button } from '@renderer/components/ui/button'
import { copyOrTell } from '@renderer/lib/clipboard'
import { fullTime, scheduledTime } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import { Printed } from '@renderer/features/session/entries/shell-block'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { useTaskStopAction } from './scheduled-task-control'
import type { TaskOutput } from './use-task-output'

/** 超过该长度或多行的命令默认折叠为 2 行，将可视区重心留给实时输出预览。 */
const LONG_COMMAND_CHARS = 72

function countLines(text: string): number {
  if (!text) return 0
  const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text
  if (!trimmed) return 0
  let count = 1
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed.charCodeAt(i) === 10) count++
  }
  return count
}

/**
 * 原地展开的后台任务详情面板（Layer 1）：
 * - 支持实时输出的任务展示精简可展开命令 + 可点击实时输出预览盒（点击直达居中完整日志弹窗）+ 操作按钮；
 * - 无实时输出的任务（如定时任务或协议受限任务）展示完整命令、停止路径说明，并同样支持点进弹窗查看元信息。
 */
export function TaskDetail({
  sessionId = '',
  task,
  output,
  command = false,
  onStop,
  onOpenLogs,
  stopping = false,
  requested = false,
}: {
  sessionId?: string
  task: BackgroundTaskView
  output: TaskOutput | null
  command?: boolean
  onStop?: () => void
  onOpenLogs?: () => void
  stopping?: boolean
  requested?: boolean
}) {
  const { t } = useTranslation('board')
  const now = useNow()
  const live = task.status === 'running'
  const isScheduled = isScheduledTask(task)
  const nextFireAt = live && isScheduled ? resolveScheduledFireAt(task.schedule, now) : null
  const stopAction = useTaskStopAction(sessionId, task)
  const { mode: stopMode, capability, quotaLimited, restarting, onRestart } = stopAction
  const pre = useRef<HTMLPreElement>(null)
  // 用户未向上滚离底部时保持自动跟随最新输出。
  const atEnd = useRef(true)
  const [copied, setCopied] = useState(false)
  const [cmdExpanded, setCmdExpanded] = useState(false)
  const text = output?.text ?? null
  const commandText = task.command ?? task.title
  // A workflow has a name rather than a command to copy.
  const named = task.kind === 'workflow' && !task.command
  const copySource = output && text ? text : named ? '' : commandText
  const showCommand = command || !output || Boolean(task.command)
  const isLongCommand = commandText.length > LONG_COMMAND_CHARS || commandText.includes('\n')
  const shouldClampCommand = Boolean(output) && isLongCommand && !cmdExpanded

  useEffect(() => {
    const element = pre.current
    if (element && atEnd.current) element.scrollTop = element.scrollHeight
  }, [text])
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])

  const commandLabel =
    task.schedule?.mode === 'timer'
      ? 'detail.timer'
      : task.schedule?.mode === 'cron'
        ? 'detail.schedule'
        : task.kind === 'monitor'
          ? 'detail.watching'
          : named
            ? 'detail.workflow'
            : 'detail.command'

  const capabilityNote =
    !output && live
      ? stopMode === 'restart'
        ? t('detail.stopViaRestart')
        : stopMode === 'guidance'
          ? t(quotaLimited ? 'actions.stopScheduleQuotaGuidance' : 'detail.stopScheduleGuidance')
          : capability === 'process_tree'
            ? t('detail.stopViaProcessTree')
            : capability === 'ask_agent'
              ? t('detail.stopViaAskAgent')
              : capability === 'none'
                ? t('detail.stopUnsupported')
                : null
      : null

  const canStopAction =
    live &&
    ((stopMode === 'stop' && onStop !== undefined) ||
      (stopMode === 'ask_agent' && onStop !== undefined))
  const canRestartAction = live && stopMode === 'restart'
  const isAskAgent = stopMode === 'ask_agent'
  const lineCount = text ? countLines(text) : 0

  const handleOpenPreviewBox = () => {
    if (!onOpenLogs) return
    // 用户在预览框内拖拽划词复制时，不误触打开弹窗。
    const selection = window.getSelection()?.toString()
    if (selection && selection.length > 0) return
    onOpenLogs()
  }

  return (
    <div className="kb-detail" data-selectable="">
      {showCommand && (
        <div className="kb-detail-cmd">
          <div className="kb-detail__head">
            <span className="kb-detail__label">{t(commandLabel)}</span>
            {output && isLongCommand && (
              <button
                type="button"
                className="kb-detail__toggle"
                onClick={() => setCmdExpanded((prev) => !prev)}
              >
                {t(cmdExpanded ? 'actions.collapseCommand' : 'actions.expandCommand')}
              </button>
            )}
          </div>
          <pre
            className={
              shouldClampCommand
                ? 'kb-detail__command kb-detail__command--clamped'
                : 'kb-detail__command'
            }
          >
            {commandText}
          </pre>
        </div>
      )}
      {output && (
        <div
          className={onOpenLogs ? 'kb-log-box kb-log-box--clickable' : 'kb-log-box'}
          role={onOpenLogs ? 'button' : undefined}
          tabIndex={onOpenLogs ? 0 : undefined}
          aria-label={onOpenLogs ? t('actions.fullLog') : undefined}
          onClick={handleOpenPreviewBox}
          onKeyDown={(event) => {
            if (!onOpenLogs) return
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              onOpenLogs()
            }
          }}
        >
          <div className="kb-log-box__bar">
            <span className="kb-log-box__live">
              {live && <TurnDots phase="working" className="kb-log-dots" />}
              <span>{t('detail.output')}</span>
              {live && <span className="kb-log-box__interval">· {t('detail.liveInterval')}</span>}
            </span>
            {onOpenLogs && (
              <span className="kb-log-box__expand">
                <span>{t('actions.expandLog')}</span>
                <PaneIcon icon={ArrowUpRight01Icon} size={11} />
              </span>
            )}
          </div>
          {text ? (
            <pre
              ref={pre}
              className="kb-log-box__pre"
              onScroll={(event) => {
                const { scrollTop, clientHeight, scrollHeight } = event.currentTarget
                atEnd.current = scrollHeight - scrollTop - clientHeight < 8
              }}
            >
              <Printed text={text.replace(/\n$/, '')} />
            </pre>
          ) : (
            <p className="kb-log-box__empty">
              {text === ''
                ? t('detail.noOutput')
                : live
                  ? t('detail.refreshed')
                  : t('detail.noOutput')}
            </p>
          )}
          {output.error && (
            <p role="alert" className="kb-log-box__error">
              {t('detail.readFailed', { error: output.error })}
            </p>
          )}
          <div className="kb-log-box__foot tabular">
            <span>
              {lineCount > 0
                ? output.truncated
                  ? `${t('detail.linesCount', { count: lineCount })} · ${t('detail.truncated')}`
                  : t('detail.linesCount', { count: lineCount })
                : live
                  ? t('detail.refreshed')
                  : t('detail.noOutput')}
            </span>
            {live && capability === 'process_tree' && (
              <span>{t('detail.stopViaProcessTreeShort')}</span>
            )}
          </div>
        </div>
      )}
      {nextFireAt !== null && (
        <p className="kb-detail__note" title={fullTime(nextFireAt)}>
          {t('detail.nextTrigger')}: {scheduledTime(nextFireAt, now)}
        </p>
      )}
      {capabilityNote && <p className="kb-detail__note">{capabilityNote}</p>}
      {(onOpenLogs !== undefined || canStopAction || canRestartAction || Boolean(copySource)) && (
        <div className="kb-detail__acts">
          {onOpenLogs && (
            <Button variant="default" size="xs" onClick={onOpenLogs}>
              <PaneIcon icon={ArrowExpand01Icon} size={12} />
              {t('actions.fullLog')}
            </Button>
          )}
          {canStopAction && (
            <Button
              variant={isAskAgent ? 'outline' : 'destructive-tint'}
              size="xs"
              disabled={stopping}
              onClick={onStop}
            >
              {stopping ? (
                <TurnDots phase="working" className="kb-stop-dots" />
              ) : (
                <PaneIcon icon={isAskAgent ? Message01Icon : StopIcon} size={12} />
              )}
              {stopping
                ? t(
                    isAskAgent
                      ? 'actions.requestingCancel'
                      : isScheduled
                        ? 'actions.cancelling'
                        : 'actions.stopping',
                  )
                : isAskAgent
                  ? t(requested ? 'actions.cancelRequested' : 'actions.requestCancel')
                  : t(isScheduled ? 'actions.cancel' : 'actions.stop')}
            </Button>
          )}
          {canRestartAction && (
            <Button variant="outline" size="xs" disabled={restarting} onClick={onRestart}>
              {restarting ? (
                <TurnDots phase="working" className="kb-stop-dots" />
              ) : (
                <PaneIcon icon={RefreshIcon} size={12} />
              )}
              {t(restarting ? 'actions.restarting' : 'actions.restartToStop')}
            </Button>
          )}
          {!named && (
            <Button
              variant="outline"
              size="xs"
              disabled={!copySource}
              onClick={() => {
                void copyOrTell(copySource ?? '', () => setCopied(true))
              }}
            >
              <PaneIcon icon={copied ? Tick02Icon : Copy01Icon} size={12} />
              {t(
                copied ? 'actions.copied' : output && text ? 'actions.copy' : 'actions.copyCommand',
              )}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}
