import { Clock01Icon, Message01Icon, RefreshIcon, StopIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BotView } from '@shared/bots'
import { resolveScheduledFireAt } from '@shared/scheduled-tasks'
import { Button } from '@renderer/components/ui/button'
import { useTaskStopAction } from '@renderer/features/board/scheduled-task-control'
import { useStopTask } from '@renderer/features/board/use-stop-task'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import { fullTime, scheduledTime } from '@renderer/lib/format'
import { useBotsStore } from '@renderer/stores/bots'
import { isInteractiveRowTarget } from './bot-tasks'
import type { BotScheduledEntry, BotScheduledSummary } from './use-bot-scheduled'

function ScheduledTaskRow({
  bot,
  entry,
  now,
  offline,
}: {
  bot: BotView
  entry: Extract<BotScheduledEntry, { kind: 'task' }>
  now: number
  offline: string | null
}) {
  const { t } = useTranslation('bots')
  const { t: tBoard } = useTranslation('board')
  const showChat = useBotsStore((s) => s.showChat)
  const { task, sessionId, chatId, chatTitle } = entry
  const { stop, stopping, requested, error } = useStopTask(sessionId, task.id)
  const stopAction = useTaskStopAction(sessionId, task)
  const { mode, quotaLimited, restarting, onRestart } = stopAction
  const fireAt = resolveScheduledFireAt(task.schedule, now)
  const nextLabel =
    fireAt !== null
      ? t('tasks.scheduledNext', { time: scheduledTime(fireAt, now) })
      : task.schedule?.cron
        ? task.schedule.cron
        : t('tasks.scheduledWaiting')
  const subtitle = task.command && task.command !== task.title ? task.command : null
  const openChat = () => {
    if (chatId) showChat(bot.id, chatId)
  }

  return (
    <div
      role={chatId ? 'button' : undefined}
      tabIndex={chatId ? 0 : undefined}
      className="kbp-it"
      data-clickable={chatId ? '' : undefined}
      data-scheduled-task={task.id}
      onClick={(event) => {
        if (!chatId || isInteractiveRowTarget(event.target)) return
        openChat()
      }}
      onKeyDown={(event) => {
        if (!chatId || event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          openChat()
        }
      }}
    >
      <span className="kbp-it__tile">
        <Glyph icon={Clock01Icon} size={15} />
      </span>
      <span className="kbp-it__main">
        <span className="kbp-it__t" title={task.title}>
          {task.title}
        </span>
        {subtitle && (
          <span className="kbp-it__d" title={subtitle}>
            {subtitle}
          </span>
        )}
        <span className="kbp-it__m">
          <span title={fireAt !== null ? fullTime(fireAt) : undefined}>{nextLabel}</span>
          {chatTitle && (
            <>
              <span className="kbp-sep-dot">·</span>
              <span className="truncate">{t('tasks.scheduledInChat', { chat: chatTitle })}</span>
            </>
          )}
        </span>
        {!offline && (
          <div className="kbp-ask__acts">
            {mode === 'stop' && (
              <Button
                type="button"
                variant="destructive-tint"
                size="xs"
                disabled={stopping}
                onClick={stop}
              >
                {stopping ? (
                  <TurnDots phase="working" className="size-2.5" />
                ) : (
                  <Glyph icon={StopIcon} size={12} data-icon="inline-start" />
                )}
                <span>{tBoard(stopping ? 'actions.cancelling' : 'actions.cancel')}</span>
              </Button>
            )}
            {mode === 'ask_agent' && (
              <Button type="button" variant="outline" size="xs" disabled={stopping} onClick={stop}>
                {stopping ? (
                  <TurnDots phase="working" className="size-2.5" />
                ) : (
                  <Glyph icon={Message01Icon} size={12} data-icon="inline-start" />
                )}
                <span>
                  {stopping
                    ? tBoard('actions.requestingCancel')
                    : tBoard(requested ? 'actions.cancelRequested' : 'actions.requestCancel')}
                </span>
              </Button>
            )}
            {mode === 'restart' && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={restarting}
                title={tBoard('actions.restartToStopHint')}
                onClick={onRestart}
              >
                {restarting ? (
                  <TurnDots phase="working" className="size-2.5" />
                ) : (
                  <Glyph icon={RefreshIcon} size={12} data-icon="inline-start" />
                )}
                <span>{tBoard(restarting ? 'actions.restarting' : 'actions.restartToStop')}</span>
              </Button>
            )}
            {mode === 'guidance' && (
              <span className="text-hint text-tertiary">
                {tBoard(
                  quotaLimited
                    ? 'actions.stopScheduleQuotaGuidance'
                    : 'actions.stopScheduleGuidance',
                )}
              </span>
            )}
          </div>
        )}
        {error && (
          <p role="alert" className="mt-1 text-hint text-danger">
            {error}
          </p>
        )}
      </span>
    </div>
  )
}

function ScheduledSummaryRow({
  bot,
  entry,
  now,
  offline,
}: {
  bot: BotView
  entry: Extract<BotScheduledEntry, { kind: 'summary' }>
  now: number
  offline: string | null
}) {
  const { t } = useTranslation('bots')
  const { t: tBoard } = useTranslation('board')
  const showChat = useBotsStore((s) => s.showChat)
  const stopAction = useTaskStopAction(entry.sessionId, null, 'none', true)
  const title = t('tasks.scheduledCount', { count: entry.count })
  const nextLabel =
    entry.nextAt !== null
      ? t('tasks.scheduledNext', { time: scheduledTime(entry.nextAt, now) })
      : t('tasks.scheduledWaiting')
  const openChat = () => {
    if (entry.chatId) showChat(bot.id, entry.chatId)
  }

  return (
    <div
      role={entry.chatId ? 'button' : undefined}
      tabIndex={entry.chatId ? 0 : undefined}
      className="kbp-it"
      data-clickable={entry.chatId ? '' : undefined}
      onClick={(event) => {
        if (!entry.chatId || isInteractiveRowTarget(event.target)) return
        openChat()
      }}
      onKeyDown={(event) => {
        if (!entry.chatId || event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          openChat()
        }
      }}
    >
      <span className="kbp-it__tile">
        <Glyph icon={Clock01Icon} size={15} />
      </span>
      <span className="kbp-it__main">
        <span className="kbp-it__t">{title}</span>
        <span className="kbp-it__m">
          <span title={entry.nextAt !== null ? fullTime(entry.nextAt) : undefined}>
            {nextLabel}
          </span>
          {entry.chatTitle && (
            <>
              <span className="kbp-sep-dot">·</span>
              <span className="truncate">
                {t('tasks.scheduledInChat', { chat: entry.chatTitle })}
              </span>
            </>
          )}
        </span>
        {!offline && (
          <div className="kbp-ask__acts">
            {stopAction.mode === 'restart' ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={stopAction.restarting}
                title={tBoard('actions.restartToStopHint')}
                onClick={stopAction.onRestart}
              >
                {stopAction.restarting ? (
                  <TurnDots phase="working" className="size-2.5" />
                ) : (
                  <Glyph icon={RefreshIcon} size={12} data-icon="inline-start" />
                )}
                <span>
                  {tBoard(stopAction.restarting ? 'actions.restarting' : 'actions.restartToStop')}
                </span>
              </Button>
            ) : (
              <span className="text-hint text-tertiary">
                {tBoard('actions.stopScheduleGuidance')}
              </span>
            )}
          </div>
        )}
      </span>
    </div>
  )
}

/** Scheduled tasks group rendered in the Bot right panel under Tasks. */
export function BotScheduledGroup({
  bot,
  summary,
  now,
  offline,
}: {
  bot: BotView
  summary: BotScheduledSummary
  now: number
  offline: string | null
}) {
  const { t } = useTranslation('bots')
  if (summary.items.length === 0) return null
  return (
    <div className="kbp-grp-v" data-bot-scheduled="">
      <div className="kbp-grp-v__h">
        <span>{t('tasks.groups.scheduled')}</span>
        <em>{summary.count}</em>
      </div>
      {summary.items.map((entry) =>
        entry.kind === 'task' ? (
          <ScheduledTaskRow key={entry.key} bot={bot} entry={entry} now={now} offline={offline} />
        ) : (
          <ScheduledSummaryRow
            key={entry.key}
            bot={bot}
            entry={entry}
            now={now}
            offline={offline}
          />
        ),
      )}
    </div>
  )
}
