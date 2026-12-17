// Extra and Needs-you rows in a Bot's Tasks section: Workflow tasks, pending grant requests,
// waiting open chats, dismissible failed/timed-out reminders, and paused calls.

import { useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  ArrowUpRight01Icon,
  BubbleChatIcon,
  Cancel01Icon,
  Clock01Icon,
  InformationCircleIcon,
  ServerStack01Icon,
  Shield01Icon,
  WebhookIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import {
  botChats,
  type BotChat,
  type BotGrantAsk,
  type BotPausedCall,
  type BotRequest,
  type BotTargetAccessDecision,
  type BotView,
} from '@shared/bots'
import type { BotSshAccessDecision } from '@shared/thread'
import type { TaskSummary } from '@shared/workflow'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import { toast } from '@renderer/components/ui/toast'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { useEntry } from '@renderer/features/session/use-thread'
import { Glyph } from '@renderer/features/shell/glyph'
import { TaskRing } from '@renderer/features/tasks/task-ring'
import { basename, clockTime, monthDay, shortAgo } from '@renderer/lib/format'
import { botHost, errorMessage, host } from '@renderer/lib/host'
import { hostOfPath, onHost } from '@renderer/lib/host-paths'
import { useNow } from '@renderer/lib/use-now'
import { agentName } from '@renderer/stores/agents'
import { openBotTask } from '@renderer/stores/bot-panel'
import { useBotsStore } from '@renderer/stores/bots'
import { useResolvedHostLabel } from '@renderer/stores/hosts'
import { sessionTitle } from '@renderer/stores/sessions'
import { closeBotManage, openSession, openTask } from '@renderer/stores/view'
import { botErrorOneLine, hasUsableBotSession, isInteractiveRowTarget } from './bot-tasks'
import { ChannelMark } from './channel-mark'
import { useChannelName, useChannelView } from './channel-view'

const Sep = () => <span className="kbp-sep-dot">·</span>

const NEEDS_YOU_VARIANT = {
  attn: 'attention',
  warn: 'warning',
  bad: 'error',
} as const

/** Compact source-type pill shown on unified Needs-you rows. */
export function NeedsYouBadge({
  tone = 'attn',
  children,
}: {
  tone?: 'attn' | 'warn' | 'bad'
  children: ReactNode
}) {
  return <Badge variant={NEEDS_YOU_VARIANT[tone]}>{children}</Badge>
}

function ItemRow({
  tile,
  tone,
  title,
  desc,
  meta,
  onOpen,
}: {
  tile: ReactNode
  tone?: 'done' | 'run'
  title: string
  desc?: ReactNode
  meta?: ReactNode
  onOpen?: () => void
}) {
  return (
    <div
      role={onOpen ? 'button' : undefined}
      tabIndex={onOpen ? 0 : undefined}
      className="kbp-it"
      data-clickable={onOpen ? '' : undefined}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (!onOpen || event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onOpen()
        }
      }}
    >
      <span className="kbp-it__tile" data-tone={tone}>
        {tile}
      </span>
      <span className="kbp-it__main">
        <span className="kbp-it__t" title={title}>
          {title}
        </span>
        {desc && <span className="kbp-it__d">{desc}</span>}
        {meta && <span className="kbp-it__m">{meta}</span>}
      </span>
    </div>
  )
}

/** A Workflow task the Bot started: its ring, step progress, and status. */
export function WorkflowRow({ bot, task }: { bot: BotView; task: TaskSummary }) {
  const { t } = useTranslation('bots')
  const now = useNow()
  const current = task.at !== null ? task.steps[task.at - 1] : undefined
  const who = current?.agentId ? agentName(current.agentId, current.hostId ?? null) : null
  const openWorkflow = () => openTask(task.id)
  const openDetail = () => openBotTask(bot.id, 'workflow', task.id)
  const stepDesc =
    task.at !== null
      ? [t('workflow.stepShort', { at: task.at, total: task.steps.length }), current?.name, who]
          .filter(Boolean)
          .join(' · ')
      : current?.name
  const elapsedMinutes = Math.max(1, Math.round((now - task.createdAt) / 60_000))
  const elapsed =
    elapsedMinutes < 60
      ? t('tasks.minutes', { count: elapsedMinutes })
      : t('tasks.hours', { count: Math.floor(elapsedMinutes / 60) })
  const projectName = basename(task.projectPath)

  if (task.needsYou) {
    return (
      <div
        role="button"
        tabIndex={0}
        className="kbp-ask kbp-ask--clickable"
        onClick={(event) => {
          if (isInteractiveRowTarget(event.target)) return
          openWorkflow()
        }}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            openWorkflow()
          }
        }}
      >
        <span className="kbp-it__tile">
          <TaskRing task={task} size={16} />
        </span>
        <div className="kbp-it__main">
          <span className="kbp-it__t" title={task.title}>
            {task.title}
          </span>
          {stepDesc && <span className="kbp-it__d">{stepDesc}</span>}
          <span className="kbp-it__m">
            <NeedsYouBadge>{t('needsYou.kinds.workflow')}</NeedsYouBadge>
            <span>{task.workflowName}</span>
            <Sep />
            <span>{projectName}</span>
            <Sep />
            <span>{shortAgo(task.updatedAt || task.createdAt, now)}</span>
          </span>
          <div className="kbp-ask__acts">
            <Button type="button" size="xs" onClick={openWorkflow}>
              {t('workflow.openTask')}
            </Button>
            <Button type="button" variant="ghost" size="xs" onClick={openDetail}>
              <Glyph icon={InformationCircleIcon} size={12} data-icon="inline-start" />
              <span>{t('tasks.detailShort')}</span>
            </Button>
          </div>
        </div>
      </div>
    )
  }

  const metaLead = stepDesc || task.workflowName
  return (
    <div
      role="button"
      tabIndex={0}
      className="kbp-trow"
      data-has-acts=""
      onClick={(event) => {
        if (isInteractiveRowTarget(event.target)) return
        openWorkflow()
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          openWorkflow()
        }
      }}
    >
      <span className="kbp-trow__tile">
        <TaskRing task={task} size={16} />
      </span>
      <div className="kbp-trow__main">
        <div className="kbp-trow__top">
          <span className="kbp-trow__title" title={task.title}>
            {task.title}
          </span>
          <span className="kbp-trow__end">
            <TurnDots phase="working" className="text-(--thread-fox)" />
            <span>{elapsed}</span>
            <span className="kbp-trow__jump" aria-hidden="true">
              <Glyph icon={ArrowUpRight01Icon} size={12} />
            </span>
          </span>
        </div>
        <div className="kbp-trow__slot">
          <div className="kbp-trow__meta">
            <span className="kbp-trow__lead" title={metaLead}>
              {metaLead}
            </span>
            {projectName && (
              <>
                <Sep />
                <span className="kbp-trow__project" title={projectName}>
                  {projectName}
                </span>
              </>
            )}
          </div>
          <div className="kbp-trow__acts" aria-label={t('tasks.quickActions')}>
            <button type="button" className="kbp-q2a" onClick={openDetail}>
              <Glyph icon={InformationCircleIcon} size={12} />
              <span>{t('tasks.detailShort')}</span>
            </button>
          </div>
        </div>
      </div>
      <button
        type="button"
        className="kbp-trow__touch-detail"
        aria-label={t('tasks.detailShort')}
        onClick={openDetail}
      >
        <Glyph icon={InformationCircleIcon} size={15} />
      </button>
    </div>
  )
}

/** An open Bot chat currently waiting on a user permission or question card (#4325). */
export function ChatWaitingRow({
  bot,
  chat,
  summary,
  waitingCount,
  now,
}: {
  bot: BotView
  chat: BotChat
  summary: SessionSummary
  waitingCount: number
  now: number
}) {
  const { t } = useTranslation('bots')
  const showChat = useBotsStore((s) => s.showChat)
  const title =
    chat.title ||
    sessionTitle(summary) ||
    (chat.kind === 'main' ? t('chats.main') : t('chats.untitled'))
  const at = summary.updatedAt || chat.updatedAt
  const open = () => {
    closeBotManage()
    showChat(bot.id, chat.id)
  }

  return (
    <div
      role="button"
      tabIndex={0}
      className="kbp-ask kbp-ask--clickable"
      onClick={(event) => {
        if (isInteractiveRowTarget(event.target)) return
        open()
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          open()
        }
      }}
    >
      <span className="kbp-it__tile">
        <Glyph icon={BubbleChatIcon} size={15} />
      </span>
      <div className="kbp-it__main">
        <span className="kbp-it__t" title={title}>
          {title}
        </span>
        <span className="kbp-it__d">{t('needsYou.chatWaitingDesc', { count: waitingCount })}</span>
        <span className="kbp-it__m">
          <NeedsYouBadge>{t('needsYou.kinds.chat')}</NeedsYouBadge>
          {at > 0 && <span>{shortAgo(at, now)}</span>}
        </span>
        <div className="kbp-ask__acts">
          <Button type="button" size="xs" onClick={open}>
            {t('tasks.handleInChat')}
          </Button>
        </div>
      </div>
    </div>
  )
}

/**
 * A dismissible Needs-you reminder (`failed` today or `approval_timeout`) surfaced in the unified
 * Needs-you section with direct session jump, retry/restart, dismiss, and Detail entry (#4325).
 */
export function NeedsYouDismissibleRow({
  bot,
  request,
  now,
  offline,
  busy,
  onOpen,
  onOpenSession,
  onRetry,
  onDismiss,
}: {
  bot: BotView
  request: BotRequest
  now: number
  offline: string | null
  busy: boolean
  onOpen: () => void
  onOpenSession?: () => void
  onRetry: () => void
  onDismiss: () => void
}) {
  const { t } = useTranslation('bots')
  const isTimeout = request.status === 'approval_timeout'
  const at = request.releasedAt ?? request.endedAt ?? request.updatedAt
  const place = request.workspace ? t('tasks.space', { name: bot.name }) : request.projectName
  const summary = isTimeout
    ? t('tasks.timeoutNote')
    : (botErrorOneLine(request.error) ?? t('tasks.failed'))
  const hasUsableSession = hasUsableBotSession(request)
  const openPrimary = () => {
    if (hasUsableSession) {
      if (onOpenSession) onOpenSession()
      else if (request.sessionId) {
        openSession(request.sessionId, onHost(request.targetHostId, request.projectPath))
      }
      return
    }
    onOpen()
  }

  return (
    <div
      role="button"
      tabIndex={0}
      className="kbp-ask kbp-ask--clickable kbp-ask--dismissible"
      onClick={(event) => {
        if (isInteractiveRowTarget(event.target)) return
        openPrimary()
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          openPrimary()
        }
      }}
    >
      <span className="kbp-it__tile" data-tone={isTimeout ? 'warn' : 'bad'}>
        <Glyph icon={isTimeout ? Clock01Icon : Alert02Icon} size={15} />
      </span>
      <div className="kbp-it__main">
        <span className="kbp-it__t" title={request.title}>
          {request.title}
        </span>
        <span className="kbp-it__d kbp-clamp-2" title={summary}>
          {summary}
        </span>
        <span className="kbp-it__m">
          <NeedsYouBadge tone={isTimeout ? 'warn' : 'bad'}>
            {isTimeout ? t('needsYou.kinds.timeout') : t('needsYou.kinds.failed')}
          </NeedsYouBadge>
          <span>{place}</span>
          <Sep />
          <span>{shortAgo(at, now)}</span>
        </span>
        <div className="kbp-ask__acts">
          {!offline && (
            <>
              <Button type="button" variant="outline" size="xs" disabled={busy} onClick={onRetry}>
                {isTimeout ? t('tasks.restart') : t('tasks.retryShort')}
              </Button>
              <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={onDismiss}>
                <Glyph icon={Cancel01Icon} size={12} data-icon="inline-start" />
                {t('tasks.dismiss')}
              </Button>
            </>
          )}
          <Button type="button" variant="ghost" size="xs" onClick={onOpen}>
            <Glyph icon={InformationCircleIcon} size={12} data-icon="inline-start" />
            <span>{t('tasks.detailShort')}</span>
          </Button>
        </div>
      </div>
    </div>
  )
}

/** A pending grant request rendered as an attention card with in-place actions when possible. */
export function GrantAskRow({
  bot,
  ask,
  request,
}: {
  bot: BotView
  ask: BotGrantAsk
  request: BotRequest | undefined
}) {
  const { t } = useTranslation('bots')
  const now = useNow()
  const showChat = useBotsStore((s) => s.showChat)
  const targetEntry = useEntry(ask.sessionId, ask.entryId, 'bot_target_access')
  const [busy, setBusy] = useState(false)
  const botHome = useBotsStore((s) => s.homes[bot.id] ?? null) ?? botHost(bot.id)
  const askHostId = ask.ssh
    ? undefined
    : ask.hostId !== undefined
      ? ask.hostId
      : targetEntry?.hostId
  const hostName = useResolvedHostLabel(askHostId, ask.hostName, botHome)
  const chat = botChats(bot).find((item) => item.sessionId === ask.sessionId)
  const name = ask.ssh?.alias ?? ask.projectName ?? hostName
  const minutesLeft = Math.max(0, Math.ceil((ask.expiresAt - now) / 60_000))

  const openSource = () => {
    if (chat) showChat(bot.id, chat.id)
    else if (request?.sessionId) {
      openSession(request.sessionId, onHost(request.targetHostId, request.projectPath))
    }
  }

  const canAnswerSsh = Boolean(ask.ssh)
  const requestedPath = targetEntry?.requestedProjectPath ?? null
  const canAnswerTarget = !ask.ssh && Boolean(requestedPath)

  const answerSsh = async (decision: BotSshAccessDecision) => {
    if (busy || !ask.ssh) return
    setBusy(true)
    try {
      await host('sessions.answerBotSshAccess', {
        sessionId: ask.sessionId,
        entryId: ask.entryId,
        decision,
        ...(decision === 'decline' ? {} : { level: ask.ssh.level }),
      })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }

  const answerTarget = async (
    decision: BotTargetAccessDecision,
    options?: { registerProject?: boolean; unregisterProject?: boolean },
  ) => {
    if (busy) return
    const registerProject = options?.registerProject === true
    const unregisterProject = options?.unregisterProject === true
    setBusy(true)
    try {
      await host('sessions.answerBotTargetAccess', {
        sessionId: ask.sessionId,
        entryId: ask.entryId,
        decision,
        ...(decision === 'decline' || !requestedPath
          ? {}
          : {
              projectMode: 'selected_projects' as const,
              projectPaths: [requestedPath],
              ...(unregisterProject ? { unregisterProject: true } : { level: ask.level }),
              ...(registerProject ? { registerProject: true } : {}),
            }),
      })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }

  const isFolderMigration =
    !ask.ssh &&
    !ask.registerProjectOnly &&
    !ask.unregisterProjectOnly &&
    Boolean(ask.existingFolderGrantLevel)
  const what =
    ask.projectName === null
      ? t('targetAccess.askHost')
      : ask.level === 'read'
        ? t('targetAccess.askRead')
        : t('targetAccess.askWrite')
  const title = request?.title
    ? request.title
    : ask.ssh
      ? t(ask.ssh.level === 'exec' ? 'sshAccess.askRowExec' : 'sshAccess.askRowRead', { name })
      : ask.unregisterProjectOnly
        ? ask.projectName
          ? t('targetAccess.askRowUnregisterProject', { name })
          : t('targetAccess.askRowUnregisterProjects', {
              count: ask.unregisterProjectCount ?? 1,
            })
        : ask.registerProjectOnly
          ? t('targetAccess.askRowRegisterProject', { name })
          : isFolderMigration
            ? t('targetAccess.askRowMigrateProject', { name })
            : t('targetAccess.askRow', { what, name })
  const desc = ask.ssh
    ? t(ask.ssh.level === 'exec' ? 'profile.grantSshExec' : 'profile.grantSshRead', {
        name,
        bot: bot.name,
      })
    : ask.unregisterProjectOnly
      ? ask.projectName
        ? t('profile.grantUnregisterProject', { name, bot: bot.name })
        : t('profile.grantUnregisterProjects', {
            count: ask.unregisterProjectCount ?? 1,
            bot: bot.name,
          })
      : ask.registerProjectOnly
        ? t('profile.grantRegisterProject', { name, bot: bot.name })
        : isFolderMigration && ask.existingFolderGrantLevel
          ? t('profile.grantMigrateProject', {
              name,
              bot: bot.name,
              level: t(`grants.levels.${ask.existingFolderGrantLevel}`),
            })
          : ask.projectName
            ? t(ask.level === 'read' ? 'profile.grantRead' : 'profile.grantWrite', {
                name: ask.projectName,
                bot: bot.name,
              })
            : t('profile.grantHost', { name: hostName, bot: bot.name })

  const tile = request ? (
    <AgentMark
      agent={request.agentId}
      size={16}
      hostId={hostOfPath(onHost(request.targetHostId, request.projectPath))}
    />
  ) : (
    <Glyph icon={ask.ssh ? ServerStack01Icon : Shield01Icon} size={16} />
  )

  return (
    <div
      role="button"
      tabIndex={0}
      className="kbp-ask kbp-ask--clickable"
      onClick={(event) => {
        if (isInteractiveRowTarget(event.target)) return
        openSource()
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          openSource()
        }
      }}
    >
      <span className="kbp-it__tile">{tile}</span>
      <div className="kbp-it__main">
        <span className="kbp-it__t" title={title}>
          {title}
        </span>
        <span className="kbp-it__d">{desc}</span>
        <span className="kbp-it__m">
          <NeedsYouBadge>{t('needsYou.kinds.grant')}</NeedsYouBadge>
          {minutesLeft > 0 && <span>{t('profile.expiresIn', { count: minutesLeft })}</span>}
        </span>
        <div className="kbp-ask__acts">
          {canAnswerSsh ? (
            <>
              <Button
                type="button"
                size="xs"
                disabled={busy}
                onClick={() => void answerSsh('allow_once')}
              >
                {t('profile.allowOnce')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={busy}
                onClick={() => void answerSsh('allow_permanent')}
              >
                {t('profile.alwaysAllow')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={busy}
                onClick={() => void answerSsh('decline')}
              >
                {t('targetAccess.decline')}
              </Button>
            </>
          ) : canAnswerTarget && ask.unregisterProjectOnly ? (
            <>
              <Button
                type="button"
                size="xs"
                disabled={busy}
                onClick={() => void answerTarget('allow_permanent', { unregisterProject: true })}
              >
                {t('targetAccess.removeFromSidebar')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={busy}
                onClick={() => void answerTarget('decline')}
              >
                {t('targetAccess.decline')}
              </Button>
            </>
          ) : canAnswerTarget && ask.registerProjectOnly ? (
            <>
              <Button
                type="button"
                size="xs"
                disabled={busy}
                onClick={() => void answerTarget('allow_permanent', { registerProject: true })}
              >
                {t('targetAccess.addAsProjectAndAllow')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={busy}
                onClick={() => void answerTarget('decline')}
              >
                {t('targetAccess.decline')}
              </Button>
            </>
          ) : canAnswerTarget && isFolderMigration ? (
            <>
              <Button
                type="button"
                size="xs"
                disabled={busy}
                onClick={() => void answerTarget('allow_permanent')}
              >
                {t('targetAccess.migrateToProject')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={busy}
                onClick={() => void answerTarget('allow_once')}
              >
                {t('profile.allowOnce')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={busy}
                onClick={() => void answerTarget('decline')}
              >
                {t('targetAccess.decline')}
              </Button>
            </>
          ) : canAnswerTarget ? (
            <>
              <Button
                type="button"
                size="xs"
                disabled={busy}
                onClick={() => void answerTarget('allow_once')}
              >
                {t('profile.allowOnce')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={busy}
                onClick={() => void answerTarget('allow_permanent')}
              >
                {t('profile.alwaysAllow')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={busy}
                onClick={() => void answerTarget('decline')}
              >
                {t('targetAccess.decline')}
              </Button>
            </>
          ) : (
            <>
              <Button type="button" size="xs" disabled={busy} onClick={openSource}>
                {t('tasks.handleInChat')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={busy}
                onClick={() => void answerTarget('decline')}
              >
                {t('targetAccess.decline')}
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

/** A message or webhook call that came while the Bot was paused. */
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
      <ItemRow
        tile={<Glyph icon={WebhookIcon} size={15} />}
        title={t('tasks.pausedWebhook', { name: call.title })}
        desc={t('tasks.pausedReturned', { reply })}
        meta={
          <>
            <span>{call.title}</span>
            <Sep />
            <span>{time}</span>
          </>
        }
      />
    )
  }
  const where = call.chatTitle ?? t('tasks.pausedDirect')
  return (
    <ItemRow
      tile={<ChannelMark channel={channel} size={15} />}
      title={call.text ? `${where}${t('tasks.pausedSep')}${call.text}` : where}
      desc={t('tasks.pausedReplied', { reply })}
      meta={
        <>
          <span>{[channelName, call.chatTitle].filter(Boolean).join(' · ')}</span>
          <Sep />
          <span>{time}</span>
        </>
      }
    />
  )
}
