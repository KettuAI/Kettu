import { useState, type ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  AlertCircleIcon,
  ArrowRight01Icon,
  ArrowTurnBackwardIcon,
  ArrowUpRight01Icon,
  CancelCircleIcon,
  CheckmarkCircle02Icon,
  HelpCircleIcon,
  RefreshIcon,
  SquareLock02Icon,
  StopCircleIcon,
  Task01Icon,
  Undo02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { botRequestChatSession, type BotAvatar as BotAvatarSpec } from '@shared/bots'
import type {
  FromBot,
  FromKettuEvent,
  FromSession,
  FromSessionEnded,
  KettuDividerEvent,
  StopReason,
  UserContent,
} from '@shared/thread'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@renderer/components/ui/collapsible'
import { Marker, MarkerContent, MarkerIcon } from '@renderer/components/ui/marker'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { BrandIcon } from '@renderer/components/brand'
import { rawBotId } from '@renderer/lib/host'
import { useClock } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { openBotChat } from '@renderer/features/bots/open-bot-chat'
import { useBotChatOfSession, useBotWorkRequest } from '@renderer/stores/bot-pages'
import { useBotsStore } from '@renderer/stores/bots'
import { useResolvedHostLabel } from '@renderer/stores/hosts'
import { hostOfSession, sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { openSession } from '@renderer/stores/view'
import { PANEL } from './helpers'
import { FromPluginCard } from './plugin-marks'
import { FromRoutineCard } from './routine-origin'
import { openSessionReport, sessionReportDisplay, useSender } from './session-report'
import { TurnEndTag } from './turn-end-tag'
import './bot-cards.css'

const dayStart = (now: number): number => new Date(now).setHours(0, 0, 0, 0)

/**
 * A message another session's agent sent: a right-aligned quoted card on the input side of the
 * thread, distinguished from the user's own bubble by its sender header. Its title opens the sender.
 */
export function FromSessionCard({
  from,
  sessionId,
  children,
}: {
  from: FromSession
  sessionId?: string
  children: ReactNode
}) {
  useTranslation('session')
  const sender = useSender(from.sessionId)
  if (from.bot) {
    return (
      <FromBotCard from={from} bot={from.bot} sessionId={sessionId}>
        {children}
      </FromBotCard>
    )
  }
  if (from.routine) return <FromRoutineCard routine={from.routine}>{children}</FromRoutineCard>
  if (from.plugin !== undefined && sessionId !== undefined) {
    return (
      <FromPluginCard pluginId={from.plugin} title={from.title} sessionId={sessionId}>
        {children}
      </FromPluginCard>
    )
  }
  const title = sender?.title ?? from.title
  const displayTitle = from.hostName ? `${from.hostName} · ${title}` : title
  return (
    <figure className="ks-from">
      <figcaption className="ks-from__head">
        {sender && <AgentMark agent={sender.agentId} size={14} hostId={hostOfSession(sender)} />}
        {sender ? (
          <button
            type="button"
            className="min-w-0 truncate rounded-sm outline-none hover:text-foreground hover:underline focus-visible:text-foreground focus-visible:underline"
            onClick={() => openSession(sender.id, sender.projectPath)}
          >
            {displayTitle}
          </button>
        ) : (
          <span className="min-w-0 truncate">{displayTitle}</span>
        )}
        <HugeiconsIcon
          icon={ArrowTurnBackwardIcon}
          strokeWidth={1.9}
          aria-hidden
          className="size-3 shrink-0"
        />
      </figcaption>
      {children}
    </figure>
  )
}

/**
 * A message a Bot wrote into a work session or one of the user's own sessions: the same quoted
 * card, headed by the Bot's avatar, optional origin host, Bot name, and originating chat title.
 * Clicking opens that Bot directly on the originating chat (or falls back to the sender session).
 */
export function FromBotCard({
  bot,
  from,
  sessionId,
  children,
}: {
  bot: FromBot
  from?: FromSession
  sessionId?: string
  children: ReactNode
}) {
  const workSession = useSessionsStore(
    useShallow((s) => {
      if (!sessionId) return null
      const summary = s.byId[sessionId]
      if (summary?.origin !== 'bot_work' || !summary.bot) return null
      return { id: summary.id, bot: summary.bot }
    }),
  )
  const fallbackWorkBotId =
    workSession && rawBotId(workSession.bot.botId) === rawBotId(bot.id)
      ? workSession.bot.botId
      : null
  const { botId: resolvedBotId, known } = useBotsStore(
    useShallow((s) => {
      const direct = s.byId[bot.id]
      if (direct) return { botId: direct.id, known: direct }
      if (fallbackWorkBotId) {
        const viaSummary = s.byId[fallbackWorkBotId]
        if (viaSummary) return { botId: viaSummary.id, known: viaSummary }
      }
      return { botId: fallbackWorkBotId ?? bot.id, known: undefined }
    }),
  )
  const explicitChatSessionId = from?.sessionId?.trim() || null
  const request = useBotWorkRequest(explicitChatSessionId ? null : workSession)
  const inferredChatSessionId = known && request ? botRequestChatSession(known, request) : null
  const chatSessionId = explicitChatSessionId ?? inferredChatSessionId ?? null
  const sender = useSender(chatSessionId ?? '')
  const senderRawTitle = useSessionsStore((s) => {
    if (!chatSessionId) return null
    const summary = s.byId[chatSessionId]
    if (!summary) return null
    if (
      !summary.title?.trim() &&
      !(summary.task && (summary.task.stepPrefix || summary.task.stepId))
    ) {
      return null
    }
    return sessionTitle(summary).trim() || null
  })
  const remoteHostId =
    typeof from?.hostId === 'string' && from.hostId.length > 0 ? from.hostId : undefined
  const explicitHostName = from?.hostName?.trim() || undefined
  const resolvedHostLabel = useResolvedHostLabel(remoteHostId, explicitHostName)
  const hostLabel = explicitHostName || remoteHostId ? resolvedHostLabel || null : null

  const name = known?.name ?? bot.name
  const avatar: BotAvatarSpec = known?.avatar ??
    bot.avatar ?? { kind: 'monogram', text: [...(name.trim() || 'B')][0]!, palette: 'slate' }
  const chat = useBotChatOfSession(known, chatSessionId)
  const rawChatTitle = chat
    ? chat.title?.trim() || senderRawTitle || from?.title?.trim() || null
    : senderRawTitle || from?.title?.trim() || null
  const trimmedName = name.trim()
  const chatTitle =
    rawChatTitle && rawChatTitle.toLowerCase() !== trimmedName.toLowerCase() ? rawChatTitle : null
  const fullLabel = [hostLabel, name, chatTitle].filter(Boolean).join(' · ')

  const onClick = known
    ? () => openBotChat(resolvedBotId, chatSessionId)
    : sender
      ? () => openSession(sender.id, sender.projectPath)
      : null

  const labelContent = (
    <>
      {hostLabel && (
        <>
          <span
            className={cn(
              'max-w-[35%] shrink-0 truncate',
              onClick && 'group-hover/from-bot:underline group-focus-visible/from-bot:underline',
            )}
          >
            {hostLabel}
          </span>
          <span aria-hidden className="shrink-0">
            ·
          </span>
        </>
      )}
      <span
        className={cn(
          'truncate',
          chatTitle ? 'max-w-[55%] shrink-0' : 'min-w-0',
          onClick && 'group-hover/from-bot:underline group-focus-visible/from-bot:underline',
        )}
      >
        {name}
      </span>
      {chatTitle && (
        <>
          <span aria-hidden className="shrink-0">
            ·
          </span>
          <span
            className={cn(
              'min-w-0 truncate font-normal',
              onClick && 'group-hover/from-bot:underline group-focus-visible/from-bot:underline',
            )}
          >
            {chatTitle}
          </span>
        </>
      )}
    </>
  )

  return (
    <figure className="ks-from">
      <figcaption className="ks-from__head">
        <BotAvatar avatar={avatar} name={name} botId={resolvedBotId} size={14} />
        {onClick ? (
          <button
            type="button"
            className="group/from-bot inline-flex min-w-0 items-center gap-1 rounded-sm text-left outline-none hover:text-foreground focus-visible:text-foreground"
            aria-label={fullLabel}
            title={fullLabel}
            onClick={onClick}
          >
            {labelContent}
          </button>
        ) : (
          <span
            className="inline-flex min-w-0 items-center gap-1"
            aria-label={fullLabel}
            title={fullLabel}
          >
            {labelContent}
          </span>
        )}
        <HugeiconsIcon
          icon={ArrowTurnBackwardIcon}
          strokeWidth={1.9}
          aria-hidden
          className="size-3 shrink-0"
        />
      </figcaption>
      {children}
    </figure>
  )
}

/**
 * A message Kettu itself wrote to the agent, such as a workflow step's prompt or reminder: the same
 * right-aligned quoted card on the input side, headed by Kettu's own mark.
 */
export function KettuCard({ children }: { children: ReactNode }) {
  const { t } = useTranslation('session')
  return (
    <figure className="ks-from">
      <figcaption className="ks-from__head">
        <BrandIcon size={14} />
        <span className="min-w-0 truncate">{t('userEntry.kettu')}</span>
      </figcaption>
      {children}
    </figure>
  )
}

/**
 * Full-width divider for Kettu's resume and retry prompts: shares the compaction divider's fading
 * rules, pill trigger, and expandable card holding the exact prompt text sent to the agent.
 */
export function KettuResumeDivider({
  event,
  content,
  className,
}: {
  event: KettuDividerEvent
  content: readonly UserContent[]
  className?: string
}) {
  const { t } = useTranslation('session')
  const [open, setOpen] = useState(false)
  const promptText = content
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('\n\n')
    .trim()
  const expandable = promptText.length > 0
  const label =
    event.kind === 'file_access_reopened'
      ? t('kettuEvent.fileAccessReopened')
      : event.kind === 'file_access_allowed'
        ? t('kettuEvent.fileAccessAllowed', { label: event.label })
        : (() => {
            const prefix =
              event.kind === 'retried'
                ? t('kettuEvent.resumeDivider.prefix.retry')
                : event.reason === 'update'
                  ? event.version
                    ? t('kettuEvent.resumeDivider.prefix.update', { version: event.version })
                    : t('kettuEvent.resumeDivider.prefix.updateBare')
                  : event.reason === 'crash'
                    ? t('kettuEvent.resumeDivider.prefix.crash')
                    : t('kettuEvent.resumeDivider.prefix.restart')
            const suffix =
              event.kind === 'retried' || event.waiting === undefined
                ? t('kettuEvent.resumeDivider.suffix.default')
                : event.waiting === 'background'
                  ? t('kettuEvent.resumeDivider.suffix.background')
                  : t('kettuEvent.resumeDivider.suffix.user')
            return t('kettuEvent.resumeDivider.label', { prefix, suffix })
          })()

  return (
    <Collapsible open={expandable && open} onOpenChange={setOpen} className={className}>
      <Marker variant="separator" className="text-xs">
        <CollapsibleTrigger
          disabled={!expandable}
          className="group/compaction inline-flex h-7 min-w-0 flex-initial items-center gap-1.5 rounded-full px-2.5 outline-none transition-colors duration-(--duration-fast) disabled:cursor-default enabled:pr-2 enabled:hover:bg-hover enabled:hover:text-foreground enabled:focus-visible:bg-hover enabled:focus-visible:text-foreground"
        >
          <MarkerIcon className="grid size-3.5 place-items-center">
            <BrandIcon size={14} />
          </MarkerIcon>
          <MarkerContent className="truncate">{label}</MarkerContent>
          {expandable && (
            <HugeiconsIcon
              icon={ArrowRight01Icon}
              strokeWidth={1.9}
              aria-hidden
              className="size-3 shrink-0 transition-transform duration-(--duration-fast) group-data-panel-open/compaction:rotate-90"
            />
          )}
        </CollapsibleTrigger>
      </Marker>
      {expandable && (
        <CollapsibleContent className={PANEL} keepMounted={false}>
          <div
            className="ks-compaction-summary mx-px mt-1.5 mb-px rounded-xl bg-card px-3.5 py-2.5 text-muted-foreground shadow-card"
            data-selectable=""
          >
            <div className="mb-1 text-[calc(10px*var(--ui-scale))] leading-4 font-medium tracking-[0.5px] uppercase">
              {t('kettuEvent.resumeDivider.sentToAgent')}
            </div>
            <div className="markdown-muted whitespace-pre-wrap">{promptText}</div>
          </div>
        </CollapsibleContent>
      )}
    </Collapsible>
  )
}

/**
 * Something Kettu told the agent that nobody said, such as a work session's request waking the chat
 * that handed the work out, or the prompt that resumes cut-off work: a muted event line drawn from
 * the event's fields, while the agent still gets the full text.
 */
export function KettuEventLine({
  from,
  event,
  className,
}: {
  from: FromSession
  event: Exclude<FromKettuEvent, KettuDividerEvent>
  className?: string
}) {
  const { t } = useTranslation('session')
  const sender = useSender(
    event.kind === 'work_asks' || event.kind === 'work_stall' ? from.sessionId : '',
  )
  if (event.kind === 'resumed') {
    return (
      <div className={cn('ks-botevent', className)} data-selectable="">
        <HugeiconsIcon icon={RefreshIcon} strokeWidth={1.9} aria-hidden className="size-3.5" />
        <span className="min-w-0 truncate">{t(`kettuEvent.resumed.${event.reason}`)}</span>
      </div>
    )
  }
  if (event.kind === 'decision_answer') {
    const icon =
      event.answer === 'pick'
        ? CheckmarkCircle02Icon
        : event.answer === 'revise'
          ? RefreshIcon
          : CancelCircleIcon
    const text =
      event.answer === 'pick'
        ? event.note
          ? t('kettuEvent.decisionAnswer.pickWithNote', {
              label: event.optionLabel ?? event.optionId ?? '',
              note: event.note,
            })
          : t('kettuEvent.decisionAnswer.pick', {
              label: event.optionLabel ?? event.optionId ?? '',
            })
        : event.answer === 'revise'
          ? event.note
            ? t('kettuEvent.decisionAnswer.revise', { note: event.note })
            : t('kettuEvent.decisionAnswer.reviseBare')
          : event.note
            ? t('kettuEvent.decisionAnswer.noneWithNote', { note: event.note })
            : t('kettuEvent.decisionAnswer.none')
    return (
      <div className={cn('ks-botevent', className)} data-selectable="">
        <HugeiconsIcon icon={icon} strokeWidth={1.9} aria-hidden className="size-3.5" />
        <span className="min-w-0 truncate" title={text}>
          {text}
        </span>
      </div>
    )
  }
  if (event.kind === 'decision_undo') {
    return (
      <div className={cn('ks-botevent', className)} data-selectable="">
        <HugeiconsIcon icon={Undo02Icon} strokeWidth={1.9} aria-hidden className="size-3.5" />
        <span className="min-w-0 truncate">{t('kettuEvent.decisionUndo')}</span>
      </div>
    )
  }
  if (event.kind === 'inbox_answer') {
    const text = event.label
      ? event.note
        ? t('kettuEvent.inboxAnswer.withLabelAndNote', { label: event.label, note: event.note })
        : t('kettuEvent.inboxAnswer.withLabel', { label: event.label })
      : event.note
        ? t('kettuEvent.inboxAnswer.withNote', { note: event.note })
        : t('kettuEvent.inboxAnswer.bare')
    return (
      <div className={cn('ks-botevent', className)} data-selectable="">
        <HugeiconsIcon
          icon={CheckmarkCircle02Icon}
          strokeWidth={1.9}
          aria-hidden
          className="size-3.5"
        />
        <span className="min-w-0 truncate" title={text}>
          {text}
        </span>
      </div>
    )
  }
  const title = sender?.title ?? from.title
  const displayTitle = from.hostName ? `${from.hostName} · ${title}` : title
  const label = event.kind === 'work_asks' ? event.label : ''
  const icon =
    event.kind === 'work_stall'
      ? AlertCircleIcon
      : event.ask === 'plan'
        ? Task01Icon
        : event.ask === 'question' || event.ask === 'elicitation'
          ? HelpCircleIcon
          : SquareLock02Icon
  const sentence =
    event.kind === 'work_stall'
      ? t('kettuEvent.workStall', { count: event.minutes })
      : event.ask === 'plan'
        ? t('kettuEvent.workAsks.plan')
        : event.label
          ? t(`kettuEvent.workAsks.${event.ask}`, { label: event.label })
          : t(`kettuEvent.workAsks.${event.ask}Bare`)
  return (
    <div className={cn('ks-botevent', className)} data-selectable="">
      <HugeiconsIcon icon={icon} strokeWidth={1.9} aria-hidden className="size-3.5" />
      {sender ? (
        <button
          type="button"
          className="inline-flex max-w-[60%] shrink-0 items-center gap-1.5 rounded-sm font-medium text-secondary outline-none hover:underline focus-visible:underline"
          title={t('kettuEvent.workAsks.open', { title: displayTitle })}
          onClick={() => openSession(sender.id, sender.projectPath)}
        >
          <AgentMark agent={sender.agentId} size={13} hostId={hostOfSession(sender)} />
          <span className="min-w-0 truncate">{displayTitle}</span>
        </button>
      ) : (
        <b className="max-w-[60%] shrink-0 truncate">{displayTitle}</b>
      )}
      <span className="min-w-0 truncate" title={label || undefined}>
        {sentence}
      </span>
    </div>
  )
}

/**
 * Kettu's report that a turn the session asked for ended: an event line like the thread's other
 * ones, since it is not something anyone said. It is drawn from the report's fields, never from
 * the sentence the agent was sent.
 */
export function ReportLine({
  from,
  ended,
  end,
  className,
}: {
  from: FromSession
  ended: FromSessionEnded
  /** How the turn the report started ended, when it got no reply. */
  end?: { stopReason: StopReason; durationMs: number }
  className?: string
}) {
  useTranslation('session')
  const sender = useSender(from.sessionId)
  const today = useClock(dayStart)
  const title = sender?.title ?? from.title
  const displayTitle = from.hostName ? `${from.hostName} · ${title}` : title
  const display = sessionReportDisplay(ended, displayTitle, today)
  const done = ended.stopReason === 'end_turn'
  const stopped = ended.stopReason === 'cancelled'
  return (
    <div className={cn('flex flex-col', className)} data-selectable="">
      <div className="flex min-h-6 min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-ui text-muted-foreground">
        <HugeiconsIcon
          icon={done ? CheckmarkCircle02Icon : stopped ? StopCircleIcon : AlertCircleIcon}
          strokeWidth={1.9}
          aria-hidden
          className={cn(
            'size-3.5 shrink-0',
            done && 'text-success',
            !done && !stopped && 'text-danger',
          )}
        />
        <span className="min-w-0" title={display.retryTime?.title}>
          {display.sentence}
        </span>
        {sender ? (
          <button
            type="button"
            className="flex min-w-0 items-center gap-1.5 rounded-sm font-medium text-foreground outline-none hover:underline focus-visible:underline"
            aria-label={display.openLabel}
            title={display.openLabel}
            onClick={() => openSessionReport(sender, ended)}
          >
            <AgentMark agent={sender.agentId} size={13} hostId={hostOfSession(sender)} />
            <span className="truncate">{displayTitle}</span>
            {display.roundLabel && (
              <span className="shrink-0 font-normal text-muted-foreground tabular-nums">
                · {display.roundLabel}
              </span>
            )}
            <HugeiconsIcon
              icon={ArrowUpRight01Icon}
              strokeWidth={1.9}
              aria-hidden
              className="size-3 shrink-0 text-muted-foreground"
            />
          </button>
        ) : displayTitle ? (
          <span className="flex min-w-0 items-center gap-1">
            <span className="truncate font-medium">{displayTitle}</span>
            {display.roundLabel && (
              <span className="shrink-0 text-muted-foreground tabular-nums">
                · {display.roundLabel}
              </span>
            )}
          </span>
        ) : null}
        {display.time && (
          <time
            dateTime={display.time.iso}
            title={display.time.title}
            className="shrink-0 text-xs text-muted-foreground tabular-nums"
          >
            {display.time.label}
          </time>
        )}
      </div>
      {end && <TurnEndTag stopReason={end.stopReason} durationMs={end.durationMs} />}
    </div>
  )
}
