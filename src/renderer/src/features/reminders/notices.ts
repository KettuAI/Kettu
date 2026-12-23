// A reminder that came due while the window is in front: a notice under the title bar that takes
// no focus and goes by itself, or once the reminder is handled anywhere.

import { Clock01Icon } from '@hugeicons/core-free-icons'
import type { AttentionNotice, AttentionReminder } from '@shared/attention'
import type { ToastId } from '@renderer/components/affect/toaster'
import { dismissToast, showToast } from '@renderer/components/ui/toast'
import { i18n } from '@renderer/lib/i18n'
import { useRemindersStore } from '@renderer/stores/reminders'
import { openReminded, openTimeMenu, sessionTimeAsk, subjectOf } from './model'

const SHOWN_MS = 10_000

export function noticeOfReminder(
  { title, body }: Pick<AttentionNotice, 'title' | 'body'>,
  sessionId: string,
  reminder: AttentionReminder,
): void {
  const id: ToastId = showToast(
    title,
    {
      label: i18n.t('sidebar:remind.open'),
      onClick: () => openReminded(sessionId, reminder.id),
    },
    {
      icon: Clock01Icon,
      ...(body ? { description: body } : {}),
      duration: SHOWN_MS,
      secondaryAction: {
        label: i18n.t('sidebar:remind.again'),
        keepOpen: true,
        onClick: (button) => {
          openTimeMenu({ ...sessionTimeAsk(sessionId, subjectOf(sessionId)), named: true }, button)
        },
      },
    },
  )
  const stop = useRemindersStore.subscribe(({ byId }) => {
    const now = byId[reminder.id]
    if (now?.status === 'due') return
    stop()
    dismissToast(id)
  })
  window.setTimeout(stop, SHOWN_MS * 6)
}

/** Put off from a notification outside the window: the times open under the title bar. */
export function snoozeFromNotification(sessionId: string, title: string): void {
  const subject = subjectOf(sessionId) || title
  openTimeMenu({ ...sessionTimeAsk(sessionId, subject), named: true }, null)
}
