import { useEffect } from 'react'
import {
  attentionNoticeCommand,
  attentionNoticeKey,
  isTaskAttentionNotice,
  type AttentionNotice,
} from '@shared/attention'
import {
  clipMergedTitle,
  collapseMergedTitles,
  createAttentionToastController,
  MAX_MERGED_TITLES,
  MAX_MERGED_TITLE_WIDTH,
} from '@shared/attention-toast'
import { botChatOfSession, botSessionTitle } from '@shared/bots'
import type { Locale } from '@shared/locale'
import { dismissToast, eventToast } from '@renderer/components/ui/toast'
import { openBotChat } from '@renderer/features/bots/open-bot-chat'
import { noticeOfReminder } from '@renderer/features/reminders/notices'
import { currentLocale, i18n } from '@renderer/lib/i18n'
import { shownBotChatSession, useBotsStore } from '@renderer/stores/bots'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { taskGone } from '@renderer/stores/task-absence'
import { useTasksStore } from '@renderer/stores/tasks'
import {
  openSession,
  openTask,
  shownBotId,
  shownLayoutSessions,
  shownTaskId,
  useViewStore,
} from '@renderer/stores/view'

// While the window is in front, a session's turn that ends, fails or waits for the user shows as
// a toast instead of a notification, unless the session is on screen. Endings that come while the
// toast shows join it, so several sessions finishing together make one toast, not a pile.

export { clipMergedTitle, MAX_MERGED_TITLES, MAX_MERGED_TITLE_WIDTH }

/**
 * Formats a merged multi-session description, naming up to `MAX_MERGED_TITLES` sessions and
 * folding the rest into a localized overflow summary.
 */
export function formatMergedNoticeList(
  titles: readonly string[],
  locale: Locale = currentLocale(),
): string {
  const { visible, overflowCount } = collapseMergedTitles(titles)
  if (visible.length === 0) return ''
  if (overflowCount === 0) {
    return new Intl.ListFormat(locale, { type: 'conjunction' }).format(visible)
  }
  const names = new Intl.ListFormat(locale, { type: 'conjunction', style: 'narrow' }).format(
    visible,
  )
  return i18n.t('shell:turnNotice.andMore', { lng: locale, names, count: overflowCount })
}

/** Builds the title, description and warning flag for one or more merged session notices. */
export function buildAttentionToastContent(
  notices: readonly AttentionNotice[],
  resolveTitle: (notice: AttentionNotice) => string = titleOf,
  locale: Locale = currentLocale(),
): { title: string; description: string; warning: boolean } {
  if (notices.length === 1) {
    const [only] = notices
    return { title: only!.title, description: only!.body, warning: only!.kind === 'error' }
  }
  // Most recent first so the session opened by the action button is always named first.
  const ordered = [...notices].reverse()
  return {
    title: i18n.t(
      notices.every(
        (each) =>
          each.kind === 'turn-ended' || each.kind === 'routine-ended' || each.kind === 'task-ended',
      )
        ? 'shell:turnNotice.finished'
        : 'shell:turnNotice.waiting',
      { lng: locale, count: notices.length },
    ),
    description: formatMergedNoticeList(
      ordered.map((each) => resolveTitle(each)),
      locale,
    ),
    warning: notices.some((each) => each.kind === 'error'),
  }
}

function isNoticeVisible(notice: AttentionNotice): boolean {
  const view = useViewStore.getState()
  if (isTaskAttentionNotice(notice)) {
    if (shownTaskId(view) === notice.taskId) return true
    if (notice.sessionId && shownLayoutSessions(view).includes(notice.sessionId)) return true
    return false
  }
  if (shownLayoutSessions(view).includes(notice.sessionId)) return true
  const activeBotId = shownBotId(view)
  return Boolean(activeBotId && shownBotChatSession(activeBotId) === notice.sessionId)
}

function openNoticeTarget(notice: AttentionNotice): boolean {
  const command = attentionNoticeCommand(notice)
  if (command.kind === 'open-task') {
    if (taskGone(command.taskId)) return false
    openTask(command.taskId)
    return true
  }
  const summary = useSessionsStore.getState().byId[command.sessionId]
  if (!summary) return false
  if (summary.origin === 'bot_main' && !summary.archivedAt && summary.bot) {
    openBotChat(summary.bot.botId, summary.id)
  } else {
    openSession(summary.id, summary.projectPath)
  }
  return true
}

const controller = createAttentionToastController({
  getDuration: () => useSettingsStore.getState().settings.notifications.toastDuration,
  isVisible: isNoticeVisible,
  show: (payload, onClosed) =>
    eventToast(
      buildAttentionToastContent(payload.notices),
      {
        label: i18n.t('shell:turnNotice.open'),
        keepOpen: payload.hasMultiple,
        onClick: () => {
          const opened = openNoticeTarget(payload.latest)
          if (payload.hasMultiple) {
            if (opened) controller.pruneVisible()
            else controller.removeKey(attentionNoticeKey(payload.latest))
          }
        },
      },
      {
        ...(payload.id !== undefined && { id: payload.id }),
        duration: payload.durationMs,
        ...(payload.hasMultiple && {
          secondaryAction: {
            label: i18n.t('shell:turnNotice.dismissAll'),
            onClick: () => {
              controller.dismissAll()
            },
          },
        }),
        onClose: onClosed,
      },
    ),
  dismiss: dismissToast,
})

export function noticeOf(notice: AttentionNotice): void {
  if (!isTaskAttentionNotice(notice) && notice.reminder) {
    noticeOfReminder(notice, notice.sessionId, notice.reminder)
    return
  }
  controller.push(notice)
}

/** Dismisses the active attention toast and clears all merged notices at once. */
export function dismissAllAttentionNotices(): boolean {
  return controller.dismissAll()
}

function titleOf(notice: AttentionNotice): string {
  if (isTaskAttentionNotice(notice)) {
    const tasks = useTasksStore.getState()
    const raw =
      tasks.summaries[notice.taskId]?.title ?? tasks.views[notice.taskId]?.title ?? notice.title
    return raw.replace(/\s+/g, ' ').trim() || notice.title.replace(/\s+/g, ' ').trim()
  }
  const summary = useSessionsStore.getState().byId[notice.sessionId]
  const bot = summary?.bot ? useBotsStore.getState().byId[summary.bot.botId] : undefined
  // A Bot's chat reads as the chat strip names it, "Dev · Main chat"; work sessions keep theirs.
  const chat = bot && summary ? botChatOfSession(bot, summary.id) : null
  const title = !summary
    ? ''
    : chat?.title || (chat?.kind === 'main' ? i18n.t('bots:chats.main') : sessionTitle(summary))
  const raw = summary ? botSessionTitle(summary.bot, title, bot?.name) : notice.title
  return raw.replace(/\s+/g, ' ').trim() || notice.title.replace(/\s+/g, ' ').trim()
}

/**
 * Shows the turns main or the host sends this window while it is in front, and clears any tracked
 * notice as soon as its session or workflow task becomes visible through any route.
 */
export function useAttentionNotices(): void {
  useEffect(() => {
    const offAttention = window.kettu.app.onAttention(noticeOf)
    const offView = useViewStore.subscribe(() => {
      controller.pruneVisible()
    })
    const offBots = useBotsStore.subscribe(() => {
      controller.pruneVisible()
    })
    return () => {
      offAttention()
      offView()
      offBots()
    }
  }, [])
}
