import { useShallow } from 'zustand/react/shallow'
import type { SessionSummary } from '@shared/agent-host'
import { subagentRunning } from '@renderer/features/session/subagent/progress'
import { childSummaries, useSessionsStore } from '@renderer/stores/sessions'
import { useViewStore } from '@renderer/stores/view'

const NONE: SessionSummary[] = []

/** The sub-agents of these sessions, or none while a badge has none to list. */
export function useBadgeSubagents(sessionIds: readonly string[], away: boolean): SessionSummary[] {
  const subagents = useSessionsStore(
    useShallow((s) =>
      away
        ? NONE
        : sessionIds.flatMap((id) =>
            childSummaries(s.byId, id).filter(
              (child) => child.origin === 'subagent' && child.archivedAt === null,
            ),
          ),
    ),
  )
  const showFinished = useViewStore((s) => s.showFinishedSubagents)
  return showFinished || subagents.some(subagentRunning) ? subagents : NONE
}

/** The requests of these sub-agents, which wait on the row their badge is on. */
export function waitsOf(subagents: readonly SessionSummary[]): number {
  return subagents.reduce((n, child) => n + child.permissionCount, 0)
}
