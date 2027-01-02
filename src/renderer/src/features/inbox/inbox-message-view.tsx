// Reading column for one Inbox sender:
// - TopBar with sender identity, subtitle, time/duration, a single "Open session" button, and ⋯ menu.
// - Scrollable message body: title, kind-specific blocks (failure box, multi-item choices,
//   default_chosen side-by-side cards), optional attachments card, reply bubbles + working status,
//   and collapsed-by-default Earlier history.
// - Fixed bottom dock: suggested chips, reply/note field, "Later" upward menu, and primary action
//   ("Done" / "Send answers" / "Send N now") wired to 6-second Undo and auto-advance for todos.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  Archive03Icon,
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowUp01Icon,
  ArrowUp02Icon,
  ArrowUpRight01Icon,
  BubbleChatIcon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  Delete02Icon,
  File02Icon,
  GitPullRequestIcon,
  Globe02Icon,
  InformationCircleIcon,
  MailOpen01Icon,
  MoreHorizontalIcon,
  Note01Icon,
  Notification01Icon,
  NotificationOff01Icon,
  Tick02Icon,
  TimeScheduleIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { SessionPullRequest } from '@shared/agent-host'
import { isActivelyRunning } from '@shared/agent-host'
import {
  AGENT_INBOX_LIMITS,
  shouldNotifySessionOnInboxAnswer,
  unansweredAgentInboxSubItems,
  type AgentInboxAnswer,
  type AgentInboxItemAnswerInput,
  type AgentInboxOption,
  type AgentInboxOptionPreview,
  type AgentInboxSubItemAnswer,
} from '@shared/agent-inbox'
import type { DecisionOption } from '@shared/decision'
import { createImeCompositionGuard, shouldSubmitOnEnterKeyDown } from '@shared/ime-guard'
import { isTodoInboxItem, partitionInboxSenders } from '@shared/inbox-groups'
import { formatCjkBoundaries } from '@shared/overview-flow'
import type { RoutineRun } from '@shared/routines'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { showToast, toast } from '@renderer/components/ui/toast'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { askCustomTime, openTimeMenu, sessionTimeAsk } from '@renderer/features/reminders/model'
import { DecisionPreviewMedia } from '@renderer/features/session/decision/decision-preview'
import { SafeMarkdown } from '@renderer/features/session/markdown/safe-markdown'
import { sessionLinkProps } from '@renderer/features/session/open-link'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { BarGroup, TopBar } from '@renderer/features/shell/top-bar'
import { errorMessage, host, routineKey } from '@renderer/lib/host'
import { rowGlide } from '@renderer/lib/row-glide'
import { sendErrorMessage } from '@renderer/lib/send-once'
import { useNow } from '@renderer/lib/use-now'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { useBotsStore } from '@renderer/stores/bots'
import { useOtherHosts } from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import { completeReminder, setReminder } from '@renderer/stores/reminders'
import { markSessionUnread } from '@renderer/stores/sessions'
import { openArtifact, openRoutine, openSession, openTask } from '@renderer/stores/view'
import { useHostName } from '@renderer/stores/window-host'
import { InboxSubItemsList } from './inbox-items-list'
import { InboxSenderMark } from './inbox-mark'
import { InboxOptionsList } from './inbox-options-list'
import { useInboxUiStore, type InboxSubItemPick } from './inbox-store'
import { inboxLaterPresets, type InboxLaterPresetId } from './later-presets'
import { buildRoutineFailureRunSpecs } from './routine-runs-model'
import { ignoreRepeatClick } from './repeat-click'
import { sendInboxNote } from './send-note'
import {
  isInboxItemSessionArchived,
  useInboxSenders,
  userReplyTextOfItem,
  type InboxSenderRow,
} from './senders-model'
import {
  formatEarlierTime,
  formatInboxClock,
  formatInboxDetailTime,
  formatInboxDuration,
  formatInboxTime,
  formatLaterTime,
} from './time-format'
import { openInboxSession } from './use-requests'

const ATTACHMENTS_GLIDE = rowGlide('.k-ib-att')
const EMPTY_PICKS: Readonly<Record<string, InboxSubItemPick>> = {}

function linkHostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

const GITHUB_PR_URL_RE = /^https?:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/i
const EMBEDDED_GITHUB_PR_URL_RE = /https?:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/i
const PLAIN_PR_REF_RE = /^(?:(?:合并请求|pull\s*request|pr)\s*)?#(\d+)$/i
const REPO_REF_RE = /\b([a-z0-9_.-]+\/[a-z0-9_.-]+)(?:#(\d+))?\b/i

function parseGithubPrUrl(
  url: string,
): { key: string; repo: string; number: number; canonicalUrl: string } | null {
  const m = GITHUB_PR_URL_RE.exec(url.trim())
  if (!m) return null
  const repo = m[1]!
  const number = Number(m[2])
  if (!Number.isSafeInteger(number) || number <= 0) return null
  return {
    key: `${repo.toLowerCase()}#${number}`,
    repo,
    number,
    canonicalUrl: `https://github.com/${repo.toLowerCase()}/pull/${number}`,
  }
}

function matchSessionPullRequest(
  pr: { url: string; repo: string; number: number },
  sessionPrs: readonly SessionPullRequest[],
): SessionPullRequest | undefined {
  const parsed = parseGithubPrUrl(pr.url)
  const targetUrl = parsed?.canonicalUrl ?? pr.url.trim().toLowerCase()
  const targetRepo = (parsed?.repo ?? pr.repo).trim().toLowerCase()
  return sessionPrs.find((p) => {
    const pParsed = parseGithubPrUrl(p.url)
    const pUrl = pParsed?.canonicalUrl ?? p.url.trim().toLowerCase()
    if (pUrl === targetUrl) return true
    const pRepo = `${p.owner}/${p.repo}`.toLowerCase()
    return targetRepo !== '' && pRepo === targetRepo && p.number === pr.number
  })
}

function factDuplicatesKnownPr(
  label: string,
  value: string,
  knownPrs: readonly { key: string; repo: string; number: number }[],
): boolean {
  if (knownPrs.length === 0) return false
  for (const text of [label, value]) {
    const urlMatch = EMBEDDED_GITHUB_PR_URL_RE.exec(text)
    if (urlMatch) {
      const key = `${urlMatch[1]!.toLowerCase()}#${Number(urlMatch[2])}`
      if (knownPrs.some((pr) => pr.key === key)) return true
    }
  }
  const numMatch = PLAIN_PR_REF_RE.exec(label.trim())
  if (!numMatch) return false
  const num = Number(numMatch[1])
  const sameNum = knownPrs.filter((pr) => pr.number === num)
  if (sameNum.length === 0) return false
  const repoMatch = REPO_REF_RE.exec(value)
  if (repoMatch) {
    const mentionedRepo = repoMatch[1]!.toLowerCase()
    return sameNum.some((pr) => pr.repo.toLowerCase() === mentionedRepo)
  }
  return sameNum.length === 1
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

function openSenderTarget(sender: InboxSenderRow): void {
  const latest = sender.latest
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
    const open =
      sender.sender.kind === 'session' && !latest?.autoArchiveSummary
        ? openInboxSession
        : openSession
    open(sender.sessionId, sender.session?.projectPath ?? latest?.projectPath ?? '')
  }
}

function clampLabel(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length <= AGENT_INBOX_LIMITS.maxLabelChars) return trimmed
  return `${trimmed.slice(0, AGENT_INBOX_LIMITS.maxLabelChars - 1)}…`
}

export interface InboxWaitingPager {
  current: number
  total: number
  onPrev: () => void
  onNext: () => void
}

/** Shared top bar for both message reading view and Bot chat inside Inbox. */
export function InboxSenderTopBar({
  sender,
  narrow,
  embedded = false,
  pager,
  extraEnd,
  onAfterRemove,
}: {
  sender: InboxSenderRow
  narrow: boolean
  embedded?: boolean
  pager?: InboxWaitingPager | null
  extraEnd?: ReactNode
  onAfterRemove: () => void
}) {
  const { t, i18n } = useTranslation('overview')
  const now = useNow()
  const hostName = useHostName()
  const otherHosts = useOtherHosts()
  const projects = useProjectsStore((s) => s.projects)
  const botsById = useBotsStore((s) => s.byId)
  const closeNarrowMessage = useInboxUiStore((s) => s.closeNarrowMessage)
  const [menuOpen, setMenuOpen] = useState(false)

  const sessionBot = useMemo(() => {
    if (sender.bot) return null
    const botId = sender.session?.bot?.botId
    return botId ? (botsById[botId] ?? null) : null
  }, [sender.bot, sender.session?.bot?.botId, botsById])

  const subtitle = useMemo(() => {
    const parts: string[] = []
    const sessionBotName = sessionBot?.name ?? sender.session?.bot?.botName ?? null
    if (sessionBotName) {
      parts.push(
        formatCjkBoundaries((slot) => t('inbox.meta.botWork', { name: slot(sessionBotName) })),
      )
    } else if (sender.placeLabel === 'routine') {
      parts.push(t('inbox.meta.routine'))
    } else if (sender.projectPath) {
      const matched = projects.find((p) => p.path === sender.projectPath)
      parts.push(matched?.name || sender.placeLabel || '')
    } else if (sender.placeLabel) {
      parts.push(sender.placeLabel)
    }
    if (otherHosts.length > 0 || sender.hostId !== null) {
      const hName = hostName(sender.hostId)
      if (hName) parts.push(hName)
    }
    return parts.filter(Boolean).join(t('inbox.meta.sep'))
  }, [
    sessionBot?.name,
    sender.session?.bot?.botName,
    sender.placeLabel,
    sender.projectPath,
    sender.hostId,
    projects,
    otherHosts.length,
    hostName,
    t,
  ])

  const timeMeta = useMemo(() => {
    const at = formatInboxTime(
      sender.latest ? sender.latest.createdAt : sender.latestAt,
      i18n.language,
      now,
    )
    if (!at) return ''
    const durMs = sender.latest?.finished?.durationMs
    if (durMs && durMs > 0) {
      const dur = formatInboxDuration(durMs, i18n.language)
      return `${at}${t('inbox.meta.took', { duration: dur })}`
    }
    return at
  }, [sender.latest, sender.latestAt, i18n.language, now, t])

  const canOpenSession =
    sender.sender.kind !== 'bot' &&
    Boolean(sender.sessionId || sender.sender.kind === 'routine' || sender.sender.kind === 'task')

  const handleMarkUnread = useCallback(async () => {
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

  const headerContent = (
    <>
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
        {sessionBot ? (
          <BotAvatar
            avatar={sessionBot.avatar}
            name={sessionBot.name}
            botId={sessionBot.id}
            size={22}
          />
        ) : (
          <InboxSenderMark sender={sender} size={17} botSize={22} />
        )}
      </span>
      <span className="k-ib-top__name" dir="auto">
        {sender.name}
      </span>
      {subtitle && (
        <span className="k-ib-top__sub" dir="auto">
          {subtitle}
        </span>
      )}
      {!embedded && timeMeta && <time className="k-ib-top__time">{timeMeta}</time>}
      <span className="flex-1" />
      <BarGroup>
        {extraEnd}
        {pager && pager.total > 1 && (
          <span className="k-oi-turn" data-kettu-region="inbox-waiting-pager">
            <span>{t('inbox.requests.pager', { current: pager.current, total: pager.total })}</span>
            <button
              type="button"
              className="ui-as-icon-btn app-region-no-drag"
              aria-label={t('inbox.requests.previous')}
              title={t('inbox.requests.previous')}
              onClick={pager.onPrev}
            >
              <Icon icon={ArrowUp01Icon} size={15} stroke={2} />
            </button>
            <button
              type="button"
              className="ui-as-icon-btn app-region-no-drag"
              aria-label={t('inbox.requests.next')}
              title={t('inbox.requests.next')}
              onClick={pager.onNext}
            >
              <Icon icon={ArrowDown01Icon} size={15} stroke={2} />
            </button>
          </span>
        )}
        {!embedded && canOpenSession && (
          <button
            type="button"
            className="k-ib-open app-region-no-drag"
            onClick={() => openSenderTarget(sender)}
          >
            <Icon icon={BubbleChatIcon} size={15} stroke={1.8} />
            <span>{t('inbox.attachments.openSession')}</span>
          </button>
        )}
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
              <MenuGlyph icon={MailOpen01Icon} />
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
    </>
  )

  if (embedded) {
    return <header className="k-oi-from">{headerContent}</header>
  }

  return <TopBar className="k-ib-top">{headerContent}</TopBar>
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

type InboxLaterLabelKey =
  | 'inbox.later.oneHour'
  | 'inbox.later.tonight'
  | 'inbox.later.tomorrowMorning'
  | 'inbox.later.nextMonday'

function laterPresetLabelKey(id: InboxLaterPresetId): InboxLaterLabelKey {
  switch (id) {
    case 'oneHour':
      return 'inbox.later.oneHour'
    case 'tonight':
      return 'inbox.later.tonight'
    case 'tomorrowMorning':
      return 'inbox.later.tomorrowMorning'
    case 'nextMonday':
      return 'inbox.later.nextMonday'
  }
}

export function InboxMessageView({
  sender,
  narrow,
  embedded = false,
  pager,
  replyInputRef,
  onAfterRemove,
  onAfterTodoAdvance,
}: {
  sender: InboxSenderRow
  narrow: boolean
  embedded?: boolean
  pager?: InboxWaitingPager | null
  replyInputRef: React.RefObject<HTMLInputElement | null>
  onAfterRemove: () => void
  onAfterTodoAdvance?: (settledKind: 'item' | 'reminder', sameSenderHasMore: boolean) => void
}) {
  const { t, i18n } = useTranslation('overview')
  const now = useNow()
  const { senders } = useInboxSenders()
  const [ime] = useState(createImeCompositionGuard)
  const [busyReminderId, setBusyReminderId] = useState<string | null>(null)
  const [earlierOpenFor, setEarlierOpenFor] = useState<string | null>(null)
  const [laterMenuFor, setLaterMenuFor] = useState<string | null>(null)
  const [routineRunsState, setRoutineRunsState] = useState<{
    routineId: string
    runs: RoutineRun[]
  } | null>(null)
  const [dockStuck, setDockStuck] = useState(false)
  const snoozeRef = useRef<HTMLButtonElement>(null)
  const talkRef = useRef<HTMLDivElement>(null)

  const latest = sender.latest
  const messageKey = latest?.id ?? sender.key
  const earlierOpen = earlierOpenFor === messageKey
  const laterMenuOpen = laterMenuFor === messageKey

  const routineIdForRuns =
    embedded && latest?.kind === 'failed' && sender.routine ? sender.routine.id : null
  useEffect(() => {
    if (!routineIdForRuns) return
    let live = true
    void host('routines.runs', { routineId: routineIdForRuns })
      .then((res) => {
        if (live) setRoutineRunsState({ routineId: routineIdForRuns, runs: res.runs })
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [routineIdForRuns])
  const routineRuns =
    routineIdForRuns && routineRunsState?.routineId === routineIdForRuns
      ? routineRunsState.runs
      : null

  // Track scroll overflow so the embedded dock sits right below short content and sticks at bottom
  // with a top hairline whenever content exceeds the scroll viewport.
  useEffect(() => {
    if (!embedded) return
    const el = talkRef.current
    if (!el) return
    const update = () => {
      const hasOverflow = el.scrollHeight > el.clientHeight + 2
      const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 2
      setDockStuck(hasOverflow && !atBottom)
    }
    const rafId = requestAnimationFrame(update)
    el.addEventListener('scroll', update, { passive: true })
    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(update)
      ro.observe(el)
      if (el.firstElementChild) ro.observe(el.firstElementChild)
    }
    window.addEventListener('resize', update)
    return () => {
      cancelAnimationFrame(rafId)
      el.removeEventListener('scroll', update)
      ro?.disconnect()
      window.removeEventListener('resize', update)
    }
  }, [embedded, messageKey])

  const draft = useInboxUiStore((s) => s.drafts[messageKey] ?? '')
  const rawPicks = useInboxUiStore((s) => s.itemPicks[messageKey] ?? EMPTY_PICKS)
  const busy = useInboxUiStore((s) => Boolean(s.busyBySender[sender.key]))
  const setDraft = useInboxUiStore((s) => s.setDraft)
  const restoreDraftIfEmpty = useInboxUiStore((s) => s.restoreDraftIfEmpty)
  const setItemPick = useInboxUiStore((s) => s.setItemPick)
  const clearItemPicks = useInboxUiStore((s) => s.clearItemPicks)
  const setSenderBusy = useInboxUiStore((s) => s.setSenderBusy)
  const sentReplies = useInboxUiStore((s) => s.sentReplies)
  const recordReply = useInboxUiStore((s) => s.recordReply)
  const removeReply = useInboxUiStore((s) => s.removeReply)
  const scheduleCommit = useInboxUiStore((s) => s.scheduleCommit)
  const selectSender = useInboxUiStore((s) => s.selectSender)
  const closeNarrowMessage = useInboxUiStore((s) => s.closeNarrowMessage)

  const localReplyEntries = useMemo(
    () => (sentReplies[sender.key]?.itemId === messageKey ? sentReplies[sender.key]!.entries : []),
    [sentReplies, sender.key, messageKey],
  )
  const localReplies = useMemo(
    () => localReplyEntries.map((entry) => entry.text),
    [localReplyEntries],
  )
  const expectsOptimisticWork = localReplyEntries.some((entry) => entry.expectsWork !== false)
  const restoredByReply = localReplyEntries.some((entry) => entry.restored === true)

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

  const isTodoItem = Boolean(latest && isTodoInboxItem(latest, now))
  const latestItems = latest?.items
  const unansweredSubItems = useMemo(
    () => (latestItems ? unansweredAgentInboxSubItems({ items: latestItems }) : []),
    [latestItems],
  )
  const hasUnansweredItems = Boolean(
    latest && latest.status === 'open' && unansweredSubItems.length > 0,
  )
  const hasSeparateReminder = Boolean(latest && sender.dueReminder)
  const isReminderOnly = !latest && sender.dueReminder !== null
  const reminderBusy = Boolean(sender.dueReminder && busyReminderId === sender.dueReminder.id)

  const isHandOffTodo = Boolean(isTodoItem && !hasUnansweredItems && latest?.kind === 'hand_off')
  const isFailedTodo = Boolean(isTodoItem && !hasUnansweredItems && latest?.kind === 'failed')

  // Only count selections on sub-items that are still unanswered.
  const activePicks = useMemo(() => {
    if (!hasUnansweredItems) return EMPTY_PICKS
    const openIds = new Set(unansweredSubItems.map((sub) => sub.id))
    const filtered: Record<string, InboxSubItemPick> = {}
    for (const [id, pick] of Object.entries(rawPicks)) {
      if (openIds.has(id)) filtered[id] = pick
    }
    return filtered
  }, [hasUnansweredItems, unansweredSubItems, rawPicks])
  const pickedCount = Object.keys(activePicks).length

  const sessionRunning = Boolean(
    sender.session && (isActivelyRunning(sender.session) || sender.session.status === 'starting'),
  )
  const rawLiveActivity =
    sender.session?.activity?.title?.trim() || sender.session?.activity?.detail?.trim() || ''
  const liveDoingText = restoredByReply
    ? rawLiveActivity
      ? t('inbox.status.restoredWorking', { activity: rawLiveActivity })
      : t('inbox.status.restoredIdle')
    : rawLiveActivity || t('inbox.status.working')

  // default_chosen side-by-side cards (chosen vs alternative(s)).
  const chosenSplit = useMemo(() => {
    if (latest?.kind !== 'default_chosen' || !latest.options || latest.options.length < 2) {
      return null
    }
    const chosen = latest.options.find((opt) => opt.recommended) ?? latest.options[0]!
    const alternatives = latest.options.filter((opt) => opt.id !== chosen.id)
    if (alternatives.length === 0) return null
    return { chosen, alternatives }
  }, [latest])

  // Single-decision options rendered as clickable cards/buttons (e.g. hand_off + decision + options).
  const hasDecisionOptions = Boolean(
    latest &&
    !chosenSplit &&
    (!latest.items || latest.items.length === 0) &&
    latest.options &&
    latest.options.length > 0,
  )

  const selectedOptionId = useMemo(() => {
    const answer = latest?.done?.answer
    if (typeof answer === 'object' && answer !== null && typeof answer.option === 'string') {
      return answer.option
    }
    return null
  }, [latest])

  // Suggested reply chips shown in the dock before a user replies.
  const chips = useMemo<Array<{ label: string; optionId?: string }>>(() => {
    if (hasReplied || !latest || hasUnansweredItems) return []
    const canShowChips = latest.status === 'open' || latest.kind === 'report'
    if (!canShowChips) return []
    const out: Array<{ label: string; optionId?: string }> = []
    if (latest.suggestions && latest.suggestions.length > 0) {
      for (const s of latest.suggestions) out.push({ label: s })
    }
    if (out.length === 0 && latest.status === 'open' && !hasDecisionOptions) {
      if (chosenSplit) {
        for (const alt of chosenSplit.alternatives) {
          out.push({
            label: t('inbox.chosen.switchTo', { title: alt.title }),
            optionId: alt.id,
          })
        }
      } else if (
        (latest.kind === 'default_chosen' || latest.kind === 'failed') &&
        latest.options &&
        latest.options.length > 0
      ) {
        for (const opt of latest.options) {
          out.push({ label: opt.title, optionId: opt.id })
        }
      }
    }
    return out
  }, [hasReplied, latest, hasUnansweredItems, hasDecisionOptions, chosenSplit, t])

  const previewOption = useMemo(() => {
    if (hasDecisionOptions) return null
    const opt = latest?.options?.find((o) => Boolean(o.preview))
    return opt && opt.preview ? toPreviewOption(opt, opt.preview) : null
  }, [hasDecisionOptions, latest])

  // Attachments card: PRs, artifacts, link, facts, plus in embedded main-area Inbox:
  // routine failure runs ("Last night's run" + "Last succeeded"), routine result ("This run"),
  // or clickable "Open session" row so every reader type keeps the same minimal top bar.
  const attachments = useMemo<AttachmentRowSpec[]>(() => {
    const rows: AttachmentRowSpec[] = []
    if (!latest) return rows

    if (embedded && latest.kind === 'failed' && sender.routine) {
      const runSpecs = buildRoutineFailureRunSpecs(
        sender.routine,
        routineRuns,
        i18n.language,
        now,
        t,
      )
      for (const spec of runSpecs) {
        rows.push({
          key: `run:${spec.id}`,
          icon: spec.tone === 'bad' ? Clock01Icon : CheckmarkCircle02Icon,
          title: spec.label,
          detail: spec.detail,
          tone: spec.tone,
          chevron: 'up-right',
          onClick: () =>
            spec.sessionId
              ? openSession(spec.sessionId, sender.routine!.projectPath ?? '')
              : openRoutine(sender.routine!.id),
        })
      }
    }

    const sessionPrs = sender.session?.prs ?? []
    const knownPrs: Array<{ key: string; repo: string; number: number }> = []
    const seenPrKeys = new Set<string>()
    const pushPrRow = (pr: {
      url: string
      repo: string
      number: number
      state?: 'open' | 'draft' | 'merged' | 'closed' | null
    }) => {
      const parsed = parseGithubPrUrl(pr.url)
      const repo = (parsed?.repo ?? pr.repo).trim()
      const key = parsed?.key ?? `${repo.toLowerCase()}#${pr.number}`
      if (seenPrKeys.has(key)) return
      seenPrKeys.add(key)
      knownPrs.push({ key, repo, number: pr.number })
      const matched = matchSessionPullRequest({ url: pr.url, repo, number: pr.number }, sessionPrs)
      const effectiveState = matched?.state ?? pr.state ?? null
      const isMerged = effectiveState === 'merged'
      rows.push({
        key: `pr:${key}`,
        icon: GitPullRequestIcon,
        title: t('inbox.attachments.pullRequest', { number: pr.number }),
        detail: isMerged ? t('inbox.attachments.merged') : repo,
        tone: isMerged ? 'merged' : 'ok',
        chevron: 'up-right',
        href: pr.url,
        sessionId: latest.sessionId,
      })
    }

    if (latest.finished?.pullRequests) {
      for (const pr of latest.finished.pullRequests) pushPrRow(pr)
    }

    if (latest.artifacts) {
      for (const art of latest.artifacts) {
        const detailParts: string[] = []
        if (art.kind) detailParts.push(art.kind)
        if (art.version) detailParts.push(`v${art.version}`)
        rows.push({
          key: `art:${art.id}`,
          icon: Note01Icon,
          title: art.title,
          detail: detailParts.join(t('inbox.meta.sep')) || t('inbox.attachments.artifact'),
          chevron: 'up-right',
          onClick: () => openArtifact(art.id),
        })
      }
    }

    if (latest.link && (embedded || latest.kind !== 'failed')) {
      const linkPr = parseGithubPrUrl(latest.link.url)
      if (linkPr) {
        pushPrRow({ url: latest.link.url, repo: linkPr.repo, number: linkPr.number })
      } else {
        const host = linkHostOf(latest.link.url)
        const detail = latest.link.subtitle || (host !== latest.link.label ? host : undefined)
        rows.push({
          key: `link:${latest.link.url}`,
          icon: Globe02Icon,
          title: latest.link.label,
          ...(detail ? { detail } : {}),
          chevron: 'up-right',
          href: latest.link.url,
          sessionId: latest.sessionId,
        })
      }
    }

    if (latest.facts) {
      const isAutoSummary = latest.autoArchiveSummary === true
      for (let i = 0; i < latest.facts.length; i++) {
        const fact = latest.facts[i]!
        if (fact.url) {
          const factPr = parseGithubPrUrl(fact.url)
          if (factPr) {
            pushPrRow({ url: fact.url, repo: factPr.repo, number: factPr.number })
            continue
          }
          const host = linkHostOf(fact.url)
          const detail = fact.value || (host !== fact.label ? host : undefined)
          rows.push({
            key: `fact:${i}:${fact.url}`,
            icon: Globe02Icon,
            title: fact.label,
            ...(detail ? { detail } : {}),
            chevron: 'up-right',
            href: fact.url,
            sessionId: latest.sessionId,
          })
          continue
        }
        if (factDuplicatesKnownPr(fact.label, fact.value, knownPrs)) continue
        rows.push({
          key: `fact:${i}:${fact.label}`,
          icon: isAutoSummary ? File02Icon : InformationCircleIcon,
          title: fact.label,
          ...(fact.value ? { detail: fact.value } : {}),
          ...(isAutoSummary && sender.sessionId
            ? {
                chevron: 'up-right' as const,
                onClick: () => openSenderTarget(sender),
              }
            : {}),
        })
      }
    }

    if (embedded && sender.sender.kind === 'routine' && latest.kind !== 'failed') {
      const detailParts: string[] = []
      const steps = latest.finished?.steps
      const durMs = latest.finished?.durationMs
      if (typeof steps === 'number' && steps > 0) {
        detailParts.push(t('inbox.attachments.steps', { count: steps }))
      }
      if (typeof durMs === 'number' && durMs > 0) {
        detailParts.push(formatInboxDuration(durMs, i18n.language))
      }
      if (detailParts.length > 0) {
        rows.push({
          key: 'routine:this-run',
          icon: BubbleChatIcon,
          title: t('inbox.attachments.thisRun'),
          detail: detailParts.join(t('inbox.meta.sep')),
          chevron: 'up-right',
          onClick: () => openSenderTarget(sender),
        })
      } else if (sender.sessionId || sender.routine) {
        rows.push({
          key: 'routine:open-session',
          icon: BubbleChatIcon,
          title: t('inbox.attachments.openSession'),
          chevron: 'up-right',
          onClick: () => openSenderTarget(sender),
        })
      }
    } else if (embedded && sender.sender.kind === 'routine' && latest.kind === 'failed') {
      if (rows.length === 0 && (sender.sessionId || sender.routine)) {
        rows.push({
          key: 'routine:open-routine',
          icon: TimeScheduleIcon,
          title: t('inbox.requests.openRoutine'),
          chevron: 'up-right',
          onClick: () => openSenderTarget(sender),
        })
      }
    } else if (
      embedded &&
      sender.sender.kind !== 'bot' &&
      Boolean(sender.sessionId || sender.sender.kind === 'task')
    ) {
      const detailParts: string[] = []
      const steps = latest.finished?.steps
      const durMs = latest.finished?.durationMs
      const plan = sender.session?.plan
      if (typeof steps === 'number' && steps > 0) {
        detailParts.push(t('inbox.attachments.steps', { count: steps }))
      }
      if (typeof durMs === 'number' && durMs > 0) {
        detailParts.push(formatInboxDuration(durMs, i18n.language))
      }
      if (detailParts.length === 0 && plan && plan.total > 0 && plan.done < plan.total) {
        detailParts.push(
          t('inbox.thisWork.stoppedAt', {
            done: Math.min(plan.total, plan.done + 1),
            total: plan.total,
          }),
        )
      }
      rows.push({
        key: 'session:open',
        icon: BubbleChatIcon,
        title:
          latest.autoArchiveSummary === true
            ? t('inbox.attachments.fullSession')
            : t('inbox.attachments.openSession'),
        detail: detailParts.length > 0 ? detailParts.join(t('inbox.meta.sep')) : undefined,
        chevron: 'up-right',
        onClick: () => openSenderTarget(sender),
      })
    }

    return rows
  }, [latest, embedded, sender, routineRuns, i18n.language, now, t])

  // Advances to the next waiting sender (or stays on the same sender if it has more todos).
  const advanceAfterTodo = useCallback(
    (settledKind: 'item' | 'reminder') => {
      const sameSenderHasMore =
        settledKind === 'item'
          ? sender.activeTodoCount > 1 ||
            sender.dueReminder !== null ||
            sender.pendingDeliveries.length > 0
          : sender.activeTodoCount > 0 || sender.pendingDeliveries.length > 0
      if (onAfterTodoAdvance) {
        onAfterTodoAdvance(settledKind, sameSenderHasMore)
        return
      }
      if (sameSenderHasMore) return

      if (narrow) {
        closeNarrowMessage()
        return
      }
      const ui = useInboxUiStore.getState()
      const grouped = partitionInboxSenders(senders, {
        heldNewsKey: ui.heldNewsSenderKey,
        seenCollapsed: ui.seenCollapsed,
      })
      const todoList = grouped.todo
      const idx = todoList.findIndex((s) => s.key === sender.key)
      const next =
        idx >= 0
          ? (todoList[idx + 1] ?? todoList[idx - 1] ?? null)
          : (todoList.find((s) => s.key !== sender.key) ?? null)
      if (next) {
        selectSender(next.key, { narrowOpen: false, showAllClear: false })
      } else {
        selectSender(null, { narrowOpen: false, showAllClear: true })
      }
    },
    [
      sender.activeTodoCount,
      sender.dueReminder,
      sender.pendingDeliveries.length,
      sender.key,
      narrow,
      closeNarrowMessage,
      senders,
      selectSender,
      onAfterTodoAdvance,
    ],
  )

  // Immediate send for non-todo messages (New / Seen): stays in place and shows working status.
  const submitImmediateReply = useCallback(
    async (input: SubmitReplyInput) => {
      const targetSenderKey = sender.key
      const targetMessageKey = messageKey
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

      const wasArchived = isInboxItemSessionArchived(sender.session, latest)
      setSenderBusy(targetSenderKey, true)
      const replyId = recordReply(targetSenderKey, targetMessageKey, bubbleText, {
        expectsWork: willWakeSession,
        restored: wasArchived && willWakeSession,
      })
      setDraft(targetMessageKey, '')
      try {
        if (latest && latest.status === 'open') {
          await useAgentInboxStore
            .getState()
            .answer(latest.id, answer, optionLabel ? clampLabel(optionLabel) : undefined)
        } else if (sender.sessionId) {
          const fallbackText = trimmedText || optionLabel || ''
          if (fallbackText) {
            await sendInboxNote(sender.sessionId, fallbackText, {
              unarchive: wasArchived || !sender.session,
            })
          }
        }
        if (sender.sessionId) {
          await markSessionUnread(sender.sessionId, false).catch(() => {})
        }
      } catch (caught) {
        removeReply(targetSenderKey, targetMessageKey, replyId)
        if (trimmedText) restoreDraftIfEmpty(targetMessageKey, trimmedText)
        toast(sendErrorMessage(caught), undefined, { tone: 'warning' })
      } finally {
        setSenderBusy(targetSenderKey, false)
      }
    },
    [
      sender,
      messageKey,
      latest,
      setSenderBusy,
      recordReply,
      setDraft,
      removeReply,
      restoreDraftIfEmpty,
    ],
  )

  // Delayed 6-second Undo commit for todo replies (hand_off, failed, reminder-only).
  const submitTodoReply = useCallback(
    (input: SubmitReplyInput) => {
      const targetSenderKey = sender.key
      const targetMessageKey = messageKey
      const trimmedText = input.kind === 'text' ? input.text.trim() : (input.noteText ?? '').trim()
      const optionId = input.kind === 'option' ? input.optionId : undefined
      const optionLabel = input.kind === 'option' ? input.optionLabel.trim() : undefined
      if (!trimmedText && !optionId) return

      const bubbleText = trimmedText || optionLabel || optionId || ''
      const shortReply = bubbleText.length > 28 ? `${bubbleText.slice(0, 27)}…` : bubbleText
      const bannerLabel = t('inbox.undo.replied', { name: sender.name, text: shortReply })
      const bannerDetail = t('inbox.undo.actionReplied', { text: shortReply })
      const savedDraft = draft
      setDraft(targetMessageKey, '')

      if (isReminderOnly && sender.dueReminder) {
        const rem = sender.dueReminder
        scheduleCommit({
          senderKey: targetSenderKey,
          messageKey: targetMessageKey,
          bannerLabel,
          bannerTitle: sender.name,
          bannerDetail,
          bannerKind: 'done',
          overlay: { kind: 'reminder_done', reminderId: rem.id, sessionId: rem.sessionId },
          savedDraft,
          replyBubble: { itemId: targetMessageKey, text: bubbleText, expectsWork: true },
          commit: async () => {
            if (sender.sessionId) await sendInboxNote(sender.sessionId, bubbleText)
            await completeReminder({ sessionId: rem.sessionId, id: rem.id }, 'done')
            if (sender.sessionId) await markSessionUnread(sender.sessionId, false).catch(() => {})
          },
          onError: (caught) => toast(sendErrorMessage(caught), undefined, { tone: 'warning' }),
        })
        advanceAfterTodo('reminder')
        return
      }

      if (!latest) return
      const itemId = latest.id
      const answer: AgentInboxAnswer = {
        ...(optionId ? { option: optionId } : {}),
        ...(trimmedText ? { text: trimmedText } : {}),
      }
      const willWakeSession = shouldNotifySessionOnInboxAnswer(latest, answer)
      const label = clampLabel(optionLabel || bubbleText)

      scheduleCommit({
        senderKey: targetSenderKey,
        messageKey: targetMessageKey,
        bannerLabel,
        bannerTitle: sender.name,
        bannerDetail,
        bannerKind: 'done',
        overlay: { kind: 'done', itemId, answer, label, at: Date.now() },
        savedDraft,
        replyBubble: { itemId: targetMessageKey, text: bubbleText, expectsWork: willWakeSession },
        commit: async () => {
          await useAgentInboxStore
            .getState()
            .answer(itemId, answer, optionLabel ? clampLabel(optionLabel) : undefined)
          if (sender.sessionId) await markSessionUnread(sender.sessionId, false).catch(() => {})
        },
        onError: (caught) => toast(sendErrorMessage(caught), undefined, { tone: 'warning' }),
      })
      advanceAfterTodo('item')
    },
    [
      sender,
      messageKey,
      draft,
      isReminderOnly,
      latest,
      t,
      setDraft,
      scheduleCommit,
      advanceAfterTodo,
    ],
  )

  const handleSubmitReply = useCallback(
    (input: SubmitReplyInput) => {
      if (isTodoItem || isReminderOnly) {
        submitTodoReply(input)
      } else {
        void submitImmediateReply(input)
      }
    },
    [isTodoItem, isReminderOnly, submitTodoReply, submitImmediateReply],
  )

  // Multi-item submit (full or partial), wired to 6-second Undo.
  const handleSubmitItems = useCallback(() => {
    if (!latest || !latest.items || !hasUnansweredItems) return
    const trimmedNote = draft.trim()
    const orderedAnswers: AgentInboxItemAnswerInput[] = []
    const answeredMap: Record<string, AgentInboxSubItemAnswer> = {}
    const at = Date.now()

    for (const sub of unansweredSubItems) {
      const pick = activePicks[sub.id]
      if (!pick) continue
      orderedAnswers.push({
        itemId: sub.id,
        ...(pick.choiceId !== undefined ? { choiceId: pick.choiceId } : {}),
        ...(pick.text !== undefined ? { text: pick.text } : {}),
      })
      answeredMap[sub.id] = {
        ...(pick.choiceId !== undefined ? { choiceId: pick.choiceId } : {}),
        ...(pick.text !== undefined ? { text: pick.text } : {}),
        label: pick.label,
        at,
      }
    }

    if (orderedAnswers.length === 0 && !trimmedNote) return

    const targetSenderKey = sender.key
    const targetMessageKey = messageKey
    const savedDraft = draft
    const savedPicks = { ...activePicks }
    const isPartial = orderedAnswers.length > 0 && orderedAnswers.length < unansweredSubItems.length

    setDraft(targetMessageKey, '')
    if (isPartial) {
      for (const entry of orderedAnswers) setItemPick(targetMessageKey, entry.itemId, null)
    } else {
      clearItemPicks(targetMessageKey)
    }

    const answer: AgentInboxAnswer = {
      ...(orderedAnswers.length > 0 ? { items: orderedAnswers } : {}),
      ...(trimmedNote ? { text: trimmedNote } : {}),
    }

    const shortNote = trimmedNote.length > 28 ? `${trimmedNote.slice(0, 27)}…` : trimmedNote
    const bannerLabel =
      orderedAnswers.length > 0
        ? t('inbox.undo.sentItems', { name: sender.name, count: orderedAnswers.length })
        : t('inbox.undo.replied', { name: sender.name, text: shortNote })
    const bannerDetail =
      orderedAnswers.length > 0
        ? t('inbox.undo.actionSentItems', { count: orderedAnswers.length })
        : t('inbox.undo.actionReplied', { text: shortNote })

    const itemId = latest.id
    const overlay = isPartial
      ? ({ kind: 'partial', itemId, answered: answeredMap, at } as const)
      : ({
          kind: 'done',
          itemId,
          answer,
          label: clampLabel(
            orderedAnswers.length > 0
              ? t('inbox.undo.sentItems', { name: sender.name, count: orderedAnswers.length })
              : trimmedNote,
          ),
          at,
        } as const)

    scheduleCommit({
      senderKey: targetSenderKey,
      messageKey: targetMessageKey,
      bannerLabel,
      bannerTitle: sender.name,
      bannerDetail,
      bannerKind: 'done',
      overlay,
      savedDraft,
      savedPicks,
      commit: async () => {
        await useAgentInboxStore.getState().answer(itemId, answer)
        if (sender.sessionId) await markSessionUnread(sender.sessionId, false).catch(() => {})
      },
      onError: (caught) => toast(sendErrorMessage(caught), undefined, { tone: 'warning' }),
    })

    if (!isPartial) {
      advanceAfterTodo('item')
    }
  }, [
    latest,
    hasUnansweredItems,
    draft,
    unansweredSubItems,
    activePicks,
    sender.key,
    sender.name,
    sender.sessionId,
    messageKey,
    t,
    setDraft,
    setItemPick,
    clearItemPicks,
    scheduleCommit,
    advanceAfterTodo,
  ])

  // "Done" on hand_off or reminder-only, wired to 6-second Undo.
  const handleMarkDone = useCallback(() => {
    const targetSenderKey = sender.key
    const targetMessageKey = messageKey
    const bannerLabel = t('inbox.undo.done', { name: sender.name })
    const bannerDetail = t('inbox.undo.actionDone')

    if (isReminderOnly && sender.dueReminder) {
      const rem = sender.dueReminder
      scheduleCommit({
        senderKey: targetSenderKey,
        messageKey: targetMessageKey,
        bannerLabel,
        bannerTitle: sender.name,
        bannerDetail,
        bannerKind: 'done',
        overlay: { kind: 'reminder_done', reminderId: rem.id, sessionId: rem.sessionId },
        commit: async () => {
          await completeReminder({ sessionId: rem.sessionId, id: rem.id }, 'done')
          if (sender.sessionId) await markSessionUnread(sender.sessionId, false).catch(() => {})
        },
        onError: (caught) => toast(errorMessage(caught), undefined, { tone: 'warning' }),
      })
      advanceAfterTodo('reminder')
      return
    }

    if (!latest || latest.kind !== 'hand_off' || latest.status !== 'open') return
    const itemId = latest.id
    const doneLabel = t('inbox.actions.done')
    scheduleCommit({
      senderKey: targetSenderKey,
      messageKey: targetMessageKey,
      bannerLabel,
      bannerTitle: sender.name,
      bannerDetail,
      bannerKind: 'done',
      overlay: { kind: 'done', itemId, answer: 'approve', label: doneLabel, at: Date.now() },
      commit: async () => {
        await useAgentInboxStore.getState().answer(itemId, 'approve', doneLabel)
        if (sender.sessionId) await markSessionUnread(sender.sessionId, false).catch(() => {})
      },
      onError: (caught) => toast(errorMessage(caught), undefined, { tone: 'warning' }),
    })
    advanceAfterTodo('item')
  }, [sender, messageKey, isReminderOnly, latest, t, scheduleCommit, advanceAfterTodo])

  // "Later" preset or custom time, wired to 6-second Undo.
  const handleScheduleLater = useCallback(
    (until: number, whenLabel: string, wall?: string) => {
      const targetSenderKey = sender.key
      const targetMessageKey = messageKey
      const bannerLabel = t('inbox.undo.later', { name: sender.name, when: whenLabel })
      const bannerDetail = t('inbox.undo.actionLater', { when: whenLabel })

      if (isReminderOnly && sender.dueReminder) {
        const rem = sender.dueReminder
        scheduleCommit({
          senderKey: targetSenderKey,
          messageKey: targetMessageKey,
          bannerLabel,
          bannerTitle: sender.name,
          bannerDetail,
          bannerKind: 'later',
          overlay: {
            kind: 'reminder_later',
            reminderId: rem.id,
            sessionId: rem.sessionId,
            until,
          },
          commit: async () => {
            await setReminder({
              sessionId: rem.sessionId,
              id: rem.id,
              at: until,
              ...(wall ? { wall } : {}),
              ...(rem.note ? { note: rem.note } : {}),
            })
          },
          onError: (caught) => toast(errorMessage(caught), undefined, { tone: 'warning' }),
        })
        advanceAfterTodo('reminder')
        return
      }

      if (!latest || latest.status !== 'open') return
      const itemId = latest.id
      scheduleCommit({
        senderKey: targetSenderKey,
        messageKey: targetMessageKey,
        bannerLabel,
        bannerTitle: sender.name,
        bannerDetail,
        bannerKind: 'later',
        overlay: { kind: 'later', itemId, until },
        commit: async () => {
          await useAgentInboxStore.getState().later(itemId, until)
        },
        onError: (caught) => toast(errorMessage(caught), undefined, { tone: 'warning' }),
      })
      advanceAfterTodo('item')
    },
    [sender, messageKey, isReminderOnly, latest, t, scheduleCommit, advanceAfterTodo],
  )

  // Separate reminder card actions (when a sender has BOTH an inbox message and a due reminder).
  const handleCompleteSeparateReminder = useCallback(async () => {
    const reminder = sender.dueReminder
    if (!reminder || busyReminderId === reminder.id) return
    setBusyReminderId(reminder.id)
    try {
      await completeReminder({ sessionId: reminder.sessionId, id: reminder.id }, 'done')
    } catch (caught) {
      toast(errorMessage(caught), undefined, { tone: 'warning' })
    } finally {
      setBusyReminderId((prev) => (prev === reminder.id ? null : prev))
    }
  }, [busyReminderId, sender.dueReminder])

  const handleSnoozeSeparateReminder = useCallback(() => {
    if (!sender.dueReminder) return
    openTimeMenu(
      {
        ...sessionTimeAsk(sender.dueReminder.sessionId, sender.name),
        named: false,
      },
      snoozeRef.current,
    )
  }, [sender])

  const laterPresets = useMemo(() => inboxLaterPresets(now), [now])

  const headingText = latest ? latest.title : sender.headline
  // For multi-item messages, render original `intro` prose (never the legacy fallback `context`).
  const bodyMarkdown = latest
    ? latest.items && latest.items.length > 0
      ? latest.intro
      : latest.context
    : undefined
  const reminderTime = sender.dueReminder
    ? formatInboxTime(sender.dueReminder.dueAt ?? sender.dueReminder.at, i18n.language, now)
    : ''

  const showLaterControl = hasUnansweredItems || isHandOffTodo || isFailedTodo || isReminderOnly
  const itemsSendDisabled = pickedCount === 0 && draft.trim().length === 0
  const itemsSendLabel =
    pickedCount > 0 && pickedCount < unansweredSubItems.length
      ? t('inbox.items.sendPartial', { count: pickedCount })
      : t('inbox.items.sendAll')

  const laterButton = showLaterControl ? (
    <DropdownMenu
      open={laterMenuOpen}
      onOpenChange={(open) => setLaterMenuFor(open ? messageKey : null)}
    >
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            className="k-ib-btn k-ib-later"
            disabled={busy}
            aria-haspopup="menu"
          />
        }
      >
        <Icon icon={Clock01Icon} size={15} stroke={1.8} />
        <span>{t('inbox.actions.snooze')}</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="end" sideOffset={8} className="k-ib-later-menu">
        {laterPresets.map((preset) => {
          const presetLabel = t(laterPresetLabelKey(preset.id))
          const clock = formatInboxClock(preset.at, i18n.language)
          return (
            <DropdownMenuItem
              key={preset.id}
              className="k-ib-later-item"
              onClick={() => handleScheduleLater(preset.at, presetLabel, preset.wall)}
            >
              <MenuGlyph icon={Clock01Icon} />
              <span className="k-ib-later-item__label">{presetLabel}</span>
              {clock && <em className="k-ib-later-item__at">{clock}</em>}
            </DropdownMenuItem>
          )
        })}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          className="k-ib-later-item"
          onClick={() => {
            askCustomTime({
              subject: sender.name,
              note: false,
              pick: (choice) => {
                const whenLabel = formatLaterTime(choice.at, i18n.language, Date.now())
                handleScheduleLater(choice.at, whenLabel, choice.wall)
              },
            })
          }}
        >
          <MenuGlyph icon={TimeScheduleIcon} />
          <span className="k-ib-later-item__label">{t('inbox.later.pickTime')}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null

  const isArchivedSession = isInboxItemSessionArchived(sender.session, latest)
  const readTimeLabel = embedded
    ? formatInboxDetailTime(
        sender.latest ? sender.latest.createdAt : sender.latestAt,
        i18n.language,
        now,
      )
    : formatInboxTime(sender.latest ? sender.latest.createdAt : sender.latestAt, i18n.language, now)

  const dockElement = (
    <footer
      className={embedded ? 'k-ib-dock k-oi-dock' : 'k-ib-dock'}
      data-stuck={embedded && dockStuck ? '' : undefined}
      data-kettu-region="inbox-dock"
      onClickCapture={ignoreRepeatClick}
    >
      <div className="k-ib-dock__in">
        {chips.length > 0 && (
          <div className="k-ib-chips">
            {chips.map((chip) => (
              <button
                key={chip.optionId ?? chip.label}
                type="button"
                className="k-ib-chip"
                disabled={busy}
                onClick={() =>
                  handleSubmitReply(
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

        <div className="k-ib-dock__r">
          {hasUnansweredItems ? (
            <>
              <label className="k-ib-reply">
                <input
                  ref={replyInputRef}
                  type="text"
                  className="k-ib-reply__input"
                  value={draft}
                  disabled={busy}
                  placeholder={t('inbox.items.notePlaceholder')}
                  aria-label={t('inbox.reply.ariaLabel', { name: sender.name })}
                  dir="auto"
                  onChange={(e) => setDraft(messageKey, e.target.value)}
                  onBlur={() => ime.reset()}
                  onCompositionStart={() => ime.onCompositionStart()}
                  onCompositionEnd={() => ime.onCompositionEnd()}
                  onKeyDown={(e) => {
                    if (shouldSubmitOnEnterKeyDown(e, { imeGuard: ime }) && !itemsSendDisabled) {
                      e.preventDefault()
                      handleSubmitItems()
                    }
                  }}
                />
              </label>
              {laterButton}
              <button
                type="button"
                className="k-ib-btn"
                data-kind="main"
                disabled={busy || itemsSendDisabled}
                onClick={handleSubmitItems}
              >
                {itemsSendLabel}
              </button>
            </>
          ) : (
            <>
              <label className="k-ib-reply">
                <input
                  ref={replyInputRef}
                  type="text"
                  className="k-ib-reply__input"
                  value={draft}
                  disabled={busy}
                  placeholder={
                    isArchivedSession && !hasReplied
                      ? t('inbox.reply.archivedPlaceholder')
                      : embedded
                        ? t('inbox.reply.placeholder')
                        : hasReplied
                          ? t('inbox.reply.followUpPlaceholder')
                          : t('inbox.reply.placeholder')
                  }
                  aria-label={t('inbox.reply.ariaLabel', { name: sender.name })}
                  dir="auto"
                  onChange={(e) => setDraft(messageKey, e.target.value)}
                  onBlur={() => ime.reset()}
                  onCompositionStart={() => ime.onCompositionStart()}
                  onCompositionEnd={() => ime.onCompositionEnd()}
                  onKeyDown={(e) => {
                    if (shouldSubmitOnEnterKeyDown(e, { imeGuard: ime }) && draft.trim()) {
                      e.preventDefault()
                      handleSubmitReply({ kind: 'text', text: draft })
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
                    if (draft.trim()) handleSubmitReply({ kind: 'text', text: draft })
                    else replyInputRef.current?.focus()
                  }}
                >
                  <Icon icon={ArrowUp02Icon} size={15} stroke={2.1} />
                </button>
              </label>
              {laterButton}
              {((isHandOffTodo && !hasDecisionOptions) || isReminderOnly) && (
                <button
                  type="button"
                  className="k-ib-btn"
                  data-kind="main"
                  disabled={busy}
                  onClick={handleMarkDone}
                >
                  {t('inbox.actions.done')}
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </footer>
  )

  return (
    <div className="k-ib-sheet" data-kettu-region="inbox-message">
      <InboxSenderTopBar
        sender={sender}
        narrow={narrow}
        embedded={embedded}
        pager={pager}
        onAfterRemove={onAfterRemove}
      />

      <div ref={talkRef} className="k-ib-talk">
        <article key={messageKey} className="k-ib-read">
          {(embedded || isArchivedSession) && (readTimeLabel || isArchivedSession) && (
            <div className="k-oi-read-meta">
              {readTimeLabel && <time>{readTimeLabel}</time>}
              {isArchivedSession && (
                <span className="k-oi-arch" data-kettu-region="inbox-archived-notice">
                  <Icon icon={Archive03Icon} size={13} stroke={1.8} />
                  <span>{t('inbox.meta.sessionArchived')}</span>
                </span>
              )}
            </div>
          )}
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
                  onClick={handleSnoozeSeparateReminder}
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
                  onClick={() => void handleCompleteSeparateReminder()}
                >
                  <Icon icon={Tick02Icon} size={14} stroke={2.2} />
                  <span>{t('inbox.actions.done')}</span>
                </button>
              </div>
            </section>
          )}

          <h1 className="k-ib-read__title" dir="auto" data-selectable="">
            {headingText}
          </h1>

          {latest?.kind === 'failed' && !embedded ? (
            <div className="k-ib-err" data-kettu-region="inbox-error">
              <span className="k-ib-err__icon" aria-hidden="true">
                <Icon icon={Alert02Icon} size={17} stroke={1.8} />
              </span>
              <div className="k-ib-err__body">
                <b className="k-ib-err__title" dir="auto">
                  {latest.times && latest.times > 1
                    ? t('inbox.failed.repeatedHeading', { count: latest.times })
                    : t('inbox.failed.singleHeading')}
                </b>
                {bodyMarkdown && (
                  <SafeMarkdown
                    markdown={bodyMarkdown}
                    sessionId={latest.sessionId}
                    className="k-ib-err__md k-ib-md"
                    linkClassName="k-ib-md__link"
                    hardBreaks
                    rawHtml={false}
                    dir="auto"
                    selectable
                  />
                )}
                {latest.link && (
                  <a
                    className="k-ib-btn k-ib-err__btn"
                    {...sessionLinkProps(latest.link.url, latest.sessionId)}
                  >
                    <span>{latest.link.label}</span>
                    <Icon icon={ArrowUpRight01Icon} size={13} stroke={2} />
                  </a>
                )}
              </div>
            </div>
          ) : (
            bodyMarkdown && (
              <SafeMarkdown
                markdown={bodyMarkdown}
                sessionId={latest?.sessionId ?? sender.sessionId ?? null}
                className="k-ib-read__body k-ib-md"
                linkClassName="k-ib-md__link"
                hardBreaks
                rawHtml={false}
                dir="auto"
                selectable
              />
            )
          )}

          {previewOption && latest && (
            <div className="k-ib-art">
              <DecisionPreviewMedia sessionId={latest.sessionId} option={previewOption} />
            </div>
          )}

          {latest?.items && latest.items.length > 0 && (
            <InboxSubItemsList
              messageKey={messageKey}
              items={latest.items}
              sessionId={latest.sessionId}
              picks={rawPicks}
              disabled={busy}
              onPick={(subId, pick) => setItemPick(messageKey, subId, pick)}
            />
          )}

          {hasDecisionOptions && latest?.options && (
            <InboxOptionsList
              options={latest.options}
              sessionId={latest.sessionId}
              selectedOptionId={selectedOptionId}
              interactive={latest.status === 'open' && !hasReplied}
              disabled={busy}
              onSelect={(opt) =>
                handleSubmitReply({
                  kind: 'option',
                  optionId: opt.id,
                  optionLabel: opt.title,
                  noteText: draft,
                })
              }
            />
          )}

          {chosenSplit && (
            <div className="k-ib-two" data-kettu-region="inbox-chosen">
              <div className="k-ib-two__card" data-on="">
                <small>{t('inbox.chosen.current')}</small>
                <b dir="auto">{chosenSplit.chosen.title}</b>
                {chosenSplit.chosen.summary && <p dir="auto">{chosenSplit.chosen.summary}</p>}
              </div>
              {chosenSplit.alternatives.map((alt) => (
                <div key={alt.id} className="k-ib-two__card">
                  <small>{t('inbox.chosen.alternative')}</small>
                  <b dir="auto">{alt.title}</b>
                  {alt.summary && <p dir="auto">{alt.summary}</p>}
                </div>
              ))}
            </div>
          )}

          {attachments.length > 0 && (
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
          )}

          {latest?.notDone && (
            <p
              className="k-ib-notdone"
              dir="auto"
              data-selectable=""
              data-kettu-region="inbox-not-done"
            >
              <strong>{t('inbox.summary.notDone')}</strong>
              <span>{latest.notDone}</span>
            </p>
          )}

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

          {sender.earlier.length > 0 && (
            <section className="k-ib-old" aria-label={t('inbox.earlier.heading')}>
              <button
                type="button"
                className="k-ib-old__toggle"
                aria-expanded={earlierOpen}
                onClick={() => setEarlierOpenFor(earlierOpen ? null : messageKey)}
              >
                <Icon icon={ArrowRight01Icon} size={12} stroke={2.2} />
                <span>{t('inbox.earlier.toggle', { count: sender.earlier.length })}</span>
              </button>
              {earlierOpen &&
                sender.earlier.map((old) => {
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
        {embedded && dockElement}
      </div>

      {!embedded && dockElement}
    </div>
  )
}
