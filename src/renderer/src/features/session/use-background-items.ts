import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { SessionSummary } from '@shared/agent-host'
import { subagentRunning } from '@shared/session-groups'
import type { BackgroundTaskView } from '@shared/thread'
import { childSummaries, useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { listBackgroundItems, type BackgroundItem, type BackgroundWork } from './live-dock-model'
import { useSubagentDigests } from './subagent/progress'

const NO_CHILDREN: SessionSummary[] = []
const NO_TASKS: BackgroundTaskView[] = []

/** The sub-agents at work under a session, those of its sub-agents included. */
function workingSubagents(
  byId: Readonly<Record<string, SessionSummary>>,
  sessionId: string,
): SessionSummary[] {
  const out: SessionSummary[] = []
  const seen = new Set([sessionId])
  const visit = (parentId: string): void => {
    for (const child of childSummaries(byId, parentId)) {
      if (child.origin !== 'subagent' || child.archivedAt !== null || seen.has(child.id)) continue
      seen.add(child.id)
      if (subagentRunning(child)) out.push(child)
      visit(child.id)
    }
  }
  visit(sessionId)
  return out
}

/** The tasks and sub-agents behind `work`, for the dock to name and stop one by one. */
export function useBackgroundItems(
  sessionId: string,
  work: BackgroundWork | null,
): readonly BackgroundItem[] {
  const tasks = useThreadsStore((s) =>
    work ? (s.replicas[sessionId]?.state?.session.background ?? NO_TASKS) : NO_TASKS,
  )
  const hasSwarm = useThreadsStore((s) => Boolean(s.replicas[sessionId]?.state?.session.swarm))
  const children = useSessionsStore(
    useShallow((s) =>
      work && work.subagents > 0 ? workingSubagents(s.byId, sessionId) : NO_CHILDREN,
    ),
  )
  const ids = useMemo(() => children.map((child) => child.id), [children])
  const digests = useSubagentDigests(ids)
  return useMemo(() => {
    if (!work) return []
    const agents = children.map((child) => ({
      child,
      // One that ran before is timed only by the turn its host reports, as on the board.
      startedAt:
        child.turnStartedAt ??
        (digests[child.id]?.digest?.durationMs == null ? child.createdAt : null),
    }))
    return listBackgroundItems(work, tasks, agents, hasSwarm)
  }, [work, tasks, children, digests, hasSwarm])
}
