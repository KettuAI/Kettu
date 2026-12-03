import { useEffect, useRef, useState } from 'react'
import { Copy01Icon, Message01Icon, StopIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { backgroundTaskStopCapability, type BackgroundTaskView } from '@shared/thread'
import { Button } from '@renderer/components/ui/button'
import { Printed } from '@renderer/features/session/entries/shell-block'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import type { TaskOutput } from './use-task-output'

/**
 * 原地展开的后台任务详情面板：
 * - 支持实时输出的任务展示命令（按需）+ 尾部输出 + 停止与复制按钮；
 * - 无实时输出的任务（如进程树托管命令、定时任务或协议受限任务）同样展示完整命令、停止路径说明与操作按钮。
 */
export function TaskDetail({
  task,
  output,
  command = false,
  onStop,
  stopping = false,
  requested = false,
}: {
  task: BackgroundTaskView
  output: TaskOutput | null
  command?: boolean
  onStop?: () => void
  stopping?: boolean
  requested?: boolean
}) {
  const { t } = useTranslation('board')
  const live = task.status === 'running'
  const capability = backgroundTaskStopCapability(task)
  const pre = useRef<HTMLPreElement>(null)
  // 用户未向上滚离底部时保持自动跟随最新输出。
  const atEnd = useRef(true)
  const [copied, setCopied] = useState(false)
  const text = output?.text ?? null
  const commandText = task.command ?? task.title
  const copySource = output ? text : commandText
  const showCommand = command || !output

  useEffect(() => {
    const element = pre.current
    if (element && atEnd.current) element.scrollTop = element.scrollHeight
  }, [text])
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])

  const notes = [output?.truncated && t('detail.truncated'), live && t('detail.refreshed')].filter(
    Boolean,
  )
  const commandLabel =
    task.schedule?.mode === 'timer'
      ? 'detail.timer'
      : task.schedule?.mode === 'cron'
        ? 'detail.schedule'
        : task.kind === 'monitor'
          ? 'detail.watching'
          : 'detail.command'

  const capabilityNote =
    !output && live
      ? capability === 'process_tree'
        ? t('detail.stopViaProcessTree')
        : capability === 'ask_agent'
          ? t('detail.stopViaAskAgent')
          : capability === 'none'
            ? t('detail.stopUnsupported')
            : null
      : null

  const canStopAction = live && onStop !== undefined && capability !== 'none'
  const isAskAgent = capability === 'ask_agent'

  return (
    <div className="kb-detail" data-selectable="">
      {showCommand && (
        <>
          <span className="kb-detail__label">{t(commandLabel)}</span>
          <pre className="kb-detail__command">{commandText}</pre>
        </>
      )}
      {output && (
        <>
          <span className="kb-detail__label">{t('detail.output')}</span>
          {text ? (
            <pre
              ref={pre}
              className="kb-detail__output"
              onScroll={(event) => {
                const { scrollTop, clientHeight, scrollHeight } = event.currentTarget
                atEnd.current = scrollHeight - scrollTop - clientHeight < 8
              }}
            >
              <Printed text={text.replace(/\n$/, '')} />
            </pre>
          ) : (
            text === '' && <p className="kb-detail__none">{t('detail.noOutput')}</p>
          )}
          {output.error && (
            <p role="alert" className="kb-detail__error">
              {t('detail.readFailed', { error: output.error })}
            </p>
          )}
          {notes.length > 0 && <p className="kb-detail__note">{notes.join(' ')}</p>}
        </>
      )}
      {capabilityNote && <p className="kb-detail__note">{capabilityNote}</p>}
      {(canStopAction || Boolean(copySource)) && (
        <div className="kb-detail__acts">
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
                ? t(isAskAgent ? 'actions.requestingCancel' : 'actions.stopping')
                : isAskAgent
                  ? t(requested ? 'actions.cancelRequested' : 'actions.requestCancel')
                  : t('actions.stop')}
            </Button>
          )}
          <Button
            variant="outline"
            size="xs"
            disabled={!copySource}
            onClick={() => {
              void navigator.clipboard.writeText(copySource ?? '').then(() => setCopied(true))
            }}
          >
            <PaneIcon icon={copied ? Tick02Icon : Copy01Icon} size={12} />
            {t(copied ? 'actions.copied' : output ? 'actions.copy' : 'actions.copyCommand')}
          </Button>
        </div>
      )}
    </div>
  )
}
