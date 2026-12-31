import { memo, useLayoutEffect, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  Alert02Icon,
  AlertCircleIcon,
  ArrowRight01Icon,
  ArrowTurnBackwardIcon,
  ArrowUp02Icon,
  Calendar03Icon,
  GitBranchIcon,
  GitCommitIcon,
  GitPullRequestIcon,
  InformationCircleIcon,
  Layers01Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import type { RoutineRef } from '@shared/routines'
import { parseGenUiActionNotice } from '@shared/genui'
import { splitLeadingThinking } from '@shared/leading-thinking'
import { parseReplyRunNotice } from '@shared/terminal-agent'
import {
  entryTextLineage,
  isKettuDividerEvent,
  kettuEventFrom,
  parseAgyInlineWarning,
  sessionReportFrom,
  turnFailedNoticeState,
} from '@shared/thread'
import { Alert, AlertDescription, AlertTitle } from '@renderer/components/ui/alert'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@renderer/components/ui/collapsible'
import { Marker, MarkerContent, MarkerIcon } from '@renderer/components/ui/marker'
import { Spinner } from '@renderer/components/ui/spinner'
import { AIAnswer, type AnswerSource } from '@renderer/components/affect/ai-answer'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { copyOrTell } from '@renderer/lib/clipboard'
import { dayTime } from '@renderer/features/routines/model'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { press } from '@renderer/features/theme-components/press'
import { Themed } from '@renderer/features/theme-components/themed'
import { PANEL } from './helpers'
import { cn } from '@renderer/lib/utils'
import { SideRead } from '@renderer/features/side-window/side-lazy'
import { useBotWorkReadOnly } from '@renderer/stores/bots'
import { useFindRevealNonce } from '@renderer/stores/find'
import { useRoutinesStore } from '@renderer/stores/routines'
import { hostOfSession, sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { useThreadsStore } from '@renderer/stores/threads'
import { ConfirmedLink } from '../link-confirm'
import { Markdown } from '../markdown'
import { ReplyContext } from '../markdown/live'
import { CarriedImage } from '../media/carried-image'
import { CarriedMedia } from '../media/carried-media'
import { EntryIdContext, SessionIdContext } from '../media/grants'
import { TurnDots } from '../turn-dots'
import { replicaWritingId } from '../turn-phase'
import { useEntry, useEntryAnimation } from '../use-thread'
import { ConfigWarningEntry } from './config-warning'
import { CutTurnEnd } from './cut-turn'
import {
  FailedTurnActions,
  LimitContinueLine,
  ProtocolConversionFailedActions,
  RecoveredTurnFailedNotice,
} from './failed-turn'
import { ExternalAnswerThere, ExternalProactive, ExternalSaid } from './external-marks'
import { OutOfCreditEnd } from './out-of-credit'
import { UpdateResumeBlockedNotice } from './update-resume-notice'
import { WorkflowApprovedNotice } from './workflow-approved-notice'
import { splitLinks } from './text-links'
import { AttachedNote } from './attached-note'
import { RewrittenNote } from './plugin-marks'
import { ChannelSource } from './channel-source'
import { CommentBatchCard } from './comment-batch-card'
import { UserActions } from './message-actions'
import { QuickReplyNote } from './quick-reply-note'
import { ReplyRunChip } from './reply-run-chip'
import { GenUiActionRow } from '../genui/genui-action-row'
import { SentCommandNote } from './sent-command'
import { HandoffResultCard } from './handoff-cards'
import {
  FromBotCard,
  FromSessionCard,
  KettuCard,
  KettuEventLine,
  KettuResumeDivider,
  ReportLine,
} from './session-origin'
import { ThemedReply } from './themed-reply'
import { ThemedUser } from './themed-user'
import { turnEndTagText } from './turn-end'
import { TurnEndTag } from './turn-end-tag'
import { ThoughtSummaryView } from './thought-translation'
import { RefChip, SentAttachments, UserContentView } from './user-content'
import { restoreBrowserRegionNotes } from '@shared/attachments'

export interface EntryProps {
  sessionId: string
  entryId: string
}

export const UserEntry = memo(function UserEntry({
  sessionId,
  entryId,
  endId,
}: EntryProps & { endId?: string }) {
  const themed = useThemeComponent('thread.user')
  const entry = useEntry(sessionId, entryId, 'user')
  const end = useEntry(sessionId, endId ?? '', 'turn_end')
  const animation = useEntryAnimation(sessionId, entryId)
  const routine = useSessionsStore(
    useShallow((s) => {
      const ref = s.byId[sessionId]?.routine
      return ref
        ? {
            routineId: ref.routineId,
            runId: ref.runId,
            trigger: ref.trigger,
            scheduledFor: ref.scheduledFor,
          }
        : null
    }),
  )
  const botWorkSummary = useSessionsStore(
    useShallow((s) => {
      const summary = s.byId[sessionId]
      if (summary?.origin !== 'bot_work' || !summary.bot) return null
      return { origin: summary.origin, bot: summary.bot }
    }),
  )
  const botWorkReadOnly = useBotWorkReadOnly(botWorkSummary)
  // The prompt of a routine's run is the thread's very first entry, once its first page is here.
  const first = useThreadsStore((s) => {
    const replica = s.replicas[sessionId]
    return !!replica && replica.older === null && replica.state?.order[0] === entryId
  })
  const userRootRef = useRef<HTMLDivElement>(null)
  const content = restoreBrowserRegionNotes(entry?.content ?? [])
  const attachments = content.flatMap((c) =>
    c.type === 'ref' && c.ref.kind === 'attachment' ? [c.ref.attachment] : [],
  )
  const rest = content.filter((c) => c.type !== 'ref' || c.ref.kind !== 'attachment')
  const userSurface: 'primary' | 'attachments' | 'none' =
    rest.length > 0 ? 'primary' : attachments.length > 0 ? 'attachments' : 'none'
  useLayoutEffect(() => {
    const slot = userRootRef.current?.closest('[data-message-id]')
    if (!slot) return
    if (userSurface !== 'none') {
      slot.setAttribute('data-user-found-surface', '')
      return () => {
        slot.removeAttribute('data-user-found-surface')
      }
    }
    slot.removeAttribute('data-user-found-surface')
    return undefined
  }, [userSurface])
  if (!entry) return null
  const only = rest.length === 1 ? rest[0] : undefined
  const command = rest.flatMap((c) => (c.type === 'text' && c.command ? [c.command] : []))[0]
  const runNotice = only?.type === 'text' ? parseReplyRunNotice(only.text) : null
  const genuiNotice = !runNotice && only?.type === 'text' ? parseGenUiActionNotice(only.text) : null
  // Kettu's report of a turn another session ended is an event, not a message.
  const report = sessionReportFrom(entry)
  if (report?.handoff) {
    return (
      <div className={cn('flex flex-col', animation)}>
        <HandoffResultCard sessionId={sessionId} handoff={report.handoff} at={entry.at} />
        {end && <TurnEndTag stopReason={end.stopReason} durationMs={end.durationMs} />}
      </div>
    )
  }
  if (report) {
    return <ReportLine from={report} ended={report.ended} end={end} className={animation} />
  }
  // Kettu's own nudge to the agent, such as a work session's request, resume, or retry, is an event.
  const event = kettuEventFrom(entry)
  if (entry.from && event) {
    return (
      <div className={cn('flex flex-col', animation)}>
        {isKettuDividerEvent(event) ? (
          <KettuResumeDivider event={event} content={entry.content} />
        ) : (
          <KettuEventLine from={entry.from} event={event} />
        )}
        {end && <TurnEndTag stopReason={end.stopReason} durationMs={end.durationMs} />}
      </div>
    )
  }
  // Persisted Bot work prompts created before `from` was stamped still belong to the Bot, not the
  // user. In collaborative (`visibility: 'project'`) work sessions, only the opening prompt falls
  // back to the Bot so user-authored follow-up messages keep regular user bubbles.
  const fallbackBot =
    !entry.from && !entry.kettu && botWorkSummary && (first || botWorkReadOnly)
      ? {
          id: botWorkSummary.bot.botId,
          name:
            botWorkSummary.bot.botName ?? botWorkSummary.bot.botHandle ?? botWorkSummary.bot.botId,
          level: 'commands' as const,
        }
      : null
  const externalInput = Boolean(entry.from || entry.kettu || fallbackBot)
  const channel = entry.channel ? (
    <ChannelSource sessionId={sessionId} channel={entry.channel} at={entry.at} />
  ) : (
    <ExternalSaid entry={entry} />
  )
  const sent = attachments.length > 0 && (
    <SentAttachments sessionId={sessionId} entryId={entryId} attachments={attachments} />
  )
  const words = entry.commentBatch ? (
    <CommentBatchCard sessionId={sessionId} batch={entry.commentBatch} />
  ) : runNotice ? (
    <ReplyRunChip terminalId={runNotice.terminalId} command={runNotice.command} />
  ) : (
    <UserContentView content={rest} sessionId={sessionId} entryId={entryId} />
  )
  // What comes in a card of its own instead of the bubble.
  const card =
    rest.length === 0 ? null : entry.from && !entry.from.job ? (
      // A prompt sent by another session's agent or Bot: right-aligned quoted card with sender header.
      <FromSessionCard from={entry.from} sessionId={sessionId}>
        <UserContentView content={rest} sessionId={sessionId} entryId={entryId} markdown />
      </FromSessionCard>
    ) : fallbackBot ? (
      <FromBotCard bot={fallbackBot} sessionId={sessionId}>
        <UserContentView content={rest} sessionId={sessionId} entryId={entryId} markdown />
      </FromBotCard>
    ) : entry.kettu ? (
      <KettuCard>
        <UserContentView content={rest} sessionId={sessionId} entryId={entryId} markdown />
      </KettuCard>
    ) : genuiNotice ? (
      <GenUiActionRow notice={genuiNotice} />
    ) : null
  const notes = (
    <>
      {command && !externalInput && <SentCommandNote command={command} />}
      {entry.rewritten && (
        <RewrittenNote
          sessionId={sessionId}
          entryId={entryId}
          rewritten={entry.rewritten}
          content={rest}
        />
      )}
      {entry.attached?.map((attached) => (
        <AttachedNote key={attached.pluginId} attached={attached} />
      ))}
      {first && routine && <RoutineSent routine={routine} />}
    </>
  )
  const actions = (
    <UserActions
      sessionId={sessionId}
      entryId={entryId}
      content={entry.content}
      at={entry.at}
      device={entry.device}
      steered={entry.steered}
      notice={runNotice !== null || genuiNotice !== null}
      end={end}
    />
  )
  const own = (
    <div
      ref={userRootRef}
      data-kettu-slot="message-user"
      data-user-surface={userSurface}
      className={cn('ks-user', animation)}
    >
      {entry.read && <SideRead read={entry.read} />}
      {channel}
      {sent && <div className="flex w-full justify-end pb-1">{sent}</div>}
      {/* A message of attachments alone has no bubble. */}
      {card ??
        (rest.length > 0 && (
          <div
            data-kettu-slot="message-user-bubble"
            className="ks-user__bubble"
            data-run-notice={runNotice ? '' : undefined}
          >
            {words}
          </div>
        ))}
      {notes}
      {actions}
      {entry.quickReply && (
        <QuickReplyNote sessionId={sessionId} entryId={entryId} quickReply={entry.quickReply} />
      )}
    </div>
  )
  if (!themed) return own
  return (
    <ThemedUser
      of={themed}
      sessionId={sessionId}
      entry={entry}
      end={end ? [end.stopReason, end.durationMs] : null}
      card={card !== null}
      message={card ?? (rest.length > 0 && words)}
      attachments={sent}
      notes={notes}
      channel={channel}
      actions={actions}
      animation={animation}
      fallback={own}
    />
  )
})

/** Under a routine's prompt: which routine sent it, and when it was due or that it ran by hand. */
function RoutineSent({ routine }: { routine: RoutineRef }) {
  const { t } = useTranslation('session')
  const name = useRoutinesStore((s) => s.byId[routine.routineId]?.name)
  if (!name) return null
  const when = routine.scheduledFor === null ? null : dayTime(routine.scheduledFor)
  const text =
    routine.trigger === 'manual' || when === null
      ? t('routine.sent', { name })
      : routine.trigger === 'catch-up'
        ? t('routine.catchUp', { name, when })
        : t('routine.due', { name, when })
  return (
    <span className="ks-user__note flex items-center gap-1">
      <HugeiconsIcon
        icon={Calendar03Icon}
        aria-hidden
        strokeWidth={1.9}
        className="size-3 shrink-0"
      />
      <span className="truncate">{text}</span>
    </span>
  )
}

const NO_SOURCES: AnswerSource[] = []

/**
 * An agent message, on affectUI's AI Answer: while it streams, the turn's dots and "Writing" hang
 * under its last line and fold away once it is written.
 */
export const AgentEntry = memo(function AgentEntry({ sessionId, entryId }: EntryProps) {
  const { t } = useTranslation('session')
  const themed = useThemeComponent('thread.reply')
  const entry = useEntry(sessionId, entryId, 'agent')
  const animation = useEntryAnimation(sessionId, entryId)
  const thoughtExpand = useSettingsStore((s) => s.settings.thread.thoughtExpand)
  const revealNonce = useFindRevealNonce(sessionId, entryId)
  const writing = useThreadsStore((s) => replicaWritingId(s.replicas[sessionId]) === entryId)
  // A reply shown already written never shows its label, so only one written while shown has the
  // dots, for the label to fade out when it is done.
  const [wrote, setWrote] = useState(writing)
  if (writing && !wrote) setWrote(true)
  if (!entry) return null
  // Legacy threads recorded before host-side interception kept agy's inline warnings as agent text.
  // Skip while streaming so growing cons-strings are not flattened on every chunk.
  const inlineWarning =
    !entry.streaming && entry.attachments.length === 0
      ? parseAgyInlineWarning(entry.markdown)
      : null
  if (inlineWarning) {
    return (
      <Alert variant="error" className={cn('ks-notice', animation)} data-entry-id={entryId}>
        <HugeiconsIcon icon={AlertCircleIcon} strokeWidth={1.9} aria-hidden />
        <AlertTitle data-selectable="" data-search-body="">
          {inlineWarning}
        </AlertTitle>
      </Alert>
    )
  }
  // Legacy threads recorded before host-side splitting may still store a leading
  // `<thinking>...</thinking>` block or placeholder in agent markdown. Apply the same rule at
  // display time without rewriting saved history.
  const leadingSplit = !entry.streaming ? splitLeadingThinking(entry.markdown) : null
  const leadingThought = leadingSplit?.thought ?? null
  const bodyMarkdown = leadingSplit ? leadingSplit.body : entry.markdown
  const hasBody = bodyMarkdown !== '' || entry.attachments.length > 0 || Boolean(entry.proactive)
  if (leadingThought === null && !hasBody) return null
  const thoughtView =
    leadingThought !== null ? (
      <ThoughtSummaryView
        sessionId={sessionId}
        entryId={entryId}
        markdown={leadingThought}
        streaming={false}
        textLineage={entryTextLineage(entry)}
        maxHeight={90}
        defaultOpen={thoughtExpand === 'expanded'}
        resetKey={thoughtExpand}
        forceOpenNonce={revealNonce}
        className={hasBody ? undefined : animation}
      />
    ) : null
  if (!hasBody) return thoughtView
  const writingLabel = t('thread.phase.writing', { count: 1 })
  const own = {
    'data-kettu-slot': 'message-agent',
    'data-selectable': '',
    'data-agent-message': '',
    'data-entry-id': entryId,
  }
  const answerContent = (
    <SessionIdContext value={sessionId}>
      <EntryIdContext value={entryId}>
        <ReplyContext value={sessionId}>
          <Markdown
            markdown={bodyMarkdown}
            streaming={entry.streaming}
            textLineage={entryTextLineage(entry)}
            bareJson
            windowed
          />
        </ReplyContext>
      </EntryIdContext>
    </SessionIdContext>
  )
  const message = (
    <>
      {entry.proactive && (
        <ExternalProactive sessionId={sessionId} entryId={entryId} at={entry.at} />
      )}
      {wrote || writing ? (
        <AIAnswer
          sources={NO_SOURCES}
          answer=""
          streaming={writing}
          glideHeight={false}
          // Written, the hidden dots stop instead of looping on.
          mark={wrote && <TurnDots phase="writing" still={!writing} />}
          // Keep the localized writing text while the label fades out so AIAnswer never flashes its
          // English "Answer" fallback, and leave settled replies loaded from history unlabeled.
          labels={{ writing: writingLabel, answer: wrote ? writingLabel : '' }}
        >
          {answerContent}
        </AIAnswer>
      ) : (
        // Settled replies loaded from history never show AIAnswer's writing label, footer actions,
        // or feedback reasons, so render the matching static shell directly without hidden nodes.
        <div className="ui-ansc" data-phase="done">
          <div className="ui-ansc__card">
            <div className="ui-ansc__body">
              <div className="ui-ansc__inner">
                <div className="ui-ansc__answer">{answerContent}</div>
              </div>
            </div>
          </div>
        </div>
      )}
      {entry.attachments.length > 0 && (
        <SessionIdContext value={sessionId}>
          <div className="mt-2 flex flex-wrap items-start gap-1.5">
            {entry.attachments.map((ref, i) =>
              ref.kind === 'image' ? (
                <CarriedImage
                  key={i}
                  sessionId={sessionId}
                  entryId={entryId}
                  index={i}
                  image={ref}
                  className="max-h-72 max-w-full rounded-lg shadow-card"
                />
              ) : ref.kind === 'audio' || ref.kind === 'video' ? (
                <CarriedMedia
                  key={i}
                  sessionId={sessionId}
                  entryId={entryId}
                  index={i}
                  carried={ref}
                />
              ) : ref.kind === 'plugin' ? null : (
                <RefChip key={i} contentRef={ref} />
              ),
            )}
          </div>
        </SessionIdContext>
      )}
    </>
  )
  const drawn = (
    <div {...own} className={cn('ks-answer min-w-0', animation)}>
      {message}
    </div>
  )
  const reply = themed ? (
    <ThemedReply
      of={themed}
      sessionId={sessionId}
      writing={writing}
      at={entry.at}
      message={<div className="k-block ks-answer min-w-0">{message}</div>}
      root={{ ...own, className: animation }}
      fallback={drawn}
    />
  ) : (
    drawn
  )
  if (!thoughtView) return reply
  return (
    <div className={cn('flex min-w-0 flex-col gap-2', animation)}>
      {thoughtView}
      {reply}
    </div>
  )
})

export const ThoughtEntry = memo(function ThoughtEntry({ sessionId, entryId }: EntryProps) {
  const entry = useEntry(sessionId, entryId, 'thought')
  const animation = useEntryAnimation(sessionId, entryId)
  const thoughtExpand = useSettingsStore((s) => s.settings.thread.thoughtExpand)
  const revealNonce = useFindRevealNonce(sessionId, entryId)
  if (!entry) return null
  return (
    <ThoughtSummaryView
      sessionId={sessionId}
      entryId={entryId}
      markdown={entry.markdown}
      streaming={entry.streaming}
      textLineage={entryTextLineage(entry)}
      maxHeight={90}
      defaultOpen={thoughtExpand === 'expanded'}
      resetKey={thoughtExpand}
      forceOpenNonce={revealNonce}
      className={animation}
    />
  )
})

/** In a subagent's thread: the parent's instructions, quoted and labelled with its title. */
export const SessionMessageEntry = memo(function SessionMessageEntry({
  sessionId,
  entryId,
}: EntryProps) {
  const { t } = useTranslation('session')
  const entry = useEntry(sessionId, entryId, 'session_message')
  const sender = useSessionsStore(
    useShallow((s) => {
      const summary = entry?.senderId ? s.byId[entry.senderId] : undefined
      return summary
        ? {
            agentId: summary.agentId,
            projectPath: summary.projectPath,
            title: summary.title,
          }
        : null
    }),
  )
  const animation = useEntryAnimation(sessionId, entryId)
  if (!entry) return null
  return (
    <figure
      className={cn(
        'flex min-w-0 flex-col gap-1 rounded-xl bg-subtle px-3.5 py-2.5 text-ui text-secondary [--agent-dot-ring:var(--bg-subtle)]',
        animation,
      )}
    >
      <figcaption className="flex items-center gap-1.5 text-xs font-medium text-tertiary">
        {sender ? (
          <AgentMark agent={sender.agentId} size={14} hostId={hostOfSession(sender)} />
        ) : (
          <HugeiconsIcon
            icon={ArrowTurnBackwardIcon}
            strokeWidth={1.9}
            aria-hidden
            className="size-3 shrink-0"
          />
        )}
        <span className="min-w-0 truncate">
          {sender
            ? t('sessionMessage.from', { title: sessionTitle(sender) })
            : t('sessionMessage.fromParent')}
        </span>
      </figcaption>
      <blockquote>
        <UserContentView content={entry.content} sessionId={sessionId} entryId={entryId} markdown />
      </blockquote>
    </figure>
  )
})

const NOTICE_ICON = { info: InformationCircleIcon, warning: Alert02Icon, error: AlertCircleIcon }

export const NoticeEntry = memo(function NoticeEntry({
  sessionId,
  entryId,
  projectPath,
}: EntryProps & { projectPath?: string }) {
  const entry = useEntry(sessionId, entryId, 'notice')
  const animation = useEntryAnimation(sessionId, entryId)
  const turnFailedState = useThreadsStore((s) =>
    entry?.cause === 'turn_failed'
      ? turnFailedNoticeState(s.replicas[sessionId]?.state, entryId)
      : null,
  )
  if (!entry || entry.dismissed || entry.backgroundEnded) return null
  if (entry.cause === 'turn_failed' && turnFailedState === 'recovered') {
    return (
      <RecoveredTurnFailedNotice
        sessionId={sessionId}
        entryId={entryId}
        title={entry.title}
        description={entry.description}
        className={animation}
      />
    )
  }
  if (entry.cause === 'agent_stopped') {
    return (
      <CutTurnEnd
        sessionId={sessionId}
        entryId={entryId}
        title={entry.title}
        description={entry.description}
        className={animation}
      />
    )
  }
  if (entry.cause === 'out_of_credit') {
    return (
      <OutOfCreditEnd title={entry.title} description={entry.description} className={animation} />
    )
  }
  if (entry.cause === 'update_resume_blocked') {
    return (
      <UpdateResumeBlockedNotice
        sessionId={sessionId}
        entryId={entryId}
        title={entry.title}
        description={entry.description}
        className={animation}
      />
    )
  }
  if (entry.cause === 'workflow_approved' && entry.workflow) {
    return (
      <WorkflowApprovedNotice
        sessionId={sessionId}
        title={entry.title}
        description={entry.description}
        workflow={entry.workflow}
        className={animation}
      />
    )
  }
  if (entry.restarted || entry.runsOn) {
    return (
      <Marker variant="separator" className={cn('text-xs', animation)}>
        <MarkerContent>
          {[entry.title, entry.description].filter(Boolean).join(' \u00b7 ')}
        </MarkerContent>
      </Marker>
    )
  }
  if (entry.configWarning) {
    return (
      <ConfigWarningEntry
        sessionId={sessionId}
        projectPath={projectPath}
        title={entry.title}
        description={entry.description}
        detail={entry.configWarning}
        className={animation}
      />
    )
  }
  if (entry.answerThere) {
    const { provider } = entry.answerThere
    return <ExternalAnswerThere title={entry.title} provider={provider} className={animation} />
  }
  const glyph = NOTICE_ICON[entry.severity]
  return (
    <Alert
      variant={
        entry.severity === 'error'
          ? 'error'
          : entry.severity === 'warning'
            ? 'warning'
            : entry.cause === 'update_resumed'
              ? 'info'
              : 'default'
      }
      className={cn('ks-notice', animation)}
    >
      <HugeiconsIcon icon={glyph} strokeWidth={1.9} aria-hidden />
      <AlertTitle>{entry.title}</AlertTitle>
      {entry.description && (
        <AlertDescription className="whitespace-pre-wrap" data-selectable="">
          {splitLinks(entry.description).map((part, i) =>
            part.type === 'link' ? <ConfirmedLink key={i} url={part.url} /> : part.text,
          )}
        </AlertDescription>
      )}
      {entry.severity === 'error' && <LimitContinueLine sessionId={sessionId} entryId={entryId} />}
      {entry.cause === 'turn_failed' && (
        <FailedTurnActions
          sessionId={sessionId}
          entryId={entryId}
          error={entry.description ? `${entry.title}\n${entry.description}` : entry.title}
          providerKey={entry.providerKey}
        />
      )}
      {entry.cause === 'protocol_conversion_failed' && (
        <ProtocolConversionFailedActions sessionId={sessionId} entryId={entryId} />
      )}
    </Alert>
  )
})

const COMPACTION_KEY = {
  in_progress: 'inProgress',
  completed: 'completed',
  failed: 'failed',
  cancelled: 'cancelled',
} as const

/** One nobody asked for says why it ran, however it goes. */
const IDLE_COMPACTION_KEY = {
  in_progress: 'inProgressIdle',
  completed: 'completedIdle',
  failed: 'failedIdle',
  cancelled: 'cancelledIdle',
} as const

const THRESHOLD_COMPACTION_KEY = {
  in_progress: 'inProgressThreshold',
  completed: 'completedThreshold',
  failed: 'failedThreshold',
  cancelled: 'cancelledThreshold',
} as const

/** A host newer than this client may name a trigger it does not know, which reads as none. */
function compactionKey(status: keyof typeof COMPACTION_KEY, trigger: string | undefined) {
  if (trigger === 'idle') return IDLE_COMPACTION_KEY[status]
  if (trigger === 'threshold') return THRESHOLD_COMPACTION_KEY[status]
  return trigger === 'user' && status === 'completed' ? 'completedByUser' : COMPACTION_KEY[status]
}

/**
 * A compaction divides the thread: rules on both sides of a pill, which opens the summary when
 * there is one.
 */
export const CompactionEntry = memo(function CompactionEntry({ sessionId, entryId }: EntryProps) {
  const { t } = useTranslation('session')
  const themed = useThemeComponent('thread.compaction')
  const entry = useEntry(sessionId, entryId, 'compaction')
  const animation = useEntryAnimation(sessionId, entryId)
  const [open, setOpen] = useState(false)
  if (!entry) return null
  const running = entry.status === 'in_progress'
  const expandable = !running && !!entry.summary
  const renderSummary = () => (
    <Markdown
      markdown={entry.summary}
      textLineage={entryTextLineage(entry)}
      className="markdown-muted"
    />
  )
  const label = (
    <>
      <MarkerIcon className="grid size-3.5 place-items-center">
        {running ? (
          <Spinner data-running-mark className="size-3.5 text-info" />
        ) : (
          <HugeiconsIcon icon={Layers01Icon} strokeWidth={1.9} aria-hidden className="size-3.5" />
        )}
      </MarkerIcon>
      <MarkerContent className="ks-compaction-words">
        <span aria-hidden={!running} className={cn(running && 'shimmer')}>
          {t(`compaction.${compactionKey('in_progress', entry.trigger)}`)}
        </span>
        <span aria-hidden={running}>
          {t(`compaction.${compactionKey(running ? 'completed' : entry.status, entry.trigger)}`)}
        </span>
      </MarkerContent>
    </>
  )
  const own = (
    <Collapsible open={expandable && open} onOpenChange={setOpen} className={animation}>
      <Marker variant="separator" className="text-xs">
        {/* One element in every state, so the wording swaps in place when the compaction ends. */}
        <CollapsibleTrigger
          disabled={!expandable}
          className="group/compaction inline-flex h-7 min-w-0 flex-initial items-center gap-1.5 rounded-full px-2.5 outline-none transition-colors duration-(--duration-fast) disabled:cursor-default enabled:pr-2 enabled:hover:bg-hover enabled:hover:text-foreground enabled:focus-visible:bg-hover enabled:focus-visible:text-foreground"
        >
          {label}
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
              {t('compaction.summary')}
            </div>
            {renderSummary()}
          </div>
        </CollapsibleContent>
      )}
    </Collapsible>
  )
  if (!themed) return own
  const said = t(`compaction.${compactionKey(entry.status, entry.trigger)}`)
  return (
    <Themed
      of={themed}
      data={{
        state: entry.status,
        label: said,
        more: expandable,
        open: expandable && open,
        heading: t('compaction.summary'),
      }}
      actions={{
        more: expandable
          ? press({
              label: said,
              onPress: () => setOpen(!open),
              more: { 'aria-expanded': open },
            })
          : null,
      }}
      parts={{
        summary: expandable && open && (
          <div className="k-block" data-selectable="">
            {renderSummary()}
          </div>
        ),
      }}
      root={{ className: animation }}
      fallback={own}
    />
  )
})

export const TurnEndEntry = memo(function TurnEndEntry({ sessionId, entryId }: EntryProps) {
  useTranslation('session')
  const entry = useEntry(sessionId, entryId, 'turn_end')
  const animation = useEntryAnimation(sessionId, entryId)
  if (!entry) return null
  if (entry.stopReason !== 'end_turn') {
    return (
      <TurnEndTag
        stopReason={entry.stopReason}
        durationMs={entry.durationMs}
        className={animation}
      />
    )
  }
  const text = turnEndTagText(entry.stopReason, entry.durationMs)
  if (text === null) return null
  return (
    <Marker className={cn('text-xs tabular', animation)}>
      <MarkerContent>{text}</MarkerContent>
    </Marker>
  )
})

export const GitEventEntry = memo(function GitEventEntry({ sessionId, entryId }: EntryProps) {
  const { t } = useTranslation('session')
  const entry = useEntry(sessionId, entryId, 'git')
  const animation = useEntryAnimation(sessionId, entryId)
  if (!entry) return null
  const line = 'flex min-h-6 items-center gap-2 text-ui text-muted-foreground'
  switch (entry.event) {
    case 'commit':
      return (
        <div className={cn('flex flex-col', animation)}>
          {entry.commits.map((c) => (
            <div key={c.oid} className={line}>
              <HugeiconsIcon
                icon={GitCommitIcon}
                strokeWidth={1.9}
                aria-hidden
                className="size-3.5 shrink-0"
              />
              <span className="min-w-0 truncate">
                <Trans
                  t={t}
                  i18nKey="gitEvent.committed"
                  components={{
                    id: <CommitId oid={c.oid} />,
                    subject: <span className="text-foreground">{c.subject}</span>,
                  }}
                />
              </span>
            </div>
          ))}
          {entry.more > 0 && (
            <div className={cn(line, 'pl-[22px]')}>
              {t('gitEvent.moreCommits', { count: entry.more })}
            </div>
          )}
        </div>
      )
    case 'push':
      return (
        <div className={cn(line, animation)}>
          <HugeiconsIcon
            icon={ArrowUp02Icon}
            strokeWidth={1.9}
            aria-hidden
            className="size-3.5 shrink-0"
          />
          <span className="min-w-0 truncate">
            <Trans
              t={t}
              i18nKey="gitEvent.pushed"
              count={entry.count}
              components={{
                upstream: (
                  <span className="font-mono text-xs text-foreground">{entry.upstream}</span>
                ),
              }}
            />
          </span>
        </div>
      )
    case 'branch':
      return (
        <div className={cn(line, animation)}>
          <HugeiconsIcon
            icon={GitBranchIcon}
            strokeWidth={1.9}
            aria-hidden
            className="size-3.5 shrink-0"
          />
          <span className="min-w-0 truncate">
            <Trans
              t={t}
              i18nKey="gitEvent.switchedTo"
              components={{
                branch: <span className="font-mono text-xs text-foreground">{entry.branch}</span>,
              }}
            />
          </span>
        </div>
      )
    case 'pull_request':
      return (
        <div className={cn(line, animation)}>
          <HugeiconsIcon
            icon={GitPullRequestIcon}
            strokeWidth={1.9}
            aria-hidden
            className="size-3.5 shrink-0"
          />
          <span>{t('gitEvent.openedPr')}</span>
          <ConfirmedLink url={entry.url} />
        </div>
      )
  }
})

function CommitId({ oid }: { oid: string }) {
  const { t } = useTranslation(['session', 'common'])
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      title={copied ? t('common:actions.copied') : t('gitEvent.copyCommitId')}
      onClick={() => {
        void copyOrTell(oid, () => {
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        })
      }}
      className={cn(
        'rounded-sm px-0.5 font-mono text-xs outline-none transition-colors duration-(--duration-fast) hover:bg-hover hover:text-primary focus-ring',
        copied && 'text-primary',
      )}
    >
      {oid.slice(0, 7)}
    </button>
  )
}
