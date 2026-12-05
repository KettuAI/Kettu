// Rows a Bot's Tasks view lists beside its jobs: the Workflow tasks it started, the grant cards
// its sessions wait on the user for, and what came in while it was paused.

import type { ReactNode } from 'react'
import {
  BubbleChatIcon,
  ServerStack01Icon,
  Shield01Icon,
  WebhookIcon,
  WorkflowSquare01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  botChats,
  type BotGrantAsk,
  type BotPausedCall,
  type BotRequest,
  type BotView,
} from '@shared/bots'
import type { TaskSummary } from '@shared/workflow'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import { TaskRing } from '@renderer/features/tasks/task-ring'
import { basename, clockTime, monthDay } from '@renderer/lib/format'
import { onHost } from '@renderer/lib/host-paths'
import { agentName } from '@renderer/stores/agents'
import { openBotTask } from '@renderer/stores/bot-panel'
import { useBotsStore } from '@renderer/stores/bots'
import { openSession } from '@renderer/stores/view'
import { BotAvatar } from './bot-avatar'
import { ChannelMark } from './channel-mark'
import { useChannelName, useChannelView } from './channel-view'

function Row({
  mark,
  title,
  end,
  meta,
  attn,
  onOpen,
}: {
  mark: ReactNode
  title: string
  end: ReactNode
  meta: ReactNode
  attn?: boolean
  /** Absent for a row that only tells. */
  onOpen?: () => void
}) {
  return (
    <div
      role={onOpen ? 'button' : undefined}
      tabIndex={onOpen ? 0 : undefined}
      className="kbp-row"
      data-attn={attn ? '' : undefined}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (!onOpen || event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onOpen()
        }
      }}
    >
      <span className="kbp-row__mk">{mark}</span>
      <span className="kbp-row__main">
        <span className="kbp-row__top">
          <span className="kbp-row__title" title={title}>
            {title}
          </span>
          <span className="kbp-row__end">{end}</span>
        </span>
        <span className="kbp-row__meta">{meta}</span>
      </span>
    </div>
  )
}

const Sep = () => <span className="kbp-dotsep">·</span>

/** A Workflow task the Bot started: its ring, the step it is at and who does it. */
export function WorkflowRow({ bot, task }: { bot: BotView; task: TaskSummary }) {
  const { t } = useTranslation('bots')
  const current = task.at !== null ? task.steps[task.at - 1] : undefined
  const end = task.needsYou ? (
    <span className="kbp-needs">{t('tasks.needsYou')}</span>
  ) : (
    <>
      <TurnDots phase="working" className="text-(--thread-fox)" />
      {current && <span>{current.name}</span>}
    </>
  )
  const who = current?.agentId ? agentName(current.agentId, current.hostId ?? null) : null
  return (
    <Row
      mark={<TaskRing task={task} size={15} />}
      title={task.title}
      end={end}
      attn={task.needsYou}
      onOpen={() => openBotTask(bot.id, 'workflow', task.id)}
      meta={
        <>
          <span className="kbp-from kbp-shrink">
            <Glyph icon={WorkflowSquare01Icon} size={12} />
            <span className="truncate">{task.workflowName}</span>
          </span>
          <Sep />
          <span className="kbp-shrink">{basename(task.projectPath)}</span>
          {task.at !== null && (
            <>
              <Sep />
              <span>
                {[t('workflow.stepShort', { at: task.at, total: task.steps.length }), who]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </>
          )}
        </>
      }
    />
  )
}

/** A grant card one of the Bot's sessions waits on: opens the chat or work session it is in. */
export function GrantAskRow({
  bot,
  ask,
  request,
}: {
  bot: BotView
  ask: BotGrantAsk
  /** The job whose work session asks; absent when a chat asks. */
  request: BotRequest | undefined
}) {
  const { t } = useTranslation('bots')
  const showChat = useBotsStore((s) => s.showChat)
  const chat = botChats(bot).find((item) => item.sessionId === ask.sessionId)
  const what =
    ask.projectName === null
      ? t('targetAccess.askHost')
      : ask.level === 'read'
        ? t('targetAccess.askRead')
        : t('targetAccess.askWrite')
  const name = ask.ssh?.alias ?? ask.projectName ?? ask.hostName
  const title = ask.ssh
    ? t(ask.ssh.level === 'exec' ? 'sshAccess.askRowExec' : 'sshAccess.askRowRead', { name })
    : t('targetAccess.askRow', { what, name })
  const open = () => {
    if (chat) showChat(bot.id, chat.id)
    else if (request?.sessionId) {
      openSession(request.sessionId, onHost(request.targetHostId, request.projectPath))
    }
  }
  return (
    <Row
      mark={<BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={16} />}
      title={title}
      end={<span className="kbp-needs">{t('tasks.needsYou')}</span>}
      attn
      onOpen={open}
      meta={
        <>
          <span className="kbp-from kbp-shrink">
            <Glyph icon={BubbleChatIcon} size={12} />
            <span className="truncate">
              {chat
                ? chat.kind === 'main'
                  ? t('chats.main')
                  : chat.title || t('chats.untitled')
                : (request?.title ?? t('chats.main'))}
            </span>
          </span>
          <Sep />
          <span className="kbp-shrink">
            {ask.projectName || ask.ssh ? `${name} · ${ask.hostName}` : name}
          </span>
          <Sep />
          <span className="inline-flex items-center gap-1">
            <Glyph icon={ask.ssh ? ServerStack01Icon : Shield01Icon} size={12} />
            {ask.ssh ? t(`grants.sshLevels.${ask.ssh.level}`) : t(`grants.levels.${ask.level}`)}
          </span>
        </>
      }
    />
  )
}

/** A message or webhook call that came while the Bot was paused, and the answer it got. */
export function PausedCallRow({
  bot,
  call,
  now,
}: {
  bot: BotView
  call: BotPausedCall
  now: number
}) {
  const { t } = useTranslation('bots')
  const channel = useChannelView(bot.id, call.channelKey)
  const channelName = useChannelName(channel, call.title)
  const reply = t('tasks.pausedReply', { name: bot.name })
  const day = new Date(now)
  day.setHours(0, 0, 0, 0)
  const time = call.at >= day.getTime() ? clockTime(call.at) : monthDay(call.at)
  if (call.source === 'webhook') {
    return (
      <Row
        mark={<Glyph icon={WebhookIcon} size={15} className="text-(--text-tertiary)" />}
        title={t('tasks.pausedWebhook', { name: call.title })}
        end={<span>{time}</span>}
        meta={
          <>
            <span className="kbp-from kbp-shrink">
              <Glyph icon={WebhookIcon} size={11} />
              <span className="truncate">{call.title}</span>
            </span>
            <Sep />
            <span className="kbp-shrink">{t('tasks.pausedReturned', { reply })}</span>
          </>
        }
      />
    )
  }
  const where = call.chatTitle ?? t('tasks.pausedDirect')
  return (
    <Row
      mark={<ChannelMark channel={channel} size={15} />}
      title={call.text ? `${where}${t('tasks.pausedSep')}${call.text}` : where}
      end={<span>{time}</span>}
      meta={
        <>
          <span className="kbp-from kbp-shrink">
            <ChannelMark channel={channel} size={11} />
            <span className="truncate">
              {[channelName, call.chatTitle].filter(Boolean).join(' · ')}
            </span>
          </span>
          <Sep />
          <span className="kbp-shrink">{t('tasks.pausedReplied', { reply })}</span>
        </>
      }
    />
  )
}
