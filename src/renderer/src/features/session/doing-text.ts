import type { SessionSummary } from '@shared/agent-host'
import { relativePath } from '@renderer/lib/format'
import { i18n } from '@renderer/lib/i18n'
import { sessionFolder } from '@renderer/lib/session-folder'

const t = i18n.getFixedT(null, 'overview')

/**
 * What a running session is on, in the words the activity list and a workflow's card share: the
 * step of its plan, else the call it makes, with a file named from the session's folder.
 */
export function doingText(
  session:
    | Pick<SessionSummary, 'plan' | 'activity' | 'status' | 'projectPath' | 'worktree' | 'scratch'>
    | undefined,
): string {
  if (session?.plan?.current?.text) return session.plan.current.text
  if (session?.activity) {
    const { detail, title } = session.activity
    return detail ? relativePath(detail, sessionFolder(session)) : title
  }
  const starting = session?.status === 'starting'
  return t(starting ? 'overview.status.starting' : 'overview.status.running')
}
