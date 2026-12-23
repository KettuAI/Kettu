// The session reminders the overview shows, with their sessions.

import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import type { SessionReminder } from '@shared/session-reminders'
import { basename } from '@renderer/lib/format'
import { hostPath } from '@renderer/lib/host-paths'
import { reminderHost, useRemindersStore } from '@renderer/stores/reminders'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { matchesOverviewHostFilter, type DoneBlockingItem } from './use-overview'

/** A reminder with the session it is of. */
export interface RemindedSession {
  key: string
  reminder: SessionReminder
  summary: SessionSummary
  title: string
  hostId: string | null
  /** When it came due, which places it in the queue. */
  askedAt: number
}

/** The reminders of a kind on the computers shown. */
export function useReminders(
  status: SessionReminder['status'],
  hostFilter: string | null,
): RemindedSession[] {
  const byId = useRemindersStore((s) => s.byId)
  const sessions = useSessionsStore((s) => s.byId)
  return useMemo(
    () =>
      Object.values(byId).flatMap((reminder) => {
        const summary = sessions[reminder.sessionId]
        const hostId = reminderHost(reminder.id)
        if (reminder.status !== status || !summary || summary.archivedAt != null) return []
        if (!matchesOverviewHostFilter(hostId, hostFilter)) return []
        const askedAt = reminder.dueAt ?? reminder.at
        const title = sessionTitle(summary)
        return [{ key: `reminder:${reminder.id}`, reminder, summary, title, hostId, askedAt }]
      }),
    [byId, sessions, status, hostFilter],
  )
}

/** Names a session's project. */
export function useProjectName(): (summary: SessionSummary) => string {
  const { t } = useTranslation('sidebar')
  return (summary) =>
    summary.scratch ? t('project.noProject') : basename(hostPath(summary.projectPath))
}

/** The handled ones, as the history lists what was decided. */
export function useHandledReminders(hostFilter: string | null): DoneBlockingItem[] {
  const { t } = useTranslation('overview')
  const done = useReminders('done', hostFilter)
  return useMemo(
    () =>
      done.map(({ key, reminder, summary, title, hostId, askedAt }) => ({
        key,
        sessionId: summary.id,
        taskId: null,
        projectPath: summary.projectPath,
        hostId,
        agentId: summary.agentId,
        agentHostId: hostId,
        botId: summary.bot?.botId ?? null,
        title,
        taskTitle: title,
        note: reminder.note,
        tagLabel: t('reminder.tag'),
        tagTone: 'info',
        askedAt,
        answeredAt: reminder.doneAt ?? reminder.updatedAt,
        answerLabel: t(reminder.how === 'opened' ? 'reminder.wasOpened' : 'reminder.wasDone'),
        declined: false,
      })),
    [done, t],
  )
}
