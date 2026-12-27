// Reading column for one Inbox sender: timestamp, title, context, optional visual preview,
// attachments card (PRs, artifacts, links, facts, Full session), suggested replies, single-line
// reply bar + Done/Snooze actions, and Earlier messages.

import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowUp02Icon,
  ArrowUpRight01Icon,
  Clock01Icon,
  Delete02Icon,
  File01Icon,
  GitPullRequestIcon,
  Globe02Icon,
  InformationCircleIcon,
  Mail01Icon,
  Message01Icon,
  MoreHorizontalIcon,
  Notification01Icon,
  NotificationOff01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { isActivelyRunning } from '@shared/agent-host'
import {
  shouldNotifySessionOnInboxAnswer,
  type AgentInboxAnswer,
  type AgentInboxOption,
  type AgentInboxOptionPreview,
} from '@shared/agent-inbox'
import type { DecisionOption } from '@shared/decision'
import { createImeCompositionGuard, shouldSubmitOnEnterKeyDown } from '@shared/ime-guard'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { showToast, toast } from '@renderer/components/ui/toast'
import { openTimeMenu, sessionTimeAsk } from '@renderer/features/reminders/model'
import { DecisionPreviewMedia } from '@renderer/features/session/decision/decision-preview'
import { SafeMarkdown } from '@renderer/features/session/markdown/safe-markdown'
import { sessionLinkProps } from '@renderer/features/session/open-link'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { BarGroup, TopBar } from '@renderer/features/shell/top-bar'
import { errorMessage, routineKey } from '@renderer/lib/host'
import { rowGlide } from '@renderer/lib/row-glide'
import { sendErrorMessage } from '@renderer/lib/send-once'
import { useNow } from '@renderer/lib/use-now'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { useOtherHosts } from '@renderer/stores/hosts'
import { completeReminder } from '@renderer/stores/reminders'
import { markSessionUnread } from '@renderer/stores/sessions'
import { openArtifact, openRoutine, openSession, openTask } from '@renderer/stores/view'
import { useHostName } from '@renderer/stores/window-host'
import { InboxSenderMark } from './inbox-mark'
import { useInboxUiStore } from './inbox-store'
import { sendInboxNote } from './send-note'
import { userReplyTextOfItem, type InboxSenderRow } from './senders-model'
import { formatEarlierTime, formatInboxDuration, formatInboxTime } from './time-format'

const ATTACHMENTS_GLIDE = rowGlide('.k-ib-att')

function linkHostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

function toPreviewOption(
  option: AgentInboxOption,
  preview: AgentInboxOptionPreview,
): DecisionOption {
  return {
    id: option.id,
    label: option.title,
    summary: option.summary ?? '',
    then: '',
    ...(option.recommended ? { recommended: true as const } : {}),
    preview,
  }
}

/** Shared top bar for both message reading view and Bot chat inside Inbox. */
export function InboxSenderTopBar({
  sender,
  narrow,
  extraEnd,
  onAfterRemove,
}: {
  sender: InboxSenderRow
  narrow: boolean
  extraEnd?: ReactNode
  onAfterRemove: () => void
}) {
  const { t } = useTranslation('overview')
  const hostName = useHostName()
  const otherHosts = useOtherHosts()
  const closeNarrowMessage = useInboxUiStore((s) => s.closeNarrowMessage)
  const [menuOpen, setMenuOpen] = useState(false)

  const subtitle = useMemo(() => {
    const parts: string[] = []
    if (sender.placeLabel === 'routine') {
      parts.push(t('inbox.meta.routine'))
    } else if (sender.placeLabel) {
      parts.push(sender.placeLabel)
    }
    if (otherHosts.length > 0 || sender.hostId !== null) {
      const hName = hostName(sender.hostId)
      if (hName) parts.push(hName)
    }
    return parts.join(', ')
  }, [sender.placeLabel, sender.hostId, otherHosts.length, hostName, t])

  const handleMarkUnread = useCallback(async () => {
    // Stay on the current sender and suppress auto-mark-read until the user leaves and re-opens it.
    useInboxUiStore.getState().holdSenderUnread(sender.key)
    const latest = sender.latest
    if (latest) {
      await useAgentInboxStore.getState().markRead(latest.id, true)
    }
    if (sender.sessionId) {
      await markSessionUnread(sender.sessionId, true).catch(() => {})
    }
  }, [sender])

  const handleToggleMute = useCallback(async () => {
    const nextMuted = !sender.isMuted
    try {
      await useAgentInboxStore.getState().muteSender(sender.hostId, sender.sender, nextMuted)
      toast(
        nextMuted
          ? t('inbox.toast.muted', { name: sender.name })
          : t('inbox.toast.unmuted', { name: sender.name }),
      )
    } catch (caught) {
      toast(errorMessage(caught), undefined, { tone: 'warning' })
    }
  }, [sender, t])

  const handleRemoveSender = useCallback(async () => {
    const { hostId, sender: targetSender, itemIds, name } = sender
    try {
      const result = await useAgentInboxStore.getState().removeSender(hostId, targetSender, itemIds)
      onAfterRemove()
      showToast(
        t('inbox.toast.removed', { name }),
        {
          label: t('inbox.actions.undo'),
          onClick: () => {
            if (result.usedFallback) {
              for (const id of result.removedIds) {
                void useAgentInboxStore
                  .getState()
                  .reopen(id)
                  .catch(() => {})
              }
            } else {
              void useAgentInboxStore
                .getState()
                .restoreSender(hostId, targetSender)
                .catch(() => {})
            }
          },
        },
        { duration: Math.max(4_000, result.undoUntil - Date.now()) },
      )
    } catch (caught) {
      toast(errorMessage(caught), undefined, { tone: 'warning' })
    }
  }, [sender, onAfterRemove, t])

  return (
    <TopBar className="k-ib-top">
      {narrow && (
        <button
          type="button"
          className="ui-as-icon-btn app-region-no-drag"
          aria-label={t('inbox.actions.back')}
          title={t('inbox.actions.back')}
          onClick={closeNarrowMessage}
        >
          <Glyph icon={ArrowLeft01Icon} size={16} />
        </button>
      )}
      <span className="k-ib-top__mark">
        <InboxSenderMark sender={sender} size={17} botSize={22} />
      </span>
      <span className="k-ib-top__name" dir="auto">
        {sender.name}
      </span>
      {subtitle && (
        <span className="k-ib-top__sub" dir="auto">
          {subtitle}
        </span>
      )}
      <span className="flex-1" />
      <BarGroup>
        {extraEnd}
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger
            render={
              <button
                type="button"
                aria-label={t('inbox.list.more')}
                title={t('inbox.list.more')}
                className="ui-as-icon-btn app-region-no-drag"
              />
            }
          >
            <Glyph icon={MoreHorizontalIcon} size={18} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={() => void handleMarkUnread()}>
              <MenuGlyph icon={Mail01Icon} />
              {t('inbox.menu.markUnread')}
            </DropdownMenuItem>
            {sender.supportsSenderControls && (
              <DropdownMenuItem onClick={() => void handleToggleMute()}>
                <MenuGlyph icon={sender.isMuted ? Notification01Icon : NotificationOff01Icon} />
                {sender.isMuted ? t('inbox.menu.unmuteSender') : t('inbox.menu.muteSender')}
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => void handleRemoveSender()}>
              <MenuGlyph icon={Delete02Icon} />
              {t('inbox.menu.removeFromInbox')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </BarGroup>
    </TopBar>
  )
}

interface AttachmentRowSpec {
  key: string
  icon: IconSvgElement
  title: string
  detail?: string
  tone?: 'ok' | 'bad' | 'merged'
  chevron?: 'right' | 'up-right'
  href?: string
  sessionId?: string
  onClick?: () => void
}

type SubmitReplyInput =
  | { kind: 'text'; text: string }
  | { kind: 'option'; optionId: string; optionLabel: string; noteText?: string }

export function InboxMessageView({
  sender,
  narrow,
  replyInputRef,
  onAfterRemove,
}: {
  sender: InboxSenderRow
  narrow: boolean
  replyInputRef: React.RefObject<HTMLInputElement | null>
  onAfterRemove: () => void
}) {
  const { t, i18n } = useTranslation('overview')
  const now = useNow()
  const [ime] = useState(createImeCompositionGuard)
  const [busyReminderId, setBusyReminderId] = useState<string | null>(null)
  const snoozeRef = useRef<HTMLButtonElement>(null)

  const draft = useInboxUiStore((s) => s.drafts[sender.key] ?? '')
  const busy = useInboxUiStore((s) => Boolean(s.busyBySender[sender.key]))
  const setDraftForSender = useInboxUiStore((s) => s.setDraft)
  const restoreDraftIfEmpty = useInboxUiStore((s) => s.restoreDraftIfEmpty)
  const setSenderBusy = useInboxUiStore((s) => s.setSenderBusy)
  const sentReplies = useInboxUiStore((s) => s.sentReplies)
  const recordReply = useInboxUiStore((s) => s.recordReply)
  const removeReply = useInboxUiStore((s) => s.removeReply)

  const latest = sender.latest
  const itemKey = latest?.id ?? sender.key
  const localReplyEntries = useMemo(
    () => (sentReplies[sender.key]?.itemId === itemKey ? sentReplies[sender.key]!.entries : []),
    [sentReplies, sender.key, itemKey],
  )
  const localReplies = useMemo(
    () => localReplyEntries.map((entry) => entry.text),
    [localReplyEntries],
  )
  const expectsOptimisticWork = localReplyEntries.some((entry) => entry.expectsWork !== false)

  const answerLabels = useMemo(
    () => ({
      done: t('inbox.answers.done'),
      approved: t('inbox.answers.approved'),
      declined: t('inbox.answers.declined'),
    }),
    [t],
  )

  const latestReplyText = useMemo(() => {
    if (!latest?.done) return null
    // A hand-off marked done with 'approve' renders the inline Done indicator rather than a reply bubble.
    if (
      latest.kind === 'hand_off' &&
      latest.renderKind !== 'approval' &&
      latest.done.answer === 'approve'
    ) {
      return null
    }
    return userReplyTextOfItem(latest, answerLabels)
  }, [latest, answerLabels])

  const existingReply = localReplies.length === 0 && latestReplyText ? [latestReplyText] : []
  const shownReplies = localReplies.length > 0 ? localReplies : existingReply
  const hasReplied = shownReplies.length > 0

  const hasOpenHandOffItem = Boolean(
    latest && latest.kind === 'hand_off' && latest.status === 'open',
  )
  const hasSeparateReminder = Boolean(latest && sender.dueReminder)
  const isReminderOnly = !latest && sender.dueReminder !== null
  const reminderBusy = Boolean(sender.dueReminder && busyReminderId === sender.dueReminder.id)

  const isWaitingMessageHandOff = hasOpenHandOffItem && !hasReplied
  const isMessageMarkedDone =
    !hasOpenHandOffItem &&
    !hasReplied &&
    latest?.kind === 'hand_off' &&
    latest.status === 'done' &&
    latest.done?.answer === 'approve'

  const sessionRunning = Boolean(
    sender.session && (isActivelyRunning(sender.session) || sender.session.status === 'starting'),
  )
  const liveDoingText =
    sender.session?.activity?.title?.trim() ||
    sender.session?.activity?.detail?.trim() ||
    t('inbox.status.working')

  // Build suggested reply chips (shown only before user replies).
  const chips = useMemo<Array<{ label: string; optionId?: string }>>(() => {
    if (hasReplied || !latest) return []
    const out: Array<{ label: string; optionId?: string }> = []
    if (latest.suggestions && latest.suggestions.length > 0) {
      for (const s of latest.suggestions) out.push({ label: s })
    }
    if (
      out.length === 0 &&
      latest.status === 'open' &&
      (latest.kind === 'default_chosen' || latest.kind === 'failed') &&
      latest.options &&
      latest.options.length > 0
    ) {
      for (const opt of latest.options) {
        out.push({ label: opt.title, optionId: opt.id })
      }
    }
    return out
  }, [hasReplied, latest])

  // Visual preview if any option carries an image/artifact preview.
  const previewOption = useMemo(() => {
    const opt = latest?.options?.find((o) => Boolean(o.preview))
    return opt && opt.preview ? toPreviewOption(opt, opt.preview) : null
  }, [latest])

  const openFullTarget = useCallback(() => {
    if (sender.sender.kind === 'routine') {
      if (sender.sessionId && (sender.session || latest?.projectPath)) {
        openSession(sender.sessionId, sender.session?.projectPath ?? latest?.projectPath ?? '')
      } else {
        openRoutine(sender.routine?.id ?? routineKey(sender.hostId, sender.sender.id))
      }
      return
    }
    if (sender.sender.kind === 'task') {
      openTask(sender.task?.id ?? sender.sender.id)
      return
    }
    if (sender.sessionId) {
      openSession(sender.sessionId, sender.session?.projectPath ?? latest?.projectPath ?? '')
    }
  }, [sender, latest])

  // Build attachments card rows (PRs, artifacts, link, facts, and always Full session last).
  const attachments = useMemo<AttachmentRowSpec[]>(() => {
    const rows: AttachmentRowSpec[] = []

    if (latest?.finished?.pullRequests) {
      for (const pr of latest.finished.pullRequests) {
        rows.push({
          key: `pr:${pr.url}`,
          icon: GitPullRequestIcon,
          title: t('inbox.attachments.pullRequest', { number: pr.number }),
          detail: pr.repo,
          tone: 'ok',
          chevron: 'up-right',
          href: pr.url,
          sessionId: latest.sessionId,
        })
      }
    }

    if (latest?.artifacts) {
      for (const art of latest.artifacts) {
        const detailParts: string[] = []
        if (art.kind) detailParts.push(art.kind)
        if (art.version) detailParts.push(`v${art.version}`)
        rows.push({
          key: `art:${art.id}`,
          icon: File01Icon,
          title: art.title,
          detail: detailParts.join(' · ') || t('inbox.attachments.artifact'),
          chevron: 'up-right',
          onClick: () => openArtifact(art.id),
        })
      }
    }

    if (latest?.link) {
      rows.push({
        key: `link:${latest.link.url}`,
        icon: Globe02Icon,
        title: latest.link.label,
        detail: latest.link.subtitle || linkHostOf(latest.link.url),
        chevron: 'up-right',
        href: latest.link.url,
        sessionId: latest.sessionId,
      })
    }

    if (latest?.facts) {
      for (let i = 0; i < latest.facts.length; i++) {
        const fact = latest.facts[i]!
        rows.push({
          key: `fact:${i}:${fact.label}`,
          icon: InformationCircleIcon,
          title: fact.label,
          detail: fact.value,
        })
      }
    }

    // Last row is ALWAYS Full session (or Last run for routines).
    const isRoutine = sender.sender.kind === 'routine'
    const isFailed = latest?.kind === 'failed'
    const fin = latest?.finished
    let sessionDetail = ''
    if (fin) {
      const parts: string[] = []
      if (fin.steps > 0) parts.push(t('inbox.attachments.steps', { count: fin.steps }))
      if (fin.durationMs > 0) {
        const dur = formatInboxDuration(fin.durationMs, i18n.language)
        parts.push(isFailed ? t('inbox.attachments.stoppedAfter', { duration: dur }) : dur)
      }
      sessionDetail = parts.join(', ')
    } else if (isRoutine) {
      const at = formatInboxTime(sender.latestAt, i18n.language, now)
      sessionDetail = isFailed ? t('inbox.attachments.failedRun', { time: at }) : at
    }

    rows.push({
      key: 'full-session',
      icon: Message01Icon,
      title: isRoutine ? t('inbox.attachments.lastRun') : t('inbox.attachments.fullSession'),
      detail: sessionDetail,
      tone: isFailed ? 'bad' : undefined,
      chevron: 'up-right',
      onClick: openFullTarget,
    })

    return rows
  }, [latest, sender, i18n.language, now, openFullTarget, t])

  const submitReply = useCallback(
    async (input: SubmitReplyInput) => {
      const targetSenderKey = sender.key
      const targetItemKey = itemKey
      const trimmedText = input.kind === 'text' ? input.text.trim() : (input.noteText ?? '').trim()
      const optionId = input.kind === 'option' ? input.optionId : undefined
      const optionLabel = input.kind === 'option' ? input.optionLabel.trim() : undefined

      if ((!trimmedText && !optionId) || useInboxUiStore.getState().busyBySender[targetSenderKey]) {
        return
      }

      const answer: AgentInboxAnswer = {
        ...(optionId ? { option: optionId } : {}),
        ...(trimmedText ? { text: trimmedText } : {}),
      }
      const bubbleText = trimmedText || optionLabel || optionId || ''
      const willWakeSession =
        latest && latest.status === 'open'
          ? shouldNotifySessionOnInboxAnswer(latest, answer)
          : Boolean(sender.sessionId && (trimmedText || optionLabel))

      setSenderBusy(targetSenderKey, true)
      const replyId = recordReply(targetSenderKey, targetItemKey, bubbleText, {
        expectsWork: willWakeSession,
      })
      setDraftForSender(targetSenderKey, '')
      try {
        if (latest && latest.status === 'open') {
          // Only pass an explicit display label for option picks; free-text replies omit `label`
          // so replies up to 4,000 chars never violate the 160-char wire label cap.
          await useAgentInboxStore.getState().answer(latest.id, answer, optionLabel || undefined)
        } else if (sender.sessionId) {
          const fallbackText = trimmedText || optionLabel || ''
          if (fallbackText) {
            await sendInboxNote(sender.sessionId, fallbackText)
          }
        }
        // Only auto-complete a reminder when the sender view is exclusively for that reminder.
        if (!latest && sender.dueReminder) {
          await completeReminder(
            { sessionId: sender.dueReminder.sessionId, id: sender.dueReminder.id },
            'done',
          ).catch(() => {})
        }
        if (sender.sessionId) {
          await markSessionUnread(sender.sessionId, false).catch(() => {})
        }
      } catch (caught) {
        removeReply(targetSenderKey, targetItemKey, replyId)
        if (trimmedText) {
          restoreDraftIfEmpty(targetSenderKey, trimmedText)
        }
        toast(sendErrorMessage(caught), undefined, { tone: 'warning' })
      } finally {
        setSenderBusy(targetSenderKey, false)
      }
    },
    [
      recordReply,
      removeReply,
      restoreDraftIfEmpty,
      sender,
      itemKey,
      latest,
      setDraftForSender,
      setSenderBusy,
    ],
  )

  const handleMarkHandOffDone = useCallback(async () => {
    if (!latest || latest.kind !== 'hand_off' || latest.status !== 'open') return
    const targetSenderKey = sender.key
    if (useInboxUiStore.getState().busyBySender[targetSenderKey]) return
    setSenderBusy(targetSenderKey, true)
    try {
      await useAgentInboxStore.getState().answer(latest.id, 'approve', t('inbox.actions.done'))
      if (sender.sessionId) {
        await markSessionUnread(sender.sessionId, false).catch(() => {})
      }
    } catch (caught) {
      toast(errorMessage(caught), undefined, { tone: 'warning' })
    } finally {
      setSenderBusy(targetSenderKey, false)
    }
  }, [latest, sender.key, sender.sessionId, setSenderBusy, t])

  const handleCompleteReminder = useCallback(async () => {
    const reminder = sender.dueReminder
    if (!reminder || busyReminderId === reminder.id) return
    setBusyReminderId(reminder.id)
    try {
      await completeReminder({ sessionId: reminder.sessionId, id: reminder.id }, 'done')
      if (!latest && sender.sessionId) {
        await markSessionUnread(sender.sessionId, false).catch(() => {})
      }
    } catch (caught) {
      toast(errorMessage(caught), undefined, { tone: 'warning' })
    } finally {
      setBusyReminderId((prev) => (prev === reminder.id ? null : prev))
    }
  }, [busyReminderId, latest, sender.dueReminder, sender.sessionId])

  const handleSnoozeReminder = useCallback(() => {
    if (!sender.dueReminder) return
    openTimeMenu(
      {
        ...sessionTimeAsk(sender.dueReminder.sessionId, sender.name),
        named: false,
      },
      snoozeRef.current,
    )
  }, [sender])

  const headerTime = formatInboxTime(
    latest ? latest.createdAt : sender.latestAt,
    i18n.language,
    now,
  )
  const headingText = latest ? latest.title : sender.headline
  const bodyText = latest?.context
  const reminderTime = sender.dueReminder
    ? formatInboxTime(sender.dueReminder.dueAt ?? sender.dueReminder.at, i18n.language, now)
    : ''

  return (
    <div className="k-ib-sheet" data-kettu-region="inbox-message">
      <InboxSenderTopBar sender={sender} narrow={narrow} onAfterRemove={onAfterRemove} />

      <div className="k-ib-talk">
        <article key={sender.key} className="k-ib-read">
          {hasSeparateReminder && sender.dueReminder && (
            <section
              className="k-ib-reminder"
              aria-label={t('inbox.reminder.heading')}
              data-kettu-region="inbox-reminder"
            >
              <div className="k-ib-reminder__body">
                <div className="k-ib-reminder__head">
                  <span className="k-ib-reminder__icon" aria-hidden="true">
                    <Icon icon={Clock01Icon} size={15} stroke={1.9} />
                  </span>
                  <span className="k-ib-reminder__label">{t('inbox.reminder.heading')}</span>
                  {reminderTime && <time className="k-ib-reminder__time">{reminderTime}</time>}
                </div>
                <p className="k-ib-reminder__note" dir="auto" data-selectable="">
                  {sender.dueReminder.note ?? t('inbox.reminder.due')}
                </p>
              </div>
              <div className="k-ib-reminder__actions">
                <button
                  ref={snoozeRef}
                  type="button"
                  className="k-ib-btn"
                  disabled={reminderBusy}
                  aria-label={t('inbox.reminder.snooze')}
                  onClick={handleSnoozeReminder}
                >
                  <Icon icon={Clock01Icon} size={14} stroke={1.9} />
                  <span>{t('inbox.actions.snooze')}</span>
                </button>
                <button
                  type="button"
                  className="k-ib-btn"
                  data-kind="main"
                  disabled={reminderBusy}
                  aria-label={t('inbox.reminder.markDone')}
                  onClick={() => void handleCompleteReminder()}
                >
                  <Icon icon={Tick02Icon} size={14} stroke={2.2} />
                  <span>{t('inbox.actions.done')}</span>
                </button>
              </div>
            </section>
          )}

          {headerTime && <time className="k-ib-read__time">{headerTime}</time>}
          <h1 className="k-ib-read__title" dir="auto" data-selectable="">
            {headingText}
          </h1>
          {bodyText && (
            <SafeMarkdown
              markdown={bodyText}
              sessionId={latest?.sessionId ?? sender.sessionId ?? null}
              className="k-ib-read__body"
              linkClassName="k-ib-read__link"
              hardBreaks
              rawHtml={false}
              dir="auto"
              selectable
            />
          )}

          {previewOption && latest && (
            <div className="k-ib-art">
              <DecisionPreviewMedia sessionId={latest.sessionId} option={previewOption} />
            </div>
          )}

          <div ref={ATTACHMENTS_GLIDE} className="k-ib-rows">
            {attachments.map((row) => {
              const content = (
                <>
                  <span className="k-ib-att__icon" aria-hidden="true">
                    <Icon icon={row.icon} size={17} stroke={1.6} />
                  </span>
                  <span className="k-ib-att__name" dir="auto">
                    {row.title}
                  </span>
                  {row.detail && (
                    <span className="k-ib-att__detail" dir="auto">
                      {row.detail}
                    </span>
                  )}
                  {row.chevron && (
                    <span className="k-ib-att__end" aria-hidden="true">
                      <Icon
                        icon={row.chevron === 'right' ? ArrowRight01Icon : ArrowUpRight01Icon}
                        size={14}
                        stroke={1.9}
                      />
                    </span>
                  )}
                </>
              )

              if (row.href) {
                return (
                  <a
                    key={row.key}
                    className="k-ib-att"
                    data-tone={row.tone}
                    {...sessionLinkProps(row.href, row.sessionId ?? sender.sessionId ?? '')}
                  >
                    {content}
                  </a>
                )
              }

              if (row.onClick) {
                return (
                  <button
                    key={row.key}
                    type="button"
                    className="k-ib-att"
                    data-tone={row.tone}
                    onClick={row.onClick}
                  >
                    {content}
                  </button>
                )
              }

              return (
                <div key={row.key} className="k-ib-att" data-tone={row.tone}>
                  {content}
                </div>
              )
            })}
          </div>

          {hasReplied && (
            <div className="k-ib-mine">
              {shownReplies.map((text, idx) => (
                <p key={idx} className="k-ib-mine__bubble" dir="auto" data-selectable="">
                  {text}
                </p>
              ))}
              {(sessionRunning || expectsOptimisticWork) && (
                <span className="k-ib-mine__status">
                  <TurnDots phase="working" />
                  <span>{liveDoingText}</span>
                </span>
              )}
            </div>
          )}

          {chips.length > 0 && (
            <div className="k-ib-chips">
              {chips.map((chip) => (
                <button
                  key={chip.optionId ?? chip.label}
                  type="button"
                  className="k-ib-chip"
                  disabled={busy}
                  onClick={() =>
                    void submitReply(
                      chip.optionId
                        ? {
                            kind: 'option',
                            optionId: chip.optionId,
                            optionLabel: chip.label,
                            noteText: draft,
                          }
                        : { kind: 'text', text: chip.label },
                    )
                  }
                >
                  {chip.label}
                </button>
              ))}
            </div>
          )}

          <div className="k-ib-foot">
            <label className="k-ib-reply">
              <input
                ref={replyInputRef}
                type="text"
                className="k-ib-reply__input"
                value={draft}
                disabled={busy}
                placeholder={t('inbox.reply.placeholder')}
                aria-label={t('inbox.reply.ariaLabel', { name: sender.name })}
                dir="auto"
                onChange={(e) => setDraftForSender(sender.key, e.target.value)}
                onBlur={() => ime.reset()}
                onCompositionStart={() => ime.onCompositionStart()}
                onCompositionEnd={() => ime.onCompositionEnd()}
                onKeyDown={(e) => {
                  if (shouldSubmitOnEnterKeyDown(e, { imeGuard: ime }) && draft.trim()) {
                    e.preventDefault()
                    void submitReply({ kind: 'text', text: draft })
                  }
                }}
              />
              <button
                type="button"
                className="k-ib-reply__send"
                data-ready={draft.trim().length > 0 ? '' : undefined}
                disabled={busy}
                aria-label={t('inbox.reply.send')}
                onClick={() => {
                  if (draft.trim()) void submitReply({ kind: 'text', text: draft })
                  else replyInputRef.current?.focus()
                }}
              >
                <Icon icon={ArrowUp02Icon} size={15} stroke={2.1} />
              </button>
            </label>

            {isReminderOnly && (
              <>
                <button
                  ref={snoozeRef}
                  type="button"
                  className="k-ib-btn"
                  disabled={reminderBusy}
                  onClick={handleSnoozeReminder}
                >
                  <Icon icon={Clock01Icon} size={15} stroke={1.9} />
                  <span>{t('inbox.actions.snooze')}</span>
                </button>
                <button
                  type="button"
                  className="k-ib-btn"
                  data-kind="main"
                  disabled={reminderBusy}
                  onClick={() => void handleCompleteReminder()}
                >
                  <Icon icon={Tick02Icon} size={15} stroke={2.2} />
                  <span>{t('inbox.actions.done')}</span>
                </button>
              </>
            )}

            {!isReminderOnly &&
              (isWaitingMessageHandOff ? (
                <button
                  type="button"
                  className="k-ib-btn"
                  data-kind="main"
                  disabled={busy}
                  onClick={() => void handleMarkHandOffDone()}
                >
                  <Icon icon={Tick02Icon} size={15} stroke={2.2} />
                  <span>{t('inbox.actions.done')}</span>
                </button>
              ) : isMessageMarkedDone ? (
                <span className="k-ib-ok">
                  <Icon icon={Tick02Icon} size={15} stroke={2.2} />
                  <span>{t('inbox.actions.done')}</span>
                </span>
              ) : null)}
          </div>

          {sender.earlier.length > 0 && (
            <section className="k-ib-old" aria-label={t('inbox.earlier.heading')}>
              <h2 className="k-ib-old__title">{t('inbox.earlier.heading')}</h2>
              {sender.earlier.map((old) => {
                const reply = userReplyTextOfItem(old, answerLabels)
                return (
                  <div key={old.id} className="k-ib-old__row">
                    <time className="k-ib-old__time">
                      {formatEarlierTime(old.createdAt, i18n.language, now)}
                    </time>
                    <span className="min-w-0 flex-1">
                      <span className="k-ib-old__headline" dir="auto">
                        {old.title}
                      </span>
                      {reply && (
                        <span className="k-ib-old__me" dir="auto">
                          {t('inbox.list.youPrefix', { text: reply })}
                        </span>
                      )}
                    </span>
                  </div>
                )
              })}
            </section>
          )}
        </article>
      </div>
    </div>
  )
}
