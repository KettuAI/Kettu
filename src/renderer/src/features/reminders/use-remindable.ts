import type { SessionSummary } from '@shared/agent-host'
import { hostIsSince } from '@shared/project-menu'
import { SESSION_REMINDERS_SINCE } from '@shared/session-reminders'
import { useProjectHostVersion } from '@renderer/features/sidebar/project-menu-model'
import { hostOfSession } from '@renderer/stores/sessions'

/** Whether the session's computer keeps reminders, for one that may have them. */
export function useRemindable(summary: SessionSummary, botPrivate: boolean): boolean {
  const version = useProjectHostVersion(hostOfSession(summary))
  return (
    hostIsSince(version, SESSION_REMINDERS_SINCE) &&
    summary.archivedAt == null &&
    summary.origin !== 'subagent' &&
    summary.origin !== 'bot_main' &&
    !botPrivate
  )
}
